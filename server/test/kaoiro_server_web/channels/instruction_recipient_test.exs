defmodule KaoiroServerWeb.InstructionRecipientTest do
  @moduledoc """
  An operator instruction is acknowledged only while a wrapper can receive it
  (issue #1593). Real wrapper joins and lifecycle commands drive every case.
  """
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{AgentStates, DeliveryStates, PlannedDisconnects, SessionResets}
  alias KaoiroServerWeb.{AgentsChannel, ClientSocket, PeerConnectivity}
  alias KaoiroServerWeb.{WrapperChannel, WrapperSocket}

  @host "recipient-host"

  setup do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-operator:operator")
    id = "#{@host}.a#{System.unique_integer([:positive])}"

    on_exit(fn ->
      Application.delete_env(:kaoiro_server, :client_tokens)
      SessionResets.delete(id)
      PlannedDisconnects.cancel(id)
      DeliveryStates.delete(id)
    end)

    fingerprint = KaoiroServer.Auth.socket_id("tok-operator")

    {:ok, _reply, operator} =
      ClientSocket
      |> socket(nil, %{
        role: :operator,
        credential: {:token_fingerprint, fingerprint},
        socket_id: fingerprint
      })
      |> subscribe_and_join(AgentsChannel, "agents:lobby")

    @endpoint.subscribe("runner:" <> @host)
    {:ok, id: id, operator: operator, wrapper: id |> join_wrapper() |> report_idle(id)}
  end

  defp join_wrapper(id, params \\ %{}) do
    {:ok, _reply, channel} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(
        WrapperChannel,
        "wrapper:" <> id,
        Map.merge(
          %{
            "persona_id" => "default",
            "inter_agent_delivery_ack" => "dispatch-v1",
            "delivery_resync" => "skip-v1",
            "delivery_generation" => id
          },
          params
        )
      )

    channel
  end

  defp report_idle(channel, id) do
    assert_reply push(channel, "envelope", %{
                   "version" => "0",
                   "agent_id" => id,
                   "persona" => %{"id" => "mio", "name" => "Mio", "sprite_set" => "mio"},
                   "ts" => "2026-12-16T00:00:00Z",
                   "type" => "state_change",
                   "state" => "idle",
                   "payload" => %{},
                   "ext" => %{}
                 }),
                 :ok

    channel
  end

  defp disconnect(channel) do
    Process.unlink(channel.channel_pid)
    monitor = Process.monitor(channel.channel_pid)
    assert :ok = close(channel)
    assert_receive {:DOWN, ^monitor, :process, _, _}
  end

  # Sends `resume_session` / `restart` and returns the runner's request id.
  defp begin_cycle(operator, id, "switch_session" = event) do
    cycle(operator, "resume_session", event, %{"agent_id" => id, "session_id" => "session-1"})
  end

  defp begin_cycle(operator, id, "restart" = event) do
    cycle(operator, event, event, %{"agent_id" => id, "host_id" => @host})
  end

  defp cycle(operator, command, event, payload) do
    assert_reply push(operator, command, Map.put(payload, "version", "0")), :ok
    id = payload["agent_id"]

    assert_receive %Phoenix.Socket.Broadcast{
      event: ^event,
      payload: %{"agent_id" => ^id, "request_id" => request_id}
    }

    request_id
  end

  defp say(operator, id, text),
    do: push(operator, "instruction", %{"version" => "0", "agent_id" => id, "text" => text})

  defp assert_delivered(operator, id, text) do
    assert_reply say(operator, id, text), :ok, %{"delivery_intent" => _}
    assert_push "instruction", %{"text" => ^text}
    # Shows that the topic subscription `assert_refused/4` relies on is live.
    assert_broadcast "instruction", %{"text" => ^text}
  end

  defp assert_refused(operator, id, text, reason \\ "agent_unavailable") do
    assert_reply say(operator, id, text), :error, %{reason: ^reason}
    # The relay precedes the reply, so nothing can still be on its way.
    refute_received %Phoenix.Socket.Broadcast{
      event: "instruction",
      payload: %{"text" => ^text}
    }
  end

  for event <- ["switch_session", "restart"] do
    test "#{event}: refuses until the new wrapper reports a state", context do
      %{id: id, operator: operator, wrapper: old} = context
      assert_delivered(operator, id, "before")

      request_id = begin_cycle(operator, id, unquote(event))
      assert_refused(operator, id, "old wrapper still joined")

      disconnect(old)
      assert_refused(operator, id, "no wrapper joined")

      new = join_wrapper(id, %{"transition_id" => request_id})
      _ = :sys.get_state(new.channel_pid)
      refute PlannedDisconnects.active?(id)
      assert_refused(operator, id, "joined without a state")

      report_idle(new, id)
      assert_delivered(operator, id, "after")
    end
  end

  test "a refused switch that leaves the old wrapper up accepts again", context do
    %{id: id, operator: operator} = context
    request_id = begin_cycle(operator, id, "switch_session")
    assert_refused(operator, id, "during")

    PeerConnectivity.fail(id, request_id, "session_not_found")
    assert_delivered(operator, id, "after")
  end

  test "a switch that fails after the stop keeps refusing", context do
    %{id: id, operator: operator, wrapper: wrapper} = context
    request_id = begin_cycle(operator, id, "switch_session")
    disconnect(wrapper)
    PeerConnectivity.fail(id, request_id, "error")

    refute PlannedDisconnects.active?(id)
    assert_refused(operator, id, "agent is down")
  end

  test "an unplanned disconnect refuses", context do
    %{id: id, operator: operator, wrapper: wrapper} = context
    disconnect(wrapper)

    refute PlannedDisconnects.active?(id)
    assert_refused(operator, id, "agent is down")
  end

  test "a pending reset keeps its own reason over both refusals", context do
    %{id: id, operator: operator, wrapper: wrapper} = context
    {:ok, request_id, _} = SessionResets.check_and_acquire(id, "new", "idle", "session-0")
    :ok = PlannedDisconnects.begin(id, request_id, :reset)
    assert_refused(operator, id, "old wrapper still joined", "session_reset_pending")

    disconnect(wrapper)
    assert %{"state" => "disconnected"} = AgentStates.get_envelope(id)
    assert PlannedDisconnects.active?(id)
    assert_refused(operator, id, "no wrapper joined", "session_reset_pending")
  end

  test "a refusal during a switch keeps the action marker", context do
    %{id: id, operator: operator, wrapper: wrapper} = context

    assert_reply push(wrapper, "action_marker_raise", %{"version" => "0", "reason" => "answer"}),
                 :ok

    request_id = begin_cycle(operator, id, "switch_session")
    assert_refused(operator, id, "during")
    assert {:ok, %{"agents" => %{^id => [_]}}} = AgentStates.action_marker_snapshot()

    PeerConnectivity.fail(id, request_id, "session_not_found")
    assert_delivered(operator, id, "after")
    assert {:ok, %{"agents" => agents}} = AgentStates.action_marker_snapshot()
    refute Map.has_key?(agents, id)
  end
end
