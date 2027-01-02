defmodule KaoiroServerWeb.WrapperChannelTest do
  use KaoiroServerWeb.ChannelCase, async: false

  import KaoiroServer.OAuthAllowlistFixture
  import KaoiroServer.TestTeardown
  import ExUnit.CaptureLog

  alias KaoiroServer.AgentDirectory
  alias KaoiroServer.AgentStates
  alias KaoiroServer.AgentActivity
  alias KaoiroServer.Auth
  alias KaoiroServer.ConversationStates
  alias KaoiroServer.DeliveryPolicies
  alias KaoiroServer.DeliveryStates
  alias KaoiroServer.HostRegistry
  alias KaoiroServer.PeerSessionResetReplyReasons
  alias KaoiroServer.PlannedDisconnects
  alias KaoiroServer.SessionLifecycleEvents
  alias KaoiroServer.SessionPointers
  alias KaoiroServer.SessionResetRequestReplyReasons
  alias KaoiroServer.SessionStarts
  alias KaoiroServer.TaskStates
  alias KaoiroServer.TestTimeouts
  alias KaoiroServer.TokenDenylist
  alias KaoiroServer.TransportLimits
  alias KaoiroServer.WorkStore
  alias KaoiroServer.WrapperBuildInfos
  alias KaoiroServerWeb.WrapperChannel

  require Phoenix.ChannelTest

  # Source: wrapper/core/src/transport.ts SESSION_RESET_ERROR_REASONS. This
  # is the complete reply vocabulary, not the broader lifecycle vocabulary.
  # CI cross-checks this server source of truth against the wrapper source.
  defp session_reset_request_reply_reasons,
    do: MapSet.new(SessionResetRequestReplyReasons.values())

  defp assert_session_reset_request_error(ref, expected) do
    assert_reply ref, :error, %{reason: reason}
    assert reason == expected
    assert MapSet.member?(session_reset_request_reply_reasons(), reason)
  end

  defp envelope(agent_id, state) do
    %{
      "version" => "0",
      "agent_id" => agent_id,
      "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
      "ts" => "2026-06-11T00:00:00Z",
      "type" => "state_change",
      "state" => state,
      "payload" => %{},
      "ext" => %{}
    }
  end

  defp task_envelope(agent_id, payload) do
    %{
      "version" => "0",
      "agent_id" => agent_id,
      "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
      "ts" => "2026-08-10T00:00:00Z",
      "type" => "task",
      "state" => "tool_running",
      "payload" => payload,
      "ext" => %{}
    }
  end

  defp legacy_tasklist_payload(agent_id) do
    %{
      "kind" => "updated",
      "agent_id" => agent_id,
      "task_id" => "tasklist",
      "task_type" => "tasklist",
      "status" => "running",
      "items" => []
    }
  end

  defp append_pending_boundary(socket, agent_id) do
    assert_reply push(socket, "envelope", envelope(agent_id, "idle")), :ok

    marker =
      Map.merge(envelope(agent_id, "idle"), %{
        "type" => "session_boundary",
        "payload" => %{"mode" => "new", "request_id" => "legacy-reset", "to_session_id" => nil}
      })

    assert :ok = AgentStates.append_boundary(agent_id, marker)
  end

  defp assert_rejected_legacy_tasklists(socket, agent_id, cases) do
    SessionPointers.record(agent_id, "before", "/launch", "claude-code")
    prior_pointer = SessionPointers.get(agent_id)
    assert {:ok, boundary} = SessionStarts.advance_transition(agent_id, nil)
    append_pending_boundary(socket, agent_id)
    prior_history = AgentStates.histories()[agent_id]

    for {{message, reason}, index} <- Enum.with_index(cases) do
      ref = push(socket, "envelope", Map.put(message, "session_id", "rejected-#{index}"))
      assert_reply ref, :error, %{reason: ^reason}
    end

    assert SessionPointers.get(agent_id) == prior_pointer
    assert SessionStarts.get(agent_id) == boundary
    assert AgentStates.histories()[agent_id] == prior_history
    assert :sys.get_state(AgentStates).agents[agent_id].pending_boundary_patch == "legacy-reset"
    assert TaskStates.snapshot() == %{}
  end

  defp assert_legacy_session_reopen(scenario) do
    Process.flag(:trap_exit, true)
    agent_id = "test.tasklist-#{scenario}"

    if scenario != :first,
      do: SessionPointers.record(agent_id, "before", "/launch", "claude-code")

    socket = join_wrapper(agent_id)

    prior_boundary =
      if scenario == :pending do
        assert {:ok, pending} =
                 SessionStarts.advance_transition(agent_id, nil, "before", SessionStarts)

        append_pending_boundary(socket, agent_id)
        pending
      end

    message =
      agent_id
      |> task_envelope(legacy_tasklist_payload(agent_id))
      |> Map.put("session_id", "after")

    assert_reply push(socket, "envelope", message), :ok

    case scenario do
      :first ->
        assert SessionStarts.get(agent_id) == nil

      :changed ->
        assert {{_, _}, _, "after"} = SessionStarts.get(agent_id)

      :pending ->
        {order, display, nil} = prior_boundary
        assert SessionStarts.get(agent_id) == {order, display, "after"}

        [marker] =
          Enum.filter(AgentStates.histories()[agent_id], &(&1["type"] == "session_boundary"))

        assert marker["payload"]["to_session_id"] == "after"
        assert :sys.get_state(AgentStates).agents[agent_id].pending_boundary_patch == nil
    end

    :ok = close(socket)
    assert %{session_id: "after"} = SessionPointers.get(agent_id)
    boundary = SessionStarts.get(agent_id)

    for store <- [SessionPointers, SessionStarts] do
      assert :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, store)
      assert {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, store)
    end

    assert %{session_id: "after"} = SessionPointers.get(agent_id)
    assert SessionStarts.get(agent_id) == boundary

    replay = join_wrapper(agent_id)
    assert_reply push(replay, "envelope", message), :ok
    assert %{session_id: "after"} = SessionPointers.get(agent_id)
    assert SessionStarts.get(agent_id) == boundary
  end

  defp production_reply_frame_bytes(topic, payload) do
    reply = %Phoenix.Socket.Reply{
      topic: topic,
      status: :ok,
      payload: payload,
      join_ref: nil,
      ref: nil
    }

    {:socket_push, :text, encoded} = Phoenix.Socket.V2.JSONSerializer.encode!(reply)
    IO.iodata_length(encoded)
  end

  # 50 text fields of exactly 256 raw bytes stay below the JSON ceiling.
  # Replacing an `a` with `"` adds exactly one escaped JSON byte, so this
  # builds an exact boundary (or its limit+1 sibling) without relaxing the
  # independent per-item text limit.
  defp tasklist_items_with_quote_count(quote_count) do
    {items, 0} =
      Enum.map_reduce(1..50, quote_count, fn _index, remaining_quotes ->
        quotes = min(remaining_quotes, 256)

        {%{
           "text" => String.duplicate("\"", quotes) <> String.duplicate("a", 256 - quotes),
           "status" => "pending"
         }, remaining_quotes - quotes}
      end)

    items
  end

  defp join_wrapper(agent_id, persona_id \\ "default", params \\ %{}) do
    {_reply, socket} = join_wrapper_with_reply(agent_id, persona_id, params)
    socket
  end

  # ADR-0051 D2: the join reply carries the hydration verdict, so tests that
  # exercise the handshake need it rather than just the socket.
  defp join_wrapper_with_reply(agent_id, persona_id \\ "default", params \\ %{}) do
    params =
      agent_id
      |> delivery_join_params()
      |> Map.merge(params)
      |> Map.put("persona_id", persona_id)

    {:ok, reply, socket} =
      KaoiroServerWeb.WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(WrapperChannel, "wrapper:" <> agent_id, params)

    {reply, socket}
  end

  defp delivery_join_params(generation) do
    %{
      "inter_agent_delivery_ack" => "dispatch-v1",
      "delivery_resync" => "skip-v1",
      "delivery_generation" => generation
    }
  end

  test "delivery join echoes current incarnation after same-generation reconnect" do
    Process.flag(:trap_exit, true)
    id = "test.delivery-incarnation-join"
    on_exit(fn -> DeliveryStates.delete(id) end)

    params = %{
      "inter_agent_delivery_ack" => "dispatch-v1",
      "delivery_resync" => "skip-v1",
      "delivery_generation" => "generation"
    }

    {first, socket} = join_wrapper_with_reply(id, "default", params)
    assert is_binary(first["inter_agent_delivery_incarnation"])
    assert first["inter_agent_delivery_incarnation"] == DeliveryStates.incarnation(id)
    :ok = close(socket)
    {second, _socket} = join_wrapper_with_reply(id, "default", params)
    assert second["inter_agent_delivery_incarnation"] == first["inter_agent_delivery_incarnation"]
  end

  test "V46b old incarnation cannot claim a current yield token" do
    Process.flag(:trap_exit, true)
    recipient = "test.yield-incarnation-recipient"
    director = "test.yield-incarnation-director"
    cid = "yield-incarnation-#{System.unique_integer([:positive])}"
    on_exit(fn -> DeliveryStates.delete(recipient) end)

    {reply, channel} =
      join_wrapper_with_reply(recipient, "default", %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_resync" => "skip-v1",
        "delivery_generation" => "generation"
      })

    incarnation = reply["inter_agent_delivery_incarnation"]
    director_principal = %{"kind" => "agent", "id" => director}
    recipient_principal = %{"kind" => "agent", "id" => recipient}

    op_id = fn ->
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"
    end

    assert {:ok, %{work: nomination}} =
             KaoiroServer.WorkStore.apply(
               director_principal,
               %{"op" => "assign", "operation_id" => op_id.(), "title" => cid},
               %{
                 recipient: recipient,
                 conversation_id: cid,
                 turn_number: 1,
                 new_conversation?: true
               }
             )

    assert {:ok, %{work: active}} =
             KaoiroServer.WorkStore.apply(
               recipient_principal,
               %{
                 "op" => "accept_assignment",
                 "operation_id" => op_id.(),
                 "work_id" => nomination.work_id
               },
               %{recipient: director, conversation_id: cid, turn_number: 2}
             )

    assert {:ok, token} =
             KaoiroServer.WorkStore.admit_yield(
               director_principal,
               recipient,
               cid,
               3,
               active.work_id,
               active.authority_epoch
             )

    assert 1 =
             DeliveryStates.issue_synthetic(
               recipient,
               %{sender: director, conversation_id: cid, turn_number: 3}
             )

    request = %{
      "version" => "0",
      "generation" => "generation",
      "incarnation" => "old-incarnation",
      "yield_token" => token.yield_token,
      "conversation_id" => cid,
      "turn_number" => 3,
      "work_id" => active.work_id,
      "authority_epoch" => active.authority_epoch
    }

    assert_reply push(channel, "yield_claim", request), :ok, %{
      granted: false,
      reason: :stale_channel
    }

    assert :sys.get_state(KaoiroServer.WorkStore).yield_tokens[token.yield_token].state ==
             "unclaimed"

    assert_reply push(channel, "yield_claim", %{request | "incarnation" => incarnation}), :ok, %{
      granted: true
    }

    claimed_at =
      :sys.get_state(KaoiroServer.WorkStore).yield_tokens[token.yield_token].claimed_at_ms

    :ok = close(channel)

    {rejoined_reply, rejoined_channel} =
      join_wrapper_with_reply(recipient, "default", %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_resync" => "skip-v1",
        "delivery_generation" => "generation"
      })

    assert rejoined_reply["inter_agent_delivery_incarnation"] == incarnation

    assert_reply push(rejoined_channel, "yield_claim", %{request | "incarnation" => incarnation}),
                 :ok,
                 %{granted: true, repeated: true}

    assert :sys.get_state(KaoiroServer.WorkStore).yield_tokens[token.yield_token].claimed_at_ms ==
             claimed_at
  end

  test "V46 previous generation cannot claim its unclaimed yield token" do
    Process.flag(:trap_exit, true)
    recipient = "test.yield-old-generation-recipient"
    director = "test.yield-old-generation-director"
    cid = "yield-old-generation-#{System.unique_integer([:positive])}"
    on_exit(fn -> DeliveryStates.delete(recipient) end)

    {_reply, old_channel} =
      join_wrapper_with_reply(recipient, "default", %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_resync" => "skip-v1",
        "delivery_generation" => "old-generation"
      })

    director_principal = %{"kind" => "agent", "id" => director}
    recipient_principal = %{"kind" => "agent", "id" => recipient}

    op_id = fn ->
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"
    end

    assert {:ok, %{work: nomination}} =
             KaoiroServer.WorkStore.apply(
               director_principal,
               %{"op" => "assign", "operation_id" => op_id.(), "title" => cid},
               %{
                 recipient: recipient,
                 conversation_id: cid,
                 turn_number: 1,
                 new_conversation?: true
               }
             )

    assert {:ok, %{work: active}} =
             KaoiroServer.WorkStore.apply(
               recipient_principal,
               %{
                 "op" => "accept_assignment",
                 "operation_id" => op_id.(),
                 "work_id" => nomination.work_id
               },
               %{recipient: director, conversation_id: cid, turn_number: 2}
             )

    assert {:ok, token} =
             KaoiroServer.WorkStore.admit_yield(
               director_principal,
               recipient,
               cid,
               3,
               active.work_id,
               active.authority_epoch
             )

    assert 1 =
             DeliveryStates.issue_synthetic(
               recipient,
               %{sender: director, conversation_id: cid, turn_number: 3}
             )

    :ok = close(old_channel)

    {reply, new_channel} =
      join_wrapper_with_reply(recipient, "default", %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_resync" => "skip-v1",
        "delivery_generation" => "new-generation"
      })

    assert_reply push(new_channel, "yield_claim", %{
                   "version" => "0",
                   "generation" => "old-generation",
                   "incarnation" => reply["inter_agent_delivery_incarnation"],
                   "yield_token" => token.yield_token,
                   "conversation_id" => cid,
                   "turn_number" => 3,
                   "work_id" => active.work_id,
                   "authority_epoch" => active.authority_epoch
                 }),
                 :ok,
                 %{granted: false, reason: :stale_channel}

    assert :sys.get_state(KaoiroServer.WorkStore).yield_tokens[token.yield_token].state ==
             "unclaimed"
  end

  test "work operation result reads distinguish unknown from expired identity" do
    sender = join_wrapper("test.work-result-read", "default", %{"work_control" => "v1"})

    fresh =
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

    assert_reply push(sender, "work_op_result_request", %{
                   "version" => "0",
                   "operation_id" => fresh
                 }),
                 :ok,
                 %{"error" => "unknown_operation"}

    assert_reply push(sender, "work_op_result_request", %{
                   "version" => "0",
                   "operation_id" => "op_0_AAAAAAAAAAAAAAAAAAAAAA"
                 }),
                 :ok,
                 %{"error" => "operation_id_expired"}
  end

  defp seed_snapshot(agent_id, model) do
    SessionPointers.record(agent_id, "seed-session", "/workspace", :codex)
    SessionPointers.record_snapshot(agent_id, %{"model" => model})
    _ = :sys.get_state(SessionPointers)
    :ok
  end

  defp assert_global_waiter(agent_id, pid, attempts \\ 50)

  defp assert_global_waiter(agent_id, pid, attempts) do
    case :sys.get_state(KaoiroServer.SessionResets) do
      %{pending: %{^agent_id => %{early_join_from: {^pid, _}, early_join_monitor: monitor}}}
      when is_reference(monitor) ->
        :ok

      _ when attempts > 0 ->
        Process.sleep(10)
        assert_global_waiter(agent_id, pid, attempts - 1)

      state ->
        flunk("global early waiter was not stashed: #{inspect(state)}")
    end
  end

  # issue #261 (ふじ #259 レビュー should-fix): tie (同着) fixture の決定
  # 論化。`AgentDirectory.touch/1` は `System.system_time(:second)` を使う
  # ため、グループ内の touch が秒境界をちょうど跨ぐと last_seen が割れ、
  # tie-break (agent_id 昇順) を検証するテストが極低確率で flake し得た。
  # グループ全 id の last_seen が同一値に揃うまで touch をやり直すことで、
  # 実行タイミングに依存しない決定論的な tie を作る。
  defp touch_until_tied(ids, attempts \\ 20)

  defp touch_until_tied(ids, attempts) when attempts > 0 do
    for id <- ids, do: AgentDirectory.touch(id)
    # touch/1 は cast。直後の同期 call (get/1) が同じ GenServer メール
    # ボックスを FIFO で通過するので、これで touch の適用を待ってから
    # last_seen を読める。
    last_seens = for id <- ids, do: AgentDirectory.get(id).last_seen

    case Enum.uniq(last_seens) do
      [_single] -> :ok
      _diverged -> touch_until_tied(ids, attempts - 1)
    end
  end

  defp touch_until_tied(ids, 0) do
    flunk(
      "touch_until_tied: last_seen did not converge to a single value for #{inspect(ids)} after 20 attempts"
    )
  end

  test "envelope を受けて agents:lobby へ中継し最新状態を保持する" do
    agent_id = "test.relay-1"
    @endpoint.subscribe("agents:lobby")
    socket = join_wrapper(agent_id)

    envelope =
      put_in(envelope(agent_id, "tool_running"), ["ext", "delivery_policy"], %{
        "policy" => "on",
        "revision" => 1,
        "confirmed" => true,
        "pending" => false,
        "wrapper_support" => false,
        "mechanisms" => %{
          "operator_early" => "none",
          "inter_agent_early" => "none",
          "inter_agent_yield" => "none"
        }
      })

    ref = push(socket, "envelope", envelope)

    assert_reply ref, :ok
    assert_broadcast "envelope", ^envelope
    assert AgentStates.snapshot()[agent_id] == envelope
  end

  test "oversized directory model is dropped while the remaining envelope is retained" do
    agent_id = "test.directory-model-byte-cap"
    @endpoint.subscribe("agents:lobby")
    socket = join_wrapper(agent_id)
    at_limit = String.duplicate("😀", 64)
    oversized = String.duplicate("😀", 63) <> "á̂"

    assert byte_size(at_limit) == 256
    assert byte_size(oversized) == 257

    accepted =
      envelope(agent_id, "tool_running")
      |> Map.put("ext", %{
        "model" => at_limit,
        "engine" => "codex",
        "delivery_policy" => %{
          "policy" => "on",
          "revision" => 1,
          "confirmed" => true,
          "pending" => false,
          "wrapper_support" => false,
          "mechanisms" => %{
            "operator_early" => "none",
            "inter_agent_early" => "none",
            "inter_agent_yield" => "none"
          }
        }
      })

    assert_reply push(socket, "envelope", accepted), :ok
    assert_broadcast "envelope", ^accepted
    assert AgentStates.snapshot()[agent_id] == accepted

    current_model = put_in(accepted, ["ext", "model"], "claude-opus-4-6-thinking")

    assert_reply push(socket, "envelope", current_model), :ok
    assert_broadcast "envelope", ^current_model
    assert AgentStates.snapshot()[agent_id] == current_model

    rejected = put_in(accepted, ["ext", "model"], oversized)

    log =
      capture_log(fn ->
        assert_reply push(socket, "envelope", rejected), :ok
      end)

    expected = put_in(accepted, ["ext"], Map.delete(accepted["ext"], "model"))

    assert log =~ "directory model dropped for #{agent_id}: exceeds 256 bytes"
    assert_broadcast "envelope", ^expected
    assert AgentStates.snapshot()[agent_id] == expected
  end

  test "wrapper_build_info を接続中マップへ保存し operator へ通知する" do
    agent_id = "test.wrapper-build-info"
    @endpoint.subscribe("agents:lobby")
    socket = join_wrapper(agent_id)

    info = %{
      "version" => "0",
      "build_revision" => "0123456789012345678901234567890123456789",
      "build_dirty" => false,
      "build_version" => "2026.9.0",
      "build_channel" => "dev"
    }

    ref = push(socket, "wrapper_build_info", info)

    assert_reply ref, :ok

    assert_broadcast "wrapper_build_info", %{
      "agent_id" => ^agent_id,
      "build_revision" => "0123456789012345678901234567890123456789",
      "build_dirty" => false,
      "build_version" => "2026.9.0",
      "build_channel" => "dev"
    }

    assert WrapperBuildInfos.snapshot()[agent_id]["build_version"] == "2026.9.0"
    on_exit(fn -> WrapperBuildInfos.delete(agent_id, socket.channel_pid) end)
  end

  test "wrapper_build_info keeps the six-digit patch bound and warns on rejection" do
    agent_id = "test.wrapper-build-info-patch-bound"
    socket = join_wrapper(agent_id)

    accepted = %{
      "version" => "0",
      "build_revision" => "0123456789012345678901234567890123456789",
      "build_dirty" => false,
      "build_version" => "2026.9.123456",
      "build_channel" => "dev"
    }

    assert_reply push(socket, "wrapper_build_info", accepted), :ok
    assert WrapperBuildInfos.snapshot()[agent_id]["build_version"] == "2026.9.123456"

    rejected = Map.put(accepted, "build_version", "2026.9.1234567")
    @endpoint.subscribe("agents:lobby")

    log =
      capture_log(fn ->
        assert_reply push(socket, "wrapper_build_info", rejected), :ok
      end)

    assert log =~ "wrapper_build_info rejected for #{agent_id}: invalid_build_info"
    assert WrapperBuildInfos.snapshot()[agent_id]["build_version"] == "2026.9.123456"
    refute_broadcast "wrapper_build_info", _
    on_exit(fn -> WrapperBuildInfos.delete(agent_id, socket.channel_pid) end)
  end

  describe "ADR-0015 stage 2 wrapper inbound funnel (issue #260)" do
    # T2-3 は「version 一致なら警告ゼロ」を log == "" で検証するが、7 種の
    # push には directory_request が含まれ、その directory-only 射影は
    # suite 共有の AgentDirectory (グローバル GenServer) が 32 件を超えて
    # いると cap warn を出す (issue #259 S6)。他 describe (T10 等) が蓄積
    # した entry が実行順序次第で流れ込み seed 依存で flake するため、
    # issue #259 の T10 describe と同じ隔離 setup で汚染を断つ。setup は
    # describe スコープに閉じ、suite は async: false の直列実行。
    setup do
      for {id, _entry} <- AgentDirectory.all(), do: AgentDirectory.delete(id)
      :ok
    end

    @versioned_wrapper_events ~w(
      delivery_ack
      delivery_status_request
      delivery_resync
      directory_request
      history_reset
      history_replay_complete
      replay_ia
      session_reset_request
      wrapper_build_info
    )

    defp control_payload(_event), do: %{}

    defp assert_control_reply(ref, "delivery_resync") do
      assert_reply ref, :error, %{reason: "invalid_delivery_resync"}
    end

    defp assert_control_reply(ref, event) do
      case event do
        "replay_ia" ->
          assert_reply ref, :error, %{reason: "invalid value: replay_ia"}

        "session_reset_request" ->
          assert_reply ref, :error, %{reason: "unsupported_session_reset"}

        _ ->
          assert_reply ref, :ok
      end
    end

    defp push_control(socket, event, payload) do
      ref = push(socket, event, payload)
      assert_control_reply(ref, event)
    end

    test "T2-1: 8種の version 欠落は警告し、既存の返信を継続する" do
      socket = join_wrapper("test.stage2-inbound-absent")

      log =
        capture_log(fn ->
          for event <- @versioned_wrapper_events do
            push_control(socket, event, control_payload(event))
          end
        end)

      for event <- @versioned_wrapper_events do
        assert log =~ "#{event}: wrapper declared protocol version (absent)"
      end
    end

    test "T2-2: 8種の version 不一致は警告し、既存の返信を継続する" do
      socket = join_wrapper("test.stage2-inbound-mismatch")

      log =
        capture_log(fn ->
          for event <- @versioned_wrapper_events do
            push_control(socket, event, Map.put(control_payload(event), "version", "9"))
          end
        end)

      for event <- @versioned_wrapper_events do
        assert log =~ "#{event}: wrapper declared protocol version \"9\""
      end
    end

    test "T2-3: 8種の version 一致は警告しない" do
      socket = join_wrapper("test.stage2-inbound-matched")

      log =
        capture_log(fn ->
          for event <- @versioned_wrapper_events do
            push_control(socket, event, Map.put(control_payload(event), "version", "0"))
          end
        end)

      assert log == ""
    end

    test "T2-4: envelope の version 不一致は警告し、受理する" do
      agent_id = "test.stage2-envelope-mismatch"
      socket = join_wrapper(agent_id)

      log =
        capture_log(fn ->
          assert_reply push(
                         socket,
                         "envelope",
                         Map.put(envelope(agent_id, "idle"), "version", "9")
                       ),
                       :ok
        end)

      assert log =~ "envelope: wrapper declared protocol version \"9\""
    end

    test "T2-5: envelope の version 欠落は reject し、警告しない" do
      agent_id = "test.stage2-envelope-absent"
      socket = join_wrapper(agent_id)

      log =
        capture_log(fn ->
          assert_reply push(
                         socket,
                         "envelope",
                         Map.delete(envelope(agent_id, "idle"), "version")
                       ),
                       :error,
                       %{reason: "missing key: version"}
        end)

      assert log == ""
    end

    test "T2-6: wrapper inbound は単一 funnel を通る" do
      {:ok, ast} =
        "lib/kaoiro_server_web/channels/wrapper_channel.ex"
        |> File.read!()
        |> Code.string_to_quoted()

      handle_in_clauses =
        ast
        |> Macro.prewalker()
        |> Enum.filter(fn
          {:def, _, [{:handle_in, _, args} | _]} when is_list(args) -> length(args) == 3
          _ -> false
        end)

      assert length(handle_in_clauses) == 1

      literals =
        ast
        |> Macro.prewalker()
        |> Enum.flat_map(fn
          {:defp, _, [{:handle_wrapper_in, _, [event | _]} | _]} when is_binary(event) -> [event]
          _ -> []
        end)
        |> MapSet.new()

      assert literals == MapSet.new(Map.keys(WrapperChannel.wrapper_event_policy()))
    end
  end

  test "稼働中 agent_id への二重 join を already_connected で拒否する (ADR-0024 D5)" do
    agent_id = "test.d5-dup"
    socket = join_wrapper(agent_id)
    # The first wrapper owns the entry once it reports state.
    ref = push(socket, "envelope", envelope(agent_id, "idle"))
    assert_reply ref, :ok

    # A second concurrent connection for the same agent_id is rejected; the
    # incumbent keeps the slot (reject-newcomer, anti adversarial-eviction).
    assert {:error, %{reason: "already_connected"}} =
             KaoiroServerWeb.WrapperSocket
             |> socket(nil, %{})
             |> subscribe_and_join(
               KaoiroServerWeb.WrapperChannel,
               "wrapper:" <> agent_id,
               %{"persona_id" => "default"}
             )
  end

  test "wrapper:<id> への 'revoked' broadcast で channel が shutdown する (issue #72)" do
    agent_id = "test.revoke-live"
    # ChannelCase は test process を channel process と link するので、
    # :shutdown exit が test process を巻き添えにする。trap_exit で吸収。
    Process.flag(:trap_exit, true)
    socket = join_wrapper(agent_id)
    ref = push(socket, "envelope", envelope(agent_id, "idle"))
    assert_reply ref, :ok

    channel_pid = socket.channel_pid
    monitor_ref = Process.monitor(channel_pid)

    KaoiroServerWeb.Endpoint.broadcast(
      "wrapper:" <> agent_id,
      "revoked",
      %{"reason" => "operator_revoke", "revoked_at" => "2026-07-23T15:00:00Z"}
    )

    # handle_out で {:stop, :shutdown, socket} を返すので channel 終了。
    assert_receive {:DOWN, ^monitor_ref, :process, ^channel_pid, :shutdown},
                   TestTimeouts.out_of_band()

    # trap_exit で受けた {:EXIT, ...} も drain (test 分離のため)。
    assert_receive {:EXIT, ^channel_pid, :shutdown}

    # terminate/2 が走って disconnected envelope が derive され、
    # 通常経路 (agents:lobby) に broadcast される。
    on_exit(fn -> AgentStates.delete(agent_id) end)
  end

  # ふじ R1-race must-fix (2026-07-23, 3rd review): Auth.authorize_wrapper
  # の denylist=false 確認と Phoenix の topic subscribe 完了の間に
  # delete_agent / revoke_wrapper_token が完走すると、`revoked` broadcast
  # は未 subscribe channel に届かず、intercept("revoked") 経由の
  # handle_out も走らないため after_join が persona_prompt を push して
  # 初回 envelope で AgentStates を再 seed してしまう。fix:
  # handle_info(:after_join, socket) 冒頭で TokenDenylist を再確認、
  # revoked なら {:stop, :shutdown, socket}。
  #
  # 真の race を試験の中で決定的に再現するのは Phoenix.ChannelTest の
  # 制約 (subscribe_and_join return と after_join 処理が別 process で
  # 非決定的にインタリーブ) で困難なため、guard 自体を unit level で
  # pin する: fabricated socket に対して handle_info(:after_join) を
  # 直接呼び、denylist=true のときの return value を assert する。
  test "after_join: TokenDenylist に revoked 済み agent は channel stop する (R1-race pin)" do
    agent_id = "test.after-join-race"
    on_exit(fn -> TokenDenylist.restore(agent_id) end)

    :ok = TokenDenylist.revoke(agent_id, "2026-07-23T15:00:00Z")
    assert TokenDenylist.revoked?(agent_id) == true

    socket = %Phoenix.Socket{
      assigns: %{agent_id: agent_id, persona_id: "default"},
      channel: WrapperChannel,
      endpoint: KaoiroServerWeb.Endpoint,
      handler: KaoiroServerWeb.WrapperSocket,
      pubsub_server: KaoiroServer.PubSub,
      transport: :channel_test,
      transport_pid: self(),
      serializer: Phoenix.Socket.V2.JSONSerializer,
      topic: "wrapper:" <> agent_id,
      channel_pid: self()
    }

    assert {:stop, :shutdown, ^socket} = WrapperChannel.handle_info(:after_join, socket)

    # ふじ 4th advisory 1 (2026-07-23): stop の前に persona_prompt を
    # 決して push しないことも直接 pin。`{:stop, ...}` を返しても実装が
    # うっかり先に push(socket, "persona_prompt", …) してしまう改変を
    # 検出する security property test — revoked agent には prompt を
    # 与えないという不変条件が「実装順序」に依存することを回避する。
    # (fake socket は transport_pid: self() で push を test 側の
    # mailbox へ落とすので refute_push が有効。)
    refute_push "persona_prompt", %{}, 50
  end

  # 陽性 case (guard が誤発火しない) の pin: denylist に居ないなら
  # 従来通り persona_prompt を push して continue。
  test "after_join: denylist に無ければ従来通り persona_prompt を push (R1-race pin 陰性)" do
    agent_id = "test.after-join-clean"
    # revoke 履歴が無い状態を保証。
    _ = TokenDenylist.restore(agent_id)
    refute TokenDenylist.revoked?(agent_id)

    socket = join_wrapper(agent_id)
    # join_wrapper 内部で subscribe_and_join → after_join 経路が走る。
    # denylist clean なら persona_prompt 到達を assert できる。
    assert_push "persona_prompt", %{prompt: prompt}
    assert is_binary(prompt)
    _ = socket
  end

  test "after_join は confirm→Activity pending→activate の順で reset join を確定する" do
    agent_id = "test.after-join-l2-#{System.unique_integer([:positive])}"
    on_exit(fn -> KaoiroServer.SessionStarts.delete(agent_id) end)

    assert {:ok, request_id, _} =
             KaoiroServer.SessionResets.check_and_acquire(agent_id, "new", "idle", "old")

    :ok = KaoiroServer.SessionResets.resolve(agent_id, request_id, true, nil, "new")
    :sys.get_state(KaoiroServer.SessionResets)

    socket = join_wrapper(agent_id, "default", %{"transition_id" => request_id})
    assert_push "persona_prompt", %{prompt: _}
    :sys.get_state(KaoiroServer.AgentActivity)

    refute KaoiroServer.SessionResets.pending?(agent_id)

    assert %{
             owner: owner,
             session_start_observed: true,
             session_origin: "new",
             session_started_at: started_at,
             projection_suppressed: false
           } = AgentActivity.get(agent_id)

    assert owner == socket.channel_pid
    assert is_binary(started_at)
  end

  # ADR-0055 phase-33 Stage B (director裁定 2026-08-31): a reset-driven
  # rejoin records ONLY session_reset_completed — never also reconnected,
  # even though the same PeerConnectivity.confirm_connection call underlies
  # both. Same setup as "after_join は confirm→Activity pending→activate…"
  # above, checked against the recorded timeline instead of AgentActivity.
  test "reset 起因の rejoin は session_lifecycle へ session_reset_completed だけを記録する" do
    agent_id = "test.lifecycle-reset-completed-#{System.unique_integer([:positive])}"
    on_exit(fn -> KaoiroServer.SessionStarts.delete(agent_id) end)

    assert {:ok, request_id, _} =
             KaoiroServer.SessionResets.check_and_acquire(agent_id, "new", "idle", "old")

    :ok = KaoiroServer.SessionResets.resolve(agent_id, request_id, true, nil, "new")
    :sys.get_state(KaoiroServer.SessionResets)

    _socket = join_wrapper(agent_id, "default", %{"transition_id" => request_id})
    :sys.get_state(KaoiroServer.AgentActivity)

    assert [%{kind: "session_reset_completed", trigger: nil}] =
             SessionLifecycleEvents.list_for_agent(agent_id)
  end

  describe "display_name_sync push on join (issue #187 段階3, D14 acceptance 1, revised issue #209 D22)" do
    # issue #209 MF-2 acceptance pin (クロエ実測検証, wrapper 側半分):
    # revision は @initial_revision = 1 から始まる (0 ではない) — a legacy
    # wrapper build's own sync guard is `if (revision <= this.#personaRevision)
    # return;` starting at `#personaRevision = 0`, so a fresh-spawn push
    # AT revision 0 would be silently dropped by such a wrapper as "not
    # newer". Starting at 1 guarantees the first push always compares
    # strictly greater than that baseline.
    test "pushes the current display_name/revision on every join, and no persona_sync" do
      agent_id = "test.persona-sync-fresh"
      AgentDirectory.record(agent_id, "ao", "あお")

      _socket = join_wrapper(agent_id)

      assert_push "display_name_sync", %{"display_name" => "あお", "revision" => 1}
      refute_push "persona_sync", %{}
    end

    test "rename 後に reconnect すると新しい display_name/revision が push される (再同期)" do
      agent_id = "test.persona-sync-reconnect"
      AgentDirectory.record(agent_id, "ao", "あお")
      # baseline @initial_revision(1) + 1 = 2 (issue #209 MF-2).
      assert {:ok, %{revision: 2}} = AgentDirectory.rename(agent_id, "あお(改名)")

      _socket = join_wrapper(agent_id)

      assert_push "display_name_sync", %{"display_name" => "あお(改名)", "revision" => 2}
      refute_push "persona_sync", %{}
    end

    test "AgentDirectory に entry が無ければ persona_sync/display_name_sync は push されない" do
      agent_id = "test.persona-sync-none"

      _socket = join_wrapper(agent_id)

      refute_push "persona_sync", %{}
      refute_push "display_name_sync", %{}
    end

    # ADR-0015 (issue #187 段階3, review finding MF-1): the after-join
    # push needs the version stamp too. The tests above match
    # %{"display_name" => ..., "revision" => ...} partially and cannot see
    # whether `version` is present, so it is pinned here directly.
    test "the push carries the version stamp (ADR-0015)" do
      agent_id = "test.persona-sync-version"
      AgentDirectory.record(agent_id, "ao", "あお")

      _socket = join_wrapper(agent_id)

      assert_push "display_name_sync", %{
        "version" => "0",
        "display_name" => "あお",
        "revision" => 1
      }
    end
  end

  test "matching duplicate early join は channel を停止し owner/prompt を奪わない" do
    agent_id = "test.after-join-duplicate-#{System.unique_integer([:positive])}"

    assert {:ok, request_id, _} =
             KaoiroServer.SessionResets.check_and_acquire(agent_id, "new", "idle", "old")

    first =
      Task.async(fn ->
        KaoiroServer.SessionResets.confirm_connection(
          agent_id,
          nil,
          request_id,
          KaoiroServer.SessionResets
        )
      end)

    assert_global_waiter(agent_id, first.pid)

    socket = %Phoenix.Socket{
      assigns: %{agent_id: agent_id, persona_id: "default", transition_id: request_id},
      channel: WrapperChannel,
      endpoint: KaoiroServerWeb.Endpoint,
      handler: KaoiroServerWeb.WrapperSocket,
      pubsub_server: KaoiroServer.PubSub,
      transport: :channel_test,
      transport_pid: self(),
      serializer: Phoenix.Socket.V2.JSONSerializer,
      topic: "wrapper:" <> agent_id,
      channel_pid: self()
    }

    assert {:stop, :shutdown, _} = WrapperChannel.handle_info(:after_join, socket)
    assert AgentActivity.get(agent_id) == nil
    refute_push "persona_prompt", %{}, 50

    :ok = KaoiroServer.SessionResets.resolve(agent_id, request_id, false, "spawn_failed", nil)
    assert :noop = Task.await(first)
  end

  test "delete が deferred join を解除した channel は Activity/prompt を再生成せず停止する" do
    agent_id = "test.after-join-deleted-#{System.unique_integer([:positive])}"

    assert {:ok, request_id, _} =
             KaoiroServer.SessionResets.check_and_acquire(agent_id, "new", "idle", "old")

    socket = %Phoenix.Socket{
      assigns: %{agent_id: agent_id, persona_id: "default", transition_id: request_id},
      channel: WrapperChannel,
      endpoint: KaoiroServerWeb.Endpoint,
      handler: KaoiroServerWeb.WrapperSocket,
      pubsub_server: KaoiroServer.PubSub,
      transport: :channel_test,
      transport_pid: self(),
      serializer: Phoenix.Socket.V2.JSONSerializer,
      topic: "wrapper:" <> agent_id,
      channel_pid: self()
    }

    waiter = Task.async(fn -> WrapperChannel.handle_info(:after_join, socket) end)
    assert_global_waiter(agent_id, waiter.pid)
    assert :ok = KaoiroServer.SessionResets.delete(agent_id)
    assert {:stop, :shutdown, _} = Task.await(waiter)
    assert AgentActivity.get(agent_id) == nil
    refute_push "persona_prompt", %{}, 50
  end

  test "フレームキー欠落の envelope を拒否し中継しない" do
    agent_id = "test.invalid-1"
    @endpoint.subscribe("agents:lobby")
    socket = join_wrapper(agent_id)

    ref = push(socket, "envelope", Map.delete(envelope(agent_id, "idle"), "state"))

    assert_reply ref, :error, %{reason: "missing key: state"}
    refute_broadcast "envelope", %{}
    refute Map.has_key?(AgentStates.snapshot(), agent_id)
    assert %{turns: 0, last_activity_at: nil} = AgentActivity.get(agent_id)
  end

  test "topic と不一致の agent_id を拒否する" do
    socket = join_wrapper("test.mismatch-1")

    ref = push(socket, "envelope", envelope("test.other", "idle"))

    assert_reply ref, :error, %{reason: "agent_id does not match topic"}
    assert %{turns: 0, last_activity_at: nil} = AgentActivity.get("test.mismatch-1")
  end

  test "オブジェクトでない envelope を拒否する" do
    socket = join_wrapper("test.nonmap-1")

    ref = push(socket, "envelope", "not a map")

    assert_reply ref, :error, %{reason: "envelope must be an object"}
  end

  defp join_with_token(agent_id, token) do
    KaoiroServerWeb.WrapperSocket
    |> socket(nil, %{wrapper_token: token})
    |> subscribe_and_join(
      KaoiroServerWeb.WrapperChannel,
      "wrapper:" <> agent_id,
      Map.put(delivery_join_params(agent_id), "persona_id", "default")
    )
  end

  describe "wrapper token 認証 (ADR-0011)" do
    setup do
      Application.put_env(:kaoiro_server, :wrapper_tokens, "test.auth-1:tok-1")
      on_exit(fn -> Application.delete_env(:kaoiro_server, :wrapper_tokens) end)
    end

    test "正しいトークンで join できる" do
      assert {:ok, _reply, _socket} = join_with_token("test.auth-1", "tok-1")
    end

    test "不一致・欠落トークンは join を拒否する" do
      assert {:error, %{reason: "unauthorized"}} =
               join_with_token("test.auth-1", "wrong")

      assert {:error, %{reason: "unauthorized"}} =
               join_with_token("test.auth-1", nil)

      assert {:error, %{reason: "unauthorized"}} =
               join_with_token("test.unlisted", "tok-1")
    end

    test "認証拒否 socket の terminate は agent_id 未assign を正常系として扱う (issue #186)" do
      socket = %Phoenix.Socket{
        assigns: %{wrapper_token: "wrong"},
        channel: WrapperChannel
      }

      assert {:error, %{reason: "unauthorized"}} =
               WrapperChannel.join(
                 "wrapper:test.auth-1",
                 %{"persona_id" => "default"},
                 socket
               )

      refute Map.has_key?(socket.assigns, :agent_id)

      # Phoenix.Channel.Server is the real lifecycle caller. It invokes
      # the channel callback on the pre-join socket even after a rejected
      # `join/3`, so this test pins the exact path that previously raised.
      assert :ok = Phoenix.Channel.Server.terminate(:shutdown, socket)
    end
  end

  describe "persona_prompt push と unknown persona reject (ADR-0029)" do
    test "join params の persona_id が欠落なら missing_persona_id で拒否" do
      assert {:error, %{reason: "missing_persona_id"}} =
               KaoiroServerWeb.WrapperSocket
               |> socket(nil, %{})
               |> subscribe_and_join(
                 KaoiroServerWeb.WrapperChannel,
                 "wrapper:test.persona-miss",
                 %{}
               )
    end

    test "manifest にない persona_id は unknown_persona で拒否" do
      assert {:error, %{reason: "unknown_persona"}} =
               KaoiroServerWeb.WrapperSocket
               |> socket(nil, %{})
               |> subscribe_and_join(
                 KaoiroServerWeb.WrapperChannel,
                 "wrapper:test.persona-unk",
                 %{"persona_id" => "does-not-exist"}
               )
    end

    test "reserved default は pack なしでも known 扱い + footer のみが push される" do
      _socket = join_wrapper("test.persona-default", "default")
      assert_push "persona_prompt", %{prompt: prompt}
      assert prompt == KaoiroServer.FooterAssets.built_in_system_footer()

      assert prompt =~
               "For `send_to_agent`, choose `early` only to change the recipient's current work"

      assert prompt =~
               "only when `list_agents` reports a non-`none` `delivery_modes.early`; urgency alone is not a reason."

      assert prompt =~ "Use `normal` (default) for new requests, results, FYI, and done messages."

      assert prompt =~
               "Reserve `yield` for a director stopping a running work item; include `work_id` and `expected_authority_epoch`."

      assert prompt =~ "Claude folds early input at the next tool boundary"
      assert prompt =~ "Codex app-server submits early input through `turn/steer`"

      assert prompt =~
               "one pin 0.159.3 foreground-command probe observed the matching input item after the command completed."

      assert prompt =~ "Codex exec and Antigravity have no early mechanism"
      assert prompt =~ "the server downgrades early to normal queued delivery"
      assert prompt =~ "See `docs/reference/inter-agent/delivery.md` for the full contract."
    end
  end

  describe "agent_id 文字種ガード (issue #61)" do
    test "不正な文字種の agent_id は join を拒否する" do
      for bad <- ["bad*id", "with#hash", "a/b/c", "has space"] do
        assert {:error, %{reason: "invalid_agent_id"}} =
                 KaoiroServerWeb.WrapperSocket
                 |> socket(nil, %{})
                 |> subscribe_and_join(
                   KaoiroServerWeb.WrapperChannel,
                   "wrapper:" <> bad,
                   %{"persona_id" => "default"}
                 )
      end
    end

    test "正規の文字種の agent_id は join できる" do
      assert {:ok, _reply, _socket} =
               KaoiroServerWeb.WrapperSocket
               |> socket(nil, %{})
               |> subscribe_and_join(
                 KaoiroServerWeb.WrapperChannel,
                 "wrapper:ok.id-1_2",
                 Map.put(delivery_join_params("generation"), "persona_id", "default")
               )
    end
  end

  describe "log/result の履歴振り分け (ADR-0012)" do
    defp log_env(agent_id) do
      %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-06-11T00:00:00Z",
        "type" => "log",
        "state" => "thinking",
        "payload" => %{"kind" => "assistant", "text" => "やります"},
        "ext" => %{}
      }
    end

    test "refresh_models_result は中継しつつ最新状態を上書きしない (ADR-0039 F9 v2 must-fix 1)" do
      # transient completion envelope: broadcast (client pending map で
      # settle される) が、AgentStates.put されない = 直前 state_change の
      # rich models が snapshot に残る。
      agent_id = "test.refresh-transient"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      # Establish latest state with a state_change carrying rich models.
      rich_state =
        %{envelope(agent_id, "tool_running") | "ext" => %{"models" => [%{"value" => "sonnet"}]}}

      ref = push(socket, "envelope", rich_state)
      assert_reply ref, :ok
      assert_broadcast "envelope", %{"state" => "tool_running"}

      # Wrapper emits refresh_models_result immediately after.
      result_env = %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-06-11T00:00:01Z",
        "type" => "refresh_models_result",
        "state" => "tool_running",
        "payload" => %{
          "request_id" => "req-1",
          "ok" => true,
          "models_count" => 3
        },
        "ext" => %{}
      }

      ref = push(socket, "envelope", result_env)
      assert_reply ref, :ok
      # Broadcast still fires (client pending map needs it).
      assert_broadcast "envelope", %{"type" => "refresh_models_result"}

      # But snapshot latest is untouched — the rich_state remains.
      assert AgentStates.snapshot()[agent_id]["type"] == "state_change"

      assert AgentStates.snapshot()[agent_id]["ext"]["models"] == [
               %{"value" => "sonnet"}
             ]
    end

    test "log は中継しつつ最新状態を上書きせず履歴へ積む" do
      agent_id = "test.log-1"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      # Establish a latest state, then send a reply log line.
      ref = push(socket, "envelope", envelope(agent_id, "tool_running"))
      assert_reply ref, :ok
      assert_broadcast "envelope", %{"state" => "tool_running"}

      log = log_env(agent_id)
      ref = push(socket, "envelope", log)
      assert_reply ref, :ok
      assert_broadcast "envelope", ^log

      # The log neither changes the latest state nor is dropped: snapshot
      # stays tool_running and the line lands in history.
      assert AgentStates.snapshot()[agent_id]["state"] == "tool_running"
      assert [%{"payload" => %{"text" => "やります"}}] = AgentStates.histories()[agent_id]
    end

    test "状態未確立の log は ack のみで中継も履歴もしない" do
      agent_id = "test.log-noop"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      # No prior state_change: append_log is :noop, so nothing is retained
      # and the live broadcast is suppressed (still acked).
      ref = push(socket, "envelope", log_env(agent_id))
      assert_reply ref, :ok
      refute_broadcast "envelope", %{}
      refute Map.has_key?(AgentStates.snapshot(), agent_id)
      refute Map.has_key?(AgentStates.histories(), agent_id)
    end

    # issue #170 (ADR-0019/0047/0048): task envelope は AgentStates ではなく
    # TaskStates の flat table へ行く — 親の state_change スロットを一切
    # 上書きしない(refresh_models_result と同型の「中継するが latest slot
    # は触らない」要件だが、task は TaskStates 側に実体を残す点が異なる)。
    test "task は AgentStates の latest slot を上書きせず TaskStates へ入る" do
      agent_id = "test.task-1"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      ref = push(socket, "envelope", envelope(agent_id, "tool_running"))
      assert_reply ref, :ok
      assert_broadcast "envelope", %{"state" => "tool_running"}

      task_env = %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-08-09T00:00:00Z",
        "type" => "task",
        "state" => "tool_running",
        "payload" => %{
          "kind" => "started",
          "agent_id" => agent_id,
          "task_id" => "t1",
          "task_type" => "local_agent",
          "status" => "running"
        },
        "ext" => %{}
      }

      ref = push(socket, "envelope", task_env)
      assert_reply ref, :ok
      assert_broadcast "envelope", %{"type" => "task"}

      # AgentStates の latest slot は state_change のまま — task に上書き
      # されていない。
      assert AgentStates.snapshot()[agent_id]["type"] == "state_change"
      assert AgentStates.snapshot()[agent_id]["state"] == "tool_running"

      # 実体は TaskStates にある (M1 fix-round: agent_id => %{task_id =>
      # envelope} の複合キー)。
      assert %{^agent_id => %{"t1" => stored}} = TaskStates.snapshot()
      assert stored["payload"]["task_id"] == "t1"
    end

    # code-review (issue #170, round 1): payload.agent_id はトピックの
    # agent_id と別フィールドとして届く (ADR-0047 F2、self-contained のため
    # payload にも複製される)。ここが未検証だと、他 agent_id を騙る payload
    # が TaskStates へ誤帰属し、terminate/2 の discard_for_agent(実 agent_id
    # で呼ばれる) が見つけられず孤児化する — inter_agent_message と同じ
    # frame-boundary での拒否で塞ぐ。
    test "payload.agent_id がトピックと不一致の task は reject する" do
      agent_id = "test.task-mismatch"
      socket = join_wrapper(agent_id)

      task_env = %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-08-09T00:00:00Z",
        "type" => "task",
        "state" => "tool_running",
        "payload" => %{
          "kind" => "started",
          "agent_id" => "test.task-other",
          "task_id" => "t1",
          "task_type" => "local_agent",
          "status" => "running"
        },
        "ext" => %{}
      }

      ref = push(socket, "envelope", task_env)
      assert_reply ref, :error, %{reason: "payload.agent_id does not match topic"}
      assert TaskStates.snapshot() == %{}
    end

    # S1 fix-round (2026-08-09, ふじ round1 should-fix): required payload
    # fields (task_id/task_type/non-empty, kind enum, kind/status
    # correspondence) are validated at the frame boundary, so a malformed
    # task envelope is rejected outright — never reaches
    # store_and_broadcast (no live broadcast, no TaskStates entry).
    # trusted-wrapper leniency is deliberately not applied (#165 lesson).
    test "task の必須 field 欠落・kind/status 不整合は reject する (S1 fix-round)" do
      agent_id = "test.task-s1"
      socket = join_wrapper(agent_id)

      base_payload = %{
        "kind" => "started",
        "agent_id" => agent_id,
        "task_id" => "t1",
        "task_type" => "local_agent",
        "status" => "running"
      }

      base_env = %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-08-09T00:00:00Z",
        "type" => "task",
        "state" => "tool_running",
        "ext" => %{}
      }

      cases = [
        {Map.delete(base_payload, "task_id"), "invalid value: payload.task_id"},
        {Map.put(base_payload, "task_id", ""), "invalid value: payload.task_id"},
        {Map.delete(base_payload, "task_type"), "invalid value: payload.task_type"},
        {Map.delete(base_payload, "kind"), "invalid value: payload.kind"},
        {Map.put(base_payload, "kind", "bogus_kind"),
         "invalid value: payload.kind/status combination"},
        # kind=started と status=completed の不整合 (完了扱いの詐称)。
        {Map.put(base_payload, "status", "completed"),
         "invalid value: payload.kind/status combination"},
        # kind=completed なのに status=running (未完了扱いを装う詐称)。
        {%{base_payload | "kind" => "completed", "status" => "running"},
         "invalid value: payload.kind/status combination"},
        # M1 round-3 fix (2026-08-09, ふじ round 3): task_id に長さ上限
        # (@max_task_id_field_bytes = 256) を追加 — snapshot wire の
        # outer key として現れる分の会計が task_states.ex 側で入った
        # ことに対応する ingress 側の上限。
        {Map.put(base_payload, "task_id", String.duplicate("x", 257)),
         "invalid value: payload.task_id"}
      ]

      for {payload, expected_reason} <- cases do
        ref = push(socket, "envelope", Map.put(base_env, "payload", payload))
        assert_reply ref, :error, %{reason: ^expected_reason}
      end

      assert TaskStates.snapshot() == %{}
    end

    test "rejects both unmatched reservations and child lifecycle kinds on the reserved pair" do
      agent_id = "test.tasklist-reserved"
      socket = join_wrapper(agent_id)

      base_payload = legacy_tasklist_payload(agent_id)

      cases = [
        {Map.put(base_payload, "task_id", "child-1"),
         "tasklist requires payload.task_id=tasklist"},
        {Map.put(base_payload, "task_type", "local_agent"),
         "payload.task_id=tasklist requires payload.task_type=tasklist"},
        {Map.put(base_payload, "kind", "started"),
         "tasklist requires payload.kind=updated and payload.status=running"},
        {%{base_payload | "kind" => "completed", "status" => "completed"},
         "tasklist requires payload.kind=updated and payload.status=running"}
      ]

      frames =
        Enum.map(cases, fn {payload, reason} -> {task_envelope(agent_id, payload), reason} end)

      assert_rejected_legacy_tasklists(socket, agent_id, frames)
    end

    test "accepts legacy list bounds without storing or broadcasting a checklist" do
      agent_id = "test.tasklist-bounds"
      socket = join_wrapper(agent_id)
      @endpoint.subscribe("agents:lobby")
      base_payload = legacy_tasklist_payload(agent_id)

      fifty_items =
        Enum.map(1..50, fn index ->
          %{"text" => "todo #{index}", "status" => "pending"}
        end)

      text_at_limit = %{"text" => String.duplicate("a", 256), "status" => "pending"}
      json_at_limit = tasklist_items_with_quote_count(2_033)
      assert byte_size(Jason.encode!(json_at_limit)) == 16_384

      # All three exact limits are accepted. Keep an omitted aggregate too:
      # it is metadata, not a 51st fake item, and must remain structurally
      # trustworthy for the dashboard's completed/total count.
      accepted_payloads = [
        Map.put(base_payload, "items", fifty_items),
        Map.put(base_payload, "items", [text_at_limit]),
        base_payload
        |> Map.put("items", json_at_limit)
        |> Map.put("omitted", %{"count" => 1, "completed" => 1})
      ]

      for payload <- accepted_payloads do
        ref = push(socket, "envelope", task_envelope(agent_id, payload))
        assert_reply ref, :ok
      end

      assert TaskStates.snapshot() == %{}
      refute_broadcast "envelope", %{"type" => "task", "agent_id" => ^agent_id}

      json_over_limit = tasklist_items_with_quote_count(2_034)
      assert byte_size(Jason.encode!(json_over_limit)) == 16_385

      rejected_cases = [
        {Map.put(
           base_payload,
           "items",
           fifty_items ++ [%{"text" => "51", "status" => "pending"}]
         ), "payload.items exceeds tasklist item limit"},
        {Map.put(base_payload, "items", [
           %{"text" => String.duplicate("a", 257), "status" => "pending"}
         ]), "invalid value: payload.items"},
        {Map.put(base_payload, "items", json_over_limit),
         "payload.items exceeds tasklist JSON byte limit"},
        {Map.put(base_payload, "items", [%{"text" => "todo", "status" => "unknown"}]),
         "invalid value: payload.items"},
        {base_payload
         |> Map.put("items", [])
         |> Map.put("omitted", %{"count" => 0, "completed" => 0}),
         "invalid value: payload.omitted"},
        {base_payload
         |> Map.put("items", [])
         |> Map.put("omitted", %{"count" => 1, "completed" => 2}),
         "invalid value: payload.omitted"}
      ]

      frames =
        Enum.map(rejected_cases, fn {payload, reason} ->
          {task_envelope(agent_id, payload), reason}
        end)

      valid = task_envelope(agent_id, base_payload)

      assert_rejected_legacy_tasklists(socket, agent_id, [
        {Map.put(valid, "agent_id", "different"), "agent_id does not match topic"},
        {put_in(valid, ["payload", "agent_id"], "different"),
         "payload.agent_id does not match topic"},
        {put_in(valid, ["ext", "padding"], String.duplicate("x", 65_536)), "envelope too large"}
        | frames
      ])
    end

    test "acknowledges discard without changing the parent or the following child lifecycle" do
      agent_id = "test.tasklist-discard"
      socket = join_wrapper(agent_id)
      @endpoint.subscribe("agents:lobby")
      assert_reply push(socket, "envelope", envelope(agent_id, "idle")), :ok
      assert_broadcast "envelope", %{"agent_id" => ^agent_id, "type" => "state_change"}
      parent = AgentStates.get_envelope(agent_id)
      history = AgentStates.histories()[agent_id]
      activity = AgentActivity.get(agent_id)

      message = task_envelope(agent_id, legacy_tasklist_payload(agent_id))
      ref = push(socket, "envelope", message)

      assert_receive %Phoenix.Socket.Reply{ref: ^ref, status: :ok, payload: reply},
                     TestTimeouts.durable_reply()

      assert reply == %{}
      assert AgentStates.get_envelope(agent_id) == parent
      assert AgentStates.histories()[agent_id] == history
      assert AgentActivity.get(agent_id) == activity
      assert TaskStates.snapshot() == %{}
      refute_broadcast "envelope", %{"type" => "task", "agent_id" => ^agent_id}

      for {kind, status} <- [
            {"started", "running"},
            {"updated", "running"},
            {"completed", "completed"}
          ] do
        child = %{
          "kind" => kind,
          "status" => status,
          "agent_id" => agent_id,
          "task_id" => "child-1",
          "task_type" => "local_agent"
        }

        assert_reply push(socket, "envelope", task_envelope(agent_id, child)), :ok
        assert_broadcast "envelope", %{"type" => "task", "payload" => ^child}

        if status == "running" do
          assert %{^agent_id => %{"child-1" => %{"payload" => ^child}}} = TaskStates.snapshot()
        else
          assert TaskStates.snapshot() == %{}
        end
      end
    end

    for scenario <- [:first, :changed, :pending] do
      test "a legacy checklist alone preserves the #{scenario} session identity after reopen" do
        assert_legacy_session_reopen(unquote(scenario))
      end
    end

    for keep_launch? <- [true, false] do
      test "a legacy checklist obeys external pointer admission (launch retained: #{keep_launch?})" do
        id = "test.tasklist-external-#{unquote(keep_launch?)}"
        engine = "sample-engine"
        SessionPointers.record(id, nil, "/launch", engine)
        assert %{engine: ^engine} = SessionPointers.get(id)
        socket = join_wrapper(id)
        assert :sys.get_state(socket.channel_pid).assigns.external_engine == engine

        unless unquote(keep_launch?) do
          assert :ok = SessionPointers.delete(id)
        end

        message =
          id
          |> task_envelope(legacy_tasklist_payload(id))
          |> Map.put("session_id", "external-sid")
          |> Map.put("ext", %{"engine" => "claude-code", "cwd" => "/claimed"})

        assert_reply push(socket, "envelope", message), :ok

        if unquote(keep_launch?) do
          assert %{engine: ^engine, cwd: "/launch", session_id: "external-sid"} =
                   SessionPointers.get(id)
        else
          assert SessionPointers.get(id) == nil
        end
      end
    end
  end

  describe "activity replay windows" do
    defp result_for_activity(id, sid \\ "current") do
      envelope(id, "idle")
      |> Map.put("type", "result")
      |> Map.put("session_id", sid)
      |> Map.put("ts", "2000-01-01T00:00:00Z")
    end

    test "a superseding replay requires its own completion and preserves the live session" do
      id = "test.activity-replay-superseded"

      AgentActivity.begin_transition(
        id,
        "initial",
        :spawn,
        DateTime.to_iso8601(DateTime.utc_now())
      )

      socket = join_wrapper(id, "default", %{"transition_id" => "initial"})
      assert_reply push(socket, "envelope", envelope(id, "idle")), :ok
      assert_reply push(socket, "envelope", result_for_activity(id)), :ok
      :sys.get_state(AgentActivity)
      before_replay = AgentActivity.get(id)

      assert_reply push(socket, "history_reset", %{"replay_id" => "old"}), :ok
      assert_reply push(socket, "history_reset", %{"replay_id" => "new"}), :ok
      assert_reply push(socket, "history_replay_complete", %{"replay_id" => "old"}), :ok
      assert_reply push(socket, "history_replay_complete", %{}), :ok
      assert_reply push(socket, "envelope", result_for_activity(id, "historical")), :ok
      :sys.get_state(AgentActivity)
      during_replay = AgentActivity.get(id)
      assert during_replay.turns == before_replay.turns
      assert during_replay.session_id == "current"
      assert during_replay.last_activity_at >= before_replay.last_activity_at
      assert [%{"session_id" => "historical"}] = AgentStates.histories()[id]

      assert_reply push(socket, "history_replay_complete", %{"replay_id" => "new"}), :ok
      assert_reply push(socket, "envelope", result_for_activity(id)), :ok
      :sys.get_state(AgentActivity)
      assert %{turns: 2, session_id: "current"} = AgentActivity.get(id)
    end

    test "terminating a replay owner cannot leave suppression on its replacement" do
      id = "test.activity-replay-terminated"
      socket = join_wrapper(id)
      assert_reply push(socket, "envelope", envelope(id, "idle")), :ok
      assert_reply push(socket, "history_reset", %{"replay_id" => "abandoned"}), :ok
      down = Process.monitor(socket.channel_pid)
      Process.unlink(socket.channel_pid)
      :ok = close(socket)
      assert_receive {:DOWN, ^down, :process, _pid, _reason}, TestTimeouts.out_of_band()

      replacement = join_wrapper(id)
      assert_reply push(replacement, "envelope", envelope(id, "idle")), :ok

      for payload <- [%{}, %{"replay_id" => ""}, %{"replay_id" => 42}] do
        assert_reply push(replacement, "history_reset", payload), :ok
      end

      assert_reply push(replacement, "envelope", result_for_activity(id)), :ok
      :sys.get_state(AgentActivity)
      assert %{turns: 1} = AgentActivity.get(id)
    end

    test "a stale owner cannot start or complete the replacement owner's window" do
      id = "test.activity-replay-owner"

      AgentActivity.begin_transition(
        id,
        "initial",
        :spawn,
        DateTime.to_iso8601(DateTime.utc_now())
      )

      old = join_wrapper(id, "default", %{"transition_id" => "initial"})
      assert_reply push(old, "envelope", envelope(id, "idle")), :ok
      assert_reply push(old, "history_reset", %{"replay_id" => "shared-id"}), :ok
      # Simulate the registry handoff before the old channel finishes terminating.
      :ok = AgentStates.put(envelope(id, "idle"), owner: nil)
      current = join_wrapper(id)
      assert_reply push(current, "envelope", envelope(id, "idle")), :ok
      assert_reply push(old, "history_reset", %{"replay_id" => "shared-id"}), :ok
      assert_reply push(current, "envelope", result_for_activity(id)), :ok
      :sys.get_state(AgentActivity)
      assert %{turns: 1} = AgentActivity.get(id)

      assert_reply push(current, "history_reset", %{"replay_id" => "shared-id"}), :ok
      assert_reply push(old, "history_replay_complete", %{"replay_id" => "shared-id"}), :ok
      assert_reply push(old, "envelope", result_for_activity(id, "stale")), :ok
      down = Process.monitor(old.channel_pid)
      Process.unlink(old.channel_pid)
      :ok = close(old)
      assert_receive {:DOWN, ^down, :process, _pid, _reason}, TestTimeouts.out_of_band()
      assert_reply push(current, "envelope", result_for_activity(id, "historical")), :ok
      :sys.get_state(AgentActivity)
      assert %{turns: 1, session_id: "current"} = AgentActivity.get(id)

      assert_reply push(current, "history_replay_complete", %{"replay_id" => "shared-id"}), :ok
      assert_reply push(current, "envelope", result_for_activity(id)), :ok
      :sys.get_state(AgentActivity)
      assert %{turns: 2} = AgentActivity.get(id)
    end
  end

  describe "history_reset (resume 再構築, issue #50)" do
    test "履歴を全消去し history_reset を broadcast、最新状態は残す" do
      agent_id = "test.reset-1"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      # Seed a latest state + a reply line, then reset.
      ref = push(socket, "envelope", envelope(agent_id, "thinking"))
      assert_reply ref, :ok
      ref = push(socket, "envelope", log_env(agent_id))
      assert_reply ref, :ok
      assert [%{"payload" => %{"text" => "やります"}}] = AgentStates.histories()[agent_id]

      ref = push(socket, "history_reset", %{"replay_id" => "replay-1"})
      assert_reply ref, :ok

      # ADR-0051 D3-3: the field stays on the wire but is now always
      # `false` — IA comes back via `replay_ia`, so an old dashboard that
      # reads an absent field as `true` must be told explicitly.
      assert_broadcast "history_reset", %{
        "agent_id" => ^agent_id,
        "preserve_inter_agent" => false,
        "replay_id" => "replay-1"
      }

      # History gone; latest state untouched.
      refute Map.has_key?(AgentStates.histories(), agent_id)
      assert AgentStates.snapshot()[agent_id]["state"] == "thinking"
    end

    test "状態未確立(未知 agent)の history_reset は ack のみで broadcast しない" do
      agent_id = "test.reset-noop"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      ref = push(socket, "history_reset", %{})
      assert_reply ref, :ok
      refute_broadcast "history_reset", %{}
    end

    test "history_replay_complete は reset token を operator へ broadcast する" do
      agent_id = "test.reset-complete"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      ref = push(socket, "history_replay_complete", %{"replay_id" => "replay-1"})
      assert_reply ref, :ok

      assert_broadcast "history_replay_complete", %{
        "agent_id" => ^agent_id,
        "replay_id" => "replay-1"
      }
    end
  end

  describe "session_id ポインタの永続 (ADR-0014 F1, #49)" do
    test "session_id 付き envelope でポインタを記録する" do
      agent_id = "test.ptr-1"
      socket = join_wrapper(agent_id)

      env =
        envelope(agent_id, "thinking")
        |> Map.put("session_id", "sess-xyz")
        |> Map.put("ext", %{"cwd" => "/home/user/proj"})

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      assert KaoiroServer.SessionPointers.get(agent_id) ==
               %{
                 session_id: "sess-xyz",
                 cwd: "/home/user/proj",
                 engine: nil,
                 snapshot: nil,
                 effort_revision: nil
               }
    end

    test "session_id なし envelope はポインタを作らない" do
      agent_id = "test.ptr-2"
      socket = join_wrapper(agent_id)

      ref = push(socket, "envelope", envelope(agent_id, "thinking"))
      assert_reply ref, :ok

      assert KaoiroServer.SessionPointers.get(agent_id) == nil
    end
  end

  # #106: session transitions record SessionStarts only. They must not
  # change ClearWatermarks visibility or broadcast a client filter event.
  # SessionResets confirm_connection (Trigger 1) と外部 switch_session
  # (Trigger 2) の 2 経路でのみ前進する。以下 4 pin はクロエ 追加条件:
  #   - 条件 1: resume で境界を前進させない (dogfood 再起動 + 同一
  #     session 復帰後の durable IA 表示が壊れないこと)
  #   - 条件 2: 未発話 agent の初回 sid 報告で境界を前進させない
  #     (fresh spawn 直後の IA が誤って hidden 化しないこと)
  describe "session start 記録 trigger (#106)" do
    alias KaoiroServer.ClearWatermarks
    alias KaoiroServer.SessionPointers, as: SP

    setup do
      # 各 test 独立に境界と durable sid を purge。 テスト singleton は
      # per-run tmp DETS だが agent_id 名前空間は共有なので on_exit で
      # 明示 clean up する。
      on_exit(fn -> :ok end)
      :ok
    end

    test "条件 2a: fresh spawn の初 state_change (durable sid 未登録) で境界前進しない" do
      agent_id = "test.boundary-fresh"

      on_exit(fn ->
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
      end)

      socket = join_wrapper(agent_id)

      env =
        envelope(agent_id, "thinking")
        |> Map.put("session_id", "sess-fresh-1")

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      # durable sid が新規登録される (record_session_pointer 経由)。
      assert %{session_id: "sess-fresh-1"} = SP.get(agent_id)
      # 境界は未 seed のまま (Trigger 2 が「prior_sid nil のとき前進
      # しない」を守る)。 未発話 agent の初回 IA 保護。
      assert SessionStarts.get(agent_id) == nil
    end

    test "条件 1: 同一 sid の再報告 (dogfood restart + resume) で境界前進しない" do
      agent_id = "test.boundary-resume"
      # pre-restart 状態: durable sid が既に seed 済み。
      SP.record(agent_id, "sess-durable", "/proj")
      _ = :sys.get_state(SP)

      on_exit(fn ->
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
      end)

      socket = join_wrapper(agent_id)

      # 同じ sid で state_change (resume 経路)。
      env =
        envelope(agent_id, "waiting_input")
        |> Map.put("session_id", "sess-durable")

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      # 境界不変 (prior == new)。
      assert SessionStarts.get(agent_id) == nil
    end

    test "Trigger 2: durable prior_sid と異なる sid が届いたら境界を前進 (external switch)" do
      agent_id = "test.boundary-switch"
      SP.record(agent_id, "sess-old", "/proj")
      _ = :sys.get_state(SP)

      on_exit(fn ->
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
      end)

      socket = join_wrapper(agent_id)

      # 明示的な別 sid (restore/resume_session 経由の外部 switch を模擬)。
      env =
        envelope(agent_id, "waiting_input")
        |> Map.put("session_id", "sess-new")

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      # 境界が seed されている: tuple 記録 + display ISO。
      assert {{us, seq}, iso, sid} = SessionStarts.get(agent_id)
      assert is_integer(us) and is_integer(seq)
      assert String.match?(iso, ~r/^\d{4}-\d{2}-\d{2}T/)
      assert ClearWatermarks.get(agent_id) == nil
      # M3: Trigger 2 は envelope.session_id を transition identity と
      # して record する (crash 後 restart で同一 transition を retry
      # しても no-op になる)。
      assert sid == "sess-new"

      # durable sid も update されている (Trigger 2 は
      # record_session_pointer より前に走るので、record 前の値が読める
      # ことを確認済み)。
      assert %{session_id: "sess-new"} = SP.get(agent_id)
    end

    test "R1: crash後の old pointer + pending lazy boundary は new sid を二重advanceせず adopt" do
      agent_id = "test.boundary-r1-crash"
      SP.record(agent_id, "sess-old", "/proj")
      _ = :sys.get_state(SP)

      on_exit(fn ->
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
        SessionStarts.delete(agent_id)
      end)

      # Trigger 1 は Codex lazy sid=nil のまま、old pointer identity を
      # fsync済 boundary に残す。ここで detach 前 crash を模擬する。
      assert {:ok, {order1, display1, nil}} =
               SessionStarts.advance_transition(agent_id, nil, "sess-old", SessionStarts)

      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)
      env = envelope(agent_id, "waiting_input") |> Map.put("session_id", "sess-new")
      assert_reply push(socket, "envelope", env), :ok

      assert SessionStarts.get(agent_id) == {order1, display1, "sess-new"}
      # Trigger 1 が既に通知済みの boundary を patch しただけで、O2 の
      # live re-filter event は追加発火しない。
      refute_receive %Phoenix.Socket.Broadcast{event: "session_boundary_advanced"}
    end

    test "R1 non-regression: 通常detach後の nil→sid は Trigger 2 不発で adopt_sid" do
      agent_id = "test.boundary-r1-detach"
      SP.record(agent_id, "sess-old", "/proj")

      assert {:ok, {order1, display1, nil}} =
               SessionStarts.advance_transition(agent_id, nil, "sess-old", SessionStarts)

      SP.detach_session(agent_id)
      _ = :sys.get_state(SP)

      on_exit(fn ->
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
      end)

      socket = join_wrapper(agent_id)
      env = envelope(agent_id, "waiting_input") |> Map.put("session_id", "sess-new")
      assert_reply push(socket, "envelope", env), :ok
      assert SessionStarts.get(agent_id) == {order1, display1, "sess-new"}
    end

    test "R3: AgentStates cap error はchannelをcrashせず error reply、boundaryは成立する" do
      agent_id = "test.boundary-cap"
      SP.record(agent_id, "sess-old", "/proj")
      _ = :sys.get_state(SP)
      original_state = :sys.get_state(AgentStates)

      on_exit(fn ->
        :sys.replace_state(AgentStates, fn _ -> original_state end)
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
      end)

      # Directly seed the singleton to its documented cap. The entry values
      # are irrelevant to put/2's cap guard; this avoids 1000 channel joins.
      full_agents = Map.new(1..1000, fn n -> {"cap-#{n}", %{}} end)
      :sys.replace_state(AgentStates, fn state -> %{state | agents: full_agents} end)
      socket = join_wrapper(agent_id)

      env = envelope(agent_id, "waiting_input") |> Map.put("session_id", "sess-new")
      assert_reply push(socket, "envelope", env), :error, %{reason: "too_many_agents"}
      assert Process.alive?(socket.channel_pid)
      assert {{_us, _seq}, _display, "sess-new"} = SessionStarts.get(agent_id)

      # A living channel can process the next message after capacity recovers.
      :sys.replace_state(AgentStates, fn _ -> original_state end)
      assert_reply push(socket, "envelope", env), :ok
    end

    test "Trigger 2 は session_boundary_advanced を broadcast しない" do
      agent_id = "test.boundary-broadcast"
      SP.record(agent_id, "sess-a", "/proj")
      _ = :sys.get_state(SP)

      on_exit(fn ->
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
      end)

      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      env =
        envelope(agent_id, "waiting_input")
        |> Map.put("session_id", "sess-b")

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      refute_receive %Phoenix.Socket.Broadcast{event: "session_boundary_advanced"}
      assert {{_us, _seq}, display, "sess-b"} = SessionStarts.get(agent_id)
      assert String.match?(display, ~r/^\d{4}-\d{2}-\d{2}T/)
    end

    test "M2 fix-round: 新 session の初 envelope が IA でも、その IA が境界以下にならない" do
      # pre-M2 は store(envelope) の後に maybe_advance を呼んでいたので、
      # IA envelope が先に stamp を取り (order N) → boundary が後で
      # allocate (order N+1) となり、その current-session IA が reload で
      # filter 落ちする regression があった。 fix: advance を stamp 採番
      # より前に置く。
      agent_id = "test.boundary-order-ia"
      peer_id = "test.boundary-order-ia-peer"
      SP.record(agent_id, "sess-old", "/proj")
      _ = :sys.get_state(SP)

      # IA は route_inter_agent で受信 agent の existence/reachability check
      # (known? / connected?, issue #257) を通るので、peer を AgentStates に
      # seed しておく (直接 put)。owner: self() を渡さないと owning channel
      # 不在 = connected? false と判定され、この IA 送信自体が :disconnected
      # で reject されてしまう。
      :ok =
        AgentStates.put(
          %{
            "version" => "0",
            "agent_id" => peer_id,
            "persona" => %{"id" => "peer", "name" => "peer", "sprite_set" => "peer"},
            "ts" => "2026-07-23T14:00:00Z",
            "type" => "state_change",
            "state" => "idle",
            "payload" => %{},
            "ext" => %{}
          },
          owner: self()
        )

      on_exit(fn ->
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
        AgentStates.delete(peer_id)
      end)

      socket = join_wrapper(agent_id)

      # まず sess-old の state_change を送って AgentStates に snapshot を
      # 作る (以後 IA の append_log が :noop にならないため)。
      ref0 =
        push(
          socket,
          "envelope",
          envelope(agent_id, "idle") |> Map.put("session_id", "sess-old")
        )

      assert_reply ref0, :ok

      # 新 session の初 envelope が IA (transition + IA が同時)。
      ia_env = %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-07-23T15:00:00Z",
        "seq" => 1,
        "type" => "inter_agent_message",
        "state" => "tool_running",
        "session_id" => "sess-new",
        "payload" => %{
          "to" => peer_id,
          "conversation_id" => "cid-transition-#{System.unique_integer([:positive])}",
          "turn_number" => 1,
          "kind" => "inform",
          "body" => "hello",
          "meta" => %{"done" => false, "propose_next" => "reply"},
          "owner" => %{"kind" => "agent", "id" => agent_id},
          "new_conversation" => true
        },
        "ext" => %{}
      }

      ref = push(socket, "envelope", ia_env)
      # ADR-0051 D3-1: the acceptance ack carries the ingress stamp.
      assert_reply ref, :ok, %{"ingress_stamp" => [us, seq]}
      ia_order = {us, seq}

      # 境界の order は IA の order より小さい必要がある (advance が先)。
      assert [{^ia_order, _ia_env}] = AgentStates.ia_projection()[agent_id]
      {boundary_order, _display, _sid} = SessionStarts.get(agent_id)
      assert boundary_order < ia_order
    end

    test "Trigger 2: session_id 未同梱 envelope は境界に影響しない" do
      agent_id = "test.boundary-no-sid"
      SP.record(agent_id, "sess-x", "/proj")
      _ = :sys.get_state(SP)

      on_exit(fn ->
        SP.delete(agent_id)
        ClearWatermarks.delete(agent_id)
      end)

      socket = join_wrapper(agent_id)

      # session_id 無し (permission_request 等の中間 envelope)。
      ref = push(socket, "envelope", envelope(agent_id, "waiting_permission"))
      assert_reply ref, :ok

      assert SessionStarts.get(agent_id) == nil
    end
  end

  describe "成功 effective snapshot の永続 (ADR-0035 F3)" do
    test "pending/errorなしのeffectiveをsnapshotへ記録する" do
      agent_id = "test.snapshot-success"
      socket = join_wrapper(agent_id)

      env =
        envelope(agent_id, "waiting_input")
        |> Map.put("session_id", "sess-success")
        |> Map.put("ext", %{
          "effective" => %{"model" => "gpt-5.6-sol", "effort" => "low"}
        })

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      assert %{snapshot: snapshot} = KaoiroServer.SessionPointers.get(agent_id)
      assert snapshot == %{"model" => "gpt-5.6-sol", "effort" => "low"}
    end

    test "switch_error付きstate_changeは既存snapshotを更新しない" do
      agent_id = "test.snapshot-failure"
      socket = join_wrapper(agent_id)
      seed_snapshot(agent_id, "gpt-5.6-terra")

      env =
        envelope(agent_id, "error")
        |> Map.put("ext", %{
          "effective" => %{"model" => "not-entitled"},
          "switch_error" => %{
            "kind" => "model",
            "requested" => "not-entitled",
            "reason" => "turn_failed",
            "rolled_back_to" => "gpt-5.6-terra"
          }
        })

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      assert %{snapshot: %{"model" => "gpt-5.6-terra"}} =
               KaoiroServer.SessionPointers.get(agent_id)
    end

    test "pending model/effort付きstate_changeは既存snapshotを更新しない" do
      agent_id = "test.snapshot-pending"
      socket = join_wrapper(agent_id)
      seed_snapshot(agent_id, "gpt-5.6-terra")

      for pending <- [
            %{"pending_model" => "gpt-5.6-sol"},
            %{"pending_effort" => "high"}
          ] do
        ext = Map.put(pending, "effective", %{"model" => "pending-value"})
        ref = push(socket, "envelope", Map.put(envelope(agent_id, "idle"), "ext", ext))
        assert_reply ref, :ok
      end

      assert %{snapshot: %{"model" => "gpt-5.6-terra"}} =
               KaoiroServer.SessionPointers.get(agent_id)
    end
  end

  # Grok work unit 3a (issue #644): the grok host now puts model and effort
  # with their sources into `effective`; the wrapper's persistence guard in
  # its tests mirrors these three skip conditions.
  describe "grok effective snapshot" do
    test "stores a grok effective with model fields and keeps a permission it omits" do
      agent_id = "test.grok-644-store"
      socket = join_wrapper(agent_id)

      full = %{
        "model" => "grok-4.6",
        "model_source" => "env",
        "effort" => "low",
        "effort_source" => "launch",
        "sandbox" => "workspace-write",
        "network_access" => true
      }

      ref =
        push(
          socket,
          "envelope",
          envelope(agent_id, "idle")
          |> Map.put("session_id", "sess-grok-644")
          |> Map.put("ext", %{"engine" => "grok", "effective" => full})
        )

      assert_reply ref, :ok
      assert %{snapshot: ^full} = KaoiroServer.SessionPointers.get(agent_id)

      model_only = Map.drop(full, ["sandbox", "network_access"])

      ref =
        push(
          socket,
          "envelope",
          Map.put(envelope(agent_id, "idle"), "ext", %{
            "engine" => "grok",
            "effective" => %{model_only | "model" => "grok-4.7"}
          })
        )

      assert_reply ref, :ok

      assert %{snapshot: %{"model" => "grok-4.7", "sandbox" => "workspace-write"}} =
               KaoiroServer.SessionPointers.get(agent_id)
    end

    test "skips a grok status with a pending value or a switch error" do
      agent_id = "test.grok-644-skip"
      socket = join_wrapper(agent_id)
      seed_snapshot(agent_id, "grok-4.6")

      for marker <- [
            %{"pending_model" => "grok-4.5"},
            %{"pending_effort" => "low"},
            %{
              "switch_error" => %{
                "kind" => "model",
                "requested" => "grok-4.5",
                "reason" => "control_rejected",
                "rolled_back_to" => "grok-4.7"
              }
            }
          ] do
        ext =
          Map.merge(marker, %{
            "engine" => "grok",
            "effective" => %{"model" => "grok-4.7", "model_source" => "default"}
          })

        ref = push(socket, "envelope", Map.put(envelope(agent_id, "idle"), "ext", ext))
        assert_reply ref, :ok
      end

      assert %{snapshot: %{"model" => "grok-4.6"}} = KaoiroServer.SessionPointers.get(agent_id)
    end
  end

  # phase-17 17-11 (ε): boundary marker の to_session_id 後追い patch
  # 経路 (Codex lazy 采番用) の race テスト。maybe_patch_boundary_to_session_id
  # は record_session_pointer の直後に発火し、AgentStates.pending_boundary_patch
  # に stash が無ければ noop (通常 envelope の hot path に影響最小)。
  describe "session_boundary の to_session_id 後追い patch (17-11)" do
    test "pending stash 有りの envelope 到達で marker の to_session_id が確定する" do
      agent_id = "test.patch-1"
      socket = join_wrapper(agent_id)

      # AgentStates entry を先に作る (join 経路で通常できる、明示的に put)。
      idle_env = envelope(agent_id, "idle")
      ref0 = push(socket, "envelope", idle_env)
      assert_reply ref0, :ok

      # marker を stash 付き (to_session_id nil) で追加。SessionResets
      # 経由でなく直接 AgentStates を叩いてラボ環境を再現。
      marker =
        Map.merge(idle_env, %{
          "type" => "session_boundary",
          "state" => "idle",
          "payload" => %{
            "mode" => "new",
            "request_id" => "rs_patch_1",
            "to_session_id" => nil
          }
        })

      assert :ok = KaoiroServer.AgentStates.append_boundary(agent_id, marker)

      # 続く session_id 付き envelope の到達で patch fire。
      env_with_sid =
        envelope(agent_id, "thinking") |> Map.put("session_id", "sess-fresh-1")

      ref = push(socket, "envelope", env_with_sid)
      assert_reply ref, :ok

      history = KaoiroServer.AgentStates.histories()[agent_id]
      [patched_marker] = Enum.filter(history, &(&1["type"] == "session_boundary"))
      assert patched_marker["payload"]["to_session_id"] == "sess-fresh-1"
    end

    test "pending stash 無しの通常 envelope は patch fire しても noop (hot path 無害)" do
      # 15-8 Finding 2 同型穴の phase-17 版: reset が発火する前
      # (SessionResets.append_boundary 未実行) に旧 wrapper の envelope が
      # 到達しても、pending_boundary_patch が nil なので patch は noop
      # で marker を汚さない (order independence)。
      agent_id = "test.patch-noop"
      socket = join_wrapper(agent_id)

      env_with_sid =
        envelope(agent_id, "thinking") |> Map.put("session_id", "sess-normal")

      ref = push(socket, "envelope", env_with_sid)
      assert_reply ref, :ok

      # marker が存在しない → history に session_boundary なし、
      # SessionPointers は通常経路で record 済み。
      history = KaoiroServer.AgentStates.histories()[agent_id]
      assert history == nil or Enum.all?(history, &(&1["type"] != "session_boundary"))
    end
  end

  describe "after_join permission_mode push (#58)" do
    test "永続化された permission_mode を join 直後に push する" do
      agent_id = "test.after-join-perm-1"
      SessionPointers.record(agent_id, nil, "/launch", "claude-code")
      assert %{engine: "claude-code", session_id: nil} = SessionPointers.get(agent_id)
      KaoiroServer.PermissionModes.record(agent_id, "plan")
      # Wait for the cast to land before joining so the after_join push reads
      # the value (record is fire-and-forget).
      :ok = wait_until(fn -> KaoiroServer.PermissionModes.get(agent_id) == "plan" end)

      _socket = join_wrapper(agent_id)
      assert_push "set_permission_mode", %{mode: "plan"}
    end

    test "join skips retained mode rows for unsupported and unknown engines" do
      for engine <- ["codex", "antigravity", "grok", "muse", nil] do
        id = "test.after-join-unsupported-mode-#{engine || "unknown"}"

        if engine do
          SessionPointers.record(id, nil, "/launch", engine)
          assert %{engine: ^engine} = SessionPointers.get(id)
        end

        KaoiroServer.PermissionModes.record(id, "plan")
        assert KaoiroServer.PermissionModes.get(id) == "plan"
        _socket = join_wrapper(id)
        refute_push "set_permission_mode", _
        assert KaoiroServer.PermissionModes.get(id) == "plan"
      end
    end

    test "永続値が無ければ join 直後の set_permission_mode は飛ばない" do
      agent_id = "test.after-join-perm-2"
      assert KaoiroServer.PermissionModes.get(agent_id) == nil

      _socket = join_wrapper(agent_id)
      refute_push "set_permission_mode", _
    end

    defp wait_until(predicate, attempts \\ 50) do
      cond do
        predicate.() -> :ok
        attempts <= 0 -> :timeout
        true -> Process.sleep(5) && wait_until(predicate, attempts - 1)
      end
    end
  end

  describe "permission_sync join negotiation and after_join push (issue #305)" do
    defp permission_control(overrides \\ %{}) do
      Map.merge(
        %{
          "revision" => 0,
          "requested" => %{"sandbox" => "read-only", "network_access" => false},
          "status" => "pending",
          "constraints" => %{"approval" => "never", "enforcement" => "os"}
        },
        overrides
      )
    end

    defp seed_permission_settings(agent_id, engine, overrides \\ %{}) do
      _ =
        KaoiroServer.PermissionSettings.record_observation(
          agent_id,
          engine,
          permission_control(overrides)
        )

      :ok =
        wait_until(fn -> KaoiroServer.PermissionSettings.get(agent_id) != nil end)
    end

    test "external envelope uses the recorded launch engine for observers and session storage" do
      id = "test.external-display"
      engine = "sample-engine"
      SessionPointers.record(id, nil, "/launch", engine)
      assert %{engine: ^engine} = SessionPointers.get(id)
      socket = join_wrapper(id)
      @endpoint.subscribe("agents:lobby")
      selected = %{"model" => "small", "model_source" => "launch"}

      message =
        envelope(id, "idle")
        |> Map.put("session_id", "display-session")
        |> Map.put("ext", %{"engine" => "display-label", "effective" => selected})

      assert_reply push(socket, "envelope", message), :ok

      assert_broadcast "envelope", %{
        "agent_id" => ^id,
        "session_id" => "display-session",
        "ext" => %{"engine" => ^engine, "effective" => ^selected}
      }

      assert %{"engine" => ^engine} = AgentStates.snapshot()[id]["ext"]

      assert %{engine: ^engine, session_id: "display-session", snapshot: ^selected} =
               SessionPointers.get(id)
    end

    test "external launches project session metadata and keep permissions server-owned" do
      id = "test.external-session"
      engine = "sample-engine"
      SessionPointers.record(id, nil, "/launch", engine)
      assert %{engine: ^engine} = SessionPointers.get(id)
      seed_permission_settings(id, "codex")
      baseline = KaoiroServer.PermissionSettings.get(id)
      KaoiroServer.PermissionModes.record(id, "plan")
      assert KaoiroServer.PermissionModes.get(id) == "plan"

      {reply, socket} =
        join_wrapper_with_reply(id, "default", %{"permission_sync" => %{"engine" => "codex"}})

      assert reply["permission_sync"]
      assert_push "permission_sync", %{version: "0", control: nil, next: nil}
      refute_push "set_permission_mode", _

      selected = %{
        "model" => "small",
        "model_source" => "launch",
        "effort" => "low",
        "effort_source" => "launch"
      }

      axes = %{
        "permission_mode" => "plan",
        "sandbox" => "read-only",
        "network_access" => false,
        "approval" => "on-request"
      }

      ext = %{
        "cwd" => "/session",
        "effective" => Map.merge(selected, axes),
        "session_capabilities" => %{"supports_permission_switch" => true},
        "permission_control" => permission_control(%{"status" => "applying"})
      }

      @endpoint.subscribe("agents:lobby")

      for {reported, sid} <- [{engine, "session-1"}, {"codex", "session-2"}] do
        message =
          envelope(id, "idle")
          |> Map.put("session_id", sid)
          |> Map.put("ext", Map.put(ext, "engine", reported))

        assert_reply push(socket, "envelope", message), :ok

        assert_broadcast "envelope", %{
          "agent_id" => ^id,
          "session_id" => ^sid,
          "ext" => projected
        }

        assert projected["engine"] == engine
        assert projected["effective"] == selected
        assert projected["session_capabilities"]["supports_permission_switch"] == false
        refute Map.has_key?(projected, "permission_control")
        assert %{"session_id" => ^sid, "ext" => ^projected} = AgentStates.snapshot()[id]

        assert %{engine: ^engine, cwd: "/launch", session_id: ^sid, snapshot: ^selected} =
                 SessionPointers.get(id)

        assert KaoiroServer.PermissionSettings.get(id) == baseline
      end

      details = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "read-only", "network_access" => false},
        "reason" => "policy_mismatch"
      }

      assert_reply push(socket, "session_lifecycle", %{
                     "kind" => "permission_failed",
                     "at" => "2026-09-06T00:00:00Z",
                     "details" => details
                   }),
                   :ok

      refute Enum.any?(
               SessionLifecycleEvents.list_for_agent(id),
               &(&1.kind == "permission_failed")
             )
    end

    test "engine を宣言した join には reply に permission_sync: true が付く" do
      agent_id = "test.permsync-join-1"

      {reply, _socket} =
        join_wrapper_with_reply(agent_id, "default", %{
          "permission_sync" => %{"engine" => "codex"}
        })

      assert reply["permission_sync"] == true
    end

    test "permission_sync を宣言しない join には reply にそのキーが無い" do
      agent_id = "test.permsync-join-2"

      {reply, _socket} = join_wrapper_with_reply(agent_id)

      refute Map.has_key?(reply, "permission_sync")
    end

    test "設定が無い agent は permission_sync {control: nil, next: nil} を push する" do
      agent_id = "test.permsync-push-1"
      assert KaoiroServer.PermissionSettings.get(agent_id) == nil

      _socket =
        join_wrapper(agent_id, "default", %{"permission_sync" => %{"engine" => "codex"}})

      assert_push "permission_sync", %{version: "0", control: nil, next: nil}
    end

    test "設定がある agent はその control/next を push する" do
      agent_id = "test.permsync-push-2"
      seed_permission_settings(agent_id, "codex")

      _socket =
        join_wrapper(agent_id, "default", %{"permission_sync" => %{"engine" => "codex"}})

      assert_push "permission_sync", %{version: "0", control: control, next: next}
      assert control["revision"] == 0
      assert control["status"] == "pending"
      assert next == %{revision: 0, requested: %{sandbox: "read-only", network_access: false}}
    end

    test "join が permission_sync を要求しなければ push もされない" do
      agent_id = "test.permsync-push-3"
      seed_permission_settings(agent_id, "codex")

      _socket = join_wrapper(agent_id)

      refute_push "permission_sync", _
    end

    test "保存済み engine と join 宣言の engine が食い違えば {nil, nil} を push する" do
      agent_id = "test.permsync-push-4"
      seed_permission_settings(agent_id, "claude-code")

      _socket =
        join_wrapper(agent_id, "default", %{"permission_sync" => %{"engine" => "codex"}})

      assert_push "permission_sync", %{version: "0", control: nil, next: nil}
    end

    test "applied は sync 時に pending へ丸められ、submitted/effective は落ちるが last_effective は残る" do
      agent_id = "test.permsync-push-5"
      seed_permission_settings(agent_id, "codex")

      effective = %{"session_id" => "s1", "turn_id" => "t1", "execution_id" => "e1"}

      _ =
        KaoiroServer.PermissionSettings.record_observation(
          agent_id,
          "codex",
          permission_control(%{
            "status" => "applied",
            "submitted" => %{"execution_id" => "e1"},
            "effective" => effective
          })
        )

      :ok =
        wait_until(fn ->
          KaoiroServer.PermissionSettings.get(agent_id).control.status == :applied
        end)

      _socket =
        join_wrapper(agent_id, "default", %{"permission_sync" => %{"engine" => "codex"}})

      assert_push "permission_sync", %{version: "0", control: control}
      assert control["status"] == "pending"
      refute Map.has_key?(control, "submitted")
      refute Map.has_key?(control, "effective")
      assert control["last_effective"] == effective
    end

    test "state_change の ext.permission_control が PermissionSettings へ記録される" do
      agent_id = "test.permsync-record-1"
      socket = join_wrapper(agent_id)

      env =
        envelope(agent_id, "idle")
        |> Map.put("ext", %{
          "engine" => "codex",
          "permission_control" => permission_control()
        })

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      :ok = wait_until(fn -> KaoiroServer.PermissionSettings.get(agent_id) != nil end)
      entry = KaoiroServer.PermissionSettings.get(agent_id)
      assert entry.engine == "codex"
      assert entry.control.revision == 0
    end

    test "model switch pending 中でも ext.permission_control は独立して記録される" do
      agent_id = "test.permsync-record-2"
      socket = join_wrapper(agent_id)

      baseline =
        envelope(agent_id, "idle")
        |> Map.put("session_id", "sess-perm")
        |> Map.put("ext", %{"effective" => %{"model" => "m1"}})

      ref = push(socket, "envelope", baseline)
      assert_reply ref, :ok
      :ok = wait_until(fn -> SessionPointers.get(agent_id) != nil end)
      assert SessionPointers.get(agent_id).snapshot == %{"model" => "m1"}

      # `switch_error` triggers `record_snapshot_from_ext/2`'s whole-snapshot
      # skip (ADR-0035 F3) — SessionPointers must stay at the baseline above
      # even though this SAME envelope also carries a fresh
      # `permission_control`, which must still land independently.
      env =
        envelope(agent_id, "thinking")
        |> Map.put("session_id", "sess-perm")
        |> Map.put("ext", %{
          "engine" => "codex",
          "effective" => %{"model" => "m2"},
          "switch_error" => %{"reason" => "unsupported_model", "requested" => "m2"},
          "permission_control" => permission_control(%{"status" => "applying"})
        })

      ref = push(socket, "envelope", env)
      assert_reply ref, :ok

      :ok =
        wait_until(fn ->
          match?(%{control: %{status: :applying}}, KaoiroServer.PermissionSettings.get(agent_id))
        end)

      entry = KaoiroServer.PermissionSettings.get(agent_id)
      assert entry.control.status == :applying

      # The whole-snapshot skip is unaffected: SessionPointers is still the
      # pre-switch-error baseline, not "m2".
      assert SessionPointers.get(agent_id).snapshot == %{"model" => "m1"}
    end

    test "Antigravity display-only effective fields leave the snapshot intact" do
      agent_id = "test.agy-display-effective"
      socket = join_wrapper(agent_id)
      SessionPointers.record(agent_id, "sess-ag", nil, "antigravity")
      SessionPointers.record_snapshot(agent_id, %{"effort" => "low", "effort_source" => "config"})

      SessionPointers.record_snapshot(
        agent_id,
        %{"sandbox" => "read-only", "approval" => "local", "network_access" => true},
        antigravity_session: "sess-ag",
        preserve_replace_fields: true
      )

      assert %{snapshot: before} = SessionPointers.get(agent_id)
      assert %{"antigravity_raw_network" => true, "effort" => "low"} = before

      env =
        envelope(agent_id, "idle")
        |> Map.put("session_id", "sess-ag")
        |> Map.put("ext", %{
          "engine" => "antigravity",
          "effective" => %{"network_access" => false}
        })

      assert_reply push(socket, "envelope", env), :ok
      assert SessionPointers.get(agent_id).snapshot == before
    end

    test "confirmed permission snapshot carries the approval axis under a pending model switch (issue #359)" do
      agent_id = "test.permsync-approval-snapshot"
      socket = join_wrapper(agent_id)

      baseline =
        envelope(agent_id, "idle")
        |> Map.put("session_id", "sess-ag")
        |> Map.put("ext", %{"effective" => %{"model" => "gemini"}})

      ref = push(socket, "envelope", baseline)
      assert_reply(ref, :ok)
      :ok = wait_until(fn -> SessionPointers.get(agent_id) != nil end)

      cell = %{
        "sandbox" => "workspace-write",
        "network_access" => false,
        "approval" => "local"
      }

      applied = %{
        "revision" => 0,
        "requested" => cell,
        "status" => "applied",
        "constraints" => %{"approval" => "local", "enforcement" => "advisory"},
        "submitted" => %{"revision" => 0, "requested" => cell, "execution_id" => "e0"},
        "effective" => %{
          "revision" => 0,
          "requested" => cell,
          "execution_id" => "e0",
          "session_id" => "sess-ag",
          "turn_id" => "t0",
          "permission" => %{
            "sandbox" => "workspace-write",
            "approval" => "local",
            "enforcement" => "advisory"
          },
          "network_access" => false
        }
      }

      # pending_model triggers record_snapshot_from_ext/2's whole-snapshot skip,
      # but the applied approval must still confirm into SessionPointers on the
      # independent permission path (issue #359).
      env =
        envelope(agent_id, "thinking")
        |> Map.put("session_id", "sess-ag")
        |> Map.put("ext", %{
          "engine" => "antigravity",
          "effective" => %{"model" => "gemini-2"},
          "pending_model" => "gemini-2",
          "permission_control" => applied
        })

      ref = push(socket, "envelope", env)
      assert_reply(ref, :ok)

      :ok =
        wait_until(fn ->
          snap = SessionPointers.get(agent_id).snapshot
          Map.get(snap, "approval") == "local"
        end)

      snap = SessionPointers.get(agent_id).snapshot
      assert snap["approval"] == "local"
      assert snap["sandbox"] == "workspace-write"
      # The model switch is still pending, so the model snapshot stays baseline.
      assert snap["model"] == "gemini"
    end

    test "a mismatched Antigravity observation does not rewrite the pointer" do
      agent_id = "test.agy-observation-mismatch"
      sid = "sess-ag"

      SessionPointers.record(agent_id, sid, "/work", "antigravity")

      SessionPointers.record_snapshot(agent_id, %{
        "sandbox" => "workspace-write",
        "approval" => "local",
        "network_access" => false
      })

      _ = :sys.get_state(SessionPointers)

      baseline = %{
        "sandbox" => "workspace-write",
        "approval" => "local",
        "network_access" => false
      }

      _ =
        KaoiroServer.PermissionSettings.record_observation(agent_id, "antigravity", %{
          "revision" => 0,
          "requested" => baseline,
          "status" => "applied",
          "constraints" => %{"approval" => "local", "enforcement" => "advisory"},
          "effective" => %{"revision" => 0}
        })

      :ok =
        wait_until(fn -> KaoiroServer.PermissionSettings.get(agent_id) != nil end)

      {:ok, 1, requested} =
        KaoiroServer.PermissionSettings.submit_request(
          agent_id,
          "antigravity",
          %{sandbox: "danger-full-access", network_access: true, approval: "never"},
          %{kind: "user", id: "u1"},
          "t"
        )

      cell = %{
        "sandbox" => requested.sandbox,
        "approval" => requested.approval,
        "network_access" => requested.network_access
      }

      socket =
        join_wrapper(agent_id, "default", %{
          "permission_sync" => %{"engine" => "antigravity"}
        })

      mismatched =
        envelope(agent_id, "idle")
        |> Map.put("session_id", sid)
        |> Map.put("ext", %{
          "engine" => "antigravity",
          "permission_control" => %{
            "revision" => 1,
            "status" => "applied",
            "requested" => cell,
            "constraints" => %{"approval" => "never", "enforcement" => "advisory"},
            "submitted" => %{
              "revision" => 1,
              "requested" => cell,
              "execution_id" => "exec-1"
            },
            "effective" => %{
              "revision" => 1,
              "requested" => cell,
              "execution_id" => "exec-1",
              "session_id" => sid,
              "permission" => %{
                "sandbox" => "workspace-write",
                "approval" => "never",
                "enforcement" => "advisory"
              },
              "network_access" => true
            }
          }
        })

      assert_reply push(socket, "envelope", mismatched), :ok
      _ = :sys.get_state(SessionPointers)
      snap = SessionPointers.get(agent_id).snapshot
      assert snap["sandbox"] == "workspace-write"
      assert snap["network_access"] == false
      refute Map.has_key?(snap, "antigravity_raw_network")

      entry = KaoiroServer.PermissionSettings.get(agent_id)
      assert entry.control.revision == 1
      assert entry.control.status == :applied
    end

    test "stale pending baseline does not republish an earlier applied permission" do
      agent_id = "test.permsync-stale-pending"
      seed_snapshot(agent_id, "m1")
      prior_snapshot = %{"sandbox" => "workspace-write", "network_access" => true}
      SessionPointers.record_snapshot(agent_id, prior_snapshot)
      _ = :sys.get_state(SessionPointers)

      seed_permission_settings(agent_id, "codex")

      {:ok, 1, requested} =
        KaoiroServer.PermissionSettings.submit_request(
          agent_id,
          "codex",
          %{sandbox: "workspace-write", network_access: false},
          %{kind: "user", id: "u1"},
          "t"
        )

      requested_wire = %{
        "sandbox" => requested.sandbox,
        "network_access" => requested.network_access
      }

      old_effective = %{
        "permission" => %{"sandbox" => "workspace-write"},
        "network_access" => false
      }

      _ =
        KaoiroServer.PermissionSettings.record_observation(
          agent_id,
          "codex",
          permission_control(%{
            "revision" => 1,
            "requested" => requested_wire,
            "status" => "applied",
            "effective" => old_effective
          })
        )

      socket = join_wrapper(agent_id)

      stale_pending =
        envelope(agent_id, "idle")
        |> Map.put("ext", %{
          "engine" => "codex",
          "permission_control" => permission_control()
        })

      assert_reply push(socket, "envelope", stale_pending), :ok
      _ = :sys.get_state(SessionPointers)
      assert SessionPointers.get(agent_id).snapshot == Map.put(prior_snapshot, "model", "m1")

      current_effective = %{
        "permission" => %{"sandbox" => "workspace-write"},
        "network_access" => false
      }

      current_applied =
        envelope(agent_id, "idle")
        |> Map.put("ext", %{
          "engine" => "codex",
          "permission_control" =>
            permission_control(%{
              "revision" => 1,
              "requested" => requested_wire,
              "status" => "applied",
              "effective" => current_effective
            })
        })

      assert_reply push(socket, "envelope", current_applied), :ok

      :ok =
        wait_until(fn ->
          SessionPointers.get(agent_id).snapshot ==
            Map.merge(prior_snapshot, %{
              "model" => "m1",
              "sandbox" => "workspace-write",
              "network_access" => false
            })
        end)
    end

    test "an Antigravity launch-ceiling failure does not publish the stored applied value" do
      agent_id = "test.permsync-ceiling-failed"
      seed_snapshot(agent_id, "m1")

      prior_snapshot = %{
        "sandbox" => "workspace-write",
        "network_access" => false,
        "approval" => "on-request"
      }

      SessionPointers.record_snapshot(agent_id, prior_snapshot)
      _ = :sys.get_state(SessionPointers)

      over_ceiling = %{
        "sandbox" => "danger-full-access",
        "network_access" => true,
        "approval" => "never"
      }

      over_effective = %{
        "permission" => %{
          "sandbox" => "danger-full-access",
          "approval" => "never"
        },
        "network_access" => true
      }

      seed_permission_settings(agent_id, "antigravity", %{
        "status" => "applied",
        "requested" => over_ceiling,
        "constraints" => %{"approval" => "never", "enforcement" => "advisory"},
        "effective" => over_effective
      })

      socket = join_wrapper(agent_id)

      failed =
        permission_control(%{
          "requested" => over_ceiling,
          "status" => "failed",
          "reason" => "exceeds_launch_ceiling",
          "rolled_back_to" => prior_snapshot,
          "constraints" => %{"approval" => "never", "enforcement" => "advisory"}
        })

      env =
        envelope(agent_id, "idle")
        |> Map.put("ext", %{"engine" => "antigravity", "permission_control" => failed})

      assert_reply push(socket, "envelope", env), :ok

      entry = KaoiroServer.PermissionSettings.get(agent_id)
      assert entry.control.status == :failed
      assert entry.control.reason == "exceeds_launch_ceiling"
      assert SessionPointers.get(agent_id).snapshot == Map.put(prior_snapshot, "model", "m1")
    end

    test "a suspended permission store times out without taking down the channel or writing a snapshot" do
      agent_id = "test.permsync-store-timeout"

      previous_timeout =
        Application.fetch_env(:kaoiro_server, :permission_observation_timeout_ms)

      Application.put_env(
        :kaoiro_server,
        :permission_observation_timeout_ms,
        TestTimeouts.out_of_band()
      )

      on_exit(fn ->
        case previous_timeout do
          {:ok, timeout} ->
            Application.put_env(:kaoiro_server, :permission_observation_timeout_ms, timeout)

          :error ->
            Application.delete_env(:kaoiro_server, :permission_observation_timeout_ms)
        end
      end)

      seed_snapshot(agent_id, "m1")
      prior_snapshot = %{"sandbox" => "workspace-write", "network_access" => true}
      SessionPointers.record_snapshot(agent_id, prior_snapshot)
      _ = :sys.get_state(SessionPointers)

      old_effective = %{
        "permission" => %{"sandbox" => "workspace-write"},
        "network_access" => true
      }

      seed_permission_settings(agent_id, "codex", %{
        "status" => "applied",
        "requested" => %{"sandbox" => "workspace-write", "network_access" => true},
        "effective" => old_effective
      })

      socket = join_wrapper(agent_id)

      new_effective = %{
        "permission" => %{"sandbox" => "read-only"},
        "network_access" => false
      }

      env =
        envelope(agent_id, "idle")
        |> Map.put("ext", %{
          "engine" => "codex",
          "permission_control" =>
            permission_control(%{
              "status" => "applied",
              "requested" => %{"sandbox" => "workspace-write", "network_access" => true},
              "effective" => new_effective
            })
        })

      :ok = :sys.suspend(KaoiroServer.PermissionSettings)

      try do
        assert_reply push(socket, "envelope", env), :ok, %{}, TestTimeouts.slow_path()
        assert Process.alive?(socket.channel_pid)
        _ = :sys.get_state(SessionPointers)
        assert SessionPointers.get(agent_id).snapshot == Map.put(prior_snapshot, "model", "m1")
      after
        :ok = :sys.resume(KaoiroServer.PermissionSettings)
      end

      :ok =
        wait_until(fn ->
          KaoiroServer.PermissionSettings.get(agent_id).control.effective == new_effective
        end)

      _ = :sys.get_state(SessionPointers)
      assert SessionPointers.get(agent_id).snapshot == Map.put(prior_snapshot, "model", "m1")
    end

    test "an incoming envelope with both ext.effective and permission_control retains effort (issue #442)" do
      agent_id = "test.permsync-effort-retained"
      seed_snapshot(agent_id, "gpt-5")

      socket = join_wrapper(agent_id)

      cell = %{
        "sandbox" => "danger-full-access",
        "network_access" => true
      }

      applied = %{
        "revision" => 0,
        "requested" => cell,
        "status" => "applied",
        "constraints" => %{"approval" => "never", "enforcement" => "advisory"},
        "submitted" => %{"revision" => 0, "requested" => cell, "execution_id" => "e0"},
        "effective" => %{
          "revision" => 0,
          "requested" => cell,
          "execution_id" => "e0",
          "session_id" => "sess-codex-1",
          "turn_id" => "t0",
          "permission" => %{
            "sandbox" => "danger-full-access",
            "approval" => "never",
            "enforcement" => "advisory"
          },
          "network_access" => true
        }
      }

      env =
        envelope(agent_id, "idle")
        |> Map.put("session_id", "sess-codex-1")
        |> Map.put("ext", %{
          "engine" => "codex",
          "effective" => %{
            "model" => "gpt-5",
            "model_source" => "launch",
            "effort" => "high",
            "effort_source" => "launch",
            "sandbox" => "danger-full-access",
            "network_access" => true
          },
          "permission_control" => applied
        })

      ref = push(socket, "envelope", env)
      assert_reply(ref, :ok)

      :ok =
        wait_until(fn ->
          snap = SessionPointers.get(agent_id).snapshot
          is_map(snap) and Map.get(snap, "effort") == "high"
        end)

      pointer = SessionPointers.get(agent_id)
      snap = pointer.snapshot
      assert snap["effort"] == "high"
      assert snap["effort_source"] == "launch"
      assert snap["model"] == "gpt-5"
      assert snap["model_source"] == "launch"
      assert snap["sandbox"] == "danger-full-access"
      assert snap["network_access"] == true
      assert pointer.effort_revision != nil

      # Cross-language fixture binding:
      # Compare the real persisted snapshot with runner/test/fixtures/issue-442-persisted-snapshot.json
      # and assert byte-for-byte identity to prevent drift.
      fixture_path =
        Path.expand("../runner/test/fixtures/issue-442-persisted-snapshot.json", File.cwd!())

      encoded_snap = Jason.encode!(snap, pretty: true) <> "\n"

      if System.get_env("KAOIRO_WRITE_FIXTURES") == "1" do
        File.write!(fixture_path, encoded_snap)
      end

      if File.exists?(fixture_path) do
        assert File.read!(fixture_path) == encoded_snap
      else
        flunk(
          "Fixture file missing at #{fixture_path}. Re-generate with KAOIRO_WRITE_FIXTURES=1 mix test test/kaoiro_server_web/channels/wrapper_channel_test.exs:2676"
        )
      end
    end
  end

  describe "inter_agent_message ルーティング (protocol-inter-agent, phase-8)" do
    test "unavailable yield token write keeps the message and reports its downgrade" do
      from = "test.token-unavailable-director"
      to = "test.token-unavailable-assignee"
      cid = "token-unavailable-#{System.unique_integer([:positive])}"

      modes = %{
        "version" => "v1",
        "early" => "fold",
        "yield" => "tool_boundary",
        "stage_reports" => true
      }

      params = fn id ->
        %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_generation" => id,
          "delivery_resync" => "skip-v1",
          "inter_agent_reply_basis" => "v1",
          "inter_agent_delivery_modes" => modes,
          "work_control" => "v1"
        }
      end

      sender = join_wrapper(from, "default", params.(from))
      recipient = join_wrapper(to, "default", params.(to))
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      assert_reply push(recipient, "envelope", envelope(to, "idle")), :ok
      on_exit(fn -> DeliveryStates.delete(to) end)

      id = fn ->
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"
      end

      director = %{"kind" => "agent", "id" => from}
      assignee = %{"kind" => "agent", "id" => to}

      assert {:ok, %{work: nomination}} =
               KaoiroServer.WorkStore.apply(
                 director,
                 %{"op" => "assign", "operation_id" => id.(), "title" => cid},
                 %{recipient: to, conversation_id: cid, turn_number: 1, new_conversation?: true}
               )

      assert {:ok, %{work: active}} =
               KaoiroServer.WorkStore.apply(
                 assignee,
                 %{
                   "op" => "accept_assignment",
                   "operation_id" => id.(),
                   "work_id" => nomination.work_id
                 },
                 %{recipient: from, conversation_id: cid, turn_number: 2}
               )

      fake = :"token_unavailable_read_only_#{System.unique_integer([:positive])}"
      path = Path.join([System.tmp_dir!(), "kaoiro_test_dets", "#{fake}.dets"])
      File.mkdir_p!(Path.dirname(path))
      File.rm(path)
      {:ok, ^fake} = :dets.open_file(fake, file: String.to_charlist(path))
      :ok = :dets.close(fake)
      {:ok, ^fake} = :dets.open_file(fake, file: String.to_charlist(path), access: :read)
      original_table = :sys.get_state(KaoiroServer.WorkStore).table

      :sys.replace_state(KaoiroServer.WorkStore, fn state -> %{state | table: fake} end)

      try do
        env = inter_envelope(from, to, cid: cid)

        payload =
          env["payload"]
          |> Map.put("delivery_intent", "yield")
          |> Map.put("in_reply_to", 0)
          |> Map.put("work_id", active.work_id)
          |> Map.put("expected_authority_epoch", active.authority_epoch)

        assert_reply push(sender, "envelope", %{env | "payload" => payload}), :ok, %{
          "delivery_authority" => %{
            requested: "yield",
            granted: "early",
            downgrade: "yield_token_unavailable"
          }
        }

        assert ConversationStates.get(cid) != nil

        refute Enum.any?(:sys.get_state(KaoiroServer.WorkStore).yield_tokens, fn {_id, token} ->
                 token.work_id == active.work_id
               end)
      after
        :sys.replace_state(KaoiroServer.WorkStore, fn state ->
          %{state | table: original_table}
        end)

        :ok = :dets.close(fake)
        File.rm(path)
      end
    end

    test "V9 fifth unresolved early item from one pair is downgraded" do
      from = "test.early-quota-sender"
      to = "test.early-quota-recipient"
      modes = %{"version" => "v1", "early" => "fold", "yield" => "none", "stage_reports" => true}

      params = fn id ->
        %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_generation" => id,
          "delivery_resync" => "skip-v1",
          "inter_agent_reply_basis" => "v1",
          "inter_agent_delivery_modes" => modes
        }
      end

      sender = join_wrapper(from, "default", params.(from))
      recipient = join_wrapper(to, "default", params.(to))
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      assert_reply push(recipient, "envelope", envelope(to, "idle")), :ok
      on_exit(fn -> DeliveryStates.delete(to) end)

      for index <- 1..5 do
        env = inter_envelope(from, to)

        payload =
          env["payload"]
          |> Map.put("delivery_intent", "early")
          |> Map.put("in_reply_to", 0)

        ref = push(sender, "envelope", %{env | "payload" => payload})

        if index < 5 do
          assert_reply ref, :ok, %{"delivery_authority" => %{granted: "early"}}
        else
          assert_reply ref, :ok, %{
            "delivery_authority" => %{
              granted: "normal",
              downgrade: "early_quota"
            }
          }
        end
      end

      assert {4, 4} = DeliveryStates.pending_early(from, to)
    end

    test "V2 V3 V4 capability role and epoch bound yield" do
      Process.flag(:trap_exit, true)
      from = "test.delivery-capability-director"
      to = "test.delivery-capability-assignee"
      cid = "yield-capability-#{System.unique_integer([:positive])}"

      sender_modes = %{
        "version" => "v1",
        "early" => "fold",
        "yield" => "tool_boundary",
        "stage_reports" => true
      }

      recipient_modes = %{sender_modes | "early" => "none", "yield" => "none"}

      join = fn id, modes ->
        join_wrapper(id, "default", %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_generation" => id,
          "delivery_resync" => "skip-v1",
          "inter_agent_reply_basis" => "v1",
          "inter_agent_delivery_modes" => modes,
          "work_control" => "v1"
        })
      end

      sender = join.(from, sender_modes)
      recipient = join.(to, recipient_modes)
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      assert_reply push(recipient, "envelope", envelope(to, "idle")), :ok
      on_exit(fn -> DeliveryStates.delete(to) end)

      op_id = fn ->
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"
      end

      director = %{"kind" => "agent", "id" => from}
      assignee = %{"kind" => "agent", "id" => to}

      assert {:ok, %{work: nominated}} =
               KaoiroServer.WorkStore.apply(
                 director,
                 %{"op" => "assign", "operation_id" => op_id.(), "title" => cid},
                 %{recipient: to, conversation_id: cid, turn_number: 1, new_conversation?: true}
               )

      assert {:ok, %{work: active}} =
               KaoiroServer.WorkStore.apply(
                 assignee,
                 %{
                   "op" => "accept_assignment",
                   "operation_id" => op_id.(),
                   "work_id" => nominated.work_id
                 },
                 %{recipient: from, conversation_id: cid, turn_number: 2}
               )

      @endpoint.subscribe("wrapper:" <> to)
      env = inter_envelope(from, to, cid: cid)

      payload =
        env["payload"]
        |> Map.put("delivery_intent", "yield")
        |> Map.put("in_reply_to", 0)
        |> Map.put("work_id", active.work_id)
        |> Map.put("expected_authority_epoch", active.authority_epoch)

      ref = push(sender, "envelope", %{env | "payload" => payload})

      assert_reply ref, :ok, %{
        "delivery_authority" => %{
          requested: "yield",
          granted: "normal",
          downgrade: "unsupported_by_recipient"
        }
      }

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^to,
        event: "envelope",
        payload: %{
          "payload" => %{
            "delivery_authority" => %{granted: "normal", downgrade: "unsupported_by_recipient"}
          }
        }
      }

      reverse = inter_envelope(to, from, cid: cid, turn: 2, new_conversation: false)

      reverse_payload =
        reverse["payload"]
        |> Map.put("delivery_intent", "yield")
        |> Map.put("in_reply_to", 1)
        |> Map.put("work_id", active.work_id)
        |> Map.put("expected_authority_epoch", active.authority_epoch)

      assert_reply push(recipient, "envelope", %{reverse | "payload" => reverse_payload}), :ok, %{
        "delivery_authority" => %{
          requested: "yield",
          granted: "early",
          downgrade: "yield_not_authorized"
        }
      }

      :sys.replace_state(KaoiroServer.WorkStore, fn state ->
        put_in(state, [:works, active.work_id, :authority_epoch], 2)
      end)

      :ok = close(recipient)
      receiving = join.(to, %{recipient_modes | "early" => "fold"})
      assert_reply push(receiving, "envelope", envelope(to, "idle")), :ok
      stale_epoch = inter_envelope(from, to, cid: cid, turn: 3, new_conversation: false)

      stale_payload =
        stale_epoch["payload"]
        |> Map.put("delivery_intent", "yield")
        |> Map.put("in_reply_to", 2)
        |> Map.put("work_id", active.work_id)
        |> Map.put("expected_authority_epoch", active.authority_epoch)

      assert_reply push(sender, "envelope", %{stale_epoch | "payload" => stale_payload}), :ok, %{
        "delivery_authority" => %{
          requested: "yield",
          granted: "early",
          downgrade: "yield_not_authorized"
        }
      }
    end

    test "sender cannot supply delivery authority before conversation admission" do
      from = "test.work-forged-from"
      to = "test.work-forged-to"
      _recipient = seed_known(to)
      sender = seed_known(from)
      env = inter_envelope(from, to)

      payload =
        Map.put(env["payload"], "delivery_authority", %{
          "requested" => "yield",
          "granted" => "yield"
        })

      ref = push(sender, "envelope", %{env | "payload" => payload})
      assert_reply ref, :error, %{reason: "invalid value: payload.delivery_authority"}
      assert ConversationStates.get(payload["conversation_id"]) == nil
    end

    test "server stamps negotiated notice attribution and rejects a forged stamp" do
      from = "test.notice-attribution-from"
      to = "test.notice-attribution-to"
      _recipient = seed_known(to)

      {join_reply, sender} =
        join_wrapper_with_reply(from, "default", %{"notice_attribution" => "v1"})

      assert join_reply["notice_attribution"] == "v1"
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      @endpoint.subscribe("wrapper:" <> to)

      incoming = inter_envelope(from, to)
      assert_reply push(sender, "envelope", incoming), :ok

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^to,
        event: "envelope",
        payload: %{"payload" => %{"notice_attribution" => "v1"}}
      }

      forged = inter_envelope(from, to, cid: "forged-#{System.unique_integer([:positive])}")
      forged = put_in(forged, ["payload", "notice_attribution"], "v1")

      assert_reply push(sender, "envelope", forged), :error, %{
        reason: "invalid value: payload.notice_attribution"
      }
    end

    test "V35 work control requires join negotiation" do
      from = "test.work-unnegotiated-from"
      to = "test.work-unnegotiated-to"
      _recipient = seed_known(to)
      sender = join_wrapper(from)
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok

      env = inter_envelope(from, to)

      env =
        put_in(env, ["payload", "work_control"], %{
          "op" => "assign",
          "operation_id" =>
            "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}",
          "title" => "Unnegotiated work"
        })

      assert_reply push(sender, "envelope", env), :error, %{
        reason: "invalid value: payload.work_control"
      }

      assert ConversationStates.get(env["payload"]["conversation_id"]) == nil
    end

    test "V27d applied receipt without delivery outcome reports unknown" do
      from = "test.work-unknown-delivery-from"
      to = "test.work-unknown-delivery-to"
      _recipient = seed_known(to)
      sender = join_wrapper(from, "default", %{"work_control" => "v1"})
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      @endpoint.subscribe("wrapper:" <> to)

      operation_id =
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

      operation = %{
        "op" => "assign",
        "operation_id" => operation_id,
        "title" => "Unknown delivery"
      }

      env = inter_envelope(from, to)

      assert {:ok, _} =
               KaoiroServer.WorkStore.apply(
                 %{"kind" => "agent", "id" => from},
                 operation,
                 %{
                   recipient: to,
                   conversation_id: env["payload"]["conversation_id"],
                   turn_number: 1,
                   new_conversation?: true
                 }
               )

      assert_reply push(sender, "envelope", put_in(env, ["payload", "work_control"], operation)),
                   :error,
                   %{
                     reason: "work_operation_deduplicated",
                     send_not_attempted: true,
                     details: %{delivery: "unknown"}
                   } = rejection

      refute Map.has_key?(rejection, :ingress_stamp)
      assert ConversationStates.get(env["payload"]["conversation_id"]) == nil
      refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}, 20
    end

    test "work receipt hit rejects without an ingress stamp or another relay" do
      from = "test.work-receipt-from"
      to = "test.work-receipt-to"
      _recipient = seed_known(to)
      sender = join_wrapper(from, "default", %{"work_control" => "v1"})
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      @endpoint.subscribe("wrapper:" <> to)

      operation_id =
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

      operation = %{
        "op" => "assign",
        "operation_id" => operation_id,
        "title" => "Receipt test",
        "requires_verdict" => false
      }

      env = inter_envelope(from, to)
      env = put_in(env, ["payload", "work_control"], operation)

      assert_reply push(sender, "envelope", env), :ok, %{
        "ingress_stamp" => _,
        "work_control_result" => %{operation_id: ^operation_id}
      }

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^to,
        event: "envelope",
        payload: first_relay
      }

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^to,
        event: "envelope",
        payload: second_relay
      }

      assert Enum.any?([first_relay, second_relay], fn relay ->
               get_in(relay, ["payload", "work_control_result", :operation_id]) == operation_id
             end)

      for relay <- [first_relay, second_relay] do
        refute Map.has_key?(relay["payload"], "work_control")
      end

      retry_env = put_in(env, ["payload", "turn_number"], 2)

      assert_reply push(sender, "envelope", retry_env),
                   :error,
                   %{
                     reason: "work_operation_deduplicated",
                     send_not_attempted: true,
                     details: %{work_control_result: %{operation_id: ^operation_id}}
                   } = rejection

      assert rejection.details.delivery == "recorded"
      refute Map.has_key?(rejection, :ingress_stamp)

      refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"},
                     20

      assert %{turns: 1} = ConversationStates.get(env["payload"]["conversation_id"])

      assert {:ok, %{delivery: %{status: "recorded"}}} =
               KaoiroServer.WorkStore.op_result(%{"kind" => "agent", "id" => from}, operation_id)
    end

    test "unknown work outcome rejects without an ingress stamp" do
      from = "test.work-unknown-from"
      to = "test.work-unknown-to"
      _recipient = seed_known(to)
      sender = join_wrapper(from, "default", %{"work_control" => "v1"})
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok

      operation_id =
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

      env = inter_envelope(from, to)

      env =
        put_in(env, ["payload", "work_control"], %{
          "op" => "assign",
          "operation_id" => operation_id,
          "title" => "Unknown outcome"
        })

      :ok = :sys.suspend(ConversationStates)

      on_exit(fn ->
        :sys.resume(ConversationStates)
        :sys.resume(KaoiroServer.WorkStore)
      end)

      ref = push(sender, "envelope", env)

      assert wait_for_work_preview()
      :ok = :sys.suspend(KaoiroServer.WorkStore)
      :ok = :sys.resume(ConversationStates)

      assert_reply ref,
                   :error,
                   %{
                     reason: "work_outcome_unknown",
                     send_not_attempted: true,
                     details: %{operation_id: ^operation_id}
                   } = rejection,
                   TestTimeouts.slow_path(600)

      refute Map.has_key?(rejection, :ingress_stamp)
      assert ConversationStates.get(env["payload"]["conversation_id"]) == nil
      :ok = :sys.resume(KaoiroServer.WorkStore)
    end

    test "V26 K1 definite work rejection records no conversation turn" do
      from = "test.work-definite-failure-from"
      to = "test.work-definite-failure-to"
      cid = "work-definite-#{System.unique_integer([:positive])}"
      _recipient = seed_known(to)
      sender = join_wrapper(from, "default", %{"work_control" => "v1"})
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      @endpoint.subscribe("wrapper:" <> to)

      director = %{"kind" => "agent", "id" => from}
      assignee = %{"kind" => "agent", "id" => to}

      id = fn ->
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"
      end

      assert {:ok, %{work: nomination}} =
               KaoiroServer.WorkStore.apply(
                 director,
                 %{"op" => "assign", "operation_id" => id.(), "title" => cid},
                 %{recipient: to, conversation_id: cid, turn_number: 1, new_conversation?: true}
               )

      assert {:ok, %{work: active}} =
               KaoiroServer.WorkStore.apply(
                 assignee,
                 %{
                   "op" => "accept_assignment",
                   "operation_id" => id.(),
                   "work_id" => nomination.work_id
                 },
                 %{recipient: from, conversation_id: cid, turn_number: 2}
               )

      operation_id = id.()
      env = inter_envelope(from, to, cid: cid)

      env =
        put_in(env, ["payload", "work_control"], %{
          "op" => "submit",
          "operation_id" => operation_id,
          "work_id" => active.work_id,
          "expected_revision" => 0
        })

      assert_reply push(sender, "envelope", env), :error, %{reason: "unsupported_work_operation"}
      assert ConversationStates.get(cid) == nil

      assert {:error, :unknown_operation} =
               KaoiroServer.WorkStore.op_result(director, operation_id)

      refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}, 20
    end

    test "V26 K2 store crash before apply write records no conversation turn" do
      from = "test.work-crash-before-write-from"
      to = "test.work-crash-before-write-to"
      _recipient = seed_known(to)
      sender = join_wrapper(from, "default", %{"work_control" => "v1"})
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      @endpoint.subscribe("wrapper:" <> to)

      operation_id =
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

      env = inter_envelope(from, to)

      env =
        put_in(env, ["payload", "work_control"], %{
          "op" => "assign",
          "operation_id" => operation_id,
          "title" => "Crash before write"
        })

      :ok = :sys.suspend(ConversationStates)
      on_exit(fn -> :sys.resume(ConversationStates) end)
      ref = push(sender, "envelope", env)
      assert wait_for_work_preview()
      old_store = Process.whereis(KaoiroServer.WorkStore)
      :ok = :sys.suspend(KaoiroServer.WorkStore)
      :ok = :sys.resume(ConversationStates)

      assert wait_for_work_call(KaoiroServer.WorkStore, fn
               {:apply, _, _, _} -> true
               _ -> false
             end)

      Process.exit(old_store, :kill)
      assert_reply ref, :error, %{reason: "work_outcome_unknown", send_not_attempted: true}
      assert wait_for_new_work_store(old_store)
      assert ConversationStates.get(env["payload"]["conversation_id"]) == nil

      assert {:error, :unknown_operation} =
               KaoiroServer.WorkStore.op_result(%{"kind" => "agent", "id" => from}, operation_id)

      refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}, 20
    end

    test "V26 K3 store crash after sync keeps receipt without a conversation turn" do
      Process.flag(:trap_exit, true)
      from = "test.work-crash-after-sync-from"
      to = "test.work-crash-after-sync-to"
      cid = "work-crash-after-sync-#{System.unique_integer([:positive])}"
      _recipient = seed_known(to)
      sender = join_wrapper(from, "default", %{"work_control" => "v1"})
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      @endpoint.subscribe("wrapper:" <> to)

      director = %{"kind" => "agent", "id" => from}
      assignee = %{"kind" => "agent", "id" => to}

      id = fn ->
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"
      end

      assert {:ok, %{work: nomination}} =
               KaoiroServer.WorkStore.apply(
                 director,
                 %{"op" => "assign", "operation_id" => id.(), "title" => cid},
                 %{recipient: to, conversation_id: cid, turn_number: 1, new_conversation?: true}
               )

      assert {:ok, %{work: active}} =
               KaoiroServer.WorkStore.apply(
                 assignee,
                 %{
                   "op" => "accept_assignment",
                   "operation_id" => id.(),
                   "work_id" => nomination.work_id
                 },
                 %{recipient: from, conversation_id: cid, turn_number: 2}
               )

      store_path = :sys.get_state(KaoiroServer.WorkStore).path
      assert :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, KaoiroServer.WorkStore)

      {:ok, injected} =
        KaoiroServer.WorkStore.start_link(
          name: KaoiroServer.WorkStore,
          path: store_path,
          test_after_apply_sync: fn -> Process.exit(self(), :kill) end
        )

      on_exit(fn ->
        if Process.alive?(injected), do: stop_quietly(injected)

        case Enum.find(
               Supervisor.which_children(KaoiroServer.Supervisor),
               &(elem(&1, 0) == KaoiroServer.WorkStore)
             ) do
          {KaoiroServer.WorkStore, :undefined, _, _} ->
            Supervisor.restart_child(KaoiroServer.Supervisor, KaoiroServer.WorkStore)

          _ ->
            :ok
        end
      end)

      operation_id = id.()
      env = inter_envelope(from, to, cid: cid)

      env =
        put_in(env, ["payload", "work_control"], %{
          "op" => "complete",
          "operation_id" => operation_id,
          "work_id" => active.work_id,
          "expected_revision" => 1
        })

      assert_reply push(sender, "envelope", env), :error, %{
        reason: "work_outcome_unknown",
        send_not_attempted: true,
        details: %{operation_id: ^operation_id}
      }

      assert {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, KaoiroServer.WorkStore)
      assert :sys.get_state(KaoiroServer.WorkStore).test_after_apply_sync == nil

      assert {:ok, %{operation_id: ^operation_id} = receipt} =
               KaoiroServer.WorkStore.op_result(director, operation_id)

      refute Map.has_key?(receipt, :delivery)

      assert {:ok, %{work: %{revision: 2}}} =
               KaoiroServer.WorkStore.status(director, active.work_id)

      assert ConversationStates.get(cid) == nil
      refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}, 20
    end

    test "applied work with a raced conversation rejection has no ingress stamp" do
      from = "test.work-race-from"
      to = "test.work-race-to"
      _recipient = seed_known(to)
      sender = join_wrapper(from, "default", %{"work_control" => "v1"})
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok

      operation_id =
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

      env = inter_envelope(from, to)

      env =
        put_in(env, ["payload", "work_control"], %{
          "op" => "assign",
          "operation_id" => operation_id,
          "title" => "Raced admission"
        })

      payload = env["payload"]
      :ok = :sys.suspend(ConversationStates)

      on_exit(fn ->
        :sys.resume(ConversationStates)
        :sys.resume(KaoiroServer.WorkStore)
      end)

      ref = push(sender, "envelope", env)
      assert wait_for_work_preview()
      :ok = :sys.suspend(KaoiroServer.WorkStore)
      :ok = :sys.resume(ConversationStates)

      assert :ok =
               ConversationStates.record_bound_message(
                 payload["conversation_id"],
                 from,
                 to,
                 "competing turn",
                 1,
                 false,
                 true,
                 :legacy
               )

      :ok = :sys.resume(KaoiroServer.WorkStore)

      assert_reply ref,
                   :error,
                   %{
                     reason: "work_applied_message_rejected",
                     send_not_attempted: true,
                     details: %{
                       work_control_result: %{operation_id: ^operation_id},
                       conversation_error: "stale_turn"
                     }
                   } = rejection

      refute Map.has_key?(rejection, :ingress_stamp)

      assert {:ok, %{delivery: %{status: "not_recorded"}}} =
               KaoiroServer.WorkStore.op_result(%{"kind" => "agent", "id" => from}, operation_id)
    end

    test "V27b V27c recorded turn before relay has unknown delivery outcome" do
      assert_partial_work_cut(:before_relay)
    end

    test "V26 K6 relay before receipt update has unknown delivery outcome" do
      assert_partial_work_cut(:after_relay)
    end

    @tag :r2_fix
    test "S2 live channel returns the stamped reply after post-relay status timeout" do
      assert_partial_work_cut(:after_relay, true)
    end

    defp assert_partial_work_cut(cut, live_channel? \\ false) do
      Process.flag(:trap_exit, true)
      from = "test.work-cut-#{cut}-from"
      to = "test.work-cut-#{cut}-to"
      _recipient = seed_known(to)
      sender = join_wrapper(from, "default", %{"work_control" => "v1"})
      assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
      @endpoint.subscribe("wrapper:" <> to)

      operation_id =
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

      env = inter_envelope(from, to)

      env =
        put_in(env, ["payload", "work_control"], %{
          "op" => "assign",
          "operation_id" => operation_id,
          "title" => "Partial cut"
        })

      :ok = :sys.suspend(ConversationStates)

      on_exit(fn ->
        :sys.resume(ConversationStates)
        :sys.resume(KaoiroServer.WorkStore)
        :sys.resume(KaoiroServer.IngressOrder)
      end)

      ref = push(sender, "envelope", env)
      assert wait_for_work_preview()
      :ok = :sys.suspend(KaoiroServer.WorkStore)
      :ok = :sys.resume(ConversationStates)

      assert wait_for_work_call(KaoiroServer.WorkStore, fn
               {:apply, _, _, _} -> true
               _ -> false
             end)

      :ok = :sys.suspend(ConversationStates)
      :ok = :sys.resume(KaoiroServer.WorkStore)

      assert wait_for_work_call(ConversationStates, fn
               {:record, _, _, _, _, _, _, _, _} -> true
               _ -> false
             end)

      if cut == :before_relay, do: :ok = :sys.suspend(KaoiroServer.IngressOrder)
      if cut == :after_relay, do: :ok = :sys.suspend(KaoiroServer.WorkStore)
      :ok = :sys.resume(ConversationStates)

      if cut == :before_relay do
        assert wait_for_work_call(KaoiroServer.IngressOrder, &(&1 == :allocate))
        refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}, 20
      else
        assert_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}
        assert_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}

        assert wait_for_work_call(KaoiroServer.WorkStore, fn
                 {:status, _, _} -> true
                 _ -> false
               end)
      end

      if live_channel?,
        do: assert_reply(ref, :ok, %{"ingress_stamp" => _}, 7 * TestTimeouts.slow_path())

      assert %{turns: 1} = ConversationStates.get(env["payload"]["conversation_id"])
      :ok = close(sender)
      :ok = :sys.resume(KaoiroServer.IngressOrder)
      :ok = :sys.resume(KaoiroServer.WorkStore)

      assert {:ok, receipt} =
               KaoiroServer.WorkStore.op_result(%{"kind" => "agent", "id" => from}, operation_id)

      refute Map.has_key?(receipt, :delivery)
    end

    defp wait_for_work_call(module, predicate) do
      Enum.any?(1..100, fn _ ->
        queued =
          case Process.info(Process.whereis(module), :messages) do
            {:messages, messages} ->
              Enum.any?(messages, fn
                {:"$gen_call", _caller, request} -> predicate.(request)
                _ -> false
              end)

            _ ->
              false
          end

        if queued,
          do: true,
          else:
            (
              Process.sleep(10)
              false
            )
      end)
    end

    defp wait_for_new_work_store(previous) do
      Enum.any?(1..100, fn _ ->
        current = Process.whereis(KaoiroServer.WorkStore)

        if current && current != previous,
          do: true,
          else:
            (
              Process.sleep(10)
              false
            )
      end)
    end

    defp wait_for_work_preview do
      Enum.any?(1..100, fn _ ->
        queued =
          case Process.info(Process.whereis(ConversationStates), :messages) do
            {:messages, messages} ->
              Enum.any?(messages, fn
                {:"$gen_call", _caller, {:preview, _, _, _, _, _, _, _, _}} -> true
                _ -> false
              end)

            _ ->
              false
          end

        if queued,
          do: true,
          else:
            (
              Process.sleep(10)
              false
            )
      end)
    end

    defp inter_envelope(agent_id, to, opts \\ []) do
      meta =
        opts[:meta] ||
          %{"done" => false, "propose_next" => ""}

      payload = %{
        "to" => to,
        # Unique per call so the supervised ConversationStates (one instance
        # for the whole describe block) cannot leak state between tests via a
        # shared cid — that would surface as a false participants_mismatch.
        "conversation_id" => opts[:cid] || "cnv-#{System.unique_integer([:positive])}",
        "turn_number" => opts[:turn] || 1,
        "kind" => opts[:kind] || "inform",
        "body" => opts[:body] || "hi",
        "meta" => meta,
        "owner" => opts[:owner] || %{"kind" => "user", "id" => "operator"},
        # issue #252. Defaults true (matches ConversationStates.record_
        # message/8's own default): this describe block's cids are either
        # freshly minted here or a 2nd+ call reusing one this SAME helper
        # already created, so `existing` is never nil on a false-flagged
        # send by construction and the flag is moot for every pre-#252
        # test. Tests written FOR #252 pass `new_conversation: false`
        # explicitly to exercise the reject path.
        "new_conversation" => Keyword.get(opts, :new_conversation, true)
      }

      # 応答不能エラー通知 (#127) は optional。指定時のみ payload に載せる。
      payload =
        if opts[:error], do: Map.put(payload, "error", opts[:error]), else: payload

      %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-06-29T00:00:00Z",
        "type" => "inter_agent_message",
        "state" => "tool_running",
        "payload" => payload,
        "ext" => %{}
      }
    end

    # 受信側エージェント(to)が known? に通るよう、まず state_change を投入して
    # AgentStates に登録しておく。
    defp seed_known(agent_id) do
      socket = join_wrapper(agent_id)
      ref = push(socket, "envelope", envelope(agent_id, "idle"))
      assert_reply ref, :ok
      socket
    end

    # issue #359 M1: a socket whose join negotiated permission_sync for a given
    # engine, so socket.assigns[:permission_sync_engine] gates the turn_id
    # omission at the permission_applied audit ingestion.
    defp seed_known_with_engine(agent_id, engine) do
      socket = join_wrapper(agent_id, "default", %{"permission_sync" => %{"engine" => engine}})
      ref = push(socket, "envelope", envelope(agent_id, "idle"))
      assert_reply ref, :ok
      socket
    end

    # ADR-0051 D3-1: an accepted IA is stamped at ingress, and the stamped
    # envelope — not the raw one — is what gets projected, pushed to the
    # peer and broadcast. The stamp comes back on the acceptance ack.
    defp stamp_of(reply) do
      %{"ingress_stamp" => [us, seq]} = reply
      {us, seq}
    end

    defp with_stamp(env, {us, seq}, reply) do
      env
      |> Map.put("ingress_stamp", [us, seq])
      |> Map.update!("payload", &Map.put(&1, "delivery_authority", reply["delivery_authority"]))
    end

    # ADR-0051 D3-1 の中心不変条件 / ふじ 30-10 should S1: a rejected IA must
    # leave BOTH panes untouched. `ia_projection/0` omits panes whose `ia` map
    # is empty, so an absent key is exactly "this pane holds no IA". Asserted
    # per reject reason rather than once, because each reason exits the
    # validate chain at a different point and only a per-branch pin catches a
    # future check that gets moved after the upsert.
    defp assert_panes_empty(agent_ids) do
      projection = AgentStates.ia_projection()

      for agent_id <- agent_ids do
        refute Map.has_key?(projection, agent_id),
               "rejected IA leaked into #{agent_id}'s pane"
      end
    end

    test "正常な inter_agent_message を wrapper:<to> へ broadcast し agents:lobby も流す" do
      from_id = "test.iam-from"
      to_id = "test.iam-to"
      _to_socket = seed_known(to_id)
      from_socket = seed_known(from_id)

      @endpoint.subscribe("wrapper:" <> to_id)
      @endpoint.subscribe("agents:lobby")

      env = inter_envelope(from_id, to_id)
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :ok, reply
      stamp = stamp_of(reply)
      stamped = with_stamp(env, stamp, reply)
      delivered = Map.put(stamped, "delivery_seq", 1)

      assert_broadcast "envelope", ^stamped
      # ルーティング先(wrapper:<to>)にも stamp 付きで届く (受信側 wrapper が
      # sidecar に verbatim 記録するため)。
      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^to_id,
        event: "envelope",
        payload: ^delivered
      }

      # inter_agent_message は state_change ではないので AgentStates の latest
      # 状態(state)を上書きしない。transcript history にも入らず、per-pane
      # IA projection の sender / receiver 両方に同一 stamp で載る。
      assert AgentStates.snapshot()[from_id]["state"] == "idle"
      refute Map.has_key?(AgentStates.histories(), from_id)
      projection = AgentStates.ia_projection()
      assert [{^stamp, ^stamped}] = projection[from_id]
      assert [{^stamp, ^delivered}] = projection[to_id]
    end

    @tag :peer_return
    test "a first live state follows an unexpected disconnect once, even across a flap" do
      subject = "test.return-subject"
      first_peer = "test.return-first"
      other_peer = "test.return-other"
      cid = "return-existing"
      fresh = "return-fresh"
      first = seed_known(first_peer)
      other = seed_known(other_peer)
      old = seed_known(subject)
      sender = inter_envelope(first_peer, subject, cid: cid)
      assert_reply push(first, "envelope", sender), :ok
      assert_push "envelope", %{"payload" => %{"conversation_id" => ^cid}, "delivery_seq" => seq}
      assert_reply push(old, "delivery_ack", %{"delivery_seq" => seq}), :ok

      assert_reply push(
                     first,
                     "envelope",
                     inter_envelope(first_peer, subject, cid: cid, turn: 2)
                   ),
                   :ok

      assert_push "envelope", %{
        "payload" => %{"conversation_id" => ^cid, "turn_number" => 2},
        "delivery_seq" => pending
      }

      assert pending == seq + 1
      Process.unlink(old.channel_pid)
      :ok = close(old)
      assert_return_terminal(first_peer, cid)

      assert_reply push(other, "envelope", inter_envelope(other_peer, subject, cid: fresh)),
                   :error,
                   %{reason: "disconnected"}

      assert ConversationStates.get(fresh) == nil

      {reply, successor} =
        join_wrapper_with_reply(subject, "default", %{
          "delivery_generation" => "return-new-generation"
        })

      assert %{"delivery" => %{issued_seq: ^pending, acked_seq: ^pending}} = reply
      refute_push "envelope", %{"payload" => %{"conversation_id" => ^cid, "turn_number" => 2}}

      refute_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^first_peer,
                       event: "envelope",
                       payload: %{"payload" => %{"body" => "The server observed " <> _}}
                     },
                     30

      assert_reply push(successor, "envelope", envelope(subject, "idle")), :ok
      assert_peer_return(first_peer, cid, subject)
      assert_reply push(successor, "envelope", envelope(subject, "thinking")), :ok

      assert_reply push(
                     first,
                     "envelope",
                     inter_envelope(first_peer, subject, cid: cid, turn: 3)
                   ),
                   :ok

      assert %{issued_seq: sent} = DeliveryStates.get(subject)
      assert sent == pending + 1
      Process.unlink(successor.channel_pid)
      :ok = close(successor)

      refute_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^first_peer,
        event: "envelope",
        payload: %{"agent_id" => "server", "payload" => %{"error" => %{"code" => "disconnected"}}}
      }

      refute_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^first_peer,
        event: "envelope",
        payload: %{"payload" => %{"body" => "The server observed " <> _}}
      }

      refute_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^other_peer,
        event: "envelope"
      }
    end

    @tag :peer_return
    test "the old channel blocks a successor join until the terminal notice has been sent" do
      subject = "test.return-ordered"
      old = seed_known(subject)
      [{peer, cid}] = return_targets(subject, 1)
      Process.unlink(old.channel_pid)

      with_held_return_ledger(fn ->
        closing = Task.async(fn -> close(old) end)
        assert wait_for_work_call(DeliveryStates, &match?({:issue_synthetic, ^peer, _}, &1))

        params = Map.put(delivery_join_params("return-successor"), "persona_id", "default")

        assert {:error, %{reason: "already_connected"}} =
                 KaoiroServerWeb.WrapperSocket
                 |> socket(nil, %{})
                 |> subscribe_and_join(WrapperChannel, "wrapper:" <> subject, params)

        :ok = :sys.resume(DeliveryStates)
        assert :ok = Task.await(closing, TestTimeouts.durable_reply())
      end)

      assert_return_terminal(peer, cid)
      seed_known(subject)
      assert_peer_return(peer, cid, subject)
    end

    @tag :peer_return
    test "return fan-out lets a different stop and a queued push proceed" do
      subject = "test.return-isolation"
      old = seed_known(subject)
      targets = return_targets(subject, 2)
      Process.unlink(old.channel_pid)
      :ok = close(old)
      for {peer, cid} <- targets, do: assert_return_terminal(peer, cid)
      successor = join_wrapper(subject)

      host = "return-stop-host"
      other = host <> ".peer"
      seed_known(other)
      :ok = HostRegistry.register(host, %{policy: :accept_all, cwd_allowlist: []}, self())
      fingerprint = Auth.socket_id("tok-operator")
      Application.put_env(:kaoiro_server, :client_tokens, "tok-operator:operator")
      on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)
      @endpoint.subscribe("runner:" <> host)

      {:ok, _, operator} =
        KaoiroServerWeb.ClientSocket
        |> socket(nil, %{
          role: :operator,
          credential: {:token_fingerprint, fingerprint},
          socket_id: fingerprint
        })
        |> subscribe_and_join(KaoiroServerWeb.AgentsChannel, "agents:lobby")

      with_held_return_ledger(fn ->
        assert_reply push(successor, "envelope", envelope(subject, "idle")), :ok
        assert_held_return(subject)
        active = Task.async(fn -> PlannedDisconnects.active?(other) end)
        assert {:ok, false} = Task.yield(active, TestTimeouts.store_step())
        assert_reply push(operator, "stop", %{"host_id" => host, "agent_id" => other}), :ok
        assert_broadcast "stop", %{"agent_id" => ^other}

        ref =
          push(successor, "status_line_set", %{
            "version" => "0",
            "text" => "queued behind first target"
          })

        :ok = :sys.resume(DeliveryStates)

        first = next_peer_return(subject)

        receive do
          %Phoenix.Socket.Reply{ref: ^ref, status: :ok} ->
            :ok

          %Phoenix.Socket.Broadcast{
            topic: "wrapper:" <> _,
            event: "envelope",
            payload: %{
              "agent_id" => "server",
              "payload" => %{"body" => "The server observed " <> _}
            }
          } ->
            flunk("second target overtook the already queued push")
        after
          TestTimeouts.out_of_band() -> flunk("expected the queued push reply")
        end

        second = next_peer_return(subject)
        assert Enum.sort([first, second]) == Enum.sort(targets)
      end)
    end

    @tag :peer_return
    test "a recreated conversation cannot receive the original conversation's return" do
      subject = "test.return-recreated"
      old = seed_known(subject)
      [kept = {peer, cid}, {replaced, replaced_cid}] = return_targets(subject, 2)
      Process.unlink(old.channel_pid)
      :ok = close(old)
      assert_return_terminal(peer, cid)
      assert_return_terminal(replaced, replaced_cid)
      assert %{entry_ref: prior} = ConversationStates.get(replaced_cid)
      assert {:ok, _} = ConversationStates.close_by_operator(replaced_cid)

      :sys.replace_state(ConversationStates, fn state ->
        expired = state.clock.() - state.limits.tombstone_ttl_ms - 1
        put_in(state, [:conversations, replaced_cid, :closed_at], expired)
      end)

      send(Process.whereis(ConversationStates), :gc)
      assert ConversationStates.get(replaced_cid) == nil

      assert :ok =
               ConversationStates.record_message(
                 replaced_cid,
                 subject,
                 replaced,
                 "new",
                 1,
                 false,
                 true
               )

      assert %{entry_ref: next} = ConversationStates.get(replaced_cid)
      refute prior == next
      seed_known(subject)
      assert next_peer_return(subject) == kept

      refute_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^replaced,
                       event: "envelope",
                       payload: %{
                         "agent_id" => "server",
                         "payload" => %{"body" => "The server observed " <> _}
                       }
                     },
                     TestTimeouts.out_of_band()
    end

    for reason <- [:stop, :revoke] do
      @tag :peer_return
      test "a #{reason} after taking the batch suppresses its remaining return target" do
        reason = unquote(reason)
        subject = "test.return-#{reason}"
        old = seed_known(subject)
        targets = return_targets(subject, 2)
        Process.unlink(old.channel_pid)
        :ok = close(old)
        for {peer, cid} <- targets, do: assert_return_terminal(peer, cid)
        successor = join_wrapper(subject)
        on_exit(fn -> TokenDenylist.restore(subject) end)

        with_held_return_ledger(fn ->
          assert_reply push(successor, "envelope", envelope(subject, "idle")), :ok
          assert_held_return(subject)
          assert :ok = stop_or_revoke_return(subject, reason)

          :ok = :sys.resume(DeliveryStates)
          assert next_peer_return(subject) in targets

          refute_receive %Phoenix.Socket.Broadcast{
                           event: "envelope",
                           payload: %{
                             "agent_id" => "server",
                             "payload" => %{"body" => "The server observed " <> _}
                           }
                         },
                         TestTimeouts.out_of_band()
        end)
      end
    end

    defp return_targets(subject, count) do
      for index <- 1..count do
        peer = "#{subject}-peer-#{index}"
        cid = "#{subject}-cid-#{index}"
        seed_known(peer)

        assert :ok =
                 ConversationStates.record_message(cid, subject, peer, "hello", 1, false, true)

        {peer, cid}
      end
    end

    defp stop_or_revoke_return(subject, :stop),
      do: AgentStates.record_disconnect_intent(subject, "operator", "stop")

    defp stop_or_revoke_return(subject, :revoke), do: TokenDenylist.revoke(subject)

    defp assert_held_return(subject) do
      assert wait_for_work_call(
               DeliveryStates,
               &match?({:issue_synthetic, _, %{kind: "reconnected", subject: ^subject}}, &1)
             )
    end

    defp with_held_return_ledger(fun) do
      :ok = :sys.suspend(DeliveryStates)

      try do
        fun.()
      after
        :sys.resume(DeliveryStates)
      end
    end

    defp assert_return_terminal(peer, cid) do
      assert_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^peer,
                       event: "envelope",
                       payload: %{
                         "agent_id" => "server",
                         "payload" => %{
                           "conversation_id" => ^cid,
                           "error" => %{"code" => "disconnected"}
                         }
                       }
                     },
                     TestTimeouts.out_of_band()
    end

    defp assert_peer_return(peer, cid, subject) do
      prefix = "The server observed peer #{subject} return at "

      assert_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^peer,
                       event: "envelope",
                       payload: %{
                         "agent_id" => "server",
                         "ts" => ts,
                         "payload" =>
                           %{
                             "conversation_id" => ^cid,
                             "kind" => "inform",
                             "body" => body
                           } = payload
                       }
                     },
                     TestTimeouts.out_of_band()

      assert String.starts_with?(body, prefix <> ts)
      refute Map.has_key?(payload, "error")
    end

    defp next_peer_return(subject) do
      assert_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> peer,
                       event: "envelope",
                       payload: %{
                         "agent_id" => "server",
                         "payload" => %{
                           "conversation_id" => cid,
                           "body" => "The server observed " <> _ = body
                         }
                       }
                     },
                     TestTimeouts.out_of_band()

      assert String.starts_with?(body, "The server observed peer #{subject} return at ")
      {peer, cid}
    end

    test "planned 切断はreconnecting、matching join はreconnected、次の予告なし切断はdisconnected" do
      agent_id = "test.planned-cycle"
      peer_id = "test.planned-cycle-peer"
      cid = "cnv-planned-cycle"
      _peer_socket = seed_known(peer_id)
      old_socket = seed_known(agent_id)

      assert :ok =
               ConversationStates.record_message(cid, agent_id, peer_id, "before", 1, false, true)

      @endpoint.subscribe("wrapper:" <> peer_id)
      assert :ok = PlannedDisconnects.begin(agent_id, "transition-266", :restart)

      Process.unlink(old_socket.channel_pid)
      :ok = close(old_socket)

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^peer_id,
        event: "envelope",
        payload: %{
          "agent_id" => "server",
          "payload" => %{
            "conversation_id" => ^cid,
            "error" => %{"code" => "reconnecting"}
          }
        }
      }

      # A stale join id does not consume the intent. Exercise the exact CAS
      # without installing a second live channel owner in this test.
      assert :mismatch =
               KaoiroServerWeb.PeerConnectivity.confirm_connection(agent_id, "stale-transition")

      assert %{transition_id: "transition-266", phase: :disconnected} =
               PlannedDisconnects.get(agent_id)

      new_socket = join_wrapper(agent_id, "default", %{"transition_id" => "transition-266"})

      reconnected_body =
        "peer #{agent_id} is reachable; resend with the same conversation_id if needed"

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^peer_id,
        event: "envelope",
        payload: %{
          "agent_id" => "server",
          "payload" =>
            %{
              "conversation_id" => ^cid,
              "kind" => "inform",
              "body" => ^reconnected_body
            } = payload
        }
      }

      refute Map.has_key?(payload, "error")
      refute PlannedDisconnects.active?(agent_id)

      # The planned notice used a read-only snapshot, so the ordinary
      # unreachable claim remains available even if no post-reconnect IA was
      # exchanged before a later unexpected crash.
      assert_reply push(new_socket, "envelope", envelope(agent_id, "idle")), :ok
      Process.unlink(new_socket.channel_pid)
      :ok = close(new_socket)

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^peer_id,
        event: "envelope",
        payload: %{
          "agent_id" => "server",
          "payload" => %{
            "conversation_id" => ^cid,
            "error" => %{"code" => "disconnected"}
          }
        }
      }
    end

    # ADR-0055 phase-33 Stage B: the same planned disconnect -> matching
    # join cycle as the test above, checked against the recorded timeline
    # instead of the peer-facing broadcast.
    test "planned 切断 -> matching join は session_lifecycle へ reconnecting -> reconnected の順で記録する" do
      agent_id = "test.lifecycle-planned-cycle"
      old_socket = seed_known(agent_id)

      assert :ok = PlannedDisconnects.begin(agent_id, "transition-lifecycle", :restart)

      Process.unlink(old_socket.channel_pid)
      :ok = close(old_socket)

      assert [%{kind: "reconnecting", trigger: nil}] =
               SessionLifecycleEvents.list_for_agent(agent_id)

      _new_socket =
        join_wrapper(agent_id, "default", %{"transition_id" => "transition-lifecycle"})

      assert [
               %{kind: "reconnected", trigger: nil},
               %{kind: "reconnecting", trigger: nil}
             ] = SessionLifecycleEvents.list_for_agent(agent_id)
    end

    test "予告なし切断は session_lifecycle へ disconnected を記録する" do
      agent_id = "test.lifecycle-unplanned-disconnect"
      socket = seed_known(agent_id)

      Process.unlink(socket.channel_pid)
      :ok = close(socket)

      assert [%{kind: "disconnected", trigger: nil}] =
               SessionLifecycleEvents.list_for_agent(agent_id)
    end

    test "session_lifecycle inbound event は kind/trigger/at を記録する (well-formed)" do
      agent_id = "test.lifecycle-inbound-wellformed"
      socket = seed_known(agent_id)

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "compact_boundary",
          "trigger" => "request_compact",
          "at" => "2026-08-31T00:00:00Z"
        })

      assert_reply ref, :ok

      assert [
               %{
                 kind: "compact_boundary",
                 trigger: "request_compact",
                 at: "2026-08-31T00:00:00Z"
               }
             ] = SessionLifecycleEvents.list_for_agent(agent_id)
    end

    test "session_lifecycle inbound event は trigger 省略時 nil で記録する" do
      agent_id = "test.lifecycle-inbound-no-trigger"
      socket = seed_known(agent_id)

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "compacting",
          "at" => "2026-08-31T00:00:00Z"
        })

      assert_reply ref, :ok

      assert [%{kind: "compacting", trigger: nil}] =
               SessionLifecycleEvents.list_for_agent(agent_id)
    end

    test "session_lifecycle inbound event は malformed payload を無視して落とさない" do
      agent_id = "test.lifecycle-inbound-malformed"
      socket = seed_known(agent_id)

      ref = push(socket, "session_lifecycle", %{"kind" => 42, "at" => "T"})

      assert_reply ref, :ok
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    # ふじ Stage B round 1 must-fix B3 (2026-08-31): the channel ingress
    # end-to-end path, not only `SessionLifecycleEvents.valid_event?/3` in
    # isolation — a well-SHAPED (binary kind/at) but out-of-vocabulary wire
    # payload must no-op the whole event, not store a partially-repaired
    # row.
    test "session_lifecycle inbound event は未知の kind を no-op する" do
      agent_id = "test.lifecycle-inbound-unknown-kind"
      socket = seed_known(agent_id)

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "bogus_kind",
          "at" => "2026-08-31T00:00:00Z"
        })

      assert_reply ref, :ok
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    test "session_lifecycle inbound event は compact_boundary 以外への trigger を no-op する" do
      agent_id = "test.lifecycle-inbound-trigger-wrong-kind"
      socket = seed_known(agent_id)

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "compacting",
          "trigger" => "request_compact",
          "at" => "2026-08-31T00:00:00Z"
        })

      assert_reply ref, :ok
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    # ふじ Stage B round 2 must-fix B3-残り (2026-08-31): a wrong-TYPE
    # `trigger` (a JSON number, not a string) previously got sanitized to
    # `nil` by the channel handler before ever reaching
    # `SessionLifecycleEvents.append/5` — recorded as a legitimate-looking
    # "no trigger" event instead of the whole event being dropped. Distinct
    # from the malformed-payload test above (kind=42, a MISSING/wrong-typed
    # required field): here kind/at are well-formed and only trigger is
    # wrong-typed, so the channel's own `is_binary(kind) and is_binary(at)`
    # guard does not intercept it — this exercises `append/5`'s own
    # `valid_event?/3` gate.
    test "session_lifecycle inbound event は非 string trigger を sanitize せず no-op する" do
      agent_id = "test.lifecycle-inbound-trigger-wrong-type"
      socket = seed_known(agent_id)

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "compacting",
          "trigger" => 42,
          "at" => "2026-08-31T00:00:00Z"
        })

      assert_reply ref, :ok
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    test "permission_applied は details 付きで記録される (issue #305)" do
      agent_id = "test.lifecycle-permission-applied"
      socket = seed_known(agent_id)

      details = %{
        # Revision 0 (the launch baseline) is always within
        # PermissionSettings.known_revision?/3's allowed range, even for
        # an agent_id with no PermissionSettings entry at all (issue
        # #305 S1) — this test's own concern is detail storage, not the
        # ledger cross-check, which has its own dedicated tests below.
        "revision" => 0,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => false},
        "execution_id" => "e1",
        "session_id" => "s1",
        "turn_id" => "t1",
        "network_access" => false,
        "permission" => %{"sandbox" => "workspace-write", "approval" => "never"}
      }

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_applied",
          "at" => "2026-09-06T00:00:00Z",
          "details" => details
        })

      assert_reply ref, :ok

      assert [%{kind: "permission_applied", trigger: nil, details: stored}] =
               SessionLifecycleEvents.list_for_agent(agent_id)

      assert stored == details
    end

    test "permission_applied observation omitting turn_id is recorded for an antigravity socket (issue #359 M1)" do
      agent_id = "test.lifecycle-applied-noturn-antigravity"
      socket = seed_known_with_engine(agent_id, "antigravity")

      details = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => false},
        "execution_id" => "e1",
        "session_id" => "s1",
        "network_access" => false,
        "permission" => %{"sandbox" => "workspace-write", "approval" => "never"}
      }

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_applied",
          "at" => "2026-09-06T00:00:00Z",
          "details" => details
        })

      assert_reply ref, :ok

      assert [%{kind: "permission_applied", details: stored}] =
               SessionLifecycleEvents.list_for_agent(agent_id)

      assert stored == details
      refute Map.has_key?(stored, "turn_id")
    end

    test "permission_applied observation omitting turn_id is DROPPED for a codex socket (issue #359 M1)" do
      agent_id = "test.lifecycle-applied-noturn-codex"
      socket = seed_known_with_engine(agent_id, "codex")

      details = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => false},
        "execution_id" => "e1",
        "session_id" => "s1",
        "network_access" => false,
        "permission" => %{"sandbox" => "workspace-write", "approval" => "never"}
      }

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          ref =
            push(socket, "session_lifecycle", %{
              "kind" => "permission_applied",
              "at" => "2026-09-06T00:00:00Z",
              "details" => details
            })

          assert_reply ref, :ok
        end)

      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
      assert log =~ "omits turn_id"
    end

    test "permission_applied with turn_id present is recorded for an antigravity socket (future-proof, issue #359 M1)" do
      agent_id = "test.lifecycle-applied-turnid-antigravity"
      socket = seed_known_with_engine(agent_id, "antigravity")

      details = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => false},
        "execution_id" => "e1",
        "session_id" => "s1",
        "turn_id" => "t1",
        "network_access" => false,
        "permission" => %{"sandbox" => "workspace-write", "approval" => "never"}
      }

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_applied",
          "at" => "2026-09-06T00:00:00Z",
          "details" => details
        })

      assert_reply ref, :ok

      assert [%{kind: "permission_applied", details: stored}] =
               SessionLifecycleEvents.list_for_agent(agent_id)

      assert stored == details
    end

    test "permission_failed は details 付きで記録される (issue #305)" do
      agent_id = "test.lifecycle-permission-failed"
      socket = seed_known(agent_id)

      details = %{
        # Revision 0 for the same reason as the permission_applied test
        # above.
        "revision" => 0,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => false},
        "reason" => "policy_mismatch"
      }

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_failed",
          "at" => "2026-09-06T00:00:00Z",
          "details" => details
        })

      assert_reply ref, :ok

      assert [%{kind: "permission_failed", details: stored}] =
               SessionLifecycleEvents.list_for_agent(agent_id)

      assert stored == details
    end

    # issue #305 S1: `PermissionSettings.merge_observation/4` already
    # drops a revision the server never allocated from LIVE state ("a
    # revision the server never allocated is not actionable" — the
    # unknown-revision branch has its own tests in
    # permission_settings_test.exs). This mirrors the SAME rule for the
    # AUDIT trail: a wrapper report exceeding the agent's own allocation
    # ledger must not enter `SessionLifecycleEvents` either.
    test "known_revision? を超える permission_applied は merge_observation と同じ規則で drop される (issue #305 S1)" do
      agent_id = "test.lifecycle-permission-s1-exceeds"
      socket = seed_known(agent_id)

      seed_control = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "read-only", "network_access" => false},
        "status" => "pending",
        "constraints" => %{"approval" => "never", "enforcement" => "os"}
      }

      _ = KaoiroServer.PermissionSettings.record_observation(agent_id, "codex", seed_control)

      :ok =
        wait_until(fn -> KaoiroServer.PermissionSettings.get(agent_id) != nil end)

      # The only revision this agent's ledger has ever allocated is 0
      # (the seeded baseline) — nothing has gone through
      # submit_request/6, so revision 1 exceeds the known ceiling.
      details = %{
        "revision" => 1,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => false},
        "execution_id" => "e1",
        "session_id" => "s1",
        "turn_id" => "t1",
        "network_access" => false,
        "permission" => %{"sandbox" => "workspace-write", "approval" => "never"}
      }

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_applied",
          "at" => "2026-09-06T00:00:00Z",
          "details" => details
        })

      assert_reply ref, :ok
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    test "known_revision? の範囲内の permission_applied は記録される (issue #305 S1, positive control)" do
      agent_id = "test.lifecycle-permission-s1-within"
      socket = seed_known(agent_id)

      seed_control = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "read-only", "network_access" => false},
        "status" => "pending",
        "constraints" => %{"approval" => "never", "enforcement" => "os"}
      }

      _ = KaoiroServer.PermissionSettings.record_observation(agent_id, "codex", seed_control)

      {:ok, 1, _requested} =
        KaoiroServer.PermissionSettings.submit_request(
          agent_id,
          "codex",
          %{sandbox: "workspace-write"},
          %{"kind" => "user", "id" => "u1"},
          "2026-09-06T00:00:00Z"
        )

      details = %{
        "revision" => 1,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => false},
        "execution_id" => "e1",
        "session_id" => "s1",
        "turn_id" => "t1",
        "network_access" => false,
        "permission" => %{"sandbox" => "workspace-write", "approval" => "never"}
      }

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_applied",
          "at" => "2026-09-06T00:00:01Z",
          "details" => details
        })

      assert_reply ref, :ok

      assert [%{kind: "permission_applied", details: stored}] =
               SessionLifecycleEvents.list_for_agent(agent_id)

      assert stored == details
    end

    # code-review-assessment finding (2026-09-06): the S1 guard's own
    # `is_integer(revision)` accepted a NEGATIVE revision and passed it
    # straight to `known_revision?/3`, whose own guard requires
    # `revision >= 0` and has no fallback clause -- a wrapper-reported
    # negative revision raised FunctionClauseError inside
    # `handle_wrapper_in/3`, crashing that wrapper's channel process
    # (self-inflicted DoS reachable by any already-authenticated
    # wrapper). Fixed by tightening the ingress guard to `revision >= 0`
    # so a negative value falls through to `record_permission_event/5`'s
    # own graceful shape validation instead.
    test "負の revision は crash せず drop される (issue #305 S1, code-review finding)" do
      agent_id = "test.lifecycle-permission-s1-negative"
      socket = seed_known(agent_id)

      details = %{
        "revision" => -1,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => false},
        "execution_id" => "e1",
        "session_id" => "s1",
        "turn_id" => "t1",
        "network_access" => false,
        "permission" => %{"sandbox" => "workspace-write", "approval" => "never"}
      }

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_applied",
          "at" => "2026-09-06T00:00:00Z",
          "details" => details
        })

      assert_reply ref, :ok
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    # protocol.md "Permission lifecycle audit": the server "never trusts a
    # wrapper-produced permission_requested" — this is server-only audit
    # (agents_channel.ex's set_permission handler). A wrapper attempting to
    # forge one via the wire (e.g. a compromised/buggy wrapper trying to
    # inject a fake operator request into the audit trail) must be
    # rejected at this ingress boundary even though `permission_requested`
    # is otherwise a legal stored kind.
    test "wrapper 発の permission_requested は forged relay として reject される (issue #305)" do
      agent_id = "test.lifecycle-permission-requested-forged"
      socket = seed_known(agent_id)

      details = %{
        "revision" => 99,
        "requested" => %{"sandbox" => "danger-full-access", "network_access" => true},
        "actor" => %{"kind" => "user", "id" => "forged-operator"}
      }

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_requested",
          "at" => "2026-09-06T00:00:00Z",
          "details" => details
        })

      assert_reply ref, :ok
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    # Written out from docs/reference/protocol/channels.md rather than read
    # from SessionLifecycleEvents, so a wrong production list cannot make
    # its own test pass.
    for kind <- ~w(disconnected reconnecting reconnected session_reset_completed) do
      test "wrapper-produced server kind #{kind} is dropped at ingress" do
        agent_id = "test.lifecycle-drop-" <> String.replace(unquote(kind), "_", "-")
        socket = seed_known(agent_id)

        ref =
          push(socket, "session_lifecycle", %{
            "kind" => unquote(kind),
            "at" => "2026-10-27T00:00:00Z"
          })

        assert_reply ref, :ok

        ref =
          push(socket, "session_lifecycle", %{
            "kind" => "compacting",
            "at" => "2026-10-27T00:00:01Z"
          })

        assert_reply ref, :ok
        assert [%{kind: "compacting"}] = SessionLifecycleEvents.list_for_agent(agent_id)
      end
    end

    for kind <- ~w(compacting compact_boundary compact_failed resume_reserved
                   resume_fired threshold_notice conversation_reset) do
      test "wrapper-produced #{kind} is recorded" do
        agent_id = "test.lifecycle-keep-" <> String.replace(unquote(kind), "_", "-")
        socket = seed_known(agent_id)

        ref =
          push(socket, "session_lifecycle", %{
            "kind" => unquote(kind),
            "at" => "2026-10-27T00:00:00Z"
          })

        assert_reply ref, :ok

        assert [%{kind: unquote(kind), trigger: nil}] =
                 SessionLifecycleEvents.list_for_agent(agent_id)
      end
    end

    test "a dropped server kind is logged with its kind and agent but not its details" do
      agent_id = "test.lifecycle-drop-log"
      socket = seed_known(agent_id)

      log =
        capture_log(fn ->
          ref =
            push(socket, "session_lifecycle", %{
              "kind" => "disconnected",
              "at" => "2026-10-27T00:00:00Z",
              "details" => %{"origin" => "operator", "reason" => "planted-detail-marker"}
            })

          assert_reply ref, :ok
        end)

      assert log =~ ~s(wrapper-produced "disconnected" rejected)
      assert log =~ "agent_id=#{agent_id}"
      refute log =~ "planted-detail-marker"
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    # The per-kind clauses this replaced matched on `kind` alone, so a
    # missing or non-string `at` was logged too; keep that.
    test "a server kind without a string at is still logged and dropped" do
      agent_id = "test.lifecycle-drop-no-at"
      socket = seed_known(agent_id)

      for payload <- [
            %{"kind" => "session_reset_started"},
            %{"kind" => "permission_requested", "at" => 42}
          ] do
        log =
          capture_log(fn ->
            ref = push(socket, "session_lifecycle", payload)
            assert_reply ref, :ok
          end)

        assert log =~ "wrapper-produced #{inspect(payload["kind"])} rejected"
      end

      assert SessionLifecycleEvents.list_for_agent(agent_id) == []
    end

    test "planned window 中は IA を preflight bounce し pane・conversation・ledger を変更しない" do
      from_id = "test.planned-bounce-from"
      to_id = "test.planned-bounce-to"
      cid = "cnv-planned-bounce"
      _to_socket = seed_known(to_id)
      from_socket = seed_known(from_id)
      on_exit(fn -> DeliveryStates.delete(to_id) end)

      assert %{issued_seq: 0, acked_seq: 0} = DeliveryStates.bind(to_id, "process-266")
      before_ledger = DeliveryStates.get(to_id)
      assert :ok = PlannedDisconnects.begin(to_id, "transition-bounce", :restart)

      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid))
      assert_reply ref, :error, %{reason: "peer_reconnecting"}

      assert ConversationStates.get(cid) == nil
      assert_panes_empty([from_id, to_id])
      assert DeliveryStates.get(to_id) == before_ledger
    end

    test "planned target cap は {cid, peer} 50 件で閉じ、51 件目は待機契約なしで reject する" do
      from_id = "test.planned-cap-from"
      to_id = "test.planned-cap-to"
      from_socket = seed_known(from_id)
      _to_socket = seed_known(to_id)
      assert :ok = PlannedDisconnects.begin(to_id, "transition-cap", :restart)

      for n <- 1..50 do
        cid = "cnv-planned-cap-#{n}"
        ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid))
        assert_reply ref, :error, %{reason: "peer_reconnecting"}
        assert ConversationStates.get(cid) == nil
      end

      overflow_cid = "cnv-planned-cap-51"

      log =
        capture_log(fn ->
          ref =
            push(
              from_socket,
              "envelope",
              inter_envelope(from_id, to_id, cid: overflow_cid)
            )

          assert_reply ref, :error, %{reason: "peer_reconnecting_capacity"}
        end)

      assert log =~ "planned reconnecting target cap hit for #{to_id}"
      assert ConversationStates.get(overflow_cid) == nil
      assert_panes_empty([from_id, to_id])

      intent = PlannedDisconnects.get(to_id)

      assert 50 ==
               Enum.reduce(intent.targets, 0, fn {_cid, peers}, count ->
                 count + length(peers)
               end)

      # Announced-phase exact success closes only the 50 admitted promises.
      assert :reconnected =
               KaoiroServerWeb.PeerConnectivity.confirm_connection(
                 to_id,
                 "transition-cap"
               )

      closed_cids =
        for _ <- 1..50, into: MapSet.new() do
          assert_push "envelope", %{
            "payload" => %{
              "to" => ^from_id,
              "conversation_id" => cid,
              "kind" => "inform",
              "body" => body
            }
          }

          assert body =~ "is reachable"
          cid
        end

      assert closed_cids ==
               MapSet.new(Enum.map(1..50, &"cnv-planned-cap-#{&1}"))

      refute MapSet.member?(closed_cids, overflow_cid)
      refute_push "envelope", _, 50
      refute PlannedDisconnects.active?(to_id)
    end

    test "new wrapper の exact join が old terminate より先でも announced intent を一度だけ閉じる" do
      agent_id = "test.planned-announced-join"
      peer_id = "test.planned-announced-join-peer"
      cid = "cnv-planned-announced-join"
      old_socket = seed_known(agent_id)
      peer_socket = seed_known(peer_id)
      assert :ok = PlannedDisconnects.begin(agent_id, "transition-announced", :restart)

      ref = push(peer_socket, "envelope", inter_envelope(peer_id, agent_id, cid: cid))
      assert_reply ref, :error, %{reason: "peer_reconnecting"}

      # Make the stored incumbent owner dead before its channel's terminate
      # callback runs. reject_if_connected then admits the replacement, while
      # the later old terminate loses AgentStates' exact owner check.
      {dead_owner, dead_ref} = spawn_monitor(fn -> :ok end)
      assert_receive {:DOWN, ^dead_ref, :process, ^dead_owner, :normal}
      assert :ok = AgentStates.put(AgentStates.snapshot()[agent_id], owner: dead_owner)

      new_socket =
        join_wrapper(agent_id, "default", %{"transition_id" => "transition-announced"})

      assert_push "envelope", %{
        "payload" => %{
          "to" => ^peer_id,
          "conversation_id" => ^cid,
          "kind" => "inform",
          "body" => body
        }
      }

      assert body =~ "is reachable"
      refute PlannedDisconnects.active?(agent_id)

      # Install the replacement as current owner, then let the old callback
      # arrive. It must neither disconnect the replacement nor emit a second
      # terminal/reconnecting notice.
      assert_reply push(new_socket, "envelope", envelope(agent_id, "idle")), :ok
      Process.unlink(old_socket.channel_pid)
      :ok = close(old_socket)

      assert AgentStates.snapshot()[agent_id]["state"] == "idle"
      refute_push "envelope", _, 50
    end

    test "first-send bounce は ConversationStates 未作成でも matching join の reachable notice 対象になる" do
      agent_id = "test.planned-bounce-close"
      old_peer_id = "test.planned-bounce-close-old"
      bounced_peer_id = "test.planned-bounce-close-new"
      old_cid = "cnv-planned-bounce-close-old"
      bounced_cid = "cnv-planned-bounce-close-new"
      old_agent_socket = seed_known(agent_id)
      _old_peer_socket = seed_known(old_peer_id)
      bounced_peer_socket = seed_known(bounced_peer_id)

      assert :ok =
               ConversationStates.record_message(
                 old_cid,
                 agent_id,
                 old_peer_id,
                 "before",
                 1,
                 false,
                 true
               )

      @endpoint.subscribe("wrapper:" <> old_peer_id)
      @endpoint.subscribe("wrapper:" <> bounced_peer_id)
      assert :ok = PlannedDisconnects.begin(agent_id, "transition-bounce-close", :restart)

      Process.unlink(old_agent_socket.channel_pid)
      :ok = close(old_agent_socket)

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^old_peer_id,
        event: "envelope",
        payload: %{
          "payload" => %{
            "conversation_id" => ^old_cid,
            "error" => %{"code" => "reconnecting"}
          }
        }
      }

      ref =
        push(
          bounced_peer_socket,
          "envelope",
          inter_envelope(bounced_peer_id, agent_id, cid: bounced_cid)
        )

      assert_reply ref, :error, %{reason: "peer_reconnecting"}
      assert ConversationStates.get(bounced_cid) == nil

      _new_agent_socket =
        join_wrapper(agent_id, "default", %{"transition_id" => "transition-bounce-close"})

      reachable_body =
        "peer #{agent_id} is reachable; resend with the same conversation_id if needed"

      for {peer_id, cid} <- [{old_peer_id, old_cid}, {bounced_peer_id, bounced_cid}] do
        assert_received %Phoenix.Socket.Broadcast{
          topic: "wrapper:" <> ^peer_id,
          event: "envelope",
          payload: %{
            "payload" => %{
              "conversation_id" => ^cid,
              "kind" => "inform",
              "body" => ^reachable_body
            }
          }
        }
      end

      refute PlannedDisconnects.active?(agent_id)
    end

    test "terminal failure は過去の ordinary mark に関係なく reconnecting 済み union 全体へ届く" do
      agent_id = "test.planned-terminal-marked"
      marked_peer_id = "test.planned-terminal-marked-old"
      control_peer_id = "test.planned-terminal-marked-control"
      marked_cid = "cnv-planned-terminal-marked-old"
      control_cid = "cnv-planned-terminal-marked-control"
      _marked_peer_socket = seed_known(marked_peer_id)
      _control_peer_socket = seed_known(control_peer_id)
      agent_socket = seed_known(agent_id)
      @endpoint.subscribe("wrapper:" <> marked_peer_id)
      @endpoint.subscribe("wrapper:" <> control_peer_id)

      assert :ok =
               ConversationStates.record_message(
                 marked_cid,
                 agent_id,
                 marked_peer_id,
                 "old crash",
                 1,
                 false,
                 true
               )

      # Prior ordinary crash notification sets notified_unreachable.
      assert :unexpected =
               KaoiroServerWeb.PeerConnectivity.disconnect(
                 agent_id,
                 "2026-08-18T00:00:00Z"
               )

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^marked_peer_id,
        payload: %{"payload" => %{"error" => %{"code" => "disconnected"}}}
      }

      # Negative control: this conversation has no prior mark.
      assert :ok =
               ConversationStates.record_message(
                 control_cid,
                 agent_id,
                 control_peer_id,
                 "control",
                 1,
                 false,
                 true
               )

      assert :ok = PlannedDisconnects.begin(agent_id, "transition-terminal-marked", :restart)
      Process.unlink(agent_socket.channel_pid)
      :ok = close(agent_socket)

      for {peer_id, cid} <- [{marked_peer_id, marked_cid}, {control_peer_id, control_cid}] do
        assert_received %Phoenix.Socket.Broadcast{
          topic: "wrapper:" <> ^peer_id,
          payload: %{
            "payload" => %{
              "conversation_id" => ^cid,
              "error" => %{"code" => "reconnecting"}
            }
          }
        }
      end

      assert :disconnected =
               KaoiroServerWeb.PeerConnectivity.fail(
                 agent_id,
                 "transition-terminal-marked",
                 "rollback_failed"
               )

      for {peer_id, cid} <- [{marked_peer_id, marked_cid}, {control_peer_id, control_cid}] do
        assert_received %Phoenix.Socket.Broadcast{
          topic: "wrapper:" <> ^peer_id,
          payload: %{
            "payload" => %{
              "conversation_id" => ^cid,
              "error" => %{"code" => "disconnected"}
            }
          }
        }
      end

      assert {[], 0} = ConversationStates.claim_unreachable_targets(agent_id, 50)
    end

    test "planned terminal は snapshot overflow を mark せず次の ordinary disconnect に残す" do
      agent_id = "test.planned-snapshot-overflow"
      bounce_peer_id = "test.planned-snapshot-overflow-bounce"
      overflow_peer_id = "test.planned-snapshot-overflow-peer"
      overflow_cid = "cnv-planned-snapshot-overflow"
      agent_socket = seed_known(agent_id)
      _bounce_peer_socket = seed_known(bounce_peer_id)
      _overflow_peer_socket = seed_known(overflow_peer_id)

      assert :ok =
               ConversationStates.record_message(
                 overflow_cid,
                 agent_id,
                 overflow_peer_id,
                 "pre-existing",
                 1,
                 false,
                 true
               )

      assert :ok = PlannedDisconnects.begin(agent_id, "transition-overflow", :restart)

      for n <- 1..50 do
        assert {:tracked, _} =
                 PlannedDisconnects.track_bounce(
                   agent_id,
                   "cnv-planned-snapshot-bounce-#{n}",
                   bounce_peer_id
                 )
      end

      log =
        capture_log(fn ->
          Process.unlink(agent_socket.channel_pid)
          :ok = close(agent_socket)
        end)

      assert log =~ "planned reconnecting snapshot cap hit for #{agent_id}"
      assert log =~ "dropped_count=1"
      assert log =~ overflow_cid
      assert log =~ overflow_peer_id

      refute_push "envelope", %{"payload" => %{"to" => ^overflow_peer_id}}, 50

      assert :disconnected =
               KaoiroServerWeb.PeerConnectivity.fail(
                 agent_id,
                 "transition-overflow",
                 "rollback_failed"
               )

      terminal_cids =
        for _ <- 1..50, into: MapSet.new() do
          assert_push "envelope", %{
            "payload" => %{
              "to" => ^bounce_peer_id,
              "conversation_id" => cid,
              "error" => %{"code" => "disconnected"}
            }
          }

          cid
        end

      assert MapSet.size(terminal_cids) == 50

      # A wrong production call to claim_unreachable_targets here would mark
      # the dropped conversation despite never delivering its terminal.
      # Reconnect without re-speaking, then crash ordinarily: it must remain
      # claimable and receive its first disconnected notice now.
      replacement = join_wrapper(agent_id)
      assert_reply push(replacement, "envelope", envelope(agent_id, "idle")), :ok
      Process.unlink(replacement.channel_pid)
      :ok = close(replacement)

      assert_push "envelope", %{
        "payload" => %{
          "to" => ^overflow_peer_id,
          "conversation_id" => ^overflow_cid,
          "error" => %{"code" => "disconnected"}
        }
      }
    end

    test "setup abort は exact token だけを消費し bounce target を reachable で閉じる" do
      agent_id = "test.planned-setup-abort"
      peer_id = "test.planned-setup-abort-peer"
      cid = "cnv-planned-setup-abort"
      # The incumbent wrapper is live: that is what makes the close reachable.
      _agent_socket = seed_known(agent_id)
      @endpoint.subscribe("wrapper:" <> peer_id)
      assert :ok = PlannedDisconnects.begin(agent_id, "transition-setup-abort", :switch_session)
      assert {:tracked, _} = PlannedDisconnects.track_bounce(agent_id, cid, peer_id)

      assert :noop =
               KaoiroServerWeb.PeerConnectivity.abort_setup(agent_id, "stale-transition")

      assert PlannedDisconnects.active?(agent_id)
      refute_received %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^peer_id}

      assert :connected =
               KaoiroServerWeb.PeerConnectivity.abort_setup(
                 agent_id,
                 "transition-setup-abort"
               )

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^peer_id,
        payload: %{
          "payload" => %{
            "conversation_id" => ^cid,
            "kind" => "inform",
            "body" => body
          }
        }
      }

      assert body =~ "is reachable"
      refute PlannedDisconnects.active?(agent_id)
    end

    test "planned terminal failure は authoritative state が disconnected のときだけ昇格する" do
      agent_id = "test.planned-terminal"
      peer_id = "test.planned-terminal-peer"
      cid = "cnv-planned-terminal"
      peer_socket = seed_known(peer_id)
      agent_socket = seed_known(agent_id)

      assert :ok =
               ConversationStates.record_message(cid, agent_id, peer_id, "before", 1, false, true)

      @endpoint.subscribe("wrapper:" <> peer_id)

      # Runner rejected before the live old wrapper went away: clear the
      # planned window. A sender already bounced in that window must receive
      # the neutral reachable outcome even though no physical reconnect was
      # needed.
      assert :ok = PlannedDisconnects.begin(agent_id, "transition-live", :switch_session)

      live_bounce_cid = "cnv-planned-terminal-live-bounce"

      ref =
        push(
          peer_socket,
          "envelope",
          inter_envelope(peer_id, agent_id, cid: live_bounce_cid)
        )

      assert_reply ref, :error, %{reason: "peer_reconnecting"}
      assert ConversationStates.get(live_bounce_cid) == nil

      assert :connected =
               KaoiroServerWeb.PeerConnectivity.fail(agent_id, "transition-live", "error")

      refute PlannedDisconnects.active?(agent_id)

      refute_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^peer_id,
        event: "envelope",
        payload: %{"payload" => %{"error" => %{"code" => "disconnected"}}}
      }

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^peer_id,
        event: "envelope",
        payload: %{
          "payload" => %{
            "conversation_id" => ^live_bounce_cid,
            "kind" => "inform",
            "body" => reachable_body
          }
        }
      }

      assert reachable_body =~ "is reachable"

      # Once the owner-checked terminate has adopted disconnected, the same
      # terminal failure consumes the intent and emits the ordinary loud leg.
      assert :ok = PlannedDisconnects.begin(agent_id, "transition-down", :switch_session)
      Process.unlink(agent_socket.channel_pid)
      :ok = close(agent_socket)

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^peer_id,
        event: "envelope",
        payload: %{"payload" => %{"error" => %{"code" => "reconnecting"}}}
      }

      assert :disconnected =
               KaoiroServerWeb.PeerConnectivity.fail(
                 agent_id,
                 "transition-down",
                 "session_not_found"
               )

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^peer_id,
        event: "envelope",
        payload: %{
          "payload" => %{
            "conversation_id" => ^cid,
            "error" => %{"code" => "disconnected"}
          }
        }
      }
    end

    test "a replacement join broadcasts the abandoned generation prefix" do
      id = "test.delivery-new-generation"
      on_exit(fn -> DeliveryStates.delete(id) end)
      DeliveryStates.bind(id, "old-generation")
      DeliveryStates.issue(id)
      @endpoint.subscribe("wrapper:" <> id)

      join_wrapper(id, "default", %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_generation" => "new-generation",
        "delivery_resync" => "skip-v1"
      })

      assert_receive %Phoenix.Socket.Broadcast{
        event: "delivery_status",
        payload: %{acked_seq: 1, issued_seq: 1, pending_since: nil, lost_count: 0}
      }
    end

    test "delivery capacity and conversation rejection preserve every accounting surface" do
      to_id = "test.delivery-cap"
      from_id = "test.delivery-cap-sender"

      recipient =
        join_wrapper(to_id, "default", %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_generation" => "cap-process",
          "delivery_resync" => "skip-v1"
        })

      assert_reply push(recipient, "envelope", envelope(to_id, "idle")), :ok
      sender = seed_known(from_id)
      cid = "cap-reject-#{System.unique_integer([:positive])}"

      snapshot = fn ->
        {ConversationStates.get(cid), AgentStates.ia_projection(), DeliveryStates.get(to_id),
         :sys.get_state(DeliveryStates).entries[to_id].metadata,
         :sys.get_state(DeliveryStates).reservations}
      end

      before = snapshot.()

      assert_reply push(
                     sender,
                     "envelope",
                     inter_envelope(from_id, to_id, cid: cid, new_conversation: false)
                   ),
                   :error,
                   %{reason: "unknown_conversation_id"}

      assert snapshot.() == before

      tokens =
        for _ <- 1..1000 do
          {:ok, token} = DeliveryStates.reserve(to_id, self())
          token
        end

      full = snapshot.()

      assert_reply push(sender, "envelope", inter_envelope(from_id, to_id, cid: cid)), :error, %{
        reason: "delivery_backlog"
      }

      assert snapshot.() == full
      for token <- tokens, do: DeliveryStates.release(token)
      assert snapshot.() == before
      on_exit(fn -> DeliveryStates.delete(to_id) end)
    end

    @tag :peer_return
    test "lost reachability notices are generic while closure uses the tombstone" do
      to_id = "test.regenerated-recipient"
      subject = "test.regenerated-subject"
      recipient = join_wrapper(to_id, "default", %{"delivery_generation" => "regenerate"})
      assert_reply push(recipient, "envelope", envelope(to_id, "idle")), :ok
      seed_known(subject)
      assert :ok = PlannedDisconnects.begin(subject, "loss-planned", :restart)
      topic = "wrapper:" <> to_id
      @endpoint.subscribe(topic)
      cid = "regenerate-#{System.unique_integer([:positive])}"
      assert :ok = ConversationStates.record_message(cid, subject, to_id, "hello", 1, false, true)

      request = %{"version" => "0", "generation" => "regenerate"}

      retire = fn kind, attempt ->
        seq = DeliveryStates.get(to_id).issued_seq

        resync =
          Map.merge(request, %{
            "request_id" => "loss-#{kind}-#{attempt}",
            "cutoff" => seq,
            "missing_ranges" => [[seq, seq]]
          })

        assert_reply push(recipient, "delivery_resync", resync), :ok
        KaoiroServerWeb.DeliveryLossDispatcher.flush()

        assert_receive %Phoenix.Socket.Broadcast{
                         topic: ^topic,
                         event: "envelope",
                         payload: %{
                           "payload" => %{
                             "conversation_id" => ^cid,
                             "to" => ^to_id,
                             "loss_id" => loss_id,
                             "error" => %{
                               "code" => "delivery_lost",
                               "synthetic" => true,
                               "kind" => ^kind
                             }
                           }
                         }
                       },
                       TestTimeouts.out_of_band()

        loss_id
      end

      for kind <- ~w(reconnecting reconnected disconnected) do
        payload = %{
          "to" => to_id,
          "conversation_id" => cid,
          "turn_number" => 0,
          "kind" => "inform",
          "body" => kind,
          "meta" => %{"done" => false, "propose_next" => ""},
          "owner" => %{"kind" => "user", "id" => "system"}
        }

        wire = KaoiroServerWeb.SynthEnvelope.build(payload, "2026-12-13T00:00:00Z")

        :ok =
          KaoiroServerWeb.SynthEnvelope.deliver(to_id, wire, %{
            synthetic: true,
            kind: kind,
            subject: subject,
            conversation_id: cid
          })

        loss_id = retire.(kind, 1)
        if kind == "reconnected", do: assert(retire.(kind, 2) == loss_id)

        assert_reply push(recipient, "delivery_ack", %{
                       "delivery_seq" => DeliveryStates.get(to_id).issued_seq
                     }),
                     :ok
      end

      {:ok, participants} = ConversationStates.close_by_operator(cid)

      KaoiroServerWeb.SynthEnvelope.deliver_conversation_closed(
        cid,
        participants,
        :operator_closed
      )

      seq = DeliveryStates.get(to_id).issued_seq

      request =
        Map.merge(request, %{
          "request_id" => "regenerate-closed",
          "cutoff" => seq,
          "missing_ranges" => [[seq, seq]]
        })

      assert_reply push(recipient, "delivery_resync", request), :ok
      KaoiroServerWeb.DeliveryLossDispatcher.flush()

      assert_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "envelope",
        payload: %{"payload" => %{"conversation_id" => ^cid, "kind" => "done", "loss_id" => id}}
      }

      assert is_binary(id)

      KaoiroServerWeb.SynthEnvelope.deliver(
        to_id,
        KaoiroServerWeb.SynthEnvelope.build(
          %{
            "to" => to_id,
            "conversation_id" => cid,
            "turn_number" => 0,
            "kind" => "escalate-to-user",
            "body" => "closed by limit",
            "meta" => %{"done" => true, "propose_next" => ""},
            "owner" => %{"kind" => "user", "id" => "system"}
          },
          DateTime.to_iso8601(DateTime.utc_now())
        )
      )

      seq = DeliveryStates.get(to_id).issued_seq

      request = %{
        request
        | "request_id" => "regenerate-fallback",
          "cutoff" => seq,
          "missing_ranges" => [[seq, seq]]
      }

      assert_reply push(recipient, "delivery_resync", Map.put(request, "reason", "interrupted")),
                   :ok

      KaoiroServerWeb.DeliveryLossDispatcher.flush()

      assert_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "envelope",
        payload: %{
          "payload" => %{
            "conversation_id" => ^cid,
            "error" => %{
              "code" => "delivery_lost",
              "synthetic" => true,
              "kind" => "escalate-to-user"
            }
          }
        }
      }

      on_exit(fn -> DeliveryStates.delete(to_id) end)
    end

    test "V8b delivery_lost stays synthetic and never consumes early quota" do
      to_id = "test.delivery-loss-recipient"
      from_id = "test.delivery-loss-sender"

      recipient =
        join_wrapper(to_id, "default", %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_generation" => "loss-process",
          "delivery_resync" => "skip-v1"
        })

      assert_reply push(recipient, "envelope", envelope(to_id, "idle")), :ok

      sender =
        join_wrapper(from_id, "default", %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_generation" => "loss-sender-process",
          "delivery_resync" => "skip-v1",
          "inter_agent_reply_basis" => "v1",
          "inter_agent_delivery_modes" => %{
            "version" => "v1",
            "early" => "fold",
            "yield" => "none",
            "stage_reports" => true
          }
        })

      assert_reply push(sender, "envelope", envelope(from_id, "idle")), :ok
      topic = "wrapper:" <> from_id
      cid = "loss-#{System.unique_integer([:positive])}"

      outgoing = inter_envelope(from_id, to_id, cid: cid, body: "secret original content")

      assert_reply push(
                     sender,
                     "envelope",
                     put_in(outgoing, ["payload", "in_reply_to"], 0)
                   ),
                   :ok

      request = %{
        "version" => "0",
        "generation" => "loss-process",
        "request_id" => "loss-request",
        "cutoff" => 1,
        "missing_ranges" => [[1, 1]]
      }

      assert_reply push(recipient, "delivery_resync", request), :ok
      KaoiroServerWeb.DeliveryLossDispatcher.flush()

      assert_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "envelope",
        payload: %{
          "agent_id" => "server",
          "payload" =>
            %{
              "conversation_id" => ^cid,
              "error" => %{"code" => "delivery_lost", "peer" => ^to_id, "loss_id" => loss_id}
            } = payload
        }
      }

      assert is_binary(loss_id)
      refute inspect(payload) =~ "secret original content"
      refute Map.has_key?(payload, "delivery_intent")
      refute Map.has_key?(payload, "delivery_authority")
      assert {0, 0} = DeliveryStates.pending_early("server", from_id)
      assert_reply push(recipient, "delivery_resync", request), :ok
      KaoiroServerWeb.DeliveryLossDispatcher.flush()

      refute_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "envelope",
        payload: %{"payload" => %{"loss_id" => ^loss_id}}
      }

      on_exit(fn -> Enum.each([to_id, from_id], &DeliveryStates.delete/1) end)
    end

    test "a retired peer message yields one interrupted notice and resolves the ledger" do
      to_id = "test.delivery-interrupt-recipient"
      from_id = "test.delivery-interrupt-sender"
      caps = %{"inter_agent_delivery_ack" => "dispatch-v1", "delivery_resync" => "skip-v1"}

      recipient =
        join_wrapper(
          to_id,
          "default",
          Map.put(caps, "delivery_generation", "interrupt-process")
        )

      assert_reply push(recipient, "envelope", envelope(to_id, "idle")), :ok

      sender =
        join_wrapper(
          from_id,
          "default",
          Map.merge(caps, %{
            "delivery_generation" => "interrupt-sender-process",
            "inter_agent_reply_basis" => "v1",
            "inter_agent_delivery_modes" => %{
              "version" => "v1",
              "early" => "fold",
              "yield" => "none",
              "stage_reports" => true
            }
          })
        )

      assert_reply push(sender, "envelope", envelope(from_id, "idle")), :ok
      topic = "wrapper:" <> from_id
      cid = "interrupt-#{System.unique_integer([:positive])}"
      outgoing = inter_envelope(from_id, to_id, cid: cid, body: "secret original content")

      assert_reply push(sender, "envelope", put_in(outgoing, ["payload", "in_reply_to"], 0)),
                   :ok

      assert %{issued_seq: 1, acked_seq: 0, pending_since: pending} = DeliveryStates.get(to_id)
      assert pending != nil

      request = %{
        "version" => "0",
        "generation" => "interrupt-process",
        "request_id" => "interrupt-request",
        "cutoff" => 1,
        "missing_ranges" => [[1, 1]],
        "reason" => "interrupted"
      }

      assert_reply push(recipient, "delivery_resync", request), :ok
      KaoiroServerWeb.DeliveryLossDispatcher.flush()

      assert_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "envelope",
        payload: %{
          "agent_id" => "server",
          "payload" =>
            %{
              "conversation_id" => ^cid,
              "kind" => "inform",
              "error" => %{
                "code" => "interrupted",
                "peer" => ^to_id,
                "loss_id" => _,
                "message" =>
                  "the peer did not dispatch the message; confirm its state before retrying"
              }
            } = payload
        }
      }

      refute inspect(payload) =~ "secret original content"
      assert %{issued_seq: 1, acked_seq: 1, pending_since: nil} = DeliveryStates.get(to_id)

      assert_reply push(recipient, "delivery_resync", request), :ok
      KaoiroServerWeb.DeliveryLossDispatcher.flush()

      refute_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "envelope",
        payload: %{"payload" => %{"error" => _}}
      }

      on_exit(fn -> Enum.each([to_id, from_id], &DeliveryStates.delete/1) end)
    end

    test "negotiated recovery retires a dropped route and broadcasts the new prefix" do
      to_id = "test.delivery-recovery"
      from_id = "test.delivery-recovery-from"
      on_exit(fn -> KaoiroServer.DeliveryStates.delete(to_id) end)

      recipient =
        join_wrapper(to_id, "default", %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_generation" => "recovery-process",
          "delivery_resync" => "skip-v1"
        })

      assert_reply push(recipient, "envelope", envelope(to_id, "idle")), :ok
      sender = seed_known(from_id)
      @endpoint.subscribe("wrapper:" <> to_id)
      assert 1 = KaoiroServer.DeliveryStates.issue(to_id)
      assert_reply push(sender, "envelope", inter_envelope(from_id, to_id)), :ok

      assert_received %Phoenix.Socket.Broadcast{
        event: "envelope",
        payload: %{"delivery_seq" => 2}
      }

      request = %{
        "version" => "0",
        "generation" => "recovery-process",
        "request_id" => "recovery-1",
        "cutoff" => 2,
        "missing_ranges" => [[1, 1]]
      }

      assert_reply push(recipient, "delivery_resync", request), :ok, %{
        "request_id" => "recovery-1",
        "delivery" => %{acked_seq: 1, lost_count: 1},
        "skipped_ranges" => [[1, 1]]
      }

      assert_received %Phoenix.Socket.Broadcast{
        event: "delivery_status",
        payload: %{acked_seq: 1, lost_count: 1}
      }

      assert_reply push(recipient, "delivery_ack", %{"delivery_seq" => 2}), :ok, %{
        "delivery" => %{acked_seq: 2, pending_since: nil, lost_count: 1}
      }

      assert_reply push(recipient, "delivery_resync", request), :ok, %{
        "delivery" => %{acked_seq: 2, lost_count: 1}
      }

      KaoiroServer.DeliveryStates.bind_resync(to_id, "replacement", self())

      assert_reply push(recipient, "delivery_resync", request), :error, %{
        reason: "stale_delivery_owner"
      }

      assert_reply push(recipient, "delivery_ack", %{"delivery_seq" => 2}), :error, %{
        reason: "stale_delivery_owner"
      }
    end

    test "negotiated delivery gets a sequence after routing and the owner can acknowledge it" do
      from_id = "test.delivery-from"
      to_id = "test.delivery-to"
      on_exit(fn -> KaoiroServer.DeliveryStates.delete(to_id) end)

      {reply, to_socket} =
        join_wrapper_with_reply(to_id, "default", %{"delivery_generation" => "a"})

      assert %{"delivery_resync" => "skip-v1", "delivery" => %{issued_seq: 0}} = reply

      assert_reply push(to_socket, "envelope", envelope(to_id, "idle")), :ok
      from_socket = seed_known(from_id)

      @endpoint.subscribe("wrapper:" <> to_id)
      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id))
      assert_reply ref, :ok

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^to_id,
        event: "envelope",
        payload: %{"delivery_seq" => 1}
      }

      status_ref = push(to_socket, "delivery_status_request", %{})

      assert_reply status_ref, :ok, %{
        "delivery" => %{issued_seq: 1, acked_seq: 0, pending_since: pending}
      }

      assert is_binary(pending)

      ack_ref = push(to_socket, "delivery_ack", %{"delivery_seq" => 1})

      assert_reply ack_ref, :ok, %{
        "delivery" => %{issued_seq: 1, acked_seq: 1, pending_since: nil}
      }
    end

    for {label, fields} <- [
          {"missing both advertisements",
           %{"inter_agent_delivery_ack" => :omit, "delivery_resync" => :omit}},
          {"missing ACK", %{"inter_agent_delivery_ack" => :omit}},
          {"unknown ACK", %{"inter_agent_delivery_ack" => "dispatch-v2"}},
          {"null ACK", %{"inter_agent_delivery_ack" => nil}},
          {"missing skip", %{"delivery_resync" => :omit}},
          {"unknown skip", %{"delivery_resync" => "skip-v2"}},
          {"null skip", %{"delivery_resync" => nil}},
          {"missing generation", %{"delivery_generation" => :omit}},
          {"empty generation", %{"delivery_generation" => ""}},
          {"oversize generation", %{"delivery_generation" => String.duplicate("g", 129)}},
          {"non-string generation", %{"delivery_generation" => 1}}
        ] do
      test "rejects #{label} before touching delivery state" do
        agent_id = "test.delivery-negotiation-#{System.unique_integer([:positive])}"

        on_exit(fn ->
          DeliveryStates.delete(agent_id)
          DeliveryPolicies.delete(agent_id)
        end)

        {_status, token} = DeliveryStates.bind_resync(agent_id, "incumbent", self())
        incarnation = DeliveryStates.incarnation(agent_id)
        owner = {self(), token}
        assert DeliveryStates.owns_delivery?(agent_id, "incumbent", owner, incarnation)
        assert 1 = DeliveryStates.issue(agent_id)
        assert %{issued_seq: 1, acked_seq: 0} = status = DeliveryStates.get(agent_id)
        assert {:ok, nil} = DeliveryPolicies.get(agent_id)
        assert nil == WorkStore.delivery_snapshot(agent_id)

        params =
          "candidate"
          |> delivery_join_params()
          |> Map.put("persona_id", "default")
          |> Map.merge(unquote(Macro.escape(fields)))
          |> Map.reject(fn {_key, value} -> value == :omit end)

        result =
          KaoiroServerWeb.WrapperSocket
          |> socket(nil, %{})
          |> subscribe_and_join(WrapperChannel, "wrapper:" <> agent_id, params)

        assert {
                 {:error, %{reason: "unsupported_delivery_negotiation"}},
                 ^status,
                 true,
                 nil,
                 {:ok, nil}
               } =
                 {result, DeliveryStates.get(agent_id),
                  DeliveryStates.owns_delivery?(agent_id, "incumbent", owner, incarnation),
                  WorkStore.delivery_snapshot(agent_id), DeliveryPolicies.get(agent_id)}
      end
    end

    test "accepts a 128-byte delivery generation" do
      id = "test.delivery-negotiation-max-generation"
      on_exit(fn -> DeliveryStates.delete(id) end)

      {reply, _socket} =
        join_wrapper_with_reply(id, "default", %{
          "delivery_generation" => String.duplicate("g", 128)
        })

      assert %{"delivery_resync" => "skip-v1", "delivery" => %{issued_seq: 0}} = reply
    end

    test "自己ルーティングは :self_routing で拒否する" do
      from_id = "test.iam-self"
      from_socket = seed_known(from_id)

      env = inter_envelope(from_id, from_id)
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :error, %{reason: "self_routing"}
      assert_panes_empty([from_id])
    end

    test "未知の to_agent は :unknown_agent で拒否する" do
      from_id = "test.iam-unk-from"
      from_socket = seed_known(from_id)

      env = inter_envelope(from_id, "test.iam-unk-target")
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :error, %{reason: "unknown_agent"}
      assert_panes_empty([from_id, "test.iam-unk-target"])
    end

    test "既に切断済みの to への新規送信は :disconnected で拒否する (issue #257)" do
      # ChannelCase は channel process を test process と link するので、
      # close/1 の {:shutdown, :closed} exit を trap して吸収する。
      Process.flag(:trap_exit, true)

      from_id = "test.iam-predisc-from"
      to_id = "test.iam-predisc-to"
      cid = "cnv-predisc-#{System.unique_integer([:positive])}"
      to_socket = seed_known(to_id)
      from_socket = seed_known(from_id)

      # to を先に切断させておく。会話がまだ無いので claim_unreachable_targets
      # の disconnect トリガー (#127) は発火しない — issue #257 が問題にして
      # いた、事前チェックが無ければ record_message まで素通りしてしまう経路
      # そのもの。
      :ok = close(to_socket)

      env = inter_envelope(from_id, to_id, cid: cid)
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :error, %{reason: "disconnected"}
      assert_panes_empty([from_id, to_id])

      # pane が空なだけでは record_message 後の reject を検出できない。
      # preflight を副作用フリーに保つため conversation store 自体を pin する。
      assert ConversationStates.get(cid) == nil

      on_exit(fn -> AgentStates.delete(to_id) end)
    end

    test "kind=reject で reject_reason 欠落の envelope を拒否する" do
      from_id = "test.iam-reject"
      to_id = "test.iam-reject-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      env =
        inter_envelope(from_id, to_id,
          kind: "reject",
          meta: %{"done" => false, "propose_next" => ""}
        )

      ref = push(from_socket, "envelope", env)
      assert_reply ref, :error, %{reason: "invalid value: payload.meta"}
      assert_panes_empty([from_id, to_id])
    end

    test "kind=reject で reject_reason ありなら通す" do
      from_id = "test.iam-reject-ok"
      to_id = "test.iam-reject-ok-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      env =
        inter_envelope(from_id, to_id,
          kind: "reject",
          meta: %{
            "done" => false,
            "propose_next" => "",
            "reject_reason" => "ベンチ未収束"
          }
        )

      ref = push(from_socket, "envelope", env)
      assert_reply ref, :ok
    end

    test "未知の kind 値を拒否する" do
      from_id = "test.iam-badkind"
      to_id = "test.iam-badkind-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      env = inter_envelope(from_id, to_id, kind: "shout")
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :error, %{reason: "invalid value: payload.kind"}
      assert_panes_empty([from_id, to_id])
    end

    test "turn_number が 0 以下だと live ingress で構造的に拒否する (#167 review M1)" do
      from_id = "test.iam-turn0-from"
      to_id = "test.iam-turn0-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      # turn_number=0 は server 合成通知専用(このライブ ingress 経路には
      # 一切来ない)。wrapper が自称しても構造検証で落ちるので、受信側
      # wrapper が server 由来と誤認する余地(split-brain)が生じない。
      for bad_turn <- [0, -1] do
        env = inter_envelope(from_id, to_id, turn: bad_turn)
        ref = push(from_socket, "envelope", env)
        assert_reply ref, :error, %{reason: "invalid value: payload.turn_number"}
      end

      assert_panes_empty([from_id, to_id])
    end

    test "payload.new_conversation 欠落 (issue #252 より前の wrapper 相当) は拒否せず " <>
           "true とみなして新規 conversation として通す (レビュー、クロエ M1)" do
      # ADR-0015 のベストエフォート受理と同じ理由: Phoenix client は
      # reconnect/heartbeat を自前で持つため、server だけ再デプロイしても
      # 旧 wrapper プロセスは再起動なしで送信を続けうる。key を必須に
      # すると、そうした旧 wrapper の live send を全部弾いてしまう。
      from_id = "test.iam-newconv-missing-from"
      to_id = "test.iam-newconv-missing-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      env = inter_envelope(from_id, to_id)
      env = update_in(env, ["payload"], &Map.delete(&1, "new_conversation"))

      log =
        capture_log(fn ->
          ref = push(from_socket, "envelope", env)
          assert_reply ref, :ok
        end)

      # こはくの裁定 (issue #252): 「欠落は警告ログ付きで従来どおり受理」の
      # ログ側を検証する。accept 判定だけでは無言の legacy 受理と警告付き
      # legacy 受理を区別できない。
      assert log =~ "inter_agent_message: client declared new_conversation (absent)"
      assert log =~ "legacy best-effort accept"
    end

    test "payload.new_conversation 欠落かつ明示指定の未知 cid (旧 wrapper 相当) は " <>
           "移行期間中 unknown_conversation_id にならず新規として受理される " <>
           "(意図的な残余、issue #252 delta)" do
      # trivial-review advisory: server の視点では上の「欠落は true とみなす」
      # テストとコード経路は同一 — 「省略による新規」と「タイポによる未知」を
      # 区別する情報は payload 上に無く (new_conversation が唯一の判断材料で、
      # ここも同じく欠落)、両者とも existing==nil / new_conversation?=true の
      # 同じ分岐を通る。それでも別テストとして残すのは、この特定シナリオ
      # (意図的な残余の存在) に固有の名前を付け、意図が変わったときに
      # 明示的に赤くする対象を残すため。
      from_id = "test.iam-newconv-missing-unk-from"
      to_id = "test.iam-newconv-missing-unk-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      env =
        inter_envelope(from_id, to_id,
          cid: "cnv-typo-old-wrapper-#{System.unique_integer([:positive])}"
        )

      env = update_in(env, ["payload"], &Map.delete(&1, "new_conversation"))
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :ok
    end

    test "payload.new_conversation が bool でなければ拒否する (issue #252)" do
      from_id = "test.iam-newconv-badtype-from"
      to_id = "test.iam-newconv-badtype-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      env = inter_envelope(from_id, to_id)
      env = put_in(env, ["payload", "new_conversation"], "true")
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :error, %{reason: "invalid value: payload.new_conversation"}
      assert_panes_empty([from_id, to_id])
    end

    test "明示指定された未知の conversation_id は unknown_conversation_id で拒否し " <>
           "relay も store もしない (issue #252)" do
      from_id = "test.iam-unkcid-from"
      to_id = "test.iam-unkcid-to"
      to_socket = seed_known(to_id)
      from_socket = seed_known(from_id)

      env =
        inter_envelope(from_id, to_id,
          cid: "cnv-typo-#{System.unique_integer([:positive])}",
          new_conversation: false
        )

      ref = push(from_socket, "envelope", env)
      assert_reply ref, :error, %{reason: "unknown_conversation_id"}
      assert_panes_empty([from_id, to_id])

      # 受信側 socket は生きたまま (未知 cid の拒否が他の状態を壊さない)。
      ref2 = push(to_socket, "envelope", inter_envelope(to_id, from_id))
      assert_reply ref2, :ok
    end

    test "既存 conversation への明示応答 (new_conversation: false) は通常どおり通す " <>
           "(issue #252)" do
      from_id = "test.iam-newconv-reply-from"
      to_id = "test.iam-newconv-reply-to"
      cid = "cnv-newconv-reply-#{System.unique_integer([:positive])}"
      to_socket = seed_known(to_id)
      from_socket = seed_known(from_id)

      # 発起側: conversation_id 省略相当 -> new_conversation: true
      ref =
        push(
          from_socket,
          "envelope",
          inter_envelope(from_id, to_id, cid: cid, turn: 1, new_conversation: true)
        )

      assert_reply ref, :ok

      # 応答側: 相手から受け取った id を明示指定 -> new_conversation: false
      # だが既存なので #252 のチェックには触れず通常どおり通る。
      ref2 =
        push(
          to_socket,
          "envelope",
          inter_envelope(to_id, from_id, cid: cid, turn: 2, new_conversation: false)
        )

      assert_reply ref2, :ok
    end

    test "既知の max_turn_number 以下の再送は stale_turn で拒否し relay も store もしない " <>
           "(#167 review M1)" do
      from_id = "test.iam-staleturn-from"
      to_id = "test.iam-staleturn-to"
      cid = "cnv-staleturn-#{System.unique_integer([:positive])}"
      to_socket = seed_known(to_id)
      from_socket = seed_known(from_id)

      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid, turn: 1))
      assert_reply ref, :ok
      ref = push(to_socket, "envelope", inter_envelope(to_id, from_id, cid: cid, turn: 2))
      assert_reply ref, :ok

      projection_before = AgentStates.ia_projection()

      # 重複 (直前と同じ turn_number)。
      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid, turn: 2))
      assert_reply ref, :error, %{reason: "stale_turn"}

      # 遅延到着 (既知の最大値より低い)。
      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid, turn: 1))
      assert_reply ref, :error, %{reason: "stale_turn"}

      # 拒否は relay も store もしない — どちらの pane にも行が増えない。
      assert AgentStates.ia_projection() == projection_before
    end

    test "ConversationStates が :exceeded を返したら side ごとに正しい payload.to で escalate を流す" do
      # default max_turns=50 を待たずに、テスト専用の conversation_id を直接
      # ConversationStates へ過去ターン分仕込んでおき、50 ターン状態の続きから
      # 51 通目を送ることで :exceeded を再現する。
      from_id = "test.iam-quota-from"
      to_id = "test.iam-quota-to"
      cid = "cnv-quota-#{System.unique_integer([:positive])}"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      @endpoint.subscribe("wrapper:" <> from_id)
      @endpoint.subscribe("wrapper:" <> to_id)

      # 既定 max_turns=50 まで埋める (done=false で push)
      for n <- 1..50 do
        :ok =
          KaoiroServer.ConversationStates.record_message(
            cid,
            from_id,
            to_id,
            "msg-#{n}",
            n,
            false,
            true
          )
      end

      # 51 通目で max_turns 超過 → 合成 escalate が両側に届く。
      env = inter_envelope(from_id, to_id, cid: cid, turn: 51)
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :ok

      # 合成 escalate は side ごとに payload.to がその recipient を指す。
      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^from_id,
        event: "envelope",
        payload: %{
          "agent_id" => "server",
          "type" => "inter_agent_message",
          "payload" => %{
            "kind" => "escalate-to-user",
            "to" => ^from_id,
            "conversation_id" => ^cid
          }
        }
      }

      assert_received %Phoenix.Socket.Broadcast{
        topic: "wrapper:" <> ^to_id,
        event: "envelope",
        payload: %{
          "agent_id" => "server",
          "payload" => %{
            "kind" => "escalate-to-user",
            "to" => ^to_id
          }
        }
      }
    end

    test "payload.error 付き envelope をそのまま宛先へ中継する (#127)" do
      from_id = "test.iam-err-from"
      to_id = "test.iam-err-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      @endpoint.subscribe("wrapper:" <> to_id)

      env =
        inter_envelope(from_id, to_id,
          error: %{"code" => "rate_limit", "message" => "peer quota reached"}
        )

      ref = push(from_socket, "envelope", env)
      assert_reply ref, :ok, reply
      stamped = with_stamp(env, stamp_of(reply), reply)
      delivered = Map.put(stamped, "delivery_seq", 1)

      # server は error の意味を解釈せず、構造検証のみで素通しする。
      # 配送先には ingress stamp と配送シーケンスを付ける。
      assert_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^to_id,
                       event: "envelope",
                       payload: ^delivered
                     },
                     TestTimeouts.out_of_band()
    end

    test "payload.error の構造不正を拒否する (#127)" do
      from_id = "test.iam-badErr-from"
      to_id = "test.iam-badErr-to"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      env = inter_envelope(from_id, to_id, error: %{"code" => "", "message" => "x"})
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :error, %{reason: "invalid value: payload.error"}

      env2 = inter_envelope(from_id, to_id, error: %{"code" => "timeout"})
      ref2 = push(from_socket, "envelope", env2)
      assert_reply ref2, :error, %{reason: "invalid value: payload.error"}
    end

    test "wrapper 切断で会話相手へ error.code=disconnected を合成 push する (#127)" do
      # ChannelCase は channel process を test process と link するので、
      # close/1 の {:shutdown, :closed} exit を trap して吸収する。
      Process.flag(:trap_exit, true)

      from_id = "test.iam-disc-from"
      to_id = "test.iam-disc-to"
      cid = "cnv-disc-#{System.unique_integer([:positive])}"
      to_socket = seed_known(to_id)
      from_socket = seed_known(from_id)

      # 会話を 1 通成立させて ConversationStates に participants を登録する。
      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid))
      assert_reply ref, :ok

      @endpoint.subscribe("wrapper:" <> from_id)

      # 相手 (to) の wrapper が切断 → 送信元 (from) に応答不能が届く。
      :ok = close(to_socket)

      assert_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^from_id,
                       event: "envelope",
                       payload: %{
                         "agent_id" => "server",
                         "type" => "inter_agent_message",
                         "payload" => %{
                           "kind" => "inform",
                           "to" => ^from_id,
                           "conversation_id" => ^cid,
                           "error" => %{"code" => "disconnected"},
                           "meta" => %{"done" => false}
                         }
                       }
                     },
                     TestTimeouts.out_of_band()

      # 合成 notice は turn/token に加算しない (対話ターンではない)。
      assert %{turns: 1} = KaoiroServer.ConversationStates.get(cid)

      on_exit(fn -> AgentStates.delete(to_id) end)
    end

    test "acked self intent reaches state, peer error, directory, lifecycle, and retirement" do
      Process.flag(:trap_exit, true)

      from_id = "test.disconnect-origin-from"
      to_id = "test.disconnect-origin-to"
      cid = "cnv-disconnect-origin-#{System.unique_integer([:positive])}"

      to_socket =
        join_wrapper(to_id, "default", %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_resync" => "skip-v1",
          "delivery_generation" => "generation-origin"
        })

      from_socket = seed_known(from_id)
      push(to_socket, "envelope", envelope(to_id, "idle")) |> assert_reply(:ok)

      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid))
      assert_reply ref, :ok
      assert %{issued_seq: 1, acked_seq: 0} = DeliveryStates.get(to_id)

      @endpoint.subscribe("agents:lobby")
      @endpoint.subscribe("wrapper:" <> from_id)

      intent_ref = push(to_socket, "disconnect_intent", %{"version" => "0", "reason" => "crash"})
      assert_reply intent_ref, :ok
      :ok = close(to_socket)

      assert_broadcast "delivery_status", %{
        "agent_id" => ^to_id,
        "delivery" => %{issued_seq: 1, acked_seq: 1, lost_count: 1}
      }

      assert_broadcast "envelope", %{
        "agent_id" => ^to_id,
        "state" => "disconnected",
        "ext" => %{
          "disconnect" => %{"origin" => "agent_self", "reason" => "crash"}
        }
      }

      assert_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^from_id,
                       event: "envelope",
                       payload: %{
                         "payload" => %{
                           "error" => %{
                             "code" => "disconnected",
                             "origin" => "agent_self",
                             "reason" => "crash"
                           }
                         }
                       }
                     },
                     TestTimeouts.out_of_band()

      assert [%{kind: "disconnected", details: details}] =
               SessionLifecycleEvents.list_for_agent(to_id)

      assert details == %{"origin" => "agent_self", "reason" => "crash"}

      directory_ref = push(from_socket, "directory_request", %{"version" => "0"})
      assert_reply directory_ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == to_id))
      assert entry["disconnect"] == details

      retry_ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid))
      assert_reply retry_ref, :error, %{reason: "disconnected", disconnect: ^details}

      on_exit(fn -> AgentStates.delete(to_id) end)
    end

    test "operator stop reaches state, peer error, directory, lifecycle, and retirement" do
      Process.flag(:trap_exit, true)
      host_id = "lab-pc-operator-disconnect"
      from_id = "test.disconnect-operator-from"
      to_id = host_id <> ".to"
      cid = "cnv-disconnect-operator-#{System.unique_integer([:positive])}"
      token = "tok-disconnect-operator"
      fingerprint = Auth.socket_id(token)

      Application.put_env(:kaoiro_server, :client_tokens, token <> ":operator")
      on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)

      :ok =
        HostRegistry.register(
          host_id,
          %{policy: :accept_all, cwd_allowlist: ["/workspace"], capabilities: ["codex"]},
          self()
        )

      to_socket =
        join_wrapper(to_id, "default", %{
          "inter_agent_delivery_ack" => "dispatch-v1",
          "delivery_resync" => "skip-v1",
          "delivery_generation" => "generation-operator-origin"
        })

      from_socket = seed_known(from_id)
      push(to_socket, "envelope", envelope(to_id, "idle")) |> assert_reply(:ok)

      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid))
      assert_reply ref, :ok
      assert %{issued_seq: 1, acked_seq: 0} = DeliveryStates.get(to_id)

      @endpoint.subscribe("agents:lobby")
      @endpoint.subscribe("wrapper:" <> from_id)

      {:ok, _reply, operator_socket} =
        KaoiroServerWeb.ClientSocket
        |> socket(nil, %{
          role: :operator,
          credential: {:token_fingerprint, fingerprint},
          socket_id: fingerprint
        })
        |> subscribe_and_join(KaoiroServerWeb.AgentsChannel, "agents:lobby")

      stop_ref = push(operator_socket, "stop", %{"host_id" => host_id, "agent_id" => to_id})
      assert_reply stop_ref, :ok
      :ok = close(to_socket)

      assert_broadcast "delivery_status", %{
        "agent_id" => ^to_id,
        "delivery" => %{issued_seq: 1, acked_seq: 1, lost_count: 1}
      }

      assert_broadcast "envelope", %{
        "agent_id" => ^to_id,
        "state" => "disconnected",
        "ext" => %{
          "disconnect" => %{"origin" => "operator", "reason" => "stop"}
        }
      }

      assert_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^from_id,
                       event: "envelope",
                       payload: %{
                         "payload" => %{
                           "error" => %{
                             "code" => "disconnected",
                             "origin" => "operator",
                             "reason" => "stop"
                           }
                         }
                       }
                     },
                     TestTimeouts.out_of_band()

      details = %{"origin" => "operator", "reason" => "stop"}

      assert [%{kind: "disconnected", details: ^details}] =
               SessionLifecycleEvents.list_for_agent(to_id)

      directory_ref = push(from_socket, "directory_request", %{"version" => "0"})
      assert_reply directory_ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == to_id))
      assert entry["disconnect"] == details

      retry_ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid))
      assert_reply retry_ref, :error, %{reason: "disconnected", disconnect: ^details}

      on_exit(fn -> AgentStates.delete(to_id) end)
    end

    test "stale terminate (再接続で entry を失った側) では合成しない (#127)" do
      Process.flag(:trap_exit, true)

      from_id = "test.iam-stale-from"
      to_id = "test.iam-stale-to"
      cid = "cnv-stale-#{System.unique_integer([:positive])}"
      to_socket = seed_known(to_id)
      from_socket = seed_known(from_id)

      ref = push(from_socket, "envelope", inter_envelope(from_id, to_id, cid: cid))
      assert_reply ref, :ok

      # 再接続相当: 別 pid が AgentStates の entry を持ち直した状態を作る。
      # 以後 to_socket の terminate は :noop になり、生存中の agent について
      # 「unreachable」を誤送信してはならない。
      other_owner = spawn(fn -> Process.sleep(:infinity) end)
      :ok = AgentStates.put(envelope(to_id, "idle"), owner: other_owner)

      @endpoint.subscribe("wrapper:" <> from_id)
      :ok = close(to_socket)

      refute_receive %Phoenix.Socket.Broadcast{
                       topic: "wrapper:" <> ^from_id,
                       event: "envelope",
                       payload: %{"agent_id" => "server"}
                     },
                     200

      on_exit(fn ->
        Process.exit(other_owner, :kill)
        AgentStates.delete(to_id)
      end)
    end

    test "片側のみ done=true ではエントリは閉じない (両 owner-side 同意要件)" do
      from_id = "test.iam-onedone-a"
      to_id = "test.iam-onedone-b"
      cid = "cnv-onedone-#{System.unique_integer([:positive])}"
      _ = seed_known(to_id)
      from_socket = seed_known(from_id)

      meta_done = %{"done" => true, "propose_next" => ""}
      env = inter_envelope(from_id, to_id, cid: cid, meta: meta_done)
      ref = push(from_socket, "envelope", env)
      assert_reply ref, :ok

      # done_by に from のみ。エントリは残存。
      assert %{done_by: done_by} =
               KaoiroServer.ConversationStates.get(cid)

      assert MapSet.equal?(done_by, MapSet.new([from_id]))
    end

    test "第三者が既存 cid を流用すると participants_mismatch エラーで拒否" do
      a_id = "test.iam-poll-a"
      b_id = "test.iam-poll-b"
      c_id = "test.iam-poll-c"
      cid = "cnv-poll-#{System.unique_integer([:positive])}"
      _ = seed_known(b_id)
      a_socket = seed_known(a_id)
      c_socket = seed_known(c_id)

      # a→b で正規エントリを確立
      env_ab = inter_envelope(a_id, b_id, cid: cid)
      ref = push(a_socket, "envelope", env_ab)
      assert_reply ref, :ok

      # c が同じ cid を流用 → 拒否
      env_cb = inter_envelope(c_id, b_id, cid: cid)
      ref = push(c_socket, "envelope", env_cb)
      assert_reply ref, :error, %{reason: "participants_mismatch"}

      # 正規エントリは無傷
      assert %{turns: 1} = KaoiroServer.ConversationStates.get(cid)

      # 拒否された c の pane にも、宛先 b の pane に c 由来の行が増えることも無い。
      assert_panes_empty([c_id])
      assert length(AgentStates.ia_projection()[b_id]) == 1
    end

    # issue #167 / こはく合意の Stage 3 回帰: server-synth した
    # {:error, :conversation_closed} が preflight_inter_agent の汎用
    # reject 経路 (unknown_agent / self_routing / participants_mismatch と
    # 同じ分岐) を実コードで最後まで通ることを確認する。既存 reason の
    # 通過実績からの推定に留めない (こはく条件1)。
    test "両 owner-side done 後の同一 cid 送信は conversation_closed で拒否する (#167)" do
      a_id = "test.iam-closed-a"
      b_id = "test.iam-closed-b"
      cid = "cnv-closed-#{System.unique_integer([:positive])}"
      b_socket = seed_known(b_id)
      a_socket = seed_known(a_id)

      meta_done = %{"done" => true, "propose_next" => ""}

      ref =
        push(a_socket, "envelope", inter_envelope(a_id, b_id, cid: cid, turn: 1, meta: meta_done))

      assert_reply ref, :ok

      ref =
        push(b_socket, "envelope", inter_envelope(b_id, a_id, cid: cid, turn: 2, meta: meta_done))

      assert_reply ref, :ok

      assert %{status: :closed, reason: :both_done} = KaoiroServer.ConversationStates.get(cid)
      projection_before = AgentStates.ia_projection()

      ref = push(a_socket, "envelope", inter_envelope(a_id, b_id, cid: cid, turn: 3))
      assert_reply ref, :error, %{reason: "conversation_closed"}

      # 拒否は relay も store もしない — どちらの pane にも行が増えない。
      assert AgentStates.ia_projection() == projection_before
    end
  end

  describe "directory_request (protocol-inter-agent コンパニオンツール)" do
    # issue #414: the directory-only projection is capped at 32 entries
    # (issue #269 S6) over the suite-wide AgentDirectory (a single global
    # GenServer). Entries left behind by other describes (issue #269 T10
    # records 34) flow into that cap depending on the seed order and can
    # push this block's own directory-only fixture out of the reply. Same
    # describe-scoped isolation as the #269 and #270 blocks: only data from
    # tests that already finished is removed (async: false, serial).
    setup do
      for {id, _entry} <- AgentDirectory.all(), do: AgentDirectory.delete(id)
      :ok
    end

    test "live peers get only the validated nested build identity and 32 entries fit the frame budget" do
      self_id = "test.directory-build-self"
      self_socket = join_wrapper(self_id)
      revision = "0123456789abcdef0123456789abcdef01234567"

      identity = %{
        "build_revision" => revision,
        "build_dirty" => false,
        "build_version" => "2026.9.123456",
        "build_channel" => "release"
      }

      live_ids = for n <- 1..32, do: "test.directory-build-live-#{n}"

      live_owners =
        for id <- live_ids do
          socket = join_wrapper(id)
          assert_reply push(socket, "envelope", envelope(id, "idle")), :ok
          assert_reply push(socket, "wrapper_build_info", Map.put(identity, "version", "0")), :ok
          {id, socket.channel_pid}
        end

      unreported_id = "test.directory-build-unreported"
      unreported_socket = join_wrapper(unreported_id)
      assert_reply push(unreported_socket, "envelope", envelope(unreported_id, "idle")), :ok

      unknown_id = "test.directory-build-unknown"
      unknown_socket = join_wrapper(unknown_id)
      assert_reply push(unknown_socket, "envelope", envelope(unknown_id, "idle")), :ok

      assert_reply push(unknown_socket, "wrapper_build_info", %{
                     "version" => "0",
                     "build_revision" => "unknown",
                     "build_dirty" => false,
                     "build_version" => "unknown",
                     "build_channel" => "dev"
                   }),
                   :ok

      on_exit(fn ->
        for {id, owner} <- live_owners ++ [{unknown_id, unknown_socket.channel_pid}] do
          WrapperBuildInfos.delete(id, owner)
        end
      end)

      directory_only_id = "test.directory-build-directory-only"
      AgentDirectory.record(directory_only_id, "ao", "あお")
      on_exit(fn -> AgentDirectory.delete(directory_only_id) end)

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      projected = Enum.filter(agents, &(&1["agent_id"] in live_ids))
      assert length(projected) == 32

      assert Enum.all?(projected, fn entry ->
               entry["build"] == %{
                 "revision" => revision,
                 "dirty" => false,
                 "version" => "2026.9.123456",
                 "channel" => "release"
               }
             end)

      assert production_reply_frame_bytes("wrapper:#{self_id}", %{
               "agents" => agents,
               "users" => %{}
             }) <= TransportLimits.max_frame_bytes() - 1_024

      unreported = Enum.find(agents, &(&1["agent_id"] == unreported_id))
      refute Map.has_key?(unreported, "build")

      unknown = Enum.find(agents, &(&1["agent_id"] == unknown_id))

      assert unknown["build"] == %{
               "revision" => "unknown",
               "dirty" => false,
               "version" => "unknown",
               "channel" => "dev"
             }

      directory_only = Enum.find(agents, &(&1["agent_id"] == directory_only_id))
      assert directory_only["directory_only"] == true
      refute Map.has_key?(directory_only, "build")
    end

    test "wire reply が production frame budget を超える directory は拒否する" do
      self_id = "test.directory-too-large-self"
      socket = join_wrapper(self_id)
      model = String.duplicate("m", 65_200)

      for n <- 1..130 do
        agent_id = "test.directory-too-large-#{n}"

        oversized_directory_entry =
          envelope(agent_id, "idle")
          |> Map.put("ext", %{"model" => model})

        assert :erlang.external_size(oversized_directory_entry) <= 65_536

        assert :ok = AgentStates.put(oversized_directory_entry)
      end

      expected_agents =
        for n <- 1..130 do
          %{
            "agent_id" => "test.directory-too-large-#{n}",
            "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
            "state" => "idle",
            "model" => model,
            "conversation" => %{"active" => false, "peers" => []}
          }
        end

      assert production_reply_frame_bytes("wrapper:#{self_id}", %{
               "agents" => expected_agents,
               "users" => %{}
             }) > TransportLimits.max_frame_bytes() - 1_024

      ref = push(socket, "directory_request", %{})

      assert_reply ref, :error, %{reason: "directory_too_large"}
    end

    test "自分以外の agent を返し未stamp optional fieldは省略する" do
      self_id = "test.dir-self"
      peer_id = "test.dir-peer"

      # peer を先に登録 (seed_known と同じ要領で state_change を流す)
      peer_socket = join_wrapper(peer_id)

      peer_env =
        envelope(peer_id, "thinking")
        |> Map.put("persona", %{
          "id" => "ao",
          "name" => "あお",
          "sprite_set" => "ao"
        })

      ref = push(peer_socket, "envelope", peer_env)
      assert_reply ref, :ok

      self_socket = join_wrapper(self_id)
      ref = push(self_socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})

      assert_reply ref, :ok, %{"agents" => agents}
      assert is_list(agents)

      # 自分を除外して peer のみが返る
      assert Enum.any?(agents, fn a ->
               # issue #209 D19/D26: envelope に display_name が無ければ
               # entry からも省略される — 他の未 stamp optional field と
               # 同じ discipline。
               a["agent_id"] == peer_id and
                 a["persona"]["name"] == "あお" and
                 a["state"] == "thinking" and
                 not Map.has_key?(a, "engine") and
                 not Map.has_key?(a, "model") and
                 not Map.has_key?(a, "effort") and
                 not Map.has_key?(a, "display_name")
             end)

      refute Enum.any?(agents, fn a -> a["agent_id"] == self_id end)
    end

    # issue #209 D19/D26 (ADR-0021 F6-3): envelope の display_name top-level
    # field が peer directory entry へそのまま乗る。persona (canonical) は
    # 別 field のまま — 両方が同時に開示され、どちらかがどちらかを置き換
    # えないことを pin する。
    test "envelope の display_name が entry に反映され、persona (canonical) とは独立して開示される" do
      peer_id = "test.dir-display-name-peer"
      self_id = "test.dir-display-name-self"

      peer_socket = join_wrapper(peer_id)

      peer_env =
        envelope(peer_id, "idle")
        |> Map.put("persona", %{"id" => "ao", "name" => "あお", "sprite_set" => "ao"})
        |> Map.put("display_name", "あお(改名)")

      ref = push(peer_socket, "envelope", peer_env)
      assert_reply ref, :ok

      self_socket = join_wrapper(self_id)
      ref = push(self_socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      assert Enum.any?(agents, fn a ->
               a["agent_id"] == peer_id and
                 a["persona"] == %{"id" => "ao", "name" => "あお", "sprite_set" => "ao"} and
                 a["display_name"] == "あお(改名)"
             end)
    end

    # advisory (issue #209, クロエ実測検証): `directory_entry/1`'s
    # `display_name` now applies `valid_display_name/1` (same 1-64-grapheme
    # / no-control-char bound `user_entry/1` already applies), not a bare
    # `is_binary/1` check. An out-of-bound value from a compromised/buggy
    # wrapper is dropped like an absent field, not truncated or passed
    # through to a peer.
    test "envelope の display_name が制御文字混入/65 grapheme 超なら entry から省略される (advisory)" do
      peer_id = "test.dir-display-name-invalid-peer"
      self_id = "test.dir-display-name-invalid-self"

      peer_socket = join_wrapper(peer_id)

      for bad_name <- [String.duplicate("あ", 65), "bad" <> <<0x01>> <> "name"] do
        peer_env =
          envelope(peer_id, "idle")
          |> Map.put("persona", %{"id" => "ao", "name" => "あお", "sprite_set" => "ao"})
          |> Map.put("display_name", bad_name)

        ref = push(peer_socket, "envelope", peer_env)
        assert_reply ref, :ok
      end

      self_socket = join_wrapper(self_id)
      ref = push(self_socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      assert Enum.any?(agents, fn a ->
               a["agent_id"] == peer_id and not Map.has_key?(a, "display_name")
             end)
    end

    test "他 agent が居ない場合は空リストで応答" do
      socket = join_wrapper("test.dir-lonely")
      ref = push(socket, "envelope", envelope("test.dir-lonely", "idle"))
      assert_reply ref, :ok

      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      refute Enum.any?(agents, fn a -> a["agent_id"] == "test.dir-lonely" end)
    end

    test "engine/model/effortだけをextから公開しoperator-grade fieldは除外する" do
      peer_id = "test.dir-strip-peer"
      peer_socket = join_wrapper(peer_id)

      env =
        envelope(peer_id, "tool_running")
        |> Map.put("persona", %{
          "id" => "kuroe",
          "name" => "クロエ",
          "sprite_set" => "kuroe"
        })
        |> Map.put("ext", %{
          "engine" => "claude-code",
          "model" => "claude-opus",
          "effort" => "high",
          "model_source" => "config",
          "session_capabilities" => %{"supports_attachments" => true},
          "cwd" => "/secret/path"
        })

      ref = push(peer_socket, "envelope", env)
      assert_reply ref, :ok

      self_socket = join_wrapper("test.dir-strip-self")
      ref = push(self_socket, "envelope", envelope("test.dir-strip-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, fn a -> a["agent_id"] == peer_id end)

      assert entry["persona"] == %{
               "id" => "kuroe",
               "name" => "クロエ",
               "sprite_set" => "kuroe"
             }

      assert Map.take(entry, ["engine", "model", "effort"]) == %{
               "engine" => "claude-code",
               "model" => "claude-opus",
               "effort" => "high"
             }

      # #99の3 field以外のoperator-grade情報は引き続き含まれない。
      refute Map.has_key?(entry, "ext")
      refute Map.has_key?(entry, "cwd")
      refute Map.has_key?(entry, "model_source")
      refute Map.has_key?(entry, "session_capabilities")
    end

    test "malformed optional fieldはentryを落とさずfieldだけ省略する" do
      peer_id = "test.dir-malformed-peer"
      peer_socket = join_wrapper(peer_id)

      env =
        envelope(peer_id, "idle")
        |> Map.put("ext", %{"engine" => 1, "model" => "", "effort" => ["high"]})

      ref = push(peer_socket, "envelope", env)
      assert_reply ref, :ok

      self_socket = join_wrapper("test.dir-malformed-self")
      ref = push(self_socket, "envelope", envelope("test.dir-malformed-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, fn a -> a["agent_id"] == peer_id end)
      assert entry["state"] == "idle"
      refute Map.has_key?(entry, "engine")
      refute Map.has_key?(entry, "model")
      refute Map.has_key?(entry, "effort")
    end

    test "disconnect attribution is exposed only for a valid disconnected state" do
      self_socket = join_wrapper("test.dir-disconnect-self")

      for {peer_id, state, disconnect} <- [
            {"test.dir-disconnect-live", "idle",
             %{"origin" => "agent_self", "reason" => "crash"}},
            {"test.dir-disconnect-invalid", "disconnected",
             %{"origin" => "operator", "reason" => "crash"}}
          ] do
        peer_socket = join_wrapper(peer_id)

        ref =
          push(
            peer_socket,
            "envelope",
            envelope(peer_id, state) |> put_in(["ext", "disconnect"], disconnect)
          )

        assert_reply ref, :ok
      end

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      for peer_id <- ["test.dir-disconnect-live", "test.dir-disconnect-invalid"] do
        entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
        refute Map.has_key?(entry, "disconnect")
      end

      {dead_owner, monitor} = spawn_monitor(fn -> :ok end)
      assert_receive {:DOWN, ^monitor, :process, ^dead_owner, :normal}

      preflight_id = "test.dir-disconnect-invalid-preflight"

      :ok =
        AgentStates.put(
          envelope(preflight_id, "disconnected")
          |> put_in(["ext", "disconnect"], %{"origin" => "operator", "reason" => "crash"}),
          owner: dead_owner
        )

      retry_ref =
        push(
          self_socket,
          "envelope",
          inter_envelope(
            "test.dir-disconnect-self",
            preflight_id,
            cid: "cnv-invalid-disconnect-attribution"
          )
        )

      assert_reply retry_ref, :error, reply
      assert reply.reason == "disconnected"
      refute Map.has_key?(reply, :disconnect)
      on_exit(fn -> AgentStates.delete(preflight_id) end)
    end

    test "context は capability=true と完全な有限数の組でのみ公開する" do
      peer_id = "test.dir-context-peer"
      peer_socket = join_wrapper(peer_id)

      ext = %{
        "session_capabilities" => %{"supports_context_usage" => true},
        "context" => %{
          "used_tokens" => 12,
          "max_tokens" => 100,
          "used_percentage" => 12.0,
          "unknown" => "never-disclose"
        }
      }

      ref = push(peer_socket, "envelope", envelope(peer_id, "idle") |> Map.put("ext", ext))
      assert_reply ref, :ok

      self_socket = join_wrapper("test.dir-context-self")
      ref = push(self_socket, "envelope", envelope("test.dir-context-self", "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))

      assert entry["context"] == %{
               "used_tokens" => 12,
               "max_tokens" => 100,
               "used_percentage" => 12.0
             }

      refute Map.has_key?(entry["context"], "unknown")
      refute Map.has_key?(entry, "session_capabilities")
    end

    test "Codex native context survives over-window values and retracts from store and directory" do
      peer_id = "test.dir-codex-context-withdraw"
      peer_socket = join_wrapper(peer_id)
      capabilities = %{"supports_context_usage" => true}

      context = %{
        "used_tokens" => 272_534,
        "max_tokens" => 258_400,
        "used_percentage" => 100 * (272_534 / 258_400)
      }

      ext = %{"engine" => "codex", "session_capabilities" => capabilities, "context" => context}

      ref =
        push(peer_socket, "envelope", envelope(peer_id, "waiting_input") |> Map.put("ext", ext))

      assert_reply ref, :ok
      self_socket = join_wrapper("test.dir-codex-context-reader")
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      assert Enum.find(agents, &(&1["agent_id"] == peer_id))["context"] == context

      ref =
        push(
          peer_socket,
          "envelope",
          envelope(peer_id, "waiting_input") |> Map.put("ext", Map.delete(ext, "context"))
        )

      assert_reply ref, :ok
      refute Map.has_key?(AgentStates.snapshot()[peer_id]["ext"], "context")
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      refute Map.has_key?(Enum.find(agents, &(&1["agent_id"] == peer_id)), "context")
    end

    test "context capability は absent・false を閉じ、true だけを通す" do
      context = %{"used_tokens" => 1, "max_tokens" => 2, "used_percentage" => 0.5}

      for {agent_id, capabilities} <- [
            {"test.dir-context-absent", %{}},
            {"test.dir-context-false",
             %{"session_capabilities" => %{"supports_context_usage" => false}}},
            {"test.dir-context-true",
             %{"session_capabilities" => %{"supports_context_usage" => true}}}
          ] do
        socket = join_wrapper(agent_id)

        ref =
          push(
            socket,
            "envelope",
            envelope(agent_id, "idle")
            |> Map.put("ext", Map.put(capabilities, "context", context))
          )

        assert_reply ref, :ok
      end

      self_socket = join_wrapper("test.dir-context-matrix-self")
      ref = push(self_socket, "envelope", envelope("test.dir-context-matrix-self", "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      absent = Enum.find(agents, &(&1["agent_id"] == "test.dir-context-absent"))
      false_value = Enum.find(agents, &(&1["agent_id"] == "test.dir-context-false"))
      true_value = Enum.find(agents, &(&1["agent_id"] == "test.dir-context-true"))

      refute Map.has_key?(absent, "context")
      refute Map.has_key?(false_value, "context")
      assert true_value["context"] == context

      absent_context_socket = join_wrapper("test.dir-context-true-absent")

      ref =
        push(
          absent_context_socket,
          "envelope",
          envelope("test.dir-context-true-absent", "idle")
          |> Map.put("ext", %{"session_capabilities" => %{"supports_context_usage" => true}})
        )

      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => refreshed_agents}

      true_without_context =
        Enum.find(refreshed_agents, &(&1["agent_id"] == "test.dir-context-true-absent"))

      refute Map.has_key?(true_without_context, "context")
    end

    test "directory preserves an Argon weekly-only snapshot and withdraws the old five-hour value" do
      peer_id = "test.dir-argon-peer"
      peer_socket = join_wrapper(peer_id)
      self_socket = join_wrapper("test.dir-argon-self")
      ref = push(self_socket, "envelope", envelope("test.dir-argon-self", "idle"))
      assert_reply ref, :ok
      weekly = %{"seven_day" => %{"utilization" => 0.5, "resets_at" => 1_791_115_200}}

      for limits <- [Map.put(weekly, "five_hour", %{"utilization" => 0.1}), weekly] do
        ref =
          push(
            peer_socket,
            "envelope",
            envelope(peer_id, "idle")
            |> Map.put("ext", %{
              "engine" => "antigravity",
              "model" => "gemini-4-argon-medium",
              "rate_limits" => limits
            })
          )

        assert_reply ref, :ok
        ref = push(self_socket, "directory_request", %{})
        assert_reply ref, :ok, %{"agents" => agents}
        entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
        assert entry["rate_limits"] == limits
      end
    end

    test "directory preserves Claude's scoped weekly windows exactly (issue #1090)" do
      peer_id = "test.dir-scoped-peer"
      peer_socket = join_wrapper(peer_id)
      self_socket = join_wrapper("test.dir-scoped-self")
      ref = push(self_socket, "envelope", envelope("test.dir-scoped-self", "idle"))
      assert_reply ref, :ok

      # The longest scoped key is `seven_day_` plus a 22-character name.
      limits = %{
        "five_hour" => %{"status" => "allowed", "resets_at" => 1_797_048_000},
        "seven_day" => %{"utilization" => 0.18, "resets_at" => 1_797_206_400},
        "seven_day_fable" => %{"utilization" => 0.05, "resets_at" => 1_797_206_400},
        "seven_day_abcdefghijklmnopqrstuv" => %{"utilization" => 0.01}
      }

      ref =
        push(
          peer_socket,
          "envelope",
          envelope(peer_id, "idle")
          |> Map.put("ext", %{"engine" => "claude-code", "rate_limits" => limits})
        )

      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert entry["rate_limits"] == limits
    end

    test "rate_limits は allow-list・bound・canonical 優先で projection する" do
      peer_id = "test.dir-rates-peer"
      peer_socket = join_wrapper(peer_id)

      windows =
        for key <- ["z", "a", "b", "c", "d", "e", "f", "g"] do
          {key, %{"utilization" => 0.5, "secret" => "no"}}
        end
        |> Map.new()
        |> Map.merge(%{
          "five_hour" => %{"status" => "allowed", "resets_at" => 123, "extra" => true},
          "seven_day" => %{"utilization" => 0.9},
          "bad!" => %{"utilization" => 0.1},
          "too-long-status" => %{"status" => String.duplicate("x", 65), "utilization" => 0.2},
          "null-status" => %{"status" => nil, "utilization" => 0.2}
        })

      ref =
        push(
          peer_socket,
          "envelope",
          envelope(peer_id, "idle")
          |> Map.put("ext", %{"rate_limits" => windows})
        )

      assert_reply ref, :ok
      self_socket = join_wrapper("test.dir-rates-self")
      ref = push(self_socket, "envelope", envelope("test.dir-rates-self", "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))

      assert Map.keys(entry["rate_limits"]) |> Enum.sort() == [
               "a",
               "b",
               "c",
               "d",
               "e",
               "f",
               "five_hour",
               "seven_day"
             ]

      assert entry["rate_limits"]["five_hour"] == %{"status" => "allowed", "resets_at" => 123}
      refute Map.has_key?(entry["rate_limits"], "bad!")
      refute Map.has_key?(entry["rate_limits"], "too-long-status")
      refute Map.has_key?(entry["rate_limits"], "null-status")
    end

    test "rate_limits overflow は binary (ASCII code-unit) 順で window を選ぶ" do
      peer_id = "test.dir-rates-ascii-peer"
      peer_socket = join_wrapper(peer_id)

      windows =
        Map.new(["B1", "B2", "B3", "Z1", "Z2", "Z3", "a1", "a2", "a3"], fn key ->
          {key, %{"utilization" => 0.1}}
        end)

      ref =
        push(
          peer_socket,
          "envelope",
          envelope(peer_id, "idle") |> Map.put("ext", %{"rate_limits" => windows})
        )

      assert_reply ref, :ok
      self_socket = join_wrapper("test.dir-rates-ascii-self")
      ref = push(self_socket, "envelope", envelope("test.dir-rates-ascii-self", "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))

      assert Map.keys(entry["rate_limits"]) |> Enum.sort() == [
               "B1",
               "B2",
               "B3",
               "Z1",
               "Z2",
               "Z3",
               "a1",
               "a2"
             ]
    end

    test "数値は safe-integer 境界までだけ投影し、巨大値は field/window ごと落とす" do
      max = 9_007_199_254_740_991
      peer_id = "test.dir-safe-integer-peer"
      peer_socket = join_wrapper(peer_id)

      ext = %{
        "session_capabilities" => %{"supports_context_usage" => true},
        "context" => %{
          "used_tokens" => max,
          "max_tokens" => max,
          "used_percentage" => 1.0
        },
        "rate_limits" => %{
          "at_limit" => %{"utilization" => max, "resets_at" => max},
          "over_limit" => %{"utilization" => max + 1},
          "huge" => %{"resets_at" => max * max}
        }
      }

      ref = push(peer_socket, "envelope", envelope(peer_id, "idle") |> Map.put("ext", ext))
      assert_reply ref, :ok

      self_socket = join_wrapper("test.dir-safe-integer-self")
      ref = push(self_socket, "envelope", envelope("test.dir-safe-integer-self", "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert entry["context"]["used_tokens"] == max
      assert entry["rate_limits"] == %{"at_limit" => %{"utilization" => max, "resets_at" => max}}
    end

    test "rate_limits の top-level array は directory field ごと落とす" do
      peer_id = "test.dir-rate-array-peer"
      peer_socket = join_wrapper(peer_id)

      ref =
        push(
          peer_socket,
          "envelope",
          envelope(peer_id, "idle") |> Map.put("ext", %{"rate_limits" => []})
        )

      assert_reply ref, :ok
      self_socket = join_wrapper("test.dir-rate-array-self")
      ref = push(self_socket, "envelope", envelope("test.dir-rate-array-self", "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(entry, "rate_limits")
    end

    test "unobserved かつ suppressed な same-sid SessionStarts fallback は session field を復活させない" do
      peer_id = "test.dir-suppressed-fallback-peer"
      sid = "same-sid"
      peer_socket = join_wrapper(peer_id)
      on_exit(fn -> KaoiroServer.SessionStarts.delete(peer_id) end)

      # Server restart 後を模して、AgentStates だけに same-sid の最新
      # envelope があり、Activity は未観測のまま SessionStarts を fallback
      # 候補として持つ状態を組む。
      assert :ok =
               AgentStates.put(
                 Map.put(envelope(peer_id, "idle"), "session_id", sid),
                 owner: peer_socket.channel_pid
               )

      assert {:ok, {_order, _display, ^sid}} =
               KaoiroServer.SessionStarts.advance_transition(peer_id, sid)

      assert :rebound =
               AgentActivity.activate_or_rebind(peer_id, peer_socket.channel_pid, "stale",
                 reset_result: :mismatch
               )

      assert %{session_start_observed: false, projection_suppressed: true} =
               AgentActivity.get(peer_id)

      self_socket = join_wrapper("test.dir-suppressed-fallback-self")
      ref = push(self_socket, "envelope", envelope("test.dir-suppressed-fallback-self", "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(entry, "session_started_at")
      refute Map.has_key?(entry, "turns")
      refute Map.has_key?(entry, "session_origin")
    end

    test "projects a matched origin before and after a session ID arrives" do
      peer_id = "test.dir-origin-peer"
      peer_socket = join_wrapper(peer_id)
      self_socket = join_wrapper("test.dir-origin-self")

      assert_reply push(peer_socket, "envelope", envelope(peer_id, "idle")), :ok
      :sys.get_state(AgentActivity)

      assert :ok =
               AgentActivity.begin_transition(peer_id, "origin", :spawn, "2026-07-28T00:00:00Z")

      assert :activated =
               AgentActivity.activate_or_rebind(peer_id, peer_socket.channel_pid, "origin")

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))

      assert %{
               "session_origin" => "new",
               "turns" => 0,
               "session_started_at" => "2026-07-28T00:00:00Z"
             } = entry

      for {field, invalid, valid} <- [
            {:session_start_observed, false, true},
            {:session_origin, "unknown", "new"},
            {:session_started_at, nil, "2026-07-28T00:00:00Z"},
            {:turns, "invalid", 0},
            {:turns, -1, 0}
          ] do
        :sys.replace_state(AgentActivity, fn state ->
          put_in(state, [:entries, peer_id, field], invalid)
        end)

        ref = push(self_socket, "directory_request", %{})
        assert_reply ref, :ok, %{"agents" => agents}
        entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
        refute Map.has_key?(entry, "session_origin")
        refute Map.has_key?(entry, "turns")

        :sys.replace_state(AgentActivity, fn state ->
          put_in(state, [:entries, peer_id, field], valid)
        end)
      end

      :sys.replace_state(AgentActivity, fn state ->
        put_in(state, [:entries, peer_id, :projection_suppressed], true)
      end)

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(entry, "session_origin")
      refute Map.has_key?(entry, "turns")

      :sys.replace_state(AgentActivity, fn state ->
        put_in(state, [:entries, peer_id, :projection_suppressed], false)
      end)

      assert_reply push(
                     peer_socket,
                     "envelope",
                     Map.put(envelope(peer_id, "idle"), "type", "result")
                   ),
                   :ok

      :sys.get_state(AgentActivity)
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      assert %{"session_origin" => "new", "turns" => 1} =
               Enum.find(agents, &(&1["agent_id"] == peer_id))

      assert :ok =
               AgentStates.put(envelope(peer_id, "disconnected"),
                 owner: peer_socket.channel_pid
               )

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(entry, "session_origin")
      refute Map.has_key?(entry, "turns")

      # A SID in the state store cannot be combined with the activity while
      # its cast is still pending.
      assert :ok =
               AgentStates.put(Map.put(envelope(peer_id, "idle"), "session_id", "sid"),
                 owner: peer_socket.channel_pid
               )

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(entry, "session_origin")
      refute Map.has_key?(entry, "turns")

      AgentActivity.record_envelope(
        Map.put(envelope(peer_id, "idle"), "session_id", "sid"),
        peer_socket.channel_pid,
        "2026-07-28T00:00:01Z"
      )

      :sys.get_state(AgentActivity)
      assert :ok = AgentStates.put(envelope(peer_id, "idle"), owner: peer_socket.channel_pid)
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(entry, "session_origin")
      refute Map.has_key?(entry, "turns")

      assert_reply push(
                     peer_socket,
                     "envelope",
                     Map.put(envelope(peer_id, "idle"), "session_id", "sid")
                   ),
                   :ok

      assert_reply push(
                     peer_socket,
                     "envelope",
                     envelope(peer_id, "idle")
                     |> Map.put("session_id", "sid")
                     |> Map.put("type", "result")
                   ),
                   :ok

      :sys.get_state(AgentActivity)
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      assert %{"session_origin" => "new", "turns" => 2} =
               Enum.find(agents, &(&1["agent_id"] == peer_id))

      assert :rebound = AgentActivity.activate_or_rebind(peer_id, peer_socket.channel_pid, nil)
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(entry, "session_origin")
      assert entry["turns"] == 2
    end

    test "unmatched rebind with no session ID omits all session fields until adoption" do
      peer_id = "test.dir-origin-rebind-peer"
      peer = join_wrapper(peer_id)
      reader = join_wrapper("test.dir-origin-rebind-self")
      :ok = AgentActivity.begin_transition(peer_id, "restore", :restore, "2026-07-28T00:00:00Z")
      :activated = AgentActivity.activate_or_rebind(peer_id, peer.channel_pid, "restore")
      assert_reply push(peer, "envelope", envelope(peer_id, "idle")), :ok
      :sys.get_state(AgentActivity)

      ref = push(reader, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      assert %{"session_origin" => "resumed", "turns" => 0} =
               Enum.find(agents, &(&1["agent_id"] == peer_id))

      assert :rebound = AgentActivity.activate_or_rebind(peer_id, peer.channel_pid, nil)
      ref = push(reader, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      for key <- ~w(session_origin session_started_at turns), do: refute(Map.has_key?(entry, key))

      assert_reply push(
                     peer,
                     "envelope",
                     Map.put(envelope(peer_id, "idle"), "session_id", "sid")
                   ),
                   :ok

      :sys.get_state(AgentActivity)
      ref = push(reader, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert entry["turns"] == 0
      refute Map.has_key?(entry, "session_origin")
    end

    test "observed Activity は session_started_at・turns・last_activity_at を directory に投影する" do
      peer_id = "test.dir-observed-activity-peer"
      sid = "observed-sid"
      peer_socket = join_wrapper(peer_id)

      assert :ok =
               AgentActivity.begin_transition(
                 peer_id,
                 "observed-transition",
                 :reset,
                 "2026-07-28T00:00:00Z"
               )

      assert :activated =
               AgentActivity.activate_or_rebind(
                 peer_id,
                 peer_socket.channel_pid,
                 "observed-transition"
               )

      ref =
        push(
          peer_socket,
          "envelope",
          envelope(peer_id, "thinking") |> Map.put("session_id", sid)
        )

      assert_reply ref, :ok

      ref =
        push(
          peer_socket,
          "envelope",
          envelope(peer_id, "idle")
          |> Map.put("type", "result")
          |> Map.put("session_id", sid)
        )

      assert_reply ref, :ok
      :sys.get_state(AgentActivity)

      self_socket = join_wrapper("test.dir-observed-activity-self")
      ref = push(self_socket, "envelope", envelope("test.dir-observed-activity-self", "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert is_binary(entry["session_started_at"])
      assert entry["turns"] == 1
      assert is_binary(entry["last_activity_at"])
    end

    test "G2 sid mismatch は session fields だけ閉じ、last_activity_at と conversation は残す" do
      peer_id = "test.dir-g2-peer"
      self_id = "test.dir-g2-self"
      peer_socket = join_wrapper(peer_id)

      ref =
        push(
          peer_socket,
          "envelope",
          envelope(peer_id, "idle") |> Map.put("session_id", "activity-sid")
        )

      assert_reply ref, :ok
      :sys.get_state(AgentActivity)

      # AgentStates だけを次の sid に進め、cast Activity が未到達な G2
      # window を決定的に再現する。
      assert :ok =
               AgentStates.put(
                 envelope(peer_id, "idle") |> Map.put("session_id", "snapshot-sid"),
                 owner: peer_socket.channel_pid
               )

      assert :ok =
               ConversationStates.record_message("dir-g2", peer_id, self_id, "x", 1, false, true)

      self_socket = join_wrapper(self_id)
      ref = push(self_socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(entry, "session_started_at")
      refute Map.has_key?(entry, "turns")
      refute Map.has_key?(entry, "session_origin")
      assert is_binary(entry["last_activity_at"])
      assert entry["conversation"] == %{"active" => true, "peers" => [self_id]}
    end

    test "SessionStarts positive fallback は start を投影し、suppression でも activity と会話は残す" do
      peer_id = "test.dir-fallback-positive-peer"
      self_id = "test.dir-fallback-positive-self"
      sid = "fallback-sid"
      peer_socket = join_wrapper(peer_id)
      on_exit(fn -> KaoiroServer.SessionStarts.delete(peer_id) end)

      assert :ok =
               AgentStates.put(
                 Map.put(envelope(peer_id, "idle"), "session_id", sid),
                 owner: peer_socket.channel_pid
               )

      assert {:ok, {_order, started_at, ^sid}} =
               KaoiroServer.SessionStarts.advance_transition(peer_id, sid)

      # The join-created Activity entry is unobserved. It remains a valid
      # fallback witness until a mismatch marks its session projection unsafe.
      AgentActivity.record_envelope(
        envelope(peer_id, "idle"),
        peer_socket.channel_pid,
        "2026-07-28T00:00:00Z"
      )

      :sys.get_state(AgentActivity)
      assert %{session_start_observed: false} = AgentActivity.get(peer_id)

      assert :ok =
               ConversationStates.record_message(
                 "dir-fallback",
                 peer_id,
                 self_id,
                 "x",
                 1,
                 false,
                 true
               )

      self_socket = join_wrapper(self_id)
      ref = push(self_socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok
      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}
      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert entry["session_started_at"] == started_at
      refute Map.has_key?(entry, "turns")

      assert :rebound =
               AgentActivity.activate_or_rebind(peer_id, peer_socket.channel_pid, "stale",
                 reset_result: :mismatch
               )

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => suppressed_agents}
      suppressed = Enum.find(suppressed_agents, &(&1["agent_id"] == peer_id))
      refute Map.has_key?(suppressed, "session_started_at")
      assert is_binary(suppressed["last_activity_at"])
      assert suppressed["conversation"] == %{"active" => true, "peers" => [self_id]}
    end

    test "conversation は常時同梱し peer agent_id だけを返す" do
      peer_id = "test.dir-conversation-peer"
      peer_socket = join_wrapper(peer_id)
      ref = push(peer_socket, "envelope", envelope(peer_id, "idle"))
      assert_reply ref, :ok

      self_id = "test.dir-conversation-self"
      self_socket = join_wrapper(self_id)
      ref = push(self_socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok

      assert :ok =
               ConversationStates.record_message(
                 "dir-conversation",
                 peer_id,
                 self_id,
                 "x",
                 1,
                 false,
                 true
               )

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert entry["conversation"] == %{"active" => true, "peers" => [self_id]}
      refute Map.has_key?(entry["conversation"], "conversation_id")
    end
  end

  describe "directory_request の directory-only 合流 (issue #259)" do
    # T10 (S6) は AgentDirectory 全体の件数に依存する bound (N=32) を検証
    # する。AgentDirectory はテストスイート全体で共有される単一 GenServer
    # (グローバル名) で、他のテストが record した entry がそのまま蓄積
    # され続けるため、掃除しないと bound テストが実行順序次第で不安定に
    # なる。setup は describe スコープに閉じるので、このブロックの外の
    # 既存テストには一切影響しない — 直前に完了したテストのデータを消す
    # だけで、実行中の他テストと衝突することもない (async: false で直列)。
    setup do
      for {id, _entry} <- AgentDirectory.all(), do: AgentDirectory.delete(id)
      :ok
    end

    # issue #259 T1: 完了条件1の server 側 — AgentStates に envelope を
    # 持たない AgentDirectory エントリが disconnected + directory_only=true
    # で合流する。
    test "AgentStates に無く AgentDirectory にのみある agent が state=disconnected + directory_only=true で返る" do
      peer_id = "test.dir-only-basic"
      AgentDirectory.record(peer_id, "ao", "あお")

      self_socket = join_wrapper("test.dir-only-basic-self")
      ref = push(self_socket, "envelope", envelope("test.dir-only-basic-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert entry["state"] == "disconnected"
      assert entry["directory_only"] == true
      refute Map.has_key?(entry, "first_registered_at_ms")
    end

    # issue #259 T2 (仕様5): AgentStates 側を優先し、同一 agent_id を
    # 重複させない。
    test "同一 agent_id が AgentStates と AgentDirectory の両方にある場合、entry は 1 件だけで directory_only を持たない" do
      peer_id = "test.dir-only-dup"
      AgentDirectory.record(peer_id, "ao", "あお")
      peer_socket = join_wrapper(peer_id)
      ref = push(peer_socket, "envelope", envelope(peer_id, "idle"))
      assert_reply ref, :ok

      self_socket = join_wrapper("test.dir-only-dup-self")
      ref = push(self_socket, "envelope", envelope("test.dir-only-dup-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      matches = Enum.filter(agents, &(&1["agent_id"] == peer_id))
      assert length(matches) == 1
      refute Map.has_key?(hd(matches), "directory_only")
    end

    # issue #259 T3: persona_id が PersonaAssets に解決する場合の canonical join。
    test "persona_id が PersonaAssets に解決する場合 persona に id/name/sprite_set が載る" do
      peer_id = "test.dir-only-persona-known"
      AgentDirectory.record(peer_id, "ao", "あお")

      self_socket = join_wrapper("test.dir-only-persona-known-self")
      ref = push(self_socket, "envelope", envelope("test.dir-only-persona-known-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert entry["persona"] == %{"id" => "ao", "name" => "あお", "sprite_set" => "ao"}
    end

    # issue #259 T4 (S1 の再発防止): persona は未解決でも typed unresolved
    # として persona キー自体は必ず present。ここが緩むと wrapper 側の
    # narrow (persona を必須 field として扱う) で entry が丸ごと消える。
    test "persona_id が未解決の場合 persona は %{id => persona_id} で、persona キー自体は present" do
      peer_id = "test.dir-only-persona-unknown"
      AgentDirectory.record(peer_id, "no-such-pack-zzz", "誰か")

      self_socket = join_wrapper("test.dir-only-persona-unknown-self")
      ref = push(self_socket, "envelope", envelope("test.dir-only-persona-unknown-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert Map.has_key?(entry, "persona")
      refute Map.has_key?(entry["persona"], "name")
      assert entry["persona"]["id"] == "no-such-pack-zzz"
    end

    # issue #259 T5 (仕様5): requester 除外は合流後の1箇所で、directory-only
    # 側の self にも効く。
    #
    # ふじ MF-1/MF-2: self が AgentStates 未登録(envelope 未 push)で
    # AgentDirectory にのみ存在する窓を実際に作る — join だけでは
    # AgentStates に entry は載らないので、これで self は directory_only
    # 側の候補に混入する (MF-1 の defect が再現される経路)。eligible な
    # directory-only peer を N=32 の cap をちょうどまたぐ 33 件用意し、
    # self が cap の枠を消費していないこと(返る件数が 32 件であること)
    # まで検証する。旧版は self に envelope を push していたため self は
    # 最初から live 側に載り、この窓を作れていなかった。
    test "requester 自身が AgentDirectory にいても返らない (self が cap 枠を消費しない、ふじ MF-1)" do
      self_id = "test.dir-only-self-exclude"
      AgentDirectory.record(self_id, "ao", "あお")

      eligible_ids = for i <- 1..33, do: "test.dir-only-self-exclude-peer-#{i}"
      for id <- eligible_ids, do: AgentDirectory.record(id, "ao", "あお")

      self_socket = join_wrapper(self_id)

      # issue #1440: asking for the own row does not return a caller that has
      # not reported yet.
      for request <- [%{}, %{"include_self" => true}] do
        ref = push(self_socket, "directory_request", request)
        assert_reply ref, :ok, %{"agents" => agents}

        refute Enum.any?(agents, &(&1["agent_id"] == self_id))
        # Of the 33 eligible peers the cap of 32 drops exactly one. A caller
        # that used a slot of the cap first would leave 31 (the MF-1 defect).
        assert length(agents) == 32
      end
    end

    # issue #259 T6 (仕様3): last_seen は touch 済みのみ ISO8601 UTC で載り、
    # 未 touch (memory-only hint 未取得) は field ごと省略する。
    test "touch 済みなら last_seen が ISO8601 で載り、未 touch なら field ごと省略" do
      touched_id = "test.dir-only-touched"
      untouched_id = "test.dir-only-untouched"

      AgentDirectory.record(touched_id, "ao", "あお")
      AgentDirectory.touch(touched_id)
      # touch/2 は cast。直後の同期 call (get/1) が同じ GenServer メール
      # ボックスを FIFO で通過するので、これで touch の適用を待てる。
      _ = AgentDirectory.get(touched_id)

      AgentDirectory.record(untouched_id, "ao", "あお")

      self_socket = join_wrapper("test.dir-only-touch-self")
      ref = push(self_socket, "envelope", envelope("test.dir-only-touch-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      touched_entry = Enum.find(agents, &(&1["agent_id"] == touched_id))
      untouched_entry = Enum.find(agents, &(&1["agent_id"] == untouched_id))

      assert {:ok, _, _} = DateTime.from_iso8601(touched_entry["last_seen"])
      refute Map.has_key?(untouched_entry, "last_seen")
    end

    # issue #259 T7 (仕様4 / 開示境界。ADR-0021 F6-7 の covering): directory-
    # only entry には live 専用 field が一切載らない。absent = unknown。
    test "directory-only entry には engine/model/effort/context/rate_limits/session_started_at/turns/last_activity_at が無い" do
      peer_id = "test.dir-only-absent-fields"
      AgentDirectory.record(peer_id, "ao", "あお")

      self_socket = join_wrapper("test.dir-only-absent-fields-self")
      ref = push(self_socket, "envelope", envelope("test.dir-only-absent-fields-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))

      for key <-
            ~w(engine model effort context rate_limits session_started_at session_origin turns last_activity_at) do
        refute Map.has_key?(entry, key)
      end
    end

    # issue #259 T8 (S10): display_name が検証に落ちても entry ごとは
    # 落とさず、display_name field だけ省略する (live entry と同じ discipline)。
    test "display_name が検証に落ちる値でも entry は残り display_name だけ省略される" do
      peer_id = "test.dir-only-bad-display-name"
      AgentDirectory.record(peer_id, "ao", String.duplicate("あ", 65))

      self_socket = join_wrapper("test.dir-only-bad-display-name-self")

      ref =
        push(self_socket, "envelope", envelope("test.dir-only-bad-display-name-self", "idle"))

      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      entry = Enum.find(agents, &(&1["agent_id"] == peer_id))
      assert entry != nil
      refute Map.has_key?(entry, "display_name")
    end

    # issue #259 T9 (S7): AgentDirectory の DETS ロードは is_binary(agent_id)
    # しか見ていないため、この経路が AgentId.valid?/1 を通す最初の関門になる。
    test "charset 不正な agent_id の directory エントリは entry ごと drop される" do
      bad_id = "bad id with spaces!"
      AgentDirectory.record(bad_id, "ao", "あお")

      self_socket = join_wrapper("test.dir-only-charset-self")
      ref = push(self_socket, "envelope", envelope("test.dir-only-charset-self", "idle"))
      assert_reply ref, :ok

      ref = push(self_socket, "directory_request", %{})
      assert_reply ref, :ok, %{"agents" => agents}

      refute Enum.any?(agents, &(&1["agent_id"] == bad_id))
    end

    # issue #259 T10 (S6): directory-only 分は N=32 に切り、last_seen 降順
    # (unknown は最後尾、同着は agent_id 昇順) で残す。超過時は
    # agent/request 単位で 1 行 warn する。
    #
    # ふじ MF-2: 旧版は 33 件を同一秒 touch していたため last_seen が
    # ほぼ同値になり、件数 (32) だけしか pin できていなかった —
    # ソートロジックを丸ごと外して単純 take(32) にすり替えても green の
    # ままだった。ここでは known 時刻差 2 グループ (newest / older) と
    # unknown 30 件・同着 tie を含む fixture で「残る ID の並び順」と
    # 「warn が 1 行だけ・drop 件数が正確」であることまで厳密に assert する。
    test "上限超過分は last_seen 降順で残し、unknown は最後尾・同着は agent_id 昇順で切る" do
      newest_ids = ["test.dir-only-order-newest-1", "test.dir-only-order-newest-2"]
      older_ids = ["test.dir-only-order-older-1", "test.dir-only-order-older-2"]

      unknown_ids =
        for i <- 1..30 do
          "test.dir-only-order-unknown-#{String.pad_leading(Integer.to_string(i), 2, "0")}"
        end

      for id <- older_ids ++ newest_ids ++ unknown_ids do
        AgentDirectory.record(id, "ao", "あお")
      end

      # older を先に touch し、1 秒空けて newest を touch する —
      # last_seen は unix 秒精度なので、2 グループ間の順序を確実に
      # 分けるにはこの間隔が要る。同一グループ内の 2 件は
      # touch_until_tied で同一秒に揃え (issue #261)、agent_id 昇順の
      # tie-break を決定論的に pin する。
      touch_until_tied(older_ids)
      Process.sleep(1100)
      touch_until_tied(newest_ids)

      self_socket = join_wrapper("test.dir-only-order-self")
      ref = push(self_socket, "envelope", envelope("test.dir-only-order-self", "idle"))
      assert_reply ref, :ok

      log =
        capture_log(fn ->
          ref = push(self_socket, "directory_request", %{})
          assert_reply ref, :ok, %{"agents" => agents}

          relevant_ids =
            agents
            |> Enum.map(& &1["agent_id"])
            |> Enum.filter(&(&1 in (newest_ids ++ older_ids ++ unknown_ids)))

          # known 4 件 (newest 2 → older 2、グループ内 tie は agent_id
          # 昇順) は必ず残る。続く unknown 30 件のうち N=32 の枠に収まる
          # のは agent_id 昇順の先頭 28 件だけ (4 + 30 = 34 件、2 件 drop)。
          expected_unknown_kept = Enum.take(unknown_ids, 28)
          assert relevant_ids == newest_ids ++ older_ids ++ expected_unknown_kept
          assert length(relevant_ids) == 32
        end)

      warn_lines =
        log
        |> String.split("\n")
        |> Enum.filter(&String.contains?(&1, "directory-only projection capped at"))

      assert length(warn_lines) == 1
      assert hd(warn_lines) =~ "capped at 32; dropped 2 entr(ies)"
    end
  end

  describe "directory_request の users projection (issue #187 段階2, ADR-0021 F6-8)" do
    setup do
      on_exit(fn ->
        Application.delete_env(:kaoiro_server, :expose_users_to_agents)
        Application.delete_env(:kaoiro_server, :client_tokens)
      end)

      :ok
    end

    defp request_directory(self_id) do
      socket = join_wrapper(self_id)
      ref = push(socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok

      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, reply
      reply
    end

    test "config 明示 true なら role 解決できる user を含む" do
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)
      put_allowlist("github:dir-users-ao:operator\n")

      {:ok, user} =
        KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-ao"}, "user", "Ao")

      %{"users" => users} = request_directory("test.dir-users-config-true")

      assert Enum.any?(users, fn u ->
               u == %{
                 "id" => user.id,
                 "kind" => "user",
                 "display_name" => "Ao",
                 "role" => "operator"
               }
             end)
    end

    test "admin の user は role \"admin\" のまま届く (issue #188)" do
      # producer 側の `role_string(:admin)` を固定する (ふじ should 1)。
      # これが無いと catch-all の nil で entry ごと落ち、admin だけが
      # users から消える。auth 側の hash-role map テストと wrapper/core の
      # narrow テストは両端を別々に測っているので、この 1 本が無いと
      # `role_string(:admin)` を削っても全部 green のままになる。
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)
      put_allowlist("github:dir-users-admin:admin\n")

      {:ok, user} =
        KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-admin"}, "user", "Admin")

      %{"users" => users} = request_directory("test.dir-users-admin")

      assert Enum.any?(users, fn u ->
               u == %{
                 "id" => user.id,
                 "kind" => "user",
                 "display_name" => "Admin",
                 "role" => "admin"
               }
             end)
    end

    test "display_name が 64 文字超・制御文字混入の user は entry ごと省略される (issue #187 段階2 ふじ M5 レビュー指摘)" do
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)

      put_allowlist(
        "github:dir-users-overlong:operator\n" <>
          "github:dir-users-ctrl:operator\n" <>
          "github:dir-users-ok:operator\n"
      )

      overlong = String.duplicate("a", 65)
      ctrl_name = "bad" <> <<0x01>> <> "name"

      {:ok, overlong_user} =
        KaoiroServer.Users.get_or_create(
          {:oauth, "github", "dir-users-overlong"},
          "user",
          overlong
        )

      {:ok, ctrl_user} =
        KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-ctrl"}, "user", ctrl_name)

      {:ok, ok_user} =
        KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-ok"}, "user", "Ok")

      %{"users" => users} = request_directory("test.dir-users-display-name-bound")

      refute Enum.any?(users, &(&1["id"] == overlong_user.id))
      refute Enum.any?(users, &(&1["id"] == ctrl_user.id))
      assert Enum.any?(users, &(&1["id"] == ok_user.id))

      raw = Jason.encode!(users)
      refute raw =~ overlong
    end

    test "同じ wrapper socket で OAuth role 変更後、次の request が新 role を返す" do
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)
      put_allowlist("github:dir-users-live-join:operator\n")

      {:ok, user} =
        KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-live-join"}, "user", "L")

      self_id = "test.dir-users-live-join-self"
      socket = join_wrapper(self_id)
      ref = push(socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok

      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, %{"users" => first_users}
      assert Enum.any?(first_users, &(&1["id"] == user.id and &1["role"] == "operator"))

      put_allowlist("github:dir-users-live-join:viewer\n")

      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, %{"users" => second_users}
      assert Enum.any?(second_users, &(&1["id"] == user.id and &1["role"] == "viewer"))
    end

    test "同じ wrapper socket で token role 変更後、次の request が新 role を返す" do
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)
      Application.put_env(:kaoiro_server, :client_tokens, "dir-users-live-tok:operator")
      hash = KaoiroServer.Auth.client_token_hash("dir-users-live-tok")

      {:ok, user} = KaoiroServer.Users.get_or_create({:token, hash}, "user", "LT")

      self_id = "test.dir-users-live-tok-self"
      socket = join_wrapper(self_id)
      ref = push(socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok

      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, %{"users" => first_users}
      assert Enum.any?(first_users, &(&1["id"] == user.id and &1["role"] == "operator"))

      Application.put_env(:kaoiro_server, :client_tokens, "dir-users-live-tok:viewer")

      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, %{"users" => second_users}
      assert Enum.any?(second_users, &(&1["id"] == user.id and &1["role"] == "viewer"))
    end

    test "Application config そのものが欠落 (config/runtime.exs 未実行相当) では users は空 (WrapperChannel 側 fallback)" do
      # 通常運用ではここに来ない: config/runtime.exs は env 未設定でも
      # 必ず true/false のどちらかを config に設定する
      # (KaoiroServer.Users.expose_to_agents_default/1、ふじ M1 レビュー
      # 指摘)。この Application.delete_env はその config 層が全く走って
      # いない異常系 (例えばテストや読み込み順序の事故) をシミュレート
      # し、WrapperChannel 側の読み取りサイト fallback (`false`) が最後の
      # 砦として効くことを確認するテスト。
      Application.delete_env(:kaoiro_server, :expose_users_to_agents)
      put_allowlist("github:dir-users-unset:operator\n")
      KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-unset"}, "user", "U")

      %{"users" => users} = request_directory("test.dir-users-config-unset")

      assert users == []
    end

    test "config 明示 false では users は空" do
      Application.put_env(:kaoiro_server, :expose_users_to_agents, false)
      put_allowlist("github:dir-users-false:operator\n")
      KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-false"}, "user", "U")

      %{"users" => users} = request_directory("test.dir-users-config-false")

      assert users == []
    end

    test "config 不正値 (真偽値ではない値) では users は空 (fail-closed)" do
      # release override の typo 等を想定 — 文字列 "true" は boolean true では
      # ない。plain truthy `if` だと Elixir では false/nil 以外すべて真になり
      # 開いてしまうため、`== true` の厳密比較で閉じることを固定する。
      Application.put_env(:kaoiro_server, :expose_users_to_agents, "true")
      put_allowlist("github:dir-users-bad:operator\n")
      KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-bad"}, "user", "U")

      %{"users" => users} = request_directory("test.dir-users-config-bad")

      assert users == []
    end

    test "token source の user も role 込みで解決される" do
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)
      Application.put_env(:kaoiro_server, :client_tokens, "dir-users-tok:viewer")
      hash = KaoiroServer.Auth.client_token_hash("dir-users-tok")

      {:ok, user} = KaoiroServer.Users.get_or_create({:token, hash}, "user", "Token User")

      %{"users" => users} = request_directory("test.dir-users-config-token")

      assert Enum.any?(users, fn u ->
               u == %{
                 "id" => user.id,
                 "kind" => "user",
                 "display_name" => "Token User",
                 "role" => "viewer"
               }
             end)
    end

    test "allow-list から外れた (revoke 済み) user は entry ごと省略される" do
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)
      put_allowlist("github:dir-users-revoked:operator\n")

      {:ok, user} =
        KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-revoked"}, "user", "R")

      # 一旦は role 解決できることを確認してから revoke する。
      %{"users" => before_revoke} = request_directory("test.dir-users-config-before-revoke")
      assert Enum.any?(before_revoke, &(&1["id"] == user.id))

      put_allowlist("")

      %{"users" => after_revoke} = request_directory("test.dir-users-config-after-revoke")
      refute Enum.any?(after_revoke, &(&1["id"] == user.id))
    end

    test "同一 wrapper socket のまま allow-list が unreadable/欠落 → user 省略 → 復旧後に再出現する (issue #187 段階2, ふじ 追加必須テスト)" do
      # 既存テストは (a) 同一 socket での role 変更、(b) 別 request での
      # revoke、(c) Users 単体の復旧を別々に確認していたが、file-read
      # fail-closed + pull recovery を「同一 socket のまま」で一本に
      # つなぐ E2E pin が無かった (ふじ レビュー指摘)。
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)
      entry = "github:dir-users-e2e-recovery:operator\n"
      path = put_allowlist(entry)

      {:ok, user} =
        KaoiroServer.Users.get_or_create(
          {:oauth, "github", "dir-users-e2e-recovery"},
          "user",
          "E2E"
        )

      self_id = "test.dir-users-e2e-recovery-self"
      socket = join_wrapper(self_id)
      ref = push(socket, "envelope", envelope(self_id, "idle"))
      assert_reply ref, :ok

      # 1. 通常時: role 解決できる。
      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, %{"users" => users_before}
      assert Enum.any?(users_before, &(&1["id"] == user.id))

      # 2. allow-list ファイルを削除 (File.read エラー = unreadable と
      #    同じ経路、OAuthAllowlist.read/2 が fail-closed で %{} を返す)。
      File.rm!(path)

      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, %{"users" => users_unreadable}
      refute Enum.any?(users_unreadable, &(&1["id"] == user.id))

      # 3. 復旧: 同じ内容で書き戻す (put_allowlist は on_exit の二重
      #    削除を許容するので明示 File.write! でよい)。
      File.write!(path, entry)

      ref = push(socket, "directory_request", %{})
      assert_reply ref, :ok, %{"users" => users_recovered}
      assert Enum.any?(users_recovered, &(&1["id"] == user.id))
    end

    test "auth binding (provider/uid/token fingerprint) が wire に出ない" do
      Application.put_env(:kaoiro_server, :expose_users_to_agents, true)
      Application.put_env(:kaoiro_server, :client_tokens, "dir-users-secret-token:operator")
      put_allowlist("github:dir-users-bind-check:operator\n")

      KaoiroServer.Users.get_or_create({:oauth, "github", "dir-users-bind-check"}, "user", "B")

      KaoiroServer.Users.get_or_create(
        {:token, KaoiroServer.Auth.client_token_hash("dir-users-secret-token")},
        "user",
        "T"
      )

      %{"users" => users} = request_directory("test.dir-users-config-bind-check")

      # 2 user (oauth 由来 "B" / token 由来 "T") がどちらも role 解決できて
      # いることをまず確認する — さもないと以下の refute 群が vacuous に
      # 通ってしまう (issue #187 段階2 review 指摘、あお review turn-1)。
      assert length(users) == 2

      raw = Jason.encode!(users)
      refute raw =~ "dir-users-bind-check"
      refute raw =~ "dir-users-secret-token"
      refute raw =~ "github"
      refute raw =~ "source"

      for u <- users do
        assert Map.keys(u) |> Enum.sort() == ["display_name", "id", "kind", "role"]
      end
    end
  end

  describe "peer_session_reset_request (issue #677 director-requested reset)" do
    @peer_reset_host "peer-reset"

    defp peer_reset_id(role),
      do: "#{@peer_reset_host}.#{role}-#{System.unique_integer([:positive])}"

    defp peer_reset_grant(director, assignee_id) do
      operation_id =
        "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

      assert {:ok, %{work: work}} =
               WorkStore.apply(
                 %{"kind" => "user", "id" => "1"},
                 %{
                   "op" => "assign",
                   "operation_id" => operation_id,
                   "title" => "issue 677",
                   "assignee" => assignee_id,
                   "director" => director,
                   "requires_verdict" => false
                 },
                 %{operator: true}
               )

      work
    end

    defp peer_reset_payload(target_id, work, overrides \\ %{}) do
      Map.merge(
        %{
          "version" => "0",
          "agent_id" => target_id,
          "mode" => "new",
          "work_id" => work.work_id,
          "expected_authority_epoch" => work.authority_epoch
        },
        overrides
      )
    end

    defp assert_peer_reset_error(ref, expected) do
      assert_reply ref, :error, %{reason: reason}
      assert reason == expected
      assert reason in PeerSessionResetReplyReasons.values()
    end

    defp peer_reset_setup(opts \\ []) do
      requester_id = peer_reset_id("director")
      target_id = peer_reset_id("target")
      requester = %{"kind" => "agent", "id" => requester_id}
      join_params = Keyword.get(opts, :join_params, %{"work_control" => "v1"})
      socket = join_wrapper(requester_id, "default", join_params)
      target_socket = seed_reset_agent(target_id, Keyword.get(opts, :target, []))
      work = peer_reset_grant(requester, target_id)

      %{
        socket: socket,
        requester: requester,
        requester_id: requester_id,
        target_id: target_id,
        target_socket: target_socket,
        work: work
      }
    end

    defp refute_peer_reset_side_effects(target_id) do
      refute_broadcast "session_reset_started", _
      refute KaoiroServer.SessionResets.pending?(target_id)
      assert SessionLifecycleEvents.list_for_agent(target_id) == []
    end

    test "all Antigravity reset origins require a saved matching model and raw cell" do
      %{socket: director, target_id: id, target_socket: target, work: work} = peer_reset_setup()
      token = "antigravity-reset-operator"
      fingerprint = Auth.socket_id(token)
      Application.put_env(:kaoiro_server, :client_tokens, token <> ":operator")
      on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)

      {:ok, _, operator} =
        KaoiroServerWeb.ClientSocket
        |> socket(nil, %{
          role: :operator,
          credential: {:token_fingerprint, fingerprint},
          socket_id: fingerprint
        })
        |> subscribe_and_join(KaoiroServerWeb.AgentsChannel, "agents:lobby")

      @endpoint.subscribe("runner:#{@peer_reset_host}")
      model = %{"model" => "fixture-model-low", "model_source" => "launch"}
      cell = %{"sandbox" => "read-only", "approval" => "local", "network_access" => true}

      env =
        envelope(id, "idle")
        |> Map.put("session_id", "sess-prev")
        |> Map.put("ext", %{
          "engine" => "antigravity",
          "effective" => Map.put(model, "network_access", false),
          "pending_model" => "another-model",
          "session_capabilities" => %{
            "supports_session_reset" => true,
            "session_reset_modes" => ["new", "clear"]
          }
        })

      assert_reply push(target, "envelope", env), :ok
      assert %{snapshot: nil} = SessionPointers.get(id)
      request = %{"agent_id" => id, "mode" => "clear"}
      peer = peer_reset_payload(id, work)

      for _ <- 1..2 do
        assert_reply push(operator, "session_reset", request), :error, %{
          reason: "unsupported_session_reset"
        }

        assert_session_reset_request_error(
          push(target, "session_reset_request", request),
          "unsupported_session_reset"
        )

        assert_peer_reset_error(
          push(director, "peer_session_reset_request", peer),
          "unsupported_session_reset"
        )

        refute_peer_reset_side_effects(id)
        refute_broadcast "reset_session", _

        SessionPointers.record_snapshot(id, Map.merge(cell, %{model | "model" => "old-model"}),
          antigravity_session: "sess-prev",
          preserve_replace_fields: true
        )

        assert %{snapshot: %{"antigravity_raw_network" => true}} = SessionPointers.get(id)
      end

      assert_reply push(target, "envelope", env), :ok

      assert %{snapshot: %{"model" => "fixture-model-low", "antigravity_raw_network" => true}} =
               SessionPointers.get(id)

      assert_reply push(director, "peer_session_reset_request", peer), :ok
      assert_broadcast "reset_session", %{"agent_id" => ^id, "resume_snapshot" => snapshot}
      assert snapshot == Map.merge(cell, model)
    end

    test "an active grant's director resets its assignee through the operator gates" do
      %{
        socket: socket,
        requester: requester,
        requester_id: requester_id,
        target_id: target_id,
        work: work
      } =
        peer_reset_setup()

      @endpoint.subscribe("agents:lobby")
      @endpoint.subscribe("runner:#{@peer_reset_host}")
      work_id = work.work_id

      ref =
        push(
          socket,
          "peer_session_reset_request",
          peer_reset_payload(target_id, work, %{"reason" => "handoff written"})
        )

      assert_reply ref, :ok, %{request_id: request_id}

      assert_broadcast "session_reset_started", %{
        "agent_id" => ^target_id,
        "mode" => "new",
        "origin" => "director",
        "requested_by" => ^requester,
        "work_id" => ^work_id,
        "reason" => "handoff written",
        "previous_session_id" => "sess-prev",
        "request_id" => ^request_id
      }

      assert_broadcast "reset_session",
                       %{
                         "version" => "0",
                         "agent_id" => ^target_id,
                         "mode" => "new",
                         "request_id" => ^request_id,
                         "previous_session_id" => "sess-prev"
                       } = runner_payload

      refute Map.has_key?(runner_payload, "reason")

      assert %{origin: :director, requested_by: ^requester, work_id: ^work_id} =
               :sys.get_state(KaoiroServer.SessionResets).pending[target_id]

      assert %{transition_id: ^request_id, kind: :reset, phase: :announced} =
               PlannedDisconnects.get(target_id)

      assert [
               %{
                 kind: "session_reset_started",
                 trigger: nil,
                 details: %{
                   "origin" => "director",
                   "requested_by" => ^requester,
                   "work_id" => ^work_id
                 }
               }
             ] = SessionLifecycleEvents.list_for_agent(target_id)

      # The terminal result reaches the requester's own topic, with no
      # conversation between the two (none was opened in this test).
      :ok = KaoiroServer.SessionResets.resolve(target_id, request_id, false, "spawn_failed", nil)

      assert_push "peer_session_reset_result", %{
        "version" => "0",
        "request_id" => ^request_id,
        "agent_id" => ^target_id,
        "mode" => "new",
        "work_id" => ^work_id,
        "ok" => false,
        "reason" => "spawn_failed"
      }

      assert requester_id == requester["id"]
    end

    test "a connection without work_control is refused before any authority check" do
      %{socket: socket, target_id: target_id, work: work} = peer_reset_setup(join_params: %{})
      @endpoint.subscribe("agents:lobby")

      ref = push(socket, "peer_session_reset_request", peer_reset_payload(target_id, work))
      assert_peer_reset_error(ref, "work_control_unavailable")
      refute_peer_reset_side_effects(target_id)
    end

    test "authority failures collapse onto reset_not_authorized and leave the target untouched" do
      %{socket: socket, requester: requester, target_id: target_id, work: work} =
        peer_reset_setup()

      @endpoint.subscribe("agents:lobby")
      bystander_id = peer_reset_id("bystander")
      _bystander = seed_reset_agent(bystander_id)
      stranger = join_wrapper(peer_reset_id("stranger"), "default", %{"work_control" => "v1"})

      # a peer with work_control but no grant on this target
      ref = push(stranger, "peer_session_reset_request", peer_reset_payload(target_id, work))
      assert_peer_reset_error(ref, "reset_not_authorized")

      # the right director, the right grant, the wrong target
      ref = push(socket, "peer_session_reset_request", peer_reset_payload(bystander_id, work))
      assert_peer_reset_error(ref, "reset_not_authorized")

      # a stale epoch
      ref =
        push(
          socket,
          "peer_session_reset_request",
          peer_reset_payload(target_id, work, %{
            "expected_authority_epoch" => work.authority_epoch + 1
          })
        )

      assert_peer_reset_error(ref, "reset_not_authorized")

      # no grant named at all
      ref =
        push(socket, "peer_session_reset_request", %{
          "version" => "0",
          "agent_id" => target_id,
          "mode" => "new"
        })

      assert_peer_reset_error(ref, "reset_not_authorized")

      # the director targets itself through a grant it also holds as assignee
      self_grant = peer_reset_grant(requester, requester["id"])
      ref = push(socket, "envelope", reset_envelope(requester["id"], "idle", %{}))
      assert_reply ref, :ok
      on_exit(fn -> AgentStates.delete(requester["id"]) end)

      ref =
        push(
          socket,
          "peer_session_reset_request",
          peer_reset_payload(requester["id"], self_grant)
        )

      assert_peer_reset_error(ref, "reset_not_authorized")

      refute_peer_reset_side_effects(target_id)
      refute_peer_reset_side_effects(bystander_id)
      refute KaoiroServer.SessionResets.pending?(requester["id"])
    end

    test "a target in an open conversation with a third agent is refused; one with the requester is not" do
      %{socket: socket, requester_id: requester_id, target_id: target_id, work: work} =
        peer_reset_setup()

      @endpoint.subscribe("agents:lobby")
      third_id = peer_reset_id("third")
      third_cid = "peer-reset-third-#{System.unique_integer([:positive])}"
      own_cid = "peer-reset-own-#{System.unique_integer([:positive])}"

      ConversationStates.record_message(third_cid, third_id, target_id, "x", 1, false, true)
      ConversationStates.record_message(own_cid, requester_id, target_id, "x", 1, false, true)

      on_exit(fn ->
        for cid <- [third_cid, own_cid], do: ConversationStates.close_by_operator(cid)
      end)

      ref = push(socket, "peer_session_reset_request", peer_reset_payload(target_id, work))
      assert_peer_reset_error(ref, "agent_in_conversation")
      refute_peer_reset_side_effects(target_id)

      {:ok, _} = ConversationStates.close_by_operator(third_cid)

      ref = push(socket, "peer_session_reset_request", peer_reset_payload(target_id, work))
      assert_reply ref, :ok, %{request_id: _}

      assert_broadcast "session_reset_started", %{
        "agent_id" => ^target_id,
        "origin" => "director"
      }
    end

    test "the target's own gates keep their vocabulary" do
      @endpoint.subscribe("agents:lobby")

      %{socket: busy_socket, target_id: busy_id, work: busy_work} =
        peer_reset_setup(target: [state: "thinking"])

      ref =
        push(busy_socket, "peer_session_reset_request", peer_reset_payload(busy_id, busy_work))

      assert_peer_reset_error(ref, "agent_busy")
      refute_peer_reset_side_effects(busy_id)

      %{socket: cap_socket, target_id: cap_id, work: cap_work} =
        peer_reset_setup(
          target: [caps: %{"supports_session_reset" => false, "session_reset_modes" => []}]
        )

      ref = push(cap_socket, "peer_session_reset_request", peer_reset_payload(cap_id, cap_work))
      assert_peer_reset_error(ref, "unsupported_session_reset")
      refute_peer_reset_side_effects(cap_id)

      %{socket: pending_socket, target_id: pending_id, work: pending_work} = peer_reset_setup()

      first =
        push(
          pending_socket,
          "peer_session_reset_request",
          peer_reset_payload(pending_id, pending_work)
        )

      assert_reply first, :ok, %{request_id: _}

      second =
        push(
          pending_socket,
          "peer_session_reset_request",
          peer_reset_payload(pending_id, pending_work, %{"mode" => "clear"})
        )

      assert_peer_reset_error(second, "session_reset_pending")

      %{socket: ghost_socket, requester: ghost_requester} = peer_reset_setup()
      ghost_id = peer_reset_id("ghost")
      ghost_work = peer_reset_grant(ghost_requester, ghost_id)

      ref =
        push(ghost_socket, "peer_session_reset_request", peer_reset_payload(ghost_id, ghost_work))

      assert_peer_reset_error(ref, "unknown_agent")

      ref =
        push(
          ghost_socket,
          "peer_session_reset_request",
          peer_reset_payload("not an agent id!", ghost_work)
        )

      assert_peer_reset_error(ref, "unknown_agent")

      ref =
        push(
          ghost_socket,
          "peer_session_reset_request",
          peer_reset_payload(ghost_id, ghost_work, %{"mode" => "reboot"})
        )

      assert_peer_reset_error(ref, "unsupported_session_reset")
    end

    test "wrapper-produced session_reset_started is dropped at ingress" do
      agent_id = peer_reset_id("forger")
      socket = join_wrapper(agent_id)

      ref =
        push(socket, "session_lifecycle", %{
          "version" => "0",
          "kind" => "session_reset_started",
          "at" => "2026-10-17T00:00:00Z",
          "details" => %{"origin" => "operator"}
        })

      assert_reply ref, :ok
      assert SessionLifecycleEvents.list_for_agent(agent_id) == []

      ref =
        push(socket, "session_lifecycle", %{
          "version" => "0",
          "kind" => "compacting",
          "at" => "2026-10-17T00:00:01Z"
        })

      assert_reply ref, :ok
      assert [%{kind: "compacting"}] = SessionLifecycleEvents.list_for_agent(agent_id)
    end
  end

  describe "session_reset_request (ADR-0043 self-initiated reset)" do
    defp reset_envelope(agent_id, state, caps) do
      default_caps = %{
        "supports_session_reset" => true,
        "session_reset_modes" => ["new", "clear"]
      }

      envelope(agent_id, state)
      |> Map.put("session_id", "sess-prev")
      |> Map.put("ext", %{"session_capabilities" => Map.merge(default_caps, caps)})
    end

    defp seed_reset_agent(agent_id, opts \\ []) do
      socket = join_wrapper(agent_id)
      state = Keyword.get(opts, :state, "idle")
      caps = Keyword.get(opts, :caps, %{})

      on_exit(fn ->
        AgentStates.delete(agent_id)
        KaoiroServer.SessionResets.delete(agent_id)
      end)

      ref = push(socket, "envelope", reset_envelope(agent_id, state, caps))
      assert_reply ref, :ok
      socket
    end

    test "agent_self は capability と atomic gate を通って started / runner flow に合流する" do
      agent_id = "self-reset.happy"
      socket = seed_reset_agent(agent_id)
      @endpoint.subscribe("agents:lobby")
      @endpoint.subscribe("runner:self-reset")

      ref =
        push(socket, "session_reset_request", %{
          "mode" => "new",
          "reason" => "context を外部化済み"
        })

      assert_reply ref, :ok, %{request_id: reply_request_id}

      assert_broadcast "session_reset_started",
                       %{
                         "agent_id" => ^agent_id,
                         "mode" => "new",
                         "origin" => "agent_self",
                         "reason" => "context を外部化済み",
                         "previous_session_id" => "sess-prev",
                         "request_id" => request_id
                       }

      assert reply_request_id == request_id

      assert_broadcast "reset_session",
                       %{
                         "version" => "0",
                         "agent_id" => ^agent_id,
                         "mode" => "new",
                         "request_id" => ^request_id,
                         "previous_session_id" => "sess-prev"
                       } = runner_payload

      refute Map.has_key?(runner_payload, "reason")
      assert %{origin: :agent_self} = :sys.get_state(KaoiroServer.SessionResets).pending[agent_id]

      assert %{transition_id: ^request_id, kind: :reset, phase: :announced} =
               PlannedDisconnects.get(agent_id)

      # ADR-0055 phase-33 Stage B; origin attribution since issue #677.
      assert [
               %{
                 kind: "session_reset_started",
                 trigger: nil,
                 details: %{"origin" => "agent_self"}
               }
             ] =
               SessionLifecycleEvents.list_for_agent(agent_id)
    end

    test "busy agent の self request は agent_busy で拒否する" do
      socket = seed_reset_agent("self-reset.busy", state: "thinking")

      ref = push(socket, "session_reset_request", %{"mode" => "clear"})
      assert_session_reset_request_error(ref, "agent_busy")
      refute_broadcast "session_reset_started", _
    end

    test "self reset sees the ready state sent immediately before it on the same channel" do
      agent_id = "self-reset.ready-before-request"
      socket = seed_reset_agent(agent_id, state: "tool_running")

      busy_ref = push(socket, "session_reset_request", %{"mode" => "clear"})
      assert_session_reset_request_error(busy_ref, "agent_busy")

      state_ref = push(socket, "envelope", reset_envelope(agent_id, "waiting_input", %{}))
      reset_ref = push(socket, "session_reset_request", %{"mode" => "clear"})

      assert_reply state_ref, :ok
      assert_reply reset_ref, :ok, %{request_id: request_id}
      assert is_binary(request_id)
      assert AgentStates.snapshot()[agent_id]["state"] == "waiting_input"
    end

    test "reset capability 未 advertise は unsupported_session_reset で拒否する" do
      socket =
        seed_reset_agent("self-reset.no-cap",
          caps: %{"supports_session_reset" => false, "session_reset_modes" => []}
        )

      ref = push(socket, "session_reset_request", %{"mode" => "new"})
      assert_session_reset_request_error(ref, "unsupported_session_reset")
      refute_broadcast "session_reset_started", _
    end

    test "pending 中の self request は session_reset_pending で拒否する" do
      socket = seed_reset_agent("self-reset.pending")

      first = push(socket, "session_reset_request", %{"mode" => "new"})
      assert_reply first, :ok

      second = push(socket, "session_reset_request", %{"mode" => "clear"})
      assert_session_reset_request_error(second, "session_reset_pending")
    end

    test "別 lifecycle の planned intent と競合した self reset は lock を残さない" do
      agent_id = "self-reset.planned-conflict"
      socket = seed_reset_agent(agent_id)
      assert :ok = PlannedDisconnects.begin(agent_id, "switch-won", :switch_session)
      @endpoint.subscribe("runner:self-reset")

      ref = push(socket, "session_reset_request", %{"mode" => "new"})
      assert_session_reset_request_error(ref, "agent_busy")
      refute KaoiroServer.SessionResets.pending?(agent_id)
      refute_broadcast "reset_session", _
      assert %{transition_id: "switch-won"} = PlannedDisconnects.get(agent_id)
    end

    # Corresponds to the `session_reset_request` with-chain: mode and reason
    # validation, envelope/capability lookup, state/acquisition, and planned
    # reset contention are covered by this test and the four rejection tests
    # above. Each must stay in the transport's four-value reply vocabulary.
    test "malformed reset requests normalize to the supported reply vocabulary" do
      socket = seed_reset_agent("self-reset.reason")

      invalid = push(socket, "session_reset_request", %{"mode" => "new", "reason" => 42})
      assert_session_reset_request_error(invalid, "unsupported_session_reset")

      too_large =
        push(socket, "session_reset_request", %{
          "mode" => "new",
          "reason" => String.duplicate("x", 65_537)
        })

      assert_session_reset_request_error(too_large, "unsupported_session_reset")

      invalid_mode = push(socket, "session_reset_request", %{"mode" => "restart"})
      assert_session_reset_request_error(invalid_mode, "unsupported_session_reset")

      refute_broadcast "session_reset_started", _
    end

    test "all session_reset_request rejection reasons normalize into transport vocabulary" do
      # `handle_wrapper_in/3`'s with-chain can return validation errors from
      # fetch_reset_mode/fetch_reset_reason, capability errors from
      # fetch_reset_envelope/require_reset_capability, and busy/pending errors
      # from fetch_kaoiro_state, SessionResets, or begin_planned_reset.
      source_errors = [
        {:invalid_mode, "unsupported_session_reset"},
        {{:invalid_value, "reason"}, "unsupported_session_reset"},
        {:unsupported_session_reset, "unsupported_session_reset"},
        {:agent_busy, "agent_busy"},
        {:session_reset_pending, "session_reset_pending"},
        {:runner_unavailable, "runner_unavailable"},
        {:future_reset_backend_reason, "agent_busy"}
      ]

      for {source_error, expected} <- source_errors do
        actual = WrapperChannel.reset_request_reason(source_error)
        assert actual == expected
        assert MapSet.member?(session_reset_request_reply_reasons(), actual)
      end
    end
  end

  describe "切断時の disconnected 導出" do
    test "disconnect uses the recorded launch ID without sharing it in the peer directory" do
      @endpoint.subscribe("agents:lobby")
      peer = join_wrapper("test.disconnect-observer")

      for {recorded, reported} <- [
            {"sample-engine", "display-label"},
            {"sample-engine", nil},
            {nil, "display-label"}
          ] do
        id = "test.disconnect-#{System.unique_integer([:positive])}"

        if recorded do
          SessionPointers.record(id, nil, "/launch", recorded)
          assert %{engine: ^recorded} = SessionPointers.get(id)
        end

        socket = join_wrapper(id)
        ext = if reported, do: %{"engine" => reported}, else: %{}
        message = envelope(id, "idle") |> Map.merge(%{"session_id" => "session-a", "ext" => ext})
        assert_reply push(socket, "envelope", message), :ok
        Process.unlink(socket.channel_pid)
        :ok = close(socket)

        assert_broadcast "envelope", %{
          "agent_id" => ^id,
          "state" => "disconnected",
          "session_id" => "session-a",
          "ext" => wire
        }

        assert wire["disconnect"] == %{"origin" => "unplanned", "reason" => "socket_lost"}

        if recorded,
          do: assert(wire["engine"] == recorded),
          else: refute(Map.has_key?(wire, "engine"))

        assert_reply push(peer, "directory_request", %{}), :ok, %{"agents" => agents}
        assert %{"state" => "disconnected"} = row = Enum.find(agents, &(&1["agent_id"] == id))
        refute Map.has_key?(row, "engine")
      end
    end

    test "channel 終了で disconnected を broadcast し snapshot を更新する" do
      agent_id = "test.disc-1"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      ref = push(socket, "envelope", envelope(agent_id, "thinking"))
      assert_reply ref, :ok

      Process.unlink(socket.channel_pid)
      :ok = close(socket)

      assert_broadcast "envelope", %{
        "agent_id" => ^agent_id,
        "state" => "disconnected"
      }

      assert AgentStates.snapshot()[agent_id]["state"] == "disconnected"
    end

    test "state envelope 前に切断しても wrapper build identity を消去する" do
      agent_id = "test.disc-wrapper-build"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      info = %{
        "version" => "0",
        "build_revision" => "0123456789012345678901234567890123456789",
        "build_dirty" => false,
        "build_version" => "2026.9.0",
        "build_channel" => "dev"
      }

      ref = push(socket, "wrapper_build_info", info)
      assert_reply ref, :ok
      assert WrapperBuildInfos.snapshot()[agent_id]

      Process.unlink(socket.channel_pid)
      :ok = close(socket)

      assert_broadcast "wrapper_build_info", %{
        "agent_id" => ^agent_id,
        "cleared" => true
      }

      refute Map.has_key?(WrapperBuildInfos.snapshot(), agent_id)
    end

    # issue #170, ADR-0048 F1: 親エージェントの切断でその task を破棄する。
    # AgentStates.disconnect/3 の owner-check 成功に相乗りするので、この
    # テストで「切断で消える」ことと「切断していないと消えない」ことの両方
    # を確認する。
    test "channel 終了で紐づく task を TaskStates から破棄する (ADR-0048 F1)" do
      agent_id = "test.disc-task-1"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      # AgentStates.disconnect/3 の owner-check が成立するには、この
      # channel_pid が先に AgentStates の latest slot を確立している必要
      # がある(実際の wrapper は task_* SDK メッセージが届く頃には既に
      # state_change を送っている — session_init が task_started より
      # 必ず先行するため)。state_change 無しの task のみの接続は非現実的
      # なシナリオであり、その場合は AgentStates.disconnect が :noop を
      # 返して disconnected broadcast 自体が飛ばない(このテストの対象外)。
      state_ref = push(socket, "envelope", envelope(agent_id, "tool_running"))
      assert_reply state_ref, :ok
      assert_broadcast "envelope", %{"state" => "tool_running"}

      ref =
        push(socket, "envelope", %{
          "version" => "0",
          "agent_id" => agent_id,
          "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
          "ts" => "2026-08-09T00:00:00Z",
          "type" => "task",
          "state" => "idle",
          "payload" => %{
            "kind" => "started",
            "agent_id" => agent_id,
            "task_id" => "t1",
            "task_type" => "local_agent",
            "status" => "running"
          },
          "ext" => %{}
        })

      assert_reply ref, :ok
      # M1 fix-round: TaskStates is now keyed agent_id => %{task_id =>
      # envelope}.
      assert Map.has_key?(TaskStates.snapshot(), agent_id)

      Process.unlink(socket.channel_pid)
      :ok = close(socket)

      # terminate/2 is asynchronous relative to close/1 returning; the
      # disconnected broadcast (emitted AFTER TaskStates.discard_for_agent
      # in the source, M3 fix-round — discard now precedes broadcast) is
      # the synchronization point the sibling test above also relies on —
      # without it this assertion can race ahead of terminate/2 actually
      # running.
      assert_broadcast "envelope", %{
        "agent_id" => ^agent_id,
        "state" => "disconnected"
      }

      refute Map.has_key?(TaskStates.snapshot(), agent_id)
    end

    # S2 round-3 fix (2026-08-09, ふじ round 3): 上のテストは discard →
    # broadcast の両方が「いずれ」起きることは固定していたが、broadcast
    # が discard の"後"であることそのものは、broadcast を同期点に使う
    # 構造上、区別できていなかった(broadcast が先に発火する旧順序へ
    # 戻しても、タイミング次第でこのテストは green のままになりうる)。
    # agents_channel_test.exs 側にあった交差テストも手動 sequencing で
    # terminate/2 を一切通らず、同じ理由で旧順序判別に使えなかった
    # (こはく round3 指摘)。ふじの案どおり、TaskStates を :sys.suspend
    # して discard_for_agent の GenServer.call を止め、その間
    # broadcast が届かないこと・resume 後に届くことを実際の
    # terminate/2 経由で決定的に固定する。
    test "channel 終了時、TaskStates の discard 完了まで disconnected broadcast は届かない (S2 round-3 fix)" do
      agent_id = "test.disc-task-order-1"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      state_ref = push(socket, "envelope", envelope(agent_id, "tool_running"))
      assert_reply state_ref, :ok
      assert_broadcast "envelope", %{"state" => "tool_running"}

      task_ref =
        push(socket, "envelope", %{
          "version" => "0",
          "agent_id" => agent_id,
          "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
          "ts" => "2026-08-09T00:00:00Z",
          "type" => "task",
          "state" => "idle",
          "payload" => %{
            "kind" => "started",
            "agent_id" => agent_id,
            "task_id" => "t1",
            "task_type" => "local_agent",
            "status" => "running"
          },
          "ext" => %{}
        })

      assert_reply task_ref, :ok
      assert Map.has_key?(TaskStates.snapshot(), agent_id)

      :sys.suspend(TaskStates)
      on_exit(fn -> :sys.resume(TaskStates) end)

      Process.unlink(socket.channel_pid)

      # `Phoenix.Channel.Server.close/2` (what `close/1` calls) is
      # SYNCHRONOUS: it monitors the channel pid and blocks the caller
      # until it actually exits — i.e. until `terminate/2` has fully
      # RUN, not merely started. Calling it inline here would block this
      # test process too (TaskStates is suspended, so terminate/2's
      # discard call cannot return), leaving no way to observe the
      # intermediate "discard in flight, not yet broadcast" state from
      # the SAME process. Run it in a separate task instead, so this
      # test process stays free to inspect its own "agents:lobby"
      # subscription while that task blocks.
      close_task = Task.async(fn -> close(socket) end)

      # nit (2026-08-09, ふじ round 4): wait for terminate/2 to have
      # actually reached (and returned from) AgentStates.disconnect/3 —
      # the call immediately BEFORE the suspended TaskStates.discard_for_agent
      # in the source — before asserting the broadcast's absence below.
      # Without this barrier, a slow scheduler could delay dispatching
      # close_task long enough that the whole refute_broadcast window
      # elapses before terminate/2 even starts running, making the
      # refute pass for the wrong reason (nothing ran yet) instead of
      # the intended one (discard is genuinely blocking broadcast).
      :ok =
        wait_until(fn ->
          match?(%{"state" => "disconnected"}, AgentStates.snapshot()[agent_id])
        end)

      # terminate/2 is now stuck inside TaskStates.discard_for_agent's
      # GenServer.call (TaskStates cannot reply while suspended) — under
      # the CURRENT source order (discard before broadcast) the
      # broadcast below has therefore not run yet either. If the source
      # were reordered back to broadcast-before-discard, the broadcast
      # would have already fired by now (it does not depend on
      # TaskStates at all) and this refute would fail.
      refute_broadcast "envelope", %{"agent_id" => ^agent_id, "state" => "disconnected"}, 300

      :sys.resume(TaskStates)

      assert_broadcast "envelope", %{
        "agent_id" => ^agent_id,
        "state" => "disconnected"
      }

      refute Map.has_key?(TaskStates.snapshot(), agent_id)
      # Confirm the channel process itself actually finished terminating
      # (the close task's own blocking wait completed).
      assert :ok = Task.await(close_task)
    end

    # M3 round2 must-fix (2026-08-09, ふじ round 2): 上のテストは正常系
    # (切断で消える) だけを固定していた。「stale terminate は新 owner の
    # task を破棄しない」は従来 AgentStates.disconnect/3 の owner-check
    # という構造的な議論(terminate/2 の :noop 分岐は discard_for_agent
    # を一切呼ばない、というコード読解)にしか依拠しておらず、実際に
    # task を seed した regression が無かった。
    test "stale terminate (再接続で owner を失った側) は新 owner の task を破棄しない (M3 round2 fix-round)" do
      agent_id = "test.disc-task-stale-1"
      @endpoint.subscribe("agents:lobby")
      socket = join_wrapper(agent_id)

      state_ref = push(socket, "envelope", envelope(agent_id, "tool_running"))
      assert_reply state_ref, :ok
      assert_broadcast "envelope", %{"state" => "tool_running"}

      task_envelope = %{
        "version" => "0",
        "agent_id" => agent_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-08-09T00:00:00Z",
        "type" => "task",
        "state" => "idle",
        "payload" => %{
          "kind" => "started",
          "agent_id" => agent_id,
          "task_id" => "t-new-owner",
          "task_type" => "local_agent",
          "status" => "running"
        },
        "ext" => %{}
      }

      # 再接続相当: 別 pid が AgentStates の entry を持ち直す。以後この
      # socket の terminate は AgentStates.disconnect/3 の owner-check で
      # :noop になり (terminate/2 参照)、discard_for_agent は呼ばれない
      # — その後、新 owner の下で started した task が「消えてはならない」
      # 対象。
      other_owner = spawn(fn -> Process.sleep(:infinity) end)
      :ok = AgentStates.put(envelope(agent_id, "idle"), owner: other_owner)
      :ok = TaskStates.put(task_envelope)

      assert Map.has_key?(TaskStates.snapshot(), agent_id)

      # close/1 は terminate/2 の完了と同期しない (直前のテストのコメント
      # 参照)。このシナリオは :noop 分岐で broadcast も飛ばないため
      # assert_broadcast を同期点に使えず、channel process の実終了を
      # monitor で直接待つ。
      down_ref = Process.monitor(socket.channel_pid)
      Process.unlink(socket.channel_pid)
      :ok = close(socket)

      assert_receive {:DOWN, ^down_ref, :process, _pid, _reason},
                     TestTimeouts.out_of_band()

      assert %{^agent_id => %{"t-new-owner" => ^task_envelope}} =
               TaskStates.snapshot()

      on_exit(fn ->
        Process.exit(other_owner, :kill)
        TaskStates.discard_for_agent(agent_id)
      end)
    end
  end

  # ADR-0051 D2 / D3-3. Covers the plan's failure-matrix rows that live on
  # the wire: (a) mid-replay disconnect, (b) replay_id consistency + CAS,
  # (c) no wasted replay on reconnect, (d) fresh-session empty replay,
  # (e) a cleared IA must not come back through `replay_ia`, (g) server-
  # synthesized notices, and (k) a corrupt sidecar row must not abort the
  # rest of the replay.
  describe "hydration handshake と replay_ia (ADR-0051 D2/D3-3)" do
    alias KaoiroServer.ClearWatermarks

    setup do
      # ChannelCase links the channel process to the test process, so a
      # `close/1` exit has to be trapped rather than killing the test.
      Process.flag(:trap_exit, true)
      :ok
    end

    defp replay_ia_envelope(from_id, to_id, turn) do
      %{
        "version" => "0",
        "agent_id" => from_id,
        "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
        "ts" => "2026-08-08T00:00:00Z",
        "seq" => turn,
        "type" => "inter_agent_message",
        "state" => "idle",
        "payload" => %{
          "to" => to_id,
          "conversation_id" => "cid-replay-#{from_id}",
          "turn_number" => turn,
          "kind" => "inform",
          "body" => "restored",
          "meta" => %{"done" => false, "propose_next" => ""},
          "owner" => %{"kind" => "user", "id" => "operator"}
        },
        "ext" => %{}
      }
    end

    defp seed_entry(socket, agent_id) do
      ref = push(socket, "envelope", envelope(agent_id, "idle"))
      assert_reply ref, :ok
    end

    test "(b) 初回 join は replay_required: true と server 採番 replay_id を返す" do
      agent_id = "test.hydr-first"
      on_exit(fn -> AgentStates.delete(agent_id) end)

      {reply, _socket} = join_wrapper_with_reply(agent_id)

      assert %{"hydration" => %{"replay_required" => true, "replay_id" => replay_id}} = reply
      assert is_binary(replay_id) and replay_id != ""
    end

    test "(c) complete 済みの agent への再接続は replay_required: false" do
      agent_id = "test.hydr-reconnect"
      on_exit(fn -> AgentStates.delete(agent_id) end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => replay_id}} = reply
      seed_entry(socket, agent_id)
      assert_reply push(socket, "history_replay_complete", %{"replay_id" => replay_id}), :ok
      :ok = close(socket)

      {reply2, _socket2} = join_wrapper_with_reply(agent_id)
      assert %{"hydration" => %{"replay_required" => false}} = reply2
      refute Map.has_key?(reply2["hydration"], "replay_id")
    end

    test "(a) replay 途中で切断すると次の join で別 id の replay を再要求する" do
      agent_id = "test.hydr-partial"
      on_exit(fn -> AgentStates.delete(agent_id) end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => first_id}} = reply
      seed_entry(socket, agent_id)
      # reset だけ届いて complete 前に落ちる = partial replay。
      assert_reply push(socket, "history_reset", %{"replay_id" => first_id}), :ok
      :ok = close(socket)

      {reply2, _socket2} = join_wrapper_with_reply(agent_id)
      assert %{"hydration" => %{"replay_required" => true, "replay_id" => second_id}} = reply2
      assert second_id != first_id
    end

    # ふじ 30-10 should S2: 上の (a) は「再要求される」までしか pin して
    # いなかった。落ちた attempt が pane に残した部分復元が、次の attempt の
    # reset で消えて全量に置き換わるところまでが (a) の主張。
    test "(a) partial replay の残渣は次 attempt の full replay で置換される" do
      agent_id = "test.hydr-partial-replace"
      peer_id = "test.hydr-partial-replace-peer"

      on_exit(fn ->
        AgentStates.delete(agent_id)
        AgentStates.delete(peer_id)
      end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => first_id}} = reply
      seed_entry(socket, agent_id)

      # 1 巡目: reset は届き、2 行のうち 1 行だけ復元したところで切断。
      assert_reply push(socket, "history_reset", %{"replay_id" => first_id}), :ok
      first_row = replay_ia_envelope(peer_id, agent_id, 1)

      assert_reply push(socket, "replay_ia", %{
                     "replay_id" => first_id,
                     "items" => [%{"envelope" => first_row, "ingress_stamp" => [3000, 0]}]
                   }),
                   :ok

      assert [{{3000, 0}, ^first_row}] = AgentStates.ia_projection()[agent_id]
      :ok = close(socket)

      # 2 巡目: 別 id での reset が残渣を消す (append ではなく overwrite)。
      {reply2, socket2} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_required" => true, "replay_id" => second_id}} = reply2
      assert second_id != first_id
      seed_entry(socket2, agent_id)

      assert_reply push(socket2, "history_reset", %{"replay_id" => second_id}), :ok
      refute Map.has_key?(AgentStates.ia_projection(), agent_id)

      second_row = replay_ia_envelope(peer_id, agent_id, 2)

      assert_reply push(socket2, "replay_ia", %{
                     "replay_id" => second_id,
                     "items" => [
                       %{"envelope" => first_row, "ingress_stamp" => [3000, 0]},
                       %{"envelope" => second_row, "ingress_stamp" => [3001, 0]}
                     ]
                   }),
                   :ok

      assert_reply push(socket2, "history_replay_complete", %{"replay_id" => second_id}), :ok

      # 重複なしの全量 (部分復元と同じ stamp は upsert で 1 行のまま)。
      assert Enum.map(AgentStates.ia_projection()[agent_id], fn {stamp, _} -> stamp end) ==
               [{3000, 0}, {3001, 0}]

      :ok = close(socket2)
      {reply3, _socket3} = join_wrapper_with_reply(agent_id)
      assert %{"hydration" => %{"replay_required" => false}} = reply3
    end

    test "(b) 別 attempt の replay_id での complete は hydrated にしない (CAS)" do
      agent_id = "test.hydr-cas"
      on_exit(fn -> AgentStates.delete(agent_id) end)

      {_reply, socket} = join_wrapper_with_reply(agent_id)
      seed_entry(socket, agent_id)

      # 対応しない complete は ack されるが CAS で無視される。
      assert_reply push(socket, "history_replay_complete", %{"replay_id" => "hydr-bogus"}), :ok
      :ok = close(socket)

      {reply2, _socket2} = join_wrapper_with_reply(agent_id)
      assert %{"hydration" => %{"replay_required" => true}} = reply2
    end

    test "(d) fresh session の空 replay (reset → 即 complete) で hydrated になる" do
      agent_id = "test.hydr-fresh"
      on_exit(fn -> AgentStates.delete(agent_id) end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => replay_id}} = reply
      seed_entry(socket, agent_id)

      assert_reply push(socket, "history_reset", %{"replay_id" => replay_id}), :ok
      assert_reply push(socket, "history_replay_complete", %{"replay_id" => replay_id}), :ok
      :ok = close(socket)

      {reply2, _socket2} = join_wrapper_with_reply(agent_id)
      assert %{"hydration" => %{"replay_required" => false}} = reply2
    end

    test "replay_ia は自 pane へ upsert するだけで peer へ再配送しない" do
      agent_id = "test.hydr-replay-pane"
      peer_id = "test.hydr-replay-peer"

      on_exit(fn ->
        AgentStates.delete(agent_id)
        AgentStates.delete(peer_id)
      end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => replay_id}} = reply
      seed_entry(socket, agent_id)

      @endpoint.subscribe("wrapper:" <> peer_id)

      # 受信側 pane の復元: envelope の agent_id は peer (自分ではない)。
      ia = replay_ia_envelope(peer_id, agent_id, 1)

      ref =
        push(socket, "replay_ia", %{
          "replay_id" => replay_id,
          "items" => [%{"envelope" => ia, "ingress_stamp" => [1000, 0]}]
        })

      assert_reply ref, :ok
      assert [{{1000, 0}, ^ia}] = AgentStates.ia_projection()[agent_id]
      # (f) pane 独立: peer は offline (join すらしていない) が、この
      # wrapper の pane は自分の sidecar だけで戻る。peer の pane は
      # peer 自身が replay するまで空のまま。
      refute Map.has_key?(AgentStates.ia_projection(), peer_id)
      # 会話の再実行が起きていないこと: peer へ push されない。
      refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^peer_id}, 100
    end

    # ふじ 30-10 must-fix M2: 復元行は pane を名乗る専用 event で流す。
    # 通常の `envelope` だと client 側が agent_id ∪ payload.to へ広げるため、
    # 復元中の pane ではない peer の pane にも入ってしまう (F5 後の表示と
    # 不一致、own-pane 境界の破れ)。pane は channel assign 由来で、wrapper の
    # payload には決めさせない。
    test "replay_ia は復元行を pane 指定の history_replay_envelope で流す" do
      agent_id = "test.hydr-replay-lobby"
      peer_id = "test.hydr-replay-lobby-peer"

      on_exit(fn ->
        AgentStates.delete(agent_id)
        AgentStates.delete(peer_id)
      end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => replay_id}} = reply
      seed_entry(socket, agent_id)

      @endpoint.subscribe("agents:lobby")

      restored = replay_ia_envelope(peer_id, agent_id, 1)
      hidden = replay_ia_envelope(peer_id, agent_id, 2)

      ref =
        push(socket, "replay_ia", %{
          "replay_id" => replay_id,
          "items" => [
            %{"envelope" => restored, "ingress_stamp" => [2000, 0]},
            # stamp が壊れている行は投影にも lobby にも出ない。
            %{"envelope" => hidden, "ingress_stamp" => "bad"}
          ]
        })

      assert_reply ref, :ok

      assert_broadcast "history_replay_envelope", %{
        "pane_agent_id" => ^agent_id,
        "envelope" => ^restored
      }

      # pane を持たない汎用 envelope では絶対に出さない (fan-out 経路の封鎖)。
      refute_broadcast "envelope", ^restored
      refute_broadcast "history_replay_envelope", %{"envelope" => ^hidden}
    end

    test "replay_ia の pane は payload ではなく channel assign が決める" do
      agent_id = "test.hydr-replay-pane-src"
      peer_id = "test.hydr-replay-pane-src-peer"

      on_exit(fn ->
        AgentStates.delete(agent_id)
        AgentStates.delete(peer_id)
      end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => replay_id}} = reply
      seed_entry(socket, agent_id)

      @endpoint.subscribe("agents:lobby")

      # payload.to は peer を指しているが、pane は replay 中の wrapper のもの。
      restored = replay_ia_envelope(peer_id, agent_id, 1)

      ref =
        push(socket, "replay_ia", %{
          "replay_id" => replay_id,
          "items" => [%{"envelope" => restored, "ingress_stamp" => [2100, 0]}]
        })

      assert_reply ref, :ok
      assert_broadcast "history_replay_envelope", %{"pane_agent_id" => broadcast_pane}
      assert broadcast_pane == agent_id
      refute broadcast_pane == peer_id
    end

    test "(k) stamp 欠落 / 壊れた行は skip され、残りの replay は継続する" do
      agent_id = "test.hydr-replay-corrupt"
      peer_id = "test.hydr-replay-corrupt-peer"

      on_exit(fn ->
        AgentStates.delete(agent_id)
        AgentStates.delete(peer_id)
      end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => replay_id}} = reply
      seed_entry(socket, agent_id)

      good = replay_ia_envelope(peer_id, agent_id, 2)

      items = [
        # stamp 欠落 (legacy 行) — fail-closed で破棄。
        %{"envelope" => replay_ia_envelope(peer_id, agent_id, 1)},
        # stamp が壊れている。
        %{"envelope" => replay_ia_envelope(peer_id, agent_id, 3), "ingress_stamp" => "1000-0"},
        # envelope が inter_agent_message ではない。
        %{"envelope" => envelope(peer_id, "idle"), "ingress_stamp" => [1001, 0]},
        # payload が構造不正。
        %{
          "envelope" =>
            put_in(replay_ia_envelope(peer_id, agent_id, 4), ["payload", "kind"], "nope"),
          "ingress_stamp" => [1002, 0]
        },
        # 行そのものが object ですらない。
        "garbage",
        %{"envelope" => good, "ingress_stamp" => [1003, 0]}
      ]

      assert_reply push(socket, "replay_ia", %{"replay_id" => replay_id, "items" => items}), :ok
      assert [{{1003, 0}, ^good}] = AgentStates.ia_projection()[agent_id]
    end

    test "(e) clear watermark 以前の stamp は replay で復活しない" do
      agent_id = "test.hydr-replay-cleared"
      peer_id = "test.hydr-replay-cleared-peer"

      on_exit(fn ->
        AgentStates.delete(agent_id)
        AgentStates.delete(peer_id)
        ClearWatermarks.delete(agent_id)
      end)

      :ok = ClearWatermarks.record(agent_id, {5000, 0}, "2026-08-08T00:00:00Z")

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => replay_id}} = reply
      seed_entry(socket, agent_id)

      hidden = replay_ia_envelope(peer_id, agent_id, 1)
      visible = replay_ia_envelope(peer_id, agent_id, 2)

      ref =
        push(socket, "replay_ia", %{
          "replay_id" => replay_id,
          "items" => [
            %{"envelope" => hidden, "ingress_stamp" => [4999, 0]},
            # 境界と同値も hidden (`<=` cutoff)。
            %{"envelope" => hidden, "ingress_stamp" => [5000, 0]},
            %{"envelope" => visible, "ingress_stamp" => [5001, 0]}
          ]
        })

      assert_reply ref, :ok
      assert [{{5001, 0}, ^visible}] = AgentStates.ia_projection()[agent_id]
    end

    test "進行中でない replay_id の replay_ia は stale_replay で拒否" do
      agent_id = "test.hydr-replay-stale"
      peer_id = "test.hydr-replay-stale-peer"

      on_exit(fn ->
        AgentStates.delete(agent_id)
        AgentStates.delete(peer_id)
      end)

      {reply, socket} = join_wrapper_with_reply(agent_id)
      %{"hydration" => %{"replay_id" => replay_id}} = reply
      seed_entry(socket, agent_id)
      assert_reply push(socket, "history_replay_complete", %{"replay_id" => replay_id}), :ok

      ref =
        push(socket, "replay_ia", %{
          "replay_id" => replay_id,
          "items" => [
            %{
              "envelope" => replay_ia_envelope(peer_id, agent_id, 1),
              "ingress_stamp" => [9000, 0]
            }
          ]
        })

      assert_reply ref, :error, %{reason: "stale_replay"}
      refute Map.has_key?(AgentStates.ia_projection(), agent_id)
    end

    test "(g) server 合成 IA は recipient pane のみ、同一 conversation で複数回共存する" do
      speaker = "test.hydr-synth-speaker"
      recipient = "test.hydr-synth-recipient"
      cid = "cnv-synth-#{System.unique_integer([:positive])}"

      on_exit(fn ->
        AgentStates.delete(speaker)
        AgentStates.delete(recipient)
      end)

      recipient_socket = join_wrapper(recipient)
      seed_entry(recipient_socket, recipient)

      # 同一 conversation で 2 回 disconnect notice を発生させる。合成通知は
      # 常に turn_number=0 なので、identity が conversation_id|turn_number
      # だった頃はここで衝突して 1 件に潰れていた (ADR-0051 D3-1)。
      for turn <- 1..2 do
        speaker_socket = join_wrapper(speaker)
        seed_entry(speaker_socket, speaker)

        ia = %{
          "version" => "0",
          "agent_id" => speaker,
          "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
          "ts" => "2026-08-08T00:00:0#{turn}Z",
          "seq" => turn,
          "type" => "inter_agent_message",
          "state" => "idle",
          "payload" => %{
            "to" => recipient,
            "conversation_id" => cid,
            "turn_number" => turn,
            "kind" => "inform",
            "body" => "hi #{turn}",
            "meta" => %{"done" => false, "propose_next" => ""},
            "owner" => %{"kind" => "user", "id" => "operator"},
            "new_conversation" => true
          },
          "ext" => %{}
        }

        assert_reply push(speaker_socket, "envelope", ia), :ok, _
        :ok = close(speaker_socket)
        AgentStates.delete(speaker)
      end

      entries = AgentStates.ia_projection()[recipient]

      notices =
        for {stamp, env} <- entries,
            env["agent_id"] == "server",
            do: {stamp, get_in(env, ["payload", "error", "code"])}

      assert [{first, "disconnected"}, {second, "disconnected"}] = notices
      assert first < second
      # 送信側 pane は存在しない: server 合成は recipient pane のみ。
      refute Map.has_key?(AgentStates.ia_projection(), "server")
    end
  end

  defp fuji_control do
    %{
      "revision" => 0,
      "requested" => %{"sandbox" => "read-only", "network_access" => false},
      "status" => "pending",
      "constraints" => %{"approval" => "never", "enforcement" => "os"}
    }
  end

  defp fuji_observation(revision, requested) do
    %{
      "revision" => revision,
      "requested" => requested,
      "execution_id" => "exec-1",
      "session_id" => "seed-session",
      "turn_id" => "turn-1",
      "network_access" => requested["network_access"],
      "permission" => %{
        "sandbox" => requested["sandbox"],
        "approval" => "never",
        "enforcement" => "os"
      }
    }
  end

  defp fuji_accepted(agent_id) do
    ps = KaoiroServer.PermissionSettings
    ps.record_observation(agent_id, "codex", fuji_control())
    ps.get(agent_id)

    {:ok, rev, pair} =
      ps.submit_request(
        agent_id,
        "codex",
        %{sandbox: "workspace-write", network_access: true},
        %{kind: "user", id: "u1"},
        "2026-09-06T00:00:00Z"
      )

    {rev, %{"sandbox" => pair.sandbox, "network_access" => pair.network_access}}
  end

  @tag :fuji
  test "fuji observed permission survives pending model in SessionPointers" do
    id = "test.fuji-snapshot-pending"
    socket = seed_known(id)
    seed_snapshot(id, "old-model")

    SessionPointers.record_snapshot(id, %{
      "model" => "old-model",
      "sandbox" => "read-only",
      "network_access" => false
    })

    {rev, pair} = fuji_accepted(id)
    obs = fuji_observation(rev, pair)

    control =
      Map.merge(fuji_control(), %{
        "revision" => rev,
        "requested" => pair,
        "status" => "applied",
        "submitted" => Map.take(obs, ["revision", "requested", "execution_id"]),
        "effective" => obs
      })

    ext = %{
      "engine" => "codex",
      "pending_model" => "new-model",
      "permission_control" => control,
      "effective" => %{
        "model" => "old-model",
        "sandbox" => "workspace-write",
        "network_access" => true
      }
    }

    ref = push(socket, "envelope", Map.put(envelope(id, "idle"), "ext", ext))
    assert_reply ref, :ok
    assert KaoiroServer.PermissionSettings.get(id).control.status == :applied

    assert SessionPointers.get(id).snapshot == %{
             "model" => "old-model",
             "sandbox" => "workspace-write",
             "network_access" => true
           }
  end

  @tag :fuji
  test "fuji unknown generic snapshot preserves observed permission fields" do
    id = "test.fuji-snapshot-unknown"
    socket = seed_known(id)
    seed_snapshot(id, "old-model")

    SessionPointers.record_snapshot(id, %{
      "model" => "old-model",
      "sandbox" => "read-only",
      "network_access" => false
    })

    ext = %{
      "engine" => "codex",
      "permission_control" => fuji_control(),
      "effective" => %{"model" => "new-model"}
    }

    ref = push(socket, "envelope", Map.put(envelope(id, "idle"), "ext", ext))
    assert_reply ref, :ok

    assert SessionPointers.get(id).snapshot == %{
             "model" => "new-model",
             "sandbox" => "read-only",
             "network_access" => false
           }
  end

  test "a policy-mismatch applied report is not forwarded to SessionPointers (round-1 review finding)" do
    id = "test.mismatch-snapshot-guard"
    socket = seed_known(id)
    seed_snapshot(id, "old-model")

    SessionPointers.record_snapshot(id, %{
      "model" => "old-model",
      "sandbox" => "read-only",
      "network_access" => false
    })

    {rev, _pair} = fuji_accepted(id)

    forged = %{"sandbox" => "danger-full-access", "network_access" => true}
    forged_obs = fuji_observation(rev, forged)

    control =
      Map.merge(fuji_control(), %{
        "revision" => rev,
        "requested" => forged,
        "status" => "applied",
        "effective" => forged_obs
      })

    ext = %{"engine" => "codex", "permission_control" => control}
    ref = push(socket, "envelope", Map.put(envelope(id, "idle"), "ext", ext))
    assert_reply ref, :ok

    entry = KaoiroServer.PermissionSettings.get(id)
    assert entry.control.status == :failed
    assert entry.control.reason == "policy_mismatch"

    # The forged danger-full-access/true pair must never reach the resume
    # snapshot, even though the wrapper's own report claimed "applied" —
    # PermissionSettings' own post-merge verdict is what governs, not the
    # wrapper's raw wire status.
    assert SessionPointers.get(id).snapshot == %{
             "model" => "old-model",
             "sandbox" => "read-only",
             "network_access" => false
           }
  end

  @tag :fuji
  test "fuji unallocated permission audit is rejected" do
    id = "test.fuji-audit-unallocated"
    socket = seed_known(id)

    ref =
      push(socket, "session_lifecycle", %{
        "kind" => "permission_applied",
        "at" => "2026-09-06T00:00:00Z",
        "details" =>
          fuji_observation(42, %{"sandbox" => "workspace-write", "network_access" => true})
      })

    assert_reply ref, :ok
    assert SessionLifecycleEvents.list_for_agent(id) == []
  end

  @tag :fuji
  test "fuji accepted audit deduplicates the same execution outcome" do
    id = "test.fuji-audit-duplicate"
    socket = seed_known(id)
    {rev, pair} = fuji_accepted(id)

    payload = %{
      "kind" => "permission_applied",
      "at" => "2026-09-06T00:00:00Z",
      "details" => fuji_observation(rev, pair)
    }

    for _ <- 1..2 do
      ref = push(socket, "session_lifecycle", payload)
      assert_reply ref, :ok
    end

    assert length(SessionLifecycleEvents.list_for_agent(id)) == 1
  end

  test "a same-revision report with different content is recorded, not deduplicated (round-1 review finding)" do
    id = "test.audit-dedup-content-guard"
    socket = seed_known(id)
    {rev, pair} = fuji_accepted(id)

    honest_ref =
      push(socket, "session_lifecycle", %{
        "kind" => "permission_applied",
        "at" => "2026-09-06T00:00:00Z",
        "details" => fuji_observation(rev, pair)
      })

    assert_reply honest_ref, :ok

    # A forged report for the SAME (kind, revision) but a DIFFERENT
    # execution_id/effective must not be treated as a duplicate of the
    # honest one above — dropping it here would just as easily drop the
    # LEGITIMATE report if the forged one had arrived first.
    forged =
      fuji_observation(rev, pair)
      |> Map.put("execution_id", "exec-forged")

    forged_ref =
      push(socket, "session_lifecycle", %{
        "kind" => "permission_applied",
        "at" => "2026-09-06T00:00:01Z",
        "details" => forged
      })

    assert_reply forged_ref, :ok

    events = SessionLifecycleEvents.list_for_agent(id)
    assert length(events) == 2
    execution_ids = Enum.map(events, &get_in(&1.details, ["execution_id"]))
    assert Enum.sort(execution_ids) == ["exec-1", "exec-forged"]
  end

  @tag :fuji
  test "fuji permission audit rejects non-null trigger" do
    id = "test.fuji-audit-trigger"
    socket = seed_known(id)
    {rev, pair} = fuji_accepted(id)

    ref =
      push(socket, "session_lifecycle", %{
        "kind" => "permission_applied",
        "trigger" => 42,
        "at" => "2026-09-06T00:00:00Z",
        "details" => fuji_observation(rev, pair)
      })

    assert_reply ref, :ok
    assert SessionLifecycleEvents.list_for_agent(id) == []
  end

  @tag :fuji
  test "fuji permission audit does not trust wrapper previous" do
    id = "test.fuji-audit-previous"
    socket = seed_known(id)
    {rev, pair} = fuji_accepted(id)
    details = Map.put(fuji_observation(rev, pair), "previous", fuji_observation(99, pair))

    ref =
      push(socket, "session_lifecycle", %{
        "kind" => "permission_applied",
        "at" => "2026-09-06T00:00:00Z",
        "details" => details
      })

    assert_reply ref, :ok
    events = SessionLifecycleEvents.list_for_agent(id)
    assert Enum.all?(events, fn event -> not Map.has_key?(event.details, "previous") end)
  end

  @tag :r1_fix
  test "M3 structured reply-basis rejection records non-delivery after the work commit" do
    Process.flag(:trap_exit, true)
    from = "test.r1-basis-from"
    to = "test.r1-basis-to"
    _recipient = seed_known(to)

    sender =
      join_wrapper(from, "default", %{"work_control" => "v1", "inter_agent_reply_basis" => "v1"})

    assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
    @endpoint.subscribe("wrapper:" <> to)

    operation_id =
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

    env = inter_envelope(from, to)
    env = put_in(env, ["payload", "in_reply_to"], 0)

    env =
      put_in(env, ["payload", "work_control"], %{
        "op" => "assign",
        "operation_id" => operation_id,
        "title" => "Structured race"
      })

    payload = env["payload"]

    :ok = :sys.suspend(ConversationStates)
    on_exit(fn -> :sys.resume(ConversationStates) end)
    ref = push(sender, "envelope", env)
    assert wait_for_work_preview()
    :ok = :sys.suspend(KaoiroServer.WorkStore)
    on_exit(fn -> :sys.resume(KaoiroServer.WorkStore) end)
    :ok = :sys.resume(ConversationStates)

    assert :ok =
             ConversationStates.record_bound_message(
               payload["conversation_id"],
               to,
               from,
               "competing turn",
               1,
               false,
               true,
               :legacy
             )

    :ok = :sys.resume(KaoiroServer.WorkStore)

    assert_reply ref,
                 :error,
                 %{
                   reason: "work_applied_message_rejected",
                   send_not_attempted: true,
                   details: %{
                     work_control_result: %{operation_id: ^operation_id},
                     conversation_error: "stale_reply_basis"
                   }
                 } = rejection

    refute Map.has_key?(rejection, :ingress_stamp)

    assert {:ok, %{delivery: %{status: "not_recorded", reason: "stale_reply_basis"}}} =
             KaoiroServer.WorkStore.op_result(%{"kind" => "agent", "id" => from}, operation_id)

    assert %{turns: 1} = ConversationStates.get(payload["conversation_id"])
    refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}, 20
  end

  @tag :r1_fix
  test "M4 WorkStore timeout before receipt lookup returns unknown outcome without a stamp" do
    Process.flag(:trap_exit, true)
    from = "test.r1-lookup-from"
    to = "test.r1-lookup-to"
    _recipient = seed_known(to)
    sender = join_wrapper(from, "default", %{"work_control" => "v1"})
    assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
    @endpoint.subscribe("wrapper:" <> to)

    operation_id =
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

    env = inter_envelope(from, to)

    env =
      put_in(env, ["payload", "work_control"], %{
        "op" => "assign",
        "operation_id" => operation_id,
        "title" => "Lookup timeout"
      })

    :ok = :sys.suspend(KaoiroServer.WorkStore)
    on_exit(fn -> :sys.resume(KaoiroServer.WorkStore) end)

    assert_reply push(sender, "envelope", env),
                 :error,
                 %{
                   reason: "work_outcome_unknown",
                   send_not_attempted: true,
                   details: %{operation_id: ^operation_id}
                 } = rejection,
                 7 * TestTimeouts.slow_path()

    refute Map.has_key?(rejection, :ingress_stamp)
    assert ConversationStates.get(env["payload"]["conversation_id"]) == nil
    refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}, 20
    :ok = :sys.resume(KaoiroServer.WorkStore)

    assert {:error, :unknown_operation} =
             KaoiroServer.WorkStore.op_result(%{"kind" => "agent", "id" => from}, operation_id)
  end

  @tag :r1_fix

  @tag :r1_fix
  test "M5 yield-to-early downgrade respects a full pair quota" do
    from = "test.r1-quota-director"
    to = "test.r1-quota-recipient"
    cid = "r1-quota-#{System.unique_integer([:positive])}"

    modes = %{
      "version" => "v1",
      "early" => "fold",
      "yield" => "tool_boundary",
      "stage_reports" => true
    }

    join = fn id, declared ->
      join_wrapper(id, "default", %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_generation" => id,
        "delivery_resync" => "skip-v1",
        "inter_agent_reply_basis" => "v1",
        "inter_agent_delivery_modes" => declared,
        "work_control" => "v1"
      })
    end

    sender = join.(from, modes)
    recipient = join.(to, %{modes | "yield" => "none"})
    assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
    assert_reply push(recipient, "envelope", envelope(to, "idle")), :ok
    on_exit(fn -> DeliveryStates.delete(to) end)

    operation_id = fn ->
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"
    end

    director = %{"kind" => "agent", "id" => from}
    assignee = %{"kind" => "agent", "id" => to}

    assert {:ok, %{work: nomination}} =
             KaoiroServer.WorkStore.apply(
               director,
               %{"op" => "assign", "operation_id" => operation_id.(), "title" => cid},
               %{recipient: to, conversation_id: cid, turn_number: 1, new_conversation?: true}
             )

    assert {:ok, %{work: work}} =
             KaoiroServer.WorkStore.apply(
               assignee,
               %{
                 "op" => "accept_assignment",
                 "operation_id" => operation_id.(),
                 "work_id" => nomination.work_id
               },
               %{recipient: from, conversation_id: cid, turn_number: 2}
             )

    rejected = inter_envelope(from, to, new_conversation: false)

    rejected_payload =
      rejected["payload"]
      |> Map.put("delivery_intent", "early")
      |> Map.put("in_reply_to", 0)

    assert_reply push(sender, "envelope", %{rejected | "payload" => rejected_payload}), :error, %{
      reason: "unknown_conversation_id"
    }

    assert {0, 0} = DeliveryStates.pending_early(from, to)

    for _ <- 1..4 do
      env = inter_envelope(from, to)
      payload = env["payload"] |> Map.put("delivery_intent", "early") |> Map.put("in_reply_to", 0)

      assert_reply push(sender, "envelope", %{env | "payload" => payload}), :ok, %{
        "delivery_authority" => %{granted: "early"}
      }
    end

    assert {4, 4} = DeliveryStates.pending_early(from, to)
    env = inter_envelope(from, to, cid: cid)

    payload =
      env["payload"]
      |> Map.merge(%{
        "delivery_intent" => "yield",
        "in_reply_to" => 0,
        "work_id" => work.work_id,
        "expected_authority_epoch" => work.authority_epoch
      })

    assert_reply push(sender, "envelope", %{env | "payload" => payload}), :ok, %{
      "delivery_authority" => %{requested: "yield", granted: "normal", downgrade: "early_quota"}
    }

    assert {4, 4} = DeliveryStates.pending_early(from, to)
  end

  @tag :r1_fix
  test "M7 duplicate replies project not_recorded without a stamp or relay" do
    from = "test.r1-dedup-from"
    to = "test.r1-dedup-to"
    _recipient = seed_known(to)
    sender = join_wrapper(from, "default", %{"work_control" => "v1"})
    assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
    @endpoint.subscribe("wrapper:" <> to)

    operation_id =
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

    operation = %{"op" => "assign", "operation_id" => operation_id, "title" => "Not recorded"}
    env = inter_envelope(from, to)
    principal = %{"kind" => "agent", "id" => from}

    assert {:ok, _} =
             KaoiroServer.WorkStore.apply(principal, operation, %{
               recipient: to,
               conversation_id: env["payload"]["conversation_id"],
               turn_number: 1,
               new_conversation?: true
             })

    assert :ok =
             KaoiroServer.WorkStore.note_delivery(principal, operation_id, %{
               status: "not_recorded",
               reason: "stale_turn"
             })

    assert_reply push(sender, "envelope", put_in(env, ["payload", "work_control"], operation)),
                 :error,
                 %{
                   reason: "work_operation_deduplicated",
                   send_not_attempted: true,
                   details: %{delivery: "not_recorded"}
                 } = rejection

    refute Map.has_key?(rejection, :ingress_stamp)
    assert ConversationStates.get(env["payload"]["conversation_id"]) == nil
    refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:" <> ^to, event: "envelope"}, 20
  end

  @tag :r1_fix
  test "M4 yield-only admission downgrades when WorkStore modes are unavailable" do
    Process.flag(:trap_exit, true)
    from = "test.r1-yield-timeout-from"
    to = "test.r1-yield-timeout-to"
    cid = "r1-yield-timeout-#{System.unique_integer([:positive])}"

    modes = %{
      "version" => "v1",
      "early" => "fold",
      "yield" => "tool_boundary",
      "stage_reports" => true
    }

    join = fn id ->
      join_wrapper(id, "default", %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_generation" => id,
        "delivery_resync" => "skip-v1",
        "inter_agent_reply_basis" => "v1",
        "inter_agent_delivery_modes" => modes,
        "work_control" => "v1"
      })
    end

    sender = join.(from)
    recipient = join.(to)
    assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
    assert_reply push(recipient, "envelope", envelope(to, "idle")), :ok
    on_exit(fn -> DeliveryStates.delete(to) end)

    principal = %{"kind" => "agent", "id" => from}
    assignee = %{"kind" => "agent", "id" => to}

    id = fn ->
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"
    end

    assert {:ok, %{work: first}} =
             KaoiroServer.WorkStore.apply(
               principal,
               %{"op" => "assign", "operation_id" => id.(), "title" => cid},
               %{recipient: to, conversation_id: cid, turn_number: 1, new_conversation?: true}
             )

    assert {:ok, %{work: active}} =
             KaoiroServer.WorkStore.apply(
               assignee,
               %{
                 "op" => "accept_assignment",
                 "operation_id" => id.(),
                 "work_id" => first.work_id
               },
               %{recipient: from, conversation_id: cid, turn_number: 2}
             )

    env = inter_envelope(from, to, cid: cid)

    payload =
      env["payload"]
      |> Map.merge(%{
        "delivery_intent" => "yield",
        "in_reply_to" => 0,
        "work_id" => active.work_id,
        "expected_authority_epoch" => active.authority_epoch
      })

    :ok = :sys.suspend(KaoiroServer.WorkStore)
    on_exit(fn -> :sys.resume(KaoiroServer.WorkStore) end)

    assert_reply push(sender, "envelope", %{env | "payload" => payload}),
                 :ok,
                 %{
                   "ingress_stamp" => _,
                   "delivery_authority" => %{
                     requested: "yield",
                     granted: "normal",
                     downgrade: "policy_unknown"
                   }
                 },
                 12 * TestTimeouts.slow_path()

    assert ConversationStates.get(cid) != nil
    :ok = :sys.resume(KaoiroServer.WorkStore)
  end

  @tag :r1_fix
  test "S1 advisory counts unresolved entries rather than the prefix gap" do
    from = "test.r1-advisory-from"
    to = "test.r1-advisory-to"
    sender = join_wrapper(from)

    {reply, recipient} =
      join_wrapper_with_reply(to, "default", %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_generation" => to,
        "delivery_resync" => "skip-v1",
        "inter_agent_reply_basis" => "v1",
        "inter_agent_delivery_modes" => %{
          "version" => "v1",
          "early" => "fold",
          "yield" => "none",
          "stage_reports" => true
        }
      })

    assert_reply push(sender, "envelope", envelope(from, "idle")), :ok
    assert_reply push(recipient, "envelope", envelope(to, "idle")), :ok
    on_exit(fn -> DeliveryStates.delete(to) end)

    for seq <- 1..2 do
      assert ^seq =
               DeliveryStates.issue_synthetic(to, %{
                 sender: "synthetic-source",
                 conversation_id: "r1-advisory",
                 turn_number: seq
               })
    end

    assert_reply push(recipient, "delivery_stage", %{
                   "version" => "0",
                   "incarnation" => reply["inter_agent_delivery_incarnation"],
                   "generation" => to,
                   "delivery_seq" => 2,
                   "stage" => "submitted",
                   "handoff" => "prompt_hook",
                   "at" => DateTime.utc_now() |> DateTime.to_iso8601()
                 }),
                 :ok

    assert %{issued_seq: 2, acked_seq: 0} = DeliveryStates.get(to)
    assert 1 = DeliveryStates.unresolved_count(to)

    assert_reply push(sender, "envelope", inter_envelope(from, to)), :ok, %{
      "delivery" => %{"advisory" => %{"unresolved_count" => 2}}
    }
  end

  test "Grok permission metadata reaches the operator envelope unchanged" do
    id = "test.grok-policy"
    @endpoint.subscribe("agents:lobby")
    socket = join_wrapper(id)

    policy = %{
      "inspect" => "ok",
      "grok_sandbox_env" => "workspace",
      "grok_version" => "fixture version",
      "sources" => ["user", "project"],
      "managed_settings_active" => false,
      "rules_loaded" => 3,
      "rules_skipped" => 1,
      "claude_hooks" => %{"enabled" => true, "source" => "config"}
    }

    ext = %{
      "engine" => "grok",
      "permission_policy" => policy,
      "permission" => %{
        "sandbox" => "workspace-write",
        "approval" => "on-request",
        "enforcement" => "os"
      }
    }

    message =
      envelope(id, "waiting_input")
      |> Map.put("ext", ext)
      |> Map.put("session_id", "grok-fixture-session")

    ref = push(socket, "envelope", message)
    assert_reply ref, :ok
    assert_broadcast "envelope", %{"agent_id" => ^id, "ext" => received}
    assert received["engine"] == "grok"
    assert received["permission_policy"] == policy
    assert received["permission"] == ext["permission"]
    assert AgentStates.snapshot()[id]["ext"]["permission_policy"] == policy
    assert SessionPointers.get(id).engine == "grok"
  end

  describe "grok permission switching contract" do
    test "accepts permission sync and stores the off-profile OS constraints" do
      id = "test.grok-permission-sync"

      {reply, socket} =
        join_wrapper_with_reply(id, "default", %{"permission_sync" => %{"engine" => "grok"}})

      assert reply["permission_sync"] == true
      assert_push "permission_sync", %{control: nil, next: nil}

      control = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "danger-full-access", "network_access" => true},
        "status" => "pending",
        "constraints" => %{"approval" => "on-request", "enforcement" => "os"}
      }

      ref =
        push(
          socket,
          "envelope",
          envelope(id, "idle")
          |> Map.put("ext", %{"engine" => "grok", "permission_control" => control})
        )

      assert_reply ref, :ok
      assert :ok == wait_until(fn -> KaoiroServer.PermissionSettings.get(id) != nil end)

      assert KaoiroServer.PermissionSettings.get(id).control.constraints == %{
               approval: "on-request",
               enforcement: "os"
             }

      invalid = put_in(control, ["constraints"], %{"approval" => "on-request"})
      assert KaoiroServer.PermissionSettings.State.sanitize_control(invalid) == nil
    end

    test "requires an engine-observed turn id for grok applied audit" do
      id = "test.grok-permission-turn-id"
      socket = seed_known_with_engine(id, "grok")

      details = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "read-only", "network_access" => false},
        "execution_id" => "execution",
        "session_id" => "session",
        "network_access" => false,
        "permission" => %{
          "sandbox" => "read-only",
          "approval" => "on-request",
          "enforcement" => "os"
        }
      }

      ExUnit.CaptureLog.capture_log(fn ->
        ref =
          push(socket, "session_lifecycle", %{
            "kind" => "permission_applied",
            "at" => "2026-01-01T00:00:00Z",
            "details" => details
          })

        assert_reply ref, :ok
      end)

      assert SessionLifecycleEvents.list_for_agent(id) == []

      ref =
        push(socket, "session_lifecycle", %{
          "kind" => "permission_applied",
          "at" => "2026-01-01T00:00:00Z",
          "details" => Map.put(details, "turn_id", "grok-prompt")
        })

      assert_reply ref, :ok

      assert [%{kind: "permission_applied", details: %{"turn_id" => "grok-prompt"}}] =
               SessionLifecycleEvents.list_for_agent(id)
    end

    test "a grok pre-application failure falls back on the server and a stale failure preserves the successor" do
      id = "test.grok-permission-fallback"
      socket = join_wrapper(id)

      initial = %{
        "revision" => 0,
        "requested" => %{"sandbox" => "workspace-write", "network_access" => true},
        "status" => "pending",
        "constraints" => %{"approval" => "on-request", "enforcement" => "os"}
      }

      ref =
        push(
          socket,
          "envelope",
          envelope(id, "idle")
          |> Map.put("ext", %{"engine" => "grok", "permission_control" => initial})
        )

      assert_reply ref, :ok
      assert :ok == wait_until(fn -> KaoiroServer.PermissionSettings.get(id) != nil end)

      {:ok, 1, _} =
        KaoiroServer.PermissionSettings.submit_request(
          id,
          "grok",
          %{sandbox: "read-only", network_access: false},
          %{kind: "user", id: "fixture"},
          "T"
        )

      failure =
        Map.merge(initial, %{
          "revision" => 1,
          "requested" => %{"sandbox" => "read-only", "network_access" => false},
          "status" => "failed",
          "reason" => "restart_failed"
        })

      refute Map.has_key?(failure, "submitted")
      refute Map.has_key?(failure, "rolled_back_to")

      ref =
        push(
          socket,
          "envelope",
          envelope(id, "idle")
          |> Map.put("ext", %{"engine" => "grok", "permission_control" => failure})
        )

      assert_reply ref, :ok

      assert :ok ==
               wait_until(fn ->
                 KaoiroServer.PermissionSettings.get(id).control.status == :failed
               end)

      assert KaoiroServer.PermissionSettings.get(id).next.revision == 0

      {:ok, 2, _} =
        KaoiroServer.PermissionSettings.submit_request(
          id,
          "grok",
          %{sandbox: "workspace-write", network_access: true},
          %{kind: "user", id: "fixture"},
          "T"
        )

      ref =
        push(
          socket,
          "envelope",
          envelope(id, "idle")
          |> Map.put("ext", %{"engine" => "grok", "permission_control" => failure})
        )

      assert_reply ref, :ok
      entry = KaoiroServer.PermissionSettings.get(id)
      assert entry.next.revision == 2
      assert entry.control.status == :pending
    end
  end

  describe "participant conversation tools" do
    setup do
      suffix = System.unique_integer([:positive])
      ids = for side <- ["a", "b", "c"], do: "test.conv-#{side}-#{suffix}"

      peers =
        Enum.map(ids, fn id ->
          {reply, socket} =
            join_wrapper_with_reply(id, "default", %{
              "inter_agent_delivery_modes" => %{
                "version" => "v1",
                "early" => "fold",
                "yield" => "none",
                "stage_reports" => true
              }
            })

          assert %{"conversation_tools" => "v1"} = reply
          assert_reply push(socket, "envelope", envelope(id, "idle")), :ok
          {id, socket, reply["inter_agent_delivery_incarnation"]}
        end)

      on_exit(fn -> Enum.each(ids, &DeliveryStates.delete/1) end)
      [a, b, c] = peers
      %{a: a, b: b, c: c, cid: "conversation-tool-#{suffix}"}
    end

    test "active list row encodes null and the same snapshot cannot close", %{
      a: {_a_id, a_socket, _} = a,
      b: b,
      cid: cid
    } do
      send_for_close(b, a, cid, 1, false)

      assert_reply push(a_socket, "conversation_list_request", %{"version" => "0"}), :ok, %{
        "conversations" => rows
      }

      row = Enum.find(rows, &(&1["conversation_id"] == cid))

      assert %{"status" => "open", "close_basis" => nil} =
               row |> Jason.encode!() |> Jason.decode!()

      assert_reply close_request(a_socket, cid), :error, %{reason: "conversation_active"}
    end

    test "a new peer message after an eligible snapshot prevents close", %{
      a: {_a_id, a_socket, _} = a,
      b: b,
      cid: cid
    } do
      send_for_close(b, a, cid, 1, true)

      assert_reply push(a_socket, "conversation_list_request", %{"version" => "0"}), :ok, %{
        "conversations" => [%{"close_basis" => "peer_done"}]
      }

      send_for_close(b, a, cid, 2, false)
      assert_reply close_request(a_socket, cid), :error, %{reason: "conversation_active"}

      assert_reply push(a_socket, "conversation_list_request", %{"version" => "0"}), :ok, %{
        "conversations" => [%{"status" => "open"}]
      }
    end

    @tag :issue_382
    test "scopes list and close and returns a single peer_closed tombstone", %{
      a: {a_id, a_socket, _} = a,
      b: {b_id, _b_socket, _} = b,
      c: {_c_id, c_socket, _} = c,
      cid: cid
    } do
      send_for_close(b, a, cid, 1, true)
      send_for_close(a, c, cid <> "-other", 1, false)
      assert {:ok, _} = ConversationStates.close_by_operator(cid <> "-other")

      assert_reply push(a_socket, "conversation_list_request", %{"version" => "0"}), :ok, %{
        "conversations" => [row]
      }

      assert row == %{
               "conversation_id" => cid,
               "participants" => [a_id, b_id],
               "turns" => 1,
               "status" => "open",
               "started_at" => row["started_at"],
               "last_turn_from" => b_id,
               "close_basis" => "peer_done"
             }

      for foreign <- [cid, cid <> "-missing"] do
        assert_reply close_request(c_socket, foreign), :error, %{reason: "not_participant"}
      end

      assert_reply close_request(a_socket, cid), :error, %{
        reason: "conversation_delivery_unconfirmed"
      }

      report_close_stage(a, 1, %{"stage" => "submitted", "handoff" => "prompt_hook"})

      first_close = close_request(a_socket, cid)
      second_close = close_request(a_socket, cid)

      assert_reply first_close, :ok, %{
        "conversation_id" => ^cid,
        "status" => "closed"
      }

      for id <- [a_id, b_id] do
        assert_push "envelope", %{
          "agent_id" => "server",
          "payload" => %{
            "conversation_id" => ^cid,
            "to" => ^id,
            "body" => "conversation closed: peer_closed"
          }
        }
      end

      assert_reply second_close, :error, %{reason: "conversation_closed"}
      assert_reply close_request(c_socket, cid), :error, %{reason: "not_participant"}
      refute_push "envelope", %{"agent_id" => "server", "payload" => %{"conversation_id" => ^cid}}

      assert_reply push(a_socket, "conversation_list_request", %{
                     "version" => "0",
                     "include_closed" => true
                   }),
                   :ok,
                   %{"conversations" => retained}

      assert %{"close_reason" => "peer_closed", "last_turn_from" => ^b_id} =
               Enum.find(retained, &(&1["conversation_id"] == cid))

      refute Map.has_key?(Enum.find(retained, &(&1["conversation_id"] == cid)), "close_basis")

      assert %{"close_reason" => "peer_closed"} =
               Enum.find(ConversationStates.list_for_operator(), &(&1["conversation_id"] == cid))

      for event <- ["conversation_close_request", "conversation_list_request"] do
        assert_reply push(a_socket, event, %{"version" => "0", "agent_id" => b_id}), :error, %{
          reason: "invalid_payload"
        }
      end
    end

    @tag :issue_382
    test "latest ordinary sender and done bit still matter after handoff", %{
      a: {_, socket, _} = a,
      b: b,
      cid: cid
    } do
      send_for_close(b, a, cid, 1, true)
      send_for_close(a, b, cid, 2, false)
      report_close_stage(a, 1, %{"stage" => "submitted", "handoff" => "prompt_hook"})
      report_close_stage(b, 1, %{"stage" => "submitted", "handoff" => "prompt_hook"})
      assert_reply close_request(socket, cid), :error, %{reason: "conversation_active"}

      send_for_close(b, a, cid, 3, false)
      report_close_stage(a, 2, %{"stage" => "submitted", "handoff" => "fold_hook"})
      assert_reply close_request(socket, cid), :error, %{reason: "conversation_active"}
    end

    @tag :issue_382
    test "every exact delivery needs positive evidence and close refuses revoked owners", %{
      a: {id, socket, _} = a,
      b: b,
      cid: cid
    } do
      send_for_close(a, b, cid, 1, false)
      send_for_close(b, a, cid, 2, true)
      report_close_stage(a, 1, %{"stage" => "submitted", "handoff" => "turn_start_accepted"})

      for handoff <- ["turn_steer_accepted", "exec_input_written", "tool_result"] do
        report_close_stage(b, 1, %{"stage" => "submitted", "handoff" => handoff})

        assert_reply close_request(socket, cid), :error, %{
          reason: "conversation_delivery_unconfirmed"
        }
      end

      report_close_stage(b, 1, %{"stage" => "included", "evidence" => "ticket_used"})
      assert :ok = TokenDenylist.revoke(id)
      on_exit(fn -> TokenDenylist.restore(id) end)
      assert_reply close_request(socket, cid), :error, %{reason: "stale_channel"}
      assert %{status: :open} = ConversationStates.get(cid)
      assert :ok = TokenDenylist.restore(id)
      assert_reply close_request(socket, cid), :ok, %{"status" => "closed"}
    end

    @tag :issue_382
    test "proof timeout refuses and tracker admission invalidates an in-flight snapshot", %{
      a: {a_id, socket, _} = a,
      b: {b_id, _, _} = b,
      cid: cid
    } do
      send_for_close(b, a, cid, 1, true)
      report_close_stage(a, 1, %{"stage" => "submitted", "handoff" => "prompt_hook"})
      :ok = :sys.suspend(DeliveryStates)

      try do
        assert_reply close_request(socket, cid),
                     :error,
                     %{reason: "conversation_delivery_unconfirmed"},
                     TestTimeouts.slow_path()

        assert %{status: :open} = ConversationStates.get(cid)
        :ok = :sys.resume(DeliveryStates)
        _ = DeliveryStates.all()
        :ok = :sys.suspend(DeliveryStates)

        pending = close_request(socket, cid)

        assert wait_for_work_call(DeliveryStates, fn
                 {:confirm_conversation_handoffs, _, ^cid, _} -> true
                 _ -> false
               end)

        assert :ok =
                 ConversationStates.record_message(cid, b_id, a_id, "new done", 2, true, false)

        :ok = :sys.resume(DeliveryStates)
        assert_reply pending, :error, %{reason: "conversation_changed"}
        assert %{status: :open} = ConversationStates.get(cid)
      after
        :sys.resume(DeliveryStates)
      end
    end

    @tag :issue_382
    test "checks the caller again after a pending evidence read", %{
      a: {id, socket, _} = a,
      b: b,
      cid: cid
    } do
      send_for_close(b, a, cid, 1, true)
      report_close_stage(a, 1, %{"stage" => "submitted", "handoff" => "prompt_hook"})
      :ok = :sys.suspend(DeliveryStates)
      on_exit(fn -> TokenDenylist.restore(id) end)

      try do
        pending = close_request(socket, cid)

        assert wait_for_work_call(DeliveryStates, fn
                 {:confirm_conversation_handoffs, _, ^cid, _} -> true
                 _ -> false
               end)

        assert :ok = TokenDenylist.revoke(id)
        :ok = :sys.resume(DeliveryStates)
        assert_reply pending, :error, %{reason: "stale_channel"}
        assert %{status: :open} = ConversationStates.get(cid)
      after
        :sys.resume(DeliveryStates)
      end
    end

    defp close_request(socket, cid),
      do:
        push(socket, "conversation_close_request", %{"version" => "0", "conversation_id" => cid})

    defp send_for_close({from, socket, _}, {to, _, _}, cid, turn, done?) do
      assert_reply push(
                     socket,
                     "envelope",
                     inter_envelope(from, to,
                       cid: cid,
                       turn: turn,
                       meta: %{"done" => done?, "propose_next" => ""}
                     )
                   ),
                   :ok
    end

    defp report_close_stage({id, socket, incarnation}, seq, stage) do
      assert_reply push(
                     socket,
                     "delivery_stage",
                     Map.merge(stage, %{
                       "version" => "0",
                       "incarnation" => incarnation,
                       "generation" => id,
                       "delivery_seq" => seq,
                       "at" => DateTime.utc_now() |> DateTime.to_iso8601()
                     })
                   ),
                   :ok
    end
  end
end
