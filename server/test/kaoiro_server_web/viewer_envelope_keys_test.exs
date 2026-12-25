defmodule KaoiroServerWeb.ViewerEnvelopeKeysTest do
  # Which outer envelope keys a viewer is sent (issue #2013). Every assertion
  # compares the complete key set, so a key added to the envelope later fails
  # here until someone decides who may see it.
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{AgentStates, TestTimeouts, TransportLimits}
  alias KaoiroServerWeb.{AgentsChannel, ClientSocket, WrapperChannel, WrapperSocket}

  @viewer_keys ~w(agent_id display_name payload persona seq state ts type version)
  @session "SECRET-SESSION"
  @unknown "SECRET-UNKNOWN"

  setup do
    previous = Application.get_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "vk-viewer:viewer,vk-operator:operator")

    on_exit(fn ->
      if previous,
        do: Application.put_env(:kaoiro_server, :client_tokens, previous),
        else: Application.delete_env(:kaoiro_server, :client_tokens)
    end)

    %{id: "test.viewer-keys-#{System.unique_integer([:positive])}"}
  end

  # Every documented outer key, and one the contract does not have.
  defp envelope(id, type) do
    %{
      "version" => "0",
      "agent_id" => id,
      "session_id" => @session,
      "persona" => %{"id" => "default", "name" => "Default", "sprite_set" => "default"},
      "display_name" => "Renamed",
      "ts" => "2026-12-26T00:00:00Z",
      "seq" => 7,
      "type" => type,
      "state" => "idle",
      "payload" => %{"mode" => "new"},
      "ext" => %{"cwd" => "/private"},
      "future_key" => @unknown
    }
  end

  defp join(role) do
    fingerprint = KaoiroServer.Auth.socket_id("vk-#{role}")
    assigns = %{role: role, credential: {:token_fingerprint, fingerprint}, socket_id: fingerprint}

    {:ok, _, socket} =
      ClientSocket |> socket(nil, assigns) |> subscribe_and_join(AgentsChannel, "agents:lobby")

    socket
  end

  # Both clients push to this process; `join_ref` tells them apart.
  defp live(%{join_ref: ref}, id) do
    assert_receive %Phoenix.Socket.Message{
                     event: "envelope",
                     join_ref: ^ref,
                     payload: %{"agent_id" => ^id} = payload
                   },
                   TestTimeouts.out_of_band()

    payload
  end

  defp at_join(role, id) do
    %{join_ref: ref} = join(role)

    assert_receive %Phoenix.Socket.Message{
                     event: "snapshot",
                     join_ref: ^ref,
                     payload: %{"agents" => %{^id => payload}}
                   },
                   TestTimeouts.out_of_band()

    payload
  end

  defp broadcast(envelope),
    do: KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "envelope", envelope)

  defp assert_viewer(frame, extra \\ []) do
    assert Enum.sort(Map.keys(frame)) == Enum.sort(@viewer_keys ++ extra)
    text = inspect(frame, limit: :infinity, printable_limit: :infinity)
    refute text =~ @session
    refute text =~ @unknown
  end

  defp assert_operator(frame) do
    assert frame["session_id"] == @session
    assert frame["future_key"] == @unknown
  end

  for type <- ~w(state_change permission_request question_request session_boundary) do
    test "a live #{type} carries only the listed keys to a viewer", %{id: id} do
      {viewer, operator} = {join(:viewer), join(:operator)}
      sent = envelope(id, unquote(type))
      broadcast(sent)

      frame = live(viewer, id)
      assert_viewer(frame)

      for key <- ~w(version agent_id persona display_name ts seq),
          do: assert(frame[key] == sent[key], key)

      assert live(operator, id) == sent
    end
  end

  for type <- ~w(state_change permission_request question_request) do
    test "a #{type} in the join snapshot carries only the listed keys to a viewer", %{id: id} do
      :ok = AgentStates.put(envelope(id, unquote(type)))

      assert_viewer(at_join(:viewer, id))
      assert_operator(at_join(:operator, id))
    end
  end

  test "the delivery policy is the only part of ext that a viewer gets back", %{id: id} do
    policy = KaoiroServer.DeliveryPolicies.State.view(nil, nil)
    viewer = join(:viewer)
    sent = put_in(envelope(id, "state_change"), ["ext", "delivery_policy"], policy)

    broadcast(sent)
    frame = live(viewer, id)
    assert_viewer(frame, ["ext"])
    assert Map.keys(frame["ext"]) == ["delivery_policy"]

    broadcast(%{sent | "type" => "session_boundary"})
    assert_viewer(live(viewer, id))
  end

  test "a real wrapper's frames, and the disconnect the server writes for it, follow the list",
       %{id: id} do
    {viewer, operator} = {join(:viewer), join(:operator)}

    {:ok, _, wrapper} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(WrapperChannel, "wrapper:" <> id, %{
        "persona_id" => "default",
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_generation" => id,
        "delivery_resync" => "skip-v1"
      })

    assert_reply push(wrapper, "envelope", envelope(id, "state_change")), :ok
    assert_viewer(live(viewer, id), ["ext"])
    assert_operator(live(operator, id))

    Process.unlink(wrapper.channel_pid)
    :ok = close(wrapper)

    # The server keeps the session on this envelope and drops the display name
    # and the sequence.
    keys = ~w(agent_id payload persona state ts type version)

    for frame <- [live(viewer, id), at_join(:viewer, id)] do
      assert frame["state"] == "disconnected"
      assert Enum.sort(Map.keys(Map.delete(frame, "ext"))) == keys
      assert Map.keys(frame["ext"] || %{}) -- ["delivery_policy"] == []
    end

    for frame <- [live(operator, id), at_join(:operator, id)] do
      assert frame["state"] == "disconnected"
      assert frame["session_id"] == @session
    end
  end

  # The budget fallback runs after the projection: it drops `payload` and leaves
  # an empty `ext`.
  test "a row cut down to fit the join snapshot stays within the listed keys", %{id: id} do
    policy = KaoiroServer.DeliveryPolicies.State.view(nil, nil)
    large = %{"summary" => String.duplicate("x", TransportLimits.max_frame_bytes())}
    :ok = AgentStates.put(%{envelope(id, "state_change") | "payload" => large})
    :ok = AgentStates.overlay_delivery_policy(id, policy)

    %{join_ref: ref} = join(:viewer)

    assert_receive %Phoenix.Socket.Message{
                     event: "snapshot",
                     join_ref: ^ref,
                     payload: %{"snapshot_incomplete" => true, "agents" => %{^id => frame}}
                   },
                   TestTimeouts.out_of_band()

    refute Map.has_key?(frame, "payload")
    assert Map.keys(frame) -- ["ext" | @viewer_keys] == []
    assert frame["ext"] == %{}
  end
end
