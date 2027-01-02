defmodule KaoiroServer.AgentStates do
  @moduledoc """
  Holds the latest envelope per agent_id.

  State *derivation* happens in the wrapper; the server only stores and
  fans out, staying agent-agnostic (docs/architecture/system-overview.md). The map
  lets a late-joining client start from the current picture instead of
  waiting for the next state change.

  Each entry also keeps an in-memory ring buffer of the agent's transcript
  (`log` / `result` envelopes, ADR-0012) so an operator that joins or
  reloads recovers the recent transcript, plus the agent's **per-pane
  inter-agent projection** (`ia`, ADR-0051 D3-1) keyed by the server
  ingress stamp. Both are memory-only and vanish on restart; the source of
  truth is the wrapper host's composite SSOT (engine transcript + IA
  sidecar) and a restarted server rebuilds them through the hydration
  handshake (D2). `put/2` updates the latest state without touching
  history; `append_log/2` appends a reply line and never changes the
  latest state; `upsert_ia/4` upserts one IA envelope into one pane.
  `clear_other_sessions/2` drops the history lines outside the agent's
  current session (issue #48), leaving the latest state untouched.
  `delete/1` removes a disconnected agent's entry entirely (issue #14).

  phase-17 chunk δ (17-7) adds `session_boundary` marker envelopes to
  the history (ADR-0036 F3). `append_boundary/2` (used for `new` mode)
  pushes a marker onto the history and, when the marker's to_session_id
  is nil (Codex lazy采番), stashes the request_id in
  `pending_boundary_patch` so `patch_boundary_to_session_id/2` can
  fill it in later when the fresh session's first envelope arrives at
  `WrapperChannel`. `/clear` mode drops every prior line and leaves the
  marker as the sole surviving entry via `clear_history_with_boundary/2`
  (ADR-0036 F3 復元, 2026-07-24); IA is hidden per-pane by
  `ClearWatermarks` at read time instead. Same nil-to_session_id
  stash behaviour applies. The pending-patch stash is per-agent; the
  SessionResets lock already prevents overlapping resets from racing
  here.

  ## Projection lifecycle (ADR-0051 D2 / D4)

  Two values live beside the agent map and share its lifetime, so that
  losing this process is indistinguishable from losing the projection:

  - `epoch` — an opaque id minted in `init/1`. It rides the operator
    `history` push so a stale dashboard tab can tell "the projection I
    merged against no longer exists" from "same projection, merge as
    usual" (D4). A restart-colliding counter or clock would not, hence
    a random id.
  - `hydration` — per agent, one of `:unhydrated` (absent from the map),
    `{:in_flight, replay_id, owner}` or `:hydrated`. `hydration_verdict/3`
    decides at wrapper join whether a replay is required and, when it is,
    mints the server-side `replay_id` both sides use for the whole
    attempt. `complete_hydration/4` is a CAS: only the attempt that is
    still recorded may flip to `:hydrated`, so a stale connection's
    completion cannot claim a newer attempt.

  The one server-derived exception is `disconnected` (specs/protocol.md):
  `disconnect/3` overlays it when the wrapper channel that wrote the
  latest envelope terminates. Each entry remembers its owner (channel
  pid) so a stale terminate arriving after a reconnect cannot clobber
  the new connection's state.
  """

  use GenServer

  require Logger

  alias KaoiroServer.TransportLimits
  alias KaoiroServer.DisconnectAttribution
  alias KaoiroServer.ExternalEngine
  alias KaoiroServer.PermissionModes
  alias KaoiroServer.PermissionRecovery
  alias KaoiroServer.MarkdownText

  @max_markers 3
  @marker_reason_bytes 512
  @marker_timeout 1_000

  # Wrapper connections may be unauthenticated (dev mode), so cap the map
  # to keep fabricated agent_ids from growing memory without bound.
  @max_agents 1000
  @max_return_notice_targets 50
  @return_notice_ms 60_000
  @wrapper_live_states ~w(idle sending thinking tool_running waiting_permission
                          waiting_question waiting_input done error)

  # Base envelope cap per agent (ADR-0012 history A). Newest-first in
  # storage; reversed to chronological order when served. ADR-0051 D6
  # drops the former `inter_agent_message` cap exemption (#102): IA now
  # lives in the per-pane projection below, and the FINAL merged
  # projection — not each source — is what carries the cap.
  @max_history 200

  # Per-pane IA projection cap. The merged projection is capped again at
  # read time (agents_channel `merged_histories/0`); this one only keeps a
  # single pane's map from growing without bound between merges.
  @max_ia 200
  @disconnect_intent_ttl_ms 30_000
  @disconnect_precedence ~w(operator runner agent_self)

  # Pending interactions (ADR-0022 / ADR-0027). Only a `state_change` ends one
  # by omission; any other stored type keeps what the agent is blocked on.
  @pending_keys ~w(pending_permission pending_question)

  # issue 2249: what a refusal leaves on display. Only keys that no check of the
  # server reads: a kept engine, capability or permission key would change what
  # a command answers after a refusal (issue 1657).
  @refusals ~w(attach_rejected instruction_rejected)
  @display_keys ~w(rate_limits context context_budget model effort)

  @wire_projection_bytes TransportLimits.snapshot_payload_budget(
                           "snapshot",
                           "agents",
                           %{"snapshot_incomplete" => true}
                         )

  @doc """
  Starts the store. Besides `:name` and `:now_ms`, two callbacks supplied by the
  web layer (as `PlannedDisconnects` takes `:on_timeout`) let the store announce
  an agent that becomes visible to viewers (issue 482):

    * `:visible?` - `(envelope | nil -> boolean)`, whether a viewer may see an
      agent whose latest envelope is this one;
    * `:on_viewer_visible` - `(agent_id -> any)`, called once when an agent turns
      from hidden to visible.

  Both run inside this process, so neither may call `AgentStates` or do I/O that
  can block, and a failure of either is logged and dropped: the stored entry
  and the reply are exactly what they would have been without them.
  """
  def start_link(opts) do
    name = Keyword.get(opts, :name, __MODULE__)

    arg = %{
      now_ms: Keyword.get(opts, :now_ms),
      visible?: Keyword.get(opts, :visible?),
      on_viewer_visible: Keyword.get(opts, :on_viewer_visible),
      marker_broadcast: Keyword.get(opts, :marker_broadcast)
    }

    GenServer.start_link(__MODULE__, arg, name: name)
  end

  @doc """
  Stores `envelope` as the latest for its agent_id (synchronous).
  `opts[:owner]` records the writing channel pid (used by `disconnect/3`);
  `opts[:server]` overrides the GenServer (tests). Returns
  `{:error, :too_many_agents}` when a new agent_id would exceed the cap;
  updates to known agent_ids always succeed. An envelope whose type is not
  `state_change` keeps the stored `ext.pending_permission` /
  `ext.pending_question` it does not carry itself, while the same owner
  continues the same session.
  """
  def put(%{"agent_id" => agent_id} = envelope, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    owner = Keyword.get(opts, :owner)
    GenServer.call(server, {:put, agent_id, envelope, owner})
  end

  # `:named` is `named_keys/1` of the wrapper's own envelope. Normalization and
  # the external engine projection can drop a key before it arrives here.
  @doc false
  def put_with_delivery_policy(%{"agent_id" => agent_id} = envelope, initial_view, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    owner = Keyword.get(opts, :owner)
    result = if opts[:take_return_notice], do: :with_return_notice, else: :envelope
    named = Keyword.get_lazy(opts, :named, fn -> named_keys(envelope) end)
    GenServer.call(server, {:put, agent_id, envelope, owner, initial_view, result, named})
  end

  @doc """
  What the envelope's `ext` speaks about by having the key, whatever its value:
  the `capabilities` and a permission `recovery`.
  """
  def named_keys(envelope) do
    %{
      capabilities: Map.has_key?(ext_map(envelope), "session_capabilities"),
      recovery: PermissionRecovery.named?(envelope)
    }
  end

  @doc """
  The latest envelope for the checks of `set_permission`, with the `ref` of the
  agent's permission block if those checks had to rely on its record: the
  envelope names neither the engine nor the capabilities then. `nil` for an
  unknown agent.
  """
  def permission_view(agent_id), do: GenServer.call(__MODULE__, {:permission_view, agent_id})

  @doc "Whether `ref` still stands for the block that the agent's live connection reported."
  def recovery_current?(agent_id, ref, timeout),
    do: GenServer.call(__MODULE__, {:recovery_current?, agent_id, ref}, timeout)

  @doc false
  def stage_return_notice(agent_id, owner, disconnected_at, targets, server \\ __MODULE__) do
    GenServer.call(server, {:stage_return_notice, agent_id, owner, disconnected_at, targets})
  end

  @doc false
  def return_notice_allowed?(agent_id, owner, peer, server \\ __MODULE__) do
    GenServer.call(server, {:return_notice_allowed?, agent_id, owner, peer})
  end

  @doc """
  Appends `envelope` (a `log` / `result` transcript line) to the agent's
  history ring buffer without touching its latest state. `:ok` when the
  agent is known, `:noop` otherwise (a reply before any state arrived).
  """
  def append_log(%{"agent_id" => agent_id} = envelope, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:append_log, agent_id, envelope})
  end

  @doc """
  Per-pane inter-agent upsert (ADR-0051 D3-1). `pane_agent_id` is the
  agent whose transcript pane should show `envelope`; `stamp` is the
  server ingress order tuple allocated by `KaoiroServer.IngressOrder`.
  Identity is `{stamp, pane_agent_id}` — the sender and receiver copies of
  one message share a stamp and differ only by pane, and a replay retry
  lands on the same key, so both are idempotent.

  Deliberately NOT keyed by `conversation_id|turn_number`: server-
  synthesized notices are always `turn_number: 0` and can occur several
  times in the same conversation and pane, which would collide.

  `:ok` when the pane's agent is known, `:noop` otherwise.
  """
  def upsert_ia(pane_agent_id, {us, seq} = stamp, envelope, opts \\ [])
      when is_binary(pane_agent_id) and is_integer(us) and is_integer(seq) and is_map(envelope) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:upsert_ia, pane_agent_id, stamp, envelope})
  end

  @doc """
  Overlays `disconnected` onto `agent_id`'s latest envelope, but only
  when `owner` still owns the entry (reconnect-race guard). Returns
  `{:ok, envelope}` with the derived envelope to broadcast, or `:noop`.
  """
  def disconnect(agent_id, owner, ts, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    planned? = Keyword.get(opts, :planned, false)
    external_engine = Keyword.get(opts, :external_engine)
    GenServer.call(server, {:disconnect, agent_id, owner, ts, planned?, external_engine})
  end

  @doc "Records one owner-bound disconnect intent after validating its closed origin/reason pair."
  def record_disconnect_intent(agent_id, origin, reason, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    expected_owner = Keyword.get(opts, :owner)
    GenServer.call(server, {:record_disconnect_intent, agent_id, expected_owner, origin, reason})
  end

  @doc """
  Overlays `control_wire` (a wire-shaped `PermissionControlExt` map, string
  keys) onto `agent_id`'s latest envelope's `ext.permission_control`, the
  second server-derived exception alongside `disconnect/3` above (issue
  #305 M5, ふじ round 1: "fuji accepted request is projected without
  wrapper echo"). protocol.md: "The server projects its authoritative
  latest request to operator snapshots/live state so reloads and other
  clients see pending requests even before a wrapper report arrives" — an
  accepted `set_permission` must be visible in `snapshot/1` immediately,
  not only once the wrapper's own envelope echoes it back. Every other
  `ext` field and the rest of the envelope (state/payload/history) is left
  untouched. `:noop` when the agent is unknown (should not happen in
  practice: `set_permission`'s own handler already required a known
  connected agent before calling this).
  """
  def overlay_delivery_policy(agent_id, view, opts \\ []) do
    GenServer.call(
      Keyword.get(opts, :server, __MODULE__),
      {:overlay_delivery_policy, agent_id, view}
    )
  end

  def overlay_permission_control(agent_id, control_wire, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:overlay_permission_control, agent_id, control_wire})
  end

  @doc """
  Drops the agent's history lines that do NOT belong to its current
  session — the `session_id` of its latest state envelope. Lines tagged
  with a different session_id (or with none) are removed; the current
  ones stay (issue #48). Returns `{:ok, session_id}` with the surviving
  session for the caller to broadcast, or `:noop` when the agent is
  unknown or its current session_id is not known yet. Touches history
  only; the latest state is left intact.
  """
  def clear_other_sessions(agent_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:clear_other_sessions, agent_id})
  end

  @doc "Reads the current non-empty session_id without mutating history."
  def current_session_id(agent_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:current_session_id, agent_id})
  end

  @doc "CAS variant: clears only when the current session still equals `sid`."
  def clear_other_sessions(agent_id, sid, opts) when is_binary(sid) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:clear_other_sessions, agent_id, sid})
  end

  @doc """
  Drops the whole display projection — the replayable reply log AND the
  per-pane IA map — leaving the latest state untouched (issue #50,
  ADR-0014 phase-2). Before ADR-0051 the IA lines survived here because a
  durable server ledger owned them; now the wrapper's sidecar re-projects
  them through `replay_ia` in the same replay window, so keeping the old
  copies would double every restored bubble. `:ok` when the agent is
  known, `:noop` otherwise.
  """
  def reset_history(agent_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:reset_history, agent_id})
  end

  @doc """
  Appends a `session_boundary` marker envelope onto the agent's history
  (ADR-0036 F3, phase-17 17-7). Used for the `new` reset mode: the
  existing display log survives, the marker is added at the end. When
  the marker's `payload.to_session_id` is nil (Codex lazy采番) the
  request_id is stashed in `pending_boundary_patch` so
  `patch_boundary_to_session_id/2` can fill it in on the fresh session's
  first envelope. `:ok` when the agent is known, `:noop` otherwise.
  """
  def append_boundary(agent_id, marker_envelope, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:append_boundary, agent_id, marker_envelope})
  end

  @doc """
  `/clear` projection-reset primitive (ADR-0036 F3): drops ALL history and
  places a single `session_boundary` marker envelope as the sole line,
  atomically. `/new` keeps history and calls `append_boundary/3` instead.
  The per-pane IA map is not touched here — the reload path filters it via
  `ClearWatermarks`, which `SessionResets` records alongside this call.
  Same nil-to_session_id → pending stash behaviour as `append_boundary/2`.
  """
  def clear_history_with_boundary(agent_id, marker_envelope, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:clear_history_with_boundary, agent_id, marker_envelope})
  end

  @doc """
  Fills the boundary marker's `to_session_id` for a Codex lazy采番 reset
  (ADR-0036 F3, phase-17 17-7). Called from `WrapperChannel` on every
  envelope carrying a `session_id`; no-op unless a pending patch is
  stashed (normal restart / no reset in flight) so the extra call is
  cheap on the hot path. Finds the boundary marker whose payload
  request_id matches the stash, overwrites its `to_session_id`, clears
  the stash. `:ok` on patch, `:noop` when no pending stash / no
  matching marker.
  """
  def patch_boundary_to_session_id(agent_id, session_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:patch_boundary_to_session_id, agent_id, session_id})
  end

  @doc """
  Removes a `disconnected` agent's entry entirely (issue #14). Only
  deletes when the latest state is `disconnected` so a live agent cannot
  be dropped from under its wrapper; returns `{:error, :not_disconnected}`
  otherwise and `{:error, :unknown_agent}` when absent.
  """
  def delete(agent_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:delete, agent_id})
  end

  @doc "Returns the agent_id => latest envelope map."
  def snapshot(server \\ __MODULE__) do
    GenServer.call(server, :snapshot)
  end

  @doc false
  def push_snapshot, do: GenServer.call(__MODULE__, :push_snapshot, 200)

  @doc """
  The envelope map plus whether `owner` itself reported the current entry of
  `agent_id`, with a state other than `disconnected`.

  An entry outlives its connection, so a replacement channel can find the
  previous channel's envelope under its own id. Both values come from one
  call, so the answer always describes the returned envelope.
  """
  def directory_snapshot(agent_id, owner, server \\ __MODULE__) do
    GenServer.call(server, {:directory_snapshot, agent_id, owner})
  end

  @doc "Raw states and their recorded external disconnect IDs for an operator join."
  def operator_snapshot(server \\ __MODULE__), do: GenServer.call(server, :operator_snapshot)

  @doc """
  Returns the bounded join-time wire projection without changing the
  control-plane snapshot used by session-reset checks.
  """
  def wire_projection, do: snapshot() |> wire_projection()

  def wire_projection(envelopes, external_engines \\ %{}) when is_map(envelopes) do
    {agents, incomplete?, _bytes} =
      envelopes
      |> Enum.sort_by(fn {agent_id, envelope} ->
        {if(pending_envelope?(envelope), do: 0, else: 1), agent_id}
      end)
      |> Enum.reduce({%{}, false, 0}, fn {agent_id, envelope}, {agents, incomplete?, bytes} ->
        engine = external_engines[agent_id]
        envelope = project_disconnect_engine(envelope, engine)
        entry_bytes = wire_entry_bytes(agent_id, envelope)

        cond do
          map_size(agents) >= TransportLimits.wire_projection_agents() ->
            {agents, true, bytes}

          bytes + entry_bytes + 1 <= @wire_projection_bytes ->
            {Map.put(agents, agent_id, envelope), incomplete?, bytes + entry_bytes}

          pending_envelope?(envelope) ->
            {agents, true, bytes}

          true ->
            compacted = envelope |> compact_envelope() |> project_disconnect_engine(engine)
            compacted_bytes = wire_entry_bytes(agent_id, compacted)

            if bytes + compacted_bytes + 1 <= @wire_projection_bytes do
              {Map.put(agents, agent_id, compacted), true, bytes + compacted_bytes}
            else
              {agents, true, bytes}
            end
        end
      end)

    payload = if incomplete?, do: incomplete_payload(agents), else: %{"agents" => agents}

    {agents, incomplete?} =
      if TransportLimits.snapshot_frame_fits?("snapshot", payload) do
        {agents, incomplete?}
      else
        {%{}, true}
      end

    if incomplete? do
      Logger.warning("AgentStates: join snapshot is incomplete after wire projection")
    end

    {agents, incomplete?}
  end

  @doc """
  Returns the agent_id => reply-log list map (chronological, oldest
  first). Agents with no history are omitted. Operator-only by policy;
  the caller (channel) enforces the role gate.
  """
  def histories(server \\ __MODULE__) do
    GenServer.call(server, :histories)
  end

  @doc """
  Returns the pane_agent_id => `[{stamp, envelope}]` IA projection
  (chronological by ingress stamp). Panes with no IA are omitted. The
  caller filters by `ClearWatermarks` in the same ordering domain and
  merges with `histories/1` (ADR-0051 D3-1 / D3-4).
  """
  def ia_projection(server \\ __MODULE__) do
    GenServer.call(server, :ia_projection)
  end

  @doc """
  The opaque id of this projection's lifetime (ADR-0051 D4). Changes on
  every `init/1`, so a container restart AND a lone crash of this process
  both invalidate a client's merge baseline.
  """
  def projection_epoch(server \\ __MODULE__) do
    GenServer.call(server, :projection_epoch)
  end

  @doc """
  Decides at wrapper join whether the agent's display projection needs a
  replay, and starts the attempt when it does (ADR-0051 D2).

  - `:hydrated` → `:not_required`; the wrapper skips the replay entirely,
    which is what keeps an ordinary reconnect against a live server from
    re-sending a transcript the server still holds.
  - anything else → mints a fresh `replay_id`, records
    `{:in_flight, replay_id, owner}` and returns `{:required, replay_id}`.
    `owner` is the joining channel pid; the CAS in `complete_hydration/4`
    and `release_hydration/3` compares against it.
  """
  def hydration_verdict(agent_id, owner, opts \\ []) when is_binary(agent_id) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:hydration_verdict, agent_id, owner})
  end

  @doc """
  True when `replay_id` + `owner` still name the recorded in-flight
  attempt. `replay_ia` uses it to refuse rows from a superseded attempt
  (ADR-0051 D3-3).
  """
  def hydration_in_flight?(agent_id, replay_id, owner, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:hydration_in_flight?, agent_id, replay_id, owner})
  end

  @doc """
  CAS completion of a replay attempt (ADR-0051 D2). Flips to `:hydrated`
  only when `{replay_id, owner}` matches the recorded attempt; `:stale`
  otherwise, so a completion from an older connection cannot mark a newer
  attempt done.
  """
  def complete_hydration(agent_id, replay_id, owner, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:complete_hydration, agent_id, replay_id, owner})
  end

  @doc """
  Wrapper channel teardown. An attempt still in flight for `owner` rolls
  back to `:unhydrated` so the next join re-requests it; a `:hydrated`
  projection stays hydrated (it is still on the server, and the wrapper
  that would have rebuilt it produced nothing while offline). A record
  owned by a different connection is left alone — the same stale-terminate
  guard `disconnect/3` applies to the latest state.
  """
  def release_hydration(agent_id, owner, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:release_hydration, agent_id, owner})
  end

  @doc """
  Forces the agent back to `:unhydrated` (ADR-0051 D2 追補). Used by the
  operator paths that point a wrapper at a DIFFERENT session — `restore`
  with a resume target and `resume_session` — where the current projection
  belongs to the session being left and must be rebuilt from the resumed
  transcript. `/new` and `/clear` deliberately do NOT call this: ADR-0036
  F3 defines their display outcome (keep / marker-only) and a replay would
  overwrite it.
  """
  def invalidate_hydration(agent_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:invalidate_hydration, agent_id})
  end

  @doc "Membership check without copying the whole map (relay guard)."
  def known?(agent_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:known?, agent_id})
  end

  @doc "Returns one agent's latest envelope without copying the whole snapshot."
  def get_envelope(agent_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:get_envelope, agent_id})
  end

  @doc false
  def permission_mode_support(agent_id) do
    GenServer.call(__MODULE__, {:permission_mode_support, agent_id})
  end

  @doc """
  True when `agent_id` has an entry whose owning channel is still alive —
  i.e. a wrapper is currently connected for it (ADR-0024 D5). Used at
  wrapper join to reject a second, concurrent connection for the same
  agent_id rather than silently last-write-wins clobbering the live one.
  A disconnected agent's owner pid is dead (its terminate already ran), so
  this returns false and a genuine reconnect is allowed.
  """
  def connected?(agent_id, opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, {:connected?, agent_id})
  end

  @doc "Returns the currently connected agent ids without exposing envelopes."
  def connected_ids(opts \\ []) do
    server = Keyword.get(opts, :server, __MODULE__)
    GenServer.call(server, :connected_ids)
  end

  @doc "Raise a marker from the owning wrapper channel."
  def raise_action_marker(agent_id, reason), do: marker_call({:raise_marker, agent_id, reason})

  @doc "Withdraw a marker from the owning wrapper channel."
  def withdraw_action_marker(agent_id, id),
    do: marker_call({:withdraw_marker, agent_id, id})

  @doc """
  Removes one marker of one agent for an operator, also while the agent is
  disconnected. The caller owns the role check. An id that is not open for
  this agent is `{:error, :unknown_action_marker}`.
  """
  def clear_action_marker(agent_id, id),
    do: marker_call({:clear_marker, agent_id, id})

  @doc """
  Operator-only projection, separate from the generic agent snapshot: the
  open markers (`agents`) and the pending requests (`requests`) per agent.
  """
  def action_marker_snapshot, do: marker_call(:action_marker_snapshot)

  defp marker_call(message) do
    GenServer.call(__MODULE__, message, @marker_timeout)
  catch
    :exit, {reason, {GenServer, :call, _}}
    when reason in [:timeout, :noproc, :normal, :shutdown] ->
      {:error, %{"reason" => "action_marker_unavailable"}}

    :exit, {{:shutdown, _}, {GenServer, :call, _}} ->
      {:error, %{"reason" => "action_marker_unavailable"}}
  end

  @impl true
  def init(arg) do
    now_ms = arg[:now_ms] || fn -> System.monotonic_time(:millisecond) end
    marker_broadcast = arg[:marker_broadcast]

    if Process.whereis(KaoiroServerWeb.Endpoint) do
      publish_marker_event(marker_broadcast, "action_marker_snapshot", %{
        "agents" => %{},
        "requests" => %{}
      })
    end

    {:ok,
     %{
       agents: %{},
       hydration: %{},
       epoch: new_epoch(),
       now_ms: now_ms,
       marker_broadcast: marker_broadcast,
       visible?: arg[:visible?] || fn _envelope -> false end,
       on_viewer_visible: arg[:on_viewer_visible] || fn _agent_id -> :ok end
     }}
  end

  @impl true
  def handle_call({:put, agent_id, envelope, owner}, from, state) do
    named = named_keys(envelope)
    handle_call({:put, agent_id, envelope, owner, nil, :ok, named}, from, state)
  end

  def handle_call(
        {:put, agent_id, report, owner, initial_view, result, named},
        _from,
        state
      ) do
    agents = state.agents

    if map_size(agents) >= @max_agents and not Map.has_key?(agents, agent_id) do
      {:reply, {:error, :too_many_agents}, state}
    else
      existing = Map.get(agents, agent_id)
      mode_support = permission_mode_support(report, existing, owner)

      carried = carried_ext(existing, report, owner)
      question_dialog = question_dialog?(report, named.capabilities, carried, existing)

      envelope =
        existing
        |> preserve_newer_permission_control(report)
        |> retain_ext(carried)

      prior = if existing, do: get_in(existing.envelope, ["ext", "delivery_policy"])

      # Choose inside the store call so an earlier policy refresh wins over
      # the channel's join seed; the returned broadcast uses that same view.
      prior =
        if result in [:envelope, :with_return_notice],
          do: prior || initial_view || KaoiroServer.DeliveryPolicies.State.view(nil, nil),
          else: prior

      envelope =
        case Map.get(envelope, "ext") do
          ext when is_map(ext) ->
            ext = Map.delete(ext, "delivery_policy")

            Map.put(
              envelope,
              "ext",
              if(prior, do: Map.put(ext, "delivery_policy", prior), else: ext)
            )

          _ when is_map(prior) ->
            Map.put(envelope, "ext", %{"delivery_policy" => prior})

          _ ->
            envelope
        end

      entry = %{
        envelope: envelope,
        owner: owner,
        permission_mode: {:live, mode_support},
        question_dialog: question_dialog,
        recovery: recovery_record(report, envelope, existing, owner, named.recovery),
        # Preserve any accumulated projection; put only refreshes latest state.
        history: entry_field(existing, :history, []),
        ia: entry_field(existing, :ia, %{}),
        action_markers: entry_field(existing, :action_markers, []),
        # pending_boundary_patch preserved across puts so a state_change
        # arriving between reset acquire and its confirming envelope does
        # not clear the stash (put/2 is called on every state_change).
        pending_boundary_patch: entry_field(existing, :pending_boundary_patch, nil),
        disconnect_intents: preserve_owner_intents(existing, owner),
        return_notice: entry_field(existing, :return_notice, nil)
      }

      {reply, entry} = put_result(result, entry, state.now_ms)
      {:reply, reply, put_agent(state, agent_id, entry)}
    end
  end

  def handle_call({:append_log, agent_id, envelope}, _from, state) do
    case state.agents do
      %{^agent_id => entry} ->
        # Newest-first, hard cap: IA no longer rides this list (ADR-0051
        # D3-1) so nothing here is exempt.
        history = Enum.take([envelope | entry.history], @max_history)
        {:reply, :ok, put_agent(state, agent_id, %{entry | history: history})}

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call({:upsert_ia, pane_agent_id, stamp, envelope}, _from, state) do
    case state.agents do
      %{^pane_agent_id => entry} ->
        ia = entry.ia |> Map.put(stamp, envelope) |> cap_ia()
        {:reply, :ok, put_agent(state, pane_agent_id, %{entry | ia: ia})}

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call(
        {:record_disconnect_intent, agent_id, expected_owner, origin, reason},
        _from,
        state
      ) do
    disconnect = %{"origin" => origin, "reason" => reason}

    case state.agents do
      %{^agent_id => %{owner: owner} = entry}
      when is_pid(owner) and (is_nil(expected_owner) or expected_owner == owner) ->
        if DisconnectAttribution.valid?(disconnect) and origin != "unplanned" do
          # Self intents need no TTL: all three CLIs await the ack, then immediately close the link.
          expires_at =
            if origin in ["operator", "runner"],
              do: state.now_ms.() + @disconnect_intent_ttl_ms,
              else: nil

          intent = %{owner: owner, disconnect: disconnect, expires_at: expires_at}
          intents = Map.put(entry.disconnect_intents, origin, intent)
          updated = %{entry | disconnect_intents: intents}
          updated = if stop_recorded?(updated), do: %{updated | return_notice: nil}, else: updated
          {:reply, :ok, put_agent(state, agent_id, updated)}
        else
          {:reply, {:error, :invalid_disconnect_intent}, state}
        end

      _ ->
        {:reply, {:error, :stale_disconnect_owner}, state}
    end
  end

  def handle_call({:disconnect, agent_id, owner, ts, planned?, engine}, _from, state) do
    case state.agents do
      %{^agent_id => %{envelope: envelope, owner: ^owner} = entry} ->
        disconnect = select_disconnect(entry.disconnect_intents, owner, state.now_ms.())
        derived = disconnected_envelope(envelope, ts, if(planned?, do: nil, else: disconnect))

        {_, support} = Map.get(entry, :permission_mode, {:live, :unavailable})

        updated =
          entry
          |> Map.put(:envelope, derived)
          |> Map.put(:disconnect_intents, %{})
          |> Map.put(:permission_mode, {:disconnected, support})
          |> Map.put(:return_notice, nil)
          |> Map.put(:return_notice_deadline, state.now_ms.() + @return_notice_ms)

        updated =
          if ExternalEngine.external?(engine),
            do: Map.put(updated, :disconnected_external_engine, engine),
            else: Map.delete(updated, :disconnected_external_engine)

        {:reply, {:ok, project_disconnect_engine(derived, engine)},
         put_agent(state, agent_id, updated)}

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call({:stage_return_notice, id, owner, disconnected_at, targets}, _from, state) do
    case state.agents[id] do
      %{
        owner: ^owner,
        envelope: %{"state" => "disconnected", "ts" => ^disconnected_at},
        return_notice_deadline: deadline
      } = entry ->
        if state.now_ms.() < deadline and not stop_recorded?(entry) do
          notice = {owner, deadline, Enum.take(targets, @max_return_notice_targets)}
          {:reply, :ok, put_agent(state, id, %{entry | return_notice: notice})}
        else
          {:reply, :noop, state}
        end

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call({:return_notice_allowed?, id, owner, peer}, _from, state) do
    allowed =
      case state.agents[id] do
        %{owner: ^owner, envelope: %{"state" => live_state}} = entry
        when live_state in @wrapper_live_states ->
          not stop_recorded?(entry) and Map.has_key?(state.agents, peer)

        _ ->
          false
      end

    {:reply, allowed, state}
  end

  def handle_call({:overlay_delivery_policy, agent_id, view}, _from, state) do
    case state.agents[agent_id] do
      %{envelope: envelope} = entry ->
        updated =
          Map.put(
            envelope,
            "ext",
            Map.put(Map.get(envelope, "ext", %{}), "delivery_policy", view)
          )

        {:reply, :ok, put_agent(state, agent_id, %{entry | envelope: updated})}

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call({:overlay_permission_control, agent_id, control_wire}, _from, state) do
    case state.agents do
      %{^agent_id => %{envelope: envelope} = entry} ->
        ext = Map.get(envelope, "ext", %{})
        updated = Map.put(envelope, "ext", Map.put(ext, "permission_control", control_wire))
        {:reply, :ok, put_agent(state, agent_id, %{entry | envelope: updated})}

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call({:clear_other_sessions, agent_id}, _from, state) do
    with %{^agent_id => %{envelope: env, history: history} = entry} <- state.agents,
         sid when is_binary(sid) and sid != "" <- Map.get(env, "session_id") do
      kept = Enum.filter(history, &(Map.get(&1, "session_id") == sid))
      {:reply, {:ok, sid}, put_agent(state, agent_id, %{entry | history: kept})}
    else
      _ -> {:reply, :noop, state}
    end
  end

  def handle_call({:current_session_id, agent_id}, _from, state) do
    reply =
      with %{envelope: env} <- Map.get(state.agents, agent_id),
           sid when is_binary(sid) and sid != "" <- Map.get(env, "session_id") do
        {:ok, sid}
      else
        _ -> :noop
      end

    {:reply, reply, state}
  end

  def handle_call({:clear_other_sessions, agent_id, expected_sid}, _from, state) do
    with %{^agent_id => %{envelope: env, history: history} = entry} <- state.agents,
         ^expected_sid <- Map.get(env, "session_id") do
      kept = Enum.filter(history, &(Map.get(&1, "session_id") == expected_sid))
      {:reply, {:ok, expected_sid}, put_agent(state, agent_id, %{entry | history: kept})}
    else
      _ -> {:reply, :noop, state}
    end
  end

  def handle_call({:reset_history, agent_id}, _from, state) do
    case state.agents do
      %{^agent_id => entry} ->
        {:reply, :ok, put_agent(state, agent_id, %{entry | history: [], ia: %{}})}

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call({:append_boundary, agent_id, marker}, _from, state) do
    case state.agents do
      %{^agent_id => entry} ->
        history = Enum.take([marker | entry.history], @max_history)
        pending = pending_patch_from(marker, entry.pending_boundary_patch)

        new_entry = %{entry | history: history, pending_boundary_patch: pending}
        {:reply, :ok, put_agent(state, agent_id, new_entry)}

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call({:clear_history_with_boundary, agent_id, marker}, _from, state) do
    case state.agents do
      %{^agent_id => entry} ->
        pending = pending_patch_from(marker, entry.pending_boundary_patch)

        new_entry = %{entry | history: [marker], pending_boundary_patch: pending}
        {:reply, :ok, put_agent(state, agent_id, new_entry)}

      _ ->
        {:reply, :noop, state}
    end
  end

  def handle_call({:patch_boundary_to_session_id, agent_id, session_id}, _from, state) do
    with %{^agent_id => %{pending_boundary_patch: request_id} = entry} <- state.agents,
         true <- is_binary(request_id),
         true <- is_binary(session_id) do
      patched_history = Enum.map(entry.history, &patch_marker(&1, request_id, session_id))

      new_entry = %{
        entry
        | history: patched_history,
          pending_boundary_patch: nil
      }

      {:reply, :ok, put_agent(state, agent_id, new_entry)}
    else
      _ -> {:reply, :noop, state}
    end
  end

  def handle_call({:delete, agent_id}, _from, state) do
    case state.agents do
      %{^agent_id => %{envelope: %{"state" => "disconnected"}} = entry} ->
        if entry.action_markers != [], do: publish_marker_bucket(state, agent_id, [])

        {:reply, :ok,
         %{
           state
           | agents: Map.delete(state.agents, agent_id),
             hydration: Map.delete(state.hydration, agent_id)
         }}

      %{^agent_id => _} ->
        {:reply, {:error, :not_disconnected}, state}

      _ ->
        {:reply, {:error, :unknown_agent}, state}
    end
  end

  def handle_call({:raise_marker, agent_id, input}, {owner, _}, state) do
    with {:ok, entry} <- marker_entry(state, agent_id, owner),
         {:ok, reason} <- marker_reason(input) do
      case Enum.find(entry.action_markers, &(&1["reason"] == reason)) do
        nil when length(entry.action_markers) == @max_markers ->
          {:reply, marker_error("marker_limit_reached", entry.action_markers), state}

        nil ->
          row = %{
            "id" => random_id(),
            "reason" => reason,
            "updated_at" => DateTime.utc_now() |> DateTime.to_iso8601()
          }

          markers = [row | entry.action_markers]
          publish_marker_bucket(state, agent_id, markers, row["id"])
          {:reply, marker_raised(row, markers), put_marker_bucket(state, agent_id, markers)}

        existing ->
          {:reply, marker_raised(existing, entry.action_markers), state}
      end
    else
      {:error, _} = error -> {:reply, error, state}
    end
  end

  def handle_call({:withdraw_marker, agent_id, id}, {owner, _}, state) do
    with {:ok, entry} <- marker_entry(state, agent_id, owner) do
      markers = Enum.reject(entry.action_markers, &(&1["id"] == id))

      if markers == entry.action_markers do
        {:reply, marker_error("marker_not_found", markers), state}
      else
        publish_marker_bucket(state, agent_id, markers)

        {:reply, {:ok, %{"id" => id, "markers" => markers}},
         put_marker_bucket(state, agent_id, markers)}
      end
    else
      {:error, _} = error -> {:reply, error, state}
    end
  end

  # Not marker_entry/3: the peer that cannot withdraw is often disconnected.
  def handle_call({:clear_marker, agent_id, id}, _from, state) do
    with %{^agent_id => entry} <- state.agents,
         {[_cleared], markers} <- Enum.split_with(entry.action_markers, &(&1["id"] == id)) do
      publish_marker_bucket(state, agent_id, markers)
      {:reply, :ok, put_marker_bucket(state, agent_id, markers)}
    else
      _ -> {:reply, {:error, :unknown_action_marker}, state}
    end
  end

  def handle_call(:action_marker_snapshot, _from, state) do
    agents =
      for {id, %{action_markers: [_ | _] = rows}} <- state.agents, into: %{}, do: {id, rows}

    requests =
      for {id, entry} <- state.agents,
          [_ | _] = rows <- [request_rows(entry)],
          into: %{},
          do: {id, rows}

    {:reply, {:ok, %{"agents" => agents, "requests" => requests}}, state}
  end

  def handle_call(:snapshot, _from, state) do
    {:reply, envelopes(state), state}
  end

  def handle_call(:push_snapshot, _from, state) do
    live =
      Map.new(state.agents, fn {id, entry} ->
        {id, {entry.owner, entry.envelope["state"]}}
      end)

    {:reply, live, state}
  end

  def handle_call({:directory_snapshot, agent_id, owner}, _from, state) do
    own_report? =
      case state.agents do
        %{^agent_id => %{owner: ^owner, envelope: %{"state" => status}}} ->
          status != "disconnected"

        _ ->
          false
      end

    {:reply, {envelopes(state), own_report?}, state}
  end

  def handle_call(:operator_snapshot, _from, state) do
    snapshot =
      Enum.reduce(state.agents, {%{}, %{}}, fn {id, entry}, {states, engines} ->
        engines =
          case entry do
            %{disconnected_external_engine: engine} -> Map.put(engines, id, engine)
            _ -> engines
          end

        {Map.put(states, id, entry.envelope), engines}
      end)

    {:reply, snapshot, state}
  end

  def handle_call(:histories, _from, state) do
    histories =
      for {id, %{history: h}} <- state.agents, h != [], into: %{}, do: {id, Enum.reverse(h)}

    {:reply, histories, state}
  end

  def handle_call(:ia_projection, _from, state) do
    projection =
      for {id, %{ia: ia}} <- state.agents,
          ia != %{},
          into: %{},
          do: {id, Enum.sort_by(ia, fn {stamp, _env} -> stamp end)}

    {:reply, projection, state}
  end

  def handle_call(:projection_epoch, _from, state) do
    {:reply, state.epoch, state}
  end

  def handle_call({:hydration_verdict, agent_id, owner}, _from, state) do
    case Map.get(state.hydration, agent_id) do
      :hydrated ->
        {:reply, :not_required, state}

      _ when map_size(state.hydration) >= @max_agents ->
        # Cap reached with no record of our own (dev mode admits arbitrary
        # agent_ids, so this map needs the same bound the agent map has).
        # Still ASK for the replay: `:not_required` would tell the wrapper
        # its projection is intact, which is a lie that leaves the timeline
        # empty for good. Without a recorded attempt the transcript replay
        # still lands (reset + `log` envelopes need no attempt), `replay_ia`
        # is refused as stale, and the completion CAS misses — so the next
        # join asks again instead of the agent being stuck.
        Logger.warning("hydration attempt not recorded for #{inspect(agent_id)}: tracker at cap")

        {:reply, {:required, new_replay_id()}, state}

      _ ->
        replay_id = new_replay_id()
        hydration = Map.put(state.hydration, agent_id, {:in_flight, replay_id, owner})
        {:reply, {:required, replay_id}, %{state | hydration: hydration}}
    end
  end

  def handle_call({:hydration_in_flight?, agent_id, replay_id, owner}, _from, state) do
    match =
      Map.get(state.hydration, agent_id) == {:in_flight, replay_id, owner}

    {:reply, match, state}
  end

  def handle_call({:complete_hydration, agent_id, replay_id, owner}, _from, state) do
    case Map.get(state.hydration, agent_id) do
      {:in_flight, ^replay_id, ^owner} ->
        {:reply, :ok, %{state | hydration: Map.put(state.hydration, agent_id, :hydrated)}}

      _ ->
        {:reply, :stale, state}
    end
  end

  def handle_call({:release_hydration, agent_id, owner}, _from, state) do
    case Map.get(state.hydration, agent_id) do
      {:in_flight, _replay_id, ^owner} ->
        {:reply, :ok, %{state | hydration: Map.delete(state.hydration, agent_id)}}

      _ ->
        {:reply, :ok, state}
    end
  end

  def handle_call({:invalidate_hydration, agent_id}, _from, state) do
    {:reply, :ok, %{state | hydration: Map.delete(state.hydration, agent_id)}}
  end

  def handle_call({:known?, agent_id}, _from, state) do
    {:reply, Map.has_key?(state.agents, agent_id), state}
  end

  def handle_call({:get_envelope, agent_id}, _from, state) do
    envelope =
      case state.agents do
        %{^agent_id => %{envelope: envelope}} -> envelope
        _ -> nil
      end

    {:reply, envelope, state}
  end

  def handle_call({:permission_view, agent_id}, _from, state) do
    view =
      case state.agents do
        %{^agent_id => %{envelope: envelope} = entry} ->
          ext = ext_map(envelope)
          record = entry_field(entry, :recovery, nil)

          if record && not Map.has_key?(ext, "engine") &&
               not Map.has_key?(ext, "session_capabilities"),
             do: {PermissionRecovery.fill(envelope, record), record.ref},
             else: {envelope, nil}

        _ ->
          nil
      end

    {:reply, view, state}
  end

  def handle_call({:recovery_current?, agent_id, ref}, _from, state) do
    current? =
      case state.agents do
        %{^agent_id => %{recovery: %{ref: ^ref}, owner: owner}} ->
          is_pid(owner) and Process.alive?(owner)

        _ ->
          false
      end

    {:reply, current?, state}
  end

  def handle_call({:permission_mode_support, agent_id}, _from, state) do
    result =
      case state.agents do
        %{^agent_id => entry} -> {:ok, Map.get(entry, :permission_mode, {:live, :unavailable})}
        _ -> {:error, :unknown_agent}
      end

    {:reply, result, state}
  end

  def handle_call({:connected?, agent_id}, _from, state) do
    connected =
      case state.agents do
        %{^agent_id => %{owner: owner}} -> is_pid(owner) and Process.alive?(owner)
        _ -> false
      end

    {:reply, connected, state}
  end

  def handle_call(:connected_ids, _from, state) do
    ids =
      state.agents
      |> Enum.flat_map(fn
        {agent_id, %{owner: owner}} ->
          if is_pid(owner) and Process.alive?(owner), do: [agent_id], else: []

        _ ->
          []
      end)
      |> MapSet.new()

    {:reply, ids, state}
  end

  defp project_disconnect_engine(%{"state" => "disconnected"} = envelope, engine) do
    if ExternalEngine.external?(engine) do
      Map.update(envelope, "ext", %{"engine" => engine}, &Map.put(&1, "engine", engine))
    else
      envelope
    end
  end

  defp project_disconnect_engine(envelope, _engine), do: envelope

  defp incomplete_payload(agents), do: %{"agents" => agents, "snapshot_incomplete" => true}

  # code-review-assessment finding (issue #305 M5, round 1): `put/2`
  # replaces the whole envelope wholesale, so ANY wrapper envelope
  # landing between `overlay_permission_control/3`'s projection and the
  # wrapper's own eventual catch-up report would silently wipe the
  # just-projected pending revision back down to the wrapper's still-
  # stale view (protocol.md: "A supporting wrapper sends the control
  # state on every state change" — every envelope carries ITS OWN
  # cached copy, not just the one that actually echoes a change). Carry
  # the higher-revision `permission_control` forward across a `put/2`
  # instead of just accepting whatever the incoming envelope happens to
  # report — mirrors `disconnect/3`'s "protect a server-derived overlay
  # from a stale write" concern, generalized to any revision the
  # incoming envelope has not yet caught up to.
  defp preserve_newer_permission_control(nil, envelope), do: envelope

  defp preserve_newer_permission_control(%{envelope: existing_envelope}, envelope) do
    existing_revision = get_in(existing_envelope, ["ext", "permission_control", "revision"])
    incoming_revision = get_in(envelope, ["ext", "permission_control", "revision"])

    cond do
      is_nil(existing_revision) ->
        envelope

      not is_nil(incoming_revision) and incoming_revision >= existing_revision ->
        envelope

      true ->
        existing_control = get_in(existing_envelope, ["ext", "permission_control"])
        ext = Map.get(envelope, "ext", %{})
        Map.put(envelope, "ext", Map.put(ext, "permission_control", existing_control))
    end
  end

  # issue 503: an ext-less envelope that follows a pending permission or
  # question must not erase it, or the next join snapshot hides a dialog the
  # blocked agent will never re-announce. That includes the initial
  # `permission_request` / `question_request` of the other kind (issue 1657).
  # A refusal also keeps the display keys. A key the incoming ext carries, even
  # as an explicit null, wins.
  defp carried_ext(_existing, %{"type" => "state_change"}, _owner), do: %{}

  defp carried_ext(existing, envelope, owner) do
    if continues?(existing, envelope, owner) do
      stored = ext_map(existing.envelope)
      pending = stored |> Map.take(@pending_keys) |> Map.filter(fn {_, v} -> is_map(v) end)
      shown = if envelope["type"] in @refusals, do: Map.take(stored, @display_keys), else: %{}

      pending |> Map.merge(shown) |> Map.drop(Map.keys(ext_map(envelope)))
    else
      %{}
    end
  end

  defp retain_ext(envelope, carried) when carried == %{}, do: envelope

  defp retain_ext(envelope, carried),
    do: Map.put(envelope, "ext", Map.merge(ext_map(envelope), carried))

  # A kept key belongs to one connection and one session. The first ID
  # assignment continues a session; a changed or lost ID does not.
  defp continues?(%{owner: owner, envelope: stored}, envelope, owner) do
    case {session_id(stored), session_id(envelope)} do
      {nil, _} -> true
      {same, same} -> true
      _ -> false
    end
  end

  defp continues?(_existing, _envelope, _owner), do: false

  defp session_id(%{"session_id" => id}) when is_binary(id) and id != "", do: id
  defp session_id(_envelope), do: nil

  defp ext_map(%{"ext" => ext}) when is_map(ext), do: ext
  defp ext_map(_envelope), do: %{}

  # Whether the dashboard can answer the stored question. Kept beside the
  # envelope: putting capabilities back into it would also change what
  # `set_permission`, session reset and attachments answer.
  defp question_dialog?(envelope, true, _carried, _existing) do
    match?(
      %{"supports_attachments" => attachments, "supports_user_input_dialog" => true}
      when is_boolean(attachments),
      ext_map(envelope)["session_capabilities"]
    )
  end

  defp question_dialog?(_envelope, false, %{"pending_question" => _}, existing),
    do: entry_field(existing, :question_dialog, false)

  defp question_dialog?(_envelope, false, _carried, _existing), do: false

  # A record comes from the report itself. The stored envelope can show an older
  # control that the report withdrew, and a newer one that the report predates.
  defp recovery_record(%{"type" => "state_change"} = report, stored, _existing, _owner, _named?) do
    record = PermissionRecovery.from_report(ext_map(report))
    if record && (record.engine != "codex" or control(report) == control(stored)), do: record
  end

  defp recovery_record(report, _stored, existing, owner, named?) do
    if not named? and continues?(existing, report, owner),
      do: entry_field(existing, :recovery, nil)
  end

  # Grok's gate is its own statement, so only a report ends it. Codex reports
  # the block in the control, which the server replaces with a new request.
  defp end_recovery(%{envelope: %{"state" => "disconnected"}} = entry, _previous),
    do: Map.put(entry, :recovery, nil)

  defp end_recovery(
         %{recovery: %{engine: "codex", ref: ref}, envelope: envelope} = entry,
         %{recovery: %{ref: ref}, envelope: previous}
       ) do
    if control(envelope) == control(previous), do: entry, else: %{entry | recovery: nil}
  end

  defp end_recovery(entry, _previous), do: entry

  defp control(envelope), do: ext_map(envelope)["permission_control"]

  # One closed row per request the dashboard shows a dialog for, with the same
  # conditions as its `pendingPermissionFrom` / `pendingQuestionFrom`. Wrapper
  # input of any shape must not raise here: a crash loses every marker.
  defp request_rows(%{envelope: envelope} = entry) do
    ext = ext_map(envelope)

    permission =
      case ext["pending_permission"] do
        %{"request_id" => id, "tool_name" => tool} when is_binary(id) and is_binary(tool) ->
          [%{"kind" => "permission"}]

        _ ->
          []
      end

    question =
      case ext["pending_question"] do
        %{"request_id" => id, "questions" => questions}
        when is_binary(id) and is_list(questions) ->
          if entry_field(entry, :question_dialog, false), do: [%{"kind" => "question"}], else: []

        _ ->
          []
      end

    recovery =
      case entry_field(entry, :recovery, nil) do
        nil -> []
        record -> [PermissionRecovery.row(record)]
      end

    permission ++ question ++ recovery
  end

  defp request_rows(_entry), do: []

  # The comma is charged for every member, including the final one, so the
  # ledger never underestimates the JSON object that the final serializer sees.
  defp wire_entry_bytes(agent_id, envelope) do
    byte_size(Jason.encode!(agent_id)) + 1 + byte_size(Jason.encode!(envelope)) + 1
  end

  defp pending_envelope?(%{"ext" => ext}) when is_map(ext),
    do:
      Map.has_key?(ext, "pending_permission") or Map.has_key?(ext, "pending_question") or
        Map.has_key?(ext, "permission_gate")

  defp pending_envelope?(_envelope), do: false

  # The stored envelope remains authoritative for server control-plane reads.
  # This join-only fallback keeps pending data intact and removes only display
  # content when no pending interaction is active.
  defp compact_envelope(envelope) do
    envelope
    |> Map.delete("payload")
    |> Map.update("ext", %{}, fn _ext -> %{} end)
  end

  # The only place the `agents` map gains or changes an entry, so a transition
  # to "visible to viewers" is detected here and no writer can miss it
  # (issue 482 design r3b A1). The callbacks run only when the envelope itself
  # changed: history-only writers (a log line, a boundary) leave it as it was.
  # A request row that starts or ends is published here for the same reason, and
  # a permission block that is over loses its record here.
  defp put_agent(state, agent_id, entry) do
    previous = Map.get(state.agents, agent_id)
    entry = end_recovery(entry, previous)
    announce_if_turned_visible(state, agent_id, previous, entry)
    state = %{state | agents: Map.put(state.agents, agent_id, entry)}

    if request_rows(previous) != request_rows(entry),
      do: publish_marker_bucket(state, agent_id, entry.action_markers)

    state
  end

  defp announce_if_turned_visible(_state, _agent_id, %{envelope: same}, %{envelope: same}),
    do: :ok

  defp announce_if_turned_visible(state, agent_id, previous, %{envelope: envelope}) do
    was_visible? =
      case previous do
        nil -> {:ok, false}
        %{envelope: old} -> safe_visible(state.visible?, agent_id, old)
      end

    with {:ok, false} <- was_visible?,
         {:ok, true} <- safe_visible(state.visible?, agent_id, envelope) do
      safe_on_viewer_visible(state.on_viewer_visible, agent_id)
    else
      _ -> :ok
    end
  end

  # A failure on either envelope means "no transition": a failing evaluation of
  # the old envelope must not read as "was hidden" and announce by mistake. The
  # logs name the agent, the callback and the kind of failure, and never print
  # the envelope or the exception message (a FunctionClauseError message shows
  # its arguments, which can carry operator-only content).
  defp safe_visible(visible?, agent_id, envelope) do
    {:ok, visible?.(envelope) == true}
  rescue
    error ->
      Logger.warning(
        "agent_states: visible? raised #{inspect(error.__struct__)} for #{agent_id}; " <>
          "no viewer announcement"
      )

      :error
  catch
    kind, _reason ->
      Logger.warning(
        "agent_states: visible? ended with #{kind} for #{agent_id}; no viewer announcement"
      )

      :error
  end

  defp safe_on_viewer_visible(callback, agent_id) do
    callback.(agent_id)
    :ok
  rescue
    error ->
      Logger.warning(
        "agent_states: on_viewer_visible raised #{inspect(error.__struct__)} for #{agent_id}"
      )
  catch
    kind, _reason ->
      Logger.warning("agent_states: on_viewer_visible ended with #{kind} for #{agent_id}")
  end

  # Entries created before a field existed cannot occur (the process holds
  # no state across restarts), but `put/2` also runs for a brand-new agent
  # where `existing` is nil.
  defp entry_field(nil, _key, default), do: default
  defp entry_field(entry, key, default), do: Map.get(entry, key, default)

  defp cap_ia(ia) when map_size(ia) <= @max_ia, do: ia

  defp cap_ia(ia) do
    ia
    |> Enum.sort_by(fn {stamp, _env} -> stamp end, :desc)
    |> Enum.take(@max_ia)
    |> Map.new()
  end

  defp envelopes(state),
    do: Map.new(state.agents, fn {id, %{envelope: env}} -> {id, env} end)

  defp marker_entry(state, agent_id, owner) do
    case state.agents do
      %{^agent_id => %{owner: ^owner, envelope: %{"state" => status}} = entry}
      when status != "disconnected" ->
        if Process.alive?(owner), do: {:ok, entry}, else: marker_error("marker_unavailable")

      _ ->
        marker_error("marker_unavailable")
    end
  end

  defp marker_reason(input) do
    case MarkdownText.validate(input, @marker_reason_bytes) do
      {:ok, {:set, reason}} ->
        if String.match?(reason, ~r/[\t\n\x{0085}\x{2028}\x{2029}]/u),
          do: marker_error("invalid_marker_reason"),
          else: {:ok, reason}

      {:error, {:too_large, _}} ->
        marker_error("marker_reason_too_large")

      _ ->
        marker_error("invalid_marker_reason")
    end
  end

  defp marker_error(reason), do: {:error, %{"reason" => reason}}
  defp marker_error(reason, markers), do: {:error, %{"reason" => reason, "markers" => markers}}

  defp marker_raised(row, markers),
    do: {:ok, row |> Map.take(["id", "updated_at"]) |> Map.put("markers", markers)}

  defp put_marker_bucket(state, agent_id, markers),
    do: put_in(state.agents[agent_id].action_markers, markers)

  defp publish_marker_bucket(state, agent_id, markers, raised_id \\ nil) do
    requests = request_rows(state.agents[agent_id])
    payload = %{"agent_id" => agent_id, "markers" => markers, "requests" => requests}
    payload = if raised_id, do: Map.put(payload, "raised_id", raised_id), else: payload
    publish_marker_event(state.marker_broadcast, "action_marker_changed", payload)
  end

  defp publish_marker_event(nil, _event, _payload), do: :ok

  defp publish_marker_event(broadcast, event, payload) do
    case broadcast.(event, payload) do
      :ok -> :ok
      {:error, _} -> Logger.warning("agent marker #{event} broadcast failed")
    end
  rescue
    _ -> Logger.warning("agent marker #{event} broadcast failed")
  catch
    _, _ -> Logger.warning("agent marker #{event} broadcast failed")
  end

  # Opaque, restart-unique. A counter or a timestamp can repeat across
  # restarts, which is exactly the "projection was lost but the epoch says
  # otherwise" lie D4 forbids.
  defp new_epoch, do: random_id()
  defp new_replay_id, do: "hydr-" <> random_id()

  defp random_id, do: 16 |> :crypto.strong_rand_bytes() |> Base.url_encode64(padding: false)

  # phase-17 17-7: a boundary marker with to_session_id=nil (Codex lazy
  # 采番) stashes its request_id so the fresh session's first envelope
  # can patch it. A marker with a bound to_session_id needs no patch;
  # in that case keep whatever stash was already there (defensive:
  # append_boundary is only called from SessionResets after a lock
  # release, so a residual stash would be a bug — but not overwriting
  # it here is safer than silently clearing it).
  defp pending_patch_from(marker, current_pending) do
    payload = Map.get(marker, "payload") || %{}
    to_sid = Map.get(payload, "to_session_id")
    request_id = Map.get(payload, "request_id")

    cond do
      is_binary(to_sid) -> current_pending
      is_binary(request_id) -> request_id
      true -> current_pending
    end
  end

  defp patch_marker(
         %{"type" => "session_boundary", "payload" => payload} = env,
         request_id,
         session_id
       )
       when is_binary(request_id) do
    case payload do
      %{"request_id" => ^request_id} ->
        %{env | "payload" => Map.put(payload, "to_session_id", session_id)}

      _ ->
        env
    end
  end

  defp patch_marker(env, _request_id, _session_id), do: env

  # Server-derived envelope: keep identity (persona) and session_id so a
  # disconnected agent still reports its current session (issue #48); drop
  # seq — seq is the wrapper's series (specs/protocol.md).
  defp disconnected_envelope(envelope, ts, disconnect) do
    ext = if is_map(disconnect), do: %{"disconnect" => disconnect}, else: %{}

    envelope
    |> Map.take(["version", "agent_id", "persona", "session_id"])
    |> Map.merge(%{
      "ts" => ts,
      "type" => "state_change",
      "state" => "disconnected",
      "payload" => %{},
      "ext" => ext
    })
  end

  defp preserve_owner_intents(%{owner: owner, disconnect_intents: intents}, owner), do: intents
  defp preserve_owner_intents(_existing, _owner), do: %{}

  defp stop_recorded?(%{disconnect_intents: intents}),
    do: Map.has_key?(intents, "operator") or Map.has_key?(intents, "runner")

  defp put_result(
         :with_return_notice,
         %{
           envelope: %{"type" => "state_change", "state" => state} = envelope,
           owner: owner,
           return_notice: {old_owner, deadline, targets}
         } = entry,
         clock
       )
       when is_pid(owner) and owner != old_owner and state in @wrapper_live_states do
    notice = if clock.() < deadline, do: {DateTime.to_iso8601(DateTime.utc_now()), targets}
    {{:ok, envelope, notice}, %{entry | return_notice: nil}}
  end

  defp put_result(:with_return_notice, entry, _clock), do: {{:ok, entry.envelope, nil}, entry}
  defp put_result(:envelope, entry, _now), do: {{:ok, entry.envelope}, entry}
  defp put_result(:ok, entry, _now), do: {:ok, entry}

  defp permission_mode_support(%{"type" => "state_change"} = envelope, _existing, _owner),
    do: PermissionModes.support(envelope["ext"])

  defp permission_mode_support(_envelope, %{owner: owner, permission_mode: {_, support}}, owner),
    do: support

  defp permission_mode_support(_envelope, _existing, _owner), do: :unavailable

  defp select_disconnect(intents, owner, now_ms) do
    Enum.find_value(@disconnect_precedence, DisconnectAttribution.default(), fn origin ->
      case intents[origin] do
        %{owner: ^owner, disconnect: disconnect, expires_at: nil} ->
          disconnect

        %{owner: ^owner, disconnect: disconnect, expires_at: expires_at}
        when is_integer(expires_at) and expires_at > now_ms ->
          disconnect

        _ ->
          nil
      end
    end)
  end
end
