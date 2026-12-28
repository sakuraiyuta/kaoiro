defmodule KaoiroServer.MattersTest do
  use ExUnit.Case, async: false
  import ExUnit.CaptureLog
  alias KaoiroServer.{Matters, Rooms, TestStores, TransportLimits}

  @moduletag :tmp_dir
  @open %{"room_id" => "lobby", "title" => "start"}
  @stamp "2026-01-01T00:00:00.000000Z"

  setup %{tmp_dir: dir} do
    on_exit(&TestStores.reset!/0)
    %{path: Path.join(dir, "record")}
  end

  defp start(path, opts \\ []) do
    start_supervised!({Matters, [name: nil, path: path] ++ opts})
  end

  defp snapshot(pid) do
    Matters.baseline(pid)
    assert_receive {:matters_snapshot, view}, KaoiroServer.TestTimeouts.store_step()
    view
  end

  defp save(pid, event \\ "open_matter", params \\ @open) do
    assert {:ok, %{"matter" => row}} = Matters.request(event, params, pid)
    row
  end

  defp list(pid, params) do
    assert {:ok, page} = Matters.request("list_matters", params, pid)
    page
  end

  defp row(room \\ "lobby", closed \\ nil) do
    %{
      "id" => Rooms.new_id(),
      "title" => "stored",
      "room_id" => room,
      "room_name" => nil,
      "opened_at" => @stamp,
      "goal" => nil,
      "closed_at" => closed
    }
  end

  defp encode(rows), do: Jason.encode!(%{"format" => 1, "matters" => rows})

  test "the default owner uses this run's file and reset removes it" do
    dir = Path.dirname(Application.fetch_env!(:kaoiro_server, :rooms_path))
    "kaoiro_test_dets_" <> nonce = Path.basename(dir)
    path = Path.join(dir, "kaoiro_test_matters_#{nonce}.json")
    assert Application.fetch_env!(:kaoiro_server, :matters_path) == path
    stored = save(Matters)
    assert Jason.decode!(File.read!(path)) == %{"format" => 1, "matters" => [stored]}
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, Matters)
    {:ok, pid} = Supervisor.restart_child(KaoiroServer.Supervisor, Matters)
    assert snapshot(pid) == %{"matters" => [stored]}
    TestStores.reset!()
    refute File.exists?(path)
    assert snapshot(Matters) == %{"matters" => []}
  end

  test "a racing open observes the room once and remains closable after deletion", %{path: path} do
    pid = start(path)
    {:ok, %{room_id: id}} = Rooms.create("Original")
    :sys.suspend(pid)

    tasks =
      for _ <- 1..2 do
        Task.async(fn -> Matters.request("open_matter", %{@open | "room_id" => id}, pid) end)
      end

    try do
      assert_queued(pid, 2)
      {:ok, _} = Rooms.rename(id, "Renamed")
      {:ok, _} = Rooms.change({:delete, id})
    after
      :sys.resume(pid)
    end

    assert [{:error, :matter_already_open}, {:ok, %{"matter" => opened}}] =
             Enum.sort(Task.await_many(tasks))

    assert opened["room_name"] == "Original"
    assert opened["opened_at"] =~ ~r/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/
    args = %{"matter_id" => opened["id"]}
    edited = save(pid, "update_matter", Map.put(args, "goal", "check"))
    assert edited == %{opened | "goal" => "check"}
    stop_supervised!(Matters)
    pid = start(path)
    assert %{"matters" => [^edited]} = snapshot(pid)
    closed = save(pid, "close_matter", args)
    assert byte_size(closed["closed_at"]) == 27
    stop_supervised!(Matters)
    pid = start(path)
    assert %{"matters" => []} = snapshot(pid)
    assert list(pid, %{"room_id" => id}) == %{"matters" => [closed], "next" => nil}
  end

  defp assert_queued(pid, count, attempts \\ 1000)
  defp assert_queued(_, _, 0), do: flunk("calls did not reach the owner")

  defp assert_queued(pid, count, attempts) do
    case Process.info(pid, :message_queue_len) do
      {:message_queue_len, ^count} ->
        :ok

      _ ->
        receive do
        after
          1 -> assert_queued(pid, count, attempts - 1)
        end
    end
  end

  test "no-op edit and repeated close neither write nor announce", %{path: path} do
    parent = self()

    io = fn op, args ->
      if op == :open, do: send(parent, :write)
      apply(:file, op, args)
    end

    pid =
      start(path,
        io: io,
        announce: fn _ ->
          send(parent, :push)
          :ok
        end
      )

    assert_received :push
    first = save(pid)
    assert_received :write
    assert_received :push
    args = %{"matter_id" => first["id"]}
    assert save(pid, "update_matter", Map.put(args, "title", " start ")) == first
    refute_received :write
    refute_received :push
    closed = save(pid, "close_matter", args)
    assert_received :write
    assert_received :push
    assert save(pid, "close_matter", args) == closed
    refute_received :write
    refute_received :push
    refute save(pid)["id"] == first["id"]
  end

  test "200 opens fit even with escaped fields, duplicate precedes cap", %{path: path} do
    title = String.duplicate("\"" <> "\u20dd", 64)
    goal = String.duplicate("\"", 4096)

    for n <- 1..201 do
      id = String.pad_leading(to_string(n), 128, "\"")
      {:ok, _} = Rooms.change({:put, id, title})
    end

    params = fn n ->
      %{
        "title" => title,
        "goal" => goal,
        "room_id" => String.pad_leading(to_string(n), 128, "\"")
      }
    end

    pid = start(path)
    for n <- 1..200, do: save(pid, "open_matter", params.(n))
    assert {:error, :matter_already_open} = Matters.request("open_matter", params.(1), pid)
    assert {:error, :too_many_open_matters} = Matters.request("open_matter", params.(201), pid)
    assert %{"matters" => rows} = snapshot(pid)
    assert length(rows) == 200
    assert Enum.all?(rows, &(&1["room_name"] == title and &1["goal"] == goal))

    assert TransportLimits.snapshot_frame_fits?(
             "matters_snapshot",
             Map.put(snapshot(pid), "version", "0")
           )

    stop_supervised!(Matters)
    assert snapshot(start(path)) == %{"matters" => rows}
    page = Enum.take(rows, 100) |> Enum.map(&%{&1 | "closed_at" => @stamp})
    reply = %{"matters" => page, "next" => List.last(page)["id"]}
    assert TransportLimits.reply_frame_fits?("agents:lobby", reply)
  end

  test "exactly 100 closed matters fill the last page without a cursor", %{path: path} do
    closed = for _ <- 1..100, do: row("lobby", @stamp)
    File.write!(path, encode(closed))
    assert list(start(path), %{}) == %{"matters" => closed, "next" => nil}
  end

  @tag timeout: 90_000
  test "walk a frame-spanning history in file order across a close and restart", %{path: path} do
    closed =
      for n <- 1..1001 do
        time = if n == 2, do: "2027-01-01T00:00:00.000000Z", else: @stamp
        %{row("lobby", time) | "goal" => String.duplicate("\"", 4096)}
      end

    other = row("other", @stamp)
    history = [other | closed]
    open = row()
    File.write!(path, encode([open | history]))
    assert File.stat!(path).size > TransportLimits.max_frame_bytes()
    pid = start(path)
    filter = %{"room_id" => "lobby"}
    first = list(pid, filter)
    assert length(first["matters"]) == 100
    assert first["next"] == List.last(first["matters"])["id"]
    assert TransportLimits.reply_frame_fits?("agents:lobby", first)

    assert {:error, :unknown_matter} =
             Matters.request("list_matters", Map.put(filter, "after", other["id"]), pid)

    assert {:error, :unknown_matter} =
             Matters.request("list_matters", %{"after" => open["id"]}, pid)

    head = save(pid, "close_matter", %{"matter_id" => open["id"]})
    save(pid)
    stop_supervised!(Matters)
    pid = start(path)
    assert first["matters"] ++ walk(pid, Map.put(filter, "after", first["next"])) == closed
    assert walk(pid, %{}) == [head | history]
    assert list(pid, %{"room_id" => "other"}) == %{"matters" => [other], "next" => nil}
  end

  defp walk(pid, params) do
    case list(pid, params) do
      %{"matters" => rows, "next" => nil} ->
        rows

      %{"matters" => rows, "next" => id} ->
        assert length(rows) == 100 and List.last(rows)["id"] == id
        rows ++ walk(pid, Map.put(params, "after", id))
    end
  end

  defp fault(stage, effect) do
    fn op, args ->
      if op == stage and not Process.get(:faulted, false) do
        Process.put(:faulted, true)
        effect.(args)
      else
        apply(:file, op, args)
      end
    end
  end

  defp observer(parent),
    do: fn message ->
      send(parent, {:published, message})
      :ok
    end

  for stage <- [:open, :change_mode, :write, :sync, :close] do
    @tag stage: stage
    test "failed #{stage} keeps the file and permits a later save", %{path: path, stage: stage} do
      bytes = encode([row("other")])
      File.write!(path, bytes)
      parent = self()

      io =
        fault(stage, fn args ->
          send(parent, :failed)
          if stage == :close, do: apply(:file, :close, args)
          {:error, :enospc}
        end)

      pid = start(path, io: io, announce: observer(parent))
      before = snapshot(pid)
      assert_received {:published, ^before}
      assert {:error, :matter_not_saved} = Matters.request("open_matter", @open, pid)
      assert_received :failed
      assert snapshot(pid) == before
      refute_received {:published, _}
      assert File.read!(path) == bytes
      assert File.ls!(Path.dirname(path)) == ["record"]
      stored = save(pid)
      assert_received {:published, %{"matters" => [^stored, _]}}
      assert Bitwise.band(File.stat!(path).mode, 0o777) == 0o600
      assert Bitwise.band(File.stat!(Path.dirname(path)).mode, 0o777) == 0o700
    end
  end

  test "exclusive create neither overwrites nor cleans another attempt", %{path: path} do
    parent = self()

    io =
      fault(:open, fn [tmp, modes] ->
        File.write!(tmp, "residue")
        send(parent, {:existing, tmp})
        :file.open(tmp, modes)
      end)

    pid = start(path, io: io)
    assert {:error, :matter_not_saved} = Matters.request("open_matter", @open, pid)
    assert_received {:existing, tmp}
    assert Path.dirname(tmp) == Path.dirname(path)
    refute File.exists?(path)
    save(pid)
    assert File.read!(tmp) == "residue"
  end

  for replaced <- [false, true] do
    @tag replaced: replaced
    test "uncertain rename retires memory, replacement=#{replaced}", %{
      path: path,
      replaced: replaced
    } do
      old = row("other")
      File.write!(path, encode([old]))

      io =
        fault(:rename, fn args ->
          if replaced do
            :ok = apply(:file, :rename, args)
            raise "private detail"
          end

          {:error, :eio}
        end)

      pid = start(path, io: io, announce: observer(self()))
      assert_received {:published, %{"matters" => [^old]}}

      log =
        capture_log(fn ->
          assert {:error, :matter_change_unconfirmed} = Matters.request("open_matter", @open, pid)
        end)

      assert log =~ "rename unconfirmed"
      refute log =~ "private detail"
      assert_received {:published, %{"unavailable" => true}}
      bytes = File.read!(path)
      unavailable(pid)
      assert File.read!(path) == bytes
      stop_supervised!(Matters)
      rows = snapshot(start(path))["matters"]
      if replaced, do: assert([%{"title" => "start"}, ^old] = rows), else: assert(rows == [old])
    end
  end

  defp unavailable(pid) do
    assert snapshot(pid) == %{"unavailable" => true}
    assert {:error, :matters_unavailable} = Matters.request("list_matters", %{}, pid)
    assert {:error, :matters_unavailable} = Matters.request("open_matter", @open, pid)
  end

  test "a stopped owner leaves writes unconfirmed and reads unavailable", %{path: path} do
    pid = start(path)
    stop_supervised!(Matters)
    assert {:error, :matter_change_unconfirmed} = Matters.request("open_matter", @open, pid)
    assert {:error, :matters_unavailable} = Matters.request("list_matters", %{}, pid)
  end

  test "an lstat error other than absence keeps the store unavailable", %{tmp_dir: dir} do
    path = Path.join(dir, String.duplicate("x", 256))
    assert {:error, :enametoolong} = File.lstat(path)
    unavailable(start(path))
  end

  test "startup rejects the whole document and never repairs it", %{path: path} do
    r = row()

    bad = [
      "bad",
      String.slice(encode([r]), 0..-2//1),
      "[]",
      ~s({"format":1.0,"matters":[]}),
      ~s({"format":2,"matters":[]}),
      ~s({"format":1,"matters":[],"more":1}),
      encode(%{}),
      encode([nil]),
      encode([r, Map.delete(row("other"), "goal")]),
      encode([Map.put(r, "extra", 1)]),
      encode([Map.put(Map.delete(r, "goal"), "other", nil)]),
      encode([r, %{r | "closed_at" => @stamp}]),
      encode([r, row()]),
      encode(for n <- 1..201, do: row(to_string(n)))
    ]

    fields =
      for {key, values} <- [
            {"id", ["AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", String.duplicate("x", 36), nil]},
            {"room_id", ["", nil, String.duplicate("x", 129)]},
            {"room_name", [true, String.duplicate("x", 257)]},
            {"goal", [0, String.duplicate("x", 4097)]},
            {"title", [nil, String.duplicate("x", 257)]},
            {"opened_at", [nil, @stamp <> "!"]},
            {"closed_at", [false, @stamp <> "!"]}
          ],
          value <- values,
          do: encode([Map.put(r, key, value)])

    for bytes <- bad ++ fields do
      File.write!(path, bytes)
      unavailable(start(path))
      assert File.read!(path) == bytes
      stop_supervised!(Matters)
    end
  end

  test "unreadable after stat, failed validation, symlink and non-file stay unavailable", %{
    path: path
  } do
    bytes = encode([row()])

    for opts <- [
          [io: fault(:read_file, fn _ -> {:error, :enoent} end)],
          [validate: fn _ -> raise "invalid" end]
        ] do
      File.write!(path, bytes)
      pid = start(path, opts)
      unavailable(pid)
      assert File.read!(path) == bytes
      File.rm!(path)
      unavailable(pid)
      refute File.exists?(path)
      stop_supervised!(Matters)
    end

    File.write!(path <> ".real", bytes)
    File.ln_s!(path <> ".real", path)
    unavailable(start(path))
    assert File.read!(path <> ".real") == bytes
    stop_supervised!(Matters)
    File.rm!(path)
    File.mkdir!(path)
    unavailable(start(path))
    stop_supervised!(Matters)
    unavailable(start(path <> ".real/child"))
  end

  test "logs distinguish absence, zero and restored counts without exposing data", %{path: path} do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :info)
    assert capture_log(fn -> start(path) end) =~ "matters: absent"
    stop_supervised!(Matters)
    File.write!(path, encode([]))
    assert capture_log(fn -> start(path) end) =~ "loaded open=0 closed=0"
    stop_supervised!(Matters)
    r = %{row() | "title" => String.duplicate("q", 256), "goal" => "hidden-marker"}
    File.write!(path, encode([r, row("old", @stamp)]))
    {pid, log} = with_log(fn -> start(path) end)
    assert log =~ "loaded open=1 closed=1"
    refute log =~ "hidden-marker"
    refute inspect(:sys.get_status(pid), limit: :infinity) =~ "hidden-marker"

    assert save(pid, "update_matter", %{"matter_id" => r["id"], "goal" => nil}) == %{
             r
             | "goal" => nil
           }

    assert Matters.format_status(%{state: r, message: r, reason: r, log: [r]}) ==
             %{state: :redacted, message: :redacted, reason: :redacted, log: []}
  end

  test "announcement failure cannot undo a save", %{path: path} do
    pid = start(path, announce: fn _ -> throw(:failed) end)
    saved = save(pid)
    stop_supervised!(Matters)
    assert snapshot(start(path)) == %{"matters" => [saved]}
  end

  test "an invisible title is refused on input only", %{path: path} do
    blank = "\u3164"
    {:ok, %{room_id: room}} = Rooms.create(blank)
    old = %{row("other") | "title" => blank}
    File.write!(path, encode([old]))
    pid = start(path)
    args = %{"matter_id" => old["id"]}

    for text <- [blank, "\u2800", "\u200B \u200D"] do
      open = %{"room_id" => room, "title" => text}
      assert {:error, :invalid_title} = Matters.request("open_matter", open, pid)
      update = Map.put(args, "title", text)
      assert {:error, :invalid_title} = Matters.request("update_matter", update, pid)
    end

    # The stored title and the copied room name are not looked at.
    edited = save(pid, "update_matter", Map.put(args, "goal", "check"))
    assert edited == %{old | "goal" => "check"}
    opened = save(pid, "open_matter", %{"room_id" => room, "title" => "👩\u200D💻"})
    assert %{"room_name" => ^blank, "title" => "👩\u200D💻"} = opened
    stop_supervised!(Matters)
    assert snapshot(start(path)) == %{"matters" => [opened, edited]}
  end

  test "invalid UTF-8 is rejected before touching a store" do
    for {key, reason} <- [
          {"title", :invalid_title},
          {"room_id", :unknown_room},
          {"goal", :invalid_goal}
        ] do
      assert {:error, ^reason} = Matters.request("open_matter", Map.put(@open, key, <<255>>))
    end
  end

  test "reset refuses paths outside this run or with a different basename", %{path: other} do
    path = Application.fetch_env!(:kaoiro_server, :matters_path)

    for wrong <- [
          other <> ".json",
          Path.join(Path.dirname(other), Path.basename(path)),
          Path.join(Path.dirname(path), "other.json")
        ] do
      Application.put_env(:kaoiro_server, :matters_path, wrong)

      try do
        assert_raise MatchError, &TestStores.reset!/0
      after
        Application.put_env(:kaoiro_server, :matters_path, path)
      end
    end
  end
end
