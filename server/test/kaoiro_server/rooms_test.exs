defmodule KaoiroServer.RoomsTest do
  # Isolated stores on their own files (issue #537). The stored-record cases
  # write a real DETS file first and start the product init on it.
  use ExUnit.Case, async: true

  import ExUnit.CaptureLog

  alias KaoiroServer.{Rooms, TestTeardown}

  @lobby_only %{
    representatives: %{},
    primary_ready?: true,
    created_at_ms: %{},
    rooms: %{"lobby" => nil},
    members: %{}
  }

  defp names do
    n = System.unique_integer([:positive])
    path = Path.join([System.tmp_dir!(), "kaoiro_test_dets", "rooms_#{n}.dets"])
    File.rm_rf!(path)
    on_exit(fn -> File.rm_rf(path) end)
    %{name: :"rooms_#{n}", path: path}
  end

  defp start(ctx, opts \\ []) do
    {:ok, pid} = Rooms.start_link([name: ctx.name, path: ctx.path] ++ opts)
    on_exit(fn -> TestTeardown.stop_quietly(pid) end)
    pid
  end

  defp restart(ctx, pid) do
    :ok = GenServer.stop(pid)
    start(ctx)
  end

  defp store_raw(ctx, record, type \\ :set) do
    File.mkdir_p!(Path.dirname(ctx.path))
    {:ok, table} = :dets.open_file(ctx.name, file: String.to_charlist(ctx.path), type: type)
    :ok = :dets.insert(table, record)
    :ok = :dets.close(table)
  end

  defp room!(ctx, name) do
    {:ok, %{room_id: id}} = Rooms.create(name, ctx.name)
    id
  end

  # A sync that fails once in the given way, then is the real one again.
  defp failing_sync(failure) do
    {:ok, flag} = Agent.start_link(fn -> failure end)

    {flag,
     fn table ->
       case Agent.get_and_update(flag, &{&1, :real}) do
         :real -> :dets.sync(table)
         :raise -> raise "sync raised"
         :exit -> exit(:sync_exited)
         error -> error
       end
     end}
  end

  # `capture_log` is process-global across concurrent `async: true` modules, so
  # another test's Rooms warning (such as an injected `:enospc`) can land in
  # the same window. Keeping only entries tagged with this store's PID keeps
  # `async: true` and every log assertion intact (issue #1409).
  defp capture_start_log(ctx, opts \\ []) do
    {pid, log} = capture_raw_log(fn -> start(ctx, opts) end)
    {pid, own_log_lines(log, pid)}
  end

  defp capture_store_log(pid, fun) do
    {result, log} = capture_raw_log(fun)
    {result, own_log_lines(log, pid)}
  end

  defp capture_raw_log(fun) do
    with_log([format: "$metadata[$level] $message\n", metadata: [:pid]], fun)
  end

  defp own_log_lines(log, pid) do
    tag = "pid=#{:erlang.pid_to_list(pid)} "

    log
    |> String.split(~r/(?=^(?:pid=<[^>]+> )?\[)/m, trim: true)
    |> Enum.filter(&String.starts_with?(&1, tag))
    |> Enum.join()
  end

  test "a new store holds only the lobby, and everyone is in it" do
    ctx = names()
    {_pid, log} = capture_start_log(ctx)

    refute log =~ "rooms:"
    assert Rooms.snapshot(ctx.name) == {:ok, @lobby_only}
    assert Rooms.same_room("a", "b", ctx.name) == :ok
    assert Rooms.wire(@lobby_only, "lobby") == %{"id" => "lobby", "name" => nil}
  end

  test "log capture ignores another store's :enospc warning while keeping its own" do
    other = names()
    {flag, sync} = failing_sync(:real)
    _other_pid = start(other, sync_fun: sync)
    blue = room!(other, "Blue")
    Agent.update(flag, fn _ -> {:error, :enospc} end)

    fresh = names()

    {fresh_pid, raw_fresh_log} =
      capture_raw_log(fn ->
        pid = start(fresh)
        assert {:error, :rooms_unavailable} = Rooms.change({:move, "a", blue}, other.name)
        pid
      end)

    assert raw_fresh_log =~ "enospc"
    refute own_log_lines(raw_fresh_log, fresh_pid) =~ "rooms:"

    broken = names()
    File.mkdir_p!(Path.dirname(broken.path))
    File.write!(broken.path, "not a dets file")
    Agent.update(flag, fn _ -> {:error, :enospc} end)

    {broken_pid, raw_broken_log} =
      capture_raw_log(fn ->
        pid = start(broken)
        assert {:error, :rooms_unavailable} = Rooms.change({:move, "b", blue}, other.name)
        pid
      end)

    assert raw_broken_log =~ "enospc"
    broken_log = own_log_lines(raw_broken_log, broken_pid)
    assert broken_log =~ "is not a DETS file"
    refute broken_log =~ "enospc"
  end

  test "rooms and memberships are saved and read back after a restart" do
    ctx = names()
    pid = start(ctx)
    before = System.system_time(:millisecond)
    blue = room!(ctx, "Blue")
    assert {:ok, %{created_at_ms: %{^blue => ms}}} = Rooms.snapshot(ctx.name)
    assert ms in before..System.system_time(:millisecond)
    assert blue =~ ~r/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    assert {:ok, %{room_id: "lobby"}} = Rooms.rename("lobby", "Hall", ctx.name)
    assert {:ok, %{moved: ["a"]}} = Rooms.change({:move, "a", blue}, ctx.name)

    saved = %{
      @lobby_only
      | created_at_ms: %{blue => ms},
        rooms: %{"lobby" => "Hall", blue => "Blue"},
        members: %{"a" => blue}
    }

    assert Rooms.snapshot(ctx.name) == {:ok, saved}
    assert Rooms.same_room("a", "b", ctx.name) == {:error, :room_mismatch}
    assert :dets.lookup(ctx.name, :rooms_v1) == [{:rooms_v1, saved.rooms, saved.members}]
    assert Rooms.wire(saved, blue) == %{"id" => blue, "name" => "Blue"}

    restart(ctx, pid)
    assert Rooms.snapshot(ctx.name) == {:ok, saved}
    assert Rooms.same_room("a", "b", ctx.name) == {:error, :room_mismatch}
  end

  test "a move within the same room changes nothing; a move to the lobby drops the record" do
    ctx = names()
    start(ctx)
    blue = room!(ctx, "Blue")

    assert {:ok, %{moved: []}} = Rooms.change({:move, "a", "lobby"}, ctx.name)
    assert {:ok, %{moved: ["a"]}} = Rooms.change({:move, "a", blue}, ctx.name)
    assert {:ok, %{moved: []}} = Rooms.change({:move, "a", blue}, ctx.name)

    assert {:ok, %{moved: ["a"], members: members}} =
             Rooms.change({:move, "a", "lobby"}, ctx.name)

    assert members == %{}
  end

  test "unknown rooms and the lobby's deletion are refused" do
    ctx = names()
    start(ctx)

    assert Rooms.change({:move, "a", "nope"}, ctx.name) == {:error, :unknown_room}
    assert Rooms.rename("nope", "X", ctx.name) == {:error, :unknown_room}
    assert Rooms.change({:delete, "nope"}, ctx.name) == {:error, :unknown_room}
    assert Rooms.change({:delete, "lobby"}, ctx.name) == {:error, :lobby_protected}
    assert Rooms.snapshot(ctx.name) == {:ok, @lobby_only}
  end

  test "a delete returns every member to the lobby in one change" do
    ctx = names()
    start(ctx)
    blue = room!(ctx, "Blue")
    red = room!(ctx, "Red")
    for agent <- ["a", "b"], do: {:ok, _} = Rooms.change({:move, agent, blue}, ctx.name)
    {:ok, _} = Rooms.change({:move, "c", red}, ctx.name)

    assert {:ok, change} = Rooms.change({:delete, blue}, ctx.name)
    assert Enum.sort(change.moved) == ["a", "b"]
    assert change.members == %{"c" => red}
    refute Map.has_key?(change.rooms, blue)
    refute Map.has_key?(change.created_at_ms, blue)
    assert Rooms.snapshot(ctx.name) == {:ok, Map.take(change, Map.keys(@lobby_only))}
  end

  test "a preview answers like the change and saves nothing" do
    ctx = names()
    start(ctx)
    blue = room!(ctx, "Blue")
    {:ok, before} = Rooms.snapshot(ctx.name)

    assert {:ok, %{moved: ["a"], members: %{"a" => ^blue}}} =
             Rooms.preview({:move, "a", blue}, ctx.name)

    assert Rooms.preview({:delete, "lobby"}, ctx.name) == {:error, :lobby_protected}
    assert Rooms.snapshot(ctx.name) == {:ok, before}
  end

  test "a purge drops the agent's membership, and is a no-op without one" do
    ctx = names()
    start(ctx)
    blue = room!(ctx, "Blue")
    {:ok, _} = Rooms.change({:move, "a", blue}, ctx.name)

    assert Rooms.purge("a", ctx.name) == :ok
    assert Rooms.purge("never-moved", ctx.name) == :ok
    assert {:ok, %{members: members}} = Rooms.snapshot(ctx.name)
    assert members == %{}
  end

  test "only valid times for surviving non-lobby rooms follow rename, move and purge" do
    ctx = names()
    rooms = %{"lobby" => nil, "r" => "R", "s" => "S"}
    primary = {:rooms_v1, rooms, %{"a" => "r"}}
    times = %{"r" => 0, "gone" => 2, "lobby" => 3, "s" => -1}
    store_raw(ctx, [primary, {:room_created_ms_v1, times}])
    pid = start(ctx)
    assert {:ok, %{created_at_ms: kept}} = Rooms.rename("r", "New", ctx.name)
    assert kept == %{"r" => 0}
    assert {:ok, %{created_at_ms: ^kept}} = Rooms.change({:move, "a", "s"}, ctx.name)
    assert :ok = Rooms.purge("a", ctx.name)
    assert :dets.lookup(ctx.name, :room_created_ms_v1) == [{:room_created_ms_v1, times}]
    assert {:ok, %{created_at_ms: ^kept}} = Rooms.change({:delete, "s"}, ctx.name)
    assert :dets.lookup(ctx.name, :room_created_ms_v1) == [{:room_created_ms_v1, kept}]
    GenServer.stop(pid)
    store_raw(ctx, [primary, {:room_created_ms_v1, :bad}])
    start(ctx)

    assert Rooms.snapshot(ctx.name) ==
             {:ok, %{@lobby_only | rooms: rooms, members: %{"a" => "r"}}}
  end

  test "a kill between creation writes leaves only an unused time" do
    ctx = names()
    old = %{"lobby" => nil, "r" => "R"}
    store_raw(ctx, {:rooms_v1, old, %{"a" => "r"}})
    pid = start(ctx, between_writes: fn _ -> Process.exit(self(), :kill) end)
    Process.unlink(pid)
    assert {:error, :room_change_unconfirmed} = Rooms.create("Interrupted", ctx.name)

    start(ctx)

    assert Rooms.snapshot(ctx.name) ==
             {:ok, %{@lobby_only | rooms: old, members: %{"a" => "r"}}}

    [{:room_created_ms_v1, stale}] = :dets.lookup(ctx.name, :room_created_ms_v1)
    assert map_size(stale) == 1
    fresh = room!(ctx, "Fresh")
    [{:room_created_ms_v1, clean}] = :dets.lookup(ctx.name, :room_created_ms_v1)
    assert Map.keys(clean) == [fresh]
    refute Map.has_key?(stale, fresh)
  end

  test "failure of the second delete insert keeps memory but disk has the whole deletion" do
    ctx = names()
    rooms = %{"lobby" => nil, "r" => "R", "s" => "S"}
    primary = {:rooms_v1, rooms, %{"a" => "r", "b" => "s"}}
    times = %{"r" => 1, "s" => 2}
    store_raw(ctx, [primary, {:room_created_ms_v1, times}])
    pid = start(ctx, between_writes: &:dets.close/1)
    before = Rooms.snapshot(ctx.name)
    assert {:error, :rooms_unavailable} = Rooms.change({:delete, "r"}, ctx.name)
    assert Rooms.snapshot(ctx.name) == before

    restart(ctx, pid)
    assert :dets.lookup(ctx.name, :room_created_ms_v1) == [{:room_created_ms_v1, times}]

    assert Rooms.snapshot(ctx.name) ==
             {:ok,
              %{
                @lobby_only
                | rooms: Map.delete(rooms, "r"),
                  members: %{"b" => "s"},
                  created_at_ms: %{"s" => 2}
              }}
  end

  describe "stored records that are malformed" do
    @good %{"lobby" => nil, "r1" => "Blue"}

    for {label, rooms, members, kept_rooms, kept_members, warning} <- [
          {"a membership naming an unknown room", @good, %{"a" => "gone", "b" => "r1"}, @good,
           %{"b" => "r1"}, "1 malformed membership"},
          {"a membership whose room is not a string", @good, %{"a" => 7, "b" => "r1"}, @good,
           %{"b" => "r1"}, "1 malformed membership"},
          {"a membership whose agent is not a string", @good, %{:a => "r1", "b" => "r1"}, @good,
           %{"b" => "r1"}, "1 malformed membership"},
          {"a room without a name", Map.put(@good, "r2", nil), %{"a" => "r2", "b" => "r1"}, @good,
           %{"b" => "r1"}, "1 malformed room"},
          {"a room whose id is not a string", Map.put(@good, 9, "Nine"), %{"b" => "r1"}, @good,
           %{"b" => "r1"}, "1 malformed room"},
          {"a room whose name is not valid text", Map.put(@good, "r2", <<255>>), %{"b" => "r1"},
           @good, %{"b" => "r1"}, "1 malformed room"},
          {"a missing lobby", %{"r1" => "Blue"}, %{"b" => "r1"}, @good, %{"b" => "r1"}, nil}
        ] do
      test "#{label} falls back to the lobby and keeps the valid records" do
        ctx = names()
        store_raw(ctx, {:rooms_v1, unquote(Macro.escape(rooms)), unquote(Macro.escape(members))})

        {_pid, log} = capture_start_log(ctx)

        assert Rooms.snapshot(ctx.name) ==
                 {:ok,
                  %{
                    @lobby_only
                    | rooms: unquote(Macro.escape(kept_rooms)),
                      members: unquote(Macro.escape(kept_members))
                  }}

        case unquote(warning) do
          nil -> refute log =~ "rooms:"
          text -> assert log =~ text
        end

        refute log =~ "Blue"
      end
    end

    for {label, record} <- [
          {"a snapshot of another shape", {:rooms_v1, :bad}},
          {"rooms that are not a map", {:rooms_v1, [], %{}}},
          {"memberships that are not a map", {:rooms_v1, %{"lobby" => nil}, :bad}}
        ] do
      test "#{label} leaves everyone in the lobby, and the next save replaces it" do
        ctx = names()
        store_raw(ctx, unquote(Macro.escape(record)))

        {_pid, log} = capture_start_log(ctx)

        assert log =~ "the stored snapshot is malformed"
        assert Rooms.snapshot(ctx.name) == {:ok, %{@lobby_only | primary_ready?: false}}
        assert {:ok, _} = Rooms.change({:move, "a", "lobby"}, ctx.name)
        assert {:error, :rooms_unavailable} = Rooms.nominate("lobby", "a", ctx.name)
        assert :dets.lookup(ctx.name, :rooms_v1) == [unquote(Macro.escape(record))]
        blue = room!(ctx, "Blue")
        assert {:ok, _} = Rooms.nominate("lobby", "a", ctx.name)
        assert {:ok, %{rooms: %{^blue => "Blue"}}} = Rooms.snapshot(ctx.name)
      end
    end
  end

  test "a file that is not a DETS file is created again" do
    ctx = names()
    File.mkdir_p!(Path.dirname(ctx.path))
    File.write!(ctx.path, "not a dets file")

    {pid, log} = capture_start_log(ctx)

    assert log =~ "is not a DETS file"
    assert Rooms.snapshot(ctx.name) == {:ok, @lobby_only}
    blue = room!(ctx, "Blue")
    restart(ctx, pid)
    assert {:ok, %{rooms: %{^blue => "Blue"}}} = Rooms.snapshot(ctx.name)
  end

  test "a file that cannot be opened is left alone: lobby only, saves fail, sends go on" do
    ctx = names()
    # A real DETS file of another table type: open fails, and it is not junk.
    store_raw(ctx, {:kept, 1}, :bag)

    {pid, log} = capture_start_log(ctx)

    assert log =~ "the store cannot be opened"
    assert {:error, :rooms_unavailable} = Rooms.nominate("lobby", nil, ctx.name)
    assert Rooms.snapshot(ctx.name) == {:ok, %{@lobby_only | primary_ready?: false}}
    assert Rooms.same_room("a", "b", ctx.name) == :ok

    {{:error, :rooms_unavailable}, log} =
      capture_store_log(pid, fn -> Rooms.create("Blue", ctx.name) end)

    assert log =~ "was not saved"
    assert Rooms.snapshot(ctx.name) == {:ok, %{@lobby_only | primary_ready?: false}}

    {:ok, table} =
      :dets.open_file(:"#{ctx.name}_bag", file: String.to_charlist(ctx.path), type: :bag)

    assert :dets.lookup(table, :kept) == [{:kept, 1}]
    :ok = :dets.close(table)

    # Once the file can be opened, the next management request reopens it.
    File.rm!(ctx.path)
    blue = room!(ctx, "Blue")
    assert {:ok, %{rooms: %{^blue => "Blue"}}} = Rooms.snapshot(ctx.name)
  end

  for {label, failure} <- [
        {"sync returns an error", {:error, :enospc}},
        {"sync raises", :raise},
        {"sync exits", :exit}
      ] do
    test "a failed save (#{label}) fails that request only and keeps memory" do
      ctx = names()
      {flag, sync} = failing_sync(:real)
      pid = start(ctx, sync_fun: sync)
      blue = room!(ctx, "Blue")
      {:ok, _} = Rooms.change({:move, "a", blue}, ctx.name)
      {:ok, committed} = Rooms.snapshot(ctx.name)
      Agent.update(flag, fn _ -> unquote(Macro.escape(failure)) end)

      {{:error, :rooms_unavailable}, log} =
        capture_store_log(pid, fn -> Rooms.change({:move, "b", blue}, ctx.name) end)

      assert log =~ "was not saved"

      # The last committed memberships still decide who shares a room.
      assert Rooms.snapshot(ctx.name) == {:ok, committed}
      assert Rooms.same_room("a", "b", ctx.name) == {:error, :room_mismatch}
      assert Rooms.same_room("b", "c", ctx.name) == :ok

      # The next management request reopens the file once and saves.
      assert {:ok, %{moved: ["c"]}} = Rooms.change({:move, "c", blue}, ctx.name)
      restart(ctx, pid)
      assert {:ok, %{members: %{"a" => ^blue, "c" => ^blue}}} = Rooms.snapshot(ctx.name)
    end
  end

  test "only the saved deletion of its room drops a room's last instructing client" do
    ctx = names()
    {flag, sync} = failing_sync(:real)
    pid = start(ctx, sync_fun: sync)
    blue = room!(ctx, "Blue")
    {:ok, _} = Rooms.change({:move, "a", blue}, ctx.name)
    saved = fn -> {Rooms.snapshot(ctx.name), :dets.match_object(ctx.name, :_)} end
    before = saved.()

    for {id, features} <- [{"a", ["f"]}, {"b", []}], do: Rooms.instructed(id, features, ctx.name)
    clients = fn -> for {id, room} <- [{"a", blue}, {"b", "lobby"}], do: client(ctx, id, room) end
    assert clients.() == [{"a", ["f"]}, {"b", []}]
    assert saved.() == before, "a record is not saved and is not part of the rooms"
    assert client(ctx, "b", blue) == nil

    {:ok, _} = Rooms.rename(blue, "New", ctx.name)
    {:ok, _} = Rooms.nominate(blue, "a", ctx.name)
    red = room!(ctx, "Red")
    {:ok, _} = Rooms.change({:move, "c", red}, ctx.name)
    {:ok, _} = Rooms.change({:delete, red}, ctx.name)
    assert clients.() == [{"a", ["f"]}, {"b", []}]

    Agent.update(flag, fn _ -> {:error, :enospc} end)

    capture_store_log(pid, fn ->
      assert {:error, :rooms_unavailable} = Rooms.change({:delete, blue}, ctx.name)
    end)

    assert clients.() == [{"a", ["f"]}, {"b", []}]
    {:ok, _} = Rooms.change({:delete, blue}, ctx.name)
    assert client(ctx, "a", "lobby") == {"b", []}
    assert :sys.get_state(pid).clients == %{"lobby" => {"b", []}}
  end

  defp client(ctx, agent_id, room_id), do: Rooms.client_of(agent_id, room_id, 500, ctx.name)

  for file <- [:reopened, :recreated] do
    test "rename restores times after a failed delete sync (#{file} file)" do
      ctx = names()
      {flag, sync} = failing_sync(:real)
      pid = start(ctx, sync_fun: sync)
      id = room!(ctx, "Blue")
      {:ok, %{created_at_ms: %{^id => ms}}} = Rooms.change({:move, "a", id}, ctx.name)
      Agent.update(flag, fn _ -> {:error, :enospc} end)
      assert {:error, :rooms_unavailable} = Rooms.change({:delete, id}, ctx.name)

      if unquote(file) == :recreated do
        :sys.replace_state(pid, fn state ->
          :ok = :dets.close(state.name)
          File.write!(ctx.path, "not a dets file")
          state
        end)

        assert {:error, :rooms_unavailable} = Rooms.nominate(id, "a", ctx.name)
        assert File.read!(ctx.path) == "not a dets file"
      else
        assert {:ok, _} = Rooms.nominate(id, "a", ctx.name)
        assert [{:rooms_v1, rooms, %{}}] = :dets.lookup(ctx.name, :rooms_v1)
        refute Map.has_key?(rooms, id)
        assert [{:room_created_ms_v1, %{}}] = :dets.lookup(ctx.name, :room_created_ms_v1)
      end

      assert {:ok, _} = Rooms.rename(id, "New", ctx.name)
      restart(ctx, pid)

      assert {:ok,
              %{rooms: %{^id => "New"}, members: %{"a" => ^id}, created_at_ms: %{^id => ^ms}}} =
               Rooms.snapshot(ctx.name)
    end
  end

  test "a save on a lost table fails, and the next request reopens it" do
    ctx = names()
    pid = start(ctx)
    blue = room!(ctx, "Blue")
    # Closed by its owner behind the state's back: the insert itself fails.
    :sys.replace_state(pid, fn state ->
      :ok = :dets.close(state.name)
      state
    end)

    {{:error, :rooms_unavailable}, log} =
      capture_store_log(pid, fn -> Rooms.change({:move, "a", blue}, ctx.name) end)

    assert log =~ "was not saved"
    assert {:ok, %{members: members}} = Rooms.snapshot(ctx.name)
    assert members == %{}

    assert {:ok, %{moved: ["a"]}} = Rooms.change({:move, "a", blue}, ctx.name)
    restart(ctx, pid)
    assert {:ok, %{members: %{"a" => ^blue}}} = Rooms.snapshot(ctx.name)
  end

  # Not a rollback guarantee: an insert that reached the file before the sync
  # failed is what a restart reads.
  test "a change whose sync failed can still be on disk after a restart" do
    ctx = names()
    {flag, sync} = failing_sync(:real)
    pid = start(ctx, sync_fun: sync)
    blue = room!(ctx, "Blue")
    Agent.update(flag, fn _ -> {:error, :enospc} end)

    {{:error, :rooms_unavailable}, _log} =
      capture_store_log(pid, fn -> Rooms.change({:move, "a", blue}, ctx.name) end)

    assert {:ok, %{members: members}} = Rooms.snapshot(ctx.name)
    assert members == %{}

    restart(ctx, pid)
    assert {:ok, %{members: %{"a" => ^blue}}} = Rooms.snapshot(ctx.name)
  end

  test "a store that does not answer: reads are unavailable, a save is unconfirmed" do
    ctx = names()
    pid = start(ctx)
    blue = room!(ctx, "Blue")
    :ok = :sys.suspend(pid)

    {read_us, read} = :timer.tc(fn -> Rooms.same_room("a", "b", ctx.name) end)
    assert read == {:error, :rooms_unavailable}
    assert Rooms.snapshot(ctx.name) == :unavailable
    assert Rooms.preview({:move, "a", blue}, ctx.name) == {:error, :rooms_unavailable}

    {save_us, save} = :timer.tc(fn -> Rooms.change({:move, "a", blue}, ctx.name) end)
    assert save == {:error, :room_change_unconfirmed}

    assert read_us in 450_000..1_500_000
    assert save_us in 1_900_000..4_000_000

    # The timed-out save was not cancelled: it is applied once the store runs.
    :ok = :sys.resume(pid)
    _ = :sys.get_state(pid, 10_000)
    assert {:ok, %{members: %{"a" => ^blue}}} = Rooms.snapshot(ctx.name)
  end

  test "choices follow membership, including implicit lobby membership" do
    ctx = names()
    pid = start(ctx)
    assert {:ok, _} = Rooms.nominate("lobby", "a", pid)
    assert [] == :dets.lookup(ctx.name, :rooms_v1)
    pid = restart(ctx, pid)
    assert Rooms.snapshot(pid) == {:ok, %{@lobby_only | representatives: %{"lobby" => "a"}}}
    id = room!(ctx, "Blue")
    assert {:error, :room_mismatch} = Rooms.nominate(id, "a", pid)
    assert {:ok, %{representatives: empty}} = Rooms.change({:move, "a", id}, pid)
    assert empty == %{}
    assert {:ok, _} = Rooms.nominate(id, "a", pid)
    assert {:ok, _} = Rooms.nominate("lobby", "b", pid)
    assert {:ok, _} = Rooms.nominate("lobby", "c", pid)
    assert {:ok, _} = Rooms.rename(id, "R", pid)
    assert {:ok, _} = Rooms.change({:move, "a", id}, pid)
    assert {:ok, _} = Rooms.change({:move, "b", id}, pid)
    :ok = Rooms.purge("b", pid)
    pid = restart(ctx, pid)
    expected = %{id => "a", "lobby" => "c"}
    assert {:ok, %{representatives: ^expected}} = Rooms.snapshot(pid)
    assert {:ok, _} = Rooms.change({:delete, id}, pid)
    assert {:error, :unknown_room} = Rooms.nominate(id, nil, pid)

    assert [{:room_representatives_v1, %{"lobby" => "c"}}] ==
             :dets.lookup(ctx.name, :room_representatives_v1)

    assert :ok = Rooms.purge("c", pid)
    restart(ctx, pid)
    assert Rooms.snapshot(ctx.name) == {:ok, @lobby_only}
  end

  for clear? <- [false, true] do
    test "old membership and stale choices on re-entry, explicit clear #{clear?}" do
      ctx = names()
      invalid = %{"gone" => "a", "r" => "a", "lobby" => "bad id"}
      store_raw(ctx, [{:rooms_v1, %{"r" => "Blue"}, %{}}, {:room_representatives_v1, invalid}])
      {pid, log} = capture_start_log(ctx)
      assert log =~ "3 malformed representative"
      assert [{_, ^invalid}] = :dets.lookup(ctx.name, :room_representatives_v1)

      if unquote(clear?) do
        assert {:ok, _} = Rooms.nominate("r", nil, pid)

        assert :dets.lookup(ctx.name, :room_representatives_v1) == [
                 {:room_representatives_v1, %{}}
               ]
      end

      assert {:ok, _} = Rooms.change({:move, "a", "r"}, pid)
      restart(ctx, pid)
      assert {:ok, %{representatives: choices}} = Rooms.snapshot(ctx.name)
      assert choices == %{}
    end
  end

  test "every ordinary write cleans the index before the primary and times" do
    ctx = names()
    store_raw(ctx, {:rooms_v1, %{"r" => "R"}, %{"a" => "r"}})

    pid =
      start(ctx,
        between_writes: fn table ->
          [{:room_representatives_v1, %{}}] = :dets.lookup(table, :room_representatives_v1)
          :ok
        end
      )

    for command <- [
          fn -> Rooms.create("New", pid) end,
          fn -> Rooms.rename("r", "Again", pid) end,
          fn -> Rooms.purge("a", pid) end,
          fn -> Rooms.change({:delete, "r"}, pid) end
        ] do
      :ok = :dets.insert(ctx.name, {:room_representatives_v1, %{"gone" => "a"}})
      assert command.() != {:error, :rooms_unavailable}
      assert [{:room_representatives_v1, %{}}] == :dets.lookup(ctx.name, :room_representatives_v1)
    end
  end

  test "a broken index preserves members, a repeated choice repairs a failed purge" do
    ctx = names()
    store_raw(ctx, [{:rooms_v1, %{"r" => "R"}, %{"a" => "r"}}, {:room_representatives_v1, 1}])
    {flag, sync} = failing_sync(:real)
    {pid, log} = capture_start_log(ctx, sync_fun: sync)
    assert log =~ "cannot read representatives"
    assert {:ok, _} = Rooms.nominate("r", "a", pid)
    Agent.update(flag, fn _ -> {:error, :enospc} end)
    assert {:error, :rooms_unavailable} = Rooms.purge("a", pid)
    assert [{:room_representatives_v1, %{}}] == :dets.lookup(ctx.name, :room_representatives_v1)
    assert {:ok, %{representatives: %{"r" => "a"}}} = Rooms.snapshot(pid)
    assert {:ok, _} = Rooms.nominate("r", "a", pid)

    assert [{:room_representatives_v1, %{"r" => "a"}}] ==
             :dets.lookup(ctx.name, :room_representatives_v1)

    assert {:ok, _} = Rooms.rename("r", "Again", pid)
    pid = restart(ctx, pid)
    assert {:ok, %{representatives: %{"r" => "a"}}} = Rooms.snapshot(pid)
    assert {:ok, _} = Rooms.nominate("r", nil, pid)
    assert {:ok, %{representatives: choices}} = Rooms.snapshot(pid)
    assert choices == %{}
  end

  test "a missing endpoint is silent on boot and logged after a successful save" do
    ctx = names()
    {pid, log} = capture_start_log(ctx, announce: fn _ -> exit(:down) end)
    refute log =~ "announcement failed"
    {{:ok, _}, log} = capture_store_log(pid, fn -> Rooms.nominate("lobby", "a", pid) end)
    assert log =~ "rooms: announcement failed"
    restart(ctx, pid)
    assert {:ok, %{representatives: %{"lobby" => "a"}}} = Rooms.snapshot(ctx.name)
  end

  test "a store that is not running answers the same way" do
    assert Rooms.snapshot(:rooms_not_running) == :unavailable
    assert Rooms.same_room("a", "b", :rooms_not_running) == {:error, :rooms_unavailable}

    assert Rooms.change({:move, "a", "lobby"}, :rooms_not_running) ==
             {:error, :room_change_unconfirmed}
  end
end
