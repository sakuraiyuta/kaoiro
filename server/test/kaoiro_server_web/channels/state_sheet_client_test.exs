defmodule KaoiroServerWeb.StateSheetClientTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog

  alias KaoiroServer.{
    AgentDirectory,
    DeliveryStates,
    Matters,
    Rooms,
    StateSheets,
    StateSheetSupervisor,
    TestTimeouts,
    TransportLimits
  }

  alias KaoiroServerWeb.{ClientSocket, SheetEvents}

  @snapshot "state_sheet_snapshot"
  @changed "state_sheet_changed"
  @reset "state_sheet_reset"
  @gap "none:room:lobby"
  @read "read_state_sheet"
  @closed "read_closed_sheet"
  @author "test.sheet"
  @private "PrivateReport"

  setup do
    Process.flag(:trap_exit, true)
    old = Application.get_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "op:operator,admin:admin,view:viewer")
    on_exit(fn -> Application.put_env(:kaoiro_server, :client_tokens, old) end)
    AgentDirectory.record(@author, "example", "Alpha")
    {_, token} = DeliveryStates.bind_resync(@author, "gen", self())
    %{b: {@author, "gen", {self(), token}, DeliveryStates.incarnation(@author)}}
  end

  defp client(token, features \\ []) do
    {:ok, socket} = connect(ClientSocket, %{"token" => token})

    params =
      if features == [],
        do: %{},
        else: %{client_declaration: %{name: "App", version: "1", features: features}}

    {:ok, caps, s} = join(socket, "agents:lobby", params)
    refute Map.has_key?(caps, :panel_catalog)
    refute Map.has_key?(caps, "panel_catalog")

    if token == "view",
      do: refute(Map.has_key?(caps, :state_sheet) or Map.has_key?(caps, :panels)),
      else: assert(caps.state_sheet == "v1" and caps.panels == "v1")

    s
  end

  defp live(s, room \\ "lobby") do
    id = Rooms.new_id()
    r = push(s, @read, %{"version" => "0", "room_id" => room, "request_id" => id})
    assert_reply r, :ok, ack
    assert ack == %{"version" => "0"}
    id
  end

  defp closed(s, id), do: push(s, @closed, %{"version" => "0", "matter_id" => id})

  defp open(room) do
    {:ok, %{"matter" => %{"id" => id}}} =
      Matters.request("open_matter", %{"room_id" => room, "title" => "Test"})

    id
  end

  defp report(target) do
    {:report, %{"target" => target, "revision" => 0, "sheet_content" => %{"reached" => @private}}}
  end

  defp paused(run) do
    owner = Process.whereis(StateSheets)
    :sys.suspend(owner)

    try do
      run.(owner)
    after
      if Process.alive?(owner), do: :sys.resume(owner)
    end
  end

  defp responsive(s) do
    assert_reply push(s, "list_matters", %{"version" => "0"}), :ok

    ref =
      push(s, "ask_back_operator_question", %{
        "version" => "0",
        "question_id" => Rooms.new_id(),
        "revision" => 1,
        "question_comment" => "Why?"
      })

    assert_reply ref, :error, %{reason: "unknown_question"}
  end

  test "subscriber queues its own baseline before a competing save without stalling the lobby", %{
    b: b
  } do
    s = client("op")
    channel = s.channel_pid

    {id, write} =
      paused(fn owner ->
        id = live(s)
        responsive(s)
        {:messages, messages} = Process.info(owner, :messages)

        assert Enum.any?(
                 messages,
                 &match?({:"$gen_call", {^channel, _}, {:read, {:room, "lobby"}}}, &1)
               )

        {id, StateSheets.request(owner, {:agent, b, report(@gap)})}
      end)

    assert {:reply, {:ok, _}} = :gen_server.receive_response(write, TestTimeouts.store_step())
    # A selective receive for just the snapshot would miss an overtaking delta.
    assert_receive %Phoenix.Socket.Message{event: event, payload: payload}
                   when event in [@snapshot, @changed],
                   TestTimeouts.store_step()

    assert event == @snapshot

    assert payload == %{
             "version" => "0",
             "room_id" => "lobby",
             "request_id" => id,
             "target" => @gap,
             "rows" => [],
             "panels" => []
           }

    assert_push @changed,
                %{
                  "room_id" => "lobby",
                  "target" => @gap,
                  "version" => "0",
                  "removed" => [],
                  "row" => row
                },
                TestTimeouts.store_step()

    assert %{"agent_id" => @author, "text" => "Reached: PrivateReport", "revision" => 1} = row

    target = open("lobby")
    next = live(s)
    assert_push @snapshot, %{"target" => ^target, "request_id" => ^next, "rows" => []}
    send(channel, {:state_sheet_changed, {"lobby", @gap}, row, ["old"]})
    assert_push @changed, %{"target" => @gap, "removed" => ["old"], "row" => ^row}
    send(channel, {:state_sheet_unavailable, {"lobby", @gap}})
    assert_push @snapshot, %{"room_id" => "lobby", "target" => @gap, "unavailable" => true}
  end

  test "a deleted room retains the open sheet, then only the private final reply", %{b: b} do
    s = client("admin")
    {:ok, %{room_id: room}} = Rooms.create("Elsewhere")
    {:ok, _} = Rooms.change({:move, @author, room})
    target = open(room)
    {:ok, _} = StateSheets.agent(b, report(target))
    {:ok, _} = Rooms.change({:delete, room})
    req = live(s, room)

    assert_push @snapshot,
                %{"request_id" => ^req, "target" => ^target, "rows" => [row]},
                TestTimeouts.store_step()

    assert row["text"] == "Reached: PrivateReport"
    assert_reply closed(s, target), :error, %{reason: "matter_open"}
    {:ok, _} = Matters.request("close_matter", %{"matter_id" => target})
    req = live(s, room)
    assert_push @snapshot, %{"request_id" => ^req, "room_id" => ^room, "unavailable" => true}

    {a, b} =
      paused(fn _ ->
        refs = {closed(s, target), closed(s, Rooms.new_id())}
        responsive(s)
        refs
      end)

    assert_reply a, :ok, result

    assert result == %{
             "version" => "0",
             "room_id" => room,
             "target" => target,
             "rows" => [row],
             "panels" => []
           }

    assert_reply b, :error, %{reason: "unknown_matter"}
    refute_push @snapshot, _, 0
  end

  defp panel(target) do
    {:panel,
     %{
       "target" => target,
       "panel_revision" => 0,
       "panel_content" => %{"title" => "Panel", "blocks" => [%{"text" => @private}]}
     }}
  end

  test "panel-only sheets publish projections and scope a lost panel file", %{b: b} do
    target = open("lobby")
    s = client("op")
    assert {:ok, _} = StateSheets.agent(b, panel(target))

    assert_push "panel_changed", %{
      "version" => "0",
      "room_id" => "lobby",
      "target" => ^target,
      "row" => row,
      "removed" => []
    }

    assert Enum.sort(Map.keys(row)) == ~w(agent_id reported_at revision surface text title)

    assert %{
             "agent_id" => @author,
             "revision" => 1,
             "title" => "Panel",
             "surface" => %{"createSurface" => %{"surfaceId" => "panel"}}
           } = row

    assert row["text"] =~ @private
    req = live(s)
    assert_push @snapshot, %{"request_id" => ^req, "panels" => [^row], "rows" => []}
    send(s.channel_pid, {:panel_unavailable, {"lobby", target}})
    assert_push "panel_changed", %{"target" => ^target, "unavailable" => true}
    {:ok, _} = Matters.request("close_matter", %{"matter_id" => target})
    assert_reply closed(s, target), :ok, %{"panels" => [^row], "rows" => []}
    path = Application.fetch_env!(:kaoiro_server, :state_sheets_path)
    File.write!(Path.join(path, "p-m-#{target}.json"), "broken")
    assert_reply closed(s, target), :ok, %{"panels" => "unavailable", "rows" => []}
  end

  defp assignment(target, revision \\ 0, rows \\ 1, width \\ 1, state \\ "done") do
    stages = for i <- 1..width, do: %{"key" => "s#{i}", "name" => "Stage #{i}"}
    since = %{"state" => state, "since" => "2025-01-02T03:04:05Z"}

    items =
      for i <- 1..rows do
        %{
          "key" => "r#{i}",
          "title" => "Task #{i}",
          "agent_id" => "app",
          "cells" => List.duplicate(since, width)
        }
      end

    block = %{"stages" => stages, "rows" => items}
    content = %{"title" => @private, "blocks" => [block]}

    {:panel,
     {:v2, %{"target" => target, "panel_revision" => revision, "panel_content" => content}}}
  end

  test "both panel declarations receive complete text and the same v2 surface", %{b: b} do
    target = open("lobby")
    old = client("op", ["panels.v1"])
    assert {:ok, _} = StateSheets.agent(b, assignment(target))
    assert_push "panel_changed", %{"row" => row}
    assert row["surface"]["createSurface"]["catalogId"] == KaoiroServer.PanelCatalog.v2_id()

    assert String.split(row["text"], "\n") == [
             ~s|Title: "#{@private}"|,
             ~s'Assignments: Work | Agent | "Stage 1"',
             ~s'Row 1: "Task 1" | "app" | Done 2025-01-02 03:04 UTC (author)'
           ]

    new = client("admin", ~w(panels.v1 panels.v2))

    for s <- [old, new] do
      req = live(s)
      assert_push @snapshot, %{"request_id" => ^req, "panels" => [^row]}
    end

    {:ok, _} = Matters.request("close_matter", %{"matter_id" => target})
    for s <- [old, new], do: assert_reply(closed(s, target), :ok, %{"panels" => [^row]})
  end

  test "a viewer declaring both catalogs gets no panels, including after reconnect", %{b: b} do
    target = open("lobby")
    s = client("view", ~w(panels.v1 panels.v2))
    req = %{"version" => "0", "room_id" => "lobby", "request_id" => Rooms.new_id()}
    assert_reply push(s, @read, req), :error, %{reason: "forbidden"}
    assert {:ok, _} = StateSheets.agent(b, assignment(target))
    :sys.get_state(s.channel_pid)
    refute_push "panel_changed", _, 0
    close(s)
    {:ok, _} = Matters.request("close_matter", %{"matter_id" => target})
    s = client("view", ~w(panels.v1 panels.v2))
    assert_reply closed(s, target), :error, %{reason: "forbidden"}
    assert_reply push(s, @read, req), :error, %{reason: "forbidden"}
    refute_push @snapshot, _, 0
  end

  test "viewer has no subscription or parsing oracle", %{b: b} do
    s = client("view")

    for event <- [@read, @closed] do
      assert_reply push(s, event, %{"agent_id" => @author}), :error, %{reason: "forbidden"}
    end

    refute Enum.any?(
             Registry.lookup(KaoiroServer.PubSub, "state_sheets"),
             &(elem(&1, 0) == s.channel_pid)
           )

    {:ok, _} = StateSheets.agent(b, report(@gap))
    :sys.get_state(s.channel_pid)
    refute_push @changed, _, 0
    refute_push "panel_changed", _, 0
  end

  test "demotion during reads withholds the snapshot, private reply and subsequent pushes", %{
    b: b
  } do
    target = open("lobby")
    {:ok, _} = StateSheets.agent(b, report(target))
    {:ok, _} = StateSheets.agent(b, assignment(target))
    {:ok, _} = Matters.request("close_matter", %{"matter_id" => target})
    s = client("op")

    r =
      paused(fn _ ->
        r = closed(s, target)
        live(s)
        Application.put_env(:kaoiro_server, :client_tokens, "op:viewer")
        r
      end)

    assert_reply r, :error, %{reason: "forbidden"}
    {:ok, _} = StateSheets.agent(b, report("none:closed:" <> target))
    {:ok, _} = StateSheets.agent(b, panel("none:closed:" <> target))
    {:ok, _} = StateSheets.agent(b, assignment("none:closed:" <> target, 1))
    :sys.get_state(s.channel_pid)
    refute_push @snapshot, _, 0
    refute_push @changed, _, 0
    refute_push "panel_changed", _, 0
  end

  test "owner death invalidates outstanding requests, later reads and new joins until reset" do
    s = client("op")
    owner = Process.whereis(StateSheets)
    {^owner, mon} = :sys.get_state(s.channel_pid).assigns.sheet_owner

    paused(fn _ ->
      r = closed(s, Rooms.new_id())
      req = live(s)
      :ok = Supervisor.terminate_child(StateSheetSupervisor, StateSheets)
      assert_reply r, :error, %{reason: "sheet_unavailable"}
      assert_push @snapshot, %{"request_id" => ^req, "unavailable" => true}
    end)

    assert_push @snapshot, global
    assert global == %{"version" => "0", "unavailable" => true}
    other = client("admin")
    assert_push @snapshot, ^global

    for c <- [s, other] do
      req = live(c)
      assert_push @snapshot, %{"request_id" => ^req, "unavailable" => true}
      assert_reply closed(c, Rooms.new_id()), :error, %{reason: "sheet_unavailable"}
      responsive(c)
    end

    {:ok, _} = Supervisor.restart_child(StateSheetSupervisor, StateSheets)

    for c <- [s, other] do
      assert_push @reset, %{"version" => "0"}
      send(c.channel_pid, {:DOWN, mon, :process, owner, :late})
      req = live(c)
      assert_push @snapshot, %{"request_id" => ^req, "rows" => []}
    end

    refute_push @snapshot, _, 0
  end

  test "a timed out read cannot deliver a late baseline" do
    s = client("op")

    paused(fn _ ->
      req = live(s)

      assert_push @snapshot,
                  %{"request_id" => ^req, "unavailable" => true},
                  5_000 + TestTimeouts.store_step()
    end)

    next = live(s)
    assert_push @snapshot, %{"request_id" => ^next, "rows" => []}
    refute_push @snapshot, _, 0
  end

  test "only known fields and valid IDs are accepted, and private parameters are filtered" do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    s = client("op")
    live = %{"version" => "0", "room_id" => "lobby", "request_id" => Rooms.new_id()}
    closed = %{"version" => "0", "matter_id" => Rooms.new_id()}

    log =
      capture_log(fn ->
        invalid = %{"version" => %{"sheet_content" => @private}}
        assert_reply push(s, @closed, invalid), :error, %{reason: "invalid_payload"}

        for {event, params, key} <- [
              {@read, live, "room_id"},
              {@read, live, "request_id"},
              {@closed, closed, "matter_id"}
            ] do
          assert_reply push(s, event, Map.put(params, key, "bad")), :error, %{
            reason: "invalid_payload",
            field: ^key
          }

          for extra <- [
                %{"agent_id" => @author},
                %{"probe" => "VisibleMarker", "sheet_content" => %{"reached" => @private}}
              ] do
            assert_reply push(s, event, Map.merge(params, extra)), :error, %{
              reason: "invalid_payload",
              field: "unknown_field"
            }
          end
        end
      end)

    assert log =~ "VisibleMarker"
    refute log =~ @private
  end

  defp quotes(bytes), do: String.duplicate("\"", bytes)

  # Preserve all 120 author timestamps. Quotes expand again in the text fallback.
  defp full_panel({:panel, {:v2, params}}) do
    [block] = params["panel_content"]["blocks"]

    rows =
      for row <- block["rows"] do
        %{row | "title" => quotes(96), "agent_id" => nil, "cells" => List.duplicate("active", 6)}
      end

    table = %{"columns" => ["a", "b"], "rows" => List.duplicate([quotes(64), quotes(64)], 10)}
    blocks = [%{block | "rows" => rows}, table, %{"text" => quotes(384)}]
    panel = %{"title" => quotes(96), "blocks" => blocks ++ [%{"text" => ""}]}
    gap = 10_240 - byte_size(Jason.encode!(panel))
    padding = quotes(div(gap, 2)) <> String.duplicate("x", rem(gap, 2))
    full = %{panel | "blocks" => blocks ++ [%{"text" => padding}]}
    assert byte_size(Jason.encode!(full)) == 10_240
    {:panel, {:v2, %{params | "panel_revision" => 1, "panel_content" => full}}}
  end

  test "128 full reports and assignment panels fit the live and closed frames" do
    target = open("lobby")
    first = assignment(target, 0, 20, 6, "active")
    replacement = full_panel(first)
    step = %{"name" => quotes(96), "note" => quotes(96), "state" => "planned"}

    fields = %{
      "reached" => quotes(768),
      "next" => quotes(384),
      "course" => List.duplicate(step, 7)
    }

    report = {:report, %{"target" => target, "revision" => 0, "sheet_content" => fields}}
    ids = for i <- 1..128, do: String.pad_leading("#{i}", 256, "a")

    id = hd(ids)
    AgentDirectory.record(id, "example", quotes(256))
    {_, token} = DeliveryStates.bind_resync(id, "gen", self())
    b = {id, "gen", {self(), token}, DeliveryStates.incarnation(id)}
    assert {:ok, %{revision: 1}} = StateSheets.agent(b, report)
    assert {:ok, %{panel_revision: 1}} = StateSheets.agent(b, first)
    assert {:ok, %{panel_revision: 2}} = StateSheets.agent(b, replacement)

    # The other authors only need the same bytes on disk.
    dir = Application.fetch_env!(:kaoiro_server, :state_sheets_path)

    for name <- ["m-#{target}.json", "p-m-#{target}.json"] do
      path = Path.join(dir, name)
      doc = Jason.decode!(File.read!(path))
      [row] = doc["rows"]
      rows = for id <- ids, do: %{row | "agent_id" => id}
      File.write!(path, Jason.encode!(%{doc | "rows" => rows}))
    end

    s = client("op")
    req = live(s)

    assert_push @snapshot,
                %{"request_id" => ^req, "target" => ^target} = snapshot,
                TestTimeouts.store_step()

    for key <- ~w(rows panels) do
      assert Enum.sort(Enum.map(snapshot[key], & &1["agent_id"])) == Enum.sort(ids)
    end

    for panel <- snapshot["panels"] do
      assert panel["revision"] == 2
      assert length(Regex.scan(~r/2025-01-02 03:04 UTC \(author\)/, panel["text"])) == 120
    end

    {:ok, _} = Matters.request("close_matter", %{"matter_id" => target})
    assert_reply closed(s, target), :ok, response, TestTimeouts.store_step()
    assert response == Map.delete(snapshot, "request_id")
    assert TransportLimits.push_frame_bytes("agents:lobby", @snapshot, snapshot) <= 7_998_976
    assert TransportLimits.reply_frame_bytes("agents:lobby", response) <= 7_998_976
  end

  # Valid files cannot reach this boundary. Replace the queued reply with
  # an oversized projection to exercise the transport's independent limit.
  test "escaped frame budget includes request metadata, rendered text and removals" do
    s = client("op")
    topic = "agents:lobby"
    row = %{"reached" => "\"\\", "course" => [], "display_name" => ""}
    view = %{target: @gap, room_id: "lobby", rows: [row], panels: []}

    paused(fn owner ->
      for extra <- [0, 1], kind <- [:room, :closed] do
        key = if kind == :room, do: "lobby", else: Rooms.new_id()
        ref = if kind == :room, do: live(s), else: closed(s, key)
        projected = SheetEvents.snapshot(view)

        budget =
          if kind == :room do
            TransportLimits.push_payload_budget(
              topic,
              @snapshot,
              Map.put(projected, "request_id", ref)
            )
          else
            TransportLimits.reply_payload_budget(topic, projected)
          end

        padded = %{row | "display_name" => String.duplicate("x", budget + extra)}
        :sys.get_state(s.channel_pid)
        {:messages, queued} = Process.info(owner, :messages)
        {:"$gen_call", from, {:read, {^kind, ^key}}} = List.last(queued)
        GenServer.reply(from, {:ok, %{view | rows: [padded]}})

        case {kind, extra} do
          {:room, 0} ->
            assert_push @snapshot, %{"rows" => [_]}, TestTimeouts.store_step()

          {:room, 1} ->
            assert_push @snapshot,
                        %{"unavailable" => true, "request_id" => ^ref},
                        TestTimeouts.store_step()

          {:closed, 0} ->
            assert_reply ref, :ok, %{"rows" => [_]}

          {:closed, 1} ->
            assert_reply ref, :error, %{reason: "sheet_unavailable"}
        end
      end
    end)

    payload = SheetEvents.change({"lobby", @gap}, row, [""])
    size = TransportLimits.push_payload_budget(topic, @changed, payload)

    send(
      s.channel_pid,
      {:state_sheet_changed, {"lobby", @gap}, row, [String.duplicate("x", size + 1)]}
    )

    assert_push @snapshot, %{"target" => @gap, "unavailable" => true}, TestTimeouts.store_step()
  end

  test "a missing transport reference cannot start a private read" do
    s = client("op")
    payload = %{"version" => "0", "matter_id" => Rooms.new_id()}

    send(s.channel_pid, %Phoenix.Socket.Message{
      topic: s.topic,
      event: @closed,
      payload: payload,
      ref: nil
    })

    assert_receive %Phoenix.Socket.Reply{
                     ref: nil,
                     status: :error,
                     payload: %{reason: "invalid_payload"}
                   },
                   TestTimeouts.durable_reply()
  end

  test "malformed notices and owner replies fail privately without logging the last message" do
    s = client("op")
    bad = %{"reached" => @private}

    log =
      capture_log(fn ->
        send(s.channel_pid, {:state_sheet_changed, {"lobby", @gap}, bad, []})
        assert_push @reset, reset
        assert reset == %{"version" => "0"}
        refute_push @snapshot, _, 0

        paused(fn owner ->
          id = live(s)
          ref = closed(s, Rooms.new_id())
          :sys.get_state(s.channel_pid)
          {:messages, messages} = Process.info(owner, :messages)

          for {:"$gen_call", from, {:read, _}} <- messages do
            GenServer.reply(
              from,
              {:ok, %{room_id: "lobby", target: @gap, rows: [bad], panels: []}}
            )
          end

          assert_push @snapshot, %{"request_id" => ^id, "unavailable" => true}
          assert_reply ref, :error, %{reason: "sheet_unavailable"}
        end)

        next = live(s)
        assert_push @snapshot, %{"request_id" => ^next, "rows" => []}
        refute_push @reset, _, 0

        Application.put_env(:kaoiro_server, :client_tokens, "op:viewer")
        send(s.channel_pid, {:state_sheet_changed, {"lobby", @gap}, bad, []})
        :sys.get_state(s.channel_pid)
        refute_push @reset, _, 0
      end)

    assert length(Regex.scan(~r/state_sheets channel event failed/, log)) == 4
    refute log =~ @private
    refute log =~ @gap
  end
end
