defmodule KaoiroServerWeb.AgentsChannel do
  @moduledoc """
  Client-facing fan-out. After joining `agents:lobby` the channel pushes a
  `snapshot` event with the current agent_id => latest envelope map;
  `envelope` broadcasts follow as agents change state. Both are sanitized
  per role via an **allow-list** policy (ADR-0021): operators receive the
  full stream, viewers receive only what is explicitly cleared for them.
  Today that means `state_change` (with `ext` stripped) and `agent_deleted`;
  `permission_request` is rewritten to a synthetic `state_change` so the
  grid still tracks `waiting_permission` without leaking `tool_name` /
  `input` / `request_id`. Every other event/type is dropped for viewers
  (fail-closed for any future addition).

  Operators additionally get a `history` push (the per-agent reply log)
  on join and the live `log` / `result` reply envelopes; viewers receive
  neither, since reply lines carry tool I/O that may hold secrets
  (ADR-0012, docs/reference/security/enforcement-boundaries.md).

  `handle_out`'s role gate above reads `socket.assigns[:role]`, the
  role `ClientSocket.connect/3` resolved — a snapshot, not re-checked
  per envelope (the per-subscriber-per-envelope cost of doing so was
  weighed and rejected, issue #148/#160). `join/3` re-resolves that
  snapshot live once, right before completing the join: an allow-list
  change landing in the connect-to-join gap can otherwise race past
  `KaoiroServer.OAuthAllowlistWatcher`'s disconnect broadcast (issue
  #160 must-fix 2 — the transport's disconnect-topic subscription is
  not yet live at `connect/3` return time, but always is by `join/3`).
  A mismatch here refuses the join instead of proceeding, so a stale
  role never gets the operator-only `snapshot`/`history`/`hosts` push
  in the first place. The re-solved role, once fan-out is under way,
  goes stale again until something forces a reconnect — the watcher's
  ongoing per-identity disconnects (triggered by allow-list edits) and
  `current_role/1`'s per-operator-action re-resolution (#148) are what
  keep that window bounded, not this gate on its own.

  Inbound (Phase 3, specs/protocol.md): `instruction`,
  `permission_decision`, `interrupt` (issue #51), and `set_model` /
  `set_effort` (issue #54) are accepted from operator clients only and
  relayed to the target wrapper topic without interpreting the content
  (agent-agnostic). No delivery guarantee — a
  relay to a disconnected wrapper is lost and the requester learns via
  timeout (ADR-0011). `clear_history` (operator-only, issue #48) drops
  the server-side reply log of past sessions and broadcasts
  `history_cleared` so every client re-filters its transcript; it touches
  only the in-memory ring buffer, never the wrapper's session logs.
  `delete_agent` (operator-only, issue #14; extended by ADR-0030 D6)
  purges an offline agent from every server-side store — `AgentStates`
  (memory) + `AgentDirectory` / `SessionPointers` / `PermissionModes`
  (persistent) — and broadcasts `agent_deleted` so every client drops it
  from the grid. Accepts both AgentStates-known disconnected agents and
  directory-only entries whose AgentStates counterpart is absent (server
  restarted with only the DETS-persisted identity, or a restore that never
  succeeded); a still-live agent is rejected via the AgentStates
  disconnected guard so it cannot be dropped from under its wrapper.

  Host lifecycle (ADR-0023, issue #67): `spawn` / `stop` / `restart` /
  `enumerate_sessions` are operator-only and relay to the addressed
  `runner:<host_id>` without interpreting the payload (host/agent-agnostic,
  like the wrapper relay). `spawn` additionally rejects an `agent_id` that
  is already running (server-stage dedup, the runner-local lock being the
  second stage, issue #68). `enumerate_sessions` uses the agent's saved
  engine for detail requests and resolves `cwd` from
  the agent's SessionPointer when the client omits it (detail-view path —
  the wrapper may not yet have reported ext.cwd), so the runner still
  receives the `{cwd}` shape it expects. `resume_session` swaps a live
  agent's active session to an operator-picked session_id (kill + relaunch
  inside the runner supervisor entry), or reuses the restore path for a
  disconnected one; the wire is server-authoritative — the client supplies
  only agent_id + session_id, cwd is preserved. The runner's replies
  (`runner_sessions` / `spawn_result`) and host registration updates
  (`hosts`) ride `agents:lobby` but are operator-only in handle_out —
  host/session info must never reach a viewer (#27/ADR-0021, fail-closed).

  `launch_defaults` (issue #88) is operator-only like the rest of the
  launch UI's requests but, unlike them, never touches the runner: it
  replies synchronously with a persona-scoped `%{persona_id => effort}`
  map computed by joining `AgentDirectory` and `SessionPointers` at read
  time (see `launch_defaults/0`), so LaunchDialog can default a persona's
  effort picker to whatever it last committed. No new persistent store —
  the 2026-07-23 scope decision on the issue found the two existing
  stores already carry everything needed.
  """

  use Phoenix.Channel

  require Logger

  alias KaoiroServer.AgentAcceptance
  alias KaoiroServer.AgentDirectory
  alias KaoiroServer.AgentActivity
  alias KaoiroServer.AgentStates
  alias KaoiroServer.AgentStatusLines
  alias KaoiroServer.Auth
  alias KaoiroServer.ClearWatermarks
  alias KaoiroServer.ClientList
  alias KaoiroServer.ConversationStates
  alias KaoiroServer.DeliveryStates
  alias KaoiroServer.ExternalEngine
  alias KaoiroServer.HostRegistry
  alias KaoiroServer.PermissionModes
  alias KaoiroServer.PermissionRecovery
  alias KaoiroServer.PermissionSettings
  alias KaoiroServer.PersonaAssets
  alias KaoiroServer.PlannedDisconnects
  alias KaoiroServer.Matters
  alias KaoiroServer.Rooms
  alias KaoiroServer.SessionLifecycleEvents
  alias KaoiroServer.SessionPointers
  alias KaoiroServer.SessionResets
  alias KaoiroServer.StateSheets
  alias KaoiroServer.TaskStates
  alias KaoiroServer.TokenDenylist
  alias KaoiroServer.TransportLimits
  alias KaoiroServer.Users
  alias KaoiroServer.WorkStore
  alias KaoiroServer.WorkReducer
  alias KaoiroServerWeb.AgentId
  alias KaoiroServerWeb.ClientSocket
  alias KaoiroServerWeb.PeerConnectivity
  alias KaoiroServerWeb.SheetEvents
  alias KaoiroServerWeb.StatusLineHistory
  alias KaoiroServerWeb.StatusLineSnapshot
  alias KaoiroServerWeb.StatusLineVisibility
  alias KaoiroServerWeb.SynthEnvelope

  require PermissionModes

  # Resource bound for an operator instruction; generous for prose,
  # far below the wrapper-side envelope cap.
  @max_instruction_bytes 65_536

  # Aggregate cap on the relayed payload (issue #26). Extra keys pass
  # through opaquely for forward-compat, so a per-key check is not enough;
  # this bounds the whole map. Sized above a max instruction (text alone
  # may reach @max_instruction_bytes) plus the decision/extra-key overhead.
  @max_relay_bytes 131_072

  # Final per-pane display cap (ADR-0051 D6). Applies to the MERGED
  # transcript + IA projection, so the two sources cannot add up past it.
  @max_projection 200

  # ClientSerializer drops every broadcast outside this list for all roles.
  # All viewer-gated events go through handle_out. `agent_deleted` also
  # intercepts so its client frame is stamped by the same sole egress point
  # while preserving its existing delivery to both roles. The runner →
  # operator events (`runner_sessions` / `spawn_result` / `hosts`) carry
  # host/session info and are operator-only (ADR-0023, ADR-0021).
  intercept([
    "agent_deleted",
    "envelope",
    "history_cleared",
    "history_reset",
    "history_replay_complete",
    # Only operators and admins receive restored IA rows (ADR-0051).
    "history_replay_envelope",
    "runner_sessions",
    "spawn_result",
    "hosts",
    # Engine-catalog probe outcome (Option E, ADR-0039). Operator-only
    # like the other runner→operator broadcasts on this topic; carries a
    # runner-scoped host_id + engine + request_id so the client can toast
    # the paired LaunchDialog refresh.
    "catalog_result",
    # Session-reset lifecycle broadcasts (ADR-0036 F7, phase-17 17-4).
    # previous_session_id / to_session_id are session identifiers that
    # ADR-0021 keeps operator-only; the intercept lets handle_out gate
    # them the same way runner_sessions / spawn_result / hosts are gated.
    "session_reset_started",
    "session_reset_completed",
    "session_reset_failed",
    # Recipient dispatch watermarks are an operator diagnostic (issue #237).
    # Keep live updates behind the same role gate as their join-time snapshot.
    "delivery_status",
    # Connected wrapper artifact identity is operator-only, like host build
    # identity; viewers do not receive package provenance.
    "wrapper_build_info",
    # Live directory refresh after a rename (issue #187 段階3, D16). The
    # join-time push (`handle_info(:after_join, ...)` above) was the only
    # producer of this event before rename existed, so it was never
    # broadcast and therefore never needed interception; a rename now
    # broadcasts it to every already-joined operator, and viewers must
    # not receive AgentDirectory contents (ADR-0030 D10) — same
    # operator-only gate as `history_cleared`.
    "directory",
    "agent_registered",
    "work_changed",
    "work_scope_overlap",
    # Agent status lines (issue 482). `status_line` is filtered per viewer by
    # the one visibility predicate; `status_line_settings` is the retention
    # pick and is operator-only. `status_line_snapshot` is pushed straight
    # from the join and needs no interception.
    "status_line",
    "status_line_settings",
    "action_marker_snapshot",
    "action_marker_changed",
    "delivery_policy_changed",
    # Rooms and memberships (issue #537). The broadcast carries the stored
    # snapshot; `handle_out` projects it per role, because a viewer sees
    # only the memberships of the agents in its own grid.
    "rooms_snapshot",
    "matters_snapshot"
  ])

  # Every server -> client event must leave through `push_versioned/3`.
  # Internal PubSub broadcasts deliberately do not carry a wire version:
  # that keeps the stamp's source of truth at the client boundary.
  @client_event_policy MapSet.new(~w(
    snapshot task_snapshot delivery_snapshot history hosts directory agent_registered
    history_cleared history_reset history_replay_complete
    history_replay_envelope agent_deleted delivery_status
    session_reset_started session_reset_completed session_reset_failed
    work_changed work_scope_overlap
    envelope spawn_result runner_sessions catalog_result wrapper_build_info
    status_line_snapshot status_line status_line_settings delivery_policy_changed
    action_marker_snapshot action_marker_changed
    rooms_snapshot matters_snapshot open_conversations_snapshot
    operator_questions_snapshot operator_question_changed
    state_sheet_snapshot state_sheet_changed state_sheet_reset panel_changed
  ))

  @open_conversations_interval_ms 1_000
  @open_conversations_max 200

  @join_snapshot_events [
    {"snapshot", "agents"},
    {"task_snapshot", "tasks"},
    {"delivery_snapshot", "deliveries"}
  ]

  def client_event_policy, do: @client_event_policy

  def join_snapshot_events, do: Map.new(@join_snapshot_events)

  def validate_join_snapshot_frames(frames) when is_map(frames) do
    expected_events = MapSet.new(Enum.map(@join_snapshot_events, &elem(&1, 0)))
    actual_events = MapSet.new(Map.keys(frames))

    if MapSet.equal?(expected_events, actual_events) and
         Enum.all?(@join_snapshot_events, fn {event, key} ->
           is_map(frames[event]) and Map.has_key?(frames[event], key)
         end) do
      :ok
    else
      {:error, :snapshot_frame_key_mismatch}
    end
  end

  # Error reasons cleared for verbatim return to the client (issue #62).
  # Anything outside this set is a bug or a future internal value (a
  # tuple, an internal path, a stack fragment) and must not leak through
  # `to_string/1`; `safe_reason/1` logs it and returns "internal_error".
  @safe_reasons ~w(forbidden unknown_event unknown_agent not_disconnected noop
                   payload_too_large missing_agent_id invalid_agent_id
                   already_running missing_host_id invalid_host_id
                   unknown_host unknown_persona invalid_persona
                   cwd_not_allowed invalid_cwd invalid_name no_session
                   missing_session_id invalid_session_id
                   unknown_upload invalid_engine engine_not_supported
                   agent_busy agent_not_owned unsupported_session_reset
                   session_reset_pending reserved_session_command
                   invalid_mode missing_user_id invalid_user_id
                   unknown_user revision_exhausted revision_conflict
                   missing_conversation_id conversation_closed
                   unknown_conversation_id invalid_approval
                   invalid_payload agent_unavailable
                   unsupported_permission_switch permission_not_ready
                   persistence_failed timeout
                   exceeds_launch_ceiling stale_work_revision work_not_authorized
                   unknown_work work_state_conflict subject_mismatch
                   work_link_conflict work_carriage_invalid unsupported_work_operation operation_id_conflict
                   operation_id_expired unknown_operation work_capacity
                   transfer_pending verdict_not_effective
                   invalid_status_line_retention status_line_unavailable
                   status_line_history_too_large
                   session_lifecycle_unavailable
                   missing_room_id unknown_room lobby_protected invalid_room_name
                   rooms_unavailable room_change_unconfirmed room_mismatch
                   cleanup_targets_unavailable clients_unavailable
                   unknown_matter invalid_title invalid_goal goal_too_large matter_closed
                   matter_already_open too_many_open_matters matters_unavailable
                   matter_not_saved matter_change_unconfirmed
                   unknown_action_marker action_marker_unavailable)a

  # session_id charset — mirrors runner/src/sessions.ts SESSION_ID_PATTERN
  # (Claude Code's UUID-shaped JSONL filenames). Validated at this boundary so
  # a path-separator or dot injection cannot ride into the wrapper's
  # `--resume` arg or the F4 same-session lock via server → runner.
  # Roles that hold operator capabilities (ADR-0050 D2: admin > operator >
  # viewer). Every operator-vs-viewer gate in this module reads this list
  # instead of comparing to `:operator`, because the gates are spread over
  # a dozen sites — snapshot keys, six `handle_out` pushes, the inbound
  # `require_operator/1`, the envelope allow-list, and the reset guard.
  # Enumerating them one by one is how a new role silently loses half its
  # visibility: adding admin to `require_operator/1` alone would have let
  # an admin issue every operator command while receiving none of the
  # operator-only pushes. A module attribute (not a function) so it stays
  # usable in guards.
  @operator_capable_roles [:operator, :admin]

  @session_id_pattern ~r/^[A-Za-z0-9-]{1,128}$/

  # Display-name bound shared by `apply_custom_name/2` (spawn-time, #22)
  # and `validate_rename_name/1` (live rename, issue #187 段階3): both
  # enforce the SAME 64-grapheme-cluster / no-control-char rule, so the
  # rule lives in one place rather than two independently-typed regexes
  # that could drift. `String.length/1` counts grapheme clusters, not
  # UTF-16 code units or code points (matches the bound this repo's other
  # display_name validators use, e.g. `WrapperChannel.valid_display_name/1`,
  # issue #187 段階2 MF-1).
  @display_name_max_graphemes 64
  @display_name_max_bytes 256
  @display_name_control_char_pattern ~r/[\x00-\x1f\x7f]/

  @impl true
  def join("agents:lobby", params, socket) do
    # Re-resolve live before completing the join (issue #160 must-fix 2,
    # ふじ 2026-08-05): connect/3 resolved a role that may have gone
    # stale in the window between connect and this join if the
    # allow-list changed in between and OAuthAllowlistWatcher's
    # disconnect broadcast raced the transport's socket-id subscription
    # (Phoenix.Socket.__init__/1 subscribes AFTER connect/3 returns, so
    # a broadcast fired in that gap is missed and never resent — the
    # watcher's checkpoint has already advanced past that diff). By the
    # time join/3 runs the subscription has always completed, so
    # current_role/1's disconnect here is never itself racy. A mismatch
    # refuses the join instead of proceeding to :after_join, which would
    # otherwise push the operator-only snapshot/history/hosts payload
    # under the stale role.
    if current_role(socket) == socket.assigns[:role] do
      socket = assign(socket, :client_features, ClientList.register(params))

      # The PubSub subscription only becomes active once join/3 returns, so
      # a snapshot replied here could miss an envelope broadcast in between.
      # Pushing it from handle_info runs after the subscription is live; a
      # broadcast racing the snapshot is then delivered twice at worst
      # (idempotent: last write per agent_id wins), never lost.
      send(self(), :after_join)
      capabilities = %{delivery_policy_control: "v1"}

      capabilities =
        if socket.assigns[:role] in @operator_capable_roles,
          do:
            Map.merge(capabilities, %{
              action_marker: "v1",
              action_marker_clear: "v1",
              client_list: "v1",
              matters: "v1",
              state_sheet: "v1",
              panels: "v1",
              operator_questions: "v1",
              operator_question_exchanges: "v1",
              restore_cwd: "v1"
            }),
          else: capabilities

      {:ok, capabilities, socket}
    else
      {:error, %{reason: safe_reason(:forbidden)}}
    end
  end

  @impl true
  def handle_info(:after_join, socket) do
    role = socket.assigns[:role]

    {states, external_engines} =
      if role in @operator_capable_roles,
        do: AgentStates.operator_snapshot(),
        else: {AgentStates.snapshot(), %{}}

    agents =
      states
      |> Enum.flat_map(fn {id, envelope} ->
        envelope = policy_snapshot_envelope(id, envelope)

        case sanitize_envelope_for(role, envelope) do
          :drop -> []
          {:ok, sanitized} -> [{id, sanitized}]
        end
      end)
      |> Map.new()

    {agents, snapshot_incomplete?} = AgentStates.wire_projection(agents, external_engines)

    # issue #170 (ADR-0048 F3): the active task set rides the dedicated
    # join-time task_snapshot frame. Operator-only (こはく決定 2026-08-09):
    # F5's progress meta (summary/last_tool_name) is content-bearing, the
    # issue's own goal is operator-facing, and ADR-0021 F2's fail-closed
    # default is "narrow unless asked" — an empty map for viewer, exactly
    # like every other role-gated field on this push, rather than a
    # separate `sanitize_envelope_for` clause per task (the existing
    # `:operator` / `:viewer` catch-alls in that function already gate
    # `type=task` correctly for the LIVE broadcast path;
    # see handle_out("envelope", ...) below — this key mirrors the same
    # policy for the snapshot path specifically).
    tasks = if role in @operator_capable_roles, do: TaskStates.snapshot(), else: %{}

    {deliveries, delivery_snapshot_incomplete?} =
      if role in @operator_capable_roles,
        do: DeliveryStates.wire_projection(),
        else: {%{}, false}

    agent_snapshot = %{"agents" => agents}

    agent_snapshot =
      if snapshot_incomplete?,
        do: Map.put(agent_snapshot, "snapshot_incomplete", true),
        else: agent_snapshot

    delivery_snapshot = %{"deliveries" => deliveries}

    delivery_snapshot =
      if delivery_snapshot_incomplete?,
        do: Map.put(delivery_snapshot, "snapshot_incomplete", true),
        else: delivery_snapshot

    snapshot_frames = %{
      "snapshot" => agent_snapshot,
      "task_snapshot" => %{"tasks" => tasks},
      "delivery_snapshot" => delivery_snapshot
    }

    :ok = validate_join_snapshot_frames(snapshot_frames)

    Enum.each(@join_snapshot_events, fn {event, _key} ->
      push_versioned(socket, event, Map.fetch!(snapshot_frames, event))
    end)

    # Issue 482. Supplementary display data, pushed after the closed set of join
    # snapshot frames and not part of it: every role gets the rows it may see,
    # built from the same AgentStates snapshot as the agent frame.
    push_versioned(socket, StatusLineSnapshot.event(), StatusLineSnapshot.build(role, states))

    # Issue #537. Supplementary like the frame above. Skipped when the rooms
    # cannot be read: a client must not fill a missing snapshot with the lobby.
    with {:ok, rooms} <- Rooms.snapshot() do
      push_rooms(socket, rooms)
    end

    # Reply-log history, host set, and the identity ledger are operator-only;
    # viewers stay at the grid and never see host info (cwd allow-lists are
    # sensitive, #46) or the offline-agent directory (ADR-0030 D10). The
    # directory carries persona (+ operator-picked custom name) so the client
    # can render offline agents' tiles for the restore UI (ADR-0030 D5).
    if role in @operator_capable_roles do
      # `clear_watermarks` (issue #106) rides the same push as a
      # display-only hint (agent_id => ISO ts) so a live dashboard can
      # show "cleared at ..." without a follow-up round trip. The
      # authoritative filter has already run server-side inside
      # `merged_histories/0` before this push — the client does NOT do
      # its own IA fanOut anymore (ふじ M6/M7 fix, 2026-07-23). Missing
      # key on a legacy client is ignored (additive, no protocol
      # version bump).
      #
      # `history_projection: "per-pane-v1"` (ふじ R3 must-fix, 2026-07-23)
      # is the wire marker that this payload has already been fanned out
      # to both sender and receiver panes per envelope. The bundled
      # dashboard no longer reads it and always merges the payload as
      # per-pane; it is still sent for tabs opened before an update,
      # whose code copies rows between panes when the marker is not
      # `per-pane-v1`.
      #
      # `projection_epoch` (ADR-0051 D4) identifies THIS projection's
      # lifetime. A tab that reconnects across a server restart sees a
      # different value and discards the baseline it would otherwise
      # merge into — the ghost-log fix.
      push_versioned(socket, "history", history_payload())

      push_versioned(
        socket,
        "hosts",
        hosts_payload(HostRegistry.snapshot(PersonaAssets.all_personas()))
      )

      with {:ok, markers} <- AgentStates.action_marker_snapshot(),
           true <-
             TransportLimits.snapshot_frame_fits?(
               "action_marker_snapshot",
               Map.put(markers, "version", "0")
             ) do
        push_versioned(socket, "action_marker_snapshot", markers)
      end

      push_versioned(socket, "directory", directory_payload(AgentDirectory.all()))

      push_versioned(
        socket,
        "wrapper_build_info",
        wrapper_build_info_payload(KaoiroServer.WrapperBuildInfos.snapshot())
      )

      # The retention pick behind the change log. A settings call that cannot
      # be answered (the store is restarting) skips the push; the store
      # announces its settings once it is up.
      with {:ok, settings} <- AgentStatusLines.settings() do
        push_versioned(socket, "status_line_settings", status_line_settings_payload(settings))
      end
    end

    # Both the baseline and later updates originate in the store,
    # preserving their order even when the join races a save.
    if role in @operator_capable_roles do
      Matters.baseline()
      # Subscribe first so a save just after the snapshot cannot be missed.
      :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions")
      KaoiroServer.OperatorQuestions.baseline()
    end

    socket =
      if role in @operator_capable_roles do
        :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
        watch_sheets(socket)
      else
        socket
      end

    {:noreply, refresh_open_conversations(socket)}
  end

  def handle_info(:state_sheet_reset, socket) do
    socket = socket |> drop_sheets() |> watch_sheets()
    if socket.assigns.sheet_owner, do: sheet_push(socket, "state_sheet_reset", %{})
    {:noreply, socket}
  end

  def handle_info({:DOWN, ref, :process, pid, _}, %{assigns: %{sheet_owner: {pid, ref}}} = socket) do
    sheet_unavailable(socket, %{})
    {:noreply, drop_sheets(socket)}
  end

  def handle_info(msg, socket)
      when elem(msg, 0) in [
             :state_sheet_changed,
             :state_sheet_unavailable,
             :panel_changed,
             :panel_unavailable
           ] do
    SheetEvents.protect(fn -> sheet_notice(socket, msg) end, fn ->
      sheet_push(socket, "state_sheet_reset", %{})
    end)

    {:noreply, socket}
  end

  def handle_info({:sheet_timeout, id}, socket), do: finish_sheet(socket, id, :timeout)

  def handle_info({[:alias | id], _} = msg, socket), do: finish_sheet(socket, id, msg)
  def handle_info({:DOWN, id, :process, _, _} = msg, socket), do: finish_sheet(socket, id, msg)

  def handle_info({:matters_snapshot, payload}, socket),
    do: handle_out("matters_snapshot", payload, socket)

  def handle_info({event, payload}, socket)
      when event in [:operator_questions_snapshot, :operator_question_changed],
      do: handle_out(Atom.to_string(event), payload, socket)

  def handle_info(:refresh_open_conversations, socket),
    do: {:noreply, refresh_open_conversations(socket)}

  # Re-reads on beats fixed at join: a slow read skips the beats it missed and
  # does not shift the later ones. An unchanged view sends nothing.
  defp refresh_open_conversations(socket) do
    due = socket.assigns[:open_conversations_due] || System.monotonic_time(:millisecond)
    payload = open_conversations_payload(socket.assigns[:role])

    if payload != socket.assigns[:open_conversations],
      do: push_versioned(socket, "open_conversations_snapshot", payload)

    missed = div(System.monotonic_time(:millisecond) - due, @open_conversations_interval_ms)
    next = due + (missed + 1) * @open_conversations_interval_ms
    Process.send_after(self(), :refresh_open_conversations, next, abs: true)
    assign(socket, open_conversations: payload, open_conversations_due: next)
  end

  @impl true
  def handle_out("envelope", envelope, socket) do
    case sanitize_envelope_for(socket.assigns[:role], envelope) do
      :drop -> :ok
      {:ok, sanitized} -> push_versioned(socket, "envelope", sanitized)
    end

    {:noreply, socket}
  end

  # Viewers hold no reply log, so a history_cleared broadcast has nothing
  # to act on; gate it to operator under the same allow-list discipline
  # (ADR-0021) instead of letting it leak the session_id pointer.
  @impl true
  def handle_out("history_cleared", payload, socket) do
    if socket.assigns[:role] in @operator_capable_roles do
      push_versioned(socket, "history_cleared", payload)
    end

    {:noreply, socket}
  end

  # Live directory refresh after a rename (issue #187 段階3, D16). Same
  # operator-only gate as the join-time push this event previously only
  # ever rode (`handle_info(:after_join, ...)` above) — a viewer must not
  # receive AgentDirectory contents (ADR-0030 D10).
  #
  # `payload` here is the RAW `persona_id` + `display_name` broadcast
  # `AgentDirectory.rename/3` sends (issue #209 D19) — join against the
  # CURRENT PersonaAssets manifest happens HERE, per subscriber, not at
  # broadcast time (see `agent_directory.ex`'s own broadcast comment for
  # why: this keeps `AgentDirectory` free of a PersonaAssets dependency
  # without reordering anything, since `handle_out` processes each
  # subscriber's mailbox in the same order the GenServer broadcast them
  # and never re-reads `AgentDirectory`). Uses the SAME
  # `join_directory_entries/1` the join-time push above uses, so a
  # reconnecting client sees an identical shape on both paths.
  @impl true
  def handle_out("directory", %{"entries" => raw_entries}, socket) do
    if socket.assigns[:role] in @operator_capable_roles do
      push_versioned(socket, "directory", directory_payload(raw_entries))
    end

    {:noreply, socket}
  end

  @impl true
  def handle_out("hosts", %{"hosts" => hosts}, socket) when is_map(hosts) do
    if socket.assigns[:role] in @operator_capable_roles do
      current = HostRegistry.snapshot(PersonaAssets.all_personas())
      push_versioned(socket, "hosts", hosts_payload(current))
    end

    {:noreply, socket}
  end

  # Resume reconstruction reset (issue #50, ADR-0014 phase-2): viewers hold no
  # reply log, so gate it operator-only like history_cleared (ADR-0021). The
  # operator clears the agent's transcript before the replayed `log` lines
  # (themselves operator-only) rebuild it.
  @impl true
  def handle_out("history_reset", payload, socket) do
    if socket.assigns[:role] in @operator_capable_roles do
      push_versioned(socket, "history_reset", payload)
    end

    {:noreply, socket}
  end

  @impl true
  def handle_out("history_replay_complete", payload, socket) do
    if socket.assigns[:role] in @operator_capable_roles do
      push_versioned(socket, "history_replay_complete", payload)
    end

    {:noreply, socket}
  end

  # One restored inter-agent row, with the pane it belongs to (ADR-0051 D3-3
  # 追補 / ふじ 30-10 must-fix M2). Sent as its own event precisely so the
  # client does NOT re-fan it across `agent_id ∪ payload.to` the way an
  # ordinary `envelope` is fanned: the pane was decided server-side from the
  # replaying wrapper's channel assigns. Operator-only, like the reset and
  # completion boundaries that bracket it.
  @impl true
  def handle_out("history_replay_envelope", payload, socket) do
    if socket.assigns[:role] in @operator_capable_roles do
      push_versioned(socket, "history_replay_envelope", payload)
    end

    {:noreply, socket}
  end

  # A status line reaches an operator or admin always, and a viewer only for an
  # agent in its own role-filtered snapshot: the same predicate the join
  # snapshot and the history request use, evaluated on the agent's current
  # envelope. One AgentStates call per viewer per event; this must never move
  # onto a per-envelope path (issues #148, #160). Any other role gets nothing.
  @impl true
  def handle_out(event, %{"agent_id" => agent_id} = payload, socket)
      when event in ["status_line", "delivery_policy_changed"] do
    visible? =
      case socket.assigns[:role] do
        role when role in @operator_capable_roles ->
          true

        :viewer ->
          agent_id |> AgentStates.get_envelope() |> StatusLineVisibility.viewer_visible?()

        _other ->
          false
      end

    if visible?, do: push_versioned(socket, event, payload)
    {:noreply, socket}
  end

  @impl true
  def handle_out(event, payload, socket)
      when event in ["operator_questions_snapshot", "operator_question_changed"] do
    if require_operator_role(socket) == :ok, do: push_versioned(socket, event, payload)
    {:noreply, socket}
  end

  def handle_out("rooms_snapshot", rooms, socket) do
    push_rooms(socket, rooms)
    {:noreply, socket}
  end

  # This event intentionally has no role gate. Before it was intercepted it
  # reached viewers by Phoenix's default relay; preserving that behaviour is
  # outside this issue's policy scope, while the funnel owns its wire stamp.
  @impl true
  def handle_out("agent_deleted", payload, socket) do
    push_versioned(socket, "agent_deleted", payload)
    {:noreply, socket}
  end

  # Runner → operator events (ADR-0023). All three carry host-level info
  # (host_id, cwd, session metadata, cwd allow-lists) that is operator-only
  # under the allow-list discipline (ADR-0021): drop them for viewers
  # (fail-closed). Same gate shape as history_cleared.
  @impl true
  def handle_out(event, payload, socket)
      when event in [
             "agent_registered",
             "runner_sessions",
             "spawn_result",
             "hosts",
             # Engine-catalog probe outcome (Option E, ADR-0039).
             # Operator-only like the other runner→operator broadcasts.
             "catalog_result",
             # Session-reset lifecycle broadcasts (ADR-0036 F7, phase-17
             # 17-4). Carry previous_session_id / to_session_id, which
             # ADR-0021 keeps operator-only — same allow-list shape as
             # runner_sessions et al.
             "session_reset_started",
             "session_reset_completed",
             "session_reset_failed",
             "delivery_status",
             "wrapper_build_info",
             "work_changed",
             "work_scope_overlap",
             "status_line_settings",
             "matters_snapshot",
             "action_marker_snapshot",
             "action_marker_changed"
           ] do
    if socket.assigns[:role] in @operator_capable_roles do
      push_versioned(socket, event, payload)
    end

    {:noreply, socket}
  end

  defp sheet_notice(socket, {:panel_changed, {room, target} = key, row, removed}) do
    payload = SheetEvents.panel_change(key, row, removed)
    sheet_frame(socket, "panel_changed", payload, %{"room_id" => room, "target" => target})
  end

  defp sheet_notice(socket, {:panel_unavailable, {room, target}}) do
    sheet_push(socket, "panel_changed", %{
      "room_id" => room,
      "target" => target,
      "unavailable" => true
    })
  end

  defp sheet_notice(socket, {:state_sheet_changed, {room, target} = key, row, removed}) do
    payload = SheetEvents.change(key, row, removed)
    sheet_frame(socket, "state_sheet_changed", payload, %{"room_id" => room, "target" => target})
  end

  defp sheet_notice(socket, {:state_sheet_unavailable, {room, target}}) do
    sheet_unavailable(socket, %{"room_id" => room, "target" => target})
  end

  defp watch_sheets(socket) do
    owner =
      case Process.whereis(StateSheets) do
        nil ->
          sheet_unavailable(socket, %{})
          nil

        pid ->
          {pid, Process.monitor(pid)}
      end

    assign(socket, sheet_owner: owner, sheet_reads: %{})
  end

  defp drop_sheets(socket) do
    if owner = socket.assigns.sheet_owner, do: Process.demonitor(elem(owner, 1), [:flush])

    Enum.each(socket.assigns.sheet_reads, fn {id, {dest, timer}} ->
      Process.cancel_timer(timer)
      Process.demonitor(id, [:flush])
      deliver_sheet(socket, dest, :unavailable)
    end)

    assign(socket, sheet_owner: nil, sheet_reads: %{})
  end

  # Only routing data lives in the socket. Send from this process so the
  # owner cannot publish a change ahead of its preceding baseline reply.
  defp queue_sheet(socket, key, dest) do
    case socket.assigns.sheet_owner do
      nil ->
        deliver_sheet(socket, dest, :unavailable)
        socket

      {pid, _} ->
        id = StateSheets.request(pid, {:read, key})
        timer = Process.send_after(self(), {:sheet_timeout, id}, 5_000)
        assign(socket, :sheet_reads, Map.put(socket.assigns.sheet_reads, id, {dest, timer}))
    end
  end

  defp finish_sheet(socket, id, msg) do
    case Map.pop(socket.assigns.sheet_reads, id) do
      {nil, _} ->
        {:noreply, socket}

      {{dest, timer}, rest} ->
        Process.cancel_timer(timer)

        result =
          case :gen_server.check_response(msg, id) do
            {:reply, result} ->
              result

            _ ->
              Process.demonitor(id, [:flush])
              :unavailable
          end

        SheetEvents.protect(
          fn -> deliver_sheet(socket, dest, result) end,
          fn -> deliver_sheet(socket, dest, :unavailable) end
        )

        {:noreply, assign(socket, :sheet_reads, rest)}
    end
  end

  defp deliver_sheet(socket, {:closed, ref}, result) do
    response = SheetEvents.closed(result)

    if require_operator_role(socket) == :ok,
      do: reply(ref, response),
      else: reply(ref, {:error, SheetEvents.error(:forbidden)})
  end

  defp deliver_sheet(socket, live, {:ok, view}) do
    payload = Map.merge(SheetEvents.snapshot(view), live)
    sheet_frame(socket, "state_sheet_snapshot", payload, live)
  end

  defp deliver_sheet(socket, live, _), do: sheet_unavailable(socket, live)

  defp sheet_frame(socket, event, payload, fallback) do
    if TransportLimits.snapshot_frame_fits?(event, payload),
      do: sheet_push(socket, event, payload),
      else: sheet_unavailable(socket, fallback)
  end

  defp sheet_unavailable(socket, fields),
    do: sheet_push(socket, "state_sheet_snapshot", Map.put(fields, "unavailable", true))

  defp sheet_push(socket, event, payload) do
    if require_operator_role(socket) == :ok, do: push_versioned(socket, event, payload)
  end

  # ADR-0015 stage 2's only client-facing egress point (issue #260 MF-4).
  defp push_versioned(socket, event, payload) when is_map(payload) do
    unless MapSet.member?(@client_event_policy, event) do
      raise ArgumentError,
            "#{event} is not declared in @client_event_policy (ADR-0015 stage 2)"
    end

    push(socket, event, Map.put(payload, "version", "0"))
  end

  # Fail-closed SHAPE gate for every inbound JSON event (ふじ #208 レビュー
  # MF-1). `payload` is raw wire input: a client speaking the Phoenix
  # protocol directly can put any JSON term where the handlers all assume a
  # map, and map operations raise `BadMapError` / `FunctionClauseError` on a
  # scalar — crashing the channel process BEFORE any role gate runs.
  #
  # This is a CLASS, not one site: `Map.delete/2` in the relay normalize,
  # `payload["text"]` in `reject_reserved_session_command/1`, `Map.has_key?/2`
  # in `check_keys/2` all have it, and each is reached through a different
  # handler prologue. Rejecting the shape once, ahead of every clause, is
  # what closes it — patching the individual call sites leaves whichever
  # prologue the next handler happens to add.
  #
  # `missing_agent_id` keeps the closed reason vocabulary unchanged: it is
  # what `fetch_agent_id/1` already returns for this exact input, and what
  # the pre-#208 ordering replied. `attach_chunk` is excluded because its
  # payload is legitimately NOT a map (a `{:binary, data}` V2 frame); its
  # own clause below handles the valid shape and drops anything else.
  @impl true
  def handle_in(event, payload, socket)
      when event != "attach_chunk" and not is_map(payload) do
    {:reply, {:error, %{reason: safe_reason(:missing_agent_id)}}, socket}
  end

  def handle_in("instruction", payload, socket) do
    # One live resolution per handler, shared by the guard and the relay
    # (ふじ must-fix B on issue #148).
    role = current_role(socket)

    with :ok <- reject_reserved_session_command(payload),
         :ok <- guard_against_reset_pending(role, payload),
         :ok <- valid_operator_intent(payload["delivery_intent"]) do
      with :ok <- require_operator(role, payload, "instruction", "relaying"),
           {:ok, agent_id} <- fetch_agent_id(payload),
           :ok <- check_keys(payload, [{"text", &valid_instruction_text?/1}]),
           {intent, reason} =
             KaoiroServer.DeliveryPolicyAdmission.operator_intent(
               agent_id,
               payload["delivery_intent"]
             ),
           # Older clients still send `action_marker_ids`. A send never clears a
           # marker, and the field must not reach the wrapper.
           relayed =
             payload
             |> Map.delete("downgrade_reason")
             |> Map.delete("action_marker_ids")
             |> Map.put("delivery_intent", intent)
             |> wrapper_relay_payload(),
           :ok <- check_relay_size(relayed),
           :ok <- require_instruction_recipient(agent_id) do
        # Before the broadcast: a read the agent makes because of this
        # instruction then finds it recorded. If Rooms is down it is lost.
        Rooms.instructed(agent_id, socket.assigns.client_features)
        KaoiroServerWeb.Endpoint.broadcast("wrapper:#{agent_id}", "instruction", relayed)

        reply = %{"delivery_intent" => intent}
        reply = if reason, do: Map.put(reply, "downgrade_reason", reason), else: reply
        {:reply, {:ok, reply}, socket}
      else
        {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
      end
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Clears one manual marker the peer did not withdraw. The store is asked
  # once, without a known-agent lookup first: that call would exit this
  # channel while the store is down, where the marker call answers.
  def handle_in("clear_action_marker", payload, socket) do
    with :ok <- require_operator(socket, payload, "clear_action_marker"),
         {:ok, agent_id, id} <- fetch_marker_target(payload),
         :ok <- AgentStates.clear_action_marker(agent_id, id) do
      {:reply, :ok, socket}
    else
      {:error, %{"reason" => "action_marker_unavailable"}} ->
        {:reply, {:error, %{reason: safe_reason(:action_marker_unavailable)}}, socket}

      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("work_control", %{"work_control" => operation} = payload, socket)
      when is_map(operation) do
    with :ok <- require_operator(socket, payload, "work_control"),
         {:ok, principal} <- resolve_permission_actor(socket),
         {:ok, result} <- WorkStore.apply(principal, operation, %{operator: true}) do
      work_id = result.work.work_id
      {:ok, %{work: work}} = WorkStore.status(principal, work_id)
      KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "work_changed", %{"work" => work})

      if operation["op"] == "assign" do
        Enum.each(WorkStore.scope_overlaps(work_id), fn overlap ->
          KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "work_scope_overlap", overlap)
        end)
      end

      for id <- Enum.uniq([work.assignee["id"], work.director["id"]]),
          is_binary(id) and AgentStates.connected?(id) and WorkStore.work_control_enabled?(id) do
        principal = %{"kind" => "agent", "id" => id}

        case WorkReducer.status(%{work_id => work}, principal, work_id) do
          {:ok, view} ->
            notice_work = Map.get(view, :work, view)

            notice = %{
              "version" => "0",
              "work" => notice_work,
              "op" => operation["op"],
              "reason" => "operator_control"
            }

            KaoiroServerWeb.Endpoint.broadcast("wrapper:#{id}", "work_notice", notice)

          _ ->
            :ok
        end
      end

      {:reply, {:ok, %{"work_control_result" => result}}, socket}
    else
      {:error, reason} ->
        {:reply, {:error, work_error(reason)}, socket}

      {:duplicate, receipt} ->
        {:reply,
         {:error,
          %{
            reason: "work_operation_deduplicated",
            details: %{work_control_result: Map.put(receipt.result, :deduplicated, true)}
          }}, socket}
    end
  end

  def handle_in("work_control", payload, socket) do
    with :ok <- require_operator(socket, payload, "work_control") do
      {:reply, {:error, %{reason: "invalid_payload"}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("work_yield_status", %{"work_id" => work_id} = payload, socket)
      when is_binary(work_id) do
    with :ok <- require_operator(socket, payload, "work_yield_status"),
         {:ok, _} <- WorkStore.status(%{"kind" => "user", "id" => "operator"}, work_id) do
      tokens = WorkStore.yield_tokens(work_id)

      tokens =
        if is_binary(payload["yield_token"]),
          do: Enum.filter(tokens, &(&1.yield_token == payload["yield_token"])),
          else: tokens

      outcomes =
        Enum.map(tokens, fn token ->
          stage = DeliveryStates.message_status(nil, token.conversation_id, token.turn_number)

          disposition =
            case stage do
              {:ok, %{yield_disposition: value}} -> value
              {:ok, %{status: "expired"}} -> %{outcome: "expired"}
              _ -> %{outcome: "unknown"}
            end

          %{
            yield_token: token.yield_token,
            work_id: work_id,
            disposition: disposition,
            claimed_at_ms: token.claimed_at_ms
          }
        end)

      outcomes =
        if is_binary(payload["yield_token"]) and outcomes == [],
          do: [
            %{
              yield_token: payload["yield_token"],
              work_id: work_id,
              disposition: %{outcome: "expired"}
            }
          ],
          else: outcomes

      {:reply, {:ok, %{"claimed_yields" => outcomes}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("work_yield_status", payload, socket) do
    with :ok <- require_operator(socket, payload, "work_yield_status") do
      {:reply, {:error, %{reason: "invalid_payload"}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("permission_decision", payload, socket) do
    relay(socket, payload, "permission_decision", [
      {"request_id", &is_binary/1},
      {"allow", &is_boolean/1}
    ])
  end

  # AskUserQuestion answer (issue #78, ADR-0027). Operator-only; the validated
  # answers relay opaquely to the wrapper, which returns them to the SDK as the
  # tool's structured answer. `cancelled` (deny) passes through opaquely.
  def handle_in("question_response", payload, socket) do
    relay(socket, payload, "question_response", [
      {"request_id", &is_binary/1},
      {"answers", &is_map/1}
    ])
  end

  # Graceful stop of the current turn (issue #51, ADR-0020). Payload is
  # `{}` after agent_id is stripped — no per-event keys to validate; the
  # shared relay guards (operator, known agent, size cap) still apply.
  # Wrapper-side no-op when no turn is in flight (protocol.md A6).
  def handle_in("interrupt", payload, socket) do
    relay(socket, payload, "interrupt", [])
  end

  # Model / effort switch for a running session (issue #54, ADR-0020).
  # Operator-only; the validated choice relays opaquely to the wrapper, which
  # applies it to subsequent turns via setModel / applyFlagSettings — the
  # server stays agent-agnostic and never interprets the value (protocol.md).
  def handle_in("set_model", payload, socket) do
    role = current_role(socket)

    with :ok <- guard_against_reset_pending(role, payload) do
      relay(socket, payload, "set_model", [{"model", &is_binary/1}], role)
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("set_effort", payload, socket) do
    role = current_role(socket)

    with :ok <- guard_against_reset_pending(role, payload) do
      relay(socket, payload, "set_effort", [{"effort", &is_binary/1}], role)
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Manual retry of the wrapper's supportedModels() catalog fetch (ADR-0037 F6,
  # phase-18-5). Operator-only; the request has no payload fields, so the topic
  # (agent_id) is the only addressing. The wrapper resets its retry counter and
  # kicks a fresh #refreshSupportedModels() attempt regardless of the earlier
  # cap state. Mirrors set_model / set_effort exactly (relay via require_operator,
  # reset-pending gate, unknown_agent from the relay helper).
  def handle_in("refresh_models", payload, socket) do
    role = current_role(socket)

    with :ok <- guard_against_reset_pending(role, payload) do
      relay(socket, payload, "refresh_models", [], role)
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # LaunchDialog engine-catalog refresh (Option E, ADR-0039). Operator-only;
  # payload = %{"host_id" => ..., "engine" => ..., "request_id" => ...,
  # "force" => bool?}. Kept engine-neutral at this layer — the runner
  # decides which engines are live-probable and returns an
  # `unsupported_engine` EngineCatalogResult for the rest. That keeps the
  # server free of engine-specific logic (mirrors ADR-0023's host-agnostic
  # relay stance for spawn/stop/restart).
  def handle_in("refresh_engine_catalog", payload, socket) do
    with :ok <- require_operator(socket, payload, "refresh_engine_catalog", "relaying"),
         {:ok, host_id} <- fetch_host_id(payload),
         :ok <- check_relay_size(Map.put(Map.delete(payload, "host_id"), "version", "0")),
         :ok <- require_catalog_refresh(host_id, payload["engine"]) do
      relay_to_runner(socket, payload, host_id, "refresh_engine_catalog")
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # permission_mode switch for a running session (issue #58). Operator-only;
  # the validated choice relays opaquely to the wrapper (which applies it via
  # query.setPermissionMode) AND persists into PermissionModes so the next
  # start restores the pick. Closed-enum gate keeps a malformed dashboard
  # payload from hitting the SDK.
  def handle_in("set_permission_mode", payload, socket) do
    is_known_mode = fn value -> PermissionModes.valid_mode?(value) end
    role = current_role(socket)

    with :ok <- guard_against_reset_pending(role, payload) do
      case relay(socket, payload, "set_permission_mode", [{"mode", is_known_mode}], role) do
        {:reply, :ok, _} = ok ->
          # Validation already passed; persist before returning so a quick
          # reconnect sees the new pick on its after_join push.
          PermissionModes.record(payload["agent_id"], payload["mode"])
          ok

        other ->
          other
      end
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("get_restore_cwd", payload, socket) do
    with :ok <- require_operator(socket, payload, "get_restore_cwd"),
         {:ok, id} <- fetch_restorable_agent_id(payload),
         # A directly connected wrapper can have a pointer but no restore target.
         %{} <- AgentDirectory.get(id),
         {:ok, %{session_id: sid, cwd: cwd}}
         when (is_binary(sid) or is_nil(sid)) and is_binary(cwd) and cwd != "" <-
           SessionPointers.fetch(id) do
      {:reply, {:ok, %{"restore_cwd" => cwd}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
      _ -> {:reply, {:ok, %{}}, socket}
    end
  end

  def handle_in("get_delivery_policy", payload, socket) do
    with :ok <- require_operator(socket, payload, "get_delivery_policy"),
         :ok <- check_relay_size(payload),
         %{"version" => "0", "agent_id" => _} when map_size(payload) == 2 <- payload,
         {:ok, agent_id} <- known_policy_agent(payload) do
      view = KaoiroServer.DeliveryPolicyAdmission.snapshot(agent_id).view
      {:reply, {:ok, %{"agent_id" => agent_id, "delivery_policy" => view}}, socket}
    else
      {:error, reason} when reason in [:forbidden, :unknown_agent, :policy_unknown] ->
        {:reply, {:error, %{reason: Atom.to_string(reason)}}, socket}

      _ ->
        {:reply, {:error, %{reason: "invalid_payload"}}, socket}
    end
  end

  def handle_in("set_delivery_policy", payload, socket) do
    with :ok <- require_operator(socket, payload, "set_delivery_policy"),
         :ok <- check_relay_size(payload),
         %{"version" => "0", "agent_id" => _, "policy" => policy, "expected_revision" => expected}
         when map_size(payload) == 4 <- payload,
         true <-
           policy in ["on", "off"] and KaoiroServer.DeliveryPolicies.State.expected?(expected),
         {:ok, agent_id} <- known_policy_agent(payload),
         {:ok, row} <-
           AgentAcceptance.run(agent_id, :set_delivery_policy, fn ->
             with :ok <- require_operator_role(current_role(socket)) do
               KaoiroServer.DeliveryPolicies.compare_and_set(
                 agent_id,
                 if(policy == "on", do: :on, else: :off),
                 expected
               )
             end
           end) do
      _ = KaoiroServer.DeliveryPolicyAdmission.refresh(agent_id)
      {:reply, {:ok, %{"revision" => row.revision, "status" => "pending"}}, socket}
    else
      {:error, :revision_conflict, row} ->
        {:reply,
         {:error,
          %{
            "reason" => "revision_conflict",
            "current_revision" => if(row, do: row.revision, else: 0),
            "policy" => if(row, do: Atom.to_string(row.policy), else: "unknown")
          }}, socket}

      {:error, reason}
      when reason in [
             :forbidden,
             :unknown_agent,
             :policy_unknown,
             :persistence_failed,
             :revision_exhausted
           ] ->
        {:reply, {:error, %{reason: Atom.to_string(reason)}}, socket}

      _ ->
        {:reply, {:error, %{reason: "invalid_payload"}}, socket}
    end
  end

  # Engine-neutral sandbox/network_access request (issue #305, ADR-0033
  # F3/F4). NOT a relay/5 opaque pass-through like set_permission_mode
  # above: the server computes state itself — `PermissionSettings.
  # submit_request/6` merges the patch into the agent's latest
  # next-execution pair, allocates the revision, and persists before
  # this handler relays to the wrapper and acks the client (protocol.md,
  # "Permission changes at an execution boundary", whose checks this
  # covers, though not in that section's exact prose order): operator
  # role, payload/size, payload shape, agent identity, reset exclusion
  # (BEFORE the connection/capability checks below it — a pending reset
  # rejects even a disconnected or capability-less agent the same way),
  # current connection, capability metadata readiness + capability, then
  # the store's own raw-baseline check (`permission_not_ready` from
  # `submit_request/6` itself when no baseline has been recorded yet).
  def handle_in("set_permission", payload, socket) do
    role = current_role(socket)

    with :ok <- require_operator(role, payload, "set_permission"),
         :ok <- check_relay_size(payload),
         {:ok, patch} <- fetch_permission_patch(payload),
         {:ok, agent_id} <- fetch_agent_id(payload),
         :ok <- guard_against_reset_pending(role, payload),
         {:ok, envelope, recovery} <- fetch_permission_view(agent_id),
         :ok <- require_agent_connected(envelope),
         :ok <- permit_bundled_permission(agent_id),
         :ok <- require_permission_switch_capability(envelope),
         :ok <- clamp_permission_patch(envelope, patch),
         {:ok, engine} <- fetch_agent_engine(envelope),
         # issue #305 M7, ふじ round 1 / director ruling 2026-09-06 +
         # round-2 correction: the early `guard_against_reset_pending/2`
         # check above ran on THIS channel process before the actual
         # commit — a `session_reset` accepted on a DIFFERENT channel
         # process in between could still slip through. Re-checking the
         # guard AND persisting inside the same `AgentAcceptance.run/3`
         # closure as `session_reset`'s own commit (below) makes the two
         # mutually exclusive at the actual commit point, not just at
         # each handler's own early check.
         #
         # `resolve_permission_actor/1` is ALSO resolved inside this
         # closure, immediately before persist — not before entering it —
         # per director's round-2 correction: resolving it earlier would
         # let a token rotated/revoked DURING the time this request sat
         # queued behind another agent's commit still be honored, since
         # the live `:client_tokens` re-scan would have already happened
         # before the rotation. `Users.get_or_create/4` itself now
         # returns a plain `{:error, :unavailable}` rather than raising
         # (issue #305 M-B, moved to the supply side), so a Users-store
         # outage here degrades this ONE request without ever leaving
         # `AgentAcceptance`'s closure unresolved — the shared
         # serialization point is released either way, so a stuck Users
         # store cannot also block an unrelated `session_reset`.
         {:ok, revision, requested, actor, at, previous} <-
           AgentAcceptance.run(agent_id, :set_permission, fn ->
             with :ok <- SessionResets.guard_instruction(agent_id),
                  {:ok, actor} <- resolve_permission_actor(socket),
                  at = DateTime.utc_now() |> DateTime.to_iso8601(),
                  previous = permission_previous_observation(agent_id),
                  {:ok, revision, requested} <-
                    submit_permission(agent_id, engine, patch, actor, at, recovery) do
               {:ok, revision, requested, actor, at, previous}
             end
           end) do
      # issue #305 M5, ふじ round 1: project the just-accepted request into
      # AgentStates immediately (protocol.md: "The server projects its
      # authoritative latest request to operator snapshots/live state so
      # reloads and other clients see pending requests even before a
      # wrapper report arrives") — do not wait for the wrapper's own
      # envelope to echo `ext.permission_control` back.
      case PermissionSettings.get(agent_id) do
        %{control: control} ->
          AgentStates.overlay_permission_control(
            agent_id,
            PermissionSettings.control_wire(control)
          )

        nil ->
          :noop
      end

      KaoiroServerWeb.Endpoint.broadcast(
        "wrapper:#{agent_id}",
        "set_permission",
        %{
          "version" => "0",
          "revision" => revision,
          "sandbox" => requested.sandbox,
          "network_access" => requested.network_access
        }
        |> maybe_put_approval(Map.get(requested, :approval))
      )

      SessionLifecycleEvents.record_permission_event(
        agent_id,
        "permission_requested",
        at,
        permission_requested_details(revision, requested, actor, previous)
      )

      {:reply,
       {:ok,
        %{
          "revision" => revision,
          "status" => "pending",
          "requested" =>
            %{
              "sandbox" => requested.sandbox,
              "network_access" => requested.network_access
            }
            |> maybe_put_approval(Map.get(requested, :approval))
        }}, socket}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(permission_error_reason(reason))}}, socket}
    end
  end

  # Session-reset control (ADR-0036 F1/F7, phase-17 17-4). Operator-only
  # first-class control that swaps the current wrapper for a fresh one
  # under the same agent_id / persona / cwd / engine, re-applying the
  # phase-15 D8 last-effective snapshot. Server-side validation walks the
  # ADR-0036 F6 checks (operator role → known agent → mode vocabulary →
  # capability advertise → KaoiroState → dispatch-cooldown → duplicate
  # lock); `SessionResets.check_and_acquire/5` bundles the last four in
  # a single GenServer call so no TOCTOU window opens between them.
  # Success emits `session_reset_started` on `agents:lobby` and pushes
  # `reset_session` to `runner:<host_id>`; the runner's `session_reset_result`
  # closes the loop by re-entering `SessionResets.resolve/6`.
  @session_reset_modes ["new", "clear"]
  def handle_in("session_reset", payload, socket) do
    with :ok <- require_operator(socket, payload, "session_reset"),
         :ok <- check_relay_size(payload),
         {:ok, agent_id} <- fetch_agent_id(payload),
         {:ok, mode} <- fetch_reset_mode(payload),
         {:ok, envelope} <- fetch_agent_envelope(agent_id),
         :ok <- require_reset_capability(envelope, mode),
         {:ok, state} <- fetch_kaoiro_state(envelope),
         # issue #305 M7: the reverse direction of the same race
         # `set_permission` closes above — acquiring the reset lock
         # through the shared `AgentAcceptance` choke point so it cannot
         # straddle a `set_permission` commit for the same agent either.
         {:ok, request_id, prev_sid, pointer} <-
           AgentAcceptance.run(agent_id, :session_reset, fn ->
             SessionResets.acquire_from_channel(agent_id, mode, envelope, state, :operator)
           end),
         :ok <- begin_planned_reset(agent_id, request_id) do
      KaoiroServerWeb.Endpoint.broadcast(
        "agents:lobby",
        "session_reset_started",
        started_payload(agent_id, mode, request_id, prev_sid, "operator")
      )

      # ADR-0055 phase-33 Stage B; origin attribution since issue #677.
      SessionLifecycleEvents.record_session_reset_started(
        agent_id,
        DateTime.utc_now() |> DateTime.to_iso8601(),
        %{"origin" => "operator"}
      )

      KaoiroServerWeb.Endpoint.broadcast(
        "runner:#{host_id_of(agent_id)}",
        "reset_session",
        %{
          "version" => "0",
          "agent_id" => agent_id,
          "mode" => mode,
          "request_id" => request_id
        }
        |> maybe_put_previous_session_id(prev_sid)
        # ADR-0014 F1 追補 (resume-privilege-restoration, 藤 D2): the
        # runner uses this snapshot to reapply the last-effective
        # privilege axes to the fresh wrapper. Absent = no-op on the
        # runner side (engine defaults).
        |> SessionResets.put_reset_snapshot(agent_id, pointer)
      )

      {:reply, :ok, socket}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # File-upload wire (file-upload spec / ADR-0025). All three handlers are
  # operator-only and relay to `wrapper:<agent_id>` without inspecting the
  # bytes (server stays agent-agnostic). attach_open registers a per-socket
  # upload_id -> agent_id route so attach_chunk (whose binary header carries
  # only upload_id, not agent_id) can be relayed back to the owning wrapper;
  # attach_close clears the route. Routes live in socket.assigns and die with
  # the operator session — the wrapper's TTL reclaims any orphan bytes.
  def handle_in("attach_open", payload, socket) do
    with :ok <- require_operator(socket, payload, "attach_open", "relaying"),
         relayed = wrapper_relay_payload(payload),
         :ok <- check_relay_size(relayed),
         {:ok, agent_id} <- fetch_agent_id(payload),
         :ok <-
           check_keys(payload, [
             {"upload_id", &is_binary/1},
             {"filename", &is_binary/1},
             {"mime", &is_binary/1},
             {"size", &is_integer/1},
             {"chunks", &is_integer/1}
           ]) do
      KaoiroServerWeb.Endpoint.broadcast("wrapper:#{agent_id}", "attach_open", relayed)
      {:reply, :ok, register_upload_route(socket, payload["upload_id"], agent_id)}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # V2 binary frame: the wire-spec payload arrives wrapped in `{:binary,
  # data}` (Phoenix.Socket.V2.JSONSerializer.decode_binary/1). Drop silently
  # on any failure — binary frames have no JSON reply path, and a chunk
  # without a prior open is a client bug not worth surfacing.
  #
  # ADR-0015 carve-out (issue #208): the ONLY inbound client event that
  # gates on `require_operator_role/1` instead of the version-welded
  # `require_operator/4`. `payload` here is `{:binary, data}` — a fixed
  # length-prefixed header plus raw bytes, with no JSON object to hold a
  # `version` key. Stamping one would need a wire change (a protocol
  # version bump), which #208 rules out of scope; running the check anyway
  # would warn "(absent)" on every chunk of every upload. Recorded as a
  # permanent exception in `docs/specs/protocol.md`.
  def handle_in("attach_chunk", {:binary, data}, socket) when is_binary(data) do
    with :ok <- require_operator_role(socket),
         {:ok, upload_id} <- parse_chunk_upload_id(data),
         {:ok, agent_id} <- lookup_upload_route(socket, upload_id) do
      KaoiroServerWeb.Endpoint.broadcast(
        "wrapper:#{agent_id}",
        "attach_chunk",
        {:binary, data}
      )

      {:noreply, socket}
    else
      {:error, _reason} -> {:noreply, socket}
    end
  end

  # The shape gate above deliberately skips `attach_chunk` (its payload is a
  # `{:binary, data}` tuple, not a map), so this clause closes the same class
  # for it: anything that is not the valid binary frame is dropped rather
  # than left to raise `FunctionClauseError` with no clause to match. Silent
  # like the branch above — a binary frame has no JSON reply path.
  def handle_in("attach_chunk", _payload, socket), do: {:noreply, socket}

  def handle_in("attach_close", payload, socket) do
    with :ok <- require_operator(socket, payload, "attach_close", "relaying"),
         relayed = wrapper_relay_payload(payload),
         :ok <- check_relay_size(relayed),
         {:ok, _payload_agent_id} <- fetch_agent_id(payload),
         :ok <- check_keys(payload, [{"upload_id", &is_binary/1}]),
         {:ok, routed_agent_id} <-
           lookup_upload_route(socket, payload["upload_id"]) do
      # Route via the table, not payload.agent_id: the route table is the
      # source of truth for upload_id -> agent_id (registered at attach_open),
      # symmetric with attach_chunk (whose binary header carries no agent_id).
      # A mismatched payload agent_id is ignored at routing time; the
      # fetch_agent_id check still gates structural validity / known-agent.
      KaoiroServerWeb.Endpoint.broadcast(
        "wrapper:#{routed_agent_id}",
        "attach_close",
        relayed
      )

      {:reply, :ok, clear_upload_route(socket, payload["upload_id"])}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Host lifecycle control (ADR-0023, issue #67). Each is operator-only and
  # relays to the addressed `runner:<host_id>` without interpreting the
  # payload (host/agent-agnostic, mirrors the wrapper relay). The runner
  # acts and reports back via `spawn_result` / `runner_sessions`.
  # Operator launch request (案A, ADR-0024). The client sends only
  # host_id + persona (id) + cwd + optional initial_prompt/resume_session_id;
  # the server resolves the persona against the host's declared set, checks
  # cwd against the host allow-list (T1), allocates a fresh instance agent_id
  # under the host namespace, and mints the per-agent token. server_url is
  # supplied by the runner. The allocated agent_id is returned so the UI can
  # correlate the eventual spawn_result.
  def handle_in("spawn", payload, socket) do
    with :ok <- require_operator(socket, payload, "spawn"),
         {:ok, host_id} <- fetch_host_id(payload),
         {:ok, host} <- fetch_host(host_id),
         {:ok, persona} <- resolve_persona(host, payload),
         {:ok, display_name} <- resolve_spawn_display_name(persona, payload),
         {:ok, cwd} <- fetch_allowed_cwd(host, payload),
         {:ok, engine} <- fetch_allowed_engine(host, payload, :spawn),
         :ok <- validate_launch_permission_mode(engine, payload),
         :ok <- validate_antigravity_approval(engine, payload),
         :ok <- validate_trial_launch(engine, payload),
         :ok <- validate_launch_policy(payload),
         {:ok, agent_id} <- allocate_agent_id(host_id, engine),
         {:ok, launch_room} <- fetch_launch_room(payload),
         :ok <- require_known_room(launch_room),
         request_id <- generate_transition_id(),
         {:ok, spawn_payload} <-
           build_spawn_payload(
             agent_id,
             persona,
             display_name,
             cwd,
             engine,
             Map.put(payload, "request_id", request_id)
           ),
         :ok <-
           AgentActivity.begin_transition(
             agent_id,
             request_id,
             :spawn,
             DateTime.utc_now() |> DateTime.to_iso8601(),
             session_origin:
               if(Map.has_key?(spawn_payload, "resume_session_id"),
                 do: "resumed",
                 else: "new"
               )
           ) do
      # Persist the identity so operator-driven restore keeps working after
      # a server restart when AgentStates is empty (ADR-0030 D2 / D3).
      # issue #209 D19: only `persona["id"]` (the stable reference) and
      # `display_name` are persisted — canonical persona data is never
      # stored here anymore.
      #
      # Ordered BEFORE the spawn broadcast (issue #209 D22):
      # `AgentDirectory.record/4` is now a synchronous call specifically so
      # this ordering closes the race where a wrapper joins immediately
      # after launch and its after-join `display_name_sync`
      # push reads a not-yet-committed entry as `nil` — see `record/4`'s
      # own doc.
      AgentDirectory.record(agent_id, persona["id"], display_name)

      # The room is stored before the launch is broadcast, so the wrapper's
      # own first registration never reads the lobby (issue #1081, ADR-0073).
      # The identity above is recorded first: a membership whose agent_id has
      # no identity is in no list and cannot be removed, while `delete_agent`
      # clears both.
      case place_in_room(agent_id, launch_room) do
        {:error, reason} ->
          if ExternalEngine.external?(engine), do: AgentDirectory.delete(agent_id)
          _ = AgentActivity.resolve_transition(agent_id, request_id, false)
          {:reply, {:error, %{reason: safe_reason(reason)}}, socket}

        :ok ->
          explicit =
            case payload["delivery_policy"] do
              "on" -> :on
              "off" -> :off
              _ -> nil
            end

          seed =
            KaoiroServer.DeliveryPolicies.State.seed(
              explicit,
              Map.get(host, :in_flight_defaults, %{}),
              engine || "claude-code"
            )

          snapshot = launch_snapshot(engine, spawn_payload)

          with :ok <- prepare_launch(agent_id, cwd, engine, seed, snapshot),
               :ok <- seed_launch_pointer(agent_id, cwd, engine, snapshot) do
            if is_binary(spawn_payload["permission_mode"]) do
              PermissionModes.record(agent_id, spawn_payload["permission_mode"])
            end

            KaoiroServerWeb.Endpoint.broadcast("runner:#{host_id}", "spawn", spawn_payload)

            {:reply, {:ok, %{"agent_id" => agent_id, "room_id" => launch_room_id(launch_room)}},
             socket}
          else
            {:error, reason} ->
              _ = AgentActivity.resolve_transition(agent_id, request_id, false)
              {:reply, {:error, %{reason: Atom.to_string(reason)}}, socket}
          end
      end
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("stop", payload, socket) do
    relay_lifecycle_to_runner(socket, payload, "stop")
  end

  def handle_in("restart", payload, socket) do
    relay_lifecycle_to_runner(socket, payload, "restart")
  end

  def handle_in("enumerate_sessions", payload, socket) do
    # `cwd` may be omitted when the client only knows an `agent_id` (detail
    # view: the wrapper may not yet have reported ext.cwd, but the server
    # holds a SessionPointer seeded at spawn time). Resolve it here so the
    # runner always receives a `cwd`.
    with :ok <- require_operator(socket, payload, "enumerate_sessions", "relaying"),
         {:ok, host_id} <- fetch_host_id(payload),
         {:ok, host} <- fetch_host(host_id),
         {:ok, scoped, recorded} <- scope_enumeration(host_id, payload),
         {:ok, _engine} <- enumeration_engine(host, scoped, recorded),
         {:ok, enriched} <- resolve_enumerate_cwd(scoped) do
      relay_to_runner(socket, enriched, host_id, "enumerate_sessions")
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # LaunchDialog persona-scoped effort default (issue #88). Operator-only;
  # unlike enumerate_sessions/spawn this never touches the runner — it is a
  # pure read-time join of AgentDirectory (agent_id -> persona) and
  # SessionPointers (agent_id -> snapshot + effort_revision), computed and
  # replied synchronously like `spawn`'s agent_id allocation. No new store
  # (2026-07-23 scope decision on the issue). See `launch_defaults/0` for
  # the selection order and `SessionPointers.record_snapshot/2` for how
  # effort_revision advances.
  def handle_in("launch_defaults", payload, socket) do
    with :ok <- require_operator(socket, payload, "launch_defaults") do
      {:reply, {:ok, %{"defaults" => launch_defaults()}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-facing conversation list (issue #276, decided 2026-08-29).
  # Pure read-time query, like launch_defaults just above: no wrapper
  # relay, no new store, no live push — ConversationStates already holds
  # everything needed. `require_operator` (operator-capable roles: admin
  # > operator, ADR-0050 D2) is the ONE seam this decision asks to keep
  # isolated so #189's future per-pair permission model can replace it
  # here without touching the view.
  def handle_in("list_conversations", payload, socket) do
    with :ok <- require_operator(socket, payload, "list_conversations"),
         {:ok, conversations} <- list_conversation_rows(payload) do
      {:reply, {:ok, conversations_payload(conversations)}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-facing session_lifecycle timeline pull query (ADR-0055).
  # `fetch_lifecycle_query_agent_id/1` validates FORMAT ONLY (no existence
  # check), deliberately looser than `fetch_agent_id/1` /
  # `fetch_restorable_agent_id/1` elsewhere in this file: neither helper's
  # "known" definition survives `delete_agent` (its
  # `purge_agent_records/1` does not touch `SessionLifecycleEvents`), so
  # gating on either would make a deleted agent's still-persisted history
  # permanently unqueryable — defeating the audit/debugging purpose this
  # query exists for. An unknown/never-existed agent_id returns
  # `events: []`, matching `list_for_agent/2`'s own graceful semantics.
  def handle_in("list_session_events", payload, socket) do
    with :ok <- require_operator(socket, payload, "list_session_events"),
         {:ok, agent_id} <- fetch_lifecycle_query_agent_id(payload),
         {:ok, stored_events} <- fetch_session_lifecycle_events(agent_id) do
      work_titles = resolve_session_event_work_titles(stored_events)

      events =
        for event <- stored_events do
          %{
            "kind" => event.kind,
            "trigger" => event.trigger,
            "at" => event.at,
            "details" =>
              enrich_session_event_details(event.kind, Map.get(event, :details), work_titles)
          }
        end

      {:reply, {:ok, session_events_payload(events)}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator manual close (issue #276 decision): rides the SAME tombstone +
  # conversation_closed notification every hard-limit/GC closure already
  # uses — ConversationStates.close_by_operator/1 performs only the state
  # transition and returns the participant set; delivering the notice is
  # this handler's job, exactly mirroring how a hard-limit closure notifies
  # from record_message/6's return value rather than from inside the
  # GenServer. Same admin gate seam as list_conversations. Idempotent: a
  # second close on an already-closed cid returns conversation_closed
  # rather than sending a duplicate notice or crashing.
  def handle_in("close_conversation", payload, socket) do
    with :ok <- require_operator(socket, payload, "close_conversation"),
         {:ok, cid} <- fetch_conversation_id(payload) do
      case ConversationStates.close_by_operator(cid) do
        {:ok, agent_ids} ->
          SynthEnvelope.deliver_conversation_closed(cid, agent_ids, :operator_closed)
          {:reply, :ok, socket}

        {:error, reason} ->
          {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
      end
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in(event, payload, socket) when event in ["read_state_sheet", "read_closed_sheet"] do
    with :ok <- require_operator(socket, payload, event),
         {:ok, key, live} <- SheetEvents.parse(event, payload) do
      case key do
        {:room, _} ->
          {:reply, {:ok, %{"version" => "0"}}, queue_sheet(socket, key, live)}

        {:closed, _} when is_nil(socket.ref) ->
          {:reply, {:error, SheetEvents.error(:invalid_payload)}, socket}

        {:closed, _} ->
          {:noreply, queue_sheet(socket, key, {:closed, socket_ref(socket)})}
      end
    else
      {:error, :forbidden} -> {:reply, {:error, SheetEvents.error(:forbidden)}, socket}
      {:error, error} -> {:reply, {:error, error}, socket}
    end
  end

  def handle_in(event, payload, socket)
      when event in ["answer_operator_question", "ask_back_operator_question"] do
    with :ok <- require_operator(socket, payload, event),
         reply = KaoiroServerWeb.QuestionEvents.operator(event, payload),
         # Saving can block long enough for the sender to lose access to the row.
         :ok <- require_operator_role(socket) do
      {:reply, reply, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in(event, payload, socket)
      when event in ["open_matter", "update_matter", "close_matter", "list_matters"] do
    with :ok <- require_operator(socket, payload, event),
         {:ok, response} <- Matters.request(event, payload) do
      {:reply, {:ok, response}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Room management (issue #537 Phase 0, docs/reference/inter-agent/rooms.md).
  # Operator-only, gated here and nowhere deeper, like `close_conversation`.
  # Creating and renaming do not change who shares a room, so they go to
  # `Rooms` directly.
  def handle_in(event, payload, socket) when event in ["create_room", "rename_room"] do
    with :ok <- require_operator(socket, payload, event),
         {:ok, name} <- fetch_room_name(payload),
         {:ok, saved} <- save_room(event, payload, name) do
      {:reply, {:ok, %{"room" => Rooms.wire(saved, saved.room_id)}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("set_room_representative" = event, payload, socket) do
    with :ok <- require_operator(socket, payload, event),
         :ok <- check_relay_size(payload),
         true <-
           Map.has_key?(payload, "agent_id") and
             Map.keys(payload) -- ~w(version room_id agent_id) == [],
         {:ok, room} <- fetch_room_id(payload),
         {:ok, agent} <- representative(payload),
         {:ok, _} <- Rooms.nominate(room, agent),
         :ok <- require_operator_role(socket) do
      {:reply, {:ok, %{"room_id" => room, "representative_agent_id" => agent}}, socket}
    else
      false -> {:reply, {:error, %{reason: safe_reason(:invalid_payload)}}, socket}
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # A move or a delete changes who shares a room, so it runs inside
  # ConversationStates, which closes the conversations it splits; this
  # handler then delivers the notices. `closed_count` is what was closed.
  def handle_in(event, payload, socket) when event in ["move_agent", "delete_room"] do
    with :ok <- require_operator(socket, payload, event),
         {:ok, command} <- room_command(event, payload),
         {:ok, change} <- ConversationStates.apply_room_change(command),
         :ok <- announce_room_change(change) do
      {:reply, {:ok, room_change_counts(change, "closed_count")}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Advisory: `closing_count` is what a move or delete would close if it ran
  # now. Nothing is reserved, and the real call decides again.
  def handle_in(event, payload, socket)
      when event in ["preview_room_move", "preview_room_delete"] do
    with :ok <- require_operator(socket, payload, event),
         {:ok, command} <- room_command(event, payload),
         {:ok, change} <- ConversationStates.preview_room_change(command) do
      {:reply, {:ok, room_change_counts(change, "closing_count")}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-only restore (#22, ADR-0014「復帰」): bring a disconnected agent
  # back under its SAME agent_id by re-spawning with resume. The server holds
  # everything needed: the SessionPointer (session_id + cwd, restart-surviving)
  # and the last persona (incl. any custom name) from its state entry. The host
  # is derived from the agent_id (`<host>.<rand>`, ADR-0024 D3). Reuses the
  # spawn → runner path, so the runner is unchanged (it does the T3 existence
  # check + F4 lock). Reviving the same agent_id keeps the face / mood / tile.
  #
  # Two branches based on the SessionPointer's session_id (phase-25, ADR-0030
  # D8 追補 / ADR-0014 F1 追補 fresh-restore):
  # - **binary session_id (通常 resume)**: build_restore_payload stamps
  #   `resume_session_id` and the runner takes the resume path (T3 existence
  #   check under cwd + F4 same-session lock).
  # - **nil session_id (fresh-restore)**: `/clear` detach (ADR-0036 F3 追補)
  #   や未発話 session (ADR-0014 Q-A4) で pointer が session_id を持たない
  #   ケース。build_restore_payload は `resume_session_id` を omit し
  #   `apply_resume_snapshot: true` を stamp、runner は fresh 分岐で
  #   applyResumeSnapshot を発火して同 model / effort / engine / permission
  #   設定の fresh session を立ち上げる (T3 / F4 対象外 — session file を
  #   読まないし session id lock も存在しない)。
  def handle_in("restore", payload, socket) do
    with :ok <- require_operator(socket, payload, "restore"),
         {:ok, agent_id} <- fetch_restorable_agent_id(payload),
         :ok <- require_disconnected(agent_id),
         {:ok, persona, display_name} <- agent_persona(agent_id),
         {:ok, %{session_id: session_id, engine: engine} = pointer} <- session_pointer(agent_id),
         {:ok, host} <- fetch_host(host_id_of(agent_id)),
         {:ok, engine} <-
           fetch_allowed_engine(
             host,
             %{"engine" => engine},
             if(session_id, do: :resume, else: :fresh)
           ),
         request_id <- generate_transition_id(),
         {:ok, spawn_payload} <-
           build_restore_payload(
             agent_id,
             persona,
             display_name,
             pointer,
             session_id,
             engine,
             request_id
           ),
         :ok <-
           AgentActivity.begin_transition(
             agent_id,
             request_id,
             :restore,
             DateTime.utc_now() |> DateTime.to_iso8601()
           ) do
      invalidate_projection_for_resume(agent_id, session_id)

      KaoiroServerWeb.Endpoint.broadcast(
        "runner:#{host_id_of(agent_id)}",
        "spawn",
        spawn_payload
      )

      {:reply, :ok, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-only resume-swap (ADR-0014): retarget an agent's active session
  # to an operator-picked session_id under its bound cwd, without changing
  # agent_id or cwd. Live agent goes through the runner's `switch_session`
  # (kill + relaunch inside the supervisor entry, F4 lock transferred). A
  # disconnected agent reuses the restore path — same wire, same D5 checks —
  # with the payload session_id in place of the SessionPointer's latest.
  def handle_in("resume_session", payload, socket) do
    role = current_role(socket)

    with :ok <- require_operator(role, payload, "resume_session"),
         :ok <- guard_against_reset_pending(role, payload),
         {:ok, agent_id} <- fetch_restorable_agent_id(payload),
         {:ok, session_id} <- fetch_resume_session_id(payload),
         live? = live_agent?(agent_id),
         :ok <- require_live_resume(live?, agent_id) do
      if live? do
        # Live-agent switch_session (ADR-0014 F1 追補, phase-15 D8): pipe the
        # agent's stored snapshot through so the swapped-in wrapper stamps
        # ext.resume_snapshot / ext.resume_drift on its first state_change.
        # Without this the relaunched wrapper would retain the original
        # spawn-time snapshot (post-review Finding 2).
        request_id = generate_transition_id()

        switch_payload =
          %{
            "version" => "0",
            "agent_id" => agent_id,
            "resume_session_id" => session_id,
            "request_id" => request_id
          }
          |> maybe_put_resume_snapshot(agent_id)

        case begin_planned_switch(agent_id, request_id) do
          :ok ->
            invalidate_projection_for_resume(agent_id, session_id)

            KaoiroServerWeb.Endpoint.broadcast(
              "runner:#{host_id_of(agent_id)}",
              "switch_session",
              switch_payload
            )

            {:reply, :ok, socket}

          {:error, reason} ->
            {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
        end
      else
        resume_disconnected(agent_id, session_id, socket)
      end
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-only purge of an agent's past-session reply log (issue #48).
  # On success, broadcast `history_cleared` with the surviving session_id
  # so every client re-filters its local transcript; viewers hold no reply
  # log and treat it as a no-op. `:noop` (unknown agent / current session
  # not known yet) is surfaced as an error so the operator UI can tell.
  #
  # #106: transition paths write SessionStarts only; this operator action
  # alone copies the known current-session start into ClearWatermarks.
  # Missing starts intentionally leave IA visibility unchanged rather than
  # using a clear-time fallback that could hide current-session IA.
  def handle_in("clear_history", payload, socket) do
    with :ok <- require_operator(socket, payload, "clear_history"),
         {:ok, agent_id} <- fetch_agent_id(payload),
         {:ok, session_id} <- AgentStates.current_session_id(agent_id),
         {:ok, ^session_id} <- AgentStates.clear_other_sessions(agent_id, session_id, []),
         display <- adopt_session_start_watermark(agent_id) do
      KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "history_cleared", %{
        "agent_id" => agent_id,
        "session_id" => session_id,
        "clear_watermark" => display
      })

      {:reply, :ok, socket}
    else
      :noop -> {:reply, {:error, %{reason: "no_current_session"}}, socket}
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-only removal of an agent from every server-side store (issue
  # #14, extended by ADR-0030 D6 for directory-only entries). Accepts both
  # AgentStates-known agents (disconnected only — enforced by AgentStates.delete
  # so a still-live agent cannot be dropped from under its wrapper) AND
  # directory-only entries whose AgentStates counterpart is absent (server
  # restarted with only the DETS-persisted identity, or a restore that never
  # succeeded). On success, broadcast `agent_deleted` so every client removes
  # it from the grid; the persistent stores are also purged so a subsequent
  # server restart does not resurrect the entry.
  def handle_in("delete_agent", payload, socket) do
    with :ok <- require_operator(socket, payload, "delete_agent"),
         {:ok, agent_id} <- fetch_restorable_agent_id(payload),
         # ふじ R1 must-fix (2026-07-23): require disconnected BEFORE any
         # mutation. The previous ordering ran TokenDenylist.revoke + the
         # `revoked` broadcast first, then discovered live-ness inside
         # purge_agent_records via AgentStates.delete → the operator saw a
         # not_disconnected error while the token was already permanently
         # revoked and the wrapper had been kicked. Non-mutating pre-check
         # returns the same error without side-effects.
         :ok <- require_disconnected(agent_id),
         :ok <- purge_agent_records(agent_id) do
      KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "agent_deleted", %{
        "agent_id" => agent_id
      })

      {:reply, :ok, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-only explicit revoke of an agent's wrapper token (issue #72,
  # additive to ADR-0024). Adds `agent_id` to the persistent
  # `TokenDenylist` so `Auth.authorize_wrapper/2` rejects future joins
  # under that id, and broadcasts a `revoked` event on the agent's
  # wrapper topic so a currently-connected wrapper is force-dropped
  # rather than left holding a valid channel until it happens to
  # reconnect. Accepts a live OR disconnected agent (unlike
  # `delete_agent`) — an active compromise is exactly the case a live
  # revoke needs to cut off. `fetch_restorable_agent_id/1` gates the
  # same anti-probe check as `restore` (charset + directory/AgentStates
  # existence).
  def handle_in("revoke_wrapper_token", payload, socket) do
    with :ok <- require_operator(socket, payload, "revoke_wrapper_token"),
         {:ok, agent_id} <- fetch_restorable_agent_id(payload) do
      revoked_at = DateTime.utc_now() |> DateTime.to_iso8601()
      TokenDenylist.revoke(agent_id, revoked_at)

      KaoiroServerWeb.Endpoint.broadcast(
        "wrapper:#{agent_id}",
        "revoked",
        %{"version" => "0", "reason" => "operator_revoke", "revoked_at" => revoked_at}
      )

      _ = KaoiroServer.OperatorQuestions.close(agent_id)
      {:reply, {:ok, %{"revoked_at" => revoked_at}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-only live rename of an agent's display name (issue #187
  # 段階3, D12 — operator-only until #188 per マスター決裁 2026-08-09 #4).
  # `fetch_restorable_agent_id/1` accepts live OR disconnected agents,
  # same as `revoke_wrapper_token` — a disconnected agent still has a
  # valid rename target (the wrapper simply has nothing to relay to
  # until it reconnects, D14 acceptance 4: the ack's guarantee stops at
  # the authoritative store commit, wrapper convergence is eventual).
  #
  # `AgentDirectory.rename/2` is the single authoritative write
  # (D12/D15) — it does not depend on the relay below succeeding. The
  # relay is best-effort, mirroring every other server → wrapper push on
  # this topic (`set_model` et al., protocol.md #54): a disconnected
  # wrapper simply misses it and converges later via the after-join
  # `display_name_sync` push (`wrapper_channel.ex`, D14 acceptance 1).
  #
  # The TOCTOU window formerly documented here — `fetch_restorable_agent_id/1`
  # (via `restorable_agent?/1`'s `AgentStates.known?/1 or AgentDirectory.get/1
  # != nil` check) accepting an agent_id while `AgentDirectory.rename/3`'s own
  # lookup still saw `:not_found` — is now structurally closed for the
  # ordinary spawn path (issue #209 D22 corollary, クロエ実測検証): the
  # spawn handler's `AgentDirectory.record/4` call is a SYNCHRONOUS
  # `GenServer.call`, committed strictly BEFORE the `spawn` broadcast to the
  # runner. The runner only launches the wrapper process — the earliest
  # point any envelope, and therefore any `AgentStates.known?/1` truth, could
  # exist — in response to that broadcast. So by the time `AgentStates.known?/1`
  # can ever become true for a freshly-spawned agent, `AgentDirectory.get/1`
  # is already non-nil; `restorable_agent?/1` accepts such an agent_id via
  # the `AgentDirectory` branch well before the `AgentStates` branch is even
  # reachable, and `AgentDirectory.rename/3`'s lookup reads the SAME,
  # already-populated ledger. `delete_agent`'s `purge_agent_records` keeps
  # its own separate, still-real check-then-act gap against `AgentStates` —
  # that one is unaffected by this change and is not what this comment is
  # about.
  def handle_in("rename_agent", payload, socket) do
    with :ok <- require_operator(socket, payload, "rename_agent"),
         {:ok, agent_id} <- fetch_restorable_agent_id(payload),
         {:ok, display_name} <- validate_agent_rename_name(payload) do
      case AgentDirectory.rename(agent_id, display_name) do
        {:ok, %{display_name: display_name, revision: revision}} ->
          # issue #209 D22: the wrapper applies `display_name_sync` through
          # its revision guard (D15), so this relay and the after-join push
          # (`wrapper_channel.ex`) converge in either order. The paired
          # update stops every wrapper before the server changes, so no
          # wrapper of another release receives it (issue #1483).
          #
          # ADR-0015: every server -> wrapper message needs the flat
          # version stamp — this is ADR-0015's own requirement, NOT
          # derived from sibling messages on this topic. The stamp
          # matches the after-join `display_name_sync` push
          # (`wrapper_channel.ex`), same `{"version" => "0", ...}` shape
          # regardless of producer.
          KaoiroServerWeb.Endpoint.broadcast(
            "wrapper:#{agent_id}",
            "display_name_sync",
            %{"version" => "0", "display_name" => display_name, "revision" => revision}
          )

          # D16: the `directory` refresh for already-joined operators
          # (join-time-only before this — see the `intercept` list
          # comment) is broadcast by `AgentDirectory.rename/2` ITSELF,
          # synchronously inside the same serialized call that performs
          # the write (issue #187 段階3, ふじ MF-3 レビュー指摘) — NOT
          # from here. Broadcasting a separately-read `AgentDirectory.all/1`
          # snapshot from this (caller) process, after the write already
          # completed, left a window where two concurrent renames could
          # race each other's SNAPSHOT + BROADCAST pair independently of
          # their (correctly serialized) writes, letting a stale snapshot
          # win the broadcast race and revert an already-joined
          # dashboard's directory copy.
          #
          # Reply vocabulary is `display_name` (issue #209 D23) — no
          # `persona` key; the operator's own dashboard reads the reply
          # directly, so there is no legacy client to keep compatible on
          # this leg.
          {:reply, {:ok, %{"display_name" => display_name, "revision" => revision}}, socket}

        {:error, :not_found} ->
          {:reply, {:error, %{reason: safe_reason(:unknown_agent)}}, socket}

        # Wire-domain ceiling reached (issue #187 段階3, ふじ MF-5
        # レビュー指摘) — see `AgentDirectory.rename/3`'s own doc.
        {:error, :revision_exhausted} ->
          {:reply, {:error, %{reason: safe_reason(:revision_exhausted)}}, socket}
      end
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-facing user list (issue #207). Pull-only, same shape as
  # `list_conversations` (issue #276) just above — a management view the
  # dashboard fetches on demand (opening SettingsDrawer), not something
  # every join needs, so no `:after_join` snapshot push and no new store.
  #
  # `Users.all_with_role/1`'s shape (id/kind/display_name/role) already
  # matches the allow-list issue #207 independently settled on for THIS
  # operator-facing disclosure, so this handler reuses that
  # IMPLEMENTATION (director-approved: "既存 public_entry_with_role/3 の
  # 形と一致したため実装を再利用する") — but reusing the implementation
  # is not the same guarantee as reusing the DECISION. That decision (4
  # fields cross this boundary) was still made independently of
  # ADR-0021 F6-8's separate, agent-facing allow-list (F6-1), and
  # `public_entry_with_role/3` is `Users`' own internal helper — it
  # could grow a field for a DIFFERENT consumer (e.g. F6-8's
  # `directory_request` path) without this handler's own channel test
  # noticing, because Elixir's map pattern match only asserts the named
  # keys are present and does not reject extras (measured: adding a
  # `source` key to `public_entry_with_role/3`'s return left the full
  # channel test suite green). So this handler re-projects into its OWN
  # literal 4-field map (`project_user_entry/1` below) rather than
  # forwarding `Users.all_with_role/1`'s result verbatim, closing this
  # boundary by STRUCTURE rather than by convention alone.
  def handle_in("list_users", payload, socket) do
    with :ok <- require_operator(socket, payload, "list_users") do
      users = Enum.map(Users.all_with_role(), &project_user_entry/1)
      {:reply, {:ok, %{"users" => users}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("list_clients", payload, socket) do
    with :ok <- require_operator(socket, payload, "list_clients"),
         {:ok, rows} <- ClientList.list() do
      {:reply, {:ok, %{"clients" => rows}}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-only live rename of a user's display name (issue #187 段階3,
  # D13 — operator-only, any existing user, no self-service distinction
  # per director's Q1 判定). No wrapper relay and no live broadcast: the
  # dashboard re-fetches via `list_users` (issue #207) after a rename
  # completes, the same refresh-on-mutation contract `close_conversation`
  # (issue #276) uses for `list_conversations` — and the agent-facing
  # `directory_request` `users` projection (`WrapperChannel`) reads
  # `Users` fresh on every call too, so there is nothing today that a
  # live push would reach beyond what those two pulls already cover.
  def handle_in("rename_user", payload, socket) do
    with :ok <- require_operator(socket, payload, "rename_user"),
         {:ok, user_id} <- fetch_user_id(payload),
         {:ok, display_name} <- validate_user_rename_name(payload) do
      case Users.rename(user_id, display_name) do
        {:ok, entry} ->
          {:reply, {:ok, entry}, socket}

        {:error, :not_found} ->
          {:reply, {:error, %{reason: safe_reason(:unknown_user)}}, socket}
      end
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Issue 482. The change log of one agent's status line. A viewer reads it for
  # an agent in its own snapshot only; any other id, a hidden agent and a
  # nonexistent one alike, is `unknown_agent`, so the request cannot probe for
  # agents the viewer may not see. An operator reads any agent the server
  # knows or has a record for.
  #
  # The order is the contract: payload shape (the generic clause above), the id
  # format, the role, and only then, for operator-capable roles, the version
  # warning. A viewer or an unauthenticated socket never makes the server log,
  # which keeps `require_operator/4`'s rationale.
  def handle_in("status_line_history", payload, socket) do
    with {:ok, agent_id} <- fetch_status_line_agent_id(payload),
         role = current_role(socket),
         :ok <- require_history_role(role),
         :ok <- warn_history_version(role, payload),
         :ok <- require_history_visible(role, agent_id),
         {:ok, entries} <- AgentStatusLines.history(agent_id),
         :ok <- require_known_history(role, agent_id, entries),
         {:ok, reply} <- StatusLineHistory.reply(entries) do
      {:reply, {:ok, reply}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Operator-only. Persist, prune every agent at once, then announce: the store
  # broadcasts `status_line_settings` after the sync, so every operator sees the
  # same retention.
  def handle_in("set_status_line_retention", payload, socket) do
    with :ok <- require_operator(socket, payload, "set_status_line_retention"),
         {:ok, requested} <- requested_status_line_retention(payload),
         {:ok, settings} <- AgentStatusLines.set_retention(requested) do
      {:reply, {:ok, status_line_settings_payload(settings)}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in("clear_status_line", payload, socket) do
    with :ok <- require_operator(socket, payload, "clear_status_line"),
         {:ok, agent_id} <- fetch_status_line_agent_id(payload),
         {:ok, outcome} <- AgentStatusLines.clear_all(agent_id),
         :ok <- require_known_clear(outcome, agent_id) do
      {:reply, :ok, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  def handle_in(event, _payload, socket) do
    level = if socket.assigns[:role] == :viewer, do: :debug, else: :warning
    Logger.log(level, "unhandled event #{inspect(event, printable_limit: 64, limit: 8)}")

    {:reply, {:error, %{reason: safe_reason(:unknown_event)}}, socket}
  end

  # Removes the agent from every server-side store, in the order the
  # ふじ #72 M3 must-fix requires:
  #
  #   1. eligibility (require_disconnected — the caller in
  #      handle_in("delete_agent") already gated this, and we re-check
  #      here as a serialization point so a reconnect racing past the
  #      upstream check cannot slip into the revoke+broadcast batch;
  #      ふじ R1 must-fix, 2026-07-23)
  #   2. token revoke + fsync (TokenDenylist.revoke — synchronous +
  #      DETS sync) BEFORE anything else, so a crash between reply and
  #      finish cannot leave a still-valid token behind
  #   3. live cut-off: broadcast `revoked` on `wrapper:<id>` so any
  #      channel that raced in between step 2 and step 4 is closed
  #      (issue #72: without this, a live channel that joined after
  #      revoke but before AgentStates.delete would keep pushing
  #      envelopes until the wrapper reconnects)
  #   4. finally, purge every other store (AgentStates + DETS ledgers).
  #      Any of these failing after revoke is safe — the token stays
  #      revoked and an operator retry finishes the cleanup.
  # The clear boundary must be the known beginning of the current session,
  # never "now": falling back to now can hide an IA emitted in the current
  # session. A missing start therefore leaves IA visible and emits a warning;
  # non-IA history still receives the normal session_id sweep (#106).
  defp adopt_session_start_watermark(agent_id) do
    case KaoiroServer.SessionStarts.get(agent_id) do
      {{_us, _seq} = order, display, _sid} ->
        :ok = ClearWatermarks.record(agent_id, order, display)
        display

      nil ->
        Logger.warning(
          "clear_history: no current session start for #{inspect(agent_id)}; IA visibility unchanged"
        )

        ClearWatermarks.get_display(agent_id) || ""
    end
  end

  defp purge_agent_records(agent_id) do
    with :ok <- require_disconnected(agent_id) do
      do_purge_agent_records(agent_id)
    end
  end

  defp do_purge_agent_records(agent_id) do
    # Step 2: token revoke + fsync — synchronous ClearWatermarks / DETS
    # semantics also make `TokenDenylist.revoke/3` block on `:dets.sync`.
    revoked_at = DateTime.utc_now() |> DateTime.to_iso8601()
    :ok = TokenDenylist.revoke(agent_id, revoked_at)

    # Step 3: broadcast revoke so any channel that grabbed a socket in
    # the split-second between step 2 and step 4 is force-closed. Same
    # topic the operator `revoke_wrapper_token` handler uses, same
    # `handle_out("revoked", …)` shutdown.
    KaoiroServerWeb.Endpoint.broadcast(
      "wrapper:#{agent_id}",
      "revoked",
      %{"version" => "0", "reason" => "agent_deleted", "revoked_at" => revoked_at}
    )

    # A failed close must not undo the revoke or block deletion. The next
    # question owner checks the denylist before publishing its first snapshot.
    _ = KaoiroServer.OperatorQuestions.close(agent_id)

    # Step 4: purge every other store (order among them is unimportant —
    # they are all idempotent and independent).
    with :ok <- delete_live_if_present(agent_id) do
      AgentDirectory.delete(agent_id)
      SessionPointers.delete(agent_id)
      KaoiroServer.PermissionModes.delete(agent_id)
      PermissionSettings.delete(agent_id)
      _ = KaoiroServer.DeliveryPolicies.delete(agent_id)
      # ADR-0051 D3-5: no IA ledger to purge any more. The deleted
      # agent's own pane goes with its AgentStates entry; a peer's pane
      # keeps its copies, which is that peer's display and its own
      # sidecar's to restore. Host-local artifacts (engine transcript, IA
      # sidecar) are never touched from here — same residency rule
      # ADR-0030 states for the transcript.
      # phase-17 17-4: clear any dangling reset lock + dispatch cooldown
      # so a respawn under the same agent_id does not inherit stale state.
      SessionResets.delete(agent_id)
      _ = PeerConnectivity.delete(agent_id)
      AgentActivity.delete(agent_id)
      # issue #537. A failed purge leaves a stale membership behind, which
      # no list shows once the identity is gone; it must not fail the delete.
      with {:error, reason} <- Rooms.purge(agent_id) do
        Logger.warning("delete_agent: room membership of #{agent_id} not purged (#{reason})")
      end

      # issue 482. A refused purge (the store is dirty or restarting) is
      # completed by the next store start, which drops the record of every
      # revoked id, and the token was revoked above: so the result is not
      # allowed to fail the delete.
      _ = KaoiroServer.AgentStatusLines.purge(agent_id)
      # code-review-assessment finding (issue #305 round 1): without
      # this, an AgentAcceptance worker (M7) started for this agent_id
      # would never be reclaimed, growing without bound over the
      # server's lifetime under ordinary agent churn.
      AgentAcceptance.delete(agent_id)
      # issue #106: purge the clear watermark too, so an agent respawned
      # under the same agent_id starts fresh (no lingering hide-past
      # filter from a prior operator).
      ClearWatermarks.delete(agent_id)
      KaoiroServer.SessionStarts.delete(agent_id)
      KaoiroServer.DeliveryStates.delete(agent_id)
      :ok
    end
  end

  # The operator-facing transcript projection (ADR-0051 D3-1 / D6).
  #
  # Both inputs are volatile per-agent projections rebuilt from the
  # wrapper host's composite SSOT after a restart, so this function no
  # longer reads any durable IA ledger:
  #   1. `AgentStates.histories/0` — transcript lines (log / result /
  #      boundary markers), already keyed by pane.
  #   2. `AgentStates.ia_projection/0` — IA per pane WITH its server
  #      ingress stamp. Sender and receiver copies were written under one
  #      stamp at accept time (or restored under it by `replay_ia`), so
  #      there is no client- or server-side fanOut left to do here.
  #
  # Per pane, IA whose stamp is `<= watermark(pane)` is dropped. Both
  # sender-view and receiver-view filters run in the same ordering domain
  # the watermark was recorded in, so a wrapper's producer clock skew
  # cannot misclassify a cutoff crossing (ふじ #106 M6, ADR-0051 D3-4).
  # Peer transcripts stay untouched — hiding an entry in one pane by that
  # pane's watermark says nothing about the other pane.
  #
  # The merged result is sorted chronologically by wire `{ts, seq}`
  # (display ordering, same key `compareTranscriptEnvelopes` uses on the
  # client) and THEN capped to the newest @max_projection envelopes.
  # ADR-0051 D6: the cap belongs to the final projection, not to each
  # source, so transcript 200 + IA 200 cannot show as 400.
  defp merged_histories do
    # ふじ R2 must-fix (2026-07-23): `all_filter_bounds` returns tagged
    # bounds — `{:order, tuple}` for post-M6 clears, `{:iso, iso}` for
    # legacy pre-M6 entries. The ISO branch preserves the pre-M6 wire-ts
    # filter until the next real clear promotes the entry.
    watermark_bounds = ClearWatermarks.all_filter_bounds()
    ia_by_pane = visible_ia_by_pane(watermark_bounds)

    AgentStates.histories()
    |> Map.merge(ia_by_pane, fn _agent_id, transcript, ia -> transcript ++ ia end)
    |> Map.new(fn {agent_id, entries} ->
      sorted =
        Enum.sort_by(entries, fn envelope ->
          {Map.get(envelope, "ts", ""), Map.get(envelope, "seq", 0)}
        end)

      {agent_id, cap_newest(sorted, @max_projection)}
    end)
  end

  # Drops per pane the IA hidden by that pane's clear watermark. Watermark
  # absent (nil) = never cleared, keep the entry.
  defp visible_ia_by_pane(watermark_bounds) do
    AgentStates.ia_projection()
    |> Enum.flat_map(fn {pane_agent_id, entries} ->
      bound = Map.get(watermark_bounds, pane_agent_id)

      kept =
        for {stamp, envelope} <- entries,
            not ClearWatermarks.hidden?(bound, stamp, envelope),
            do: envelope

      if kept == [], do: [], else: [{pane_agent_id, kept}]
    end)
    |> Map.new()
  end

  defp cap_newest(entries, max) when length(entries) <= max, do: entries
  defp cap_newest(entries, max), do: Enum.slice(entries, -max..-1//1)

  defp history_payload do
    static = %{
      "agents" => %{},
      "clear_watermarks" => %{},
      "history_projection" => "per-pane-v1",
      "projection_epoch" => AgentStates.projection_epoch(),
      "history_incomplete" => true
    }

    histories = merged_histories()

    budget = TransportLimits.push_payload_budget("agents:lobby", "history", static)

    {projected_histories, histories_incomplete?, history_bytes} =
      TransportLimits.bounded_map_of_newest_suffixes(histories, budget)

    with_histories = Map.put(static, "agents", projected_histories)
    watermarks = ClearWatermarks.all_displays()

    {projected_watermarks, watermarks_incomplete?, _watermark_bytes} =
      TransportLimits.bounded_map_with_ledger(watermarks, budget - history_bytes)

    incomplete? =
      histories_incomplete? or
        watermarks_incomplete?

    with_histories
    |> Map.put("clear_watermarks", projected_watermarks)
    |> maybe_drop_incomplete("history_incomplete", incomplete?)
  end

  defp hosts_payload(hosts) when is_map(hosts) do
    warnings = PersonaAssets.ingest_warnings()

    summary =
      case warnings do
        [] ->
          []

        [first | rest] ->
          [
            String.slice(first, 0, 512) <>
              if(rest != [] or String.length(first) > 512, do: " …", else: "")
          ]
      end

    static = %{"hosts" => %{}, "hosts_incomplete" => true, "ingest_warnings" => summary}

    static
    |> Map.put("hosts", bounded_push_map("hosts", hosts, static))
    |> then(
      &maybe_drop_incomplete(&1, "hosts_incomplete", map_size(&1["hosts"]) < map_size(hosts))
    )
  end

  defp directory_payload(raw) do
    entries = join_directory_entries(raw)
    base = bounded_push_map_payload("directory", "entries", entries, "directory_incomplete")

    rows =
      Map.new(base["entries"], fn {id, row} ->
        {id, Map.put(row, "first_registered_at_ms", raw[id][:first_registered_at_ms])}
      end)

    with_times("directory", base, "entries", rows)
  end

  defp wrapper_build_info_payload(builds) when is_map(builds) do
    bounded_push_map_payload("wrapper_build_info", "builds", builds, "build_info_incomplete")
  end

  defp list_conversation_rows(%{"scope" => "room_cleanup"}) do
    conversations = ConversationStates.list_for_operator()
    revoked = TokenDenylist.all()
    known = MapSet.new(room_visible_agents(:operator))

    rows =
      Enum.reject(conversations, fn row ->
        row["status"] == "open" and
          Enum.any?(row["participants"], fn id ->
            Map.has_key?(revoked, id) and not MapSet.member?(known, id)
          end)
      end)

    {:ok, rows}
  catch
    :exit, _ -> {:error, :cleanup_targets_unavailable}
  end

  defp list_conversation_rows(%{"scope" => _}), do: {:error, :invalid_payload}

  defp list_conversation_rows(_) do
    {:ok, ConversationStates.list_for_operator()}
  end

  defp conversations_payload(rows) do
    conversations =
      Enum.sort_by(
        rows,
        fn conversation ->
          {Map.get(conversation, "started_at", ""), Map.get(conversation, "conversation_id", "")}
        end,
        :desc
      )

    bounded_reply_list_payload(
      "conversations",
      conversations,
      "conversations_incomplete"
    )
  end

  defp fetch_session_lifecycle_events(agent_id) do
    server =
      Application.get_env(
        :kaoiro_server,
        :session_lifecycle_events_server,
        SessionLifecycleEvents
      )

    timeout =
      Application.get_env(:kaoiro_server, :session_lifecycle_events_timeout, 5_000)

    SessionLifecycleEvents.fetch_for_agent(agent_id, server, timeout)
  end

  defp resolve_session_event_work_titles(events) do
    work_ids =
      for %{kind: "session_reset_started"} = event <- events,
          %{"origin" => "director", "work_id" => work_id} <- [Map.get(event, :details)],
          is_binary(work_id) and work_id != "",
          uniq: true do
        work_id
      end

    if work_ids == [] do
      %{}
    else
      server = Application.get_env(:kaoiro_server, :work_store_server, WorkStore)
      timeout = Application.get_env(:kaoiro_server, :work_store_titles_timeout, 1_000)
      WorkStore.titles_for_ids(work_ids, server, timeout)
    end
  end

  defp enrich_session_event_details(
         "session_reset_started",
         %{"origin" => "director", "work_id" => work_id} = details,
         work_titles
       )
       when is_map(work_titles) do
    case Map.get(work_titles, work_id) do
      title when is_binary(title) and title != "" ->
        Map.put(details, "work_title", title)

      _ ->
        details
    end
  end

  defp enrich_session_event_details(_kind, details, _work_titles), do: details

  defp session_events_payload(events) do
    bounded_reply_list_payload("events", events, "events_incomplete")
  end

  defp representative(%{"agent_id" => nil}), do: {:ok, nil}
  defp representative(payload), do: fetch_restorable_agent_id(payload)

  defp push_rooms(socket, rooms) do
    role = socket.assigns[:role]
    payload = rooms_snapshot_payload(role, rooms)
    if current_role(socket) == role, do: push_versioned(socket, "rooms_snapshot", payload)
  end

  # Every room, and the room of every agent this role may see: for an
  # operator the live and the directory-only agents, for a viewer the agents
  # in its own grid. Memberships are cut to the frame budget like the other
  # snapshots; a cut one is marked incomplete, never filled with the lobby.
  defp rooms_snapshot_payload(role, rooms) do
    memberships = Map.new(room_visible_agents(role), &{&1, Rooms.room_of(rooms, &1)})

    static = %{
      "rooms" =>
        rooms.rooms
        |> Map.keys()
        |> Enum.sort_by(&{&1 != Rooms.lobby_id(), &1})
        |> Enum.map(&Rooms.wire(rooms, &1)),
      "memberships" => %{},
      "snapshot_incomplete" => true
    }

    projected = bounded_push_map("rooms_snapshot", memberships, static)

    base =
      static
      |> Map.put("memberships", projected)
      |> maybe_drop_incomplete("snapshot_incomplete", map_size(projected) < map_size(memberships))

    if role in @operator_capable_roles do
      rows =
        Enum.map(base["rooms"], fn room ->
          Map.put(room, "created_at_ms", rooms.created_at_ms[room["id"]])
        end)

      timed = with_times("rooms_snapshot", base, "rooms", rows)

      if rooms.primary_ready? do
        choices =
          Enum.map(timed["rooms"], fn room ->
            Map.put(room, "representative_agent_id", rooms.representatives[room["id"]])
          end)

        with_times("rooms_snapshot", timed, "rooms", choices)
      else
        timed
      end
    else
      base
    end
  end

  # Optional fields must not displace an existing row or membership.
  defp with_times(event, base, key, rows) do
    enriched = Map.put(base, key, rows)
    if TransportLimits.snapshot_frame_fits?(event, enriched), do: enriched, else: base
  end

  # The open conversations this role may see, newest first (issue #536).
  # Visibility is read last, so an agent hidden in between is left out, and
  # always, so a store that is down answers the same with or without rows.
  defp open_conversations_payload(role) do
    rows = ConversationStates.list_open(1_000)
    visible = MapSet.new(room_visible_agents(role))

    seen =
      rows
      |> Enum.filter(fn row -> Enum.all?(row["participants"], &MapSet.member?(visible, &1)) end)
      |> Enum.sort_by(&{&1["started_at"], &1["conversation_id"]}, :desc)

    # A literal map: a field added to the operator list never rides along.
    entries =
      for row <- Enum.take(seen, @open_conversations_max) do
        %{
          "participants" => row["participants"],
          "turns" => row["turns"],
          "tokens" => row["tokens"],
          "started_at" => row["started_at"]
        }
      end

    static = %{"conversations" => [], "snapshot_incomplete" => true}

    budget =
      TransportLimits.push_payload_budget("agents:lobby", "open_conversations_snapshot", static)

    kept = TransportLimits.bounded_list(entries, budget)

    %{static | "conversations" => kept}
    |> maybe_drop_incomplete("snapshot_incomplete", length(kept) < length(seen))
  catch
    :exit, _ -> %{"conversations" => [], "snapshot_incomplete" => true}
  end

  defp room_visible_agents(role) when role in @operator_capable_roles,
    do: Enum.uniq(Map.keys(AgentStates.snapshot()) ++ Map.keys(AgentDirectory.all()))

  defp room_visible_agents(:viewer) do
    for {id, envelope} <- AgentStates.snapshot(),
        StatusLineVisibility.viewer_visible?(envelope),
        do: id
  end

  defp room_visible_agents(_role), do: []

  defp fetch_room_id(%{"room_id" => room_id}) when is_binary(room_id) and room_id != "",
    do: {:ok, room_id}

  defp fetch_room_id(_payload), do: {:error, :missing_room_id}

  # A launch either names its room or omits the key for the lobby. A key that
  # is present but unusable is refused rather than quietly placing the agent
  # somewhere the operator did not choose (issue #1081).
  defp fetch_launch_room(payload) do
    case payload do
      %{"room_id" => room_id} when is_binary(room_id) and room_id != "" ->
        if room_id == Rooms.lobby_id(), do: {:ok, :lobby}, else: {:ok, room_id}

      %{"room_id" => _unusable} ->
        {:error, :invalid_payload}

      _absent ->
        {:ok, :lobby}
    end
  end

  # Checked before any side effect, so a typo leaves no identity behind. The
  # save decides again under a room deleted in between, the way a send's
  # record does (ADR-0072 decision 3).
  defp require_known_room(:lobby), do: :ok

  defp require_known_room(room_id) do
    case Rooms.snapshot() do
      {:ok, %{rooms: rooms}} ->
        if Map.has_key?(rooms, room_id), do: :ok, else: {:error, :unknown_room}

      :unavailable ->
        {:error, :rooms_unavailable}
    end
  end

  # The lobby is the absence of a membership, so it reaches no store at all: a
  # stalled store must not refuse launches where no room is in use (ADR-0072
  # decision 1).
  defp place_in_room(_agent_id, :lobby), do: :ok

  defp place_in_room(agent_id, room_id) do
    command = {:move, agent_id, room_id}

    with {:ok, change} <- ConversationStates.apply_room_change(command) do
      # Rooms already published the membership. A failed agent notice
      # cannot undo it or prevent launch.
      with {:error, reason} <- announce_room_change(change) do
        Logger.warning("spawn: the room of #{agent_id} was not announced (#{reason})")
      end

      :ok
    end
  end

  defp launch_room_id(:lobby), do: Rooms.lobby_id()
  defp launch_room_id(room_id), do: room_id

  # The same rule as an agent's display name (`validate_agent_rename_name/1`).
  defp fetch_room_name(%{"name" => name}) when is_binary(name) do
    trimmed = String.trim(name)

    if trimmed != "" and valid_display_name_value?(trimmed),
      do: {:ok, trimmed},
      else: {:error, :invalid_room_name}
  end

  defp fetch_room_name(_payload), do: {:error, :invalid_room_name}

  defp save_room("create_room", _payload, name), do: Rooms.create(name)

  defp save_room("rename_room", payload, name) do
    with {:ok, room_id} <- fetch_room_id(payload), do: Rooms.rename(room_id, name)
  end

  defp room_command(event, payload) when event in ["move_agent", "preview_room_move"] do
    with {:ok, agent_id} <- fetch_restorable_agent_id(payload),
         {:ok, room_id} <- fetch_room_id(payload) do
      {:ok, {:move, agent_id, room_id}}
    end
  end

  defp room_command(_delete_event, payload) do
    with {:ok, room_id} <- fetch_room_id(payload), do: {:ok, {:delete, room_id}}
  end

  defp room_change_counts(change, count_key),
    do: %{count_key => length(change.closed), "member_count" => length(change.moved)}

  # The change is already saved and the conversations closed. A notice that
  # fails here must not take this channel down or be reported as success, so
  # the operator is told to read the rooms and conversations again.
  defp announce_room_change(change) do
    for {cid, agent_ids} <- change.closed do
      SynthEnvelope.deliver_conversation_closed(cid, agent_ids, change.reason)
    end

    # Only a connected agent is told; one moved while offline learns its
    # room from list_agents (operator decision 2026-11-10).
    for agent_id <- change.moved, AgentStates.connected?(agent_id) do
      SynthEnvelope.deliver_room_changed(
        agent_id,
        Rooms.wire(change, Rooms.room_of(change, agent_id))
      )
    end

    :ok
  rescue
    error ->
      Logger.warning("rooms: a room change notice raised #{inspect(error.__struct__)}")
      {:error, :room_change_unconfirmed}
  catch
    kind, _reason ->
      Logger.warning("rooms: a room change notice ended with #{kind}")
      {:error, :room_change_unconfirmed}
  end

  defp bounded_push_map_payload(event, key, entries, marker) do
    static = %{key => %{}, marker => true}
    projected = bounded_push_map(event, entries, static)

    static
    |> Map.put(key, projected)
    |> maybe_drop_incomplete(marker, map_size(projected) < map_size(entries))
  end

  defp bounded_push_map(event, entries, static) do
    budget = TransportLimits.push_payload_budget("agents:lobby", event, static)

    entries
    |> Enum.sort_by(fn {entry_key, _value} -> entry_key end)
    |> TransportLimits.bounded_map(budget)
  end

  defp bounded_reply_list_payload(key, entries, marker) do
    static = %{key => [], marker => true}
    budget = TransportLimits.reply_payload_budget("agents:lobby", static)
    projected = TransportLimits.bounded_list(entries, budget)

    static
    |> Map.put(key, projected)
    |> maybe_drop_incomplete(marker, length(projected) < length(entries))
  end

  defp maybe_drop_incomplete(payload, marker, false), do: Map.delete(payload, marker)
  defp maybe_drop_incomplete(payload, _marker, true), do: payload

  defp delete_live_if_present(agent_id) do
    if AgentStates.known?(agent_id) do
      AgentStates.delete(agent_id)
    else
      :ok
    end
  end

  # Relays `payload` (minus agent_id, which only addresses the wrapper
  # topic) after the operator/known-agent/shape checks shared by both
  # inbound events. Extra keys pass through opaquely (forward compat,
  # server stays agent-agnostic); the listed keys must be present and
  # well-typed so a malformed value is rejected at this boundary instead
  # of relying on the wrapper's guard.
  defp relay(socket, payload, event, key_checks),
    do: relay(socket, payload, event, key_checks, current_role(socket))

  # The wrapper-bound shape of an inbound client payload (issue #208).
  #
  # `agent_id` only addresses the `wrapper:<id>` topic, so it is dropped on
  # the way through — the wrapper already knows which agent it is.
  #
  # `version` is STAMPED here rather than passed through from the client,
  # mirroring `relay_to_runner/4` (issue #172) on the other outbound leg.
  # The stamp normalizes the hop; it does not authenticate the client,
  # whose declared value was already warned about at the operator gate
  # (`require_operator/4`). Stamping server-side is what makes the
  # wrapper's ADR-0015 guarantee independent of which dashboard build the
  # operator happens to be running — an old client that omits the field
  # still produces a versioned server -> wrapper message.
  #
  # Callers run `check_relay_size/1` on the RESULT, never on the inbound
  # payload, so the cap bounds what actually reaches the wrapper process
  # (issue #26) including this stamp.
  #
  # `payload` is guaranteed to be a map here: the shape gate at the top of
  # `handle_in/3` rejects every non-map inbound payload before any clause
  # runs (ふじ #208 レビュー MF-1). Kept inside each caller's `with`, after
  # the role gate, so the ordering reads the same as the pre-#208 code.
  defp wrapper_relay_payload(payload) do
    payload
    |> Map.delete("agent_id")
    |> Map.put("version", "0")
  end

  defp policy_snapshot_envelope(id, envelope) do
    if is_map(get_in(envelope, ["ext", "delivery_policy"])) do
      view = KaoiroServer.DeliveryPolicyAdmission.snapshot(id).view
      Map.put(envelope, "ext", Map.put(envelope["ext"], "delivery_policy", view))
    else
      envelope
    end
  end

  defp known_policy_agent(payload) do
    fetch_restorable_agent_id(payload)
  catch
    :exit, _ -> {:error, :policy_unknown}
  end

  defp validate_launch_policy(payload) do
    if not Map.has_key?(payload, "delivery_policy") or payload["delivery_policy"] in ["on", "off"],
      do: :ok,
      else: {:error, :invalid_payload}
  end

  defp valid_operator_intent(nil), do: :ok
  defp valid_operator_intent(value) when value in ~w(normal early yield), do: :ok
  defp valid_operator_intent(_), do: {:error, :invalid_payload}

  # Only the wrapper can match this id against all its live offers.
  defp check_offer_id("permission_decision", %{"remember" => id}) do
    if is_binary(id) and byte_size(id) in 1..64, do: :ok, else: {:error, :invalid_payload}
  end

  defp check_offer_id(_, _), do: :ok

  defp relay(socket, payload, event, key_checks, role) do
    with :ok <- require_operator(role, payload, event, "relaying"),
         relayed = wrapper_relay_payload(payload),
         :ok <- check_relay_size(relayed),
         {:ok, agent_id} <- fetch_agent_id(payload),
         :ok <- check_keys(payload, key_checks),
         :ok <- check_offer_id(event, payload),
         :ok <- permit_relay(event, agent_id) do
      KaoiroServerWeb.Endpoint.broadcast("wrapper:#{agent_id}", event, relayed)
      {:reply, :ok, socket}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  defp permit_relay("set_permission_mode", id) do
    with {:ok, pointer} <- SessionPointers.fetch(id),
         {:ok, support} <- AgentStates.permission_mode_support(id) do
      engine = if pointer, do: pointer.engine

      if not ExternalEngine.external?(engine) and
           (match?({_, :supported}, support) or
              (support == {:disconnected, :unavailable} and engine == "claude-code")) do
        :ok
      else
        {:error, :unsupported_permission_switch}
      end
    end
  end

  defp permit_relay(_event, _id), do: :ok

  defp permit_bundled_permission(id) do
    case SessionPointers.external_launch(id) do
      {:ok, nil} -> :ok
      {:ok, _engine} -> {:error, :unsupported_permission_switch}
      error -> error
    end
  end

  defp require_catalog_refresh(host_id, engine) do
    cond do
      ExternalEngine.bundled?(engine) ->
        :ok

      ExternalEngine.external?(engine) ->
        with {:ok, host} <- fetch_host(host_id),
             {:ok, _} <- ExternalEngine.catalog_for(host, engine, ["refresh_engine_catalog"]),
             do: :ok

      true ->
        {:error, :invalid_engine}
    end
  end

  # Planned lifecycle controls need the same opaque relay compatibility as
  # the generic helper above, but restart additionally receives a server-
  # allocated correlation id before the runner sees it. The intent CAS runs
  # only after role/host/size guards have passed and immediately before the
  # broadcast, so a rejected command never opens a planned-send window.
  defp relay_lifecycle_to_runner(socket, payload, event) when event in ["stop", "restart"] do
    with :ok <- require_operator(socket, payload, event, "relaying"),
         {:ok, host_id} <- fetch_host_id(payload),
         {:ok, agent_id} <- fetch_lifecycle_agent_id(payload),
         :ok <- require_host_owns_agent(host_id, agent_id) do
      {relayed, transition} = lifecycle_relay_payload(payload, event)

      with :ok <- check_relay_size(relayed),
           :ok <- reserve_lifecycle_intent(relayed, transition) do
        KaoiroServerWeb.Endpoint.broadcast("runner:#{host_id}", event, relayed)
        {:reply, :ok, socket}
      else
        {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
      end
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  defp lifecycle_relay_payload(payload, "restart") do
    transition_id = generate_transition_id()

    relayed =
      payload
      |> Map.delete("host_id")
      |> Map.put("version", "0")
      |> Map.put("request_id", transition_id)

    {relayed, {:restart, transition_id}}
  end

  defp lifecycle_relay_payload(payload, "stop") do
    relayed =
      payload
      |> Map.delete("host_id")
      |> Map.put("version", "0")

    {relayed, :stop}
  end

  defp reserve_lifecycle_intent(%{"agent_id" => agent_id}, :stop)
       when is_binary(agent_id) do
    disconnect = %{"origin" => "operator", "reason" => "stop"}
    _ = AgentStates.record_disconnect_intent(agent_id, "operator", "stop")
    _ = PeerConnectivity.stop(agent_id, disconnect)
    :ok
  end

  defp reserve_lifecycle_intent(
         %{"agent_id" => agent_id},
         {:restart, transition_id}
       )
       when is_binary(agent_id) do
    cond do
      PlannedDisconnects.active?(agent_id) ->
        {:error, :agent_busy}

      live_agent?(agent_id) ->
        PlannedDisconnects.begin(agent_id, transition_id, :restart)

      true ->
        # Preserve the pre-#256 opaque relay for unknown/already-disconnected
        # entries. There is no outgoing live wrapper to classify, so opening
        # a planned downtime window would only bounce messages needlessly.
        :ok
    end
  end

  defp fetch_lifecycle_agent_id(%{"agent_id" => agent_id}) when is_binary(agent_id) do
    if AgentId.valid?(agent_id), do: {:ok, agent_id}, else: {:error, :invalid_agent_id}
  end

  defp fetch_lifecycle_agent_id(_payload), do: {:error, :missing_agent_id}

  defp require_host_owns_agent(host_id, agent_id) do
    if AgentId.host_id_from(agent_id) == host_id, do: :ok, else: {:error, :agent_not_owned}
  end

  # Relays `payload` (minus host_id, which only addresses the runner topic)
  # to `runner:<host_id>` without interpreting the contents (ADR-0023,
  # server stays host/agent-agnostic). The whole map is size-bounded so an
  # oversized opaque blob cannot reach the runner process (issue #26).
  #
  # `version` is stamped here rather than left to the client (ADR-0015): the
  # messages on this path (stop / restart / enumerate_sessions /
  # refresh_engine_catalog) are the only runner-bound ones the server does
  # not build itself, so without this they would reach the runner unversioned.
  # The stamp NORMALIZES the outbound hop, it does not authenticate the
  # client: anything but "0" — including an ABSENT version — is warned about
  # first. Warn-then-accept is ADR-0015's rule for a receiver.
  #
  # Absent used to be silent, because the dashboard omitted the field and
  # warning would have logged on every operator click. #172 closed that: the
  # dashboard now stamps these payloads, so a missing version means an
  # unversioned client, which is exactly what ADR-0015 asks to surface. The
  # runner runs the same check on delivery (#171), so both hops now agree.
  #
  # The WARN half of the check no longer lives here (issue #208): it is
  # welded to the operator gate in `require_operator/4`, which every caller
  # of this helper has already passed. This function keeps the NORMALIZE
  # half, which has no equivalent on the inbound side.
  defp relay_to_runner(socket, payload, host_id, event) do
    relayed =
      payload
      |> Map.delete("host_id")
      |> Map.put("version", "0")

    case check_relay_size(relayed) do
      :ok ->
        KaoiroServerWeb.Endpoint.broadcast("runner:#{host_id}", event, relayed)
        {:reply, :ok, socket}

      {:error, reason} ->
        {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # ADR-0015's receiver rule for the client -> server hop: only an exact
  # match is normal, anything else (including an ABSENT field) warns, and
  # the message is processed either way. The sole caller is
  # `require_operator/4`, which welds this to the operator gate — see its
  # own doc for why the two are bound together (issue #208).
  #
  # `action` names what happens to the request AFTER acceptance, so the log
  # line reads correctly for both a pass-through (`relay/5`,
  # `relay_to_runner/4` — "relaying") and a directly-answered request like
  # `launch_defaults` (issue #88, "accepting" — nothing is relayed anywhere).
  defp warn_on_version_mismatch(%{"version" => "0"}, _event, _action), do: :ok

  # A malformed version may itself contain private sheet fields.
  defp warn_on_version_mismatch(%{"version" => _}, event, action)
       when event in ["read_state_sheet", "read_closed_sheet"],
       do: warn_relayed_version(event, "[FILTERED]", action)

  # The inspect is bounded because `version` is unvalidated client input and
  # the size guard has not run yet (issue #26's concern applies to the log
  # sink too, not just the runner process).
  defp warn_on_version_mismatch(%{"version" => version}, event, action) do
    warn_relayed_version(event, inspect(version, printable_limit: 64, limit: 8), action)
  end

  defp warn_on_version_mismatch(_payload, event, action) do
    warn_relayed_version(event, "(absent)", action)
  end

  defp warn_relayed_version(event, declared, action) do
    Logger.warning(
      "#{event}: client declared protocol version #{declared}; " <>
        "#{action} as \"0\" (ADR-0015 best-effort accept)"
    )
  end

  defp fetch_host(host_id) do
    # get_public so the resolver sees the same persona set the operator UI
    # received via the `hosts` push (HostRegistry.snapshot/2), computed from
    # the host's policy against the server-authoritative persona pool
    # (ADR-0031). Reading raw `get/2` here would surface only the policy,
    # not the resolved id list the operator's LaunchDialog picked from.
    case HostRegistry.get_public(host_id, PersonaAssets.all_personas()) do
      nil -> {:error, :unknown_host}
      host -> {:ok, host}
    end
  end

  # Joins each directory entry's `persona_id` against the CURRENT
  # PersonaAssets manifest (issue #209 D19) — `AgentDirectory` itself
  # never stores canonical data, only the stable reference, so every
  # reader resolves fresh here instead of trusting a snapshot. Used by
  # BOTH the join-time push (`handle_info(:after_join, ...)`) and the
  # live `handle_out("directory", ...)` intercept, so the two paths
  # produce the IDENTICAL wire shape — a client that reconnects mid-
  # session must not see the payload shape change between its initial
  # push and the next live update (issue #209 spec-gate, クロエ指摘).
  #
  # `persona` is `%{"id"=>, "name"=>, "sprite_set"=>}` when the pack
  # still resolves, or just `%{"id"=>}` (canonical fields OMITTED, never
  # a stale/guessed value) when it does not — issue #209 D21's "typed
  # unresolved". `display_name` is always present; it is the field
  # `AgentDirectory` actually owns and never depends on pack state.
  defp join_directory_entries(entries) do
    Map.new(entries, fn {agent_id, entry} -> {agent_id, join_directory_entry(entry)} end)
  end

  defp join_directory_entry(%{
         persona_id: persona_id,
         display_name: display_name,
         last_seen: last_seen
       }) do
    persona =
      case PersonaAssets.get_persona(persona_id) do
        nil -> %{"id" => persona_id}
        canonical -> canonical
      end

    %{"persona" => persona, "display_name" => display_name, "last_seen" => last_seen}
  end

  # Resolve the operator-chosen persona id to the host's declared persona
  # object: the wrapper gets only what the host registered, never arbitrary
  # client-supplied persona fields (server-authoritative, 案A).
  defp resolve_persona(%{personas: personas}, %{"persona" => persona_id})
       when is_binary(persona_id) do
    case Enum.find(personas, fn persona -> persona["id"] == persona_id end) do
      nil -> {:error, :unknown_persona}
      persona -> {:ok, persona}
    end
  end

  defp resolve_persona(_host, _payload), do: {:error, :invalid_persona}

  # issue #209 D23: accepts EITHER "display_name" (new wire key) or the
  # legacy "name" key (compatibility period — old client / wrapper
  # builds may still send it) but REJECTS outright when both are present
  # and disagree, rather than silently preferring one. Returns
  # `{:ok, value}` (binary, from whichever single key was present, or
  # both when they agree), `{:ok, nil}` (neither key present), or
  # `{:error, :invalid_name}` (a present key is non-binary — including a
  # JSON `null`, see MF-3 below — or both keys present and conflicting).
  #
  # MF-3 (issue #209, クロエ実測検証): a PRESENT key whose value is
  # `null` must classify as "present but invalid", not "absent" — a
  # `Map.get/2` read cannot tell the two apart (both return `nil`), which
  # let `{"display_name" => null}` alone fall through to the `{:ok, nil}`
  # canonical-fallback branch, and `{"display_name" => null, "name" =>
  # "X"}` fall through to accepting the legacy `"X"` — both silently
  # contradicting this function's own documented "present non-binary key
  # -> invalid_name" contract above. `Map.fetch/2` classifies presence
  # FIRST, independent of the value, so a present `null` is `{:present,
  # nil}` and correctly fails every `is_binary` guard below regardless of
  # the sibling key.
  defp extract_name_field(payload) do
    case {field_presence(payload, "display_name"), field_presence(payload, "name")} do
      {:absent, :absent} ->
        {:ok, nil}

      {{:present, same}, {:present, same}} when is_binary(same) ->
        {:ok, same}

      {{:present, new}, :absent} when is_binary(new) ->
        {:ok, new}

      {:absent, {:present, old}} when is_binary(old) ->
        {:ok, old}

      _ ->
        {:error, :invalid_name}
    end
  end

  # `{:present, value}` when `key` is a member of `payload` (even with a
  # `nil`/`null` value) or `:absent` otherwise — distinguishes "key not
  # sent" from "key sent as null", which `Map.get/2` alone cannot (MF-3).
  defp field_presence(payload, key) do
    case Map.fetch(payload, key) do
      {:ok, value} -> {:present, value}
      :error -> :absent
    end
  end

  # Shared length / control-char validation both spawn-time custom
  # naming and live rename apply — same rule `WrapperChannel.valid_display_name/1`
  # and `PersonaAssets`' pack `name` field (issue #209 D24) enforce.
  defp valid_display_name_value?(trimmed) do
    String.length(trimmed) <= @display_name_max_graphemes and
      byte_size(trimmed) <= @display_name_max_bytes and
      not String.match?(trimmed, @display_name_control_char_pattern)
  end

  # Optional per-instance INITIAL display_name (#22, revised issue #209
  # D19/D20/D23): seeds a newly-spawned agent's `display_name`. Absent or
  # blank = fall back to the persona's own canonical name (created-time
  # persistence, D20 — this is the ONLY place a blank/absent value gets a
  # fallback). Unlike the pre-#209 `apply_custom_name/2` this REPLACES,
  # `persona` itself is never mutated — the whole point of issue #209 is
  # that a custom name is instance state, not a rewrite of the pack's
  # canonical name.
  defp resolve_spawn_display_name(persona, payload) do
    case extract_name_field(payload) do
      {:ok, nil} ->
        {:ok, persona["name"]}

      {:ok, name} ->
        trimmed = String.trim(name)

        cond do
          trimmed == "" -> {:ok, persona["name"]}
          not valid_display_name_value?(trimmed) -> {:error, :invalid_name}
          true -> {:ok, trimmed}
        end

      {:error, :invalid_name} = error ->
        error
    end
  end

  # Live-rename name validation (issue #187 段階3, D12/D13, revised issue
  # #209 D23). Unlike
  # `resolve_spawn_display_name/2` above, a blank/absent name has no
  # sensible "keep the existing name" default here — a rename request IS
  # the operator's request to CHANGE the name, so blank is rejected
  # rather than silently ignored.
  defp validate_agent_rename_name(payload) do
    validate_rename_name(payload, &valid_display_name_value?/1)
  end

  defp validate_user_rename_name(payload) do
    validate_rename_name(payload, &valid_user_display_name_value?/1)
  end

  defp validate_rename_name(payload, valid_name?) do
    case extract_name_field(payload) do
      {:ok, nil} ->
        {:error, :invalid_name}

      {:ok, name} ->
        trimmed = String.trim(name)

        cond do
          trimmed == "" -> {:error, :invalid_name}
          not valid_name?.(trimmed) -> {:error, :invalid_name}
          true -> {:ok, trimmed}
        end

      {:error, :invalid_name} = error ->
        error
    end
  end

  defp valid_user_display_name_value?(trimmed) do
    String.length(trimmed) <= @display_name_max_graphemes and
      not String.match?(trimmed, @display_name_control_char_pattern)
  end

  # cwd must be one the host declared spawnable (T1, threat-model). The runner
  # re-checks against its own allow-list; this server-side check gives a clear
  # rejection and keeps a non-allowed cwd off the wire.
  defp fetch_allowed_cwd(%{cwd_allowlist: allowlist}, %{"cwd" => cwd})
       when is_binary(cwd) do
    if cwd in allowlist, do: {:ok, cwd}, else: {:error, :cwd_not_allowed}
  end

  defp fetch_allowed_cwd(_host, _payload), do: {:error, :invalid_cwd}

  # Allocate a unique instance agent_id under the host namespace (ADR-0024
  # D3: `<host>.<rand>`). The random suffix makes collisions negligible; still
  # reject rather than clobber a live agent on the off chance of a clash.
  defp allocate_agent_id(host_id, engine) do
    suffix = Base.url_encode64(:crypto.strong_rand_bytes(9), padding: false)
    agent_id = host_id <> "." <> suffix

    cond do
      not AgentId.valid?(agent_id) ->
        {:error, :invalid_host_id}

      live_agent?(agent_id) ->
        {:error, :already_running}

      ExternalEngine.external?(engine) ->
        with {:ok, nil} <- SessionPointers.fetch(agent_id),
             nil <- AgentDirectory.get(agent_id) do
          {:ok, agent_id}
        else
          {:error, _} = error -> error
          _ -> {:error, :already_running}
        end

      true ->
        {:ok, agent_id}
    end
  end

  defp prepare_launch(id, cwd, engine, seed, snapshot) do
    if ExternalEngine.external?(engine) do
      SessionPointers.record_launch(id, cwd, engine, snapshot)

      with {:ok, %{engine: ^engine, cwd: ^cwd, snapshot: ^snapshot}} <- SessionPointers.fetch(id),
           {:ok, _} <- KaoiroServer.DeliveryPolicies.ensure(id, seed) do
        :ok
      else
        error ->
          AgentDirectory.delete(id)
          Rooms.purge(id)
          deleted = delete_launch_pointer(id)

          case {error, deleted} do
            {{:error, reason}, :ok} -> {:error, reason}
            _ -> {:error, :persistence_failed}
          end
      end
    else
      with {:ok, _} <- KaoiroServer.DeliveryPolicies.ensure(id, seed), do: :ok
    end
  end

  defp delete_launch_pointer(id) do
    SessionPointers.delete(id)
  catch
    :exit, _ -> {:error, :persistence_failed}
  end

  # External engines are recorded by prepare_launch/5, with its own rollback.
  defp seed_launch_pointer(id, cwd, engine, snapshot) do
    if ExternalEngine.external?(engine) do
      :ok
    else
      engine = engine || "claude-code"
      SessionPointers.record_launch(id, cwd, engine, snapshot)

      case SessionPointers.fetch(id) do
        {:ok, %{session_id: nil, cwd: ^cwd, engine: ^engine, snapshot: ^snapshot}} ->
          :ok

        _ ->
          rollback_permission_launch(id)
          {:error, :persistence_failed}
      end
    end
  end

  # What a restore before the first wrapper report starts from (ADR-0014 F1).
  # The `launch` source keeps Grok's `default` from reading as an Auto pick.
  defp launch_snapshot(engine, payload) do
    standalone? = Application.get_env(:kaoiro_server, :standalone) == true

    picks =
      for key <- ~w(model effort),
          value = payload[key],
          entry <- [{key, value}, {key <> "_source", "launch"}],
          into: %{},
          do: entry

    snapshot =
      case engine do
        "codex" ->
          Map.merge(codex_launch_permissions(payload, standalone?), picks)

        "grok" when standalone? ->
          picks

        "grok" ->
          Map.merge(grok_launch_permissions(payload), picks)

        "antigravity" when standalone? ->
          %{}

        "antigravity" ->
          launch = Map.take(picks, ~w(model model_source))
          %{"antigravity_launch" => Map.merge(antigravity_launch_permissions(payload), launch)}

        # A launch effort does not carry into a Muse restore.
        "muse" ->
          Map.take(picks, ~w(model model_source))

        # Without the mode, the restored agent would report it as drift.
        engine when engine in [nil, "claude-code"] and picks != %{} ->
          Map.put(picks, "permission_mode", Map.get(payload, "permission_mode", "default"))

        _ ->
          picks
      end

    if snapshot != %{}, do: snapshot
  end

  defp codex_launch_permissions(_payload, true),
    do: %{"sandbox" => "danger-full-access", "network_access" => true}

  defp codex_launch_permissions(payload, false) do
    sandbox = Map.get(payload, "sandbox", "workspace-write")

    network_access =
      case sandbox do
        "read-only" -> false
        "danger-full-access" -> true
        _ -> Map.get(payload, "network_access", false)
      end

    %{"sandbox" => sandbox, "network_access" => network_access}
  end

  # Reports replace `network_access` with the access in effect; the private
  # key keeps the value the operator asked for, which is the ceiling.
  defp grok_launch_permissions(payload) do
    sandbox = Map.get(payload, "sandbox", "workspace-write")
    raw = Map.get(payload, "network_access", sandbox != "read-only")
    %{"sandbox" => sandbox, "network_access" => raw, "grok_launch_network" => raw}
  end

  defp antigravity_launch_permissions(payload) do
    raw = Map.get(payload, "network_access", false)

    %{
      "sandbox" => Map.get(payload, "sandbox", "workspace-write"),
      "approval" => Map.get(payload, "approval", "on-request"),
      "network_access" => raw,
      "antigravity_raw_network" => raw
    }
  end

  defp rollback_permission_launch(id) do
    :ok = TokenDenylist.revoke(id)
    _ = KaoiroServer.OperatorQuestions.close(id)
    :ok = AgentDirectory.delete(id)

    with {:error, reason} <- Rooms.purge(id) do
      Logger.warning(
        "rollback_permission_launch: room membership of #{id} not purged (#{reason})"
      )
    end

    _ = KaoiroServer.DeliveryPolicies.delete(id)
    _ = delete_launch_pointer(id)
    :ok
  end

  defp live_agent?(agent_id) do
    case AgentStates.snapshot()[agent_id] do
      %{"state" => state} when state != "disconnected" -> true
      _ -> false
    end
  end

  # Build the runner spawn payload (案A, ADR-0024): the server fills agent_id
  # and mints the per-agent token; server_url is supplied by the runner.
  # initial_prompt / resume_session_id pass through only when well-typed. The
  # whole map is size-bounded so an oversized initial_prompt cannot reach the
  # runner process.
  #
  # `persona` is the canonical pack data (id/name/sprite_set) — unchanged
  # shape, ADR-0029 F9 unqualified again (issue #209 D19). `display_name`
  # is a NEW top-level field, independent of `persona`: the wrapper seeds
  # its own instance state from it (issue #209 D19/D23) instead of
  # reading a custom name out of `persona["name"]`.
  defp build_spawn_payload(agent_id, persona, display_name, cwd, engine, payload) do
    spawn_payload =
      %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => persona,
        "display_name" => display_name,
        "cwd" => cwd,
        "token" => Auth.mint_wrapper_token(agent_id)
      }
      |> maybe_put_string("initial_prompt", payload["initial_prompt"])
      |> maybe_put_string("resume_session_id", payload["resume_session_id"])
      |> maybe_put_string("request_id", payload["request_id"])
      |> maybe_put_engine(engine)
      # Launch-time picks (ADR-0032 F4bc / ADR-0033 F3, ADR-0057 F4c):
      # free-form model / effort strings (value sets belong to the engine
      # catalog) plus the codex/antigravity sandbox axis, its network
      # toggle, and the antigravity-only approval axis; the runner
      # re-validates all of them.
      |> maybe_put_string("model", payload["model"])
      |> maybe_put_string("effort", payload["effort"])
      |> maybe_put_sandbox(payload["sandbox"])
      |> maybe_put_boolean("network_access", payload["network_access"])
      |> maybe_put_approval(payload["approval"])
      |> maybe_put_permission_mode(payload["permission_mode"])

    # Note: resume_snapshot is NOT piped here even for the resume-with-fresh-
    # agent_id path (spawn with resume_session_id). By construction the
    # fresh agent has no pointer until after this payload is built.
    # Snapshots ride on the restore / resume_disconnected paths
    # (build_restore_payload) and on switch_session, where the agent_id is
    # pre-existing (see maybe_put_resume_snapshot/2 below).
    case check_relay_size(spawn_payload) do
      :ok -> {:ok, spawn_payload}
      {:error, reason} -> {:error, reason}
    end
  end

  defp maybe_put_engine(map, nil), do: map
  defp maybe_put_engine(map, engine), do: Map.put(map, "engine", engine)

  # Resume snapshot (ADR-0014 F1 追補, phase-15 D8): relayed only on paths
  # that carry a PRE-EXISTING agent_id whose SessionPointer already stores
  # the last effective settings. Callers: build_restore_payload (restore /
  # resume_disconnected) and the switch_session broadcast (live-agent
  # resume). Fresh spawn (build_spawn_payload) is deliberately excluded
  # because a fresh agent has no pointer yet — its snapshot would always
  # look up as nil.
  defp maybe_put_resume_snapshot(map, agent_id) do
    ExternalEngine.put_snapshot(map, SessionPointers.get(agent_id))
  end

  @sandbox_values ["read-only", "workspace-write", "danger-full-access"]
  @approval_values ["untrusted", "on-request", "local", "never"]
  defp maybe_put_sandbox(map, value) when value in @sandbox_values,
    do: Map.put(map, "sandbox", value)

  defp maybe_put_sandbox(map, _value), do: map

  # `set_permission`'s payload shape (issue #305, ADR-0033 F3/F4;
  # protocol.md "Request, relay, and acknowledgement"). Unlike
  # `check_keys/2`'s allow-list-of-required-keys shape, this REJECTS any
  # key beyond the closed set. `actor`/`revision` stay forbidden fields (a
  # client cannot supply what only the server/wrapper may authoritatively
  # set). `approval` is accepted at the payload layer for issue #359 (ADR-0057
  # F4c Stage B0), but only becomes effective when the agent's session
  # advertises `permission_switch_axes.approval`; `clamp_permission_patch/2`
  # rejects it otherwise, so an agent that does not carry approval as a
  # mutable axis (Codex) still refuses it. `network_access: false` must be
  # ACCEPTED (a strict boolean, not a truthiness check) — `Map.has_key?/2` is
  # what distinguishes "the axis was not sent" from "the axis was sent as
  # false", `payload[key] == nil` cannot.
  @permission_patch_keys ~w(version agent_id sandbox network_access approval)
  defp fetch_permission_patch(payload) do
    unknown_keys = Map.keys(payload) -- @permission_patch_keys
    has_sandbox? = Map.has_key?(payload, "sandbox")
    has_network? = Map.has_key?(payload, "network_access")
    has_approval? = Map.has_key?(payload, "approval")

    cond do
      unknown_keys != [] ->
        {:error, :invalid_payload}

      not has_sandbox? and not has_network? and not has_approval? ->
        {:error, :invalid_payload}

      has_sandbox? and payload["sandbox"] not in @sandbox_values ->
        {:error, :invalid_payload}

      has_network? and not is_boolean(payload["network_access"]) ->
        {:error, :invalid_payload}

      has_approval? and payload["approval"] not in @approval_values ->
        {:error, :invalid_payload}

      true ->
        patch =
          %{}
          |> maybe_put_permission_patch_field(:sandbox, has_sandbox?, payload["sandbox"])
          |> maybe_put_permission_patch_field(
            :network_access,
            has_network?,
            payload["network_access"]
          )
          |> maybe_put_permission_patch_field(:approval, has_approval?, payload["approval"])

        {:ok, patch}
    end
  end

  defp maybe_put_permission_patch_field(patch, key, true, value), do: Map.put(patch, key, value)
  defp maybe_put_permission_patch_field(patch, _key, false, _value), do: patch

  # Antigravity-only launch approval axis (ADR-0057 F4c). Same closed-enum
  # gate shape as maybe_put_sandbox; deliberately excludes "on-failure" —
  # this engine rejects it at spawn.
  defp maybe_put_approval(map, value) when value in @approval_values,
    do: Map.put(map, "approval", value)

  defp maybe_put_approval(map, _value), do: map

  # Rejects a present-but-invalid approval for antigravity BEFORE agent_id
  # allocation / broadcast (ふじ round 2 MF-R2-4): silently dropping it (the
  # old `maybe_put_approval` behaviour, still applied here as a defensive
  # gate) let a malformed spawn request launch anyway with the runner's
  # `on-request` default, which is not what the operator asked for. Absent
  # is fine (the runner default applies); any other engine's approval is
  # untouched — this axis is antigravity-only.
  #
  # `Map.fetch/2`, not `payload["approval"]` (ふじ round 3 MF-R3-3): a plain
  # map access returns nil for BOTH an absent key and an explicit
  # `"approval" => nil` (JSON `null`), so the key-absent branch used to also
  # swallow an explicit null — it then fell through `maybe_put_approval`'s
  # drop clause and launched with the runner's on-request default instead of
  # being rejected. `Map.fetch/2` distinguishes the two: only a genuinely
  # absent key is :ok; a present nil is now an invalid value like any other.
  defp validate_antigravity_approval("antigravity", payload) do
    case Map.fetch(payload, "approval") do
      :error -> :ok
      {:ok, value} when value in @approval_values -> :ok
      {:ok, _invalid} -> {:error, :invalid_approval}
    end
  end

  defp validate_antigravity_approval(_engine, _payload), do: :ok

  # The standalone trial runs Codex with one fixed sandbox and network value
  # (ADR-0064 D6), and Antigravity (issue #1753) and Grok (issue #1791) with
  # one fixed sandbox, approval and network value. A launch that names another
  # one, or a malformed one that the payload builder would drop, is refused
  # BEFORE agent_id allocation, so no agent is left behind for a restore.
  # `Map.fetch/2` for the reason given above: only an absent key means "no
  # value was named".
  @trial_launch %{
    "codex" => [{"sandbox", "danger-full-access"}, {"network_access", true}],
    "antigravity" => [
      {"sandbox", "danger-full-access"},
      {"approval", "on-request"},
      {"network_access", true}
    ],
    "grok" => [
      {"sandbox", "danger-full-access"},
      {"approval", "on-request"},
      {"network_access", true}
    ]
  }
  defp validate_trial_launch(engine, payload) do
    fixed = Map.get(@trial_launch, engine, [])

    if fixed != [] and Application.get_env(:kaoiro_server, :standalone) == true do
      Enum.find_value(fixed, :ok, fn {key, value} ->
        case Map.fetch(payload, key) do
          {:ok, named} when named != value -> {:error, {:invalid_value, key}}
          _ -> nil
        end
      end)
    else
      :ok
    end
  end

  # ADR-0057 F4c Stage B0 clamp (issue #359): a set_permission patch may only
  # move each axis within the launch ceiling the wrapper advertises in
  # `ext.session_capabilities.permission_switch_axes`. The wrapper (fed by the
  # runner's `max_*`) is the source of truth; this is the server's first gate,
  # the wrapper re-checks fail-closed. Two states must stay distinct
  # (round 1 M1): the `permission_switch_axes` field being TRULY ABSENT (key
  # missing) means the legacy #305 contract — sandbox/network_access switch
  # freely, `approval` is forbidden (e.g. Codex). The field being PRESENT (any
  # value) means each axis is launch-fixed UNLESS it carries a well-formed
  # `%{"max" => ...}`: an axis missing from the advertisement, a malformed axis
  # spec, or a non-map field are all fail-closed as `unsupported_permission_switch`.
  # Permissive order is the list order of @sandbox_values / @approval_values and
  # false < true for network_access.
  defp clamp_permission_patch(envelope, patch) do
    case advertised_axes(envelope) do
      :absent ->
        reduce_patch(patch, &clamp_unadvertised_axis/2)

      {:present, axes} when is_map(axes) ->
        reduce_patch(patch, fn axis, value ->
          clamp_advertised_axis(axis, value, Map.fetch(axes, Atom.to_string(axis)))
        end)

      {:present, _malformed} ->
        # The field is advertised but not a map: no axis is trustworthy, so
        # every switch is rejected rather than silently falling back to legacy.
        reduce_patch(patch, fn _axis, _value -> {:error, :unsupported_permission_switch} end)
    end
  end

  # `{:present, value}` ONLY when the `permission_switch_axes` key exists (its
  # value may be a map, null, or non-map); a missing key — including a missing
  # `ext` / `session_capabilities` — is `:absent`, the legacy #305 signal.
  # `Map.fetch` is deliberate: `Map.get(_, %{})` would collapse "key absent"
  # into "key present with an empty/partial map" and reopen the M1 fail-open.
  defp advertised_axes(envelope) do
    with %{} = ext <- Map.get(envelope, "ext", %{}),
         %{} = caps <- Map.get(ext, "session_capabilities", %{}),
         {:ok, axes} <- Map.fetch(caps, "permission_switch_axes") do
      {:present, axes}
    else
      _ -> :absent
    end
  end

  defp reduce_patch(patch, fun) do
    Enum.reduce_while(patch, :ok, fn {axis, value}, :ok ->
      case fun.(axis, value) do
        :ok -> {:cont, :ok}
        {:error, _} = error -> {:halt, error}
      end
    end)
  end

  # No advertisement: sandbox/network keep the legacy #305 flow (no clamp);
  # approval requires an advertisement, so it is forbidden.
  defp clamp_unadvertised_axis(:approval, _value), do: {:error, :unsupported_permission_switch}
  defp clamp_unadvertised_axis(:sandbox, _value), do: :ok
  defp clamp_unadvertised_axis(:network_access, _value), do: :ok

  # Advertisement present: an axis absent from it (`:error`) or carrying a
  # malformed spec is launch-fixed and cannot be switched. A well-formed
  # `%{"max" => ...}` is clamped within the ceiling.
  defp clamp_advertised_axis(_axis, _value, :error),
    do: {:error, :unsupported_permission_switch}

  defp clamp_advertised_axis(:approval, value, {:ok, %{"max" => max} = spec})
       when max in @approval_values do
    case approval_values(spec, max) do
      :all ->
        within_ceiling(@approval_values, value, max)

      {:ok, values} ->
        if value in values,
          do: within_ceiling(@approval_values, value, max),
          else: {:error, :unsupported_permission_switch}

      :malformed ->
        {:error, :unsupported_permission_switch}
    end
  end

  defp clamp_advertised_axis(:sandbox, value, {:ok, %{"max" => max}})
       when max in @sandbox_values,
       do: within_ceiling(@sandbox_values, value, max)

  defp clamp_advertised_axis(:network_access, value, {:ok, %{"max" => max}})
       when is_boolean(max) do
    # false < true: enabling network past a false ceiling widens.
    if value == false or max == true, do: :ok, else: {:error, :exceeds_launch_ceiling}
  end

  defp clamp_advertised_axis(_axis, _value, {:ok, _malformed}),
    do: {:error, :unsupported_permission_switch}

  # `values` (ADR-0064) closes the selectable set. Absent keeps every value up
  # to `max`; present, it must be a non-empty, duplicate-free subset of the
  # approval enum containing `max`, or the whole axis is malformed.
  defp approval_values(spec, max) do
    case Map.fetch(spec, "values") do
      :error ->
        :all

      {:ok, values} when is_list(values) and values != [] ->
        if Enum.all?(values, &(&1 in @approval_values)) and
             length(Enum.uniq(values)) == length(values) and max in values,
           do: {:ok, values},
           else: :malformed

      {:ok, _} ->
        :malformed
    end
  end

  defp within_ceiling(order, value, max) do
    if permissive_rank(order, value) <= permissive_rank(order, max),
      do: :ok,
      else: {:error, :exceeds_launch_ceiling}
  end

  defp permissive_rank(order, value), do: Enum.find_index(order, &(&1 == value))

  defp validate_launch_permission_mode(engine, payload) do
    if engine not in [nil, "claude-code"] and Map.has_key?(payload, "permission_mode"),
      do: {:error, :unsupported_permission_switch},
      else: :ok
  end

  defp maybe_put_permission_mode(map, value) when PermissionModes.valid_mode?(value),
    do: Map.put(map, "permission_mode", value)

  defp maybe_put_permission_mode(map, _value), do: map

  defp maybe_put_boolean(map, key, value) when is_boolean(value),
    do: Map.put(map, key, value)

  defp maybe_put_boolean(map, _key, _value), do: map

  # engine must be one the host declared in its capabilities (ADR-0032
  # F4a, ADR-0057 F1). Absent = nil (the runner defaults to claude-code),
  # so an old dashboard keeps working; an unknown or undeclared value is
  # rejected rather than silently launching the wrong engine.
  defp fetch_allowed_engine(host, payload, operation) do
    id = payload["engine"]

    cond do
      is_nil(id) ->
        {:ok, nil}

      ExternalEngine.bundled?(id) ->
        if id in Map.get(host, :capabilities, []),
          do: {:ok, id},
          else: {:error, :engine_not_supported}

      ExternalEngine.external?(id) ->
        operations =
          case operation do
            :enumerate ->
              ["enumerate_sessions"]

            :resume ->
              ["spawn", "resume"]

            :fresh ->
              ["spawn"]

            :spawn ->
              if Map.has_key?(payload, "resume_session_id"),
                do: ["spawn", "resume"],
                else: ["spawn"]
          end

        with {:ok, row} <- ExternalEngine.catalog_for(host, id, operations),
             :ok <- validate_external_picks(operation, row, payload),
             do: {:ok, id}

      true ->
        {:error, :invalid_engine}
    end
  end

  defp validate_external_picks(:spawn, row, payload),
    do: ExternalEngine.validate_spawn(row, payload, @session_id_pattern)

  defp validate_external_picks(_operation, _row, _payload), do: :ok

  defp scope_enumeration(host_id, %{"agent_id" => id} = payload) when is_binary(id) do
    with {:ok, pointer} <- SessionPointers.fetch(id) do
      # Pre-engine pointers resume with the runner's Claude Code default.
      engine = pointer && (pointer.engine || "claude-code")

      cond do
        is_nil(pointer) ->
          {:ok, payload, nil}

        host_id_of(id) == host_id and Map.get(payload, "engine", engine) == engine ->
          {:ok, maybe_put_engine(payload, pointer.engine), pointer.engine}

        true ->
          {:error, :engine_not_supported}
      end
    end
  end

  defp scope_enumeration(_host_id, payload), do: {:ok, payload, nil}

  # Older runners declare no capabilities. Trust only a saved bundled
  # engine for this lookup, never a client-supplied engine on its own.
  defp enumeration_engine(host, payload, recorded) do
    if host.capabilities == [] and ExternalEngine.bundled?(recorded),
      do: {:ok, recorded},
      else: fetch_allowed_engine(host, payload, :enumerate)
  end

  defp require_live_resume(false, _id), do: :ok

  defp require_live_resume(true, id) do
    case SessionPointers.external_launch(id) do
      {:ok, nil} ->
        :ok

      {:ok, engine} ->
        with {:ok, host} <- fetch_host(host_id_of(id)),
             {:ok, _} <- ExternalEngine.catalog_for(host, engine, ["spawn", "resume"]),
             do: :ok

      error ->
        error
    end
  end

  defp maybe_put_string(map, key, value) when is_binary(value) and value != "",
    do: Map.put(map, key, value)

  defp maybe_put_string(map, _key, _value), do: map

  # Non-mutating "is this agent-id currently owned by a live wrapper?"
  # gate. Used by:
  #   - restore (ADR-0014 F4 server-side owner fencing, the early-reject
  #     first stage before the runner-local lock; D5 二重接続 prevention)
  #   - delete_agent (ふじ R1 must-fix, 2026-07-23) — pre-checked upstream
  #     in `handle_in` AND re-checked inside `purge_agent_records` as a
  #     serialization point, so a reconnect racing past the upstream check
  #     cannot slip into the revoke+broadcast batch. Directory-only
  #     entries (AgentStates never knew them, or they were already purged)
  #     pass — an operator can delete a stale identity whose wrapper is
  #     gone.
  defp require_disconnected(agent_id) do
    if live_agent?(agent_id), do: {:error, :not_disconnected}, else: :ok
  end

  # The agent's canonical persona + display_name from the restart-
  # surviving identity ledger (ADR-0030 D3, revised issue #209 D19/D21);
  # restore re-spawns with both so the revived agent keeps its identity
  # even after a server restart cleared AgentStates. The canonical
  # persona is freshly joined against `PersonaAssets` here — NOT trusted
  # from a stored snapshot (`AgentDirectory` only ever persists
  # `persona_id`) — and restore fail-closes (`{:error, :unknown_persona}`)
  # when it no longer resolves: a pack that has since been removed from
  # the ingest dir is not spawnable (ADR-0029 F3), and issue #209 D21
  # explicitly rejects guessing a canonical from the ledger's old
  # evidence to route around that.
  defp agent_persona(agent_id) do
    case AgentDirectory.get(agent_id) do
      %{persona_id: persona_id, display_name: display_name} ->
        case PersonaAssets.get_persona(persona_id) do
          nil -> {:error, :unknown_persona}
          persona -> {:ok, persona, display_name}
        end

      nil ->
        {:error, :unknown_agent}
    end
  end

  # LaunchDialog persona-scoped effort default (issue #88): a pure
  # AgentDirectory x SessionPointers read-time join, `persona_id => effort`.
  # Every agent_id known to AgentDirectory is grouped by its persona id; per
  # persona, `pick_effort/1` (ふじ 2026-08-05 spec) applies the selection
  # order below. Personas with no usable candidate are omitted entirely
  # (LaunchDialog falls back to the model's own default_effort for those).
  defp launch_defaults do
    compute_launch_defaults(AgentDirectory.all(), SessionPointers.all())
  end

  # An absent key is not a request to disable: JSON `null` and a missing
  # field both arrive as nil, and only one of them means ∞.
  defp requested_status_line_retention(payload) do
    case Map.fetch(payload, "retention") do
      {:ok, value} -> {:ok, value}
      :error -> {:error, :invalid_status_line_retention}
    end
  end

  defp status_line_settings_payload(settings) do
    %{
      "retention" => settings.retention,
      "source" => Atom.to_string(settings.source),
      "min" => settings.min,
      "max" => settings.max
    }
  end

  defp fetch_status_line_agent_id(%{"agent_id" => agent_id}) when is_binary(agent_id) do
    if AgentId.valid?(agent_id), do: {:ok, agent_id}, else: {:error, :invalid_agent_id}
  end

  defp fetch_status_line_agent_id(_payload), do: {:error, :missing_agent_id}

  defp require_history_role(role) when role in [:viewer | @operator_capable_roles], do: :ok
  defp require_history_role(_role), do: {:error, :forbidden}

  defp warn_history_version(role, payload) when role in @operator_capable_roles,
    do: warn_on_version_mismatch(payload, "status_line_history", "accepting")

  defp warn_history_version(_role, _payload), do: :ok

  defp require_history_visible(:viewer, agent_id) do
    visible? = agent_id |> AgentStates.get_envelope() |> StatusLineVisibility.viewer_visible?()
    if visible?, do: :ok, else: {:error, :unknown_agent}
  end

  defp require_history_visible(_operator_capable, _agent_id), do: :ok

  # An operator may read a log the store holds or one for an agent the server
  # still knows; anything else is an id that never existed.
  defp require_known_history(:viewer, _agent_id, _entries), do: :ok
  defp require_known_history(_role, _agent_id, [_ | _]), do: :ok

  defp require_known_history(_role, agent_id, []) do
    if AgentStates.known?(agent_id) or AgentDirectory.get(agent_id) != nil,
      do: :ok,
      else: {:error, :unknown_agent}
  end

  defp require_known_clear(:noop, agent_id), do: require_known_history(:operator, agent_id, [])
  defp require_known_clear(_cleared, _agent_id), do: :ok

  defp work_error({:work_capacity, capacity}),
    do: %{reason: safe_reason(:work_capacity), details: %{capacity: capacity}}

  defp work_error(reason), do: %{reason: safe_reason(reason)}

  @doc """
  Pure join/selection core of `launch_defaults` (issue #88), split out from
  the GenServer-backed `AgentDirectory.all/0` / `SessionPointers.all/0`
  reads so the selection rules are directly testable against hand-built
  `directory` / `pointers` maps — in particular the legacy
  (`effort_revision: nil` with a valid effort) branches. The current write
  API cannot CONSTRUCT that combination directly (any commit through
  `SessionPointers.record_snapshot/2` that lands a valid effort always
  assigns a revision), but it IS production-reachable: every pointer
  persisted before this feature shipped is exactly a nil-revision row with
  whatever valid effort it last held, and stays that way until its agent's
  next snapshot commit lazily migrates it (ふじ review 2026-08-05). Public
  for the testability reason above, not because callers outside this
  module are expected to use it (mirrors `safe_reason/1` in this same
  module).
  """
  def compute_launch_defaults(directory, pointers) do
    directory
    |> Enum.reduce(%{}, fn {agent_id, entry}, acc ->
      case launch_default_candidate(entry, Map.get(pointers, agent_id)) do
        {persona_id, revision, effort} ->
          Map.update(acc, persona_id, [{revision, effort}], &[{revision, effort} | &1])

        :skip ->
          acc
      end
    end)
    |> Map.new(fn {persona_id, candidates} -> {persona_id, pick_effort(candidates)} end)
    |> Enum.reject(fn {_persona_id, effort} -> is_nil(effort) end)
    |> Map.new()
  end

  # malformed/空 effort は defensive に skip する (ふじ指摘): the write-side
  # sanitizer in SessionPointers only guards commits made through
  # record_snapshot/2, not whatever a pre-#88 legacy DETS row already holds,
  # so this read-time join re-validates rather than trusting stored content.
  # An effort picked at launch counts once a report confirms it.
  defp launch_default_candidate(_entry, %{
         effort_revision: nil,
         snapshot: %{"effort_source" => "launch"}
       }),
       do: :skip

  defp launch_default_candidate(%{persona_id: persona_id}, pointer)
       when is_binary(persona_id) do
    effort = pointer && get_in(pointer, [:snapshot, "effort"])

    if is_binary(effort) and effort != "" do
      {persona_id, pointer[:effort_revision], effort}
    else
      :skip
    end
  end

  defp launch_default_candidate(_entry, _pointer), do: :skip

  # Selection order (ふじ, issue #88, 2026-08-05):
  #   1. any candidate carries an effort_revision -> the highest-revision one
  #   2. no revision anywhere, exactly one candidate -> that effort
  #   3. no revision anywhere, several candidates that all agree -> that value
  #   4. no revision anywhere, several candidates that disagree -> nil (no
  #      preference; LaunchDialog falls back to the model's default_effort)
  defp pick_effort(candidates) do
    {revisioned, unrevisioned} = Enum.split_with(candidates, fn {rev, _} -> not is_nil(rev) end)

    cond do
      revisioned != [] ->
        revisioned |> Enum.max_by(fn {rev, _} -> rev end) |> elem(1)

      match?([_], unrevisioned) ->
        unrevisioned |> hd() |> elem(1)

      unrevisioned != [] ->
        case unrevisioned |> Enum.map(&elem(&1, 1)) |> Enum.uniq() do
          [only] -> only
          _multiple -> nil
        end

      true ->
        nil
    end
  end

  # The restart-surviving resume pointer. cwd is mandatory (the runner
  # resumes / relaunches under it and enforces the T1 allow-list). session_id
  # may be nil when the pointer was left in a `/clear`-detached (ADR-0036 F4)
  # or never-reported state (未発話, ADR-0014 Q-A4); the fresh-restore path
  # (phase-25, ADR-0030 D8 追補) accepts that case and asks the runner to
  # relaunch with snapshot re-applied. A binary session_id still drives the
  # ordinary resume path with T3 existence check in the runner.
  defp session_pointer(agent_id) do
    case SessionPointers.get(agent_id) do
      %{session_id: sid, cwd: cwd} = pointer
      when (is_binary(sid) or is_nil(sid)) and is_binary(cwd) ->
        # engine may be nil on pre-engine pointers; the runner then defaults
        # to claude-code, matching what those agents were (ADR-0032 F4a).
        {:ok, Map.put_new(pointer, :engine, nil)}

      _ ->
        {:error, :no_session}
    end
  end

  # SSOT for the `<host_id>.<rand>` (ADR-0024 D3) inverse is
  # `AgentId.host_id_from/1`; local delegate keeps the call sites here
  # concise. Never re-implement this via a prefix match — see the
  # runner_channel guard note (nested-prefix spoof).
  defp host_id_of(agent_id), do: AgentId.host_id_from(agent_id)

  # Disconnected branch of resume_session: same wire as restore (spawn +
  # resume_session_id to `runner:<host_id>`) but with the operator-picked
  # session_id, not the SessionPointer's latest. The pointer is still
  # consulted for cwd — a pointer that never recorded one blocks with
  # :no_session, matching restore's semantics.
  # ADR-0051 D2 追補 — hydration invalidation.
  #
  # `hydrated` means "the server's projection matches what the wrapper
  # would replay", and that stops being true exactly when an operator
  # points the wrapper at a DIFFERENT session: the pane still shows the
  # session being left. Forcing `unhydrated` here makes the next join
  # return `replay_required: true`, so the resumed transcript rebuilds the
  # pane the way the pre-ADR-0051 unconditional startup replay did.
  #
  # The three cases NOT invalidated, and why:
  #  - `/new` / `/clear`: ADR-0036 F3 already defines their display
  #    outcome (keep the log + boundary marker / marker only). A replay's
  #    `history_reset` would wipe exactly that.
  #  - fresh-restore (a restore with no resume target): a brand-new
  #    session, same "keep the display" shape as `/new`.
  #  - crash-restart (the runner relaunching a wrapper on its own, no
  #    server-side transition): same session continuing, so the projection
  #    is already correct — replaying would only cost a visible flicker.
  defp invalidate_projection_for_resume(agent_id, session_id) when is_binary(session_id) do
    AgentStates.invalidate_hydration(agent_id)
  end

  defp invalidate_projection_for_resume(_agent_id, _session_id), do: :ok

  defp resume_disconnected(agent_id, session_id, socket) do
    with {:ok, persona, display_name} <- agent_persona(agent_id),
         {:ok, %{engine: engine} = pointer} <- session_pointer(agent_id),
         {:ok, host} <- fetch_host(host_id_of(agent_id)),
         {:ok, engine} <- fetch_allowed_engine(host, %{"engine" => engine}, :resume),
         request_id <- generate_transition_id(),
         {:ok, spawn_payload} <-
           build_restore_payload(
             agent_id,
             persona,
             display_name,
             pointer,
             session_id,
             engine,
             request_id
           ),
         :ok <-
           AgentActivity.begin_transition(
             agent_id,
             request_id,
             :restore,
             DateTime.utc_now() |> DateTime.to_iso8601()
           ) do
      invalidate_projection_for_resume(agent_id, session_id)

      KaoiroServerWeb.Endpoint.broadcast(
        "runner:#{host_id_of(agent_id)}",
        "spawn",
        spawn_payload
      )

      {:reply, :ok, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: safe_reason(reason)}}, socket}
    end
  end

  # Resolves the cwd for `enumerate_sessions`. Explicit cwd wins (LaunchDialog
  # supplies it); otherwise fall back to the agent_id's SessionPointer, seeded
  # at spawn time — a live agent whose wrapper has not yet reported ext.cwd
  # still enumerates. Missing both is `invalid_cwd`; unknown pointer is
  # `no_session` (same reason atom the restore path uses).
  defp resolve_enumerate_cwd(%{"cwd" => cwd} = payload)
       when is_binary(cwd) and cwd != "" do
    {:ok, payload}
  end

  defp resolve_enumerate_cwd(%{"agent_id" => agent_id} = payload)
       when is_binary(agent_id) do
    case SessionPointers.get(agent_id) do
      %{cwd: cwd} when is_binary(cwd) and cwd != "" ->
        {:ok, Map.put(payload, "cwd", cwd)}

      _ ->
        {:error, :no_session}
    end
  end

  defp resolve_enumerate_cwd(_payload), do: {:error, :invalid_cwd}

  defp fetch_resume_session_id(%{"session_id" => sid}) when is_binary(sid) do
    if Regex.match?(@session_id_pattern, sid),
      do: {:ok, sid},
      else: {:error, :invalid_session_id}
  end

  defp fetch_resume_session_id(_payload), do: {:error, :missing_session_id}

  defp generate_transition_id do
    "at_" <> Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)
  end

  # session_id nil = fresh-restore (phase-25, ADR-0030 D8 追補): the pointer
  # lost its session_id via detach (/clear) or never received one (未発話).
  # Omit resume_session_id and stamp apply_resume_snapshot=true so the runner
  # takes the fresh-spawn + snapshot re-apply branch. resume_snapshot itself
  # rides through the shared maybe_put_resume_snapshot pipe (nil-snapshot
  # pointer degrades safely to engine defaults, fail-soft). Codex narrows an
  # unusable saved sandbox to read-only/off in this server-built payload.
  defp build_restore_payload(
         agent_id,
         persona,
         display_name,
         pointer,
         session_id,
         engine,
         request_id
       ) do
    spawn_payload =
      %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => persona,
        "display_name" => display_name,
        "cwd" => pointer.cwd,
        "token" => Auth.mint_wrapper_token(agent_id)
      }
      |> maybe_put_engine(engine)
      |> maybe_put_resume_session_id(session_id)
      |> maybe_put_string("request_id", request_id)
      |> ExternalEngine.put_restore_snapshot(pointer)
      |> maybe_put_codex_restore_fallback(engine, agent_id)

    case check_relay_size(spawn_payload) do
      :ok -> {:ok, spawn_payload}
      {:error, reason} -> {:error, reason}
    end
  end

  defp maybe_put_codex_restore_fallback(payload, "codex", agent_id) do
    snapshot = Map.get(payload, "resume_snapshot", %{})

    if Map.get(snapshot, "sandbox") in @sandbox_values do
      payload
    else
      Logger.warning(
        "Codex restore payload narrowed for #{agent_id}: " <>
          "saved sandbox missing or invalid; " <>
          "sandbox=read-only network_access=false"
      )

      fallback = %{"sandbox" => "read-only", "network_access" => false}
      Map.put(payload, "resume_snapshot", Map.merge(snapshot, fallback))
    end
  end

  defp maybe_put_codex_restore_fallback(payload, _engine, _agent_id), do: payload

  defp maybe_put_resume_session_id(map, sid) when is_binary(sid),
    do: Map.put(map, "resume_session_id", sid)

  defp maybe_put_resume_session_id(map, nil),
    do: Map.put(map, "apply_resume_snapshot", true)

  # Bounds the whole relayed map, not just the whitelisted keys, so an
  # oversized blob in an opaque extra key cannot reach the wrapper process
  # (issue #26). The server→wrapper push is not covered by the wrapper's
  # inbound @max_envelope_bytes guard.
  defp check_relay_size(payload) do
    if :erlang.external_size(payload) <= @max_relay_bytes do
      :ok
    else
      {:error, :payload_too_large}
    end
  end

  # File-upload route table (file-upload spec / ADR-0025): per-operator-socket
  # upload_id -> agent_id mapping so attach_chunk (whose binary header has
  # only upload_id) can be relayed. The table lives in socket.assigns and
  # dies with the operator session; orphan bytes in the wrapper's
  # pending_uploads are reclaimed by its TTL (phase-1).
  defp register_upload_route(socket, upload_id, agent_id) do
    routes = Map.put(socket.assigns[:upload_routes] || %{}, upload_id, agent_id)
    assign(socket, :upload_routes, routes)
  end

  defp lookup_upload_route(socket, upload_id) do
    case Map.get(socket.assigns[:upload_routes] || %{}, upload_id) do
      nil -> {:error, :unknown_upload}
      agent_id -> {:ok, agent_id}
    end
  end

  defp clear_upload_route(socket, upload_id) do
    routes = Map.delete(socket.assigns[:upload_routes] || %{}, upload_id)
    assign(socket, :upload_routes, routes)
  end

  # Parses the upload_id prefix from an attach_chunk binary payload (file-upload
  # spec): `<u32 upload_id_len BE><upload_id utf8><u32 chunk_index><bytes>`.
  # Only the upload_id is needed server-side for routing; the rest passes
  # through opaquely.
  defp parse_chunk_upload_id(<<id_len::big-32, rest::binary>>)
       when byte_size(rest) >= id_len + 4 do
    <<upload_id::binary-size(^id_len), _::binary>> = rest
    {:ok, upload_id}
  end

  defp parse_chunk_upload_id(_), do: {:error, :invalid_chunk_header}

  # Allow-list per role (ADR-0021). Returning `:drop` means the envelope
  # is omitted entirely (broadcast skipped, removed from snapshot); any
  # new envelope type defaults to dropped for viewers until a `:viewer`
  # clause explicitly opts it in (fail-closed).
  # admin is 全可視 and MUST NOT be hideable (ADR-0050 D2), so it passes
  # here exactly as operator does. When per-pair permissions (issue #189)
  # start narrowing what an OPERATOR receives, admin must be split back
  # out of this clause rather than narrowed along with it.
  defp sanitize_envelope_for(role, envelope) when role in @operator_capable_roles,
    do: {:ok, envelope}

  defp sanitize_envelope_for(:viewer, envelope),
    do: KaoiroServerWeb.ViewerAgentProjection.sanitize(envelope)

  @doc """
  `list_users`' projection, pulled out to a pure function (public, same
  testability precedent as `safe_reason/1` just below) so its "strips
  anything beyond these 4 keys" property is provable independently of
  whatever shape `Users.all_with_role/1` CURRENTLY happens to return.
  When this projection lived inline in the `list_users` handler, a
  channel-test mutation that fed `public_entry_with_role/3` an extra
  `source` key DID catch the leak — but only because feeding `Users` was
  the only way to exercise the handler at all; removing the projection
  itself while `Users` still returned exactly 4 keys left every test
  green, since there was nothing FOR the projection to strip. Testing
  this function directly, with a hand-built 5-key input, makes "the
  projection strips extras" hold regardless of `Users`' current shape.
  """
  def project_user_entry(%{id: id, kind: kind, display_name: name, role: role}) do
    %{id: id, kind: kind, display_name: name, role: role}
  end

  @doc """
  Allow-lists the client-facing reason (issue #62). Known atoms round-trip
  as their string and the channel-built key-validation tuples format to
  their stable text; anything else (a future AgentStates tuple, internal
  path, or stack fragment) is logged in full server-side and collapsed to
  a generic token so internal detail never reaches a client. Public for
  direct unit testing of the catch-all.
  """
  def safe_reason(reason) when reason in @safe_reasons, do: to_string(reason)
  def safe_reason({:missing_key, key}) when is_binary(key), do: "missing key: #{key}"

  def safe_reason({:invalid_value, key}) when is_binary(key),
    do: "invalid value: #{key}"

  def safe_reason(reason) do
    Logger.warning("agents_channel: unmapped error reason #{inspect(reason)}")
    "internal_error"
  end

  # The role in the assigns is a CONNECT-TIME snapshot, so an allow-list
  # demotion (ADR-0042) would leave a socket that is already open acting
  # as operator until it happens to reconnect — the dashboard slides its
  # cookie only every 12 h, so the refresh path alone is far too slow to
  # be the enforcement point (issue #148). Resolve from the credential
  # instead, which reads the allow-list / token list live.
  # Takes either the socket (resolve here) or an already-resolved role, so
  # a handler that gates twice — reset-pending guard + relay — resolves
  # once and both decisions come from the same authority (ふじ must-fix B
  # on issue #148). Resolving per call would let a role change land
  # between the two and fire a second disconnect broadcast.
  defp require_operator_role(%Phoenix.Socket{} = socket),
    do: require_operator_role(current_role(socket))

  # The name still says `operator` because it gates the operator-only
  # inbound set (~22 types, docs/reference/security/authentication-authorization.md) and that set is
  # what its call sites mean; admin passes as a superset (ADR-0050 D2).
  # Anything not in the list stays fail-closed.
  defp require_operator_role(role) when role in @operator_capable_roles, do: :ok
  defp require_operator_role(_role), do: {:error, :forbidden}

  # The operator gate with ADR-0015's receiver check WELDED to it (issue
  # #208). Every inbound client message passes this, so binding the two
  # together is what keeps the version gap from reopening: a new handler
  # cannot gate on operator role without also running the version check.
  #
  # That arrangement is the point. Before #208 the check was an INDEPENDENT
  # line each handler had to remember, and the same omission became a
  # must-fix twice (`launch_defaults` in #88, `rename_agent` / `rename_user`
  # in #187 段階3) under the same wrong premise — "this message is not
  # relayed to the runner, so it needs no version". ADR-0015 covers all
  # three parties and draws no such exception.
  #
  # Ordering is deliberate: the version check runs only AFTER the role check
  # passes, so a viewer cannot drive log output by pushing a bogus version.
  # The handlers that already carried the check placed it the same way.
  #
  # `action` names what happens to the request after acceptance, matching
  # `warn_on_version_mismatch/3`'s own vocabulary — "relaying" for the
  # pass-through helpers, the default "accepting" for a request the server
  # answers itself.
  defp require_operator(socket_or_role, payload, event, action \\ "accepting") do
    with :ok <- require_operator_role(socket_or_role) do
      warn_on_version_mismatch(payload, event, action)
    end
  end

  # A resolved role that no longer matches the snapshot also invalidates
  # everything else this socket derives from the snapshot — above all the
  # operator-only fan-out in handle_out, which cannot afford a live lookup
  # per envelope per subscriber. Dropping the socket (the issue #47
  # revocation path) makes the client reconnect and rebuild all of it from
  # a fresh connect, and gets the UI off the operator controls it can no
  # longer use.
  defp current_role(socket) do
    snapshot = socket.assigns[:role]
    socket_id = socket.assigns[:socket_id]

    case ClientSocket.role_for(socket.assigns[:credential]) do
      ^snapshot ->
        snapshot

      resolved ->
        if is_binary(socket_id) do
          KaoiroServerWeb.Endpoint.broadcast(socket_id, "disconnect", %{})
        end

        resolved
    end
  end

  # `list_session_events` (ADR-0055): format-only, no existence check —
  # see that handler's comment for why `fetch_agent_id/1` /
  # `fetch_restorable_agent_id/1` are the wrong fit here. A separate small
  # helper rather than reusing `fetch_lifecycle_agent_id/1` above
  # (planned-lifecycle intent, an unrelated feature with its own reason to
  # stay format-only): coupling two features to one private helper risks
  # a future change to one silently changing the other's contract.
  defp fetch_lifecycle_query_agent_id(%{"agent_id" => agent_id}) when is_binary(agent_id) do
    if AgentId.valid?(agent_id), do: {:ok, agent_id}, else: {:error, :invalid_agent_id}
  end

  defp fetch_lifecycle_query_agent_id(_payload), do: {:error, :missing_agent_id}

  defp fetch_agent_id(%{"agent_id" => agent_id} = _payload)
       when is_binary(agent_id) do
    # Enforce the protocol.md charset (issue #61) before the known? check;
    # then known agents only, which rejects typos early and keeps the
    # wrapper topic namespace from being probed blindly.
    cond do
      not AgentId.valid?(agent_id) -> {:error, :invalid_agent_id}
      not AgentStates.known?(agent_id) -> {:error, :unknown_agent}
      true -> {:ok, agent_id}
    end
  end

  defp fetch_agent_id(_payload), do: {:error, :missing_agent_id}

  # issue #276: no charset/existence check like fetch_agent_id above —
  # conversation_id is a wrapper-allocated UUID with no server-side format
  # contract (ConversationStates itself treats it as an opaque key), and
  # ConversationStates.close_by_operator/1 already answers "unknown" via
  # its own :unknown_conversation_id, so duplicating that lookup here
  # would just be a second source of truth for the same answer.
  defp fetch_conversation_id(%{"conversation_id" => cid})
       when is_binary(cid) and cid != "" do
    {:ok, cid}
  end

  defp fetch_conversation_id(_payload), do: {:error, :missing_conversation_id}

  # Same shape as fetch_agent_id/1 but also accepts agents present in the
  # restart-surviving AgentDirectory (ADR-0030) — restore / resume_session
  # must work even when AgentStates is empty after a server restart. The
  # anti-probe purpose of the known? gate is still served: only spawned
  # agents (ever recorded in AgentDirectory) are accepted.
  defp fetch_restorable_agent_id(%{"agent_id" => agent_id})
       when is_binary(agent_id) do
    cond do
      not AgentId.valid?(agent_id) -> {:error, :invalid_agent_id}
      not restorable_agent?(agent_id) -> {:error, :unknown_agent}
      true -> {:ok, agent_id}
    end
  end

  defp fetch_restorable_agent_id(_payload), do: {:error, :missing_agent_id}

  defp restorable_agent?(agent_id) do
    AgentStates.known?(agent_id) or AgentDirectory.get(agent_id) != nil
  end

  # user_id shape check for `rename_user` (issue #187 段階3, D13).
  # `AgentId.valid?/1` is reused rather than a new pattern: ADR-0050 D1
  # puts agent_id and user_id in the SAME id space (`[A-Za-z0-9._-]`,
  # issue #61). Unlike `fetch_agent_id/1`, this does NOT also check
  # existence — `Users.rename/2` already returns `{:error, :not_found}`
  # for an unknown user_id, so a second existence read here would be
  # redundant rather than protective.
  defp fetch_user_id(%{"user_id" => user_id}) when is_binary(user_id) do
    if AgentId.valid?(user_id), do: {:ok, user_id}, else: {:error, :invalid_user_id}
  end

  defp fetch_user_id(_payload), do: {:error, :missing_user_id}

  # host_id addresses the runner topic; enforce the protocol.md charset
  # (shared with agent_id, topic-safe) before broadcasting so a compromised
  # operator cannot inject a topic-breaking id. Unlike agent_id there is no
  # known? gate: a host_id may be addressed before its registry entry
  # arrives, and an unknown host's broadcast simply has no subscriber (the
  # operator learns via the absent spawn_result, ADR-0011 no-guarantee).
  defp fetch_host_id(%{"host_id" => host_id}) when is_binary(host_id) do
    if AgentId.valid?(host_id), do: {:ok, host_id}, else: {:error, :invalid_host_id}
  end

  defp fetch_host_id(_payload), do: {:error, :missing_host_id}

  # Returns structured reasons (not pre-formatted strings) so the
  # client-facing text is produced by safe_reason/1 alone (issue #62);
  # `key` is one of the channel's compile-time whitelisted keys, never
  # client input.
  defp check_keys(payload, key_checks) do
    Enum.find_value(key_checks, :ok, fn {key, valid?} ->
      cond do
        not Map.has_key?(payload, key) -> {:error, {:missing_key, key}}
        not valid?.(payload[key]) -> {:error, {:invalid_value, key}}
        true -> nil
      end
    end)
  end

  defp fetch_marker_target(%{"agent_id" => agent_id} = payload) when is_binary(agent_id) do
    id = payload["id"]

    cond do
      not AgentId.valid?(agent_id) -> {:error, :invalid_agent_id}
      not (is_binary(id) and id =~ ~r/\A[A-Za-z0-9_-]{22}\z/) -> {:error, :invalid_payload}
      true -> {:ok, agent_id, id}
    end
  end

  defp fetch_marker_target(_payload), do: {:error, :missing_agent_id}

  defp valid_instruction_text?(text) do
    is_binary(text) and byte_size(text) <= @max_instruction_bytes
  end

  # Reserved-command defensive reject (ADR-0036 F1, phase-17 17-4).
  # Old / external clients that never learned the `session_reset` control
  # can still send `/new`, `/clear` or `/reset` (the Claude Code CLI's aliases
  # of its own `/clear`) as normal text; loud-reject here so it never reaches
  # the wrapper as an instruction. The CLI runs a slash command from its first
  # whitespace-delimited token and treats the rest as arguments, so
  # `/reset now` starts a new session exactly like `/reset`: the first token
  # decides, arguments do not matter, and only a token that is not one of
  # these (`/resetx`) passes. The CLI's command lookup is case-sensitive, so
  # this is too. Its whitespace is the JavaScript `\s` set (which includes U+FEFF and
  # excludes U+0085), spelled out below rather than left to PCRE's `\s`.
  # Attachments do not exempt an instruction: the wrapper puts the text after
  # them and the CLI reads the last text block as the command.
  @reserved_session_commands ["/new", "/clear", "/reset"]
  defp reject_reserved_session_command(payload) do
    text = payload["text"]

    cond do
      not is_binary(text) ->
        :ok

      reserved_session_command_token?(text) ->
        {:error, :reserved_session_command}

      true ->
        :ok
    end
  end

  defp reserved_session_command_token?(text) do
    case Regex.run(
           ~r/^[\t-\r \x{00A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]*([^\t-\r \x{00A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]+)/u,
           text,
           capture: :all_but_first
         ) do
      [token] -> token in @reserved_session_commands
      _ -> false
    end
  end

  # ADR-0036 F6, phase-17 17-4: instruction / model / effort / permission
  # switches are refused while a reset is pending so a completing reset
  # cannot land on top of a mid-turn edit. The stamp of `last_dispatch`
  # inside `SessionResets.guard_instruction/1` also gates the reverse
  # race (a reset arriving right after we hand this instruction off).
  #
  # Viewer-side calls are no-ops: they would be rejected downstream by
  # `require_operator/1` inside relay/5, but that reject happens AFTER
  # the guard. Stamping `last_dispatch` here would let a viewer poison
  # the operator's dispatch-cooldown window and delay a legitimate
  # reset. Bounce viewers before the stamp so the cooldown only reflects
  # accepted operator dispatches.
  #
  # The role is the one the handler resolved live, NOT the connect-time
  # assign (ふじ must-fix B on issue #148): reading the snapshot here let
  # a demoted socket stamp the cooldown before its relay was refused, and
  # let a promoted one skip the guard the relay would then honour.
  #
  # A missing agent_id passes through; the normal `fetch_agent_id/1`
  # inside relay/5 surfaces the correct error.
  # admin is guarded too, not exempted: this is a RESTRICTION rather than
  # a capability, and an admin instruction landing mid-reset causes the
  # same inconsistency the guard exists to prevent (ADR-0050 D2 grants
  # admin full authority, not the right to bypass ordering guarantees).
  defp guard_against_reset_pending(role, %{"agent_id" => agent_id})
       when role in @operator_capable_roles and is_binary(agent_id),
       do: SessionResets.guard_instruction(agent_id)

  defp guard_against_reset_pending(_role, _payload), do: :ok

  defp fetch_reset_mode(%{"mode" => mode}) when mode in @session_reset_modes,
    do: {:ok, mode}

  defp fetch_reset_mode(_payload), do: {:error, :invalid_mode}

  defp begin_planned_reset(agent_id, request_id) do
    case PlannedDisconnects.begin(agent_id, request_id, :reset) do
      :ok ->
        :ok

      {:error, :agent_busy} = error ->
        # The reset lock owns request-id allocation, so its atomic acquire
        # necessarily precedes the cross-lifecycle intent CAS. A competing
        # command that won the latter race means this reset was never relayed;
        # cancel exactly its lock before returning the established
        # `agent_busy` lifecycle vocabulary.
        _ = SessionResets.cancel(agent_id, request_id)
        error
    end
  end

  defp begin_planned_switch(agent_id, request_id) do
    case PlannedDisconnects.begin(agent_id, request_id, :switch_session) do
      :ok ->
        try do
          :ok =
            AgentActivity.begin_transition(
              agent_id,
              request_id,
              :restore,
              DateTime.utc_now() |> DateTime.to_iso8601()
            )
        rescue
          exception ->
            _ = PeerConnectivity.abort_setup(agent_id, request_id)
            reraise exception, __STACKTRACE__
        catch
          kind, reason ->
            _ = PeerConnectivity.abort_setup(agent_id, request_id)
            :erlang.raise(kind, reason, __STACKTRACE__)
        end

      {:error, _reason} = error ->
        error
    end
  end

  # Latest envelope for the agent; the caller has already run
  # `fetch_agent_id/1` (known? check), so a missing entry is a race with
  # AgentStates and is surfaced as `unknown_agent` too.
  defp fetch_agent_envelope(agent_id) do
    case AgentStates.snapshot()[agent_id] do
      envelope when is_map(envelope) -> {:ok, envelope}
      _ -> {:error, :unknown_agent}
    end
  end

  # The envelope the checks of `set_permission` read. While the latest envelope
  # says nothing about the engine, they read what the agent's live permission
  # block reported (issue #1657). Such a request stays on that path: it is
  # admitted at its final check, or refused.
  defp fetch_permission_view(agent_id) do
    case AgentStates.permission_view(agent_id) do
      {envelope, nil} -> {:ok, envelope, nil}
      {envelope, ref} -> {:ok, envelope, {ref, PermissionRecovery.deadline()}}
      nil -> {:error, :unknown_agent}
    end
  end

  defp submit_permission(agent_id, engine, patch, actor, at, nil),
    do: PermissionSettings.submit_request(agent_id, engine, patch, actor, at)

  defp submit_permission(agent_id, engine, patch, actor, at, {ref, deadline}) do
    current? = &AgentStates.recovery_current?(agent_id, ref, &1)

    PermissionSettings.submit_admitted_request(agent_id, engine, patch, actor, at, fn ->
      PermissionRecovery.admitted?(deadline, current?)
    end)
  end

  defp fetch_kaoiro_state(%{"state" => state}) when is_binary(state),
    do: {:ok, state}

  # A wrapper envelope without a `state` field would be a malformed
  # server snapshot (state_change is protocol-required to have one).
  # Fail-closed to `agent_busy` so a reset never proceeds under an
  # unreadable posture.
  defp fetch_kaoiro_state(_envelope), do: {:error, :agent_busy}

  # ADR-0036 F5: capability=false OR advertisement invalid (supports=true
  # + missing/empty modes) OR the requested mode is not enumerated =
  # unsupported. The dashboard-side judge fails the same way, so the two
  # gates agree on when the command is disabled.
  defp require_reset_capability(envelope, mode) do
    caps = envelope |> Map.get("ext", %{}) |> Map.get("session_capabilities")

    with true <- is_map(caps),
         true <- Map.get(caps, "supports_session_reset") == true,
         modes when is_list(modes) and modes != [] <-
           Map.get(caps, "session_reset_modes"),
         true <- mode in modes do
      :ok
    else
      _ -> {:error, :unsupported_session_reset}
    end
  end

  # `set_permission`'s "agent identity/current connection" check
  # (protocol.md). A `disconnected` snapshot means the wrapper that would
  # receive the relay is gone — accepting and persisting a request nobody
  # is listening for would silently strand it until the next join's sync.
  # Busy states are explicitly ACCEPTED (protocol.md), so this checks only
  # the one disqualifying value, not an allow-list of the rest.
  defp require_agent_connected(%{"state" => "disconnected"}), do: {:error, :agent_unavailable}
  defp require_agent_connected(_envelope), do: :ok

  # A broadcast succeeds with no subscriber, so an instruction to an agent
  # that is down, or about to be cycled, would be acknowledged and lost
  # (issue #1593). The state is read first: a transition that begins after
  # that read is still caught by the intent check. A missing row means the
  # agent was deleted after `fetch_agent_id/1`.
  defp require_instruction_recipient(agent_id) do
    case AgentStates.get_envelope(agent_id) do
      %{"state" => state} when state != "disconnected" ->
        if PlannedDisconnects.active?(agent_id), do: {:error, :agent_unavailable}, else: :ok

      _ ->
        {:error, :agent_unavailable}
    end
  end

  # `set_permission`'s "current metadata readiness" + "capability" checks,
  # combined (protocol.md distinguishes them for validation ORDER, not
  # for which function computes them): before session_capabilities has
  # arrived at all on this connection, `permission_not_ready` — a
  # transient wait, not a fixed rejection. Once present,
  # `supports_permission_switch` absent/false is a fixed
  # `unsupported_permission_switch`, mirroring `require_reset_capability/2`'s
  # shape for the sibling session_reset capability.
  defp require_permission_switch_capability(envelope) do
    case envelope |> Map.get("ext", %{}) |> Map.get("session_capabilities") do
      caps when is_map(caps) ->
        if Map.get(caps, "supports_permission_switch") == true do
          :ok
        else
          {:error, :unsupported_permission_switch}
        end

      _absent ->
        {:error, :permission_not_ready}
    end
  end

  # `ext.engine` is required to route the request through
  # `PermissionSettings` (which resets control/next on an engine
  # mismatch) and to build the wrapper-bound relay. Its absence would
  # otherwise reach `PermissionSettings.submit_request/6`'s `is_binary`
  # guard as a crash rather than a graceful reject; folding it into the
  # same `permission_not_ready` bucket as the capability-metadata check
  # above is correct because both mean the same thing to the caller: this
  # connection has not yet reported enough about itself to accept a request.
  defp fetch_agent_engine(envelope) do
    case envelope |> Map.get("ext", %{}) |> Map.get("engine") do
      engine when is_binary(engine) and engine != "" -> {:ok, engine}
      _absent -> {:error, :permission_not_ready}
    end
  end

  # Server-derived, never a client claim (`PermissionAuditActor`,
  # protocol.md; issue #305 M1, director/クロエ ruling 2026-09-06).
  # Deliberately NOT `socket.assigns[:socket_id]` — this field's contract
  # is to carry the `Users` ledger's PRINCIPAL id, and `socket_id` is a
  # credential FINGERPRINT instead (issue #47's force-disconnect
  # target): a secret-derived correlation handle that docs/reference/security/authentication-authorization.md
  # and protocol.ts both require never reach a log line or wire payload.
  # Note this does NOT make holders of one SHARED token individually
  # distinguishable — `client_token_hash/1` is a pure function of the
  # token, so every holder of the same token still converges on the same
  # user_id under M1 too, exactly as it did before. What changes is only
  # that the value carried is a durable principal id, not a digest.
  #
  # Resolved lazily HERE (not at `ClientSocket.connect/3`) so the `Users`
  # `GenServer.call` — and, for a token, the fingerprint reverse-scan —
  # rides only an actual `set_permission` request, never every dashboard
  # connection including viewers who never need an actor at all.
  #
  # `socket.assigns[:credential]` is `re_resolvable/1`'s post-connect
  # form: `{:token_fingerprint, fp}` for a shared token (the raw token
  # itself was never retained), or `{:oauth, %{provider, uid}}` for an
  # OAuth identity (kept in full — not a secret). Both branches resolve
  # through the SAME `Users.get_or_create/4` source-key shape
  # `session_controller.ex`/`auth_controller.ex` use at HTTP login, so a
  # socket authenticated with the same credential converges on the same
  # user_id regardless of which path created it first. The OAuth branch's
  # `uid` fallback for `initial_display_name` only ever matters on a
  # first-ever sight of that source: `socket.assigns[:credential]` can
  # only ever BE `{:oauth, ...}` after `ClientSocket.connect/3`'s
  # `session_credential/1`/ticket path, both of which require having
  # already passed through `auth_controller.ex`'s own
  # `Users.get_or_create/4` call at login — so in practice this call
  # always finds the existing entry `get_or_create/4` returns unchanged.
  #
  # `{:error, :forbidden}` on an unresolvable fingerprint (token rotated
  # out of `:client_tokens` after this socket connected) mirrors the
  # outcome `current_role/1`'s own live re-resolution already produces
  # for that same event — this function fails closed on its own rather
  # than assuming that upstream check ran first.
  defp resolve_permission_actor(socket) do
    case socket.assigns[:credential] do
      {:token_fingerprint, fingerprint} ->
        case Auth.client_token_identity_by_fingerprint(fingerprint) do
          {:ok, hash, display_name} ->
            case Users.get_or_create({:token, hash}, "user", display_name) do
              {:ok, user} -> {:ok, %{"kind" => "user", "id" => user.id}}
              {:error, :unavailable} -> {:error, :persistence_failed}
            end

          {:error, _reason} ->
            {:error, :forbidden}
        end

      {:oauth, %{provider: provider, uid: uid}} ->
        case Users.get_or_create({:oauth, provider, uid}, "user", uid) do
          {:ok, user} -> {:ok, %{"kind" => "user", "id" => user.id}}
          {:error, :unavailable} -> {:error, :persistence_failed}
        end

      _other ->
        {:error, :forbidden}
    end
  end

  # `SetPermissionErrorReason` (protocol.md) is closed and does not
  # include `invalid_agent_id` / `missing_agent_id` — both collapse to
  # `invalid_payload` for this command's client-facing reason, while
  # every other reason (from `require_operator/4`, `guard_against_reset_pending/2`,
  # `PermissionSettings.submit_request/6`, and this module's own new
  # helpers above) already matches the closed set verbatim.
  defp permission_error_reason(reason) when reason in [:invalid_agent_id, :missing_agent_id],
    do: :invalid_payload

  defp permission_error_reason(reason), do: reason

  # `permission_requested`'s optional `previous` (protocol.md "Permission
  # lifecycle audit"): the most recent CONFIRMED observation before this
  # new request, resolved from the server's own accepted observations
  # (never a wrapper-supplied audit claim). Read immediately before
  # `PermissionSettings.submit_request/6` inside AgentAcceptance's
  # closure: that call advances `control` to the new pending revision,
  # so `effective` / `last_effective` must be captured from the entry as
  # it stood at the commit point.
  defp permission_previous_observation(agent_id) do
    case PermissionSettings.get(agent_id) do
      %{control: %{effective: effective}} when is_map(effective) -> effective
      %{control: %{last_effective: last_effective}} when is_map(last_effective) -> last_effective
      _ -> nil
    end
  end

  defp permission_requested_details(revision, requested, actor, previous) do
    %{
      "revision" => revision,
      "requested" =>
        %{
          "sandbox" => requested.sandbox,
          "network_access" => requested.network_access
        }
        |> maybe_put_approval(Map.get(requested, :approval)),
      "actor" => actor
    }
    |> maybe_put_permission_previous(previous)
  end

  defp maybe_put_permission_previous(details, nil), do: details

  defp maybe_put_permission_previous(details, previous),
    do: Map.put(details, "previous", previous)

  # phase-17 17-5 (must-1): the runner's rollback branch needs the
  # session_id that was current AT LOCK ACQUIRE TIME, not the one baked
  # into ParsedSpawn at spawn/switch. A long-lived agent whose session
  # was switched mid-run would otherwise roll back to a stale id.
  # `prev_sid` here is the AgentStates snapshot's session_id — read in
  # the same envelope that already fed require_reset_capability /
  # kaoiro_state, so it is the freshest value we can supply. When the
  # wrapper has not reported one yet (fresh spawn edge), the payload
  # simply omits the field and the runner has no rollback target.
  defp maybe_put_previous_session_id(payload, sid) when is_binary(sid),
    do: Map.put(payload, "previous_session_id", sid)

  defp maybe_put_previous_session_id(payload, _sid), do: payload

  defp started_payload(agent_id, mode, request_id, previous_session_id, origin) do
    # `previous_session_id` is optional in the protocol type — omit the
    # key entirely when nil so the wire payload matches
    # `SessionResetStarted { previous_session_id?: string }` instead of
    # sending `previous_session_id: null` (review advisory).
    %{
      "request_id" => request_id,
      "agent_id" => agent_id,
      "mode" => mode,
      "origin" => origin
    }
    |> maybe_put_previous_session_id(previous_session_id)
  end
end
