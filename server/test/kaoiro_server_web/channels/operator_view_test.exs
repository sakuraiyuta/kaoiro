defmodule KaoiroServerWeb.OperatorViewTest do
  @moduledoc """
  Whether an agent is told that its operator's client draws panels (issue
  #2026). Real lobby joins and instructions feed the answer.
  """
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{AgentStates, OperatorView, Rooms, TestTimeouts, TokenDenylist}
  alias KaoiroServerWeb.ClientSocket
  alias Phoenix.Socket.Broadcast

  # Runs in the sending channel: holds one sender's delivery until released.
  defmodule Gate do
    @behaviour Phoenix.PubSub.Sender

    @impl true
    def send(test, held, message, _state) do
      if self() == held do
        Kernel.send(test, :holding)

        receive do
          :release -> :ok
        after
          TestTimeouts.supervised_restart() -> :ok
        end
      end

      Kernel.send(test, message)
    end
  end

  setup do
    Process.flag(:trap_exit, true)
    Application.put_env(:kaoiro_server, :client_tokens, "op:operator,op2:admin,view:viewer")
    on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)

    [a, b] = for name <- ~w(A B), do: room!(name)
    n = System.unique_integer([:positive])
    [x, x2, y, l] = for name <- ~w(x x2 y l), do: agent!("test.view#{n}-#{name}")
    for {id, room} <- [{x, a}, {x2, a}, {y, b}], do: {:ok, _} = Rooms.change({:move, id, room})

    draw = lobby(~w(panels.v1))
    %{a: a, b: b, x: x, x2: x2, y: y, l: l, draw: draw, text: lobby([], "op2")}
  end

  defp room!(name) do
    {:ok, %{room_id: id}} = Rooms.create(name)
    id
  end

  defp agent!(id, state \\ "waiting_input") do
    :ok =
      AgentStates.put(%{
        "agent_id" => id,
        "state" => state,
        "version" => "0",
        "ts" => DateTime.utc_now() |> DateTime.to_iso8601(),
        "type" => "state_change"
      })

    id
  end

  defp lobby(features, token \\ "op") do
    {:ok, socket} = connect(ClientSocket, %{"token" => token})
    declaration = %{name: "App", version: "1", features: features}
    {:ok, _, joined} = join(socket, "agents:lobby", %{client_declaration: declaration})
    joined
  end

  defp instruct(client, id, extra) do
    payload = Map.merge(%{"version" => "0", "agent_id" => id, "text" => "hi"}, extra)
    push(client, "instruction", payload)
  end

  defp say(client, id, extra \\ %{}), do: assert_reply(instruct(client, id, extra), :ok)

  defp draws?(id, room, remaining_ms \\ 9_000),
    do: OperatorView.draws?(id, room, "panels.v1", remaining_ms)

  defp delete!(id) do
    :ok = TokenDenylist.revoke(id)
    :ok = Rooms.purge(id)
  end

  test "the answer belongs to the room, not to the agents that later enter it", c do
    refute draws?(c.x, c.a)
    say(c.draw, c.x)
    assert draws?(c.x, c.a) and draws?(c.x2, c.a)
    refute OperatorView.draws?(c.x, c.a, "other.v1", 9_000)
    refute draws?(c.y, c.b) or draws?(c.l, "lobby")

    {:ok, _} = Rooms.change({:move, c.x, c.b})
    refute draws?(c.x, c.b) or draws?(c.y, c.b)
    assert draws?(c.x2, c.a)
    # A target fixed before the move, even when the new room draws as well.
    say(c.draw, c.y)
    assert draws?(c.x, c.b)
    refute draws?(c.x, c.a)

    {:ok, _} = Rooms.change({:delete, c.a})
    refute draws?(c.x2, c.a) or draws?(c.x2, "lobby")
  end

  test "the last recorded instruction decides, whoever sent it to whichever agent", c do
    for {client, id, drawn} <- [
          {c.draw, c.x, true},
          {c.text, c.x, false},
          {c.draw, c.x2, true},
          {c.text, c.x, false}
        ] do
      say(client, id)
      assert {draws?(c.x, c.a), draws?(c.x2, c.a)} == {drawn, drawn}
    end

    forged = %{"drawn" => true, "features" => ["panels.v1"], "client_features" => ["panels.v1"]}
    say(c.text, c.x, forged)
    refute draws?(c.x, c.a)
    # The answer outlives the connection that gave it.
    say(c.draw, c.x, %{"drawn" => false})
    close(c.draw)
    assert draws?(c.x, c.a)
  end

  test "a refused instruction keeps the earlier answer", c do
    say(c.draw, c.x)
    agent!(c.x2, "disconnected")

    for {client, id, extra, reason} <- [
          {lobby([], "view"), c.x, %{}, "forbidden"},
          {c.text, c.x2, %{}, "agent_unavailable"},
          {c.text, c.x, %{"text" => " /new now"}, "reserved_session_command"},
          {c.text, c.x, %{"text" => String.duplicate("a", 65_537)}, "invalid value: text"},
          {c.text, c.x, %{"extra" => String.duplicate("a", 131_072)}, "payload_too_large"},
          {c.text, c.x, %{"delivery_intent" => "later"}, "invalid_payload"}
        ] do
      assert_reply instruct(client, id, extra), :error, %{reason: ^reason}
      assert draws?(c.x, c.a)
    end
  end

  test "overlapping sends: the recorded order decides, not the delivered one", c do
    gate = {Gate, c.text.channel_pid}
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "wrapper:" <> c.x, sender: gate)
    first = instruct(c.text, c.x, %{"text" => "recorded first"})
    assert_receive :holding, TestTimeouts.durable_reply()
    say(c.draw, c.x, %{"text" => "recorded last"})
    assert_received %Broadcast{payload: %{"text" => "recorded last"}}

    send(c.text.channel_pid, :release)
    assert_reply first, :ok
    assert_received %Broadcast{payload: %{"text" => "recorded first"}}
    assert draws?(c.x, c.a)
  end

  test "a deleted agent's record never draws, and hides the room until the next one", c do
    say(c.draw, c.x2)
    assert draws?(c.x, c.a)
    delete!(c.x2)
    refute draws?(c.x, c.a)
    say(c.draw, c.x)
    assert draws?(c.x, c.a)

    # Accepted limit: the send passed its checks, then the agent was deleted, so
    # `Rooms` files the record under the lobby.
    say(c.draw, c.l)
    assert draws?(c.l, "lobby")
    delete!(c.x)
    Rooms.instructed(c.x, ["panels.v1"])
    refute draws?(c.l, "lobby")
    say(c.draw, c.l)
    assert draws?(c.l, "lobby")
  end

  test "the recorded id does not keep the instruction in memory", c do
    id = agent!("test.view-" <> String.duplicate("x", 100))
    frame = Jason.encode!(%{version: "0", agent_id: id, text: String.duplicate("a", 60_000)})
    payload = Jason.decode!(frame)
    assert :binary.referenced_byte_size(payload["agent_id"]) > 60_000
    assert_reply push(c.draw, "instruction", payload), :ok
    assert Rooms.client_of(id, "lobby", 500) == {id, ["panels.v1"]}
    assert {kept, _} = :sys.get_state(Rooms).clients["lobby"]
    assert :binary.referenced_byte_size(kept) == byte_size(id)
  end

  test "stores that do not answer never hold an instruction or the caller", c do
    say(c.draw, c.x)
    rooms = Process.whereis(Rooms)
    waiting = fn -> Process.info(rooms, :message_queue_len) end

    :ok = :sys.suspend(rooms)

    try do
      say(c.draw, c.x)
      before = waiting.()
      refute draws?(c.x, c.a, 100)
      assert waiting.() == before, "no time left, so nothing is asked"
      {us, false} = :timer.tc(fn -> draws?(c.x, c.a) end)
      assert us < 2_000_000
    after
      :ok = :sys.resume(rooms)
    end

    assert draws?(c.x, c.a)
    denylist = Process.whereis(TokenDenylist)
    :ok = :sys.suspend(denylist)

    try do
      refute draws?(c.x, c.a)
    after
      :ok = :sys.resume(denylist)
    end

    assert draws?(c.x, c.a)
  end

  test "a restart forgets every answer and keeps the rooms", c do
    say(c.draw, c.x)
    say(c.draw, c.l)
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, Rooms)

    try do
      say(c.draw, c.x)
      refute draws?(c.x, c.a)
    after
      {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, Rooms)
    end

    refute draws?(c.x, c.a) or draws?(c.l, "lobby")
    say(c.draw, c.x)
    assert draws?(c.x, c.a)
  end

  test "records and lookups complete among sends and moves", c do
    mover =
      Task.async(fn ->
        for i <- 1..40, do: {:ok, _} = Rooms.change({:move, c.y, Enum.at([c.a, c.b], rem(i, 2))})
      end)

    results =
      1..128
      |> Task.async_stream(
        fn i ->
          Rooms.instructed("test.many-#{i}", ["panels.v1"])
          {Rooms.same_room("test.many-#{i}", c.l), draws?("test.many-#{i}", "lobby")}
        end,
        max_concurrency: 128,
        timeout: TestTimeouts.supervised_restart()
      )
      |> Enum.map(fn {:ok, result} -> result end)

    Task.await(mover, TestTimeouts.supervised_restart())
    assert Enum.uniq(results) == [{:ok, true}]
  end
end
