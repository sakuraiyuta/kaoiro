defmodule KaoiroServerWeb.ActionMarkerChannelTest do
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{AgentStates, TransportLimits}
  alias KaoiroServerWeb.{AgentsChannel, ClientSocket, WrapperChannel, WrapperSocket}

  setup do
    Application.put_env(
      :kaoiro_server,
      :client_tokens,
      "marker-admin:admin,marker-operator:operator,marker-viewer:viewer"
    )

    on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)
  end

  defp wrapper do
    id = "markers-#{System.unique_integer([:positive])}"

    {:ok, %{"action_marker" => "v1"}, channel} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(WrapperChannel, "wrapper:" <> id, %{
        "persona_id" => "default",
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_resync" => "skip-v1",
        "delivery_generation" => id
      })

    assert_reply push(channel, "envelope", envelope(id)), :ok
    {id, channel}
  end

  defp envelope(id) do
    %{
      "version" => "0",
      "agent_id" => id,
      "type" => "state_change",
      "state" => "idle",
      "ts" => "2026-12-02T00:00:00Z",
      "persona" => %{"id" => "mio", "name" => "Mio", "sprite_set" => "mio"},
      "payload" => %{},
      "ext" => %{}
    }
  end

  defp client(role) do
    fingerprint = KaoiroServer.Auth.socket_id("marker-#{role}")

    {:ok, capabilities, channel} =
      ClientSocket
      |> socket(nil, %{role: role, credential: {:token_fingerprint, fingerprint}})
      |> subscribe_and_join(AgentsChannel, "agents:lobby")

    if role == :viewer do
      refute Map.has_key?(capabilities, :action_marker)
    else
      assert capabilities[:action_marker] == "v1"
    end

    channel
  end

  defp raise_marker(channel, reason),
    do: push(channel, "action_marker_raise", %{"version" => "0", "reason" => reason})

  defp withdraw(channel, id),
    do: push(channel, "action_marker_withdraw", %{"version" => "0", "id" => id})

  defp say(channel, agent_id, attributes) do
    push(
      channel,
      "instruction",
      Map.merge(%{"version" => "0", "agent_id" => agent_id, "text" => "answer"}, attributes)
    )
  end

  defp rows(agent_id) do
    {:ok, %{"agents" => agents}} = AgentStates.action_marker_snapshot()
    Map.get(agents, agent_id, [])
  end

  defp disconnect(channel) do
    Process.unlink(channel.channel_pid)
    monitor = Process.monitor(channel.channel_pid)
    assert :ok = close(channel)
    assert_receive {:DOWN, ^monitor, :process, _, _}
  end

  test "reason, per-peer limit, and owner-only recovery replies" do
    {id, a} = wrapper()
    {other_id, b} = wrapper()
    assert_reply raise_marker(b, "foreign"), :ok, %{"id" => other}
    assert_reply raise_marker(a, "  first "), :ok, %{"id" => first}
    assert_reply raise_marker(a, "second"), :ok, %{"id" => second}
    assert_reply raise_marker(a, "third"), :ok, %{"id" => third}

    assert_reply raise_marker(a, "fourth"), :error, %{
      "reason" => "marker_limit_reached",
      "markers" => recovered
    }

    assert Enum.map(recovered, & &1["id"]) == [third, second, first]
    assert_reply raise_marker(a, "first"), :ok, %{"id" => ^first, "markers" => ^recovered}

    assert_reply withdraw(a, other), :error, %{
      "reason" => "marker_not_found",
      "markers" => ^recovered
    }

    assert_reply withdraw(a, first), :ok, %{"id" => ^first, "markers" => remaining}
    assert Enum.map(remaining, & &1["id"]) == [third, second]

    assert_reply withdraw(a, first), :error, %{
      "reason" => "marker_not_found",
      "markers" => ^remaining
    }

    assert_reply raise_marker(a, "first"), :ok, %{"id" => new_id}
    refute new_id == first
    assert [%{"id" => ^other}] = rows(other_id)
    assert length(rows(id)) == 3

    forged =
      push(a, "action_marker_raise", %{
        "version" => "0",
        "reason" => "forged",
        "agent_id" => other_id
      })

    assert_reply forged, :error, %{"reason" => "invalid_marker_input"}
  end

  test "normalizes bounded single-line UTF-8 before storing it" do
    {_id, a} = wrapper()

    for reason <- ["", "  ", "a\nb", "a\tb", "a\u2028b", "a\u0000b"] do
      assert_reply raise_marker(a, reason), :error, %{"reason" => "invalid_marker_reason"}
    end

    assert_reply raise_marker(a, String.duplicate("é", 256)), :ok

    assert_reply raise_marker(a, String.duplicate("é", 256) <> "a"), :error, %{
      "reason" => "marker_reason_too_large"
    }
  end

  test "privileged clients receive versioned snapshots and live rows" do
    {id, a} = wrapper()
    _admin = client(:admin)
    assert_push "action_marker_snapshot", %{"version" => "0"}
    assert_reply raise_marker(a, "live"), :ok, %{"id" => mark}

    assert_push "action_marker_changed", %{
      "agent_id" => ^id,
      "raised_id" => ^mark,
      "version" => "0",
      "markers" => [%{"reason" => "live"}]
    }

    _operator = client(:operator)
    assert_push "action_marker_snapshot", %{"agents" => %{^id => [%{"id" => ^mark}]}}
  end

  test "viewers neither see nor clear markers; peer directory omits them" do
    {id, a} = wrapper()
    {_other, b} = wrapper()
    viewer = client(:viewer)
    assert_push "snapshot", _
    assert_reply raise_marker(a, "private reason"), :ok, %{"id" => mark}
    refute_push "action_marker_snapshot", _
    refute_push "action_marker_changed", _
    assert_reply say(viewer, id, %{"action_marker_ids" => [mark]}), :error, %{reason: "forbidden"}
    assert [%{"id" => ^mark}] = rows(id)
    assert_reply push(b, "directory_request", %{"version" => "0"}), :ok, directory
    refute Jason.encode!(directory) =~ "private reason"

    log =
      Map.merge(envelope(id), %{
        "type" => "log",
        "payload" => %{"kind" => "tool_use", "reason" => "private reason"}
      })

    assert_reply push(a, "envelope", log), :ok
    refute_push "envelope", %{"type" => "log", "agent_id" => ^id}
  end

  test "clears only displayed IDs on a live relay and strips the metadata" do
    {id, a} = wrapper()
    {other_id, b} = wrapper()
    operator = client(:operator)
    assert_reply raise_marker(a, "displayed"), :ok, %{"id" => first}
    assert_reply raise_marker(a, "new"), :ok, %{"id" => second}
    assert_reply raise_marker(b, "foreign"), :ok, %{"id" => foreign}

    for selection <- [[], nil, [second, second], ["bad"], [first, first, first, second]] do
      assert_reply say(operator, id, %{"action_marker_ids" => selection}), :ok
      assert [%{"id" => ^second}, %{"id" => ^first}] = rows(id)
    end

    assert_reply say(operator, id, %{
                   "action_marker_ids" => [first, foreign],
                   "text" => "",
                   "attachment_ids" => ["uploaded"]
                 }),
                 :ok

    assert_push "instruction", %{"attachment_ids" => ["uploaded"]} = wire
    refute Map.has_key?(wire, "action_marker_ids")
    assert [%{"id" => ^second}] = rows(id)
    assert [%{"id" => ^foreign}] = rows(other_id)

    assert_reply say(operator, id, %{"text" => " ", "action_marker_ids" => [second]}), :ok
    assert [%{"id" => ^second}] = rows(id)
    assert_reply say(operator, id, %{}), :ok
    assert rows(id) == []
  end

  test "a disconnected peer refuses chat and keeps its marker" do
    {id, a} = wrapper()
    operator = client(:operator)
    assert_reply raise_marker(a, "restore me"), :ok, %{"id" => mark}
    disconnect(a)

    assert_reply say(operator, id, %{"action_marker_ids" => [mark]}), :error, %{
      reason: "agent_unavailable"
    }

    assert [%{"id" => ^mark}] = rows(id)
    # The refusal stops before the store, whose own guard still covers a
    # disconnect that lands between the relay and the clear.
    assert :ok = AgentStates.clear_action_markers(id, [mark])
    assert [%{"id" => ^mark}] = rows(id)
    assert_reply push(operator, "delete_agent", %{"version" => "0", "agent_id" => id}), :ok
    assert rows(id) == []
  end

  test "instruction stays ahead of interrupt while the wrapper channel is suspended" do
    {id, a} = wrapper()
    operator = client(:operator)
    assert_reply raise_marker(a, "mark"), :ok, %{"id" => mark}
    topic = "wrapper:" <> id
    pid = a.channel_pid
    :ok = :sys.suspend(pid)

    try do
      assert_reply say(operator, id, %{"action_marker_ids" => [mark]}), :ok
      assert_reply push(operator, "interrupt", %{"version" => "0", "agent_id" => id}), :ok

      receive do
        %Phoenix.Socket.Message{topic: ^topic, event: event}
        when event in ["instruction", "interrupt"] ->
          assert event == "instruction"
      after
        500 -> flunk("no wrapper control arrived")
      end

      assert_receive %Phoenix.Socket.Message{topic: ^topic, event: "interrupt"}
    after
      :ok = :sys.resume(pid)
    end

    assert rows(id) == []
  end

  test "non-chat inputs preserve markers through state updates and owner restart clears them" do
    {id, a} = wrapper()
    operator = client(:operator)
    assert_push "action_marker_snapshot", _
    assert_reply raise_marker(a, "needs input"), :ok, %{"id" => mark}
    fields = %{"agent_id" => id, "version" => "0", "request_id" => "fixture"}
    assert_reply push(operator, "question_response", Map.put(fields, "answers", %{})), :ok
    assert_reply push(operator, "permission_decision", Map.put(fields, "allow", false)), :ok
    assert_reply push(a, "envelope", envelope(id)), :ok
    assert [%{"id" => ^mark}] = rows(id)

    assert :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, AgentStates)
    assert {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, AgentStates)
    assert_push "action_marker_snapshot", %{"agents" => agents, "version" => "0"}
    assert agents == %{}
    assert rows(id) == []

    assert_reply push(a, "envelope", envelope(id)), :ok
    assert_reply raise_marker(a, "new after restart"), :ok, %{"id" => new_id}
    assert_push "action_marker_changed", %{"raised_id" => ^new_id}
    refute new_id == mark
  end

  test "history reset and session boundaries preserve the marker" do
    {id, channel} = wrapper()

    assert_reply push(channel, "envelope", Map.put(envelope(id), "session_id", "s1")),
                 :ok

    assert_reply raise_marker(channel, "keep through reset"), :ok, %{"id" => mark}

    assert_reply push(channel, "history_reset", %{"version" => "0"}), :ok
    assert [%{"id" => ^mark}] = rows(id)

    boundary = %{"type" => "session_boundary", "payload" => %{"to_session_id" => "s1"}}
    assert :ok = AgentStates.append_boundary(id, boundary)
    assert [%{"id" => ^mark}] = rows(id)
    assert :ok = AgentStates.clear_history_with_boundary(id, boundary)
    assert [%{"id" => ^mark}] = rows(id)
    assert {:ok, "s1"} = AgentStates.clear_other_sessions(id)
    assert [%{"id" => ^mark}] = rows(id)
  end

  test "a process that does not own the live entry cannot raise or withdraw" do
    {id, channel} = wrapper()
    assert_reply raise_marker(channel, "owned"), :ok, %{"id" => mark}

    raise_result = AgentStates.raise_action_marker(id, "different process")
    withdraw_result = AgentStates.withdraw_action_marker(id, mark)
    denied = {:error, %{"reason" => "marker_unavailable"}}

    assert {raise_result, withdraw_result} == {denied, denied}
    assert [%{"id" => ^mark}] = rows(id)
  end

  test "maximum escaped snapshot fits the production frame budget" do
    rows =
      for i <- 1..1000, into: %{} do
        id = String.pad_leading(Integer.to_string(i), 256, "x")

        markers =
          for j <- 1..3,
              do: %{
                "id" => Base.url_encode64(<<i::64, j::64>>, padding: false),
                "reason" => String.duplicate("\\", 512),
                "updated_at" => "2026-12-02T00:00:00.000000Z"
              }

        {id, markers}
      end

    input = %{"agents" => rows, "version" => "0"}
    assert TransportLimits.snapshot_frame_fits?("action_marker_snapshot", input)
    too_large = %{"agents" => String.duplicate("x", 8_000_000)}
    refute TransportLimits.snapshot_frame_fits?("action_marker_snapshot", too_large)
  end
end
