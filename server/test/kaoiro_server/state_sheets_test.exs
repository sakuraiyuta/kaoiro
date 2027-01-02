defmodule KaoiroServer.StateSheetsTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog

  alias KaoiroServer.{
    AgentDirectory,
    DeliveryStates,
    Matters,
    OperatorQuestions,
    PanelCatalog,
    Rooms,
    StateSheetFile,
    StateSheetSupervisor,
    StateSheets,
    TestStores,
    TestTimeouts,
    TokenDenylist,
    WholeFile
  }

  alias KaoiroServerWeb.SheetEvents

  @moduletag :tmp_dir
  @moduletag capture_log: true
  @gap "none:room:lobby"
  @author "alpha"
  @lobby {:room, "lobby"}

  setup %{tmp_dir: dir} do
    %{dir: Path.join(dir, "sheets"), b: bind(@author)}
  end

  defp bind(id) do
    AgentDirectory.record(id, "example", "Name " <> id)
    {_, token} = DeliveryStates.bind_resync(id, "gen", self())
    {id, "gen", {self(), token}, DeliveryStates.incarnation(id)}
  end

  defp open(room \\ "lobby") do
    assert {:ok, %{"matter" => %{"id" => id}}} =
             Matters.request("open_matter", %{"room_id" => room, "title" => "test"})

    id
  end

  defp close_matter(id) do
    assert {:ok, _} = Matters.request("close_matter", %{"matter_id" => id})
  end

  defp report(target, revision \\ 0) do
    {:report,
     %{
       "target" => target,
       "revision" => revision,
       "sheet_content" => %{"reached" => "private report"}
     }}
  end

  @content %{"title" => "private panel", "blocks" => [%{"text" => "OK"}]}
  @with_panel {:with_panel, :own}

  defp panel(target, revision \\ 0) do
    {:panel, %{"target" => target, "panel_revision" => revision, "panel_content" => @content}}
  end

  defp start(dir, opts \\ []) do
    start_supervised!({StateSheets, Keyword.merge([name: nil, path: dir], opts)})
  end

  defp io(operation, run) do
    fn
      ^operation, args -> run.(args)
      op, args -> apply(:file, op, args)
    end
  end

  defp pause(dir, op, name \\ nil) do
    parent = self()

    start(dir,
      name: name,
      io:
        io(op, fn args ->
          send(parent, :paused)

          receive do
            :proceed -> apply(:file, op, args)
          end
        end)
    )
  end

  defp receive_result(request) do
    assert {:reply, result} = :gen_server.receive_response(request, TestTimeouts.store_step())
    result
  end

  test "default owner writes only the bound row, publishes after save and resets inside its branch",
       %{b: b} do
    branch = Process.whereis(StateSheetSupervisor)
    owner = Process.whereis(StateSheets)
    assert is_pid(branch) and is_pid(owner)
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    assert {:ok, %{row: nil, revision: 0, target: @gap}} = StateSheets.agent(b, :own)
    assert {:ok, %{revision: 1}} = StateSheets.agent(b, report(@gap))
    assert_receive {:state_sheet_changed, {"lobby", @gap}, row, []}, TestTimeouts.store_step()
    assert row["agent_id"] == @author
    assert row["display_name"] == "Name alpha"
    assert row["reached"] == "private report"
    assert {:ok, _, 0} = DateTime.from_iso8601(row["reported_at"])
    assert {:ok, %{row: ^row}} = StateSheets.agent(b, :own)
    assert {:ok, view} = StateSheets.agent(b, :target)
    assert view == %{target: @gap, revision: 1}
    assert {:ok, %{row: nil}} = StateSheets.agent(bind("other"), :own)
    dir = Application.fetch_env!(:kaoiro_server, :state_sheets_path)
    path = Path.join(dir, "g-bG9iYnk.json")
    assert Bitwise.band(File.stat!(dir).mode, 0o777) == 0o700
    assert Bitwise.band(File.stat!(path).mode, 0o777) == 0o600
    assert Jason.decode!(File.read!(path))["rows"] == [row]

    TestStores.reset!()
    assert Process.whereis(StateSheetSupervisor) == branch
    refute Process.whereis(StateSheets) == owner
    assert_receive :state_sheet_reset, TestTimeouts.store_step()
    assert {:ok, %{rows: []}} = StateSheets.read(@lobby)
  end

  test "malformed requests cannot crash the owner or the matter service", %{b: b} do
    owner = Process.whereis(StateSheets)
    matters = Process.whereis(Matters)

    for _ <- 1..5 do
      assert {:error, :sheet_unavailable} = StateSheets.read({:room, nil})
      assert {:error, :sheet_unavailable} = StateSheets.agent(b, :unexpected)
    end

    assert Process.whereis(StateSheets) == owner
    assert Process.whereis(Matters) == matters
    assert {:ok, _} = Matters.request("list_matters", %{})
  end

  test "a stale binding and a revoked agent cannot even read metadata", %{b: b} do
    {id, gen, {pid, token}, inc} = b

    for old <- [{id, gen, {pid, "old"}, inc}, {id, gen, {pid, token}, "old"}] do
      assert {:error, :agent_leaving} = StateSheets.agent(old, :target)
      assert {:error, :agent_leaving} = StateSheets.agent(old, report(@gap))
    end

    TokenDenylist.revoke(id)
    assert {:error, :agent_revoked} = StateSheets.agent(b, :own)
    assert {:error, :agent_revoked} = StateSheets.agent(b, report(@gap))
  end

  test "use the ID without a directory entry and never persist unreadable metadata", %{b: b} do
    AgentDirectory.delete(@author)
    assert {:ok, _} = StateSheets.agent(b, report(@gap))
    assert {:ok, %{row: %{"display_name" => @author}}} = StateSheets.agent(b, :own)
    AgentDirectory.record(@author, "example", String.duplicate("x", 257))
    assert {:error, :sheet_unavailable} = StateSheets.agent(b, report(@gap, 1))
    assert {:ok, %{revision: 1}} = StateSheets.agent(b, :own)
  end

  test "a gap cannot follow a matter, and a matter never follows a move", %{b: b} do
    assert {:ok, _} = StateSheets.agent(b, report(@gap))
    id = open()
    assert {:ok, %{target: ^id, rows: []}} = StateSheets.read(@lobby)

    assert {:error, :stale_target, %{target: ^id, revision: 0}} =
             StateSheets.agent(b, report(@gap))

    assert {:error, :matter_open} = StateSheets.read({:closed, id})
    assert {:error, :unknown_matter} = StateSheets.read({:closed, Rooms.new_id()})
    assert {:ok, %{revision: 1}} = StateSheets.agent(b, report(id))
    {:ok, %{room_id: room}} = Rooms.create("Elsewhere")
    {:ok, _} = Rooms.change({:move, @author, room})

    assert StateSheets.agent(b, report(id, 1)) ==
             {:error, :stale_target, %{target: "none:room:" <> room, revision: 0}}

    assert {:ok, %{rows: [row]}} = StateSheets.read(@lobby)
    {:ok, _} = Rooms.change({:move, @author, "lobby"})
    assert {:ok, %{row: ^row}} = StateSheets.agent(b, :own)
    close_matter(id)
    assert {:ok, %{rows: [^row]}} = StateSheets.read({:closed, id})
    assert {:ok, %{rows: [], target: gap}} = StateSheets.read(@lobby)
    assert gap == "none:closed:" <> id

    assert {:error, :stale_target, %{target: ^gap, revision: 0}} =
             StateSheets.agent(b, report(id, 1))

    assert {:ok, %{revision: 1}} = StateSheets.agent(b, report(gap))
  end

  test "deleted rooms keep only matter reads", %{b: b} do
    {:ok, %{room_id: room}} = Rooms.create("Temporary")
    {:ok, _} = Rooms.change({:move, @author, room})
    id = open(room)
    assert {:ok, _} = StateSheets.agent(b, report(id))
    {:ok, _} = Rooms.change({:delete, room})
    assert {:ok, %{rows: [row]}} = StateSheets.read({:room, room})

    assert {:error, :stale_target, %{target: @gap, revision: 0}} =
             StateSheets.agent(b, report(id, 1))

    close_matter(id)
    assert {:error, :unknown_room} = StateSheets.read({:room, room})
    assert {:ok, %{room_id: ^room, rows: [^row]}} = StateSheets.read({:closed, id})
  end

  test "membership is recomputed on gap writes, including offline authors", %{b: b} do
    assert {:ok, _} = StateSheets.agent(b, report(@gap))

    for id <- ~w(offline moved deleted revoked) do
      assert {:ok, _} = StateSheets.agent(bind(id), report(@gap))
    end

    {:ok, %{room_id: room}} = Rooms.create("Elsewhere")
    {:ok, _} = Rooms.change({:move, "moved", room})
    AgentDirectory.delete("deleted")
    TokenDenylist.revoke("revoked")
    assert {:ok, %{rows: before}} = StateSheets.read(@lobby)
    assert length(before) == 5
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    assert {:ok, %{revision: 6}} = StateSheets.agent(b, report(@gap, 1))
    assert_receive {:state_sheet_changed, _, _, removed}, TestTimeouts.store_step()
    assert Enum.sort(removed) == ~w(deleted moved revoked)
    assert {:ok, %{rows: rows}} = StateSheets.read(@lobby)
    assert Enum.sort(Enum.map(rows, & &1["agent_id"])) == ~w(alpha offline)
  end

  test "concurrent writes cannot both replace the same revision", %{b: b} do
    req = {:agent, b, report(@gap)}
    first = :gen_server.send_request(StateSheets, req)
    second = :gen_server.send_request(StateSheets, req)
    assert {:ok, %{revision: 1}} = receive_result(first)
    assert {:error, :stale_revision, %{target: @gap, revision: 1}} = receive_result(second)
  end

  test "panels and reports serialize independently and only expose the caller's content", %{b: b} do
    owner = Process.whereis(StateSheets)
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    assert {:ok, %{panel: nil, panel_revision: 0}} = StateSheets.agent(b, @with_panel)
    first = StateSheets.request(owner, {:agent, b, panel(@gap)})
    report = StateSheets.request(owner, {:agent, b, report(@gap)})
    second = StateSheets.request(owner, {:agent, b, panel(@gap)})
    assert {:ok, %{panel_revision: 1}} = receive_result(first)
    assert {:ok, %{revision: 1}} = receive_result(report)
    assert {:error, :stale_revision, %{target: @gap, panel_revision: 1}} = receive_result(second)
    assert_received {:panel_changed, {"lobby", @gap}, row, []}
    assert row["agent_id"] == @author
    assert {:ok, _, 0} = DateTime.from_iso8601(row["reported_at"])
    assert {:ok, %{rows: [_], panels: [^row]}} = StateSheets.read(@lobby)

    assert {:ok, %{panel: @content, panel_revision: 1, row: %{"revision" => 1}}} =
             StateSheets.agent(b, @with_panel)

    assert {:ok, %{panel: nil, panel_revision: 0}} = StateSheets.agent(bind("other"), @with_panel)
    assert {:ok, %{panel_revision: 2}} = StateSheets.agent(b, panel(@gap, 1))
    assert {:ok, %{revision: 1} = view} = StateSheets.agent(b, :own)
    refute Map.has_key?(view, :panel)
    id = open()
    assert {:ok, %{panels: []}} = StateSheets.read(@lobby)

    assert {:error, :stale_target, %{target: ^id, panel_revision: 0}} =
             StateSheets.agent(b, panel(@gap))

    close_matter(id)
    assert {:ok, %{panels: []}} = StateSheets.read(@lobby)
  end

  @with_v2 {:with_panel, {:v2, :own}}
  @since %{"state" => "done", "since" => "2020-01-01T09:00:45+09:00"}
  @done %{"state" => "done", "at" => "2020-01-01T00:00:45Z", "source" => "author"}
  @stopped %{"state" => "stopped", "reason" => "Needs input"}

  defp table(cells) do
    stages = for i <- 1..length(cells), do: %{"key" => "#{i}", "name" => "Stage #{i}"}
    row = %{"key" => "job", "title" => "Job", "agent_id" => nil, "cells" => cells}
    work = %{"stages" => stages, "rows" => [row]}
    %{"title" => "Jobs", "blocks" => [%{"text" => "Start"}, work]}
  end

  defp v2(target, revision \\ 0, content \\ table([@since, "active"])) do
    {:panel, params} = panel(target, revision)
    {:panel, {:v2, %{params | "panel_content" => content}}}
  end

  test "mixed panels keep both time sources across publication, restart and replacement",
       %{b: b, dir: dir} do
    id = open()
    other = bind("other")
    server = start(dir)
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    assert {:ok, _} = StateSheets.agent(other, panel(id), server)
    assert_received {:panel_changed, {"lobby", ^id}, v1, []}
    assert {:ok, _} = StateSheets.agent(b, panel(id), server)
    assert_received {:panel_changed, _, _, []}

    input = table([@since, "active", @stopped, nil])
    assert {:ok, %{panel_revision: 2}} = StateSheets.agent(b, v2(id, 1, input), server)
    assert_received {:panel_changed, {"lobby", ^id} = key, row, []}
    assert row["catalog_id"] == PanelCatalog.v2_id()
    assert row["agent_id"] == @author
    at = String.slice(row["reported_at"], 0, 19) <> "Z"
    active = %{"state" => "active", "source" => "server", "at" => at}
    assert row["panel_content"] == table([@done, active, @stopped, nil])
    path = StateSheetFile.path(dir, key, :panel)
    bytes = File.read!(path)
    assert %{"format" => 1, "rows" => saved} = Jason.decode!(bytes)
    assert Enum.sort(saved) == Enum.sort([v1, row])

    stop_supervised!(StateSheets)
    server = start(dir)
    assert {:ok, %{panels: loaded} = sheet} = StateSheets.read(@lobby, server)
    assert Enum.sort(loaded) == Enum.sort(saved)
    display = SheetEvents.panel_change(key, row, [])["row"]
    assert display in SheetEvents.snapshot(sheet)["panels"]
    assert display["text"] =~ "2020-01-01 00:00 UTC (author)"
    assert {:ok, %{panel_revision: 2, panel: view}} = StateSheets.agent(b, @with_v2, server)
    assert view == table([%{@since | "since" => @done["at"]}, "active", @stopped, nil])
    assert {:ok, %{panel: @content}} = StateSheets.agent(other, @with_v2, server)
    assert File.read!(path) == bytes

    changed = table(["done", "active", "done", nil])
    assert {:ok, %{panel_revision: 3}} = StateSheets.agent(b, v2(id, 2, changed), server)
    assert_received {:panel_changed, ^key, next, []}
    now = String.slice(next["reported_at"], 0, 19) <> "Z"
    done = %{"state" => "done", "source" => "server", "at" => now}
    assert next["panel_content"] == table([@done, active, done, nil])
    assert {:ok, %{panels: updated}} = StateSheets.read(@lobby, server)
    assert Enum.sort(updated) == Enum.sort([v1, next])
    close_matter(id)
    assert {:ok, %{panels: closed}} = StateSheets.read({:closed, id}, server)
    assert Enum.sort(closed) == Enum.sort(updated)
    assert {:ok, %{panel: nil, panel_revision: 0}} = StateSheets.agent(b, @with_v2, server)
  end

  test "expanded times and author readback do not count against the input budget", %{b: b} do
    cells = List.duplicate(@since, 6)
    [text, block] = table(cells)["blocks"]
    [row] = block["rows"]
    rows = for i <- 1..20, do: %{row | "key" => "#{i}"}
    input = %{"title" => "Work", "blocks" => [text, %{block | "rows" => rows}]}
    assert {:ok, %{panel_revision: 1}} = StateSheets.agent(b, v2(@gap, 0, input))

    expanded =
      Enum.map(rows, fn r ->
        %{r | "agent_id" => String.duplicate("a", 256), "cells" => List.duplicate("done", 6)}
      end)

    update = %{input | "blocks" => [text, %{block | "rows" => expanded}]}
    assert {:ok, %{panel_revision: 2}} = StateSheets.agent(b, v2(@gap, 1, update))
    assert {:ok, %{panels: [saved]}} = StateSheets.read(@lobby)
    assert byte_size(Jason.encode!(saved["panel_content"])) > 10_240
    assert {:ok, %{panel: view}} = StateSheets.agent(b, @with_v2)
    assert byte_size(Jason.encode!(view)) > 10_240
    assert {:error, :too_large, %{limit: 10_240}} = StateSheets.agent(b, v2(@gap, 2, view))
    assert {:ok, %{panel_revision: 3}} = StateSheets.agent(b, v2(@gap, 2, update))
  end

  test "a legacy author cannot see or replace their own v2 panel even with its revision", %{b: b} do
    other = bind("other")
    assert {:ok, %{revision: 1}} = StateSheets.agent(b, report(@gap))
    assert {:ok, %{panel_revision: 1}} = StateSheets.agent(b, v2(@gap))
    assert {:ok, report} = StateSheets.agent(b, :own)
    assert {:ok, view} = StateSheets.agent(b, @with_panel)
    assert view == Map.put(report, :panel_unavailable, true)
    assert {:ok, %{panel_revision: 1}} = StateSheets.agent(b, {:with_panel, {:v2, :target}})

    for revision <- [0, 1] do
      assert {:error, :panel_unavailable} = StateSheets.agent(b, panel(@gap, revision))
    end

    assert {:ok, %{panel_revision: 2}} = StateSheets.agent(other, panel(@gap))
    assert {:ok, %{panel: @content}} = StateSheets.agent(other, @with_panel)
    assert {:ok, %{panel_revision: 3}} = StateSheets.agent(b, v2(@gap, 1, @content))
    assert {:ok, %{panel_revision: 3, panel: @content}} = StateSheets.agent(b, @with_panel)
    assert {:ok, %{panel_revision: 4}} = StateSheets.agent(b, panel(@gap, 3))
    assert {:ok, %{panel_revision: 5}} = StateSheets.agent(b, v2(@gap, 4))
  end

  test "two v2 writes race on one revision and invalid edits cannot change the file",
       %{b: b, dir: dir} do
    server = start(dir)
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    first = StateSheets.request(server, {:agent, b, v2(@gap)})
    second = StateSheets.request(server, {:agent, b, v2(@gap, 0, table([nil]))})
    assert {:ok, %{panel_revision: 1}} = receive_result(first)
    assert {:error, :stale_revision, %{panel_revision: 1}} = receive_result(second)
    assert_received {:panel_changed, key, row, []}
    path = StateSheetFile.path(dir, key, :panel)
    bytes = File.read!(path)

    for bad <- [table(["done", @since]), row["panel_content"], %{"title" => "x", "blocks" => [1]}] do
      assert {:error, :invalid_payload, _} = StateSheets.agent(b, v2(@gap, 1, bad), server)
      assert File.read!(path) == bytes
    end

    assert {:ok, %{panels: [^row]}} = StateSheets.read(@lobby, server)
    refute_received {:panel_changed, _, _, _}
  end

  test "invalid stored v2 data blocks every panel in the file but leaves reports writable",
       %{b: b, dir: dir} do
    server = start(dir)
    other = bind("other")
    assert {:ok, _} = StateSheets.agent(other, panel(@gap), server)
    assert {:ok, _} = StateSheets.agent(b, v2(@gap), server)
    path = StateSheetFile.path(dir, {"lobby", @gap}, :panel)
    doc = Jason.decode!(File.read!(path))
    row = Enum.find(doc["rows"], &(&1["agent_id"] == @author))
    v1 = Enum.find(doc["rows"], &(&1["agent_id"] == "other"))

    for bad <- [
          %{row | "catalog_id" => PanelCatalog.id()},
          %{row | "catalog_id" => "future"},
          %{row | "panel_content" => @content},
          %{row | "panel_content" => table([@since])},
          %{row | "panel_content" => table([%{@done | "source" => "unknown"}])}
        ] do
      bytes = Jason.encode!(%{doc | "rows" => [v1, bad]})
      File.write!(path, bytes)
      assert {:ok, %{panels: :unavailable}} = StateSheets.read(@lobby, server)
      assert {:ok, %{panel_unavailable: true}} = StateSheets.agent(b, @with_v2, server)
      assert {:error, :panel_unavailable} = StateSheets.agent(other, panel(@gap, 1), server)
      assert {:error, :panel_unavailable} = StateSheets.agent(b, v2(@gap, 2), server)
      assert File.read!(path) == bytes
    end

    assert {:ok, %{revision: 1}} = StateSheets.agent(b, report(@gap), server)
  end

  test "failed v2 staging and an unconfirmed rename never publish success", %{b: b, dir: dir} do
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    server = start(dir, io: io(:sync, fn _ -> {:error, :enospc} end))
    assert {:error, :sheet_not_saved} = StateSheets.agent(b, v2(@gap), server)
    assert {:ok, %{panels: []}} = StateSheets.read(@lobby, server)
    stop_supervised!(StateSheets)

    server = fail_after_rename(dir)
    assert {:error, :sheet_change_unconfirmed} = StateSheets.agent(b, v2(@gap), server)
    assert_received {:panel_unavailable, {"lobby", @gap}}
    assert {:error, :panel_unavailable} = StateSheets.agent(b, v2(@gap), server)
    refute_received {:panel_changed, _, _, _}
    stop_supervised!(StateSheets)
    assert {:ok, %{panel_revision: 1}} = StateSheets.agent(b, @with_v2, start(dir))
  end

  test "matter panel slots admit 128 authors and protect exhausted revisions", %{b: b, dir: dir} do
    id = open()
    server = start(dir)
    assert {:ok, _} = StateSheets.agent(b, panel(id), server)
    path = Path.join(dir, "p-m-#{id}.json")
    doc = Jason.decode!(File.read!(path))
    [row] = doc["rows"]
    max = 9_007_199_254_740_991
    others = for i <- 1..127, do: %{row | "agent_id" => "other#{i}"}
    File.write!(path, Jason.encode!(%{doc | "rows" => [%{row | "revision" => max - 1} | others]}))
    assert {:ok, %{panel_revision: ^max}} = StateSheets.agent(b, panel(id, max - 1), server)
    assert {:error, :revision_exhausted} = StateSheets.agent(b, panel(id, max), server)
    assert {:error, :sheet_full} = StateSheets.agent(bind("extra"), panel(id), server)
    assert {:error, :sheet_full} = StateSheets.agent(bind("extra2"), v2(id), server)
    assert {:ok, %{panel_revision: 2}} = StateSheets.agent(bind("other1"), v2(id, 1), server)
    assert {:ok, %{panels: panels}} = StateSheets.read(@lobby, server)
    assert length(panels) == 128
    File.write!(path, Jason.encode!(%{doc | "rows" => [%{row | "agent_id" => "extra"} | panels]}))
    assert {:ok, %{panels: :unavailable}} = StateSheets.read(@lobby, server)
  end

  test "invalid panel updates cannot select the author or create a panel", %{b: b} do
    {:panel, input} = panel(@gap)

    for bad <- [
          Map.put(input, "agent_id", "other"),
          Map.put(input, "revision", 0),
          %{input | "panel_revision" => 9_007_199_254_740_992},
          %{input | "panel_content" => %{}}
        ] do
      assert {:error, :invalid_payload, _} = StateSheets.agent(b, {:panel, bad})
    end

    assert {:ok, %{panels: []}} = StateSheets.read(@lobby)
  end

  test "pruning is independent and preserves the pre-prune revision", %{b: b} do
    other = bind("other")
    assert {:ok, _} = StateSheets.agent(other, report(@gap))
    assert {:ok, _} = StateSheets.agent(other, panel(@gap))
    AgentDirectory.delete("other")
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    assert {:ok, %{panel_revision: 2}} = StateSheets.agent(b, panel(@gap))
    assert_received {:panel_changed, _, _, ["other"]}
    assert {:ok, %{panels: [_], rows: [%{"agent_id" => "other"}]}} = StateSheets.read(@lobby)
    assert {:error, :stale_revision, _} = StateSheets.agent(bind("other"), panel(@gap, 1))
  end

  test "invisible fields are refused on input but never hide stored authors", %{b: b, dir: dir} do
    server = start(dir)
    id = open()
    {:panel, input} = panel(id)
    hidden = " \u2800\u200B"

    fields = [
      {"title", %{@content | "title" => hidden}},
      {"blocks[0].text", %{@content | "blocks" => [%{"text" => hidden}]}},
      {"blocks[0].columns[1]",
       %{
         @content
         | "blocks" => [
             %{"columns" => ["a", hidden], "rows" => [["a", "b"]]}
           ]
       }},
      {"blocks[0].rows[0][1]",
       %{
         @content
         | "blocks" => [
             %{"columns" => ["a", "b"], "rows" => [["a", hidden]]}
           ]
       }},
      {"blocks[0].items[0].text",
       %{
         @content
         | "blocks" => [
             %{"items" => [%{"state" => "done", "text" => hidden}]}
           ]
       }},
      {"blocks[0].rows[0][1].text",
       %{
         @content
         | "blocks" => [
             %{"columns" => ["a", "b"], "rows" => [["a", %{"text" => hidden, "mark" => "plus"}]]}
           ]
       }},
      {"blocks[0].items[0].note",
       %{
         @content
         | "blocks" => [
             %{"items" => [%{"state" => "done", "text" => "a", "note" => hidden}]}
           ]
       }}
    ]

    for {path, content} <- fields do
      assert {:error, :invalid_payload, %{field: ^path}} =
               StateSheets.agent(b, {:panel, %{input | "panel_content" => content}}, server)
    end

    assert {:ok, _} = StateSheets.agent(b, panel(id), server)
    file = Path.join(dir, "p-m-#{id}.json")
    doc = Jason.decode!(File.read!(file))
    [row] = doc["rows"]

    for {_, content} <- fields do
      legacy = %{row | "agent_id" => "other", "panel_content" => content}
      File.write!(file, Jason.encode!(%{doc | "rows" => [legacy, row]}))
      assert {:ok, %{panels: panels}} = StateSheets.read(@lobby, server)
      assert Enum.sort(panels) == Enum.sort([legacy, row])
    end

    assert {:ok, %{panel_revision: 2}} = StateSheets.agent(b, panel(id, 1), server)
    assert {:ok, %{panels: [_, _]}} = StateSheets.read(@lobby, server)
  end

  test "a malformed panel file disables only panels, even after close", %{b: b, dir: dir} do
    id = open()
    server = start(dir)
    assert {:ok, _} = StateSheets.agent(b, panel(id), server)
    path = Path.join(dir, "p-m-#{id}.json")
    assert Bitwise.band(File.stat!(path).mode, 0o777) == 0o600
    original = File.read!(path)
    doc = Jason.decode!(original)
    [row] = doc["rows"]
    assert map_size(row) == 5
    assert row["catalog_id"] == KaoiroServer.PanelCatalog.id()
    assert row["panel_content"] == @content

    log =
      capture_log([level: :error, format: "$message\n"], fn ->
        for rows <- [
              [row, row],
              [Map.put(row, "extra", 1)],
              [%{row | "revision" => 0}],
              [%{row | "catalog_id" => "unknown"}],
              [%{row | "reported_at" => "bad"}],
              [%{row | "panel_content" => %{@content | "title" => ""}}]
            ] do
          bytes = Jason.encode!(%{doc | "rows" => rows})
          File.write!(path, bytes)
          assert {:ok, %{rows: [], panels: :unavailable}} = StateSheets.read(@lobby, server)
          assert {:ok, view} = StateSheets.agent(b, @with_panel, server)
          assert view == %{target: id, revision: 0, row: nil, panel_unavailable: true}
          assert {:error, :panel_unavailable} = StateSheets.agent(b, panel(id, 1), server)
          assert File.read!(path) == bytes
        end

        File.write!(path, "broken")
        assert {:ok, _} = StateSheets.agent(b, report(id), server)
        close_matter(id)
        assert {:ok, %{rows: [_], panels: :unavailable}} = StateSheets.read({:closed, id}, server)
      end)

    assert log == "state_sheets panel load failed\n"
    File.write!(path, original)
    assert {:ok, %{rows: [_], panels: [^row]}} = StateSheets.read({:closed, id}, server)
  end

  test "a panel rename with unknown outcome retires just that path", %{b: b, dir: dir} do
    server =
      start(dir,
        io:
          io(:rename, fn [_, dest] = args ->
            :ok = apply(:file, :rename, args)
            if String.starts_with?(Path.basename(dest), "p-"), do: raise("lost")
            :ok
          end)
      )

    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    assert {:error, :sheet_change_unconfirmed} = StateSheets.agent(b, panel(@gap), server)
    assert_received {:panel_unavailable, {"lobby", @gap}}
    refute_received {:panel_changed, _, _, _}
    assert {:error, :panel_unavailable} = StateSheets.agent(b, panel(@gap, 1), server)
    assert {:ok, _} = StateSheets.agent(b, report(@gap), server)
    assert {:ok, %{rows: [_], panels: :unavailable}} = StateSheets.read(@lobby, server)
    stop_supervised!(StateSheets)
    assert {:ok, %{panels: [_]}} = StateSheets.read(@lobby, start(dir))
  end

  for op <- [:sync, :rename] do
    @tag pause_at: op
    test "panel close while paused at #{op}", %{dir: dir, b: b, pause_at: op} do
      id = open()
      server = pause(dir, op)
      write = StateSheets.request(server, {:agent, b, panel(id)})
      assert_receive :paused, TestTimeouts.store_step()
      close_matter(id)
      read = StateSheets.request(server, {:read, {:closed, id}})
      assert :timeout = :gen_server.wait_response(read, 0)
      send(server, :proceed)

      if op == :rename do
        assert {:ok, %{panel_revision: 1}} = receive_result(write)
        assert {:ok, %{panels: [_]}} = receive_result(read)
      else
        assert {:error, :stale_target} = receive_result(write)
        assert {:ok, %{panels: []}} = receive_result(read)
      end
    end
  end

  test "revocation during panel load withholds private content", %{b: b, dir: dir} do
    assert {:ok, _} = StateSheets.agent(b, panel(@gap), start(dir))
    stop_supervised!(StateSheets)
    server = pause(dir, :read_file)
    read = StateSheets.request(server, {:agent, b, @with_panel})
    assert_receive :paused, TestTimeouts.store_step()
    TokenDenylist.revoke(@author)
    send(server, :proceed)
    assert {:error, :agent_revoked} = receive_result(read)
  end

  for op <- [:sync, :rename] do
    @tag pause_at: op
    test "close while paused at #{op}", %{dir: dir, b: b, pause_at: op} do
      id = open()
      server = pause(dir, op)
      :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
      write = :gen_server.send_request(server, {:agent, b, report(id)})
      assert_receive :paused, TestTimeouts.store_step()
      assert {:ok, _} = Matters.request("list_matters", %{})
      assert {:ok, _} = Matters.request("update_matter", %{"matter_id" => id, "title" => "new"})
      close_matter(id)
      read = :gen_server.send_request(server, {:read, {:closed, id}})
      late = :gen_server.send_request(server, {:agent, b, report(id)})
      assert :timeout = :gen_server.wait_response(read, 0)
      refute_received {:state_sheet_changed, _, _, _}
      send(server, :proceed)

      if op == :rename do
        assert {:ok, %{revision: 1}} = receive_result(write)
        assert {:ok, %{rows: [row]}} = receive_result(read)
        assert_receive {:state_sheet_changed, {"lobby", ^id}, ^row, []}, TestTimeouts.store_step()
        assert {:ok, %{rows: [^row]}} = StateSheets.read({:closed, id}, server)
      else
        assert {:error, :stale_target} = receive_result(write)
        assert {:ok, %{rows: []}} = receive_result(read)
        assert File.ls!(dir) == []
        refute_received {:state_sheet_changed, _, _, _}
      end

      assert receive_result(late) ==
               {:error, :stale_target, %{target: "none:closed:" <> id, revision: 0}}
    end
  end

  for kind <- [:report, :panel, :v2],
      {case_name, reason} <- [
        move: :stale_target,
        rebind: :agent_leaving,
        revoke: :agent_revoked,
        prune: :sheet_busy,
        cycle: :stale_target
      ] do
    @tag kind: kind, check: case_name, reason: reason
    test "#{kind} rechecks #{case_name} after staging", %{
      dir: dir,
      b: b,
      check: check,
      reason: reason,
      kind: kind
    } do
      command =
        case kind do
          :report -> report(@gap)
          :panel -> panel(@gap)
          :v2 -> v2(@gap)
        end

      if check == :prune do
        initial = start(dir)
        assert {:ok, _} = StateSheets.agent(bind("other"), command, initial)
        stop_supervised!(StateSheets)
      end

      server = pause(dir, :close)
      write = :gen_server.send_request(server, {:agent, b, command})
      assert_receive :paused, TestTimeouts.store_step()

      case check do
        :move ->
          {:ok, %{room_id: room}} = Rooms.create("Elsewhere")
          {:ok, _} = Rooms.change({:move, @author, room})

        :rebind ->
          bind(@author)

        :revoke ->
          TokenDenylist.revoke(@author)

        :prune ->
          AgentDirectory.delete("other")

        :cycle ->
          close_matter(open())
      end

      send(server, :proceed)
      assert {:error, ^reason} = receive_result(write)
      assert {:ok, %{rows: rows, panels: panels}} = StateSheets.read(@lobby, server)
      refute Enum.any?(rows ++ panels, &(&1["agent_id"] == @author))
    end
  end

  test "a dead caller cannot complete a staged save with a still-valid delivery token", %{
    dir: dir
  } do
    id = open()
    pid = start_supervised!({Agent, fn -> nil end})
    {_, token} = DeliveryStates.bind_resync(@author, "gen", pid)
    inc = DeliveryStates.incarnation(@author)
    b = {@author, "gen", {pid, token}, inc}
    server = pause(dir, :close)
    write = :gen_server.send_request(server, {:agent, b, report(id)})
    assert_receive :paused, TestTimeouts.store_step()
    stop_supervised!(Agent)
    assert DeliveryStates.owns_delivery?(@author, "gen", {pid, token}, inc)
    send(server, :proceed)
    assert {:error, :agent_leaving} = receive_result(write)
    assert File.ls!(dir) == []
  end

  test "a close during the final authority check still wins", %{dir: dir, b: b} do
    id = open()
    server = pause(dir, :close)
    write = :gen_server.send_request(server, {:agent, b, report(id)})
    assert_receive :paused, TestTimeouts.store_step()
    :sys.suspend(DeliveryStates)

    try do
      send(server, :proceed)

      assert_receive_ledger_call(server)

      close_matter(id)
    after
      :sys.resume(DeliveryStates)
    end

    assert {:error, :stale_target} = receive_result(write)
    assert File.ls!(dir) == []
  end

  test "authority and the last matter lookup share one deadline", %{dir: dir, b: b} do
    server = pause(dir, :close)
    write = :gen_server.send_request(server, {:agent, b, report(@gap)})
    assert_receive :paused, TestTimeouts.store_step()
    :sys.suspend(Matters)

    try do
      :sys.suspend(DeliveryStates)

      try do
        send(server, :proceed)

        assert_receive_ledger_call(server)

        assert :timeout = :gen_server.wait_response(write, 300)
      after
        :sys.resume(DeliveryStates)
      end

      assert :timeout = :gen_server.wait_response(write, 300)
    after
      :sys.resume(Matters)
    end

    assert {:error, :check_expired} = receive_result(write)
    assert File.ls!(dir) == []
  end

  test "a revocation while loading the agent's own row prevents disclosure", %{dir: dir, b: b} do
    assert {:ok, _} = StateSheets.agent(b, report(@gap), start(dir))
    stop_supervised!(StateSheets)
    server = pause(dir, :read_file)
    read = :gen_server.send_request(server, {:agent, b, :own})
    assert_receive :paused, TestTimeouts.store_step()
    TokenDenylist.revoke(@author)
    send(server, :proceed)
    assert {:error, :agent_revoked} = receive_result(read)
  end

  test "a successful ledger call past the deadline still vetoes the save", %{dir: dir, b: b} do
    server = pause(dir, :close)
    write = :gen_server.send_request(server, {:agent, b, report(@gap)})
    assert_receive :paused, TestTimeouts.store_step()
    :sys.suspend(DeliveryStates)

    try do
      send(server, :proceed)
      # Wait for the actual ledger call before crossing the 500 ms deadline.
      assert_receive_ledger_call(server)

      assert :timeout = :gen_server.wait_response(write, 550)
    after
      :sys.resume(DeliveryStates)
    end

    assert {:error, :check_expired} = receive_result(write)
    assert File.ls!(dir) == []
  end

  defp assert_receive_ledger_call(
         server,
         deadline \\ System.monotonic_time(:millisecond) + TestTimeouts.store_step()
       ) do
    {:messages, messages} = Process.info(Process.whereis(DeliveryStates), :messages)

    unless Enum.any?(
             messages,
             &match?({:"$gen_call", {^server, _}, {:owns_delivery, _, _, _, _}}, &1)
           ) do
      assert System.monotonic_time(:millisecond) < deadline
      :erlang.yield()
      assert_receive_ledger_call(server, deadline)
    end
  end

  test "a suspended final lookup expires once and leaks no report", %{dir: dir, b: b} do
    server = pause(dir, :close)
    write = :gen_server.send_request(server, {:agent, b, report(@gap)})
    assert_receive :paused, TestTimeouts.store_step()
    :sys.suspend(Matters)

    try do
      log =
        capture_log(fn ->
          send(server, :proceed)
          assert {:error, :check_expired} = receive_result(write)
        end)

      assert length(Regex.scan(~r/state_sheets check_expired/, log)) == 1
      refute log =~ @author
      refute log =~ "private report"
      assert File.ls!(dir) == []
    after
      :sys.resume(Matters)
    end
  end

  test "a timed-out panel write may commit while a read is unavailable", %{dir: dir, b: b} do
    server = pause(dir, :rename)
    write = Task.async(fn -> StateSheets.agent(b, panel(@gap), server) end)
    assert_receive :paused, TestTimeouts.store_step()
    assert {:error, :sheet_unavailable} = StateSheets.agent(b, @with_panel, server)
    assert {:error, :sheet_change_unconfirmed} = Task.await(write, TestTimeouts.store_step())
    send(server, :proceed)
    assert {:ok, %{panel_revision: 1}} = StateSheets.agent(b, @with_panel, server)
  end

  test "owner death at rename discards queued work and reloads only the destination", %{
    b: b,
    dir: dir
  } do
    id = open()
    name = :paused_state_sheets
    server = pause(dir, :rename, name)
    write = Task.async(fn -> StateSheets.agent(b, report(id), server) end)
    assert_receive :paused, TestTimeouts.store_step()
    close_matter(id)
    queued = :gen_server.send_request(server, {:read, {:closed, id}})
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    Process.exit(server, :kill)
    assert_receive :state_sheet_reset, TestTimeouts.store_step()
    assert {:error, :sheet_change_unconfirmed} = Task.await(write, TestTimeouts.store_step())
    assert {:error, _} = :gen_server.receive_response(queued, TestTimeouts.store_step())
    assert {:ok, %{rows: []}} = StateSheets.read({:closed, id}, name)
    assert [stage] = File.ls!(dir)
    assert String.starts_with?(stage, "m-#{id}.json.")
  end

  test "veto follows sync and close and never attempts rename", %{dir: dir} do
    File.mkdir!(dir)
    path = Path.join(dir, "target")
    parent = self()

    io = fn op, args ->
      result = apply(:file, op, args)
      send(parent, {:file_op, op})
      result
    end

    check = fn ->
      send(parent, {:file_op, :check})
      {:error, :stale_target}
    end

    assert {:error, :stale_target} = WholeFile.replace(path, "bytes", io, check)

    for op <- [:open, :change_mode, :write, :sync, :close, :check] do
      assert_received {:file_op, actual}
      assert actual == op
    end

    refute_received {:file_op, _}
    assert File.ls!(dir) == []
  end

  test "staging failures, exceptions and failed notifications stay local", %{b: b, dir: dir} do
    server = start(dir, io: io(:sync, fn _ -> raise "failure" end))

    for _ <- 1..5 do
      assert {:error, :sheet_not_saved} = StateSheets.agent(b, report(@gap), server)
      assert {:ok, %{rows: []}} = StateSheets.read(@lobby, server)
      assert File.ls!(dir) == []
    end

    stop_supervised!(StateSheets)
    server = start(dir, announce: fn _ -> raise "failure" end)
    assert {:ok, %{revision: 1}} = StateSheets.agent(b, report(@gap), server)
    assert {:ok, %{revision: 1}} = StateSheets.agent(b, :own, server)
  end

  defp fail_after_rename(dir) do
    start(dir,
      io:
        io(:rename, fn args ->
          :ok = apply(:file, :rename, args)
          raise "after rename"
        end)
    )
  end

  test "an unconfirmed rename retires just that file and never publishes success", %{
    dir: dir,
    b: b
  } do
    id = open()

    server = fail_after_rename(dir)

    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "state_sheets")
    assert {:error, :sheet_change_unconfirmed} = StateSheets.agent(b, report(id), server)
    assert_received {:state_sheet_unavailable, {"lobby", ^id}}
    refute_received {:state_sheet_changed, _, _, _}
    assert {:error, :sheet_unavailable} = StateSheets.agent(b, report(id, 1), server)
    close_matter(id)
    assert {:error, :sheet_unavailable} = StateSheets.read({:closed, id}, server)
    assert {:ok, %{rows: []}} = StateSheets.read(@lobby, server)
    stop_supervised!(StateSheets)
    assert {:ok, %{rows: [%{"revision" => 1}]}} = StateSheets.read({:closed, id}, start(dir))
  end

  test "an uncertain rename protects the file even in the next gap", %{dir: dir, b: b} do
    server = fail_after_rename(dir)

    assert {:error, :sheet_change_unconfirmed} = StateSheets.agent(b, report(@gap), server)
    path = StateSheetFile.path(dir, {"lobby", @gap})
    bytes = File.read!(path)
    id = open()
    close_matter(id)

    assert {:error, :sheet_unavailable} =
             StateSheets.agent(b, report("none:closed:" <> id), server)

    assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
    assert File.read!(path) == bytes
  end

  test "a mismatched initial room is never an empty earlier gap", %{dir: dir, b: b} do
    server = start(dir)
    assert {:ok, _} = StateSheets.read(@lobby, server)
    path = StateSheetFile.path(dir, {"lobby", @gap})

    bytes =
      Jason.encode!(%{
        format: 1,
        room_id: "lobby",
        target: "none:room:" <> Rooms.new_id(),
        rows: []
      })

    File.write!(path, bytes)
    assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
    assert {:error, :sheet_unavailable} = StateSheets.agent(b, report(@gap), server)
    assert File.read!(path) == bytes
  end

  test "creating the sheets directory makes its dedicated parent private", %{dir: dir} do
    File.mkdir!(dir)
    File.chmod!(dir, 0o755)
    assert {:ok, _} = StateSheets.read(@lobby, start(Path.join(dir, "sheets")))
    assert Bitwise.band(File.stat!(dir).mode, 0o777) == 0o700
  end

  test "load failures log once per file without identifying it and are retried", %{dir: dir, b: b} do
    server = start(dir)
    assert {:ok, _} = StateSheets.agent(b, report(@gap), server)
    path = StateSheetFile.path(dir, {"lobby", @gap})
    bytes = File.read!(path)

    log =
      capture_log([level: :error, format: "$message\n"], fn ->
        File.write!(path, bytes <> "broken")
        assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
        assert {:error, :sheet_unavailable} = StateSheets.agent(b, report(@gap), server)
        File.write!(path, bytes)
        assert {:ok, %{revision: 1}} = StateSheets.agent(b, :own, server)
        id = open()
        File.write!(StateSheetFile.path(dir, {"lobby", id}), "broken")
        assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
      end)

    assert log == String.duplicate("state_sheets load failed\n", 2)
  end

  test "corrupt documents cannot be treated as empty or replaced", %{dir: dir, b: b} do
    id = open()
    server = start(dir)
    assert {:ok, _} = StateSheets.agent(b, report(id), server)
    path = Path.join(dir, "m-#{id}.json")
    doc = Jason.decode!(File.read!(path))
    [row] = doc["rows"]

    for bad <- [
          %{},
          %{doc | "format" => 2},
          %{doc | "room_id" => "other"},
          %{doc | "target" => Rooms.new_id()},
          Map.put(doc, "extra", 1),
          %{doc | "rows" => [row, row]},
          %{doc | "rows" => for(i <- 1..129, do: %{row | "agent_id" => "a#{i}"})},
          %{doc | "rows" => [%{row | "revision" => 0}]},
          %{doc | "rows" => [%{row | "agent_id" => ""}]},
          %{doc | "rows" => [%{row | "reported_at" => "tomorrow"}]},
          %{doc | "rows" => [%{row | "display_name" => String.duplicate("a", 257)}]},
          %{doc | "rows" => [%{row | "reached" => " x "}]},
          %{doc | "rows" => [Map.delete(row, "course")]}
        ] do
      bytes = Jason.encode!(bad)
      File.write!(path, bytes)
      assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
      assert {:error, :sheet_unavailable} = StateSheets.agent(b, report(id), server)
      assert File.read!(path) == bytes
    end

    File.write!(path, Jason.encode!(doc))
    File.rename!(path, path <> ".old")
    File.ln_s!(path <> ".old", path)
    assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
    close_matter(id)
    assert {:ok, %{rows: []}} = StateSheets.read(@lobby, server)
  end

  test "validate an earlier gap before ignoring it, never follow a directory link", %{
    dir: dir,
    b: b
  } do
    server = start(dir)
    assert {:ok, _} = StateSheets.agent(b, report(@gap), server)
    close_matter(open())
    path = StateSheetFile.path(dir, {"lobby", @gap})
    File.write!(path, "{")
    assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
    File.rm!(path)
    File.chmod!(dir, 0o755)
    assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
    File.chmod!(dir, 0o700)
    File.rename!(dir, dir <> ".old")
    File.ln_s!(dir <> ".old", dir)
    assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
  end

  test "restore open, closed and gap rows together with their matter history", %{b: b, dir: dir} do
    closed = open()
    assert {:ok, _} = StateSheets.agent(b, report(closed))
    close_matter(closed)
    gap = "none:closed:" <> closed
    assert {:ok, _} = StateSheets.agent(b, report(gap))
    {:ok, %{room_id: room}} = Rooms.create("Second")
    {:ok, _} = Rooms.change({:move, @author, room})
    live = open(room)
    assert {:ok, _} = StateSheets.agent(b, report(live))

    path = dir <> ".matters"
    File.cp!(Application.fetch_env!(:kaoiro_server, :matters_path), path)
    File.cp_r!(Application.fetch_env!(:kaoiro_server, :state_sheets_path), dir)
    File.chmod!(dir, 0o700)
    matters = start_supervised!({Matters, path: path, name: nil})
    server = start(dir, matters: matters)

    for {query, target} <- [{{:closed, closed}, closed}, {@lobby, gap}, {{:room, room}, live}] do
      assert {:ok, %{target: ^target, rows: [%{"agent_id" => @author, "revision" => 1}]}} =
               StateSheets.read(query, server)
    end
  end

  test "a stored invisible report still loads and is saved again", %{dir: dir, b: b} do
    pid = start(dir)
    assert {:ok, _} = StateSheets.agent(b, report(@gap), pid)
    path = StateSheetFile.path(dir, {"lobby", @gap})
    doc = Jason.decode!(File.read!(path))
    [row] = doc["rows"]
    blank = "\u3164"
    course = [%{"name" => blank, "state" => "done", "note" => blank}]
    old = Map.merge(row, %{"reached" => blank, "next" => blank, "course" => course})
    File.write!(path, Jason.encode!(%{doc | "rows" => [old]}))
    assert {:ok, %{rows: [^old]}} = StateSheets.read(@lobby, pid)
    assert {:ok, _} = StateSheets.agent(b, report(@gap, 1), pid)
    assert {:ok, %{rows: [%{"course" => ^course}]}} = StateSheets.read(@lobby, pid)
  end

  test "an unavailable matter history blocks all sheet access", %{dir: dir, b: b} do
    path = dir <> ".matters"
    File.write!(path, "invalid")
    matters = start_supervised!({Matters, path: path, name: nil})
    server = start(dir, matters: matters)
    assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, server)
    assert {:error, :sheet_unavailable} = StateSheets.read({:closed, Rooms.new_id()}, server)
    assert {:error, :sheet_unavailable} = StateSheets.agent(b, report(@gap), server)
    refute File.exists?(dir)
  end

  # Stands in for the matter owner. The step runs after the real owner answered
  # a call and before the sheet owner gets that answer.
  defp matters_proxy(parent, step) do
    receive do
      {:"$gen_call", from, message} ->
        reply = GenServer.call(Matters, message)
        send(parent, {:asked, elem(message, 0)})

        case step.(elem(message, 0)) do
          :silent -> :ok
          {:reply, other} -> GenServer.reply(from, other)
          _ -> GenServer.reply(from, reply)
        end

        matters_proxy(parent, step)
    end
  end

  defp read_through(dir, b, step) do
    parent = self()
    proxy = start_supervised!({Task, fn -> matters_proxy(parent, step) end})
    server = start(dir, matters: proxy)
    result = StateSheets.agent(b, {:with_matter, :target}, server)
    stop_supervised!(StateSheets)
    stop_supervised!(Task)
    {result, asked()}
  end

  defp asked do
    receive do
      {:asked, name} -> [name | asked()]
    after
      0 -> []
    end
  end

  defp edit(id, fields) do
    {:ok, _} = Matters.request("update_matter", Map.put(fields, "matter_id", id))
  end

  test "a matter read returns only the open matter of the caller's room", %{b: b} do
    {:ok, %{room_id: room}} = Rooms.create("Second")
    other = open(room)
    edit(other, %{"title" => "Other", "goal" => "Elsewhere"})
    read = &StateSheets.agent(b, {:with_matter, &1})
    assert read.(:target) == {:ok, %{target: @gap, revision: 0, matter: nil}}

    id = open()
    empty = %{"title" => "test", "goal" => nil}
    assert read.(:target) == {:ok, %{target: id, revision: 0, matter: empty}}
    edit(id, %{"goal" => "Ship it"})
    found = %{"title" => "test", "goal" => "Ship it"}
    assert {:ok, %{target: ^id, row: nil, matter: ^found}} = read.(:own)
    assert {:ok, %{target: ^id, panel: nil, matter: ^found}} = read.(@with_panel)
    assert StateSheets.agent(b, :target) == {:ok, %{target: id, revision: 0}}

    close_matter(id)
    assert {:ok, %{target: "none:closed:" <> ^id, matter: nil}} = read.(:target)
    {:ok, _} = Rooms.change({:move, @author, room})
    assert {:ok, %{target: ^other, matter: %{"title" => "Other"}}} = read.(:target)
  end

  test "a matter read compares its text with the target it started from", %{dir: dir, b: b} do
    {:ok, %{room_id: room}} = Rooms.create("Second")
    open(room)
    id = open()
    first = fn change -> fn name -> if name == :sheet_target, do: change.() end end

    assert {{:ok, %{target: ^id, matter: %{"title" => "Edited"}}}, _} =
             read_through(dir, b, first.(fn -> edit(id, %{"title" => "Edited"}) end))

    move = fn -> {:ok, _} = Rooms.change({:move, @author, room}) end
    assert {{:error, :stale_target}, _} = read_through(dir, b, first.(move))
    {:ok, _} = Rooms.change({:move, @author, "lobby"})

    reopen = fn ->
      close_matter(id)
      open()
    end

    assert {{:error, :stale_target}, _} = read_through(dir, b, first.(reopen))
  end

  test "nothing asks the matter owner again after the last check", %{dir: dir, b: b} do
    {:ok, %{room_id: room}} = Rooms.create("Second")
    id = open()

    # A move this late is the gap that the docs describe. A further call would widen it.
    late = fn name ->
      if name == :sheet_matter, do: {:ok, _} = Rooms.change({:move, @author, room})
    end

    assert {{:ok, %{target: ^id, matter: %{"title" => "test"}}}, [:sheet_target, :sheet_matter]} =
             read_through(dir, b, late)
  end

  test "a matter owner that does not answer never looks like no matter", %{dir: dir, b: b} do
    open()

    for {answer, reason} <- [
          {:silent, :check_expired},
          {{:reply, {:error, :matters_unavailable}}, :sheet_unavailable}
        ] do
      step = fn name -> if name == :sheet_matter, do: answer end
      assert {{:error, ^reason}, _} = read_through(dir, b, step)
    end
  end

  test "restart reloads rows, repeated deaths stop only the temporary branch", %{dir: dir, b: b} do
    previous = Logger.level()
    on_exit(fn -> Logger.configure(level: previous) end)
    Logger.configure(level: :info)
    log = capture_log([format: "$message\n"], fn -> exercise_restarts(dir, b) end)

    starts =
      log
      |> String.split("\n")
      |> Enum.filter(&String.contains?(&1, "state_sheets owner started"))

    assert starts == List.duplicate("state_sheets owner started", 4)
  end

  defp exercise_restarts(dir, b) do
    parent = self()
    name = :isolated_state_sheets

    announce = fn message ->
      send(parent, {message, self()})
      :ok
    end

    opts = [name: nil, owner: [name: name, path: dir, announce: announce]]
    assert %{restart: :temporary} = StateSheetSupervisor.child_spec(opts)
    branch = start_supervised!({StateSheetSupervisor, opts})
    ref = Process.monitor(branch)
    matters = Process.whereis(Matters)
    questions = Process.whereis(OperatorQuestions)
    assert_receive {:state_sheet_reset, owner}, TestTimeouts.store_step()
    assert {:ok, _} = StateSheets.agent(b, report(@gap), owner)

    for n <- 1..4 do
      pid = Process.whereis(name)
      watch = Process.monitor(pid)
      Process.exit(pid, :kill)
      assert_receive {:DOWN, ^watch, :process, ^pid, :killed}, TestTimeouts.store_step()

      if n < 4 do
        assert_receive {:state_sheet_reset, next}, TestTimeouts.store_step()
        assert {:ok, %{revision: 1}} = StateSheets.agent(b, :own, next)
      end
    end

    assert_receive {:DOWN, ^ref, :process, ^branch, _}, TestTimeouts.store_step()
    assert {:error, :sheet_unavailable} = StateSheets.read(@lobby, name)
    assert {:error, :sheet_unavailable} = StateSheets.agent(b, report(@gap), name)
    assert Process.whereis(Matters) == matters
    assert Process.whereis(OperatorQuestions) == questions
    assert {:ok, _} = Matters.request("list_matters", %{})
    assert {:error, :unknown_question} = OperatorQuestions.answer(Rooms.new_id(), 1, %{})
  end
end
