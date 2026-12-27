defmodule KaoiroServer.SessionPointers do
  @moduledoc """
  Restart-surviving store of each agent's most recent SDK `session_id`
  (ADR-0014 F1, issue #49). Persists only the pointer
  `agent_id => %{session_id, cwd}`, never conversation history — the
  history's source of truth is the wrapper host's JSONL (ADR-0014 A4).

  Backed by DETS (one on-disk file, no extra deps) since the data is tiny
  and losing a pointer only costs the default resume target; the runner
  can still enumerate candidates from JSONL (ADR-0014 F2). agent_id maps
  1:1 to its latest session_id (F3); the full 1:N session history is the
  runner's job, not this store's. The ADR tuple's `host` is implied by
  agent_id (bound to a fixed host/cwd, F3) and is not carried in the
  protocol, so only cwd is kept alongside session_id.

  An in-memory map mirrors DETS for fast reads; writes go through to disk
  only when a pointer actually changes, keeping the per-envelope ingest
  path cheap.
  """

  use GenServer

  require Logger

  @doc """
  Starts the store. `:path` overrides the DETS file and `:name` the
  registered name + DETS table (tests run isolated instances).
  """
  def start_link(opts \\ []) do
    name = Keyword.get(opts, :name, __MODULE__)
    path = Keyword.get(opts, :path, default_path())
    GenServer.start_link(__MODULE__, {name, path}, name: name)
  end

  @doc """
  Records an explicit launch seed or maintenance update. Non-nil fields replace
  their stored values; nil fields retain them. Envelope ingestion uses
  `record_session/5` to preserve the launch cwd.
  """
  def record(agent_id, session_id, cwd \\ nil, engine \\ nil, server \\ __MODULE__) do
    GenServer.cast(server, {:record, agent_id, session_id, cwd, engine, nil})
  end

  @doc "Seeds a launch from operator input, unsanitized, so it may hold private keys."
  def record_launch(agent_id, cwd, engine, snapshot) do
    GenServer.cast(__MODULE__, {:record, agent_id, nil, cwd, engine, snapshot})
  end

  @doc """
  Records an envelope's latest session and engine while preserving the launch
  cwd. The first reported cwd fills an unseeded pointer; explicit launch seeds
  and maintenance writes use `record/5` instead.
  """
  def record_session(agent_id, session_id, cwd \\ nil, engine \\ nil, server \\ __MODULE__) do
    GenServer.cast(server, {:record_session, agent_id, session_id, cwd, engine})
  end

  @doc """
  Records the agent-scoped resolved snapshot (ADR-0014 F1 追補, phase-15 D8):
  a `ResolvedSnapshotExt`-shaped map of the last effective model /
  permission-axis settings, kept across session boundaries and purged only
  on agent delete. Split from `record/5` so envelope-ingest callers do not
  need to know about snapshots and vice versa; the two paths merge in
  DETS via the shared 6-tuple record (issue #88 added `effort_revision` as
  the 6th element; see below). No-ops when the agent is not yet known (an
  envelope carrying the initial pointer must arrive first).

  The snapshot is sanitized before persistence (write-side validation,
  藤 D2, resume-privilege-restoration): only the known 8 `ResolvedSnapshotExt`
  fields survive, with closed-enum guards on `sandbox` / `permission_mode` /
  `*_source` and a boolean guard on `network_access`. Unknown or
  malformed fields are dropped with a `Logger.warning` — a compromised
  wrapper cannot land an invalid enum through this door (though it can
  still stamp valid `danger-full-access` on its own, the trust boundary
  documented in ADR-0014 F1 追補「resume 時の privilege 三軸再適用」).

  7 of the 8 fields are merged FIELD-BY-FIELD into the existing stored
  snapshot, never whole-replaced (issue #305 M4, ふじ round 1): a caller
  reports only the axes it actually observed on this update (e.g.
  `record_permission_observation/2` reports just `sandbox`/
  `network_access` independently of `model`), so a key absent from
  `snapshot` must retain its previously-stored value rather than
  disappear. `effort`/`effort_source` are the one exception, kept as a
  plain replace pair (absent clears both): they describe a property OF
  the current `model`, so a fresh report that names a model without an
  effort is "this model has none" — a real reset, not an unrelated axis
  the caller simply didn't touch this time (protocol.md ADR-0035,
  effort-less model switch). A key present but malformed is dropped by
  the sanitizer above and therefore ALSO treated as absent, not `nil` —
  sanitization cannot distinguish "omitted" from "rejected" once the
  field never enters `sanitized`.

  Also advances the pointer's `effort_revision` (issue #88, ふじ 2026-08-05
  spec) — a monotonic counter, NOT a timestamp, tracking the last time the
  sanitized `{effort, effort_source}` pair actually changed to a new valid
  (non-empty) value. A commit that only changes model/permission/sandbox
  leaves the revision untouched, and a commit that loses effort entirely
  (switch to an effort-less model) does not advance it either — an absent
  effort is not a "committed effort change". `launch_defaults` in
  `agents_channel.ex` uses this to pick the most recently effort-set agent
  across a persona's history.

  Callers performing a partial observation projection (such as
  `record_confirmed_permission_snapshot/3`) that must not touch the replace
  pair pass `preserve_replace_fields: true` in `opts`. Full effective reports
  from the wrapper pass no option (default `preserve_replace_fields: false`),
  keeping the #305 M4 absent-clears-pair semantics (issue #442).
  """
  def record_snapshot(agent_id, snapshot) do
    record_snapshot(agent_id, snapshot, [], __MODULE__)
  end

  def record_snapshot(agent_id, snapshot, server) when is_atom(server) or is_pid(server) do
    record_snapshot(agent_id, snapshot, [], server)
  end

  def record_snapshot(agent_id, snapshot, opts) when is_list(opts) do
    record_snapshot(agent_id, snapshot, opts, __MODULE__)
  end

  def record_snapshot(agent_id, snapshot, opts, server) when is_list(opts) do
    GenServer.cast(server, {:record_snapshot, agent_id, snapshot, opts})
  end

  @doc "Latest pointer `%{session_id, cwd, engine, snapshot, effort_revision}` for the agent, or nil."
  def get(agent_id, server \\ __MODULE__) do
    GenServer.call(server, {:get, agent_id})
  end

  def fetch(agent_id) do
    {:ok, get(agent_id)}
  catch
    :exit, _ -> {:error, :persistence_failed}
  end

  def external_launch(agent_id) do
    with {:ok, pointer} <- fetch(agent_id) do
      engine = pointer && pointer.engine
      {:ok, if(KaoiroServer.ExternalEngine.external?(engine), do: engine)}
    end
  end

  @doc "agent_id => %{session_id, cwd, engine, snapshot, effort_revision} for every known pointer."
  def all(server \\ __MODULE__) do
    GenServer.call(server, :all)
  end

  @doc """
  Removes the agent's pointer from memory + DETS. Idempotent — an unknown
  agent returns `:ok`. Synchronous so the operator-driven delete path in
  `agents_channel.ex` can wait for the purge before broadcasting
  `agent_deleted` (ADR-0030 D6).
  """
  def delete(agent_id, server \\ __MODULE__) do
    GenServer.call(server, {:delete, agent_id})
  end

  @doc """
  Explicitly nils out the agent's session_id while keeping cwd / engine /
  snapshot intact (ADR-0036 F4, phase-17 17-3). Distinct from `record/5`
  whose merge semantics interpret a nil session_id as "keep the existing
  session_id" so a session_id-bearing envelope without cwd cannot erase
  the cwd restore needs — that helper is the wrong tool for a fresh
  relaunch's explicit detach.

  Synchronous so the reset lifecycle (`KaoiroServer.SessionResets`) can
  await the detach before broadcasting `session_reset_completed`. Unknown
  agent = `:ok` no-op — a fresh spawn without a pointer never reaches
  this path in practice, but idempotence matches `delete/2`. Already-nil
  session_id is a no-op that does not rewrite DETS.
  """
  def detach_session(agent_id, server \\ __MODULE__) do
    GenServer.call(server, {:detach_session, agent_id})
  end

  @impl true
  def init({name, path}) do
    KaoiroServer.DetsStorePath.prepare_parent!(path)
    table = open_table(name, path)
    # The owner-only parent protects the post-open chmod window from foreign OS users.
    _ = File.chmod(path, 0o600)
    pointers = load_pointers(table)
    {:ok, %{table: table, pointers: pointers, next_effort_revision: next_revision_seed(pointers)}}
  end

  # Restart-surviving counter seed (issue #88): the next revision must stay
  # ahead of every value already on disk so a bump after a restart cannot
  # collide with (or rewind before) one issued in a prior process. Safe to
  # trust `effort_revision` here without re-validating: load_pointers
  # already ran every entry through sanitize_effort_revision/1, so this
  # only ever sees a non-negative integer or nil.
  defp next_revision_seed(pointers) do
    Enum.reduce(pointers, 0, fn {_agent_id, pointer}, acc ->
      max(acc, pointer[:effort_revision] || 0)
    end) + 1
  end

  # Defensive guard (ふじ review, non-blocker): a well-formed DETS row is
  # server-written and owner-only, but a corrupted/hand-edited file could
  # still carry a non-integer 6th element. Without this, next_revision_seed/1's
  # `+ 1` would raise ArithmeticError on init (Erlang term ordering puts any
  # non-number above every integer, so `max/2` would pick the bad value and
  # hand it straight to `+`), crash-looping the supervisor. Falls back to
  # nil (never-migrated) rather than crashing or fabricating a number.
  defp sanitize_effort_revision(revision) when is_integer(revision) and revision >= 0,
    do: revision

  defp sanitize_effort_revision(nil), do: nil

  defp sanitize_effort_revision(other) do
    Logger.warning("SessionPointers: dropped malformed effort_revision #{inspect(other)}")
    nil
  end

  # A corrupt/unreadable DETS file must not crash-loop the supervisor: the
  # pointer store is recoverable (the runner re-enumerates, ADR-0014 F2). On
  # a failed open, drop the file and recreate it empty.
  defp open_table(name, path) do
    case :dets.open_file(name, file: String.to_charlist(path)) do
      {:ok, ^name} ->
        name

      {:error, reason} ->
        Logger.warning("session pointer store unreadable (#{inspect(reason)}); recreating")

        File.rm(path)
        {:ok, ^name} = :dets.open_file(name, file: String.to_charlist(path))
        name
    end
  end

  # Fold the table into the in-memory map; an error tuple (corrupt mid-read)
  # degrades to an empty map rather than crashing init.
  defp load_pointers(table) do
    case :dets.foldl(
           fn
             # 6-tuple with effort_revision (issue #88, ふじ 2026-08-05
             # spec): current canonical shape. 5-tuple = pre-revision
             # record with resolved snapshot (ADR-0014 F1 追補, phase-15
             # D8), effort_revision nil (no committed effort history yet).
             # 4-tuple = pre-snapshot record, snapshot nil too. 3-tuple =
             # pre-engine record (ADR-0032 F8), engine nil too.
             {agent_id, session_id, cwd, engine, snapshot, effort_revision}, acc ->
               Map.put(acc, agent_id, %{
                 session_id: session_id,
                 cwd: cwd,
                 engine: engine,
                 snapshot: snapshot,
                 effort_revision: sanitize_effort_revision(effort_revision)
               })

             {agent_id, session_id, cwd, engine, snapshot}, acc ->
               Map.put(acc, agent_id, %{
                 session_id: session_id,
                 cwd: cwd,
                 engine: engine,
                 snapshot: snapshot,
                 effort_revision: nil
               })

             {agent_id, session_id, cwd, engine}, acc ->
               Map.put(acc, agent_id, %{
                 session_id: session_id,
                 cwd: cwd,
                 engine: engine,
                 snapshot: nil,
                 effort_revision: nil
               })

             {agent_id, session_id, cwd}, acc ->
               Map.put(acc, agent_id, %{
                 session_id: session_id,
                 cwd: cwd,
                 engine: nil,
                 snapshot: nil,
                 effort_revision: nil
               })
           end,
           %{},
           table
         ) do
      pointers when is_map(pointers) -> pointers
      {:error, _reason} -> %{}
    end
  end

  @impl true
  def handle_cast({:record, agent_id, session_id, cwd, engine, snapshot}, state) do
    persist_pointer(state, agent_id, session_id, cwd, engine, snapshot)
  end

  def handle_cast({:record_session, agent_id, session_id, cwd, engine}, state) do
    launch_cwd = get_in(state.pointers, [agent_id, :cwd]) || cwd
    launch_engine = get_in(state.pointers, [agent_id, :engine])
    snapshot = get_in(state.pointers, [agent_id, :snapshot]) || %{}

    cond do
      KaoiroServer.ExternalEngine.external?(launch_engine) ->
        persist_pointer(state, agent_id, session_id, launch_cwd, launch_engine, nil)

      KaoiroServer.ExternalEngine.external?(engine) ->
        {:noreply, state}

      not is_map_key(snapshot, "grok_launch_network") ->
        persist_pointer(state, agent_id, session_id, launch_cwd, engine, nil)

      # The launch network belongs to the engine the runner started, so a
      # report cannot move it to another engine.
      launch_engine == "grok" ->
        persist_pointer(state, agent_id, session_id, launch_cwd, launch_engine, nil)

      # An older server let the engine change; drop the key it left behind.
      true ->
        snapshot = Map.delete(snapshot, "grok_launch_network")
        persist_pointer(state, agent_id, session_id, launch_cwd, engine, snapshot)
    end
  end

  def handle_cast({:record_antigravity_model, agent_id, sid, fields}, state) do
    with %{engine: "antigravity", session_id: ^sid, snapshot: snapshot} <-
           Map.get(state.pointers, agent_id),
         true <- antigravity_raw_cell?(snapshot) do
      handle_cast(
        {:record_snapshot, agent_id, fields, [preserve_replace_fields: true]},
        state
      )
    else
      _ -> {:noreply, state}
    end
  end

  def handle_cast({:record_snapshot, agent_id, snapshot}, state) do
    handle_cast({:record_snapshot, agent_id, snapshot, []}, state)
  end

  def handle_cast({:record_snapshot, agent_id, snapshot, opts}, state) do
    case sanitize_snapshot(snapshot) do
      nil ->
        # Non-map snapshot: defensive drop (fail-closed). The wrapper_channel
        # ingest already gates non-maps, but repeating the invariant here
        # keeps future callers from bypassing it.
        {:noreply, state}

      sanitized ->
        # Snapshot-only update: no-op unless the agent already has a pointer
        # (the initial pointer is seeded by an envelope-driven `record_session` call).
        confirmed_sid = opts[:antigravity_session]

        case Map.get(state.pointers, agent_id) do
          nil ->
            {:noreply, state}

          %{engine: engine, session_id: sid}
          when not is_nil(confirmed_sid) and (engine != "antigravity" or sid != confirmed_sid) ->
            {:noreply, state}

          existing ->
            merged = merge_snapshot(existing.snapshot || %{}, sanitized, opts)

            {effort_revision, next_effort_revision} =
              bump_effort_revision(existing, merged, state.next_effort_revision, opts)

            new_pointer = %{
              existing
              | snapshot: merged,
                effort_revision: effort_revision
            }

            if existing == new_pointer do
              {:noreply, state}
            else
              :ok =
                :dets.insert(
                  state.table,
                  {agent_id, existing.session_id, existing.cwd, existing.engine, merged,
                   effort_revision}
                )

              {:noreply,
               %{
                 state
                 | pointers: Map.put(state.pointers, agent_id, new_pointer),
                   next_effort_revision: next_effort_revision
               }}
            end
        end
    end
  end

  defp persist_pointer(state, agent_id, session_id, cwd, engine, snapshot) do
    existing = Map.get(state.pointers, agent_id, %{})
    session_id = session_id || Map.get(existing, :session_id)
    cwd = cwd || Map.get(existing, :cwd)
    engine = engine || Map.get(existing, :engine)
    snapshot = snapshot || Map.get(existing, :snapshot)
    effort_revision = Map.get(existing, :effort_revision)

    pointer = %{
      session_id: session_id,
      cwd: cwd,
      engine: engine,
      snapshot: snapshot,
      effort_revision: effort_revision
    }

    if existing == pointer do
      {:noreply, state}
    else
      :ok =
        :dets.insert(state.table, {agent_id, session_id, cwd, engine, snapshot, effort_revision})

      {:noreply, %{state | pointers: Map.put(state.pointers, agent_id, pointer)}}
    end
  end

  @impl true
  def handle_call({:get, agent_id}, _from, state) do
    {:reply, Map.get(state.pointers, agent_id), state}
  end

  def handle_call(:all, _from, state) do
    {:reply, state.pointers, state}
  end

  def handle_call({:delete, agent_id}, _from, state) do
    :ok = :dets.delete(state.table, agent_id)
    {:reply, :ok, %{state | pointers: Map.delete(state.pointers, agent_id)}}
  end

  def handle_call({:detach_session, agent_id}, _from, state) do
    case Map.get(state.pointers, agent_id) do
      nil ->
        {:reply, :ok, state}

      %{session_id: nil} ->
        {:reply, :ok, state}

      existing ->
        new_pointer = %{existing | session_id: nil}

        :ok =
          :dets.insert(
            state.table,
            {agent_id, nil, existing.cwd, existing.engine, existing.snapshot,
             existing.effort_revision}
          )

        {:reply, :ok, %{state | pointers: Map.put(state.pointers, agent_id, new_pointer)}}
    end
  end

  @impl true
  def terminate(_reason, state) do
    :dets.close(state.table)
  end

  defp default_path do
    Application.get_env(:kaoiro_server, :session_pointers_path) ||
      KaoiroServer.DetsStorePath.default_path("session_pointers.dets")
  end

  # effort_revision bump rule (issue #88, ふじ 2026-08-05 spec). Advances
  # ONLY when:
  #   (a) the merged {effort, effort_source} pair actually changes AND
  #       the new effort is valid (non-empty), or
  #   (b) this pointer predates the feature (effort_revision nil) and the
  #       new commit carries a valid effort — lazy migration on the next
  #       normal commit, regardless of whether the pair itself changed.
  # Tying the bump to the WHOLE snapshot (model/permission/sandbox also
  # commit through this same cast) would let an unrelated field change make
  # an agent look like the persona's most recent effort pick; tying it to a
  # transition INTO an invalid/absent effort (switching to an effort-less
  # model) would advance the revision past a value `launch_defaults` can no
  # longer read back from this pointer's current snapshot. `launch_defaults`
  # additionally re-validates effort at read time (defensive skip of
  # malformed/empty entries), so a revision left stale by such a transition
  # is simply not selected there rather than pointing at nothing.
  defp bump_effort_revision(existing, merged, next_revision, opts) do
    preserve? = Keyword.get(opts, :preserve_replace_fields, false) == true
    old_snapshot = existing.snapshot || %{}
    old_pair = {Map.get(old_snapshot, "effort"), Map.get(old_snapshot, "effort_source")}
    new_effort = Map.get(merged, "effort")
    new_pair = {new_effort, Map.get(merged, "effort_source")}
    valid_new_effort? = is_binary(new_effort) and new_effort != ""

    cond do
      valid_new_effort? and old_pair != new_pair ->
        {next_revision, next_revision + 1}

      not preserve? and is_nil(existing.effort_revision) and valid_new_effort? ->
        {next_revision, next_revision + 1}

      true ->
        {existing.effort_revision, next_revision}
    end
  end

  # Snapshot sanitizer (ADR-0014 F1 追補, resume-privilege-restoration 藤 D2).
  # Keeps only the known 8 ResolvedSnapshotExt fields whose values pass their
  # closed-enum / boolean / non-empty-string guard. Unknown or malformed
  # entries are dropped with a warn so `record_snapshot`'s downstream
  # relay (`build_restore_payload` / `switch_payload` / reset broadcast)
  # cannot leak an invalid enum onto the wire. Non-map input returns nil,
  # letting the caller no-op instead of persisting garbage.
  #
  # Key normalization (phase-22 藤 R1): output uses the CANONICAL string
  # key (wire form). Input may arrive atom-keyed (unit tests) or string-
  # keyed (JSON envelope ingest); the sanitizer walks the known fields
  # in a fixed order and, for each field, prefers the string-keyed value
  # (canonical) over the atom-keyed value (test convenience). If BOTH
  # keys exist and their values differ, the string key wins and a warn
  # names the conflict. This closes the "Phoenix JSON relay collapses
  # atom+string into one key with an indeterminate winner" hole 藤 flagged.
  # (Priority is string-first regardless of validity: an invalid string
  # value drops the field even when an atom-keyed value would have passed
  # — test-pinned to keep behavior deterministic.)
  @snapshot_known_fields ~w(model model_source effort effort_source
                            permission_mode sandbox network_access approval)a
  # See `record_snapshot/3` moduledoc: every known field merges (preserves
  # its previous value when a report omits it) except `effort`/
  # `effort_source`, which replace as a pair (issue #305 M4).
  @snapshot_replace_fields ~w(effort effort_source)
  @snapshot_sandbox_values ~w(read-only workspace-write danger-full-access)
  @snapshot_permission_mode_values ~w(default acceptEdits bypassPermissions
                                       plan dontAsk auto)
  @snapshot_model_source_values ~w(launch env config default)
  # Antigravity-only approval axis (ADR-0057 F4c). "on-failure" is
  # deliberately excluded: this engine rejects it at spawn.
  @snapshot_approval_values ~w(untrusted on-request local never)

  def record_antigravity_model(agent_id, sid, fields)
      when is_binary(sid) and sid != "" and is_map(fields) do
    case antigravity_model_pair(fields) do
      nil -> :ok
      pair -> GenServer.cast(__MODULE__, {:record_antigravity_model, agent_id, sid, pair})
    end
  end

  def antigravity_reset_pointer(agent_id, sid, effective) do
    with %{} = pair <- antigravity_model_pair(effective),
         %{engine: "antigravity", session_id: ^sid, snapshot: snapshot} = pointer <-
           get(agent_id),
         true <- antigravity_raw_cell?(snapshot),
         ^pair <- antigravity_model_pair(snapshot) do
      {:ok, pointer}
    else
      _ -> {:error, :unsupported_session_reset}
    end
  end

  defp antigravity_model_pair(%{"model" => model, "model_source" => source})
       when is_binary(model) and model != "" and source in @snapshot_model_source_values and
              (source != "default" or model == "default"),
       do: %{"model" => model, "model_source" => source}

  defp antigravity_model_pair(_), do: nil

  @antigravity_raw_cell ~w(sandbox approval network_access antigravity_raw_network)
  def antigravity_restore_snapshot(snapshot) do
    launch = snapshot["antigravity_launch"]
    # A later write can clear the raw marker without undoing confirmation.
    complete? = Enum.all?(~w(sandbox approval network_access), &Map.has_key?(snapshot, &1))

    if not complete? and antigravity_raw_cell?(launch),
      do: Map.merge(snapshot, Map.take(launch, @antigravity_raw_cell)),
      else: snapshot
  end

  defp antigravity_raw_cell?(%{
         "sandbox" => sandbox,
         "approval" => approval,
         "network_access" => raw,
         "antigravity_raw_network" => raw
       })
       when sandbox in @snapshot_sandbox_values and approval in @snapshot_approval_values and
              is_boolean(raw),
       do: true

  defp antigravity_raw_cell?(_), do: false

  # `record_snapshot/3` moduledoc: field-level merge with one replace-pair
  # exception. Building the merge base from `existing` first and layering
  # `sanitized` on top preserves every field `sanitized` omits EXCEPT
  # `@snapshot_replace_fields`, which `sanitized` decides outright (absent
  # there means absent in the result, i.e. cleared).
  # Callers performing a partial projection pass `preserve_replace_fields: true`
  # in opts to retain existing effort/effort_source (issue #442).
  defp merge_snapshot(existing, sanitized, opts) do
    preserve? = Keyword.get(opts, :preserve_replace_fields, false) == true

    base =
      if preserve? do
        existing
      else
        Map.drop(existing, @snapshot_replace_fields)
      end

    merged = Map.merge(base, sanitized)

    cond do
      opts[:antigravity_session] ->
        Map.put(merged, "antigravity_raw_network", sanitized["network_access"])

      Enum.any?(~w(sandbox network_access approval), &Map.has_key?(sanitized, &1)) ->
        Map.delete(merged, "antigravity_raw_network")

      true ->
        merged
    end
  end

  defp sanitize_snapshot(snapshot) when is_map(snapshot) do
    {out, seen_keys} =
      Enum.reduce(
        @snapshot_known_fields,
        {%{}, MapSet.new()},
        &normalize_snapshot_field(&1, snapshot, &2)
      )

    # Warn once per remaining unknown / unrecognized key. Iterating the
    # input map here (not inside the field loop) so a duplicate atom /
    # string pair for a known field counts as ONE known field, not two
    # unknowns.
    for {k, _v} <- snapshot, not MapSet.member?(seen_keys, k) do
      Logger.warning("SessionPointers: dropped unknown snapshot field #{inspect(k)}")
    end

    out
  end

  defp sanitize_snapshot(_), do: nil

  defp normalize_snapshot_field(field, snapshot, {acc, seen}) do
    string_key = Atom.to_string(field)
    string_present = Map.has_key?(snapshot, string_key)
    atom_present = Map.has_key?(snapshot, field)

    cond do
      string_present and atom_present ->
        string_value = Map.get(snapshot, string_key)
        atom_value = Map.get(snapshot, field)

        if string_value != atom_value do
          Logger.warning(
            "SessionPointers: duplicate snapshot field " <>
              "#{inspect(string_key)} with divergent values: " <>
              "string=#{inspect(string_value)} vs atom=#{inspect(atom_value)}; " <>
              "keeping string (wire canonical)"
          )
        end

        acc = put_valid_snapshot_field(acc, field, string_key, string_value)
        {acc, seen |> MapSet.put(string_key) |> MapSet.put(field)}

      string_present ->
        value = Map.get(snapshot, string_key)
        acc = put_valid_snapshot_field(acc, field, string_key, value)
        {acc, MapSet.put(seen, string_key)}

      atom_present ->
        value = Map.get(snapshot, field)
        acc = put_valid_snapshot_field(acc, field, string_key, value)
        {acc, MapSet.put(seen, field)}

      true ->
        {acc, seen}
    end
  end

  defp put_valid_snapshot_field(acc, field, string_key, value) do
    if snapshot_field_valid?(field, value) do
      Map.put(acc, string_key, value)
    else
      Logger.warning(
        "SessionPointers: dropped invalid snapshot field " <>
          "#{inspect(string_key)}=#{inspect(value)}"
      )

      acc
    end
  end

  defp snapshot_field_valid?(:sandbox, value),
    do: is_binary(value) and value in @snapshot_sandbox_values

  defp snapshot_field_valid?(:permission_mode, value),
    do: is_binary(value) and value in @snapshot_permission_mode_values

  defp snapshot_field_valid?(:model_source, value),
    do: is_binary(value) and value in @snapshot_model_source_values

  defp snapshot_field_valid?(:effort_source, value),
    do: is_binary(value) and value in @snapshot_model_source_values

  defp snapshot_field_valid?(:network_access, value), do: is_boolean(value)

  defp snapshot_field_valid?(:approval, value),
    do: is_binary(value) and value in @snapshot_approval_values

  defp snapshot_field_valid?(:model, value),
    do: is_binary(value) and value != ""

  defp snapshot_field_valid?(:effort, value),
    do: is_binary(value) and value != ""
end
