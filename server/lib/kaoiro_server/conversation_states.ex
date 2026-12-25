defmodule KaoiroServer.ConversationStates do
  @moduledoc """
  Per-conversation tracker for inter-agent messaging (docs/reference/inter-agent/conversations.md,
  phase-8 Stage B). In-memory only — a conversation that lives across
  a server restart starts fresh (Phase 2 / ADR-0014 will address durability).

  For each `conversation_id` we keep the turn count, the highest
  `turn_number` seen (`max_turn_number`, issue #167 review M1 — a
  wrapper-supplied sequence distinct from `turns`, which merely counts
  accepted messages), the running token approximation (`byte_size(body)
  ÷ 3` per message — docs/reference/inter-agent/conversations.md, intentionally coarse),
  the monotonic start time (`started_at`, the TTL clock GC reads) and
  its wallclock counterpart for display (`started_at_wall`, ISO8601,
  issue #276 — monotonic time has no fixed epoch, so it cannot be shown
  to an operator), the participating agent_id set, the set of
  agent_ids that have signalled `meta.done=true` so far, and the set
  already reported unreachable to their peers
  (`claim_unreachable_targets/3`, issue #127). `record_message/6`
  increments the counters and returns:

    * `:ok` — within limits, conversation still open.
    * `:both_done` — within limits, this message carried `done=true` and the
      counterpart side had already done so. The entry transitions atomically
      to a CLOSED tombstone (below); the caller relays the envelope but
      performs no further close.
    * `{:exceeded, reason}` — hard-limit overshoot (`:max_turns` / `:max_tokens`
      / `:max_concurrent_agents`). The entry transitions to a tombstone
      carrying that reason.
    * `{:error, :conversation_closed}` — a message arrived for a
      `conversation_id` that already holds a CLOSED tombstone (issue #167):
      a delayed / duplicate / out-of-order message reaching a conversation
      that already ended (both-done or a hard limit). Not relayed, stored,
      or broadcast — this is what stops a completed conversation from
      reopening into a done / escalate ping-pong.
    * `{:error, :stale_turn}` — `turn_number` is not greater than
      `max_turn_number` already recorded for this OPEN conversation (issue
      #167 review M1): a late, duplicate, or out-of-order delivery. The
      caller (channel ingress) only ever passes a positive integer here —
      `turn_number=0` is reserved for server-synthesized notices, which
      never reach this function (they are pushed directly, never submitted
      through the wrapper ingress path this function serves).
    * `{:error, :participants_mismatch}` — the sender/recipient pair is not
      part of an existing OPEN entry under that `conversation_id`
      (cross-conversation pollution defense, protocol-inter-agent
      threat-model).
    * `{:error, :too_many_conversations}` — the global `max_conversations` cap
      blocked a brand-new conversation; existing entries (open or
      tombstoned) are unaffected.
    * `{:error, :unknown_conversation_id}` — `new_conversation?` is false (the
      sender explicitly named this `conversation_id` rather than omitting
      it) and no entry exists for it, open or tombstoned (issue #252). A
      wrapper only omits the id when the CALLER omitted it too, so an
      explicit-but-unknown id here is a transcription error (a peer's id
      copied wrong, or a stale one from a prior session) — until this
      check, that typo silently opened a fresh, context-less conversation
      instead of surfacing the mistake. Never checked for
      `new_conversation? == true`: a freshly wrapper-allocated UUID is by
      construction absent from `state.conversations`, and always creates.

  A CLOSED tombstone (`status: :closed`) replaces the open entry in place
  under the same key: `reason` (why it closed), `closed_at` (monotonic ms,
  the TTL clock), `agents` (the former participant set), `last_turn`
  (the turn count reached at closing), and `started_at_wall` (issue #276
  director decision: an operator viewing a closed conversation's row
  still needs to see when it started — kept alongside the other
  observability fields; GC lifetime is keyed off `closed_at`/
  `tombstone_ttl_ms`, never `started_at_wall`, so retaining it does not
  extend a tombstone's lifetime) are kept for observability and for
  rejecting further sends; `tokens` / `started_at` / `done_by` /
  `max_turn_number` / `notified_unreachable` are dropped — a closed
  conversation never accepts another message, so nothing needs them again
  (`{:error, :conversation_closed}` is checked before `:stale_turn`, so a
  closed entry never needs its own turn bookkeeping). A tombstone still counts
  against `max_conversations` (bounded memory) and is excluded from
  `peer_index/1` and `claim_unreachable_targets/3` (not an active
  conversation).

  A periodic sweep (`:gc` self-message) transitions OPEN entries whose
  `started_at` is older than `open_conversation_ttl_ms` into an
  `:open_conversation_ttl` tombstone even without further messages —
  without it, a stale entry (issue #211: e.g. one side crashed or was
  never going to reply) would pin memory indefinitely. This is a
  memory-DoS defense only, distinct from the `{:exceeded, reason}` hard
  limits above: it never synthesizes an `escalate-to-user` envelope (the
  caller only does that for a `record_message/6` reply, and this
  transition happens out-of-band on the sweep), so a slow-but-legitimate
  conversation is not punished for taking a long time — see issue #211
  for why the previous `max_wallclock` hard-limit branch here was
  removed. The same sweep deletes tombstones once `tombstone_ttl_ms` has
  elapsed since `closed_at`, so a `conversation_id` may be reused for a
  brand-new conversation after that TTL (IDs are UUIDs, so this is not a
  permanent tombstone). Keeping this a separate key from
  `open_conversation_ttl_ms` matters for issue #167: the tombstone must
  outlive `open_conversation_ttl_ms` by enough margin that a genuinely
  late message cannot land on a freshly-reused `conversation_id`
  (wrapper-side `CLOSED_TRACK_TTL_MS` uses the same 24h value).
  """

  use GenServer

  require Logger

  alias KaoiroServer.Rooms
  alias KaoiroServer.TokenDenylist

  # Longer than the 2,000 ms a room save may take inside `Rooms`, so the
  # caller of a room change still hears the outcome.
  @room_change_timeout 5_000

  # Sweep frequency for the wallclock-based GC of stale entries
  # (protocol-inter-agent memory-DoS defense). Set well below both
  # open_conversation_ttl_ms and tombstone_ttl_ms so an expired entry never
  # lingers more than the sweep interval.
  @gc_interval_ms 60_000

  @doc """
  Starts the tracker; tests can register an isolated instance via `:name`.

  `:clock` (issue #167 review nit2, AGENTS.md「Avoid Process.sleep/1 in
  tests」) overrides the monotonic-ms time source — a 0-arity function,
  default `&System.monotonic_time(:millisecond)/0`. Tests inject a
  deterministic clock (e.g. an `Agent` holding an integer) instead of
  sleeping real wallclock time to make GC / TTL behaviour observable.

  `:on_auto_closed` (issue #211 direction 2) is a 3-arity callback invoked
  once per conversation the periodic GC sweep auto-closes via
  `open_conversation_ttl_ms` (never for a hard-limit closure, which the
  caller of `record_message/6` already learns from its own return value):
  `fun.(conversation_id, participant_agent_ids, reason)`, `reason` always
  `:open_conversation_ttl` today. Default is a no-op — this module passes
  only that DATA, never wire vocabulary (`kind` / `owner` / `persona` /
  `display_name`); the real callback (wired in `KaoiroServer.Application`)
  is `KaoiroServerWeb.SynthEnvelope.deliver_conversation_closed/3`, which
  turns it into a broadcast envelope. Keeping this module's own
  `KaoiroServerWeb` dependency at zero is deliberate: every test below
  boots this GenServer alone, without the web layer.

  `:rooms` names the `KaoiroServer.Rooms` process this tracker reads the
  same-room rule from and saves room changes through (issue #537).
  """
  def start_link(opts \\ []) do
    name = Keyword.get(opts, :name, __MODULE__)
    clock = Keyword.get(opts, :clock, &default_clock/0)
    on_auto_closed = Keyword.get(opts, :on_auto_closed, &default_on_auto_closed/3)
    rooms = Keyword.get(opts, :rooms, Rooms)
    GenServer.start_link(__MODULE__, {name, clock, on_auto_closed, rooms}, name: name)
  end

  defp default_clock, do: System.monotonic_time(:millisecond)
  defp default_on_auto_closed(_conversation_id, _agent_ids, _reason), do: :ok

  @doc """
  Records a new message in `conversation_id` from `from` to `to`, weighing
  the body for token accounting. `turn_number` is the sender's claimed
  sequence number for this message (issue #167 review M1) — the caller
  (channel ingress) validates it is a positive integer before this call;
  a value no greater than the conversation's already-recorded
  `max_turn_number` is rejected as `{:error, :stale_turn}` without
  advancing any counter (defense in depth: the channel already applies
  the same positive-integer rule at ingress, this is the OPEN-entry
  monotonicity check that rule alone cannot express). `done?` is
  `payload.meta.done` for this message — `true` records the sender as
  having signalled done; the entry only closes once every participating
  agent has done so (spec MUST: both owner-side done で対話完了). A
  message for an already-CLOSED `conversation_id` is rejected outright
  (`{:error, :conversation_closed}`, issue #167) — see the moduledoc for
  the tombstone lifecycle.

  `new_conversation?` (issue #252) is true only when the CALLING agent
  omitted `conversation_id` and the wrapper allocated a fresh one — the
  one case where an unknown id is legitimate. When it is false (the
  agent supplied this id explicitly) and no entry exists for it, the
  send is rejected as `{:error, :unknown_conversation_id}` instead of
  silently opening a new, context-less thread under a mistyped or
  stale id; see the moduledoc.

  Deliberately NO default (review, issue #252 delta): an earlier version
  defaulted this to `true` so ~90 pre-#252 test call sites would not need
  editing. That convenience is exactly the shape of bug this whole issue
  exists to close, just moved one layer down — a FUTURE caller of this
  function (not only the channel) that forgets the argument would
  silently get the permissive answer, the same way an old wrapper's
  missing wire field used to. The channel boundary is where "absent means
  legacy, accept it" is a legitimate, EXPLICIT decision (see
  `preflight_inter_agent/2` in wrapper_channel.ex); this function has no
  business making that call implicitly for whoever forgets to pass it.
  Every caller, including every test below, now states its intent.

  `when is_boolean(new_conversation?)` (review, クロエ): this arg landed at
  position 7, the SAME position `server` occupied before this delta
  removed the default in front of it. A leftover pre-delta call — one a
  bulk migration missed — would pass its `server` value (a pid/atom/name,
  never a boolean) here instead, and nothing about that is a compile
  error: `record_message/7` still exists, just with a different 7th
  argument's meaning. Worse, the resulting bug is CONDITIONAL — the
  guard clauses inside `handle_call/3` only evaluate `not new_conversation?`
  on the `existing == nil` branch, so a wrong-typed call silently
  succeeds (against the WRONG server, since `server \\ __MODULE__` then
  defaults) whenever the conversation already exists, and only raises
  when it doesn't. The `is_boolean/1` guard turns every such call into
  an immediate `FunctionClauseError` regardless of which branch it would
  have hit, which is both the structural verification that no call site
  was missed (every test call still had to pass this guard) and a
  permanent guard against the next one.
  """
  def record_message(
        conversation_id,
        from,
        to,
        body,
        turn_number,
        done?,
        new_conversation?,
        server \\ __MODULE__
      )
      when is_boolean(new_conversation?) do
    record_bound_message(
      conversation_id,
      from,
      to,
      body,
      turn_number,
      done?,
      new_conversation?,
      :legacy,
      server
    )
  end

  def record_bound_message(
        cid,
        from,
        to,
        body,
        turn,
        done?,
        new?,
        admission,
        server \\ __MODULE__
      ) do
    case record_bound_delivery(cid, from, to, body, turn, done?, new?, admission, nil, server) do
      {:ok, _entry_ref} -> :ok
      result -> result
    end
  end

  def record_bound_delivery(
        cid,
        from,
        to,
        body,
        turn,
        done?,
        new?,
        admission,
        work,
        server \\ __MODULE__
      )
      when is_boolean(new?) and
             (admission in [:legacy, :notice] or
                (is_integer(admission) and admission in 0..9_007_199_254_740_991)) do
    GenServer.call(server, {:record, cid, from, to, body, turn, done?, new?, {admission, work}})
  end

  def attach_delivery(cid, entry_ref, slot, identity, server \\ __MODULE__),
    do: GenServer.cast(server, {:attach_delivery, cid, entry_ref, slot, identity})

  def list_for_participant(agent_id, include_closed?, server \\ __MODULE__),
    do: GenServer.call(server, {:list_for_participant, agent_id, include_closed?})

  def prepare_peer_close(cid, agent_id, server \\ __MODULE__),
    do: GenServer.call(server, {:prepare_peer_close, cid, agent_id})

  def commit_peer_close(cid, agent_id, snapshot, server \\ __MODULE__),
    do: GenServer.call(server, {:commit_peer_close, cid, agent_id, snapshot})

  def preview_bound_message(
        cid,
        from,
        to,
        body,
        turn,
        done?,
        new?,
        admission,
        server \\ __MODULE__
      )
      when is_boolean(new?) and
             (admission in [:legacy, :notice] or
                (is_integer(admission) and admission in 0..9_007_199_254_740_991)) do
    GenServer.call(server, {:preview, cid, from, to, body, turn, done?, new?, {admission, nil}})
  end

  @doc "Returns the current entry for inspection (test helper)."
  def get(conversation_id, server \\ __MODULE__) do
    GenServer.call(server, {:get, conversation_id})
  end

  @doc """
  Returns one read-only `agent_id => sorted peer agent_ids` index for every
  active conversation. Agents without a conversation are absent. Directory
  projection deliberately uses this single batch call rather than one call
  per peer, because `directory_request` is auto-allow.
  """
  def peer_index(server \\ __MODULE__) do
    GenServer.call(server, :peer_index)
  end

  @doc """
  Returns a read-only operator-facing projection of EVERY conversation —
  open and closed tombstones alike (issue #276: admin sees the whole
  set, no per-pair filtering yet). String-keyed (wire shape, matches
  `launch_defaults`'s convention) — each entry:
  `%{"conversation_id", "participants" (sorted agent_id list), "turns",
  "tokens", "status" ("open" | "closed"), "started_at" (ISO8601
  wallclock)}`.

  A closed tombstone drops `tokens` at close time (see the moduledoc), so
  it comes back `nil` rather than the last live value — the projection
  must not imply a closed conversation is still accruing. `started_at`
  (director decision A, issue #276) survives the close transition, so a
  closed entry's row can still show when it started. `turns` for a
  closed entry is `last_turn`, the count frozen at close.

  No filtering by role/permission here — the caller (channel handler)
  owns the admin-only gate (issue #276 decision: keep the check at one
  seam so #189's future per-pair model replaces it in one place).
  """
  def list_for_operator(server \\ __MODULE__) do
    GenServer.call(server, :list_for_operator)
  end

  @doc "The open rows of `list_for_operator/1`, waiting at most `timeout` ms."
  def list_open(timeout, server \\ __MODULE__) do
    for %{"status" => "open"} = row <- GenServer.call(server, :list_for_operator, timeout),
        do: row
  end

  @doc """
  Manually closes an OPEN conversation on operator request (issue #276
  decision: reuse the existing tombstone mechanism, no new termination
  machinery). Reuses the SAME `close_entry/3` transition every hard-limit
  / GC closure already goes through — `reason: :operator_closed` is
  simply a new value in that existing vocabulary.

  Returns `{:ok, participant_agent_ids}` on success so the caller (channel
  handler) can deliver the SAME `conversation_closed` notice
  `SynthEnvelope.deliver_conversation_closed/3` already sends for a GC
  auto-close — this function itself sends no notification, keeping the
  existing split where this module owns state and the caller owns
  delivery (mirrors `record_message/6`, whose hard-limit callers notify
  from the return value rather than from inside this GenServer).

  `{:error, :conversation_closed}` for an already-closed cid — idempotent,
  a second close request is a no-op from the state's perspective, not an
  error condition that should crash anything — and
  `{:error, :unknown_conversation_id}` for a cid with no entry at all
  (open or tombstoned), mirroring `record_message/6`'s existing
  vocabulary for both cases.
  """
  def close_by_operator(conversation_id, server \\ __MODULE__) do
    GenServer.call(server, {:close_by_operator, conversation_id})
  end

  @doc """
  Moves an agent to a room (`{:move, agent_id, room_id}`) or deletes a room
  (`{:delete, room_id}`), and closes every open conversation the change
  leaves with participants in different rooms (issue #537).

  The save in `Rooms` and the closes happen inside one call of this process,
  so no message can be recorded between them: a record that ran first is
  closed here, and one that runs later sees the new rooms. The closes are
  decided from the memberships as saved, so a delete returns all members to
  the lobby at once and conversations among them stay open.

  Returns `{:ok, %{moved:, rooms:, members:, closed: [{conversation_id,
  agent_ids}], reason:}}`; the caller delivers the `conversation_closed`
  notices, as for `close_by_operator/2`. A failed save changes nothing here.
  `{:error, :room_change_unconfirmed}` means the call did not answer, either
  this one or the save inside it: the change may still have been applied, and
  in the second case the conversations were not closed.
  """
  def apply_room_change(command, server \\ __MODULE__),
    do: room_change(server, :apply, command)

  @doc """
  What `apply_room_change/2` would do right now, without changing anything.
  The result is advisory: rooms and conversations can change before the
  real call.
  """
  def preview_room_change(command, server \\ __MODULE__),
    do: room_change(server, :preview, command)

  defp room_change(server, mode, command) do
    GenServer.call(server, {:room_change, mode, command}, @room_change_timeout)
  catch
    :exit, {_reason, {GenServer, :call, _args}} -> {:error, :room_change_unconfirmed}
  end

  @doc """
  Skips ended work waits. Claims at most `limit` open conversations in
  which `agent_id` takes part and whose peers have not been told yet that
  this agent is unreachable, marks them as notified, and returns
  `{[{conversation_id, other_participant_ids}], unclaimed_count}`. The
  wrapper channel calls it on disconnect (protocol-inter-agent
  「応答不能エラーの通知」, issue #127).

  Claiming — rather than plain listing — is what keeps a crash-looping or
  flapping wrapper from re-injecting the same notice into its peers on
  every reconnect cycle: the mark is only released when `agent_id` sends
  another message in that conversation (`record_message/7`), i.e. when it
  has demonstrably come back. `limit` bounds the per-disconnect fan-out;
  the leftover count is returned so the caller can log what it dropped.
  Counters (turns / tokens / wallclock) are never touched here — a
  server-derived notice is not a conversation turn.
  """
  def claim_unreachable_targets(agent_id, limit, server \\ __MODULE__) do
    GenServer.call(server, {:claim_unreachable, agent_id, limit, false})
  end

  @doc false
  def claim_unreachable_targets_with_refs(agent_id, limit, server \\ __MODULE__) do
    GenServer.call(server, {:claim_unreachable, agent_id, limit, true})
  end

  @doc """
  Atomically marks planned-transition `required_targets` as having received a
  terminal unreachable notice.

  The required targets are delivered by the caller even when an older
  ordinary disconnect already set their `notified_unreachable` mark, or when
  a preflight bounce happened before the conversation entry existed. This
  call only owns ConversationStates' mark update; it deliberately neither
  claims nor returns additional targets. A caller that fills a planned
  terminal notice's remaining cap does so with a subsequent claim.
  """
  def mark_terminal_targets(agent_id, required_targets, server \\ __MODULE__)
      when is_list(required_targets) do
    GenServer.call(server, {:mark_terminal, agent_id, required_targets})
  end

  @doc """
  Lists every bounded open-conversation target without reading or setting
  `notified_unreachable`.

  Planned disconnects use this read-only snapshot for temporary
  `reconnecting` / `reconnected` notices. A successful planned cycle must
  not suppress the next real crash, and a planned timeout must still be able
  to claim the terminal `disconnected` notice. A peer that received an older
  terminal notice is still included: the matching `reconnected` notice is
  what can make that prior outage obsolete even if no IA was exchanged in
  between.
  """
  def unreachable_targets(agent_id, limit, server \\ __MODULE__) do
    GenServer.call(server, {:unreachable_targets, agent_id, limit})
  end

  @impl true
  def init({_name, clock, on_auto_closed, rooms}) do
    schedule_gc()

    {:ok,
     %{
       conversations: %{},
       limits: load_limits(),
       clock: clock,
       on_auto_closed: on_auto_closed,
       rooms: rooms
     }}
  end

  defp load_limits do
    cfg = Application.get_env(:kaoiro_server, :inter_agent, [])

    %{
      max_turns: Keyword.get(cfg, :max_turns, 50),
      max_tokens: Keyword.get(cfg, :max_tokens, 100_000),
      max_concurrent_agents: Keyword.get(cfg, :max_concurrent_agents, 2),
      # GC-only TTLs (issue #211) — NOT hard limits: neither one rejects a
      # message or synthesizes an escalate-to-user envelope. Split from the
      # former single max_wallclock_ms because the two govern different
      # transitions on different base timestamps (see moduledoc).
      open_conversation_ttl_ms: Keyword.get(cfg, :open_conversation_ttl_ms, 86_400_000),
      tombstone_ttl_ms: Keyword.get(cfg, :tombstone_ttl_ms, 86_400_000),
      # Global cap (protocol-inter-agent memory-DoS defense). 10k entries at
      # ~few hundred bytes apiece bounds worst-case memory regardless of how
      # many wrappers spam fresh conversation_ids.
      max_conversations: Keyword.get(cfg, :max_conversations, 10_000)
    }
  end

  @impl true
  def handle_call(
        {action, cid, from, to, body, turn_number, done?, new_conversation?, {admission, work}},
        _from,
        state
      )
      when action in [:record, :preview] do
    # Read here, in the same call that records, so a room change (which also
    # runs in this process) cannot land between the check and the record.
    case Rooms.same_room(from, to, state.rooms) do
      :ok ->
        {:reply, result, next} =
          decide_record(
            cid,
            from,
            to,
            body,
            turn_number,
            done?,
            new_conversation?,
            admission,
            state
          )

        reply =
          if result == :ok and action == :record and admission != :notice do
            {:ok, next.conversations[cid][:entry_ref]}
          else
            result
          end

        committed =
          case {action, result} do
            {:preview, _} ->
              state

            {:record, :ok} ->
              record_work(next, cid, admission, work)

            {:record, :both_done} ->
              confirm_work(next, state.conversations[cid], from, to, done?, admission, work)

            _ ->
              next
          end

        {:reply, reply, committed}

      {:error, _reason} = rejected ->
        {:reply, rejected, state}
    end
  end

  def handle_call({:room_change, mode, command}, _from, state) do
    result =
      case mode do
        :apply -> Rooms.change(command, state.rooms)
        :preview -> Rooms.preview(command, state.rooms)
      end

    case result do
      {:ok, change} ->
        closed = split_conversations(state.conversations, change)
        reason = room_close_reason(command)
        reply = {:ok, Map.merge(change, %{closed: closed, reason: reason})}

        if mode == :apply do
          now = state.clock.()

          conversations =
            Enum.reduce(closed, state.conversations, fn {cid, _agent_ids}, acc ->
              Map.update!(acc, cid, &close_entry(&1, reason, now))
            end)

          {:reply, reply, %{state | conversations: conversations}}
        else
          {:reply, reply, state}
        end

      {:error, _reason} = error ->
        {:reply, error, state}
    end
  end

  def handle_call({:get, cid}, _from, state) do
    {:reply, Map.get(state.conversations, cid), state}
  end

  def handle_call(:peer_index, _from, state) do
    index =
      state.conversations
      # issue #167: a CLOSED tombstone is not an active conversation — it
      # must not appear as an "active peer" in the directory.
      |> Enum.filter(fn {_cid, entry} -> entry.status == :open end)
      |> Enum.reduce(%{}, fn {_cid, entry}, acc ->
        for agent_id <- entry.agents, peer_id <- entry.agents, peer_id != agent_id, reduce: acc do
          acc -> Map.update(acc, agent_id, MapSet.new([peer_id]), &MapSet.put(&1, peer_id))
        end
      end)
      |> Map.new(fn {agent_id, peers} -> {agent_id, peers |> MapSet.to_list() |> Enum.sort()} end)

    {:reply, index, state}
  end

  def handle_call(:list_for_operator, _from, state) do
    projection =
      for {cid, entry} <- state.conversations do
        row = %{
          "conversation_id" => cid,
          "participants" => entry.agents |> MapSet.to_list() |> Enum.sort(),
          "turns" => operator_turns(entry),
          "tokens" => Map.get(entry, :tokens),
          "status" => Atom.to_string(entry.status),
          "started_at" => Map.get(entry, :started_at_wall)
        }

        if entry[:reason] == :peer_closed, do: put_close_reason(row, entry), else: row
      end

    {:reply, projection, state}
  end

  def handle_call({:list_for_participant, agent_id, include_closed?}, _from, state) do
    rows =
      for {cid, entry} <- state.conversations,
          include_closed? or entry.status == :open,
          MapSet.member?(entry.agents, agent_id) do
        row = %{
          "conversation_id" => cid,
          "participants" => entry.agents |> Enum.sort(),
          "turns" => operator_turns(entry),
          "status" => Atom.to_string(entry.status),
          "started_at" => entry[:started_at_wall],
          "last_turn_from" => entry[:last_turn_from]
        }

        case entry.status do
          :open ->
            Map.put(row, "close_basis", if(peer_done?(entry, agent_id), do: "peer_done"))

          :closed ->
            put_close_reason(row, entry)
        end
      end

    {:reply, Enum.sort_by(rows, &{&1["started_at"], &1["conversation_id"]}, :desc), state}
  end

  def handle_call({:prepare_peer_close, cid, agent_id}, _from, state) do
    result =
      with {:ok, entry} <- participant_open_entry(state, cid, agent_id),
           true <- peer_done?(entry, agent_id) or {:error, :conversation_active},
           slots when is_map(slots) and map_size(slots) > 0 <- entry[:delivery_slots],
           false <- Enum.any?(slots, fn {_slot, identity} -> is_nil(identity) end) do
        {:ok, close_snapshot(entry), slots}
      else
        {:error, reason} -> {:error, reason}
        _ -> {:error, :conversation_delivery_unconfirmed}
      end

    {:reply, result, state}
  end

  def handle_call({:commit_peer_close, cid, agent_id, snapshot}, {caller, _}, state) do
    with {:ok, entry} <- participant_open_entry(state, cid, agent_id),
         true <- close_snapshot(entry) == snapshot or {:error, :conversation_changed},
         true <- Process.alive?(caller) and TokenDenylist.not_revoked?(agent_id) do
      {:reply, {:ok, Enum.sort(entry.agents)},
       close(state, cid, entry, :peer_closed, state.clock.())}
    else
      {:error, reason} -> {:reply, {:error, reason}, state}
      false -> {:reply, {:error, :stale_channel}, state}
    end
  end

  def handle_call({:close_by_operator, cid}, _from, state) do
    case Map.get(state.conversations, cid) do
      nil ->
        {:reply, {:error, :unknown_conversation_id}, state}

      %{status: :closed} ->
        {:reply, {:error, :conversation_closed}, state}

      %{status: :open} = entry ->
        now = state.clock.()
        agent_ids = MapSet.to_list(entry.agents)

        conversations =
          Map.put(state.conversations, cid, close_entry(entry, :operator_closed, now))

        {:reply, {:ok, agent_ids}, %{state | conversations: conversations}}
    end
  end

  def handle_call({:claim_unreachable, agent_id, limit, include_refs?}, _from, state) do
    pending = unreachable_pending(state.conversations, agent_id)

    {claimed, unclaimed} = Enum.split(pending, limit)

    conversations =
      Enum.reduce(claimed, state.conversations, fn {cid, _peers}, acc ->
        Map.update!(acc, cid, fn entry ->
          %{entry | notified_unreachable: MapSet.put(entry.notified_unreachable, agent_id)}
        end)
      end)

    targets =
      if include_refs? do
        for {cid, peers} <- claimed, do: {cid, conversations[cid].entry_ref, peers}
      else
        claimed
      end

    {:reply, {targets, length(unclaimed)}, %{state | conversations: conversations}}
  end

  def handle_call({:mark_terminal, agent_id, required_targets}, _from, state) do
    required_cids =
      for {cid, _peers} <- required_targets, is_binary(cid), into: MapSet.new(), do: cid

    conversations =
      Enum.reduce(required_cids, state.conversations, fn cid, acc ->
        case Map.get(acc, cid) do
          %{status: :open, agents: agents} = entry ->
            if MapSet.member?(agents, agent_id) do
              Map.put(acc, cid, %{
                entry
                | notified_unreachable: MapSet.put(entry.notified_unreachable, agent_id)
              })
            else
              acc
            end

          _ ->
            acc
        end
      end)

    {:reply, :ok, %{state | conversations: conversations}}
  end

  def handle_call({:unreachable_targets, agent_id, limit}, _from, state) do
    {targets, unclaimed} =
      state.conversations
      |> unreachable_pending(agent_id, true)
      |> Enum.split(limit)

    {:reply, {targets, length(unclaimed)}, state}
  end

  @impl true
  def handle_cast({:attach_delivery, cid, entry_ref, slot, identity}, state) do
    case state.conversations[cid] do
      %{status: :open, entry_ref: ^entry_ref, delivery_slots: %{^slot => nil} = slots} = entry
      when is_reference(entry_ref) ->
        updated = %{entry | delivery_slots: Map.put(slots, slot, identity)}
        {:noreply, put_in(state.conversations[cid], updated)}

      _ ->
        {:noreply, state}
    end
  end

  @impl true
  def handle_info(:gc, state) do
    schedule_gc()
    now = state.clock.()
    open_ttl = state.limits.open_conversation_ttl_ms
    tombstone_ttl = state.limits.tombstone_ttl_ms

    {conversations, tombstoned, dropped, auto_closed} =
      Enum.reduce(state.conversations, {%{}, 0, 0, []}, fn {cid, entry},
                                                           {acc, tomb, drop, closed} ->
        case gc_disposition(entry, now, open_ttl, tombstone_ttl) do
          :keep ->
            {Map.put(acc, cid, entry), tomb, drop, closed}

          {:tombstone, closed_entry} ->
            # issue #211 direction 2: only THIS transition (open_conversation_
            # ttl, a sweep-driven auto-close) needs peer propagation — a
            # hard-limit closure already notifies its participants from
            # `record_message/6`'s own return value (wrapper_channel.ex's
            # `preflight_inter_agent`), and `gc_disposition/4` never
            # produces any other tombstone reason.
            closed = [{cid, MapSet.to_list(closed_entry.agents), closed_entry.reason} | closed]
            {Map.put(acc, cid, closed_entry), tomb + 1, drop, closed}

          :drop ->
            {acc, tomb, drop, closed}
        end
      end)

    if tombstoned > 0 or dropped > 0 do
      Logger.debug(
        "conversation_states gc: tombstoned #{tombstoned} expired open entries, " <>
          "dropped #{dropped} expired tombstones"
      )
    end

    # Isolate the callback from this GenServer's own survival: it is the
    # ONLY point where this otherwise web-independent module's data reaches
    # web-layer code (issue #211 direction 2/D19 boundary — see
    # `:on_auto_closed`'s doc). An exception here (a bug in the delivery
    # side, not in anything this module owns) must not crash a singleton
    # GenServer holding every OTHER agent's still-open conversations too.
    #
    # `rescue` alone is not enough (issue #211 段階3 MF-2, ふじレビュー差し
    # 戻し): it only catches Elixir exceptions (`raise`), not `exit` — and
    # the callback's typical shape (IngressOrder.allocate/0,
    # AgentStates.upsert_ia/3) is a `GenServer.call/2` chain, where a
    # target process being down or timing out surfaces as `exit`, not an
    # exception. An uncaught `exit` here would propagate straight through
    # this `handle_info(:gc)` clause, crashing this GenServer BEFORE it
    # ever returns `{:noreply, %{state | conversations: conversations}}`
    # below — losing every OTHER agent's still-open conversation state
    # along with it, the exact blast radius `rescue` was meant to prevent.
    Enum.each(auto_closed, fn {cid, agent_ids, reason} ->
      try do
        state.on_auto_closed.(cid, agent_ids, reason)
      rescue
        e ->
          Logger.error(
            "conversation_states gc: on_auto_closed callback raised for " <>
              "#{cid}: #{Exception.format(:error, e, __STACKTRACE__)}"
          )
      catch
        :exit, exit_reason ->
          Logger.error(
            "conversation_states gc: on_auto_closed callback exited for " <>
              "#{cid}: #{inspect(exit_reason)}"
          )
      end
    end)

    {:noreply, %{state | conversations: conversations}}
  end

  # issue #167: the periodic sweep must not silently delete an open entry —
  # a delayed message reaching it afterwards would otherwise be treated as a
  # brand-new conversation instead of a stale one. Transition to an
  # :open_conversation_ttl tombstone instead (issue #211: memory-DoS defense
  # only, not a hard limit — see moduledoc); a genuinely expired tombstone
  # (its own `closed_at` TTL elapsed) is the only case still deleted
  # outright.
  defp gc_disposition(%{status: :closed, closed_at: closed_at}, now, _open_ttl, tombstone_ttl) do
    if now - closed_at > tombstone_ttl, do: :drop, else: :keep
  end

  defp gc_disposition(%{status: :open} = entry, now, open_ttl, _tombstone_ttl) do
    if now - entry.started_at > open_ttl do
      {:tombstone, close_entry(entry, :open_conversation_ttl, now)}
    else
      :keep
    end
  end

  defp decide_record(cid, from, to, body, turn_number, done?, new_conversation?, admission, state) do
    now = state.clock.()
    limits = state.limits
    existing = Map.get(state.conversations, cid)

    cond do
      # issue #167: a CLOSED tombstone accepts no further messages at all —
      # checked before the participants check so a reused/delayed message
      # from ANY sender gets the same conversation_closed answer, not a
      # misleading participants_mismatch.
      existing != nil and existing.status == :closed ->
        {:reply, {:error, :conversation_closed}, state}

      # Cross-conversation pollution defense: an existing OPEN entry only
      # accepts messages from its declared participants. A third party
      # reusing a known cid would otherwise grow the agents set past
      # max_concurrent_agents and wipe the legitimate counters via the
      # :exceeded branch.
      existing != nil and not MapSet.subset?(MapSet.new([from, to]), existing.agents) ->
        {:reply, {:error, :participants_mismatch}, state}

      existing == nil and not new_conversation? ->
        {:reply, {:error, :unknown_conversation_id}, state}

      is_integer(admission) and admission != ordinary_turn(existing, to) ->
        {:reply,
         {:error,
          %{
            reason: "stale_reply_basis",
            conversation_id: cid,
            expected_peer_turn: ordinary_turn(existing, to),
            supplied_basis: admission
          }}, state}

      # issue #167 review M1: a turn_number no greater than the highest
      # already recorded for this OPEN conversation is late, duplicate, or
      # out-of-order — reject before it can corrupt turns/tokens. Checked
      # after participants_mismatch (only meaningful once from/to are
      # confirmed legitimate) and before the brand-new-conversation cap
      # (existing is never nil here).
      existing != nil and turn_number <= existing.max_turn_number ->
        {:reply, {:error, :stale_turn}, state}

      existing == nil and map_size(state.conversations) >= limits.max_conversations ->
        # Bound total in-flight conversations so a malicious wrapper streaming
        # fresh cids cannot grow the map without limit. Existing entries
        # (open or tombstoned) are unaffected.
        {:reply, {:error, :too_many_conversations}, state}

      true ->
        # `existing`, if present here, is guaranteed OPEN — the :closed case
        # already returned above.
        entry =
          existing ||
            %{
              status: :open,
              turns: 0,
              max_turn_number: 0,
              ordinary_turns: %{},
              entry_ref: make_ref(),
              delivery_slots: %{},
              last_turn_from: nil,
              last_ordinary_done: false,
              tokens: 0,
              started_at: now,
              # Wallclock counterpart of `started_at` for operator display
              # (issue #276) — `now` is monotonic ms with no fixed epoch.
              started_at_wall: DateTime.utc_now() |> DateTime.to_iso8601(),
              agents: MapSet.new(),
              done_by: MapSet.new(),
              notified_unreachable: MapSet.new()
            }

        agents = entry.agents |> MapSet.put(from) |> MapSet.put(to)
        done_by = if done?, do: MapSet.put(entry.done_by, from), else: entry.done_by

        next = %{
          entry
          | turns: entry.turns + 1,
            max_turn_number: turn_number,
            ordinary_turns:
              if(admission == :notice,
                do: entry.ordinary_turns,
                else: Map.put(entry.ordinary_turns, from, turn_number)
              ),
            tokens: entry.tokens + token_estimate(body),
            agents: agents,
            done_by: done_by,
            # `from` just spoke here, so any earlier "unreachable" mark for it
            # is stale: a later disconnect must notify its peers again.
            notified_unreachable: MapSet.delete(entry.notified_unreachable, from)
        }

        next =
          case admission do
            :notice ->
              next

            _ ->
              next
              |> Map.put(:last_turn_from, from)
              |> Map.put(:last_ordinary_done, done?)
              |> Map.update(:delivery_slots, nil, fn slots ->
                if is_map(slots), do: Map.put(slots, {from, to, turn_number}, nil)
              end)
          end

        evaluate(state, cid, next, limits, now)
    end
  end

  # Durable links can outlive a conversation or precede a failed send.
  # Keep evidence only for links admitted in this incarnation.
  defp record_work(state, cid, admission, work) do
    entry = state.conversations[cid]
    id = work[:id] || entry[:work_id]

    if id do
      proposal? =
        is_integer(admission) and entry.last_ordinary_done and
          work[:waits?] == true and work[:complete?] == true

      updated =
        Map.merge(entry, %{
          work_id: id,
          work_order: System.unique_integer([:monotonic]),
          end_waits_proposed: proposal?,
          waits_ended: false
        })

      put_in(state.conversations[cid], updated)
    else
      state
    end
  end

  # Called only on mutual closure. The integer basis was checked against
  # the destination's latest ordinary turn in this same GenServer call.
  defp confirm_work(
         state,
         %{
           end_waits_proposed: true,
           last_turn_from: director,
           work_id: id,
           work_order: order,
           agents: pair
         },
         assignee,
         director,
         true,
         basis,
         %{waits?: true}
       )
       when is_integer(basis) and director != assignee do
    conversations =
      Enum.reduce(state.conversations, state.conversations, fn
        {cid, %{status: :open, work_id: ^id, agents: ^pair, work_order: earlier} = entry}, acc
        when earlier < order ->
          Map.put(acc, cid, %{entry | waits_ended: true})

        _, acc ->
          acc
      end)

    %{state | conversations: conversations}
  end

  defp confirm_work(state, _, _, _, _, _, _), do: state

  defp evaluate(state, cid, next, limits, now) do
    cond do
      MapSet.size(next.agents) > limits.max_concurrent_agents ->
        {:reply, {:exceeded, :max_concurrent_agents},
         close(state, cid, next, :max_concurrent_agents, now)}

      next.turns > limits.max_turns ->
        {:reply, {:exceeded, :max_turns}, close(state, cid, next, :max_turns, now)}

      next.tokens > limits.max_tokens ->
        {:reply, {:exceeded, :max_tokens}, close(state, cid, next, :max_tokens, now)}

      # Spec MUST: every participating agent must have signalled done=true
      # for the conversation to complete. Close the entry only then.
      MapSet.size(next.done_by) > 0 and MapSet.subset?(next.agents, next.done_by) ->
        {:reply, :both_done, close(state, cid, next, :both_done, now)}

      true ->
        {:reply, :ok, %{state | conversations: Map.put(state.conversations, cid, next)}}
    end
  end

  # issue #167: transitions the OPEN entry in place to a CLOSED tombstone
  # (moduledoc) rather than deleting it, so a late message on the same cid
  # gets :conversation_closed instead of silently starting a new
  # conversation.
  defp close(state, cid, next, reason, now) do
    %{state | conversations: Map.put(state.conversations, cid, close_entry(next, reason, now))}
  end

  defp room_close_reason({:move, _agent_id, _room_id}), do: :room_changed
  defp room_close_reason({:delete, _room_id}), do: :room_deleted

  # Open conversations of a moved agent whose participants are, after the
  # change, no longer all in one room.
  defp split_conversations(conversations, %{moved: moved} = change) do
    moved = MapSet.new(moved)

    for {cid, %{status: :open, agents: agents}} <- conversations,
        not MapSet.disjoint?(agents, moved),
        agents |> Enum.map(&Rooms.room_of(change, &1)) |> Enum.uniq() |> length() > 1 do
      {cid, MapSet.to_list(agents)}
    end
  end

  defp close_entry(entry, reason, now) do
    %{
      status: :closed,
      reason: reason,
      closed_at: now,
      agents: entry.agents,
      last_turn: entry.turns,
      last_turn_from: entry[:last_turn_from],
      # issue #276 director decision (A): keep the wallclock start time on
      # the tombstone so an operator can still see when a closed
      # conversation started. Every caller passes an OPEN entry here (see
      # this function's call sites), which always carries this key — the
      # Map.get default only guards a hypothetical future caller.
      started_at_wall: Map.get(entry, :started_at_wall)
    }
  end

  defp put_close_reason(row, %{status: :closed, reason: reason}),
    do: Map.put(row, "close_reason", Atom.to_string(reason))

  defp put_close_reason(row, _entry), do: row

  defp peer_done?(entry, agent_id) do
    MapSet.size(entry.agents) == 2 and entry[:last_ordinary_done] == true and
      entry[:last_turn_from] != agent_id
  end

  defp participant_open_entry(state, cid, agent_id) do
    case state.conversations[cid] do
      %{agents: agents} = entry ->
        cond do
          not MapSet.member?(agents, agent_id) -> {:error, :not_participant}
          entry.status == :closed -> {:error, :conversation_closed}
          true -> {:ok, entry}
        end

      nil ->
        {:error, :not_participant}
    end
  end

  defp close_snapshot(entry),
    do: {entry[:entry_ref], entry.turns, entry.max_turn_number}

  # issue #276: an OPEN entry's live turn count keeps counting; a CLOSED
  # tombstone has none (`turns` is dropped at close, see the moduledoc) —
  # `last_turn` is the count frozen at that transition.
  defp operator_turns(%{status: :closed, last_turn: last_turn}), do: last_turn
  defp operator_turns(%{status: :open, turns: turns}), do: turns

  # Defensive catch-all (issue #276 review follow-up, non-blocking).
  # Today this module only ever produces :open / :closed (see
  # close_entry/3 and the entry-creation literal in
  # handle_call({:record, ...})), so this clause is currently
  # unreachable. Kept anyway because list_for_operator/1 folds this
  # function over EVERY tracked conversation in one pass — a future
  # status value reaching here without this function being updated
  # would otherwise raise FunctionClauseError mid-fold, crashing this
  # singleton GenServer and, being in-memory only (moduledoc), losing
  # every OTHER agent's still-tracked conversation for the sake of one
  # unrecognised entry. `0` is a display-only placeholder for "turn
  # count unknown", not a claim about the real count; the warning
  # surfaces the gap so it gets fixed rather than silently masked.
  defp operator_turns(entry) do
    Logger.warning(
      "conversation_states: operator_turns saw unrecognised status " <>
        inspect(Map.get(entry, :status))
    )

    0
  end

  defp schedule_gc do
    Process.send_after(self(), :gc, @gc_interval_ms)
  end

  defp unreachable_pending(conversations, agent_id, include_notified? \\ false) do
    for {cid, entry} <- conversations,
        # issue #167: a CLOSED tombstone has no `notified_unreachable` set
        # (dropped at close) and is not active — exclude it before the field
        # accesses below, and checked first so the comprehension's
        # short-circuit protects them.
        entry.status == :open,
        MapSet.member?(entry.agents, agent_id),
        include_notified? or
          (entry[:waits_ended] != true and
             not MapSet.member?(entry.notified_unreachable, agent_id)) do
      {cid, entry.agents |> MapSet.delete(agent_id) |> MapSet.to_list()}
    end
  end

  # Coarse token estimate — divide body bytes by 3 (docs/reference/inter-agent/conversations.md). Good enough to prevent runaway, not a billing-grade count.
  defp token_estimate(body) when is_binary(body) do
    div(byte_size(body), 3) + 1
  end

  defp token_estimate(_), do: 1
  defp ordinary_turn(nil, _peer), do: 0
  defp ordinary_turn(entry, peer), do: Map.get(entry.ordinary_turns, peer, 0)
end
