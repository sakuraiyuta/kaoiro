defmodule KaoiroServerWeb.ClientListTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog
  alias KaoiroServer.{ClientList, TestTimeouts}
  alias KaoiroServerWeb.ClientSocket

  @registry ClientList.Registry
  @topic "agents:lobby"
  @request %{"version" => "0"}
  @product %{name: "App", version: "1", features: []}
  @named %{client_declaration: @product}

  setup do
    Process.flag(:trap_exit, true)
    previous = Application.get_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "op:operator,admin:admin,view:viewer")
    on_exit(fn -> Application.put_env(:kaoiro_server, :client_tokens, previous) end)
    :ok
  end

  defp client(token \\ "op") do
    {:ok, socket} = connect(ClientSocket, %{"token" => token})
    socket
  end

  defp lobby(params \\ %{}, socket \\ client()) do
    {:ok, caps, joined} = join(socket, @topic, params)

    refute Map.has_key?(caps, :clients)

    if socket.assigns.role == :viewer do
      refute Map.has_key?(caps, :client_list)
    else
      assert caps.client_list == "v1"
    end

    joined
  end

  defp list(socket, payload \\ @request) do
    assert_reply push(socket, "list_clients", payload), :ok, reply
    assert %{"clients" => rows} = reply
    assert map_size(reply) == 1
    rows
  end

  defp row(declaration, own \\ false), do: %{self: own, declaration: declaration}

  test "only complete product labels survive, independently of features" do
    max = "A._+-" <> String.duplicate("9", 59)

    for key <- [:name, :version],
        value <- [nil, 1, "", "-a", "a b", "a\n", "é", max <> "x", "0", max] do
      data = Map.put(@product, key, value)
      socket = lobby(%{client_declaration: data})
      expected = if value in ["0", max], do: data
      assert list(socket) == [row(expected, true)]
      close(socket)
    end

    for invalid <- ["bad", %{name: "App"}, %{version: "1"}] do
      socket = lobby(%{client_declaration: invalid})
      assert list(socket) == [row(nil, true)]
      close(socket)
    end

    for features <- [nil, "bad", %{}, ["card.v1", 1]] do
      data = Map.merge(@product, %{features: features, extra: "private"})
      socket = lobby(%{client_declaration: data, other: true})
      assert list(socket) == [row(@product, true)]
      close(socket)
    end

    known = Map.put(@product, :features, ["x", "panels.v1", "panels.v1"])
    socket = lobby(%{client_declaration: known})
    assert list(socket) == [row(%{known | features: ["panels.v1"]}, true)]
    close(socket)

    values = ["b", "b", "unknown"] ++ List.duplicate(0, 12) ++ ["a", "c"]
    assert ClientList.features(values, ~w(a b c)) == ~w(a b)
  end

  test "panel declarations are independent, bounded and in vocabulary order" do
    for {input, expected} <- [
          {~w(panels.v2 panels.v1 panels.v2), ~w(panels.v1 panels.v2)},
          {List.duplicate("x", 15) ++ ~w(panels.v2 panels.v1), ["panels.v2"]},
          {List.duplicate("x", 16) ++ ["panels.v2"], []}
        ] do
      s = lobby(%{client_declaration: %{@product | features: input}})
      assert list(s) == [row(%{@product | features: expected}, true)]
      close(s)
    end
  end

  test "each connection sees its own row first, only with a live operator role" do
    admin = lobby(%{}, client("admin"))
    op = lobby(@named)
    lobby(@named)
    newer = %{@product | version: "2"}
    lobby(%{client_declaration: Map.delete(newer, :features)})
    viewer = lobby(%{client_declaration: %{@product | name: "B"}}, client("view"))
    others = [row(@product), row(newer), row(%{@product | name: "B"})]
    assert list(admin) == [row(nil, true), row(@product) | others]
    assert list(op) == [row(@product, true) | others] ++ [row(nil)]
    assert capture_log(fn -> list(op, %{version: "9"}) end) =~ "list_clients: client declared"
    assert_reply push(op, "list_clients", []), :error, %{reason: "missing_agent_id"}
    assert_reply push(viewer, "list_clients", @request), :error, %{reason: "forbidden"}
    Application.put_env(:kaoiro_server, :client_tokens, "op:viewer")
    assert_reply push(op, "list_clients", @request), :error, %{reason: "forbidden"}
  end

  test "join logs filter declarations even for malformed data and refused joins" do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :info)
    socket = client()
    params = %{probe: "visible", client_declaration: %{name: "Hidden", version: "1"}}

    log =
      capture_log(fn ->
        lobby(params, socket)
        lobby(%{params | client_declaration: "Hidden"}, socket)
        Application.put_env(:kaoiro_server, :client_tokens, "op:viewer")
        assert {:error, %{reason: "forbidden"}} = join(socket, @topic, params)
      end)

    assert log =~ "REFUSED JOIN agents:lobby"
    assert length(Regex.scan(~r/visible/, log)) == 3
    refute log =~ "Hidden"
  end

  defp stop_channel(socket, stop) do
    ref = Process.monitor(socket.channel_pid)
    stop.()
    assert_receive {:DOWN, ^ref, _, _, _}, TestTimeouts.slow_path()
  end

  test "concurrent joins, delayed cleanup, channel death and transport loss" do
    socket = client()

    [old, current] =
      1..2
      |> Task.async_stream(fn _ -> lobby(@named, socket) end)
      |> Enum.map(fn {:ok, channel} -> channel end)

    assert list(current) == [row(@product, true), row(@product)]
    [{_, partition, _, _}] = Supervisor.which_children(@registry)
    :ok = :sys.suspend(partition)

    try do
      stop_channel(old, fn -> leave(old) end)
      assert {old.channel_pid, @product} in Registry.lookup(@registry, :clients)
      assert list(current) == [row(@product, true)]
    after
      :sys.resume(partition)
    end

    stop_channel(current, fn -> Process.exit(current.channel_pid, :kill) end)
    transport = start_supervised!({Agent, fn -> nil end})
    tab = lobby(@named, %{socket | transport_pid: transport})
    fresh = lobby()
    assert list(fresh) == [row(nil, true), row(@product)]
    stop_channel(tab, fn -> stop_supervised!(Agent) end)
    assert list(fresh) == [row(nil, true)]
  end

  test "the default registry precedes Endpoint and a partition loss requires rejoin" do
    children = Enum.map(KaoiroServer.Application.children(), &Supervisor.child_spec(&1, %{}).id)
    assert @endpoint in children
    assert @registry in Enum.take_while(children, &(&1 != @endpoint))
    tab = lobby()
    [{id, _, _, _}] = Supervisor.which_children(@registry)

    try do
      stop_channel(tab, fn -> :ok = Supervisor.terminate_child(@registry, id) end)
    after
      {:ok, _} = Supervisor.restart_child(@registry, id)
    end

    assert list(lobby()) == [row(nil, true)]
  end

  defp join_without_registration(params) do
    {socket, log} = with_log([format: "$message"], fn -> lobby(params) end)
    assert log == "client_registration_failed"
    assert_push "snapshot", %{}, TestTimeouts.slow_path()

    assert_reply push(socket, "list_clients", @request), :error, %{
      reason: "clients_unavailable"
    }

    socket
  end

  test "a missing partition still allows join and snapshot while the registry is up" do
    supervisor = Process.whereis(@registry)
    [{id, partition, _, _}] = Supervisor.which_children(supervisor)
    ref = Process.monitor(partition)
    :ok = :sys.suspend(supervisor)

    try do
      Process.exit(partition, :kill)
      assert_receive {:DOWN, ^ref, :process, ^partition, :killed}, TestTimeouts.slow_path()
      join_without_registration(@named)
    after
      :ok = :sys.resume(supervisor)
    end

    assert Enum.any?(1..100, fn _ ->
             [{^id, pid, _, _}] = Supervisor.which_children(supervisor)
             is_pid(pid) and pid != partition
           end)

    assert list(lobby()) == [row(nil, true)]
  end

  test "missing registry does not block joins or snapshots, missed rows require rejoin" do
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, @registry)

    missed =
      try do
        # Instructions still tell what this client draws.
        drawing = %{"name" => "App", "version" => "1", "features" => ["x", "panels.v1"]}

        with_log(fn ->
          assert ClientList.register(%{"client_declaration" => drawing}) == ["panels.v1"]
          assert ClientList.register(%{}) == []
        end)

        Enum.map([%{}, @named], &join_without_registration/1)
      after
        {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, @registry)
      end

    observer = lobby()
    assert list(observer) == [row(nil, true)]

    for socket <- missed do
      assert_reply push(socket, "list_clients", @request), :error, %{
        reason: "clients_unavailable"
      }

      close(socket)
    end

    lobby(@named)
    assert list(observer) == [row(nil, true), row(@product)]
  end

  test "join and list send nothing to wrappers and leave the instruction unchanged" do
    id = "client-list-test"
    topic = "wrapper:" <> id

    :ok =
      KaoiroServer.AgentStates.put(%{
        "agent_id" => id,
        "state" => "waiting_input",
        "version" => "0",
        "ts" => "2026-12-26T00:00:00Z",
        "type" => "state_change"
      })

    @endpoint.subscribe(topic)
    @endpoint.subscribe(@topic)
    expected = %{"version" => "0", "text" => "show", "delivery_intent" => "normal"}

    for params <- [%{}, %{client_declaration: %{@product | features: ["panels.v1"]}}] do
      socket = lobby(params)
      list(socket)
      refute_received %Phoenix.Socket.Broadcast{topic: ^topic}
      assert_reply push(socket, "instruction", Map.put(expected, "agent_id", id)), :ok

      assert_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "instruction",
        payload: ^expected
      }

      # The record of the sender's client is not announced.
      :sys.get_state(KaoiroServer.Rooms)
      refute_received %Phoenix.Socket.Broadcast{topic: @topic}
    end
  end
end
