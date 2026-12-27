defmodule KaoiroServerWeb.MattersChannelTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog
  alias KaoiroServer.{Auth, Matters, Rooms, TestTimeouts}
  alias KaoiroServerWeb.{AgentsChannel, ClientSocket}

  @open %{"room_id" => "lobby", "title" => "start"}
  @events ~w(open_matter update_matter close_matter list_matters)

  setup do
    Process.flag(:trap_exit, true)
    previous = Application.get_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "op:operator,admin:admin,view:viewer")

    on_exit(fn ->
      Application.put_env(:kaoiro_server, :client_tokens, previous)
      Supervisor.restart_child(KaoiroServer.Supervisor, Matters)
    end)

    %{path: Application.fetch_env!(:kaoiro_server, :matters_path)}
  end

  defp join_as(token) do
    {:ok, socket} = connect(ClientSocket, %{"token" => token})
    {:ok, caps, joined} = join(socket, "agents:lobby", %{})

    if token == "view",
      do: refute(Map.has_key?(caps, :matters)),
      else: assert(caps.matters == "v1")

    joined
  end

  defp baseline(rows) do
    assert_push("matters_snapshot", payload, TestTimeouts.durable_reply())
    assert payload == %{"version" => "0", "matters" => rows}
  end

  defp ok(s, event, args) do
    assert_reply(push(s, event, Map.put_new(args, "version", "0")), :ok, response)
    response
  end

  defp error(s, event, args, reason) do
    # A room or history read can take the whole 500 ms read timeout.
    ref = push(s, event, Map.put_new(args, "version", "0"))
    assert_reply(ref, :error, %{reason: ^reason}, TestTimeouts.slow_path())
  end

  for role <- ["op", "admin"] do
    @tag role: role
    test "#{role} can manage matters, rejoin and walk closed history", %{role: role} do
      s = join_as(role)
      baseline([])
      title = String.duplicate("\u{20000}", 64)
      goal = String.duplicate("é", 2048)

      %{"matter" => row} =
        ok(s, "open_matter", %{
          "room_id" => "lobby",
          "title" => " " <> title <> " ",
          "goal" => goal
        })

      assert row["room_name"] == nil and row["title"] == title and row["goal"] == goal
      baseline([row])
      id = %{"matter_id" => row["id"]}
      error(s, "open_matter", @open, "matter_already_open")
      %{"matter" => updated} = ok(s, "update_matter", Map.put(id, "title", "new"))
      assert updated == %{row | "title" => "new"}
      baseline([updated])
      assert ok(s, "list_matters", %{}) == %{"matters" => [], "next" => nil}
      close(s)
      s = join_as(role)
      baseline([updated])

      for {value, expected} <- [{"  ", nil}, {" a\r\nb\rc ", "a\nb\nc"}, {nil, nil}] do
        %{"matter" => edited} = ok(s, "update_matter", Map.put(id, "goal", value))
        assert edited == %{updated | "goal" => expected}
        baseline([edited])
      end

      %{"matter" => closed} = ok(s, "close_matter", id)
      baseline([])
      assert closed["closed_at"] != nil
      error(s, "update_matter", Map.put(id, "goal", "later"), "matter_closed")
      assert ok(s, "close_matter", id) == %{"matter" => closed}
      assert ok(s, "list_matters", %{}) == %{"matters" => [closed], "next" => nil}
    end
  end

  test "viewer receives neither baseline nor change nor outage", %{path: path} do
    s = join_as("view")
    for event <- @events, do: error(s, event, %{"extra" => 1}, "forbidden")
    assert {:ok, _} = Matters.request("open_matter", @open)
    stop_owner()
    File.write!(path, "bad")
    restart()
    send(s.channel_pid, {:matters_snapshot, %{"unavailable" => true}})
    join_as("view")
    refute_push("matters_snapshot", _, 150)
    refute_received %Phoenix.Socket.Broadcast{event: "matters_snapshot"}
  end

  test "live role loss refuses the request and disconnects the old socket" do
    s = join_as("op")
    baseline([])
    @endpoint.subscribe(Auth.socket_id("op"))
    Application.put_env(:kaoiro_server, :client_tokens, "op:viewer")

    for event <- @events do
      error(s, event, @open, "forbidden")
      assert_receive %Phoenix.Socket.Broadcast{event: "disconnect"}
    end
  end

  test "shape and input errors precede writes, version mismatch only warns" do
    s = join_as("op")
    baseline([])

    for event <- @events do
      assert_reply(push(s, event, []), :error, %{reason: "missing_agent_id"})
      error(s, event, %{"unexpected" => 1}, "invalid_payload")
    end

    for bad <- [
          nil,
          1,
          "",
          " ",
          "a\nb",
          "a\x7f",
          String.duplicate("a", 65),
          String.duplicate("a", 1) <> String.duplicate("\u0301", 128)
        ] do
      error(s, "open_matter", %{@open | "title" => bad}, "invalid_title")
    end

    error(s, "open_matter", Map.delete(@open, "title"), "invalid_title")

    for bad <- [1, "a\x00", "a\x7f"],
        do: error(s, "open_matter", Map.put(@open, "goal", bad), "invalid_goal")

    error(
      s,
      "open_matter",
      Map.put(@open, "goal", String.duplicate("é", 2048) <> "x"),
      "goal_too_large"
    )

    for event <- ["list_matters", "open_matter"] do
      for bad <- [nil, 1, ""], do: error(s, event, %{"room_id" => bad}, "missing_room_id")

      for bad <- [String.duplicate("a", 129), "a\x7f", "a\n"],
          do: error(s, event, %{"room_id" => bad}, "unknown_room")
    end

    error(s, "open_matter", %{}, "missing_room_id")
    error(s, "update_matter", %{"title" => "missing"}, "invalid_payload")
    error(s, "close_matter", %{}, "invalid_payload")
    error(s, "open_matter", Map.put(@open, "extra", nil), "invalid_payload")
    error(s, "list_matters", %{"room_id" => "a\x01"}, "unknown_room")
    error(s, "open_matter", %{@open | "room_id" => "unknown"}, "unknown_room")

    for {event, key} <- [
          {"list_matters", "after"},
          {"update_matter", "matter_id"},
          {"close_matter", "matter_id"}
        ] do
      for bad <- [
            nil,
            1,
            "",
            "abc",
            "ffffffff-ffff-1fff-8fff-ffffffffffff",
            "ffffffff-ffff-4fff-7fff-ffffffffffff"
          ] do
        error(s, event, %{key => bad}, "invalid_payload")
      end

      error(
        s,
        event,
        Map.put(
          if(event == "update_matter", do: %{"title" => "x"}, else: %{}),
          key,
          Rooms.new_id()
        ),
        "unknown_matter"
      )
    end

    error(s, "update_matter", %{"matter_id" => Rooms.new_id()}, "invalid_payload")

    assert capture_log(fn -> ok(s, "list_matters", %{"version" => "9"}) end) =~
             "list_matters: client declared"

    {:ok, %{room_id: id}} = Rooms.create("a" <> String.duplicate("\u0301", 128))

    assert %{"matter" => %{"room_name" => nil, "goal" => nil}} =
             ok(s, "open_matter", %{@open | "room_id" => id})

    :sys.suspend(Rooms)

    try do
      error(s, "open_matter", @open, "rooms_unavailable")
    after
      :sys.resume(Rooms)
    end

    for reason <- ~w(too_many_open_matters matter_not_saved matter_change_unconfirmed)a do
      assert AgentsChannel.safe_reason(reason) == Atom.to_string(reason)
    end
  end

  defp stop_owner, do: Supervisor.terminate_child(KaoiroServer.Supervisor, Matters)
  defp restart, do: Supervisor.restart_child(KaoiroServer.Supervisor, Matters)

  test "startup announces availability and only a new owner reads again", %{path: path} do
    s = join_as("op")
    baseline([])
    stop_owner()
    File.write!(path, "broken")
    {:ok, pid} = restart()
    down = %{"version" => "0", "unavailable" => true}
    assert_push("matters_snapshot", ^down, TestTimeouts.durable_reply())
    assert File.read!(path) == "broken"
    File.rename!(path, path <> ".bad")
    join_as("admin")
    assert_push("matters_snapshot", ^down, TestTimeouts.durable_reply())
    error(s, "list_matters", %{}, "matters_unavailable")
    error(s, "open_matter", @open, "matters_unavailable")
    refute File.exists?(path)
    assert Process.whereis(Matters) == pid
    stop_owner()
    restart()
    baseline([])
    baseline([])
    assert ok(s, "list_matters", %{})["matters"] == []
  end

  test "a live change before the baseline cannot be followed by an older view" do
    {:ok, %{"matter" => r}} = Matters.request("open_matter", @open)
    rooms = Process.whereis(Rooms)
    :sys.suspend(rooms)

    # ChannelTest.join can still be waiting while :after_join reads Rooms.
    # Hold that subscribed channel at its read, before its baseline cast.
    try do
      write =
        Task.async(fn ->
          channel = pending_reader(rooms, 1000)
          :erlang.suspend_process(channel)

          try do
            {:ok, %{"matter" => edited}} =
              Matters.request("update_matter", %{"matter_id" => r["id"], "title" => "late"})

            {channel, edited}
          after
            :erlang.resume_process(channel)
            :sys.resume(rooms)
          end
        end)

      s = join_as("op")
      {pid, edited} = Task.await(write)
      assert s.channel_pid == pid
      baseline([edited])
      baseline([edited])
    after
      :sys.resume(rooms)
    end
  end

  defp pending_reader(_, 0), do: flunk("no pending snapshot")

  defp pending_reader(rooms, n) do
    {:messages, messages} = Process.info(rooms, :messages)

    case for({:"$gen_call", {pid, _}, :snapshot} <- messages, do: pid) do
      [pid] ->
        pid

      [] ->
        receive do
        after
          1 -> pending_reader(rooms, n - 1)
        end
    end
  end

  test "a timeout permits a late commit, and replay can create or overwrite" do
    s = join_as("op")
    baseline([])
    :sys.suspend(Matters)

    try do
      assert_reply(
        push(s, "open_matter", Map.put(@open, "version", "0")),
        :error,
        %{reason: "matter_change_unconfirmed"},
        5_000 + TestTimeouts.store_step()
      )

      error(s, "list_matters", %{}, "matters_unavailable")
    after
      :sys.resume(Matters)
    end

    assert_push("matters_snapshot", %{"matters" => [first]}, TestTimeouts.durable_reply())
    close(s)
    s = join_as("op")
    baseline([first])
    ok(s, "close_matter", %{"matter_id" => first["id"]})
    %{"matter" => second} = ok(s, "open_matter", @open)
    refute second["id"] == first["id"]

    for title <- ["retry", "other", "retry"] do
      assert %{"matter" => %{"title" => ^title}} =
               ok(s, "update_matter", %{"matter_id" => second["id"], "title" => title})
    end
  end

  test "Phoenix filters both text fields in channel parameters" do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    s = join_as("op")

    log =
      capture_log(fn ->
        error(
          s,
          "open_matter",
          %{"probe" => "visible", "title" => "HiddenTitle", "goal" => "HiddenGoal"},
          "invalid_payload"
        )
      end)

    assert log =~ "visible"
    refute log =~ "HiddenTitle"
    refute log =~ "HiddenGoal"
  end

  test "only operator-capable channels request a baseline" do
    pid = Process.whereis(Matters)
    :sys.suspend(pid)

    try do
      viewer = join_as("view").channel_pid
      admin = join_as("admin").channel_pid
      for channel <- [viewer, admin], do: :sys.get_state(channel)
      {:messages, messages} = Process.info(pid, :messages)
      assert for({:"$gen_cast", {:baseline, from}} <- messages, do: from) == [admin]
    after
      :sys.resume(pid)
    end
  end
end
