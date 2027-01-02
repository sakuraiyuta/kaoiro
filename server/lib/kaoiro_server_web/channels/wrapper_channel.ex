defmodule KaoiroServerWeb.WrapperChannel do
  @moduledoc """
  Ingests envelopes from one wrapper (topic `wrapper:<agent_id>`), stores
  the latest state, and fans them out to clients (`agents:lobby`). An
  envelope's `session_id` (once the wrapper reports one) also refreshes
  the agent's restart-surviving pointer (ADR-0014 F1, issue #49).

  Validation covers only the envelope v0 frame keys; per ADR-0010 the
  payload stays opaque to the server (agent-agnostic relay). Joins are
  gated by the per-agent_id token list (ADR-0011); on terminate the
  server derives a planned `reconnecting` or unexpected `disconnected`
  envelope (specs/protocol.md). An exact-token join after a planned cycle
  derives the ordinary `reconnected` inform. Server →
  wrapper pushes (`instruction` / `permission_decision`) arrive via
  Endpoint.broadcast on this topic and need no handler here.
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
  alias KaoiroServer.ConversationStates
  alias KaoiroServer.DeliveryStates
  alias KaoiroServer.DisconnectAttribution
  alias KaoiroServer.ExternalEngine
  alias KaoiroServer.IngressOrder
  alias KaoiroServer.OperatorQuestions
  alias KaoiroServer.PeerSessionResetReplyReasons
  alias KaoiroServer.PersonaAssets
  alias KaoiroServer.PlannedDisconnects
  alias KaoiroServer.Rooms
  alias KaoiroServer.SessionLifecycleEvents
  alias KaoiroServer.SessionPointers
  alias KaoiroServer.SessionResetRequestReplyReasons
  alias KaoiroServer.SessionResets
  alias KaoiroServer.SessionStarts
  alias KaoiroServer.StatusLineWire
  alias KaoiroServer.TaskStates
  alias KaoiroServer.TokenDenylist
  alias KaoiroServer.TransportLimits
  alias KaoiroServer.WrapperBuildInfos
  alias KaoiroServer.WorkStore
  alias KaoiroServerWeb.AgentId
  alias KaoiroServerWeb.DirectoryEligibility
  alias KaoiroServerWeb.PeerConnectivity
  alias KaoiroServerWeb.SheetAgentEvents
  alias KaoiroServerWeb.SynthEnvelope

  # Intercept the operator-initiated revoke broadcast (issue #72) so it
  # goes through `handle_out/3` (channel-local stop) instead of the
  # default noop-relay to the client. Without this intercept the
  # Broadcast would fan out to the wrapper's WS as an ordinary event
  # without ever closing the channel process — the whole point of the
  # broadcast is to force the drop.
  intercept(["revoked"])

  @frame_keys ~w(version agent_id ts type state)
  @inter_agent_kinds ~w(request response query inform propose accept reject escalate-to-user done)

  # Resource bound only; content/type refinement is Phase 1.5-4. Clients
  # must still treat all envelope strings as untrusted when rendering.
  @max_envelope_bytes 65_536
  @max_directory_model_bytes 256
  @session_reset_modes ["new", "clear"]

  # M1 round-3 fix (2026-08-09, ふじ round 3, issue #170): `task_id` on a
  # `task` envelope had no length cap of its own — only the WHOLE
  # envelope was bounded (`@max_envelope_bytes` above). Since task_id
  # doubles as a JSON *map key* on the outbound `TaskStates` snapshot
  # wire (`%{agent_id => %{task_id => envelope}}`), an individually-
  # small-but-unbounded-length task_id let a handful of ingress-cap-
  # compliant envelopes blow past the snapshot's own byte budget in ways
  # the budget's per-entry accounting had not measured (ふじ's own
  # measurement: 96 valid envelopes -> an 11.9MB actual snapshot).
  # `payload.agent_id` needs NO analogous cap here — it must equal the
  # topic-derived `agent_id` (the guard below), which
  # `KaoiroServerWeb.AgentId.valid?/1` (issue #61) already bounds to
  # 1..256 chars at JOIN time, so it inherits that bound for free.
  # `KaoiroServer.TaskStates.@max_task_snapshot_bytes`'s margin comment
  # cites BOTH this constant and `AgentId`'s pre-existing 256-char bound
  # for its per-agent outer-key-overhead arithmetic.
  @max_task_id_field_bytes 256

  # issue #178 / ADR-0049 F4: a tasklist is a bounded whole-list snapshot,
  # not an unbounded transcript. These ingress caps deliberately mirror the
  # wrapper-side normalizer; the server still verifies them because wrappers
  # are a trust boundary, and a bypass must not inflate TaskStates/snapshots.
  @max_tasklist_items 50
  @max_tasklist_item_text_bytes 256
  @max_tasklist_items_json_bytes 16_384

  # Bound on one `replay_ia` push (ADR-0051 D3-3). The final projection is
  # capped at 200 anyway (D6), so a larger batch could only ever be
  # discarded — refusing to walk it keeps a malformed / hostile sidecar
  # from costing an unbounded scan.
  @max_replay_ia_items 200

  # ADR-0015 stage 2: every wrapper -> server event is classified here
  # before its individual handler runs. A new handler cannot opt out of the
  # receiver rule by simply omitting a local warning call.
  @wrapper_event_policy %{
    "wrapper_build_info" => :versioned,
    "delivery_ack" => :versioned,
    "delivery_status_request" => :versioned,
    "delivery_resync" => :versioned,
    "delivery_stage" => :versioned,
    "yield_claim" => :versioned,
    "work_status_request" => :versioned,
    "work_check_request" => :versioned,
    "work_transfer_ack" => :versioned,
    "work_op_result_request" => :versioned,
    "disconnect_intent" => :versioned,
    "directory_request" => :versioned,
    "status_line_set" => :versioned,
    "sheet_target" => :versioned,
    "report_state" => :versioned,
    "put_panel" => :versioned,
    "operator_question_ask" => :versioned,
    "operator_question_revise" => :versioned,
    "operator_question_withdraw" => :versioned,
    "operator_question_read" => :versioned,
    "operator_question_claim" => :versioned,
    "operator_question_accepted" => :versioned,
    "action_marker_raise" => :versioned,
    "action_marker_withdraw" => :versioned,
    "status_line_get" => :versioned,
    "conversation_list_request" => :versioned,
    "conversation_close_request" => :versioned,
    "history_reset" => :versioned,
    "history_replay_complete" => :versioned,
    "replay_ia" => :versioned,
    "session_reset_request" => :versioned,
    "peer_session_reset_request" => :versioned,
    "session_lifecycle" => :versioned,
    "delivery_policy_applied" => :versioned,
    "envelope" => :envelope_frame
  }

  def wrapper_event_policy, do: @wrapper_event_policy

  @impl true
  def join("wrapper:" <> agent_id, params, socket) do
    transition_id =
      if Map.has_key?(params, "transition_id"),
        do: Map.get(params, "transition_id"),
        else: :absent

    with :ok <- validate_agent_id(agent_id),
         :ok <- Auth.authorize_wrapper(agent_id, socket.assigns[:wrapper_token]),
         {:ok, persona_id} <- fetch_persona_id(params),
         :ok <- authorize_persona(persona_id),
         :ok <- reject_if_connected(agent_id),
         {:ok, pointer} <- SessionPointers.fetch(agent_id),
         {:ok, generation} <- fetch_delivery_generation(params) do
      launch_engine = if pointer, do: pointer.engine
      external_engine = if ExternalEngine.external?(launch_engine), do: launch_engine
      _ = KaoiroServer.DeliveryPolicies.ensure(agent_id)
      {delivery, binding_token} = DeliveryStates.bind_resync(agent_id, generation, self())
      incarnation = DeliveryStates.incarnation(agent_id)

      modes =
        if(valid_delivery_modes?(params["inter_agent_delivery_modes"]),
          do: params["inter_agent_delivery_modes"]
        )

      operator_modes =
        if(valid_operator_input_modes?(params["operator_input_modes"]),
          do: params["operator_input_modes"]
        )

      :ok =
        WorkStore.register_delivery(
          agent_id,
          self(),
          modes,
          params["work_control"] == "v1",
          operator_modes,
          params["delivery_policy"] == "v1"
        )

      exchanges? =
        params["operator_questions"] == "v1" and params["operator_question_exchanges"] == "v1"

      registered =
        KaoiroServer.InterAgentReplyBasis.register(
          agent_id,
          self(),
          params["inter_agent_reply_basis"] == "v1",
          exchanges?,
          params["state_sheet"] == "v1"
        )

      sheets? = registered == :ok and params["state_sheet"] == "v1"
      panels? = sheets? and params["panels"] == "v1"
      catalog_v2? = panels? and params["panel_catalog"] == "v2"
      sheet_matter? = sheets? and params["sheet_matter"] == "v1"

      Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "delivery-policy")

      # Drop the raw token once verified so it cannot leak via crash
      # logs / socket inspection.
      send(self(), :after_join)

      # ADR-0051 D2: the join REPLY is the hydration handshake. There is no
      # dedicated S→W event because a reconnect is always a fresh join, so
      # the verdict always has a join to ride. Allocating the attempt here
      # (rather than in :after_join) keeps it inside the same message the
      # wrapper is already waiting on, so the wrapper never has to guess
      # whether a verdict is still coming.
      permission_sync_engine = fetch_permission_sync_engine(params)

      reply =
        %{
          "hydration" => hydration_verdict(agent_id),
          "action_marker" => "v1",
          "status_line" => "v1",
          "conversation_tools" => "v1",
          "delivery" => delivery,
          "delivery_resync" => "skip-v1"
        }
        |> maybe_put_optional_field(
          "inter_agent_reply_basis",
          if(params["inter_agent_reply_basis"] == "v1", do: "v1")
        )
        |> maybe_put_optional_field(
          "notice_attribution",
          if(params["notice_attribution"] == "v1", do: "v1")
        )
        |> maybe_put_optional_field(
          "delivery_policy",
          if(params["delivery_policy"] == "v1", do: "v1")
        )
        |> maybe_put_optional_field(
          "inter_agent_delivery_incarnation",
          incarnation
        )
        |> maybe_put_optional_field(
          "operator_questions",
          if(params["operator_questions"] == "v1", do: "v1")
        )
        |> maybe_put_optional_field("state_sheet", if(sheets?, do: "v1"))
        |> maybe_put_optional_field("panels", if(panels?, do: "v1"))
        |> maybe_put_optional_field("panel_catalog", if(catalog_v2?, do: "v2"))
        |> maybe_put_optional_field("sheet_matter", if(sheet_matter?, do: "v1"))
        |> maybe_put_optional_field("operator_question_exchanges", if(exchanges?, do: "v1"))
        |> maybe_put_optional_field(
          "work_control",
          if(params["work_control"] == "v1", do: "v1")
        )
        |> maybe_put_optional_field(
          "inter_agent_delivery_modes",
          if(valid_delivery_modes?(params["inter_agent_delivery_modes"]), do: "v1")
        )
        |> maybe_put_optional_field(
          "operator_input_modes",
          if(operator_modes != nil, do: "v1")
        )
        |> maybe_put_optional_field(
          "permission_sync",
          if(permission_sync_engine, do: true)
        )

      {:ok, reply,
       socket
       |> assign(:agent_id, agent_id)
       |> assign(:inter_agent_reply_basis, params["inter_agent_reply_basis"] == "v1")
       |> assign(:notice_attribution, params["notice_attribution"] == "v1")
       |> assign(:activity_replay_id, nil)
       |> assign(:delivery_generation, generation)
       |> assign(:delivery_incarnation, incarnation)
       |> assign(:delivery_binding_token, binding_token)
       |> assign(:state_sheet, sheets?)
       |> assign(:panels, panels?)
       |> assign(:catalog_v2, catalog_v2?)
       |> assign(:sheet_matter, sheet_matter?)
       |> assign(:operator_question_exchanges, exchanges?)
       |> assign(:operator_questions, params["operator_questions"] == "v1")
       |> assign(:work_control, params["work_control"] == "v1")
       |> assign(:work_done_waits, params["work_done_waits"] == "v1")
       |> assign(
         :delivery_modes,
         if(valid_delivery_modes?(params["inter_agent_delivery_modes"]),
           do: params["inter_agent_delivery_modes"]
         )
       )
       |> assign(:persona_id, persona_id)
       |> assign(:transition_id, transition_id)
       |> assign(:launch_engine, launch_engine)
       |> assign(:external_engine, external_engine)
       |> assign(:permission_sync_engine, permission_sync_engine)
       |> assign(:wrapper_token, nil)}
    else
      {:error, reason} -> {:error, %{reason: to_string(reason)}}
    end
  end

  # `transition_id` identifies a session transition, not a wrapper process:
  # runner crash relaunch intentionally reuses it.  The random generation is
  # therefore the only lifetime identity for #237's dispatch observation.
  defp fetch_delivery_generation(%{
         "inter_agent_delivery_ack" => "dispatch-v1",
         "delivery_resync" => "skip-v1",
         "delivery_generation" => generation
       })
       when is_binary(generation) and byte_size(generation) in 1..128,
       do: {:ok, generation}

  defp fetch_delivery_generation(_params), do: {:error, :unsupported_delivery_negotiation}

  defp question_request(socket, action, payload) do
    if socket.assigns[:operator_questions] do
      binding =
        {socket.assigns.agent_id, socket.assigns.delivery_generation, delivery_owner(socket),
         socket.assigns.delivery_incarnation}

      {:reply,
       KaoiroServerWeb.QuestionEvents.agent(
         binding,
         action,
         payload,
         socket.assigns.operator_question_exchanges
       ), socket}
    else
      {:reply, {:error, %{version: "0", reason: "questions_unavailable"}}, socket}
    end
  end

  # What this channel presents on every fenced ledger call: its pid and the
  # token its own bind minted. The token, not the pid, is what the ledger
  # can still verify after it restarted (issue #512).
  defp delivery_owner(socket), do: {self(), socket.assigns[:delivery_binding_token]}

  # `PermissionSyncJoinRequest` (issue #305, protocol.md "Persistence,
  # join synchronization, and resume"): a wrapper that supports the
  # permission_sync contract declares its engine here so the server can
  # reply `permission_sync: true` and later push the readiness-barrier
  # sync in `after_join_handshake/1`. An older wrapper that omits this
  # key gets neither — the negotiation itself is the compatibility gate,
  # not a capability the server assumes.
  defp fetch_permission_sync_engine(%{"permission_sync" => %{"engine" => engine}})
       when is_binary(engine) and engine != "" do
    engine
  end

  defp fetch_permission_sync_engine(_params), do: nil

  # Push the initial handshake state once the join completes:
  # - `persona_prompt`: the ready-to-inject personality + common footer
  #   (ADR-0029 F5, protocol.md「人格プロンプト配送」). The wrapper
  #   awaits this before opening its SDK session (fail-closed, F3).
  # - `set_permission_mode`: the persisted per-agent operator pick, when
  #   any (#58). Nothing pushed when no mode was persisted.
  #
  # Phoenix Channels require push/3 to run after the join reply; send/2 +
  # handle_info is the standard idiom.
  @impl true
  def handle_info(:after_join, socket) do
    # ふじ R1-race must-fix (2026-07-23, 3rd review): close the join
    # window between (1) Auth.authorize_wrapper's denylist check and
    # (4) Phoenix subscribing the channel to `wrapper:<agent_id>`. If
    # an operator's `delete_agent` / `revoke_wrapper_token` completes
    # inside 1-4, the `revoked` broadcast fires against a
    # still-unsubscribed channel process — `handle_out("revoked", …)`
    # is never invoked and the channel goes on to push persona_prompt,
    # re-seed AgentStates via the wrapper's first envelope, etc.
    # Re-checking the denylist HERE (after subscribe is guaranteed by
    # the fact that our :after_join self-message is being processed)
    # and stopping without side effects closes the window. Any revoke
    # that lands after this point is picked up by the existing
    # `intercept ["revoked"]` handler.
    if TokenDenylist.revoked?(socket.assigns.agent_id) do
      {:stop, :shutdown, socket}
    else
      case after_join_handshake(socket) do
        result when result in [:deleted, :duplicate_waiter] -> {:stop, :shutdown, socket}
        {:ok, socket} -> {:noreply, socket}
      end
    end
  end

  def handle_info({:sheet_timeout, id}, socket), do: SheetAgentEvents.finish(socket, id, :timeout)
  def handle_info({[:alias | id], _} = msg, socket), do: SheetAgentEvents.finish(socket, id, msg)

  def handle_info({:DOWN, id, :process, pid, _} = msg, socket) do
    case socket.assigns[:sheet_request] do
      {^id, ^pid, _, _, _} -> SheetAgentEvents.finish(socket, id, msg)
      _ -> {:noreply, socket}
    end
  end

  def handle_info({:operator_question_waiting, id, kind}, socket) do
    if socket.assigns[:operator_questions] && socket.assigns.agent_id == id &&
         (kind == :answer or socket.assigns.operator_question_exchanges),
       do: question_waiting(socket)

    {:noreply, socket}
  end

  def handle_info({:delivery_policy_refresh, id}, socket) do
    socket = if id == socket.assigns.agent_id, do: push_delivery_policy(socket), else: socket
    {:noreply, socket}
  end

  def handle_info({:peer_return_notices, {ts, [target | rest]}}, socket) do
    if PeerConnectivity.deliver_return_notice(socket.assigns.agent_id, ts, target) == :ok and
         rest != [] do
      # Give pushes already in this channel's mailbox a turn between recipients.
      send(self(), {:peer_return_notices, {ts, rest}})
    end

    {:noreply, socket}
  end

  defp question_waiting(socket),
    do: push(socket, "operator_question_waiting", %{"version" => "0"})

  defp push_delivery_policy(socket) do
    id = socket.assigns.agent_id
    state = KaoiroServer.DeliveryPolicyAdmission.refresh(id)

    case {state.row, state.owner} do
      {%{revision: revision, policy: policy}, %{owner: owner, support: true}}
      when owner == self() ->
        push(socket, "delivery_policy", %{
          "version" => "0",
          "revision" => revision,
          "policy" => Atom.to_string(policy)
        })

      _ ->
        :ok
    end

    assign(socket, :delivery_policy_view, state.view)
  end

  defp after_join_handshake(socket) do
    agent_id = socket.assigns.agent_id
    transition_id = socket.assigns.transition_id
    reset_id = KaoiroServer.SessionResets.pending_request_id(agent_id)

    # L2 order is intentionally pinned: confirm commits the existing reset
    # only after join-id CAS, then creates the Activity pending transaction,
    # then lets Activity decide activation/rebind using the same outcome.
    reset_result =
      KaoiroServer.SessionResets.confirm_connection(agent_id, nil, transition_id, SessionResets)

    if reset_result in [:deleted, :duplicate_waiter] do
      # Deletion released a deferred join. Rebinding here would recreate the
      # just-deleted Activity entry before the channel terminates. A duplicate
      # waiter is likewise rejected before it can steal owner generation or
      # receive a persona prompt.
      reset_result
    else
      if reset_result in [:matched, :legacy_absent] and is_binary(reset_id) do
        :ok =
          AgentActivity.begin_transition(
            agent_id,
            reset_id,
            :reset,
            DateTime.utc_now() |> DateTime.to_iso8601()
          )
      end

      _ =
        AgentActivity.activate_or_rebind(agent_id, self(), transition_id,
          reset_result: reset_result
        )

      case PersonaAssets.prompt(socket.assigns.persona_id) do
        prompt when is_binary(prompt) ->
          # ADR-0015 (issue #208): flat `version` frame key, like the
          # `display_name_sync` push below.
          push(socket, "persona_prompt", %{version: "0", prompt: prompt})

        nil ->
          # The join gate accepted this persona_id, but the pack has since
          # gone from the manifest (rebuild between join and after_join).
          # Fail closed by refusing the prompt — the wrapper's spawn
          # timeout will surface it.
          :ok
      end

      case socket.assigns[:launch_engine] == "claude-code" &&
             KaoiroServer.PermissionModes.get(socket.assigns.agent_id) do
        mode when is_binary(mode) ->
          # ADR-0015 (issue #208): flat `version` frame key. The live relay
          # of this same event (`agents_channel.ex`'s `relay/5`) stamps it
          # server-side too, so the wrapper sees the same shape from both
          # producers.
          push(socket, "set_permission_mode", %{version: "0", mode: mode})

        _ ->
          :ok
      end

      socket = push_delivery_policy(socket)
      push_permission_sync(socket, agent_id)

      push_display_name_sync(socket, agent_id)
      broadcast_delivery_status(agent_id)

      # ADR-0055 phase-33 Stage B (director裁定 2026-08-31): a reset-driven
      # rejoin (reset_result matched/legacy_absent) is recorded ONLY as
      # session_reset_completed, never also as reconnected — the same
      # `PeerConnectivity.confirm_connection` call underneath both would
      # otherwise double-count one physical rejoin as two timeline entries.
      if reset_result in [:matched, :legacy_absent] do
        _ = PeerConnectivity.confirm_connection(agent_id, transition_id)

        SessionLifecycleEvents.append(
          agent_id,
          "session_reset_completed",
          nil,
          DateTime.utc_now() |> DateTime.to_iso8601()
        )
      else
        case PeerConnectivity.confirm_connection(agent_id, transition_id) do
          :reconnected ->
            SessionLifecycleEvents.append(
              agent_id,
              "reconnected",
              nil,
              DateTime.utc_now() |> DateTime.to_iso8601()
            )

          _ ->
            :ok
        end
      end

      if socket.assigns[:operator_questions] do
        :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions:" <> agent_id)
        # Subscribe first so a save after the check still wakes this channel.
        OperatorQuestions.notify_if_kept(agent_id)
      end

      {:ok, socket}
    end
  end

  # issue #187 段階3 (D14 acceptance 1): pushes the AUTHORITATIVE current
  # display_name + revision from `AgentDirectory` every join (fresh
  # connect AND reconnect alike), unconditionally — not only when it
  # differs from what the wrapper last applied. This is what closes the
  # race a bare `join/3`-time read would leave open: reading
  # AgentDirectory inside `join/3` itself (BEFORE this channel process's
  # PubSub subscription to `wrapper:<agent_id>` is guaranteed live) could
  # miss a `rename_agent` broadcast that lands in the gap between the
  # read and the subscribe. Running from `handle_info(:after_join, ...)`
  # — the same idiom this module already uses for the
  # `TokenDenylist.revoked?/1` re-check above (ふじ R1-race must-fix,
  # 2026-07-23) — guarantees the subscription is live first, so a
  # `rename_agent` racing this push is either seen here (AgentDirectory
  # already reflects it) or arrives moments later as its own sync
  # broadcast; either way nothing is lost. The wrapper's own revision
  # check (issue #187 段階3, `AgentHost`/`CodexHost` `applyPersonaSync`/
  # `applyDisplayNameSync`) makes this push idempotent against a live
  # relay arriving in either order (D15) — sending it unconditionally on
  # every join is simpler and no less correct than tracking a
  # per-connection "did I already push this revision" flag server-side.
  #
  # issue #209 D22: the push is `display_name_sync` (`display_name` key),
  # the same event as the live relay in `agents_channel.ex`'s
  # `rename_agent` handler. `AgentDirectory.get/1`
  # never returns canonical persona data anymore (issue #209 D19) —
  # `display_name` is a pure instance-state field, no join against
  # `PersonaAssets` needed here.
  # `PermissionSyncMessage` (issue #305, protocol.md "Persistence, join
  # synchronization, and resume"). Sent ONLY when this join's `permission_sync`
  # negotiation was accepted (`socket.assigns.permission_sync_engine` set in
  # `join/3`) — an old wrapper that never asked must not receive an event it
  # was never told to expect. Sent unconditionally otherwise, `{control: nil,
  # next: nil}` included: the join reply already promised `permission_sync:
  # true`, and a supporting wrapper gates its first exec on this arriving at
  # all, not on its content (protocol.md: "Synchronization is a readiness
  # barrier, including the explicit empty response").
  #
  # An engine mismatch against the stored entry (agent_id reused under a
  # different engine) is treated the same as "no settings" — protocol.md:
  # "an engine change must not replay another engine's settings".
  defp push_permission_sync(socket, agent_id) do
    case socket.assigns[:permission_sync_engine] do
      engine when is_binary(engine) ->
        {control, next} =
          if socket.assigns[:external_engine],
            do: {nil, nil},
            else: permission_sync_view(agent_id, engine)

        push(socket, "permission_sync", %{version: "0", control: control, next: next})

      nil ->
        :ok
    end
  end

  defp permission_sync_view(agent_id, engine) do
    case KaoiroServer.PermissionSettings.get(agent_id) do
      %{engine: ^engine} = entry -> KaoiroServer.PermissionSettings.sync_view(entry)
      _no_entry_or_engine_mismatch -> {nil, nil}
    end
  end

  defp push_display_name_sync(socket, agent_id) do
    case AgentDirectory.get(agent_id) do
      %{display_name: display_name, revision: revision} ->
        # ADR-0015 (issue #187 段階3, ふじ MF-1 レビュー指摘): flat
        # version stamp, matching the live-relay push from
        # `agents_channel.ex`'s `rename_agent` handler.
        push(socket, "display_name_sync", %{
          "version" => "0",
          "display_name" => display_name,
          "revision" => revision
        })

      nil ->
        # No AgentDirectory entry. For a normally-spawned agent this
        # branch should be unreachable: `AgentDirectory.record/4` is now
        # a synchronous `GenServer.call` that `agents_channel.ex`'s spawn
        # handler commits strictly BEFORE broadcasting `spawn` to the
        # runner (issue #209 D22 corollary), so by the time the runner
        # can launch this wrapper process and it joins here, the entry
        # already exists. Kept as a defensive no-op rather than a crash
        # for any path this ordering guarantee does not cover. Nothing
        # to sync; the wrapper keeps whatever display_name it was
        # launched with, which is correct here since a not-yet-recorded
        # agent has never been renamed.
        :ok
    end
  end

  # Operator-initiated token revoke (issue #72): the AgentsChannel
  # `revoke_wrapper_token` handler broadcasts on this wrapper's topic to
  # force-drop a currently-connected wrapper (otherwise the denylist
  # only takes effect on the next join). The channel stops with a normal
  # `:shutdown`; `terminate/2` still runs and derives the usual
  # `disconnected` envelope, so the dashboard reflects the drop without
  # a special-case UI. Any subsequent reconnect fails at
  # `Auth.authorize_wrapper/2` because the denylist entry is now
  # persistent. The event is `intercept`ed at the top of the module so
  # this callback runs instead of the default noop-relay to the wrapper.
  @impl true
  def handle_out("revoked", _payload, socket) do
    {:stop, :shutdown, socket}
  end

  # ADR-0051 D2 verdict, shaped for the wire
  # (`{replay_required, replay_id?}`). `replay_id` is server-allocated so
  # the reset / `replay_ia` / complete triple and the server's own
  # in-flight record can never disagree about which attempt they belong
  # to — the ambiguity a wrapper-allocated id left open.
  defp hydration_verdict(agent_id) do
    case AgentStates.hydration_verdict(agent_id, self()) do
      {:required, replay_id} -> %{"replay_required" => true, "replay_id" => replay_id}
      :not_required -> %{"replay_required" => false}
    end
  end

  # persona_id rides join params (channel-level) rather than the socket
  # connect params (which only carry the auth token). Blank / missing is
  # an explicit reject — the wrapper MUST declare which persona it is
  # (ADR-0029 F3, protocol.md「人格プロンプト配送」).
  defp fetch_persona_id(params) do
    case params do
      %{"persona_id" => pid} when is_binary(pid) and pid != "" -> {:ok, pid}
      _ -> {:error, :missing_persona_id}
    end
  end

  # Enforce the「野良 persona 禁止」rule (ADR-0029 F3): the wrapper's
  # declared persona.id must be one server-side manifest knows (or the
  # reserved `default`). Also constrain the charset — the id rides the
  # sprite URL path.
  defp authorize_persona(persona_id) do
    cond do
      not AgentId.valid?(persona_id) -> {:error, :invalid_persona_id}
      PersonaAssets.known_persona?(persona_id) -> :ok
      true -> {:error, :unknown_persona}
    end
  end

  # Reject a second concurrent wrapper for an agent_id that already has a
  # live connection (ADR-0024 D5, reject-newcomer). The incumbent keeps the
  # slot, so a token-holding third party cannot adversarially evict a live
  # agent. A genuine reconnect is allowed once the old connection's terminate
  # has run (its owner pid is then dead); after an abrupt drop that is delayed
  # by the socket timeout window, during which the reconnect retries.
  defp reject_if_connected(agent_id) do
    if AgentStates.connected?(agent_id), do: {:error, :already_connected}, else: :ok
  end

  # Enforce the protocol.md agent_id charset at the join boundary (issue
  # #61). Checked before auth: the charset is public, so an early reject
  # leaks nothing a client cannot already derive.
  defp validate_agent_id(agent_id) do
    if AgentId.valid?(agent_id), do: :ok, else: {:error, :invalid_agent_id}
  end

  # ADR-0015 stage 2's only inbound funnel (issue #260 MF-2).
  @impl true
  def handle_in(event, payload, socket) do
    case Map.get(@wrapper_event_policy, event, :unknown) do
      :versioned -> warn_on_wrapper_version_mismatch(payload, event)
      :envelope_frame -> warn_on_envelope_version_mismatch(payload, event)
      :unknown -> :ok
    end

    handle_wrapper_in(event, payload, socket)
  end

  defp handle_wrapper_in("delivery_policy_applied", payload, socket) do
    id = socket.assigns.agent_id

    with %{"version" => "0", "revision" => revision} when map_size(payload) == 2 <- payload,
         true <- KaoiroServer.DeliveryPolicies.State.revision?(revision),
         {:ok, %{revision: ^revision}} <- KaoiroServer.DeliveryPolicies.get(id),
         :ok <- WorkStore.acknowledge_policy(id, self(), revision) do
      state = KaoiroServer.DeliveryPolicyAdmission.refresh(id)
      {:reply, :ok, assign(socket, :delivery_policy_view, state.view)}
    else
      _ -> {:reply, {:error, %{reason: "policy_unconfirmed"}}, socket}
    end
  end

  defp handle_wrapper_in("envelope", envelope, socket) do
    agent_id = socket.assigns.agent_id

    # `disconnect` is attribution the server observes at socket termination;
    # a wrapper-supplied copy would cross the directory as that observation.
    envelope =
      case envelope do
        %{"ext" => ext} when is_map(ext) ->
          Map.put(envelope, "ext", Map.drop(ext, ["delivery_policy", "disconnect"]))

        _ ->
          envelope
      end

    {envelope, dropped_model?} = drop_oversized_directory_model(envelope)

    if dropped_model? do
      Logger.warning("directory model dropped for #{agent_id}: exceeds 256 bytes")
    end

    named = AgentStates.named_keys(envelope)

    with :ok <- validate(envelope, agent_id),
         {:ok, envelope} <- normalize_launch_control(envelope, socket),
         envelope = ExternalEngine.project_envelope(envelope, socket.assigns[:external_engine]),
         {:ok, inter_agent} <-
           preflight_inter_agent(
             envelope,
             agent_id,
             socket.assigns[:inter_agent_reply_basis],
             socket.assigns[:work_control],
             socket.assigns[:delivery_modes],
             socket.assigns[:work_done_waits]
           ) do
      # ふじ 検収 2 fix-round M2 (2026-07-23): advance boundary BEFORE
      # any ingress stamp is allocated. Pre-M2 this ran after store, so
      # if the first envelope of a new session was an inter_agent_message
      # its IA order was allocated first and the boundary allocated a
      # strictly larger order — the very current-session IA was then
      # filtered out on reload. Running maybe_advance first flips the
      # ordering so any IA stamped by this envelope gets a post-boundary
      # order.
      #
      # Also handles Codex lazy 采番 adopt: an envelope whose
      # session_id matches an already-boundary'd sid (Trigger 1 stored
      # nil, now filled) patches the boundary's sid so future retries
      # are transition-idempotent.
      maybe_advance_session_boundary(envelope, agent_id)

      # This timestamp belongs to the accepting WrapperChannel, not the
      # activity GenServer: a delayed cast must not make last_activity_at
      # look newer than the envelope the server actually accepted.
      received_at = DateTime.utc_now() |> DateTime.to_iso8601()

      case {inter_agent, envelope} do
        {{:accept, to, escalate, reservation, work_result, authority, entry_ref}, _} ->
          accept_inter_agent(
            envelope,
            agent_id,
            to,
            escalate,
            reservation,
            work_result,
            authority,
            entry_ref,
            received_at,
            socket
          )

        {:not_inter_agent,
         %{
           "type" => "task",
           "payload" => %{"task_id" => "tasklist", "task_type" => "tasklist"}
         }} ->
          record_session_identity(envelope)
          maybe_patch_boundary_to_session_id(envelope, agent_id)
          {:reply, :ok, socket}

        {:not_inter_agent, _} ->
          store_and_broadcast(envelope, named, agent_id, received_at, socket)
      end
    else
      {:error, %{reason: _} = details} ->
        {:reply, {:error, details}, socket}

      {:error, {:work_capacity, capacity}} ->
        {:reply, {:error, %{reason: "work_capacity", details: %{capacity: capacity}}}, socket}

      {:error, {:disconnected, disconnect}} ->
        {:reply, {:error, %{reason: "disconnected", disconnect: disconnect}}, socket}

      {:error, reason} when is_atom(reason) ->
        {:reply, {:error, %{reason: to_string(reason)}}, socket}

      {:error, reason} ->
        {:reply, {:error, %{reason: reason}}, socket}
    end
  end

  defp handle_wrapper_in("directory_request", %{"scope" => "self"}, socket) do
    id = socket.assigns.agent_id

    case read_directory_stores(fn -> {AgentStates.get_envelope(id), AgentDirectory.get(id)} end) do
      {:ok, {envelope, entry}} ->
        name = directory_display_name(envelope || %{}, entry)

        identity =
          %{"agent_id" => id}
          |> maybe_put_directory_field("display_name", name)
          |> put_room(Rooms.snapshot())

        reply = %{"self" => identity}

        if TransportLimits.reply_frame_fits?("wrapper:#{id}", reply) do
          {:reply, {:ok, reply}, socket}
        else
          {:reply, {:error, %{reason: "self_identity_too_large"}}, socket}
        end

      :unavailable ->
        {:reply, {:error, %{reason: "directory_unavailable"}}, socket}
    end
  end

  defp handle_wrapper_in("directory_request", %{"scope" => _}, socket) do
    {:reply, {:error, %{reason: "unsupported_scope"}}, socket}
  end

  # Peer directory request (docs/reference/inter-agent/directory.md).
  # The wrapper's `mcp__kaoiro__list_agents` tool calls this to resolve
  # persona names → agent_ids before send_to_agent. Reply carries every
  # currently-known agent; the requester's own row only when it asks with
  # `include_self: true`, marked `self: true` (issue #1440). Phase-8's
  # name-resolution minimum was deliberately widened by #99: engine / model /
  # effort are peer-visible execution traits for delegation. Operator-grade
  # ext (ADR-0021 F6-4) stays out.
  #
  # issue #259: also merges AgentDirectory (DETS-persisted, ADR-0030)
  # entries that have no live AgentStates envelope — the "落ちた peer"
  # case a server restart or AgentStates cleanup (issue #14) leaves behind.
  # Merged in-line (not a separate array) so persona-name resolution stays
  # one flow for send_to_agent. AgentStates wins on a duplicate agent_id
  # (S9); the requester is handled once, after the merge.
  defp handle_wrapper_in("directory_request", payload, socket) do
    self_id = socket.assigns.agent_id
    include_self? = match?(%{"include_self" => true}, payload)

    case read_directory_stores(fn ->
           # Read states first to reduce cross-generation snapshot mismatches.
           states = AgentStates.directory_snapshot(self_id, self())
           activities = AgentActivity.snapshot()

           %{
             activities: activities,
             peer_index: ConversationStates.peer_index(),
             deliveries: DeliveryStates.wire_projection(),
             states: states,
             parents: TaskStates.running_subagent_parents(),
             directory: AgentDirectory.all(),
             build_infos: WrapperBuildInfos.snapshot(),
             reply_modes: KaoiroServer.InterAgentReplyBasis.snapshot(),
             delivery_modes: WorkStore.modes_snapshot(),
             status_lines: AgentStatusLines.heads(),
             rooms: Rooms.snapshot(),
             users: directory_users()
           }
         end) do
      {:ok, reads} -> directory_reply(socket, self_id, include_self?, reads)
      :unavailable -> {:reply, {:error, %{reason: "directory_unavailable"}}, socket}
    end
  end

  defp handle_wrapper_in("sheet_target", payload, socket),
    do: SheetAgentEvents.request(socket, delivery_owner(socket), :read, payload)

  defp handle_wrapper_in("put_panel", payload, socket),
    do: SheetAgentEvents.request(socket, delivery_owner(socket), :panel, payload)

  defp handle_wrapper_in("report_state", payload, socket),
    do: SheetAgentEvents.request(socket, delivery_owner(socket), :write, payload)

  defp handle_wrapper_in("operator_question_ask", payload, socket),
    do: question_request(socket, :ask, payload)

  defp handle_wrapper_in("operator_question_revise", payload, socket),
    do: question_request(socket, :revise, payload)

  defp handle_wrapper_in("operator_question_withdraw", payload, socket),
    do: question_request(socket, :withdraw, payload)

  defp handle_wrapper_in("operator_question_read", payload, socket),
    do: question_request(socket, :read, payload)

  defp handle_wrapper_in("operator_question_claim", payload, socket),
    do: question_request(socket, :claim, payload)

  defp handle_wrapper_in("operator_question_accepted", payload, socket),
    do: question_request(socket, :accepted, payload)

  defp handle_wrapper_in("action_marker_raise", payload, socket) do
    marker_reply(payload, "reason", socket, &AgentStates.raise_action_marker/2)
  end

  defp handle_wrapper_in("action_marker_withdraw", payload, socket) do
    marker_reply(payload, "id", socket, &AgentStates.withdraw_action_marker/2)
  end

  defp handle_wrapper_in("conversation_list_request", request, socket) do
    agent_id = socket.assigns.agent_id

    with {:ok, include_closed?} <- conversation_list_input(request),
         true <- TokenDenylist.not_revoked?(agent_id) do
      rows = ConversationStates.list_for_participant(agent_id, include_closed?)
      empty = %{"conversations" => [], "conversations_incomplete" => true}
      budget = TransportLimits.reply_payload_budget(socket.topic, empty)
      kept = TransportLimits.bounded_list(rows, budget)

      reply = %{"conversations" => kept}

      reply =
        if length(kept) < length(rows),
          do: Map.put(reply, "conversations_incomplete", true),
          else: reply

      {:reply, {:ok, reply}, socket}
    else
      false -> {:reply, {:error, %{reason: "stale_channel"}}, socket}
      :invalid -> {:reply, {:error, %{reason: "invalid_payload"}}, socket}
    end
  end

  defp handle_wrapper_in(
         "conversation_close_request",
         %{"version" => "0", "conversation_id" => cid} = request,
         socket
       )
       when map_size(request) == 2 and is_binary(cid) and cid != "" do
    id = socket.assigns.agent_id

    binding =
      {id, socket.assigns.delivery_generation, delivery_owner(socket),
       socket.assigns.delivery_incarnation}

    with true <- TokenDenylist.not_revoked?(id),
         {:ok, snapshot, slots} <- ConversationStates.prepare_peer_close(cid, id),
         :ok <- DeliveryStates.confirm_conversation_handoffs(binding, cid, slots),
         {:ok, participants} <- ConversationStates.commit_peer_close(cid, id, snapshot) do
      SynthEnvelope.deliver_conversation_closed(cid, participants, :peer_closed)
      {:reply, {:ok, %{"status" => "closed", "conversation_id" => cid}}, socket}
    else
      false -> {:reply, {:error, %{reason: "stale_channel"}}, socket}
      {:error, reason} -> {:reply, {:error, %{reason: to_string(reason)}}, socket}
    end
  end

  defp handle_wrapper_in("conversation_close_request", _request, socket),
    do: {:reply, {:error, %{reason: "invalid_payload"}}, socket}

  # The agent ID comes from the socket so only the owner can set this line.
  defp handle_wrapper_in("status_line_set", payload, socket) do
    text = if is_map(payload), do: Map.get(payload, "text")

    case AgentStatusLines.put(socket.assigns.agent_id, text) do
      {:ok, %{status: :clear}} ->
        {:reply, {:ok, %{"status_line" => nil}}, socket}

      {:ok, %{status: :set} = result} ->
        status_line = %{
          "bytes" => result.bytes,
          "truncated" => result.truncated,
          "updated_at" => result.updated_at
        }

        {:reply, {:ok, %{"status_line" => status_line}}, socket}

      {:error, {:status_line_too_large, bytes}} ->
        reply = %{
          reason: "status_line_too_large",
          max_bytes: AgentStatusLines.max_bytes(),
          bytes: bytes
        }

        {:reply, {:error, reply}, socket}

      {:error, reason} when is_atom(reason) ->
        {:reply, {:error, %{reason: Atom.to_string(reason)}}, socket}
    end
  end

  # A peer's full-text read of another agent's latest line (`read_status_line`).
  # Order matters: the id format, then who may be read (the same rule as
  # `directory_request`, answering `unknown_agent` for a hidden id and a
  # nonexistent one alike), and only then the store, which refuses while dirty.
  defp handle_wrapper_in("status_line_get", payload, socket) do
    with {:ok, id} <- fetch_status_line_agent_id(payload),
         :ok <- require_readable_status_line(id),
         {:ok, row} <- AgentStatusLines.latest(id) do
      {:reply, {:ok, StatusLineWire.get_reply(id, row)}, socket}
    else
      {:error, reason} when is_atom(reason) ->
        {:reply, {:error, %{reason: Atom.to_string(reason)}}, socket}
    end
  end

  defp handle_wrapper_in(
         "delivery_status_request",
         %{"conversation_id" => cid, "turn_number" => turn},
         socket
       )
       when is_binary(cid) and is_integer(turn) do
    sender = socket.assigns.agent_id

    case DeliveryStates.message_status(sender, cid, turn) do
      {:ok, result} -> {:reply, {:ok, %{"delivery_status" => result}}, socket}
      {:error, reason} -> {:reply, {:error, %{reason: to_string(reason)}}, socket}
    end
  end

  defp handle_wrapper_in("delivery_status_request", _payload, socket) do
    reply =
      %{}
      |> maybe_put_optional_field("delivery", DeliveryStates.get(socket.assigns.agent_id))

    {:reply, {:ok, reply}, socket}
  end

  defp handle_wrapper_in("delivery_stage", %{"generation" => generation} = payload, socket) do
    if socket.assigns[:delivery_modes] && socket.assigns.delivery_modes["stage_reports"] do
      case DeliveryStates.report_stage(
             socket.assigns.agent_id,
             generation,
             delivery_owner(socket),
             payload
           ) do
        :ok -> {:reply, :ok, socket}
        {:error, reason} -> {:reply, {:error, %{reason: to_string(reason)}}, socket}
      end
    else
      {:reply, {:error, %{reason: "invalid_delivery_stage"}}, socket}
    end
  end

  defp handle_wrapper_in("delivery_stage", _, socket),
    do: {:reply, {:error, %{reason: "invalid_delivery_stage"}}, socket}

  defp handle_wrapper_in("work_status_request", payload, socket) do
    with :ok <- require_work_control(socket),
         true <- is_map(payload) || {:error, :invalid_payload},
         {:ok, result} <- WorkStore.status(work_principal(socket), payload["work_id"]) do
      {:reply, {:ok, result}, socket}
    else
      {:error, reason} -> {:reply, {:error, %{reason: to_string(reason)}}, socket}
    end
  end

  defp handle_wrapper_in("work_check_request", _payload, socket) do
    {:reply, {:error, %{reason: "unsupported_work_operation"}}, socket}
  end

  defp handle_wrapper_in("work_transfer_ack", _payload, socket) do
    {:reply, {:error, %{reason: "unsupported_work_operation"}}, socket}
  end

  defp handle_wrapper_in("work_op_result_request", %{"operation_id" => operation_id}, socket)
       when is_binary(operation_id) do
    with :ok <- require_work_control(socket),
         {:ok, receipt} <- WorkStore.op_result(work_principal(socket), operation_id) do
      {:reply, {:ok, %{"receipt" => receipt}}, socket}
    else
      {:error, reason} when reason in [:unknown_operation, :operation_id_expired] ->
        {:reply, {:ok, %{"error" => to_string(reason)}}, socket}

      {:error, reason} ->
        {:reply, {:error, %{reason: to_string(reason)}}, socket}
    end
  end

  defp handle_wrapper_in("work_op_result_request", _payload, socket),
    do: {:reply, {:error, %{reason: "invalid_payload"}}, socket}

  defp handle_wrapper_in(
         "yield_claim",
         %{"generation" => generation, "incarnation" => incarnation} = request,
         socket
       ) do
    owner? =
      DeliveryStates.owns_delivery?(
        socket.assigns.agent_id,
        generation,
        delivery_owner(socket),
        incarnation
      )

    pair? =
      case DeliveryStates.message_status(nil, request["conversation_id"], request["turn_number"]) do
        {:ok, %{recipient: recipient, generation: ^generation}} ->
          recipient == socket.assigns.agent_id

        _ ->
          false
      end

    result =
      if owner? and pair?,
        do: WorkStore.claim(work_principal(socket), request),
        else: {:ok, %{granted: false, reason: :stale_channel}}

    case result do
      {:ok, decision} -> {:reply, {:ok, decision}, socket}
      {:error, reason} -> {:reply, {:error, %{reason: to_string(reason)}}, socket}
    end
  end

  defp handle_wrapper_in("yield_claim", _payload, socket),
    do: {:reply, {:ok, %{granted: false, reason: :stale_channel}}, socket}

  defp handle_wrapper_in("disconnect_intent", %{"reason" => reason}, socket)
       when reason in ["stop", "quota_exhausted", "crash"] do
    case AgentStates.record_disconnect_intent(
           socket.assigns.agent_id,
           "agent_self",
           reason,
           owner: self()
         ) do
      :ok -> {:reply, :ok, socket}
      {:error, error} -> {:reply, {:error, %{reason: to_string(error)}}, socket}
    end
  end

  defp handle_wrapper_in("disconnect_intent", _payload, socket),
    do: {:reply, {:error, %{reason: "invalid_disconnect_intent"}}, socket}

  defp handle_wrapper_in("delivery_ack", %{"delivery_seq" => seq}, socket)
       when is_integer(seq) and seq > 0 do
    status =
      DeliveryStates.acknowledge(
        socket.assigns.agent_id,
        socket.assigns.delivery_generation,
        delivery_owner(socket),
        seq
      )

    case status do
      {:error, reason} ->
        {:reply, {:error, %{reason: to_string(reason)}}, socket}

      _ ->
        broadcast_delivery_status(socket.assigns.agent_id)
        {:reply, {:ok, %{"delivery" => status}}, socket}
    end
  end

  defp handle_wrapper_in(
         "delivery_resync",
         %{
           "generation" => generation,
           "request_id" => request_id,
           "cutoff" => cutoff,
           "missing_ranges" => ranges
         } = payload,
         socket
       )
       when is_binary(request_id) and byte_size(request_id) in 1..128 do
    result =
      case payload["reason"] do
        nil ->
          DeliveryStates.resync(
            socket.assigns.agent_id,
            generation,
            delivery_owner(socket),
            cutoff,
            ranges
          )

        "interrupted" ->
          DeliveryStates.retire(
            socket.assigns.agent_id,
            generation,
            delivery_owner(socket),
            cutoff,
            ranges
          )

        _ ->
          {:error, :invalid_delivery_resync}
      end

    case result do
      {:ok, status} ->
        broadcast_delivery_status(socket.assigns.agent_id)

        {:reply,
         {:ok, %{"request_id" => request_id, "delivery" => status, "skipped_ranges" => ranges}},
         socket}

      {:error, reason} ->
        {:reply, {:error, %{reason: to_string(reason)}}, socket}
    end
  end

  defp handle_wrapper_in("delivery_resync", _, socket),
    do: {:reply, {:error, %{reason: "invalid_delivery_resync"}}, socket}

  defp handle_wrapper_in("delivery_ack", _payload, socket) do
    {:reply, :ok, socket}
  end

  defp handle_wrapper_in("wrapper_build_info", payload, socket) do
    case WrapperBuildInfos.canonical_info(payload) do
      {:ok, info} ->
        case WrapperBuildInfos.put(socket.assigns.agent_id, info, self()) do
          :ok ->
            KaoiroServerWeb.Endpoint.broadcast(
              "agents:lobby",
              "wrapper_build_info",
              Map.put(info, "agent_id", socket.assigns.agent_id)
            )

          {:error, reason} ->
            Logger.warning(
              "wrapper_build_info rejected for #{socket.assigns.agent_id}: #{reason}"
            )
        end

      {:error, reason} when is_map(payload) and is_map_key(payload, "build_version") ->
        Logger.warning("wrapper_build_info rejected for #{socket.assigns.agent_id}: #{reason}")

      {:error, _reason} ->
        :ok
    end

    {:reply, :ok, socket}
  end

  # issue #305 S1: cross-check a wrapper-reported permission_applied/
  # failed's revision against PermissionSettings' own allocation ledger
  # BEFORE it ever enters the audit trail — the SAME "a revision the
  # server never allocated is not actionable" rule
  # `PermissionSettings.merge_observation/4` already applies to live
  # state (`KaoiroServer.PermissionSettings.known_revision?/3`). A
  # malformed/missing revision is NOT pre-filtered here: it falls
  # through to `record_permission_event/5`'s own shape validation, which
  # rejects it with an accurate log message rather than this one's
  # ledger-specific wording.
  #
  # issue #305 M6 (ふじ round 1): `trigger` never applies to a permission
  # event (protocol.md: "trigger remains exclusive to compact_boundary —
  # absent/null for permission events" — BOTH absent and explicit `null`
  # are legitimate, so a plain `Map.get/2` treats them alike). A non-null
  # value is rejected as a WHOLE event rather than silently repaired to
  # nil, since a wrapper that stamps one is not producing the shape this
  # audit trail expects and should get no signal it was accepted —
  # matching how a wrapper-produced `permission_requested` is rejected
  # outright rather than repaired.
  defp handle_wrapper_in(
         "session_lifecycle",
         %{"kind" => kind, "at" => at} = payload,
         socket
       )
       when kind in ["permission_applied", "permission_failed"] and is_binary(at) do
    agent_id = socket.assigns.agent_id
    engine = socket.assigns[:permission_sync_engine]

    cond do
      socket.assigns[:external_engine] ->
        :ok

      # issue #359 M1: a permission_applied observation may omit turn_id ONLY for
      # an advisory engine with no per-turn identity (Antigravity, its negotiated
      # permission_sync engine). Reject the omission from any other engine's
      # wrapper so the audit contract is not weakened; the sanitizer itself
      # accepts turn_id-optional, because it also handles a server-derived
      # `previous` observation and boot-load re-validation, where the engine is
      # not in hand. This is the one place the "antigravity" engine name gates
      # the relaxation.
      kind == "permission_applied" and engine != "antigravity" and
          permission_observation_missing_turn_id?(Map.get(payload, "details")) ->
        Logger.warning(
          "session_lifecycle: permission_applied observation omits turn_id but " <>
            "engine #{inspect(engine)} is not an advisory engine that may omit it " <>
            "(issue #359 M1); dropped (agent_id=#{agent_id})"
        )

      true ->
        case Map.get(payload, "trigger") do
          nil ->
            details = resolve_permission_previous(agent_id, Map.get(payload, "details"))

            case details do
              %{"revision" => revision} when is_integer(revision) and revision >= 0 ->
                if KaoiroServer.PermissionSettings.known_revision?(agent_id, revision) do
                  SessionLifecycleEvents.record_permission_event(agent_id, kind, at, details)
                else
                  Logger.warning(
                    "session_lifecycle: #{kind} revision #{revision} exceeds the known " <>
                      "allocation ledger, dropped (agent_id=#{agent_id})"
                  )
                end

              _malformed ->
                SessionLifecycleEvents.record_permission_event(agent_id, kind, at, details)
            end

          trigger ->
            Logger.warning(
              "session_lifecycle: #{kind} carries a non-null trigger " <>
                "(#{inspect(trigger)}); dropped (agent_id=#{agent_id})"
            )
        end
    end

    {:reply, :ok, socket}
  end

  # ADR-0055 phase-33 Stage B: recording only, no reply payload and no
  # peer notification (matching delivery_ack's fire-and-forget shape —
  # the wrapper never attaches a receiver). A malformed/missing `kind` or
  # `at` is a no-op rather than a channel crash. Besides the wrapper-kind
  # check below, this clause only checks the wire SHAPE (both fields
  # present and binary) — the protocol.md value vocabulary (closed
  # kind/trigger sets, ISO-8601 `at`) is enforced once, centrally, by
  # `SessionLifecycleEvents.append/5` (ふじ Stage B round 1 must-fix B3).
  #
  # `append/5` cannot tell a wrapper call from a server one, so a kind the
  # wrapper may not produce (`permission_requested` and every server-merged
  # kind) would otherwise land in the operator's timeline as if the server
  # had recorded it. Such a kind is logged and dropped whatever its `at`,
  # not answered with an error — a compromised/buggy wrapper gets no
  # signal about which detail rejected it.
  #
  # `trigger` is passed through RAW, not sanitized here (ふじ Stage B
  # round 2 must-fix B3-残り, 2026-08-31): `Map.get/2` already collapses
  # both "key absent" and an explicit JSON `null` to `nil`, which
  # `append/5` already treats as valid (no trigger). A wire value of the
  # WRONG type (e.g. a JSON number) must reach `append/5` unchanged and be
  # rejected as a whole event there — sanitizing it to `nil` here first
  # would store it as a legitimate-looking "no trigger" event instead of
  # dropping it.
  defp handle_wrapper_in("session_lifecycle", %{"kind" => kind} = payload, socket)
       when is_binary(kind) do
    agent_id = socket.assigns.agent_id
    at = Map.get(payload, "at")

    cond do
      not SessionLifecycleEvents.wrapper_kind?(kind) ->
        Logger.warning(
          "session_lifecycle: wrapper-produced #{inspect(kind)} rejected " <>
            "(not a wrapper kind), agent_id=#{agent_id}"
        )

      is_binary(at) ->
        SessionLifecycleEvents.append(agent_id, kind, Map.get(payload, "trigger"), at)

      true ->
        :ok
    end

    {:reply, :ok, socket}
  end

  defp handle_wrapper_in("session_lifecycle", _payload, socket) do
    {:reply, :ok, socket}
  end

  # Resume history reconstruction (ADR-0014 phase-2, issue #50): the wrapper
  # is about to replay its JSONL-derived transcript as `log` envelopes, so it
  # first asks the server to drop the agent's current ring buffer (overwrite,
  # not append — a server that survived the crash still holds the same
  # session's pre-crash lines). Broadcast `history_reset` so every connected
  # operator clears its transcript before the replayed lines arrive
  # (operator-only gate in AgentsChannel). replay_id pairs this reset with
  # `history_replay_complete`, the deterministic boundary after the final
  # reconstructed JSONL row. `:noop` (no state entry yet) is still acked —
  # the wrapper did nothing wrong.
  defp handle_wrapper_in("history_reset", payload, socket) do
    agent_id = socket.assigns.agent_id
    replay_id = if is_map(payload), do: Map.get(payload, "replay_id"), else: nil

    # Channel-local ownership prevents an abandoned or stale connection from
    # suppressing live results on its replacement. Every new reset supersedes
    # the previous token; only its matching completion can close the window.
    socket =
      if is_binary(replay_id) and replay_id != "",
        do: assign(socket, :activity_replay_id, replay_id),
        else: socket

    case AgentStates.reset_history(agent_id) do
      :ok ->
        # ADR-0051 D3-3: IA is re-projected from the wrapper's sidecar via
        # `replay_ia` inside this same replay window, so preserving the
        # old copies would double every restored bubble. The field is kept
        # on the wire and sent explicitly as `false` because an OLD
        # dashboard reads an ABSENT `preserve_inter_agent` as `true` —
        # dropping it would leave stale IA on those tabs. Physically
        # removing the field is a later step, after old tabs are gone.
        reset_payload = %{
          "agent_id" => agent_id,
          "preserve_inter_agent" => false
        }

        reset_payload =
          if is_binary(replay_id) and replay_id != "" do
            Map.put(reset_payload, "replay_id", replay_id)
          else
            reset_payload
          end

        KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "history_reset", reset_payload)

        {:reply, :ok, socket}

      :noop ->
        {:reply, :ok, socket}
    end
  end

  # Explicitly closes a reset/replay window. Reconstructed log envelopes use
  # the ordinary `envelope` route, so this marker is the only deterministic
  # distinction available to a dashboard before the next live assistant line.
  defp handle_wrapper_in("history_replay_complete", %{"replay_id" => replay_id}, socket)
       when is_binary(replay_id) and replay_id != "" do
    agent_id = socket.assigns.agent_id

    KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "history_replay_complete", %{
      "agent_id" => agent_id,
      "replay_id" => replay_id
    })

    # ADR-0051 D2: CAS. Only the attempt still recorded for THIS
    # connection may declare the projection hydrated — a completion from
    # a superseded connection (its replay was abandoned mid-way when the
    # channel dropped) would otherwise mark a newer attempt done and
    # strand the timeline half-rebuilt. The dashboard pairing above is
    # independent of the CAS and always broadcasts.
    _ = AgentStates.complete_hydration(agent_id, replay_id, self())

    socket =
      if socket.assigns[:activity_replay_id] == replay_id,
        do: assign(socket, :activity_replay_id, nil),
        else: socket

    {:reply, :ok, socket}
  end

  defp handle_wrapper_in("history_replay_complete", _payload, socket) do
    {:reply, :ok, socket}
  end

  # Display-replay-only IA ingress (ADR-0051 D3-3). Deliberately NOT the
  # ordinary `envelope` route: that one runs `route_inter_agent`, which
  # would re-push to the peer wrapper and re-inject into its SDK — turning
  # a history restore into a re-run of the conversation. Here the ONLY
  # effect is a per-pane projection upsert; routing, ConversationStates,
  # peer pushes and SDK injection are all untouched.
  #
  # The pane is bound to the channel topic, so a wrapper can only ever
  # restore its own pane — the payload cannot name another agent's.
  defp handle_wrapper_in(
         "replay_ia",
         %{"replay_id" => replay_id, "items" => items},
         socket
       )
       when is_binary(replay_id) and replay_id != "" and is_list(items) do
    agent_id = socket.assigns.agent_id

    if AgentStates.hydration_in_flight?(agent_id, replay_id, self()) do
      # One lookup per push rather than per item: the bound cannot change
      # mid-batch in a way that matters (a clear landing during the replay
      # is caught by the read-time filter in AgentsChannel).
      bound = Map.get(ClearWatermarks.all_filter_bounds(), agent_id)

      items
      |> Enum.take(@max_replay_ia_items)
      |> Enum.each(&replay_ia_item(agent_id, &1, bound))

      {:reply, :ok, socket}
    else
      # Not the attempt this server is waiting on: a wrapper resending an
      # abandoned replay must not repopulate a pane the new attempt is
      # rebuilding.
      {:reply, {:error, %{reason: "stale_replay"}}, socket}
    end
  end

  defp handle_wrapper_in("replay_ia", _payload, socket) do
    {:reply, {:error, %{reason: "invalid value: replay_ia"}}, socket}
  end

  # ADR-0043 D1/D3: a wrapper may request a reset only for its own agent,
  # after its MCP tool has been broker-approved and after the wrapper has
  # reached its turn boundary. The request does not re-parse model text and
  # joins the exact SessionResets gate used by operator `session_reset`.
  #
  # issue #305 M7-S: `check_and_acquire/6`'s lock acquisition is the same
  # commit `AgentsChannel`'s operator `session_reset` and `set_permission`
  # already serialize through `AgentAcceptance.run/3` (see that module's
  # moduledoc) — this agent-self path reaches the identical `SessionResets`
  # lock but had been calling it directly, outside the choke point. That
  # reopened the exact race M7 closed: a `set_permission` past its own
  # early `guard_against_reset_pending/2` check and this handler's
  # `check_and_acquire` on a different process could both commit before
  # either saw the other (reproduced: suspend `PermissionSettings`, push
  # `set_permission`, then complete a `session_reset_request` on this
  # channel within the suspend window — both succeeded). Wrapping the lock
  # acquisition in the same `AgentAcceptance.run/3` closure makes this
  # origin mutually exclusive with the other two at the actual commit
  # point too, not just at each handler's own early check.
  defp handle_wrapper_in("session_reset_request", payload, socket) do
    agent_id = socket.assigns.agent_id

    with {:ok, mode} <- fetch_reset_mode(payload),
         {:ok, reason} <- fetch_reset_reason(payload),
         {:ok, envelope} <- fetch_reset_envelope(agent_id),
         :ok <- require_reset_capability(envelope, mode),
         {:ok, state} <- fetch_kaoiro_state(envelope),
         {:ok, request_id, prev_sid, pointer} <-
           AgentAcceptance.run(agent_id, :session_reset_request, fn ->
             SessionResets.acquire_from_channel(agent_id, mode, envelope, state, :agent_self)
           end),
         :ok <- begin_planned_reset(agent_id, request_id) do
      KaoiroServerWeb.Endpoint.broadcast(
        "agents:lobby",
        "session_reset_started",
        started_reset_payload(agent_id, mode, request_id, prev_sid, reason)
      )

      # ADR-0055 phase-33 Stage B; origin attribution since issue #677.
      SessionLifecycleEvents.record_session_reset_started(
        agent_id,
        DateTime.utc_now() |> DateTime.to_iso8601(),
        %{"origin" => "agent_self"}
      )

      KaoiroServerWeb.Endpoint.broadcast(
        "runner:#{AgentId.host_id_from(agent_id)}",
        "reset_session",
        %{
          "version" => "0",
          "agent_id" => agent_id,
          "mode" => mode,
          "request_id" => request_id
        }
        |> maybe_put_previous_session_id(prev_sid)
        |> SessionResets.put_reset_snapshot(agent_id, pointer)
      )

      # Acceptance reserves a server-side reset transaction but is not its
      # completion. Return its correlation id so this old wrapper can match a
      # later terminal failure if the runner cannot actually replace it (#248).
      {:reply, {:ok, %{request_id: request_id}}, socket}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: reset_request_reason(reason)}}, socket}
    end
  end

  # issue #677: a director resets the session of the peer it currently
  # directs. Authority is the server-owned work grant alone (ADR-0063 D3):
  # requester = director, target = assignee, active, epoch match. After
  # that the target passes the SAME gates as an operator reset, plus one:
  # a target still in an open conversation with a third agent is refused,
  # because that peer would otherwise lose its counterpart mid-thread.
  # The lock is taken through the per-agent `AgentAcceptance` choke point
  # like both existing origins (issue #305), with `:director` attribution
  # so the terminal result can be pushed back to the requester's topic.
  defp handle_wrapper_in("peer_session_reset_request", payload, socket) do
    requester = work_principal(socket)

    with :ok <- require_work_control(socket),
         {:ok, target} <- fetch_peer_reset_target(payload, requester),
         {:ok, mode} <- fetch_reset_mode(payload),
         {:ok, reason} <- fetch_reset_reason(payload),
         {:ok, work_id, epoch} <- fetch_peer_reset_grant(payload),
         {:ok, ^work_id, ^epoch} <-
           WorkStore.authorize_peer_reset(requester, target, work_id, epoch),
         {:ok, envelope} <- fetch_peer_reset_envelope(target),
         :ok <- require_reset_capability(envelope, mode),
         :ok <- require_no_third_party_conversation(target, requester["id"]),
         {:ok, state} <- fetch_kaoiro_state(envelope),
         # Rooms after the authority reads and immediately before the first
         # side effect: ADR-0068 D1 keeps every authority failure on
         # `reset_not_authorized`, and a move in flight is already saved by
         # the `ConversationStates` read above (ADR-0072 amendment).
         :ok <- Rooms.same_room(requester["id"], target),
         {:ok, request_id, prev_sid, pointer} <-
           AgentAcceptance.run(target, :peer_session_reset, fn ->
             SessionResets.acquire_from_channel(
               target,
               mode,
               envelope,
               state,
               :director,
               %{requested_by: requester, work_id: work_id}
             )
           end),
         :ok <- begin_planned_reset(target, request_id) do
      KaoiroServerWeb.Endpoint.broadcast(
        "agents:lobby",
        "session_reset_started",
        started_reset_payload(target, mode, request_id, prev_sid, reason)
        |> Map.merge(%{
          "origin" => "director",
          "requested_by" => requester,
          "work_id" => work_id
        })
      )

      SessionLifecycleEvents.record_session_reset_started(
        target,
        DateTime.utc_now() |> DateTime.to_iso8601(),
        %{"origin" => "director", "requested_by" => requester, "work_id" => work_id}
      )

      KaoiroServerWeb.Endpoint.broadcast(
        "runner:#{AgentId.host_id_from(target)}",
        "reset_session",
        %{
          "version" => "0",
          "agent_id" => target,
          "mode" => mode,
          "request_id" => request_id
        }
        |> maybe_put_previous_session_id(prev_sid)
        |> SessionResets.put_reset_snapshot(target, pointer)
      )

      {:reply, {:ok, %{request_id: request_id}}, socket}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: PeerSessionResetReplyReasons.normalize(reason)}}, socket}
    end
  end

  defp handle_wrapper_in(event, _payload, socket) do
    Logger.warning("unhandled event #{inspect(event, printable_limit: 64, limit: 8)}")

    {:reply, {:error, %{reason: "unknown_event"}}, socket}
  end

  defp read_directory_stores(fun) do
    {:ok, fun.()}
  catch
    :exit, reason ->
      Logger.warning(
        "directory store unavailable: #{inspect(reason, limit: 10, printable_limit: 256)}"
      )

      :unavailable
  end

  defp directory_reply(socket, self_id, include_self?, reads) do
    %{
      activities: activities,
      peer_index: peer_index,
      deliveries: {deliveries, _},
      states: {states, own_report?},
      parents: parents,
      directory: directory,
      build_infos: build_infos,
      reply_modes: reply_modes,
      delivery_modes: delivery_modes,
      status_lines: status_lines,
      rooms: rooms,
      users: users
    } = reads

    live =
      Enum.map(states, fn {id, env} ->
        directory_entry(
          id,
          env,
          Map.get(directory, id),
          Map.get(activities, id),
          Map.get(peer_index, id, []),
          Map.get(deliveries, id),
          Map.get(build_infos, id)
        )
        |> maybe_put_optional_field(
          "has_running_subagents",
          if(env["state"] != "disconnected" and MapSet.member?(parents, id), do: true)
        )
        |> maybe_put_optional_field("inter_agent_reply_basis", Map.get(reply_modes, id))
        |> maybe_put_optional_field(
          "delivery_modes",
          directory_delivery_modes(Map.get(delivery_modes, id))
        )
      end)

    # issue #259 仕様5: AgentStates 側を優先。同一 agent_id を重複させない。
    directory_only =
      directory
      |> Map.drop(Map.keys(states))
      |> Enum.map(fn {id, entry} ->
        directory_only_entry(id, entry, Map.get(peer_index, id, []))
      end)
      |> Enum.reject(&is_nil/1)

    # issue #259 仕様5 / S9: requester 除外は合流後にここ 1 箇所だけ
    # (live / directory_only の両方をこの 1 箇所でカバーする)。
    # issue #1440: the requester's row is kept, marked `self: true`, only when
    # it was asked for and this channel itself reported the current entry.
    #
    # ふじ MF-1: この除外を N=32 の cap より前に置く。requester 自身が
    # AgentDirectory にのみ存在する窓 (AgentStates 未登録、例えば spawn
    # 直後に自分の初回 envelope をまだ送っていない状態) では、cap を
    # 先にかけると self が枠を 1 つ消費してから落ち、真の eligible peer
    # 数より少なく返る事故になる (33 件 eligible のとき 31 件しか返らない
    # など)。self reject → directory_only 印付きのみを 32 件で cap、の
    # 順にすることでこれを閉じる。
    merged =
      (live ++ directory_only)
      |> Enum.flat_map(&own_row(&1, self_id, include_self? and own_report?))
      |> Enum.map(&put_status_line(&1, status_lines))
      |> Enum.map(&put_room(&1, rooms))

    {directory_only_kept, live_kept} = Enum.split_with(merged, &(&1["directory_only"] == true))
    agents = live_kept ++ bound_directory_only(directory_only_kept, self_id)

    reply = %{"agents" => agents, "users" => users_projection(users)}

    if TransportLimits.reply_frame_fits?("wrapper:#{self_id}", reply) do
      {:reply, {:ok, reply}, socket}
    else
      Logger.warning("directory_request reply exceeded the transport frame budget")
      {:reply, {:error, %{reason: "directory_too_large"}}, socket}
    end
  end

  defp own_row(%{"agent_id" => id} = entry, id, true), do: [Map.put(entry, "self", true)]
  defp own_row(%{"agent_id" => id}, id, false), do: []
  defp own_row(entry, _self_id, _keep?), do: [entry]

  # issue #305 M6 (ふじ round 1), protocol.md "Permission lifecycle
  # audit": "The server joins observations to its stored request,
  # resolves previous from its own accepted observations" — a
  # wrapper-supplied `previous` is exactly as untrustworthy as a
  # wrapper-supplied audit actor and must never be relayed verbatim.
  # Resolved from `PermissionSettings`'s own ledger (issue #305 M3):
  # the latest revision strictly BELOW this report's own revision that
  # actually has a recorded `effective` observation — order-independent
  # of whether this same envelope's `record_observation/4` call has
  # landed yet, since it only ever looks at STRICTLY earlier revisions.
  # `nil` when none exists yet (a first-ever applied policy has no
  # previous) — the key is omitted entirely, not stored as `null`.
  #
  # Contract: `previous` resolves only within whatever the ledger still
  # holds (`PermissionSettings.State.prune_ledger/2`'s 32-entry cap) — a
  # revision pruned away resolves to an earlier surviving one, or `nil`,
  # never an error (issue #305, landing comment tracks the residual).
  defp resolve_permission_previous(agent_id, %{"revision" => revision} = details)
       when is_integer(revision) and revision >= 0 do
    case KaoiroServer.PermissionSettings.get(agent_id) do
      %{ledger: ledger} ->
        previous =
          ledger
          |> Enum.filter(fn {rev, target} -> rev < revision and target.effective != nil end)
          |> Enum.max_by(fn {rev, _target} -> rev end, fn -> nil end)

        case previous do
          nil -> Map.delete(details, "previous")
          {_rev, target} -> Map.put(details, "previous", target.effective)
        end

      _other ->
        Map.delete(details, "previous")
    end
  end

  defp resolve_permission_previous(_agent_id, details), do: details

  # issue #359 M1: true when a permission_applied observation map carries no
  # turn_id. A non-map (malformed) details is NOT flagged here — it falls
  # through to record_permission_event's own shape validation, which rejects it
  # with an accurate message rather than this turn_id-specific one.
  defp permission_observation_missing_turn_id?(%{} = details),
    do: not Map.has_key?(details, "turn_id")

  defp permission_observation_missing_turn_id?(_details), do: false

  # Non-IA envelopes: retain, then fan out. Unchanged from pre-ADR-0051
  # except that `inter_agent_message` no longer reaches it (see
  # `accept_inter_agent/6`).
  defp store_and_broadcast(envelope, named, agent_id, received_at, socket) do
    stored =
      case store(envelope, named, socket) do
        :ok -> {:ok, envelope, nil}
        result -> result
      end

    case stored do
      {:ok, envelope, return_notice} ->
        # G1: record only after validate / preflight / store have all
        # accepted the envelope. In particular an orphan reply must not
        # consume an AgentActivity entry merely because it reached the
        # channel.
        record_accepted_envelope(envelope, agent_id, received_at, socket)

        if envelope["type"] == "state_change" and is_nil(socket.assigns[:activity_replay_id]),
          do: KaoiroServer.PushWaits.observe(envelope)

        # The full envelope (incl. operator-only log/result tool I/O)
        # goes onto agents:lobby unfiltered; role gating is per-
        # subscriber in AgentsChannel.handle_out. Invariant: ONLY
        # AgentsChannel may subscribe to this topic — any new
        # subscriber MUST apply the same role gate (#27,
        # docs/reference/security/enforcement-boundaries.md).
        KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "envelope", envelope)

        if return_notice do
          send(self(), {:peer_return_notices, return_notice})
        end

        {:reply, :ok, socket}

      :noop ->
        # A reply before any state (append_log :noop) has no snapshot
        # entry to anchor it; drop the live broadcast too so "latest
        # state is authoritative" holds (history was already not
        # retained). Ack the wrapper — it did nothing wrong.
        {:reply, :ok, socket}

      {:error, reason} ->
        # Boundary advance intentionally precedes retention so a first IA
        # gets a post-boundary order. A cap failure still leaves the
        # transition durable; only volatile AgentStates retention failed.
        {:reply, {:error, %{reason: to_string(reason)}}, socket}
    end
  end

  # Live inter-agent accept (ADR-0051 D3-1). The causal order below is the
  # contract, not an implementation detail — protocol-inter-agent pins it:
  #
  #   1. validate + preflight (already done by the caller): EVERY check
  #      that can still decide a reject, including the conversation quota,
  #      runs before anything is projected. A rejected IA must never be
  #      left sitting in a pane.
  #   2. allocate the ingress stamp — the durable, globally unique
  #      ordering-domain value the wrapper stores verbatim and replays
  #      back, and the value `ClearWatermarks` is compared against.
  #   3. upsert BOTH panes under that one stamp, so the sender copy and
  #      the receiver copy are two views of one message rather than two
  #      messages.
  #   4. push to the peer wrapper (the only routing left after the
  #      upsert) and broadcast to operators.
  #   5. reply the stamp as the acceptance ack — this, not the MCP tool
  #      result, is what triggers the sender's sidecar append (D3-2).
  defp accept_inter_agent(
         envelope,
         from,
         to,
         escalate,
         reservation,
         work_result,
         authority,
         entry_ref,
         received_at,
         socket
       ) do
    work_stamp =
      if work_result,
        do: work_result.work,
        else:
          work_store_or_nil(fn ->
            WorkStore.message_work(envelope["payload"]["conversation_id"])
          end)

    envelope =
      Map.update!(envelope, "payload", fn payload ->
        payload =
          payload |> Map.delete("work_control") |> Map.put("delivery_authority", authority)

        payload =
          if socket.assigns[:notice_attribution] and payload["error"] == nil,
            do: Map.put(payload, "notice_attribution", "v1"),
            else: payload

        payload =
          if work_result, do: Map.put(payload, "work_control_result", work_result), else: payload

        if work_stamp, do: Map.put(payload, "work", work_stamp), else: payload
      end)

    stamp = IngressOrder.allocate()
    wire_stamp = encode_stamp(stamp)
    stamped = Map.put(envelope, "ingress_stamp", wire_stamp)

    retained = AgentStates.upsert_ia(from, stamp, stamped)

    cid = envelope["payload"]["conversation_id"]
    turn = envelope["payload"]["turn_number"]

    descriptor = %{
      sender: from,
      conversation_id: cid,
      turn_number: turn,
      kind: envelope["payload"]["kind"],
      mode: authority.granted
    }

    # Admission has already validated this notice. An ordinary inform or
    # a legacy error has no such mark and its loss goes back to the sender.
    descriptor =
      if envelope["payload"]["notice_type"] == "turn_failure",
        do: Map.put(descriptor, :notice_type, "turn_failure"),
        else: descriptor

    # A delivery retired with the recipient's generation (issue 1748) is
    # reported to its sender as not dispatched, so its body is not pushed to
    # a wrapper that may still listen on the topic.
    {issued, push?} =
      case DeliveryStates.issue_reserved_with_identity(to, reservation, descriptor) do
        {:retired, seq, identity} -> {{seq, identity}, false}
        other -> {other, true}
      end

    {recipient_envelope, delivery_changed?} =
      case issued do
        {seq, identity} ->
          if is_reference(entry_ref) and identity != nil,
            do: ConversationStates.attach_delivery(cid, entry_ref, {from, to, turn}, identity)

          {Map.put(stamped, "delivery_seq", seq), true}

        nil ->
          {stamped, false}
      end

    _ = AgentStates.upsert_ia(to, stamp, recipient_envelope)

    if push?, do: push_to_wrapper(to, recipient_envelope)

    work_status =
      if work_result do
        principal = %{"kind" => "agent", "id" => from}
        work_store_or_nil(fn -> WorkStore.status(principal, work_result.work.work_id) end)
      end

    if work_result do
      case work_status do
        {:ok, %{work: full_work}} ->
          KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "work_changed", %{
            "work" => full_work
          })

        _ ->
          :ok
      end
    end

    if work_result && work_result.op == "accept_assignment" do
      Enum.each(
        work_store_or_nil(fn -> WorkStore.scope_overlaps(work_result.work.work_id) end) || [],
        fn overlap ->
          KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "work_scope_overlap", overlap)
        end
      )
    end

    if work_result && match?({:ok, %{work: _}}, work_status) do
      _ =
        work_store_or_nil(fn ->
          WorkStore.note_delivery(
            %{"kind" => "agent", "id" => from},
            work_result.operation_id,
            %{
              status: "recorded",
              conversation_id: envelope["payload"]["conversation_id"],
              turn_number: envelope["payload"]["turn_number"]
            }
          )
        end)
    end

    if delivery_changed?, do: broadcast_delivery_status(to)
    if escalate != nil, do: broadcast_escalate(escalate)

    # Same "no snapshot entry to anchor it" rule store_and_broadcast
    # applies: a sender with no latest state yet gets routed but not
    # displayed. The ack still carries the stamp — the message WAS
    # accepted, and the sender's sidecar is what restores its own pane
    # once an entry exists.
    if retained == :ok do
      record_accepted_envelope(envelope, from, received_at, socket)
      KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "envelope", stamped)
    end

    reply = %{"ingress_stamp" => wire_stamp}
    reply = Map.put(reply, "delivery_authority", authority)
    reply = if work_stamp, do: Map.put(reply, "work", work_stamp), else: reply
    reply = if work_result, do: Map.put(reply, "work_control_result", work_result), else: reply
    reply = Map.put(reply, "delivery", %{"advisory" => delivery_advisory(to, authority)})
    {:reply, {:ok, reply}, socket}
  end

  defp delivery_advisory(recipient, authority) do
    modes =
      if authority.granted == "early",
        do: work_store_or_nil(fn -> WorkStore.modes(recipient) end)

    state = AgentStates.get_envelope(recipient)

    mechanism =
      case authority.granted do
        "yield" -> "cut"
        "early" -> if(modes, do: modes["early"], else: "unknown")
        _ -> "queue"
      end

    advisory = %{
      "recipient_state" => if(state, do: state["state"], else: "unknown"),
      "granted" => authority.granted,
      "mechanism" => mechanism,
      "unresolved_count" => DeliveryStates.unresolved_count(recipient),
      "guidance" => "accepted; do not resend"
    }

    if authority[:downgrade],
      do: Map.put(advisory, "downgrade", authority.downgrade),
      else: advisory
  end

  defp record_accepted_envelope(envelope, agent_id, received_at, socket) do
    replayed_result? =
      envelope["type"] == "result" and is_binary(socket.assigns[:activity_replay_id])

    AgentActivity.record_envelope(envelope, self(), received_at, replay: replayed_result?)
    record_session_pointer(envelope)
    # phase-17 17-7: fill the pending boundary marker's to_session_id
    # when a fresh Codex session finally reports its thread ID
    # (SessionResets.confirm_connection could not confirm it earlier
    # because Codex's采番 is lazy). No-op unless a stash exists.
    maybe_patch_boundary_to_session_id(envelope, agent_id)
    # Refresh the memory-only last_seen hint used by the client's
    # live/offline merge (ADR-0030). Cheap fire-and-forget; no disk I/O.
    AgentDirectory.touch(agent_id)
    :ok
  end

  # log / result are reply transcript lines kept as history (ADR-0012);
  # every other stored type refreshes the latest state (last clause).
  defp store(%{"type" => type} = envelope, _named, _socket) when type in ["log", "result"] do
    AgentStates.append_log(envelope)
  end

  # refresh_models_result is a transient completion signal for a paired
  # refreshModels() waiter (ADR-0039 F9 v2 = 藤 review turn-10 must-fix 1).
  # It carries only { request_id, ok, reason?, models_count? } — never a
  # state — so overwriting the latest AgentStates entry with it would erase
  # the rich models the immediately-preceding state_change just delivered.
  # Broadcast only; do NOT store.
  defp store(%{"type" => "refresh_models_result"}, _named, _socket), do: :ok

  # Subagent/workflow task lifecycle (issue #170, ADR-0019/0047/0048). A
  # dedicated flat table, not the per-agent_id AgentStates slot — see
  # TaskStates' moduledoc. Broadcast (below, unchanged for every type)
  # still fans this out to agents:lobby same as any other envelope.
  defp store(%{"type" => "task"} = envelope, _named, _socket), do: TaskStates.put(envelope)

  # Broadcast what was stored, so a live client sees the same ext (retained
  # pending, delivery policy) as the next join snapshot (issue 503).
  defp store(envelope, named, socket) do
    AgentStates.put_with_delivery_policy(envelope, socket.assigns[:delivery_policy_view],
      owner: self(),
      take_return_notice: true,
      named: named
    )
  end

  # "users" projection for directory_request (issue #187 段階2, ADR-0021
  # F6-8). Fail-closed (director D4): the third arg to get_env/3 is the
  # implementation default and it is `false` — only the exact `true`
  # config value (server/config/runtime.exs, KAOIRO_EXPOSE_USERS_TO_AGENTS)
  # opens this. "原則見える" (issue #187 制約節) is realized as a config
  # DEFAULT, never as this implementation's own default.
  #
  # `== true` rather than a plain truthy `if`: Elixir treats every value
  # but `false`/`nil` as truthy, so a plain `if` would open this for a
  # stray non-boolean config value (e.g. the literal string `"true"`
  # landing in config by a typo'd release override) instead of keeping
  # it closed. Only the exact boolean `true` opens it.
  defp directory_users do
    if Application.get_env(:kaoiro_server, :expose_users_to_agents, false) == true do
      KaoiroServer.Users.all_with_role()
    else
      []
    end
  end

  defp users_projection(users) do
    users
    |> Enum.map(&user_entry/1)
    |> Enum.filter(&(&1 != nil))
  end

  # Peer directory "users" entry (issue #187 段階2). A LITERAL map with
  # every value re-validated at its own type/shape — deliberately NOT
  # Map.take/2 (director D1). Map.take only narrows which KEYS survive;
  # it passes the VALUES through unchecked, so a future shape change on
  # Users' side (display_name becoming a map/tuple, an unexpected role
  # atom) would ride onto the wire untouched. A `Users.all_with_role/1`
  # entry whose shape does not check out here is dropped entirely (the
  # `nil` clause below) rather than partially emitted, so one malformed
  # entry cannot corrupt the response's contract for that user.
  #
  # `id` reuses AgentId's charset guard: ADR-0050 D1 puts user_id and
  # agent_id in the SAME id space (`[A-Za-z0-9._-]`, issue #61), so the
  # existing single-source-of-truth pattern applies here too rather than
  # duplicating the regex.
  defp user_entry(%{id: id, kind: "user", display_name: display_name, role: role}) do
    with true <- is_binary(id) and AgentId.valid?(id),
         {:ok, name} <- valid_display_name(display_name),
         role_str when is_binary(role_str) <- role_string(role) do
      %{"id" => id, "kind" => "user", "display_name" => name, "role" => role_str}
    else
      _ -> nil
    end
  end

  defp user_entry(_malformed), do: nil

  # Same length/control-char bound as an agent's custom name
  # (`AgentsChannel.apply_custom_name/2`, issue #22: <= 64 chars, no
  # `\x00-\x1f`/`\x7f`). ふじ M5 レビュー指摘: `Users` holds
  # arbitrary-length IdP / shared-token-config display_name text (no
  # length bound at creation time), and this projection was only
  # checking non-empty binary — an overlong or control-char name would
  # have reached the wire untouched, unlike an agent's custom name which
  # is already bounded there. The bound is duplicated rather than shared
  # (`apply_custom_name/2` is private to a different channel/audience)
  # because a cross-channel helper is out of this stage's scope; the
  # VALUE of the bound must still match so a name cannot break the grid
  # layout one path enforces and the other does not.
  defp valid_display_name(name) when is_binary(name) do
    trimmed = String.trim(name)

    if trimmed != "" and String.length(trimmed) <= 64 and
         not String.match?(trimmed, ~r/[\x00-\x1f\x7f]/) do
      {:ok, trimmed}
    else
      :error
    end
  end

  defp valid_display_name(_name), do: :error

  defp role_string(:operator), do: "operator"
  defp role_string(:viewer), do: "viewer"
  # admin is a valid role, so it must not be dropped as an unknown one:
  # the `nil` catch-all below discards the WHOLE entry (user_entry/1), and
  # a missing clause here would silently remove every admin from the
  # projection while operators and viewers came through.
  #
  # This is NOT ADR-0050 D2's non-hideability. D2 says an admin's OWN
  # visibility cannot be restricted by the per-pair graph — nothing can be
  # hidden from an admin. That is a different axis from whether users are
  # projected to agents at all: `KAOIRO_EXPOSE_USERS_TO_AGENTS=false`
  # legitimately hides every user, admins included.
  defp role_string(:admin), do: "admin"
  defp role_string(_other), do: nil

  defp conversation_list_input(%{"version" => "0"} = request)
       when map_size(request) == 1, do: {:ok, false}

  defp conversation_list_input(%{"version" => "0", "include_closed" => closed?} = request)
       when map_size(request) == 2 and is_boolean(closed?), do: {:ok, closed?}

  defp conversation_list_input(_request), do: :invalid

  defp fetch_status_line_agent_id(%{"agent_id" => id}) when is_binary(id) do
    if AgentId.valid?(id), do: {:ok, id}, else: {:error, :invalid_agent_id}
  end

  defp fetch_status_line_agent_id(_payload), do: {:error, :missing_agent_id}

  defp require_readable_status_line(id) do
    if DirectoryEligibility.eligible?(id), do: :ok, else: {:error, :unknown_agent}
  end

  # `list_agents` carries only the head of the latest line, and omits the key
  # for a cleared or absent line and while the store is unavailable.
  defp put_status_line(entry, :unavailable), do: entry

  defp put_status_line(%{"agent_id" => id} = entry, {:ok, heads}) do
    with %{} = row <- Map.get(heads, id),
         %{} = field <- StatusLineWire.directory_field(row) do
      Map.put(entry, "status_line", field)
    else
      _ -> entry
    end
  end

  # The directory lists every room's agents (issue #537). When the rooms
  # cannot be read the field is omitted: absent means unknown, not the lobby.
  defp put_room(entry, :unavailable), do: entry

  defp put_room(%{"agent_id" => id} = entry, {:ok, snapshot}),
    do: Map.put(entry, "room", Rooms.wire(snapshot, Rooms.room_of(snapshot, id)))

  defp directory_display_name(envelope, directory) do
    # Rename commits before the wrapper echo. Reading the authoritative row
    # also prevents a delayed old envelope from rolling the name back.
    name =
      case directory do
        nil -> Map.get(envelope, "display_name")
        entry -> Map.get(entry, :display_name)
      end

    case valid_display_name(name) do
      {:ok, trimmed} -> trimmed
      :error -> nil
    end
  end

  defp directory_entry(id, envelope, directory, activity, peers, delivery, build_info) do
    persona =
      case envelope do
        %{"persona" => %{} = p} ->
          p |> Map.take(["id", "name", "sprite_set"]) |> Map.filter(fn {_, v} -> is_binary(v) end)

        _ ->
          %{}
      end

    display_name = directory_display_name(envelope, directory)

    state =
      case envelope do
        %{"state" => s} when is_binary(s) -> s
        _ -> "idle"
      end

    ext =
      case envelope do
        %{"ext" => %{} = value} -> value
        _ -> %{}
      end

    entry =
      %{"agent_id" => id, "persona" => persona, "state" => state}
      |> maybe_put_directory_field("display_name", display_name)
      |> maybe_put_directory_field("engine", ext["engine"])
      |> maybe_put_directory_field("model", ext["model"])
      |> maybe_put_directory_field("effort", ext["effort"])
      |> Map.put("conversation", %{"active" => peers != [], "peers" => peers})

    entry = maybe_put_context(entry, ext)
    entry = maybe_put_rate_limits(entry, ext, id)
    entry = maybe_put_effective_permission(entry, ext)
    entry = maybe_put_disconnect(entry, state, ext["disconnect"])
    entry = maybe_put_build_identity(entry, build_info)

    entry
    |> put_activity_fields(id, envelope, activity)
    |> maybe_put_optional_field("inter_agent_delivery", delivery)
    |> maybe_put_optional_field(
      "compacting",
      if(state != "disconnected" and ext["compacting"] === true, do: true)
    )
  end

  defp maybe_put_build_identity(
         entry,
         %{
           "build_revision" => revision,
           "build_dirty" => dirty,
           "build_version" => version,
           "build_channel" => channel
         } = info
       ) do
    build = %{
      "revision" => revision,
      "dirty" => dirty,
      "version" => version,
      "channel" => channel
    }

    build =
      if Map.has_key?(info, "build_branch"),
        do: Map.put(build, "branch", info["build_branch"]),
        else: build

    Map.put(entry, "build", build)
  end

  defp maybe_put_build_identity(entry, _), do: entry

  defp maybe_put_disconnect(entry, "disconnected", disconnect) do
    if DisconnectAttribution.valid?(disconnect),
      do: Map.put(entry, "disconnect", Map.take(disconnect, ["origin", "reason"])),
      else: entry
  end

  defp maybe_put_disconnect(entry, _state, _disconnect), do: entry

  defp broadcast_delivery_status(agent_id) do
    case DeliveryStates.get(agent_id) do
      nil ->
        # No capability / legacy process means unknown, not healthy 0/0.
        # The dashboard still receives a deletion event so it cannot retain
        # a prior generation's watermark after the ledger is disarmed.
        KaoiroServerWeb.Endpoint.broadcast(
          "agents:lobby",
          "delivery_status",
          %{"agent_id" => agent_id}
        )

      status ->
        # ADR-0015 (issue #208): flat `version` frame key on the
        # wrapper-bound copy, same as `SynthEnvelope.deliver/2`'s.
        KaoiroServerWeb.Endpoint.broadcast(
          "wrapper:#{agent_id}",
          "delivery_status",
          Map.put(status, :version, "0")
        )

        KaoiroServerWeb.Endpoint.broadcast(
          "agents:lobby",
          "delivery_status",
          %{"agent_id" => agent_id, "delivery" => status}
        )
    end
  end

  # `context` is capability-gated rather than presence-gated. In particular,
  # an old Claude wrapper can report context while lacking the capability; the
  # dashboard hides it in that situation, so the peer directory must too.
  defp maybe_put_context(entry, %{
         "session_capabilities" => %{"supports_context_usage" => true},
         "context" => %{} = context
       }) do
    with %{
           "used_tokens" => used_tokens,
           "max_tokens" => max_tokens,
           "used_percentage" => used_percentage
         } <- Map.take(context, ["used_tokens", "max_tokens", "used_percentage"]),
         true <- is_finite_number(used_tokens),
         true <- is_finite_number(max_tokens),
         true <- is_finite_number(used_percentage) do
      Map.put(entry, "context", %{
        "used_tokens" => used_tokens,
        "max_tokens" => max_tokens,
        "used_percentage" => used_percentage
      })
    else
      _ -> entry
    end
  end

  defp maybe_put_context(entry, _ext), do: entry

  @directory_sandboxes ~w(read-only workspace-write danger-full-access)
  @directory_approvals ~w(untrusted on-request local on-failure never)

  # Delegation input only: the wrapper's last report of a profile its OS
  # sandbox enforces, or its observation (ADR-0021 F6-3). `mode` and
  # `advisory` are approximations and `permission_control` is a request, so
  # none of them stands in for a missing value.
  defp maybe_put_effective_permission(
         entry,
         %{"permission" => %{"enforcement" => "os"} = permission} = ext
       ) do
    entry =
      case permission do
        %{"sandbox" => sandbox, "approval" => approval}
        when sandbox in @directory_sandboxes and approval in @directory_approvals ->
          Map.put(entry, "permission", %{"sandbox" => sandbox, "approval" => approval})

        _ ->
          entry
      end

    case ext do
      %{"effective" => %{"network_access" => network}} when is_boolean(network) ->
        Map.put(entry, "network_access", network)

      _ ->
        entry
    end
  end

  defp maybe_put_effective_permission(entry, _ext), do: entry

  defp maybe_put_rate_limits(entry, %{"rate_limits" => limits}, agent_id) when is_map(limits) do
    {projected, dropped} = project_rate_limits(limits)

    if dropped > 0 do
      # directory_request is auto-allow. Aggregate all malformed windows into
      # one warning per agent/request instead of producing unbounded logs.
      Logger.warning(
        "directory rate_limits projection dropped #{dropped} window(s) for #{agent_id}"
      )
    end

    if map_size(projected) == 0, do: entry, else: Map.put(entry, "rate_limits", projected)
  end

  defp maybe_put_rate_limits(entry, _ext, _agent_id), do: entry

  defp project_rate_limits(limits) do
    {valid, dropped} =
      Enum.reduce(limits, {[], 0}, fn {key, value}, {valid, dropped} ->
        case project_rate_limit_window(key, value) do
          {:ok, window} -> {[window | valid], dropped}
          :drop -> {valid, dropped + 1}
        end
      end)

    ordered =
      valid
      |> Enum.sort_by(fn {key, _} -> window_sort_key(key) end)
      |> Enum.take(8)

    {Map.new(ordered), dropped + max(length(valid) - length(ordered), 0)}
  end

  defp project_rate_limit_window(key, value)
       when is_binary(key) and byte_size(key) <= 32 and is_map(value) do
    if Regex.match?(~r/^[A-Za-z0-9_-]+$/, key) do
      # Values are optional, but a present malformed value invalidates the
      # whole window. Keeping its valid siblings would make a redacted window
      # indistinguishable from an engine that intentionally reports only
      # those fields.
      with {:ok, projected} <-
             maybe_put_rate_field(%{}, value, "status", &valid_status?/1),
           {:ok, projected} <-
             maybe_put_rate_field(
               projected,
               value,
               "utilization",
               &is_finite_number/1
             ),
           {:ok, projected} <-
             maybe_put_rate_field(
               projected,
               value,
               "resets_at",
               &valid_resets_at?/1
             ) do
        if map_size(projected) == 0, do: :drop, else: {:ok, {key, projected}}
      else
        :drop -> :drop
      end
    else
      :drop
    end
  end

  defp project_rate_limit_window(_key, _value), do: :drop

  defp maybe_put_rate_field(map, source, key, validator) do
    case Map.fetch(source, key) do
      :error -> {:ok, map}
      {:ok, value} -> if validator.(value), do: {:ok, Map.put(map, key, value)}, else: :drop
    end
  end

  defp window_sort_key("five_hour"), do: {0, ""}
  defp window_sort_key("seven_day"), do: {1, ""}
  defp window_sort_key(key), do: {2, key}

  defp valid_status?(value),
    do: is_binary(value) and String.valid?(value) and byte_size(value) <= 64

  defp valid_resets_at?(value),
    do: is_integer(value) and value >= 0 and value <= 9_007_199_254_740_991

  @max_safe_integer 9_007_199_254_740_991

  defp is_finite_number(value) when is_integer(value), do: abs(value) <= @max_safe_integer

  defp is_finite_number(value) when is_float(value) do
    value == value and value <= @max_safe_integer and value >= -@max_safe_integer
  end

  defp is_finite_number(_), do: false

  # directory-only entry (issue #259)。AgentStates に envelope を持たない
  # AgentDirectory エントリの射影。identity + last_seen + conversation だけを
  # 出し、engine / model / effort / context / rate_limits / session 系は
  # 載せない — 値が存在しないのであって「0」でも「健全」でもない
  # (absent = unknown の既存規約)。
  #
  # agent_id は AgentId.valid?/1 を通す (issue #259 S7): AgentDirectory の
  # DETS ロードは is_binary しか見ておらず、この経路が DETS 由来の id を
  # agent へ出す最初の経路になるため、user_entry/1 と同じ discipline を
  # ここで適用する。落ちたエントリは丸ごと drop。
  defp directory_only_entry(id, %{persona_id: persona_id} = entry, peers)
       when is_binary(id) do
    if DirectoryEligibility.directory_only?(id, entry) do
      display_name =
        case valid_display_name(Map.get(entry, :display_name)) do
          {:ok, trimmed} -> trimmed
          :error -> nil
        end

      %{
        "agent_id" => id,
        "persona" => directory_persona(persona_id),
        "state" => "disconnected",
        "directory_only" => true
      }
      |> maybe_put_directory_field("display_name", display_name)
      |> Map.put("conversation", %{"active" => peers != [], "peers" => peers})
      |> maybe_put_last_seen(Map.get(entry, :last_seen))
    else
      nil
    end
  end

  defp directory_only_entry(_id, _entry, _peers), do: nil

  # persona の typed unresolved (issue #209 D21)。
  # agents_channel.ex の join_directory_entry/1 と同じ規則 —
  # pack が解決すれば canonical、しなければ %{"id" => persona_id} を返し、
  # persona キー自体は必ず present にする (issue #259 S1)。
  # Map.take は F6-2 の nested allow-list 規律 (canonical map を素通しにしない)。
  defp directory_persona(persona_id) when is_binary(persona_id) do
    case PersonaAssets.get_persona(persona_id) do
      nil -> %{"id" => persona_id}
      canonical -> Map.take(canonical, ["id", "name", "sprite_set"])
    end
  end

  defp directory_persona(_persona_id), do: %{}

  # last_seen は memory-only hint (AgentDirectory 由来の unix 秒)。ISO8601
  # UTC に変換して既存の directory 時刻 field (session_started_at /
  # last_activity_at) と表現を揃える (issue #259 S5)。nil (server 再起動後
  # / 未 touch) や domain 外の値は field ごと省略する。
  defp maybe_put_last_seen(entry, ts)
       when is_integer(ts) and ts >= 0 and ts <= @max_safe_integer do
    case DateTime.from_unix(ts) do
      {:ok, dt} -> Map.put(entry, "last_seen", DateTime.to_iso8601(dt))
      {:error, _} -> entry
    end
  end

  defp maybe_put_last_seen(entry, _ts), do: entry

  # directory-only 分の件数上限 (issue #259 S6)。AgentDirectory は operator
  # が明示 delete するまで消えず、agent_id は spawn ごとに新規採番される
  # ため無制限に増える。過去の全 agent が毎回 model の context を食う構造を
  # 避けるため N=32 に切り、last_seen 降順 (unknown は最後尾、同着は
  # agent_id 昇順) で残す。切った件数は agent/request 単位で 1 行 warn
  # (既存の rate_limits drop 集約と同じ方針)。
  @directory_only_limit 32

  defp bound_directory_only(entries, agent_id) do
    sorted =
      Enum.sort_by(entries, fn e ->
        {-last_seen_sort_key(e), e["agent_id"]}
      end)

    {kept, dropped} = Enum.split(sorted, @directory_only_limit)

    if dropped != [] do
      Logger.warning(
        "directory-only projection capped at #{@directory_only_limit}; " <>
          "dropped #{length(dropped)} entr(ies) for #{agent_id}"
      )
    end

    kept
  end

  # sort key for bound_directory_only/2: unix seconds when `last_seen` is
  # present (larger = more recent), or -1 when absent so unknown entries
  # always sort after every known one (last_seen is always >= 0).
  defp last_seen_sort_key(%{"last_seen" => iso}) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _offset} -> DateTime.to_unix(dt)
      {:error, _} -> -1
    end
  end

  defp last_seen_sort_key(_entry), do: -1

  defp put_activity_fields(entry, id, envelope, activity) do
    entry =
      case activity do
        %{last_activity_at: value} when is_binary(value) ->
          Map.put(entry, "last_activity_at", value)

        _ ->
          entry
      end

    case session_projection(id, envelope, activity) do
      {:observed, started_at, turns, origin} ->
        entry
        |> Map.put("session_started_at", started_at)
        |> Map.put("turns", turns)
        |> maybe_put_directory_field("session_origin", origin)

      {:fallback, started_at} ->
        Map.put(entry, "session_started_at", started_at)

      :omit ->
        entry
    end
  end

  # G2: a casted record may briefly lag AgentStates. With a SID, project only
  # when both stores agree. The matched pre-SID case is handled separately.
  defp session_projection(_id, %{"session_id" => sid}, %{
         session_id: sid,
         session_started_at: started_at,
         session_start_observed: true,
         session_origin: origin,
         turns: turns,
         projection_suppressed: false
       })
       when is_binary(sid) and sid != "" and is_binary(started_at) and is_integer(turns) and
              turns >= 0,
       do: {:observed, started_at, turns, origin}

  defp session_projection(_id, envelope, %{
         awaiting_sid: true,
         session_start_observed: true,
         session_started_at: started_at,
         session_origin: origin,
         turns: turns,
         projection_suppressed: false
       })
       when origin in ["new", "resumed"] and is_binary(started_at) and
              is_integer(turns) and turns >= 0 do
    sid = envelope["session_id"]

    if envelope["state"] != "disconnected" and not (is_binary(sid) and sid != ""),
      do: {:observed, started_at, turns, origin},
      else: :omit
  end

  # Suppression applies before every resolution branch, including the
  # SessionStarts restart fallback. Otherwise a same-sid legacy restore can
  # re-publish old start metadata after the tracker lost its observation.
  defp session_projection(_id, _envelope, %{projection_suppressed: true}), do: :omit

  defp session_projection(id, %{"session_id" => sid}, %{session_start_observed: false})
       when is_binary(sid) and sid != "" do
    case SessionStarts.get(id) do
      {_order, started_at, ^sid} when is_binary(started_at) -> {:fallback, started_at}
      _ -> :omit
    end
  end

  defp session_projection(id, %{"session_id" => sid}, nil) when is_binary(sid) and sid != "" do
    case SessionStarts.get(id) do
      {_order, started_at, ^sid} when is_binary(started_at) -> {:fallback, started_at}
      _ -> :omit
    end
  end

  defp session_projection(_id, _envelope, _activity), do: :omit

  defp maybe_put_directory_field(entry, key, value)
       when is_binary(value) and value != "",
       do: Map.put(entry, key, value)

  defp maybe_put_directory_field(entry, _key, _value), do: entry

  defp marker_reply(payload, key, socket, operation) do
    case payload do
      %{^key => value} when is_binary(value) ->
        if map_size(Map.delete(payload, "version")) == 1 do
          {:reply, operation.(socket.assigns.agent_id, value), socket}
        else
          {:reply, {:error, %{"reason" => "invalid_marker_input"}}, socket}
        end

      _ ->
        {:reply, {:error, %{"reason" => "invalid_marker_input"}}, socket}
    end
  end

  # Unlike the directory's optional display fields, delivery is a structured
  # status map. Keep `nil` absent (legacy wrapper means unknown), while
  # preserving the map verbatim for capability-aware clients.
  defp maybe_put_optional_field(entry, _key, nil), do: entry
  defp maybe_put_optional_field(entry, key, value), do: Map.put(entry, key, value)

  # Persist the agent's latest SDK session_id as a restart-surviving
  # pointer (ADR-0014 F1, issue #49). Only fires once the wrapper has
  # reported a real session_id; cwd / engine ride along from ext when
  # present (engine keeps restore relaunching the same engine, ADR-0032).
  defp record_session_identity(%{"agent_id" => agent_id, "session_id" => sid} = envelope)
       when is_binary(sid) and sid != "" do
    cwd =
      case envelope do
        %{"ext" => %{"cwd" => c}} when is_binary(c) -> c
        _ -> nil
      end

    engine =
      case envelope do
        %{"ext" => %{"engine" => e}}
        when is_binary(e) ->
          if ExternalEngine.bundled?(e) or ExternalEngine.external?(e), do: e

        _ ->
          nil
      end

    SessionPointers.record_session(agent_id, sid, cwd, engine)
  end

  defp record_session_identity(_envelope), do: :ok

  defp record_session_pointer(envelope) do
    record_session_identity(envelope)

    # session_id が乗らない envelope でも ext.effective (ADR-0014 F1 追補,
    # phase-15 D8) が来ていれば snapshot だけ更新する。record_snapshot は
    # 未知 agent で no-op なので、pointer が seed される前 (spawn 直後)
    # に届いた効果的な envelope は自然に無視される。
    case envelope do
      %{"agent_id" => agent_id, "ext" => %{"engine" => "antigravity"}}
      when is_binary(agent_id) ->
        record_permission_observation(agent_id, envelope)
        record_snapshot_from_ext(agent_id, envelope)

      %{"agent_id" => agent_id} when is_binary(agent_id) ->
        record_snapshot_from_ext(agent_id, envelope)
        record_permission_observation(agent_id, envelope)

      _ ->
        :ok
    end
  end

  # Trigger 2 records A's session start when the envelope reports a session_id that
  # differs from A's durable SessionPointers sid. This catches
  # explicit session-switch cases (restore/resume to a different sid)
  # that never go through SessionResets — Trigger 1 in
  # `SessionResets.confirm_connection` covers /new and /clear.
  #
  # Deliberately reads SessionPointers (durable) instead of
  # AgentStates.snapshot (揮発): a dogfood restart + wrapper reconnect
  # with the SAME sid would appear as "AgentStates unknown → sid",
  # falsely advancing the boundary and hiding the very durable IA
  # #102 restored. SessionPointers survives restart, so a resume of
  # the same session compares equal here → no advance.
  #
  # Also skips `prior_sid == nil` (未発話 agent の初回 sid 報告): a
  # fresh spawn's first state_change (SDK init) would otherwise hide
  # any IA that arrived before init. SessionResets covers the
  # legitimate nil→sid case (/clear detach then fresh session) via
  # its own boundary advance in Trigger 1.
  #
  # ふじ 検収 2 fix-round M3 (2026-07-23): `advance_transition/3` is
  # transition-idempotent by sid, so a stale envelope racing with
  # Trigger 1 cannot double-advance. Codex lazy 采番 adopt: when the
  # existing boundary was seeded with `nil` sid (Trigger 1 for Codex),
  # the first envelope carrying the real session_id patches it via
  # `adopt_sid/2` — no allocation, order/display unchanged, but future
  # retries of the same transition now match idempotently.
  #
  # Visibility is unchanged here: `clear_history` alone adopts the recorded
  # start and broadcasts the live client re-filter signal (#106).
  defp maybe_advance_session_boundary(%{"session_id" => new_sid}, agent_id)
       when is_binary(new_sid) and new_sid != "" do
    prior =
      case SessionPointers.get(agent_id) do
        %{session_id: sid} when is_binary(sid) -> sid
        _ -> nil
      end

    cond do
      prior != nil and prior != new_sid ->
        case KaoiroServer.SessionStarts.adopt_pending_sid(agent_id, new_sid, prior) do
          {:ok, _same_boundary} ->
            # R1: a crash preserved Trigger 1's nil-sid boundary but not its
            # pointer detach. pending_from_sid proves this is the same reset,
            # so adopt without allocating or broadcasting a second boundary.
            :ok

          :noop ->
            {:ok, {_order, _display, _sid}} =
              KaoiroServer.SessionStarts.advance_transition(agent_id, new_sid)
        end

        :ok

      true ->
        # Codex lazy: adopt existing nil-sid boundary if the record
        # exists (Trigger 1 might have seeded it during /clear or /new
        # with nil sid). No-op when no such record.
        _ = KaoiroServer.SessionStarts.adopt_sid(agent_id, new_sid)
        :ok
    end
  end

  defp maybe_advance_session_boundary(_envelope, _agent_id), do: :ok

  # phase-17 17-7: patch the pending boundary marker's to_session_id
  # once a fresh session finally reports one. Only fires when a stash
  # exists (SessionResets marker path set it), so a normal envelope
  # from a non-reset agent pays only one call + one map lookup.
  defp maybe_patch_boundary_to_session_id(%{"session_id" => sid}, agent_id)
       when is_binary(sid) do
    _ = AgentStates.patch_boundary_to_session_id(agent_id, sid)
    :ok
  end

  defp maybe_patch_boundary_to_session_id(_envelope, _agent_id), do: :ok

  defp record_snapshot_from_ext(agent_id, %{
         "session_id" => sid,
         "ext" => %{"engine" => "antigravity", "effective" => %{} = effective}
       })
       when is_binary(sid) and sid != "" do
    SessionPointers.record_antigravity_model(agent_id, sid, effective)
  end

  defp record_snapshot_from_ext(_agent_id, %{"ext" => %{"engine" => "antigravity"}}),
    do: :ok

  # Pending and failed switches carry the prior effective value for display,
  # but are not a commit point. Skipping them keeps the persisted snapshot at
  # the last turn that completed without an outstanding switch (ADR-0035 F3).
  # sandbox/network_access do NOT need a carve-out here despite also living
  # in this same `effective` map: they confirm through their own independent
  # machinery (`record_confirmed_permission_snapshot/3` below, sourced from
  # the accepted `permission_control` result), so this guard
  # skipping the whole map on THEIR account never actually withholds them.
  defp record_snapshot_from_ext(agent_id, %{
         "ext" => %{"effective" => effective} = ext
       })
       when is_map(effective) and not is_map_key(ext, "switch_error") and
              not is_map_key(ext, "pending_model") and
              not is_map_key(ext, "pending_effort") do
    SessionPointers.record_snapshot(agent_id, effective)
  end

  defp record_snapshot_from_ext(_agent_id, _envelope), do: :ok

  defp normalize_launch_control(
         %{"ext" => %{"antigravity_launch_control" => control} = ext} = envelope,
         socket
       ) do
    if promotable_launch_control?(ext, control, socket) do
      ext =
        ext
        |> Map.delete("antigravity_launch_control")
        |> Map.put("permission_control", control)

      {:ok, Map.put(envelope, "ext", ext)}
    else
      # Drop a sibling permission_control too, or this conflicting observation confirms.
      Logger.warning(
        "dropped invalid antigravity launch observation for #{socket.assigns.agent_id}"
      )

      ext = Map.drop(ext, ["antigravity_launch_control", "permission_control"])
      {:ok, Map.put(envelope, "ext", ext)}
    end
  end

  defp normalize_launch_control(envelope, _socket), do: {:ok, envelope}

  defp promotable_launch_control?(ext, control, socket) do
    is_map(control) and
      socket.assigns[:permission_sync_engine] == "antigravity" and
      socket.assigns[:launch_engine] == "antigravity" and
      ext["engine"] == "antigravity" and
      not Map.has_key?(ext, "permission_control") and
      control["status"] == "applied" and control["revision"] == 0 and
      not Map.has_key?(control, "reason") and
      not Map.has_key?(control, "rolled_back_to") and
      valid_antigravity_observation?(control)
  end

  defp valid_antigravity_observation?(%{
         "revision" => revision,
         "requested" =>
           %{"sandbox" => sandbox, "approval" => approval, "network_access" => raw} = cell,
         "constraints" => %{"approval" => approval, "enforcement" => "advisory"},
         "submitted" => %{"revision" => revision, "requested" => cell, "execution_id" => exec},
         "effective" => %{
           "revision" => revision,
           "requested" => cell,
           "execution_id" => exec,
           "session_id" => sid,
           "permission" => %{
             "sandbox" => sandbox,
             "approval" => approval,
             "enforcement" => "advisory"
           },
           "network_access" => network
         }
       })
       when is_boolean(raw) and is_binary(exec) and byte_size(exec) > 0 and
              is_binary(sid) and byte_size(sid) > 0 and
              sandbox in ["danger-full-access", "read-only", "workspace-write"] and
              approval in ["untrusted", "on-request", "local", "never"] do
    network == (sandbox == "danger-full-access" or (sandbox == "workspace-write" and raw))
  end

  defp valid_antigravity_observation?(_), do: false

  # Field-level, revision-checked ingestion of a wrapper-reported
  # `ext.permission_control` (issue #305). Deliberately INDEPENDENT of
  # `record_snapshot_from_ext/2`'s model/effort pending guard above:
  # protocol.md requires permission progress to keep recording even
  # while a model/effort switch is pending or failed — the whole-snapshot
  # skip that guard exists for must not also discard an unrelated,
  # independently observed permission update. Malformed/absent shapes
  # and stale/unknown revisions never return a confirmation; snapshot
  # publication uses only that store result.
  defp record_permission_observation(agent_id, %{
         "ext" => %{"permission_control" => permission_control, "engine" => engine}
       })
       when is_map(permission_control) and
              engine in ["claude-code", "codex", "antigravity", "grok", "muse"] do
    case record_permission_observation_safely(agent_id, engine, permission_control) do
      {:confirmed, %{engine: confirmed_engine, effective: effective}} ->
        if confirmed_engine != "antigravity" or valid_antigravity_observation?(permission_control) do
          record_confirmed_permission_snapshot(agent_id, confirmed_engine, effective)
        end

      :not_confirmed ->
        :ok
    end
  end

  defp record_permission_observation(_agent_id, _envelope), do: :ok

  defp record_permission_observation_safely(agent_id, engine, permission_control) do
    timeout = Application.get_env(:kaoiro_server, :permission_observation_timeout_ms, 5_000)

    KaoiroServer.PermissionSettings.record_observation(
      agent_id,
      engine,
      permission_control,
      KaoiroServer.PermissionSettings,
      timeout
    )
  catch
    :exit, reason ->
      # OTP 27's GenServer.call uses a reply alias; after timeout, late replies
      # are not delivered to this channel process.
      Logger.warning(
        "permission settings unavailable (#{inspect(reason)}); skipping permission snapshot write"
      )

      :not_confirmed
  end

  # PermissionSettings already decided that this exact observation survived
  # the server-side merge as the current applied revision. A later get would
  # see processed state because same-sender calls follow prior casts, but
  # could not distinguish this confirmation from an older applied control
  # retained after a stale :no_change result. The field-level snapshot merge
  # keeps model/effort and other axes intact.
  defp record_confirmed_permission_snapshot(agent_id, "antigravity", effective) do
    cell = effective["requested"]

    SessionPointers.record_snapshot(agent_id, Map.take(cell, ~w(sandbox approval network_access)),
      antigravity_session: effective["session_id"],
      preserve_replace_fields: true
    )
  end

  defp record_confirmed_permission_snapshot(
         agent_id,
         _engine,
         %{
           "permission" => %{"sandbox" => sandbox},
           "network_access" => network_access
         }
       )
       when is_binary(sandbox) and is_boolean(network_access) do
    SessionPointers.record_snapshot(
      agent_id,
      %{"sandbox" => sandbox, "network_access" => network_access},
      preserve_replace_fields: true
    )
  end

  defp record_confirmed_permission_snapshot(_agent_id, _engine, _effective), do: :ok

  @impl true
  # Phoenix.Channel.Server invokes this callback even when `join/3` returned
  # an error. In that normal rejection lifecycle, the original socket has
  # never reached the successful join branch below and therefore has no
  # `:agent_id` assign. It has never owned AgentStates, so there is no
  # disconnect or hydration work to do.
  def terminate(_reason, %Phoenix.Socket{assigns: %{agent_id: agent_id}} = socket) do
    # Server-derived disconnected (specs/protocol.md). AgentStates only
    # applies it while this channel still owns the entry, so a stale
    # terminate after a reconnect cannot clobber the new state.
    ts = DateTime.utc_now() |> DateTime.to_iso8601()
    KaoiroServer.InterAgentReplyBasis.unregister(agent_id, self())
    :ok = WorkStore.unregister_modes(agent_id, self())
    build_info_clear = WrapperBuildInfos.delete(agent_id, self())

    if match?({:ok, _}, build_info_clear) do
      KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "wrapper_build_info", %{
        "agent_id" => agent_id,
        "cleared" => true
      })
    end

    # ADR-0051 D2: a replay abandoned mid-way (the wrapper dropped between
    # `history_reset` and the completion boundary) rolls back to
    # unhydrated so the next join re-requests it. Same owner guard as
    # `disconnect/3` — a stale terminate arriving after a reconnect must
    # not roll back the NEW connection's attempt.
    AgentStates.release_hydration(agent_id, self())

    planned? = PlannedDisconnects.active?(agent_id)

    opts = [planned: planned?, external_engine: socket.assigns[:external_engine]]

    case AgentStates.disconnect(agent_id, self(), ts, opts) do
      {:ok, envelope} ->
        KaoiroServer.PushWaits.observe(envelope)
        # ADR-0048 F1: the parent's departure discards its tasks. Piggy-
        # backs on AgentStates.disconnect/3's own owner check succeeding
        # (this terminate really did belong to the live connection) rather
        # than TaskStates tracking ownership itself — a stale terminate
        # after a reconnect never reaches this branch.
        #
        # M3 fix-round (2026-08-09, ふじ review): discard BEFORE the
        # broadcast below, not after. A client joining in the window
        # around this disconnect reads `TaskStates.snapshot()` from its
        # OWN process at some point relative to this one; the only
        # observable signal it has for "this agent's tasks are gone" is
        # either (a) this `disconnected` broadcast, if it was already
        # subscribed when this fires, or (b) its own snapshot read.
        # Discarding first guarantees: any snapshot read that lands AFTER
        # this broadcast is unconditionally post-purge (the same process
        # cannot reach the broadcast call before this GenServer.call
        # returns), so a client that missed the broadcast (joined too
        # late to see it) can never observe stale tasks either — its
        # later snapshot read is already clean. Discarding AFTER (the
        # original #170 order) left exactly that combination open: a
        # join whose snapshot read landed between broadcast and discard
        # got stale tasks it would never be told to drop, having already
        # missed the one broadcast for this disconnect.
        TaskStates.discard_for_agent(agent_id)

        disconnect = get_in(envelope, ["ext", "disconnect"])

        if not planned? and KaoiroServer.DisconnectAttribution.intentional?(disconnect) do
          case DeliveryStates.retire_owned_generation(
                 agent_id,
                 socket.assigns.delivery_generation,
                 delivery_owner(socket)
               ) do
            {:ok, _status} -> broadcast_delivery_status(agent_id)
            {:error, :stale_delivery_owner} -> :ok
          end
        end

        KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "envelope", envelope)
        # Only on an adopted disconnect: a stale terminate that lost the
        # entry to a reconnect must not tell peers the agent is gone.
        # ADR-0055 phase-33 Stage B: merge server-known disconnect into the
        # same timeline as wrapper-observed compact/resume events. `:planned`
        # means `reconnecting` was the peer-facing notice (a reconnect is
        # expected); `:unexpected` means the terminal `disconnected` was.
        case PeerConnectivity.disconnect(agent_id, ts, disconnect) do
          :planned ->
            SessionLifecycleEvents.append(agent_id, "reconnecting", nil, ts)

          :unexpected ->
            SessionLifecycleEvents.record_disconnect_event(agent_id, ts, disconnect)
        end

      :noop ->
        :ok
    end
  end

  def terminate(_reason, %Phoenix.Socket{}), do: :ok

  defp drop_oversized_directory_model(%{"ext" => %{"model" => model} = ext} = envelope)
       when is_binary(model) and byte_size(model) > @max_directory_model_bytes do
    {Map.put(envelope, "ext", Map.delete(ext, "model")), true}
  end

  defp drop_oversized_directory_model(envelope), do: {envelope, false}

  defp validate(envelope, agent_id) when is_map(envelope) do
    cond do
      missing = Enum.find(@frame_keys, &(not Map.has_key?(envelope, &1))) ->
        {:error, "missing key: #{missing}"}

      envelope["agent_id"] != agent_id ->
        {:error, "agent_id does not match topic"}

      :erlang.external_size(envelope) > @max_envelope_bytes ->
        {:error, "envelope too large"}

      envelope["type"] == "inter_agent_message" ->
        validate_live_inter_agent_payload(envelope["payload"])

      envelope["type"] == "task" ->
        validate_task_payload(envelope["payload"], agent_id)

      true ->
        :ok
    end
  end

  defp validate(_envelope, _agent_id), do: {:error, "envelope must be an object"}

  # issue #167 review M1: live ingress (this path) is exclusively
  # wrapper-origin — a server-synthesized notice (hard-limit escalate,
  # disconnected) is never submitted through `handle_in("envelope", ...)`;
  # the server constructs and pushes it directly (`deliver_synth_inter_agent`).
  # `turn_number=0` is reserved for that server provenance, so a wrapper
  # claiming it (or any non-positive value) here is either a bug or an
  # attempt to forge the server's reserved value and force a peer's
  # RECEIVING wrapper into believing the conversation was authoritatively
  # closed when it never was (split-brain: server=open, peer=closed).
  # Rejecting it structurally, before `preflight_inter_agent` /
  # `ConversationStates.record_message` ever run, closes that off
  # regardless of what the receiving wrapper does with a forged value that
  # slipped through. `validate_replayed_envelope/1` below intentionally
  # calls the unrestricted `validate_inter_agent_payload/1` directly — a
  # wrapper's own IA sidecar legitimately holds historical turn_number=0
  # rows from real server-synthesized notices it received.
  #
  # `payload.new_conversation` (issue #252) is validated HERE, not in the
  # shared `validate_inter_agent_payload/1`, for the same reason: a stored
  # sidecar row from before this field existed must still replay.
  #
  # ABSENCE is allowed (review, クロエ M1) — only a present-but-non-boolean
  # value is rejected. Requiring the key would hard-reject every live send
  # from a wrapper that predates issue #252, and that population is not
  # hypothetical: the Phoenix client owns reconnect/heartbeat
  # (wrapper/core/src/transport.ts), so an old wrapper survives a server
  # deploy and keeps pushing without ever restarting. ADR-0015 already
  # covers exactly this shape of client/server skew (`version` field) with
  # best-effort accept, not a hard block — the same instance the codebase
  # already exercises live (`refresh_engine_catalog: client declared
  # protocol version (absent); relaying as "0"`). `preflight_inter_agent/2`
  # treats an absent value as `true` (with a one-time-per-message
  # `Logger.warning`, see `warn_legacy_new_conversation_absent/0`) — this
  # is now the ONLY place that permissive default is allowed to live.
  # `ConversationStates.record_message/8` deliberately does NOT default
  # `new_conversation?` (director ruling, issue #252 delta 2巡目): every
  # caller of that internal API, this one included, must state the value
  # explicitly, so a future caller cannot silently reproduce this same
  # bug through the internal API instead of the wire.
  defp validate_live_inter_agent_payload(payload) do
    with :ok <- validate_inter_agent_payload(payload) do
      cond do
        not (is_integer(payload["turn_number"]) and payload["turn_number"] > 0) ->
          {:error, "invalid value: payload.turn_number"}

        Map.has_key?(payload, "new_conversation") and
            not is_boolean(payload["new_conversation"]) ->
          {:error, "invalid value: payload.new_conversation"}

        Enum.any?(
          ~w(delivery_authority work work_control_result notice_attribution),
          &Map.has_key?(payload, &1)
        ) ->
          field =
            Enum.find(
              ~w(delivery_authority work work_control_result notice_attribution),
              &Map.has_key?(payload, &1)
            )

          {:error, "invalid value: payload.#{field}"}

        true ->
          :ok
      end
    end
  end

  defp valid_delivery_modes?(%{
         "version" => "v1",
         "early" => early,
         "yield" => yield_mode,
         "stage_reports" => reports
       }) do
    early in ~w(fold steer hook none) and yield_mode in ~w(tool_boundary none) and
      is_boolean(reports)
  end

  defp valid_delivery_modes?(_), do: false

  # WorkStore keeps the join map as received, including `version` and any
  # extra key; the directory discloses only the three documented leaves.
  defp directory_delivery_modes(modes) do
    if valid_delivery_modes?(modes), do: Map.take(modes, ["early", "yield", "stage_reports"])
  end

  # Operator-input capability, separate from the inter-agent declaration so
  # a wrapper can accept early operator input without advertising early
  # peer delivery it cannot honour.
  defp valid_operator_input_modes?(%{"version" => "v1", "early" => early}),
    do: early in ~w(fold steer hook none)

  defp valid_operator_input_modes?(_), do: false

  defp require_work_control(socket),
    do: if(socket.assigns[:work_control], do: :ok, else: {:error, :work_control_unavailable})

  defp work_principal(socket), do: %{"kind" => "agent", "id" => socket.assigns.agent_id}

  # code-review (issue #170, round 1): `TaskStates` indexes/attributes every
  # task purely by `payload["agent_id"]` (self-contained per ADR-0047 F2),
  # never cross-checking it against the envelope's own topic-validated
  # `agent_id`. A mismatched payload.agent_id would file the task under the
  # wrong owner, so `WrapperChannel.terminate/2`'s
  # `TaskStates.discard_for_agent(agent_id)` (keyed by the REAL, connection-
  # owning agent_id) could never find and remove it — an orphaned entry that
  # grows the flat table forever. Reject at the frame boundary instead,
  # mirroring the `inter_agent_message` special case above.
  #
  # S1 fix-round (2026-08-09, ふじ review): beyond the agent_id match, also
  # validate ADR-0047 F2's other 3 required payload fields (task_id /
  # task_type / status non-empty strings) plus F1's `kind` enum and the
  # kind/status correspondence (started/updated carry status="running";
  # completed carries status in completed/failed/stopped) HERE, at the
  # frame boundary — a malformed task envelope must be rejected outright
  # (never reach `store_and_broadcast`) rather than sail through to a live
  # broadcast while `TaskStates.put/1`'s own defensive check quietly drops
  # it from the table. Leaving that inconsistency in place would let
  # operators see a task on the live wire that the snapshot never confirms
  # existed. Deliberately NOT relaxed for "trusted" wrappers — #165's
  # lesson (declared/self-reported values are forgeable) applies here too.
  defp validate_task_payload(%{"agent_id" => payload_agent_id} = payload, agent_id)
       when payload_agent_id == agent_id do
    with :ok <- require_task_field(payload, "task_id", @max_task_id_field_bytes),
         :ok <- require_task_field(payload, "task_type"),
         :ok <- require_task_kind_status(payload),
         :ok <- validate_tasklist_payload(payload) do
      :ok
    end
  end

  defp validate_task_payload(payload, _agent_id) when is_map(payload),
    do: {:error, "payload.agent_id does not match topic"}

  defp validate_task_payload(_payload, _agent_id), do: {:error, "payload must be an object"}

  defp require_task_field(payload, field, max_bytes \\ nil) do
    case Map.get(payload, field) do
      v when is_binary(v) and v != "" and (is_nil(max_bytes) or byte_size(v) <= max_bytes) ->
        :ok

      _ ->
        {:error, "invalid value: payload.#{field}"}
    end
  end

  defp require_task_kind_status(%{"kind" => kind, "status" => status}) do
    case {kind, status} do
      {k, "running"} when k in ["started", "updated"] -> :ok
      {"completed", s} when s in ["completed", "failed", "stopped"] -> :ok
      _ -> {:error, "invalid value: payload.kind/status combination"}
    end
  end

  defp require_task_kind_status(_payload), do: {:error, "invalid value: payload.kind"}

  # Keep both legacy reservations so neither side of the pair becomes a
  # current child task.
  defp validate_tasklist_payload(
         %{
           "task_type" => "tasklist",
           "task_id" => "tasklist",
           "kind" => "updated",
           "status" => "running"
         } = payload
       ),
       do: validate_tasklist_contents(payload)

  # Preserve the old reply for a reserved pair with a child lifecycle kind.
  defp validate_tasklist_payload(%{"task_type" => "tasklist", "task_id" => "tasklist"}),
    do: {:error, "tasklist requires payload.kind=updated and payload.status=running"}

  defp validate_tasklist_payload(%{"task_type" => "tasklist"}),
    do: {:error, "tasklist requires payload.task_id=tasklist"}

  defp validate_tasklist_payload(%{"task_id" => "tasklist"}),
    do: {:error, "payload.task_id=tasklist requires payload.task_type=tasklist"}

  defp validate_tasklist_payload(_payload), do: :ok

  # Validate even discarded snapshots before applying their session identity.
  defp validate_tasklist_contents(%{"items" => items} = payload) when is_list(items) do
    with :ok <- validate_tasklist_item_count(items),
         :ok <- validate_tasklist_items(items),
         :ok <- validate_tasklist_items_json_size(items),
         :ok <- validate_tasklist_omitted(payload) do
      :ok
    end
  end

  defp validate_tasklist_contents(_payload), do: {:error, "invalid value: payload.items"}

  defp validate_tasklist_item_count(items) when length(items) <= @max_tasklist_items, do: :ok

  defp validate_tasklist_item_count(_items),
    do: {:error, "payload.items exceeds tasklist item limit"}

  defp validate_tasklist_items(items) do
    if Enum.all?(items, &valid_tasklist_item?/1) do
      :ok
    else
      {:error, "invalid value: payload.items"}
    end
  end

  defp valid_tasklist_item?(%{"text" => text, "status" => status})
       when is_binary(text) and byte_size(text) <= @max_tasklist_item_text_bytes and
              status in ["pending", "in_progress", "completed"],
       do: true

  defp valid_tasklist_item?(_item), do: false

  # JSON byte length, rather than raw text byte lengths, is the real wire
  # bound: quotes/backslashes grow when Jason escapes them. `Jason.encode/1`
  # also keeps a direct caller with an otherwise-unencodable test value from
  # crashing the channel process.
  defp validate_tasklist_items_json_size(items) do
    case Jason.encode(items) do
      {:ok, json} when byte_size(json) <= @max_tasklist_items_json_bytes -> :ok
      {:ok, _json} -> {:error, "payload.items exceeds tasklist JSON byte limit"}
      {:error, _reason} -> {:error, "invalid value: payload.items"}
    end
  end

  defp validate_tasklist_omitted(%{"omitted" => omitted})
       when is_map(omitted) do
    case omitted do
      %{"count" => count, "completed" => completed}
      when is_integer(count) and count > 0 and is_integer(completed) and completed >= 0 and
             completed <= count ->
        :ok

      _ ->
        {:error, "invalid value: payload.omitted"}
    end
  end

  defp validate_tasklist_omitted(_payload), do: :ok

  defp fetch_reset_mode(%{"mode" => mode}) when mode in @session_reset_modes,
    do: {:ok, mode}

  defp fetch_reset_mode(_payload), do: {:error, :invalid_mode}

  # The reason never enters an instruction or runner payload. Bound it by the
  # channel's established inbound frame limit before copying it only to the
  # operator-gated lifecycle broadcast.
  defp fetch_reset_reason(%{"reason" => reason})
       when is_binary(reason) and byte_size(reason) <= @max_envelope_bytes,
       do: {:ok, reason}

  defp fetch_reset_reason(%{"reason" => _}), do: {:error, {:invalid_value, "reason"}}
  defp fetch_reset_reason(payload) when is_map(payload), do: {:ok, nil}

  @doc false
  def reset_request_reason(reason), do: SessionResetRequestReplyReasons.normalize(reason)

  defp begin_planned_reset(agent_id, request_id) do
    case PlannedDisconnects.begin(agent_id, request_id, :reset) do
      :ok ->
        :ok

      {:error, :agent_busy} = error ->
        # SessionResets allocates the request id and lock atomically with its
        # state/cooldown checks, so the planned-intent CAS necessarily comes
        # second. If another lifecycle command won that race, release exactly
        # this unrelayed reset before returning the established lifecycle
        # vocabulary to the requesting wrapper.
        _ = SessionResets.cancel(agent_id, request_id)
        error
    end
  end

  defp fetch_reset_envelope(agent_id) do
    case AgentStates.snapshot()[agent_id] do
      envelope when is_map(envelope) -> {:ok, envelope}
      _ -> {:error, :unsupported_session_reset}
    end
  end

  # issue #677 helpers. Shape failures collapse onto the closed peer reply
  # vocabulary: a target that is not an agent id is `unknown_agent`, a
  # request that names no grant is `reset_not_authorized` (no grant means
  # no authority, and the reply must not distinguish the two cases).
  defp fetch_peer_reset_target(%{"agent_id" => target}, _requester)
       when is_binary(target) do
    if AgentId.valid?(target), do: {:ok, target}, else: {:error, :unknown_agent}
  end

  defp fetch_peer_reset_target(_payload, _requester), do: {:error, :unknown_agent}

  defp fetch_peer_reset_grant(%{"work_id" => work_id, "expected_authority_epoch" => epoch})
       when is_binary(work_id) and work_id != "" and is_integer(epoch) and epoch >= 0,
       do: {:ok, work_id, epoch}

  defp fetch_peer_reset_grant(_payload), do: {:error, :reset_not_authorized}

  defp fetch_peer_reset_envelope(agent_id) do
    case AgentStates.snapshot()[agent_id] do
      envelope when is_map(envelope) -> {:ok, envelope}
      _ -> {:error, :unknown_agent}
    end
  end

  # Open conversations only (`peer_index` filters closed tombstones). The
  # requester's own open conversation with the target is allowed: its
  # PlannedDisconnects notices still reach the requester, and the result
  # arrives on the requester's topic regardless.
  defp require_no_third_party_conversation(target, requester_id) do
    case ConversationStates.peer_index() |> Map.get(target, []) |> List.delete(requester_id) do
      [] -> :ok
      _others -> {:error, :agent_in_conversation}
    end
  end

  defp fetch_kaoiro_state(%{"state" => state}) when is_binary(state), do: {:ok, state}
  defp fetch_kaoiro_state(_envelope), do: {:error, :agent_busy}

  defp require_reset_capability(envelope, mode) do
    caps = envelope |> Map.get("ext", %{}) |> Map.get("session_capabilities")

    with true <- is_map(caps),
         true <- Map.get(caps, "supports_session_reset") == true,
         modes when is_list(modes) and modes != [] <- Map.get(caps, "session_reset_modes"),
         true <- mode in modes do
      :ok
    else
      _ -> {:error, :unsupported_session_reset}
    end
  end

  defp started_reset_payload(agent_id, mode, request_id, previous_session_id, reason) do
    %{
      "request_id" => request_id,
      "agent_id" => agent_id,
      "mode" => mode,
      "origin" => "agent_self"
    }
    |> maybe_put_previous_session_id(previous_session_id)
    |> maybe_put_reason(reason)
  end

  defp maybe_put_previous_session_id(payload, sid) when is_binary(sid),
    do: Map.put(payload, "previous_session_id", sid)

  defp maybe_put_previous_session_id(payload, _sid), do: payload

  defp maybe_put_reason(payload, reason) when is_binary(reason),
    do: Map.put(payload, "reason", reason)

  defp maybe_put_reason(payload, _reason), do: payload

  # Decides whether an inter_agent_message may be accepted, WITHOUT
  # projecting or routing anything (ADR-0051 D3-1 step 1). Every reject
  # this server can produce for an IA is decided here, so the caller can
  # rely on "past this point the message is accepted" before it touches a
  # pane. Other types pass through as `:not_inter_agent`.
  #
  # `ConversationStates.record_message/6` checks the quota AND advances
  # the counters in one GenServer call. protocol-inter-agent lists the
  # counter update after the projection, but splitting the call to match
  # that order would open a TOCTOU between check and update — the quota
  # is one of the reject-deciding checks, so the atomic call belongs
  # here. The hard requirement (no reject-able check after the upsert)
  # holds either way.
  #
  # On quota overshoot the message still routes and is still displayed
  # (full observability); the escalate notice is returned for the caller
  # to emit after the projection, since it is a consequence of accepting,
  # not a reject.
  defp preflight_inter_agent(
         %{"type" => "inter_agent_message", "payload" => payload},
         from,
         protected?,
         work_enabled?,
         sender_modes,
         work_done_waits?
       ) do
    to = payload["to"]
    cid = payload["conversation_id"]
    body = payload["body"] || ""
    turn_number = payload["turn_number"]
    done? = get_in(payload, ["meta", "done"]) == true
    # issue #252: true when the SENDING wrapper's own conversation_id was
    # omitted by its caller and freshly allocated (see record_message/8) —
    # OR the field is simply absent, which this branch treats as a pre-#252
    # wrapper rather than a validation failure (review, クロエ M1). Only an
    # EXPLICIT `false` narrows this to "confirm the id already exists";
    # `validate_live_inter_agent_payload/1` already rejects a
    # present-but-non-boolean value, so the only two shapes reaching here
    # are absent, `true`, or `false`.
    new_conversation? =
      case payload do
        %{"new_conversation" => false} -> false
        %{"new_conversation" => true} -> true
        _ -> warn_legacy_new_conversation_absent()
      end

    cond do
      to == from ->
        {:error, :self_routing}

      not AgentStates.known?(to) ->
        {:error, :unknown_agent}

      # Before the bounce tracking below, so a refused cross-room send
      # registers no later reachability notice (issue #537). The record in
      # ConversationStates checks again; this one only refuses early.
      room_error = room_error(from, to) ->
        {:error, room_error}

      true ->
        # Active detection and target registration are one state-machine
        # call. A concurrent close that wins makes this return :noop and the
        # message continues normally; peer_reconnecting is never returned
        # before its eventual close-notice target has been adopted.
        case KaoiroServerWeb.PeerConnectivity.track_bounce(to, cid, from) do
          {:tracked, _intent} ->
            {:error, :peer_reconnecting}

          {:capacity, _intent} ->
            # No target slot means no later close notice can be promised.
            # Keep this distinct from peer_reconnecting so the sender gets a
            # terminal tool rejection rather than waiting for a notice that
            # will deliberately never be emitted for this attempt.
            Logger.warning(
              "planned reconnecting target cap hit for #{to}: " <>
                "rejecting preflight bounce; " <>
                "max_targets=#{PlannedDisconnects.max_unreachable_notices()}"
            )

            {:error, :peer_reconnecting_capacity}

          :noop ->
            # issue #257: `known?` alone does not mean reachable -- an
            # unexpectedly disconnected target (no active planned intent,
            # so track_bounce above returned :noop) would otherwise reach
            # record_message and get accepted, but the disconnect event
            # that could ever trigger claim_unreachable_targets already
            # fired (or never will while it stays down), so no notice
            # follows and the send silently drops. Reject here, before the
            # message touches ConversationStates/DeliveryStates, so the
            # sender's tool result is the only signal it needs.
            if not AgentStates.connected?(to) do
              disconnect =
                case AgentStates.get_envelope(to) do
                  %{} = envelope -> get_in(envelope, ["ext", "disconnect"])
                  nil -> nil
                end

              if DisconnectAttribution.valid?(disconnect),
                do: {:error, {:disconnected, disconnect}},
                else: {:error, :disconnected}
            else
              with {:ok, admission} <-
                     KaoiroServer.InterAgentReplyBasis.admission(payload, protected?),
                   {:ok, reservation} <- DeliveryStates.reserve(to, self()) do
                principal = %{"kind" => "agent", "id" => from}
                operation = payload["work_control"]

                context = %{
                  recipient: to,
                  conversation_id: cid,
                  turn_number: turn_number,
                  new_conversation?: new_conversation?,
                  new_conversation_declared?: payload["new_conversation"] == true,
                  work_id: payload["work_id"],
                  delivery_intent: payload["delivery_intent"] || "normal"
                }

                context =
                  if payload["delivery_intent"] == "yield" and operation != nil do
                    Map.put(context, :yield_request, %{
                      recipient: to,
                      conversation_id: cid,
                      turn_number: turn_number,
                      work_id: payload["work_id"],
                      epoch: payload["expected_authority_epoch"]
                    })
                  else
                    context
                  end

                with :ok <- validate_sender_features(payload, sender_modes, work_enabled?),
                     {:ok, {work_result, intent_decision}} <-
                       prepare_work_operation(
                         operation,
                         work_enabled?,
                         principal,
                         context,
                         {cid, from, to, body, turn_number, done?, new_conversation?, admission}
                       ),
                     {:ok, authority} <-
                       prepare_delivery_intent(
                         payload,
                         sender_modes,
                         principal,
                         to,
                         cid,
                         turn_number,
                         intent_decision,
                         reservation
                       ),
                     record_result <-
                       ConversationStates.record_bound_delivery(
                         cid,
                         from,
                         to,
                         body,
                         turn_number,
                         done?,
                         new_conversation?,
                         admission,
                         work_evidence(work_result, context, work_done_waits?)
                       ) do
                  case record_result do
                    # Within limits. `:both_done` means every participating agent
                    # has now signalled done; the tracker has already closed the
                    # entry into a tombstone atomically (issue #167; spec MUST: 両
                    # owner-side done で対話完了). No extra close needed.
                    {:ok, entry_ref} ->
                      {:ok, {:accept, to, nil, reservation, work_result, authority, entry_ref}}

                    ok when ok in [:ok, :both_done] ->
                      {:ok, {:accept, to, nil, reservation, work_result, authority, nil}}

                    {:exceeded, reason} ->
                      {:ok,
                       {:accept, to, {cid, from, to, reason}, reservation, work_result, authority,
                        nil}}

                    # Cross-conversation pollution attempt, global cap reached,
                    # or an explicitly-named conversation_id with no entry at all
                    # (issue #252): reject at the routing boundary.
                    {:error, reason} ->
                      conversation_error = conversation_error(reason)

                      if work_result do
                        _ =
                          work_store_or_nil(fn ->
                            WorkStore.note_delivery(
                              principal,
                              work_result.operation_id,
                              %{
                                status: "not_recorded",
                                reason: conversation_error
                              },
                              authority[:yield_token]
                            )
                          end)
                      else
                        if authority[:yield_token],
                          do:
                            work_store_or_nil(fn ->
                              WorkStore.drop_yield(authority.yield_token)
                            end)
                      end

                      :ok = DeliveryStates.release(reservation)

                      if work_result do
                        {:error,
                         %{
                           reason: "work_applied_message_rejected",
                           send_not_attempted: true,
                           details: %{
                             work_control_result: work_result,
                             conversation_error: conversation_error
                           }
                         }}
                      else
                        {:error, reason}
                      end
                  end
                else
                  {:error, reason} ->
                    :ok = DeliveryStates.release(reservation)
                    {:error, reason}
                end
              end
            end
        end
    end
  end

  defp preflight_inter_agent(_envelope, _from, _protected?, _work_enabled?, _modes, _waits),
    do: {:ok, :not_inter_agent}

  # Only after work admission. Yield need not have established a link.
  defp work_evidence(result, context, waits?) do
    id =
      cond do
        result -> result.work.work_id
        context.delivery_intent != "yield" -> context.work_id
        true -> nil
      end

    %{id: id, complete?: match?(%{op: "complete"}, result), waits?: waits?}
  end

  defp room_error(from, to) do
    case Rooms.same_room(from, to) do
      :ok -> nil
      {:error, reason} -> reason
    end
  end

  defp prepare_work_operation(
         nil,
         true,
         principal,
         %{work_id: work_id, delivery_intent: intent} = context,
         message
       )
       when is_binary(work_id) and intent != "yield" do
    with :ok <- preview_work_message(message),
         {:ok, _work} <-
           WorkStore.link(
             principal,
             work_id,
             Map.put(context, :new_conversation?, context.new_conversation_declared?)
           ) do
      {:ok, {nil, nil}}
    else
      {:error, {:work_capacity, capacity}} ->
        {:error,
         %{reason: "work_capacity", send_not_attempted: true, details: %{capacity: capacity}}}

      {:error, reason} ->
        {:error, %{reason: conversation_error(reason), send_not_attempted: true}}
    end
  catch
    :exit, _ ->
      {:error,
       %{
         reason: "work_outcome_unknown",
         send_not_attempted: true,
         details: %{work_id: work_id, conversation_id: context.conversation_id}
       }}
  end

  defp prepare_work_operation(nil, _enabled?, _principal, _context, _message),
    do: {:ok, {nil, nil}}

  defp prepare_work_operation(_operation, false, _principal, _context, _message),
    do: {:error, :work_control_unavailable}

  defp prepare_work_operation(
         %{"op" => op, "operation_id" => operation_id} = operation,
         true,
         principal,
         context,
         message
       )
       when is_binary(op) and is_binary(operation_id) do
    digest = WorkStore.digest(operation)

    lookup =
      try do
        WorkStore.lookup(principal, operation_id, digest)
      catch
        :exit, _ -> {:error, work_outcome_unknown(operation_id)}
      end

    case lookup do
      {:ok, receipt} ->
        {:error, duplicate_work_reply(receipt)}

      {:error, :unknown_operation} ->
        with :ok <- preview_work_message(message) do
          if context[:work_id] != nil and context.work_id != operation["work_id"],
            do: {:error, :work_carriage_invalid},
            else: apply_work_operation(principal, operation, context)
        end

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp prepare_work_operation(_, _, _, _, _), do: {:error, :work_state_conflict}

  defp preview_work_message({cid, from, to, body, turn, done?, new?, admission}) do
    case ConversationStates.preview_bound_message(
           cid,
           from,
           to,
           body,
           turn,
           done?,
           new?,
           admission
         ) do
      {:error, reason} -> {:error, reason}
      _ -> :ok
    end
  end

  defp apply_work_operation(principal, operation, context) do
    try do
      case WorkStore.apply(principal, operation, context) do
        {:ok, result} ->
          {:ok, {result, nil}}

        {:ok, result, intent_decision} ->
          {:ok, {result, intent_decision}}

        {:duplicate, receipt} ->
          {:error, duplicate_work_reply(receipt)}

        {:error, :unsupported_work_operation} ->
          {:error,
           %{
             reason: "unsupported_work_operation",
             send_not_attempted: true,
             details: %{operation_id: operation["operation_id"], delivery: "not_recorded"}
           }}

        {:error, reason} ->
          {:error, reason}
      end
    catch
      :exit, _ ->
        {:error, work_outcome_unknown(operation["operation_id"])}
    end
  end

  defp duplicate_work_reply(receipt) do
    result = Map.put(receipt.result, :deduplicated, true)

    %{
      reason: "work_operation_deduplicated",
      send_not_attempted: true,
      details: %{work_control_result: result, delivery: receipt_delivery_status(receipt)}
    }
  end

  defp work_outcome_unknown(operation_id) do
    %{
      reason: "work_outcome_unknown",
      send_not_attempted: true,
      details: %{operation_id: operation_id}
    }
  end

  defp receipt_delivery_status(receipt) do
    case receipt[:delivery] do
      %{status: status} when status in ~w(recorded not_recorded) -> status
      %{"status" => status} when status in ~w(recorded not_recorded) -> status
      _ -> "unknown"
    end
  end

  defp conversation_error(%{reason: reason}) when is_binary(reason), do: reason
  defp conversation_error(%{"reason" => reason}) when is_binary(reason), do: reason
  defp conversation_error(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp conversation_error(reason) when is_binary(reason), do: reason

  defp work_store_or_nil(fun) do
    try do
      fun.()
    catch
      :exit, _ -> nil
    end
  end

  defp validate_sender_features(payload, modes, work_enabled?) do
    intent = payload["delivery_intent"] || "normal"

    cond do
      intent not in ~w(normal early yield) ->
        {:error, "invalid value: payload.delivery_intent"}

      intent != "normal" and modes == nil ->
        {:error, "invalid value: payload.delivery_intent"}

      (Map.has_key?(payload, "work_id") or Map.has_key?(payload, "work_control")) and
          not work_enabled? ->
        {:error, "invalid value: payload.work_control"}

      true ->
        :ok
    end
  end

  defp prepare_delivery_intent(
         payload,
         _sender_modes,
         sender,
         recipient,
         cid,
         turn,
         intent_decision,
         reservation
       ) do
    requested = payload["delivery_intent"] || "normal"

    policy =
      if requested != "normal", do: KaoiroServer.DeliveryPolicyAdmission.snapshot(recipient)

    modes = if policy && policy.owner, do: policy.owner.modes
    recipient_modes = if policy && policy.owner, do: {:ok, modes}, else: :unavailable

    base = %{requested: requested, granted: requested}

    {granted, reason, token} =
      case requested do
        "yield" when recipient_modes == :unavailable ->
          {"early", "yield_token_unavailable", nil}

        "yield" ->
          try do
            decision =
              intent_decision ||
                WorkStore.admit_yield(
                  sender,
                  recipient,
                  cid,
                  turn,
                  payload["work_id"],
                  payload["expected_authority_epoch"]
                )

            case decision do
              {:ok, token} -> {"yield", nil, token.yield_token}
              {:error, reason} -> {"early", to_string(reason), nil}
            end
          catch
            :exit, _ -> {"early", "yield_token_unavailable", nil}
          end

        _ ->
          {requested, nil, nil}
      end

    {granted, reason} =
      cond do
        granted == "yield" and (modes == nil or modes["yield"] == "none") ->
          if modes == nil,
            do: {"normal", "recipient_legacy"},
            else:
              if(modes["early"] == "none",
                do: {"normal", "unsupported_by_recipient"},
                else: {"early", "unsupported_by_recipient"}
              )

        granted == "early" and recipient_modes == :unavailable ->
          {"normal", "yield_token_unavailable"}

        granted == "early" and (modes == nil or modes["early"] == "none") ->
          {"normal", if(modes == nil, do: "recipient_legacy", else: "unsupported_by_recipient")}

        true ->
          {granted, reason}
      end

    {granted, reason} =
      if requested != "normal" and policy.denial != nil,
        do: {"normal", policy.denial},
        else: {granted, reason}

    {granted, reason} =
      if granted == "early" do
        config = Application.get_env(:kaoiro_server, :delivery_intent, [])

        case DeliveryStates.reserve_early(
               sender["id"],
               recipient,
               reservation,
               config[:early_pending_per_pair],
               config[:early_pending_per_recipient]
             ) do
          :ok -> {granted, reason}
          {:error, :early_quota} -> {"normal", "early_quota"}
          {:error, _} -> {"normal", "early_quota"}
        end
      else
        {granted, reason}
      end

    if token && granted != "yield",
      do: work_store_or_nil(fn -> WorkStore.drop_yield(token) end)

    result = %{base | granted: granted}
    result = if reason, do: Map.put(result, :downgrade, reason), else: result
    result = if granted == "yield", do: Map.put(result, :yield_token, token), else: result

    result =
      if is_binary(payload["work_id"]),
        do: Map.put(result, :work_id, payload["work_id"]),
        else: result

    result =
      if is_integer(payload["expected_authority_epoch"]),
        do: Map.put(result, :authority_epoch, payload["expected_authority_epoch"]),
        else: result

    {:ok, result}
  end

  # Mirrors warn_relayed_version/3 in agents_channel.ex (ADR-0015 best-effort
  # accept) for the same shape of client/server skew: a wrapper that predates
  # issue #252 never learned to send `new_conversation`, and the Phoenix
  # client owns reconnect/heartbeat (wrapper/core/src/transport.ts), so such
  # a wrapper survives a server redeploy without restarting and keeps
  # pushing without the field. Not a hard limit on how long this is
  # honoured -- once every connected wrapper is confirmed to be issue-#252-
  # or-later, `validate_live_inter_agent_payload/1` can go back to requiring
  # the key (see docs/reference/inter-agent/conversation-admission.md).
  defp warn_legacy_new_conversation_absent do
    Logger.warning(
      "inter_agent_message: client declared new_conversation (absent); " <>
        "accepting as true (legacy best-effort accept)"
    )

    true
  end

  # ADR-0015 stage 2 receiver rule for wrapper -> server control messages.
  # A wrapper already authenticated for this topic may be an older build, so
  # absence and mismatch warn but never block its existing control flow.
  defp warn_on_wrapper_version_mismatch(%{"version" => "0"}, _event), do: :ok

  defp warn_on_wrapper_version_mismatch(%{"version" => _}, event)
       when event in ["sheet_target", "report_state", "put_panel"] do
    Logger.warning("#{event}: wrapper declared protocol version [FILTERED], accepting as 0")
  end

  defp warn_on_wrapper_version_mismatch(%{"version" => version}, event) do
    Logger.warning(
      "#{event}: wrapper declared protocol version " <>
        inspect(version, printable_limit: 64, limit: 8) <>
        "; accepting as \"0\" (ADR-0015 best-effort accept)"
    )
  end

  defp warn_on_wrapper_version_mismatch(_payload, event) do
    Logger.warning(
      "#{event}: wrapper declared protocol version (absent); " <>
        "accepting as \"0\" (ADR-0015 best-effort accept)"
    )
  end

  # Envelope validation rejects a missing frame key before the payload can be
  # accepted. This only reports a present-but-skewed value, so malformed
  # envelopes do not produce a second, misleading best-effort warning.
  defp warn_on_envelope_version_mismatch(%{"version" => "0"}, _event), do: :ok

  defp warn_on_envelope_version_mismatch(%{"version" => version}, event) do
    Logger.warning(
      "#{event}: wrapper declared protocol version " <>
        inspect(version, printable_limit: 64, limit: 8) <>
        "; accepting as \"0\" (ADR-0015 best-effort accept)"
    )
  end

  defp warn_on_envelope_version_mismatch(_payload, _event), do: :ok

  defp push_to_wrapper(to, envelope) do
    KaoiroServerWeb.Endpoint.broadcast("wrapper:#{to}", "envelope", envelope)
  end

  # Synthesizes a server-derived escalate-to-user envelope (agent_id=server)
  # so both wrappers and every operator dashboard see the auto-termination.
  # The envelope is recipient-addressed: each side gets its own envelope with
  # payload.to == that recipient so (a) any future receiver-side payload.to
  # self-check works, and (b) each recipient's wrapper records it in its own
  # sidecar and restores it into its own pane.
  defp broadcast_escalate({cid, from, to, reason}) do
    ts = DateTime.utc_now() |> DateTime.to_iso8601()

    for recipient <- [from, to] do
      SynthEnvelope.deliver(recipient, synth_escalate_envelope(cid, recipient, reason, ts))
    end
  end

  defp synth_escalate_envelope(cid, recipient, reason, ts) do
    SynthEnvelope.build(
      %{
        "to" => recipient,
        "conversation_id" => cid,
        "turn_number" => 0,
        "kind" => "escalate-to-user",
        "body" => "conversation auto-terminated: #{reason}",
        "meta" => %{"done" => true, "propose_next" => ""},
        "owner" => %{"kind" => "user", "id" => "system"}
      },
      ts
    )
  end

  # Ingress stamps are Elixir 2-tuples but must survive JSON, so the wire
  # form is a 2-element integer array (ADR-0051 D3-4 / protocol.md). Same
  # shape everywhere: delivered envelope, acceptance ack, sidecar row,
  # `replay_ia` item. (Envelope building + delivery for server-synthesized
  # IA notices moved to `KaoiroServerWeb.SynthEnvelope` — issue #211 — but
  # `encode_stamp/1` stays here too since the live ingress path above
  # (`:619`) also needs it.)
  defp encode_stamp({us, seq}), do: [us, seq]

  defp decode_stamp([us, seq]) when is_integer(us) and is_integer(seq), do: {:ok, {us, seq}}
  defp decode_stamp(_), do: :error

  # One restored row. Everything about it is untrusted host-local data, so
  # each step fails CLOSED (drop the row, keep replaying the rest):
  #  - a missing / malformed stamp cannot be re-derived, and falling back
  #    to the wrapper's wire `ts` would re-introduce the clock-skew bug
  #    the ingress-order domain exists to kill (D3-4);
  #  - a row already hidden by this pane's clear watermark must not come
  #    back;
  #  - a structurally invalid envelope must not enter the projection the
  #    live path validates on the way in.
  # Deliberately NO `agent_id == topic` check: a receiver pane legitimately
  # holds envelopes authored by the peer or by "server".
  defp replay_ia_item(pane_agent_id, %{"envelope" => envelope, "ingress_stamp" => raw}, bound)
       when is_map(envelope) do
    with {:ok, stamp} <- decode_stamp(raw),
         :ok <- validate_replayed_envelope(envelope),
         false <- ClearWatermarks.hidden?(bound, stamp, envelope) do
      _ = AgentStates.upsert_ia(pane_agent_id, stamp, envelope)

      # ADR-0051 D3-3 追補: a dashboard that was ALREADY connected when the
      # replay ran has just been told to drop its IA (`history_reset` now
      # sends `preserve_inter_agent: false`), and nothing else would ever
      # put them back before an F5 — the projection upsert alone is
      # invisible to a live client. This is display fan-out only, none of
      # the routing D3-3 forbids.
      #
      # ふじ 30-10 must-fix M2: it rides its OWN event carrying the pane,
      # not the ordinary `envelope`. An `envelope` has no pane field, so the
      # client widens it to `agent_id ∪ payload.to` — which drops a restored
      # row into an offline peer's pane that a reload does NOT show, and
      # crosses the own-pane boundary the per-pane projection exists to
      # draw. The pane here is the replaying wrapper's channel assign; the
      # payload never gets a say in it.
      KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "history_replay_envelope", %{
        "pane_agent_id" => pane_agent_id,
        "envelope" => envelope
      })

      :ok
    else
      _ -> :ok
    end
  end

  defp replay_ia_item(_pane_agent_id, _item, _bound), do: :ok

  defp validate_replayed_envelope(envelope) do
    cond do
      missing = Enum.find(@frame_keys, &(not Map.has_key?(envelope, &1))) ->
        {:error, "missing key: #{missing}"}

      envelope["type"] != "inter_agent_message" ->
        {:error, "invalid value: type"}

      :erlang.external_size(envelope) > @max_envelope_bytes ->
        {:error, "envelope too large"}

      true ->
        validate_inter_agent_payload(envelope["payload"])
    end
  end

  # Structural check on the inter-agent payload. The body text is left
  # opaque per docs/reference/inter-agent/messages.md; only the routing/quota fields
  # need to be present and well-shaped.
  defp validate_inter_agent_payload(%{} = payload) do
    cond do
      not is_binary(payload["to"]) or not AgentId.valid?(payload["to"]) ->
        {:error, "invalid value: payload.to"}

      not Map.has_key?(payload, "conversation_id") ->
        {:error, "missing key: payload.conversation_id"}

      not is_binary(payload["conversation_id"]) ->
        {:error, "invalid value: payload.conversation_id"}

      not Map.has_key?(payload, "turn_number") ->
        {:error, "missing key: payload.turn_number"}

      not is_integer(payload["turn_number"]) ->
        {:error, "invalid value: payload.turn_number"}

      payload["kind"] not in @inter_agent_kinds ->
        {:error, "invalid value: payload.kind"}

      not Map.has_key?(payload, "body") ->
        {:error, "missing key: payload.body"}

      not is_binary(payload["body"]) ->
        {:error, "invalid value: payload.body"}

      not valid_inter_agent_meta?(payload["meta"], payload["kind"]) ->
        {:error, "invalid value: payload.meta"}

      not valid_inter_agent_owner?(payload["owner"]) ->
        {:error, "invalid value: payload.owner"}

      not valid_inter_agent_error?(payload["error"]) ->
        {:error, "invalid value: payload.error"}

      true ->
        :ok
    end
  end

  defp validate_inter_agent_payload(_), do: {:error, "missing key: payload"}

  defp valid_inter_agent_meta?(%{"done" => done, "propose_next" => pn} = meta, "reject")
       when is_boolean(done) and is_binary(pn) do
    is_binary(meta["reject_reason"]) and meta["reject_reason"] != ""
  end

  defp valid_inter_agent_meta?(%{"done" => done, "propose_next" => pn}, _kind)
       when is_boolean(done) and is_binary(pn),
       do: true

  defp valid_inter_agent_meta?(_meta, _kind), do: false

  defp valid_inter_agent_owner?(%{"kind" => kind, "id" => id})
       when kind in ["user", "agent"] and is_binary(id),
       do: true

  defp valid_inter_agent_owner?(_), do: false

  # Optional 応答不能 notice (#127). Absent on ordinary messages. Shape only:
  # `code` is an open string whose meaning belongs to the receiving agent,
  # not to the server (protocol-inter-agent Constraints carve-out).
  defp valid_inter_agent_error?(nil), do: true

  defp valid_inter_agent_error?(%{"code" => code, "message" => message}),
    do: is_binary(code) and code != "" and is_binary(message)

  defp valid_inter_agent_error?(_), do: false
end
