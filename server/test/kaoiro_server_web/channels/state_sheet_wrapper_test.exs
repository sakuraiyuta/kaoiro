defmodule KaoiroServerWeb.StateSheetWrapperTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog

  alias KaoiroServer.{
    AgentStatusLines,
    DeliveryStates,
    InterAgentReplyBasis,
    Matters,
    Rooms,
    StateSheets,
    StateSheetSupervisor,
    TestTimeouts,
    TokenDenylist
  }

  alias KaoiroServerWeb.{WrapperChannel, WrapperSocket}

  @id "sheet.alpha"
  @read "sheet_target"
  @write "report_state"
  @gap "none:room:lobby"
  @secret "PrivateSheetMarker"
  @own %{"include_row" => true}
  @step %{"name" => "Test", "state" => "active"}

  setup do
    Process.flag(:trap_exit, true)
    :ok
  end

  defp join_sheet(id \\ @id, version \\ "v1", registered? \\ true, panels \\ nil, extra \\ %{}) do
    params = %{
      "persona_id" => "default",
      "inter_agent_delivery_ack" => "dispatch-v1",
      "delivery_resync" => "skip-v1",
      "delivery_generation" => id,
      "operator_questions" => "v1"
    }

    params = if version, do: Map.put(params, "state_sheet", version), else: params

    params = if panels, do: Map.put(params, "panels", panels), else: params

    {:ok, caps, s} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(WrapperChannel, "wrapper:" <> id, Map.merge(params, extra))

    if registered? and version == "v1",
      do: assert(caps["state_sheet"] == "v1"),
      else: refute(Map.has_key?(caps, "state_sheet"))

    if registered? and version == "v1" and panels == "v1",
      do: assert(caps["panels"] == "v1"),
      else: refute(Map.has_key?(caps, "panels"))

    if registered? and version == "v1" and panels == "v1" and extra["panel_catalog"] == "v2",
      do: assert(caps["panel_catalog"] == "v2"),
      else: refute(Map.has_key?(caps, "panel_catalog"))

    if registered? and version == "v1" and extra["sheet_matter"] == "v1",
      do: assert(caps["sheet_matter"] == "v1"),
      else: refute(Map.has_key?(caps, "sheet_matter"))

    s
  end

  defp report(revision \\ 0, fields \\ %{}) do
    %{
      "target" => @gap,
      "revision" => revision,
      "sheet_content" => Map.put_new(fields, "reached", @secret)
    }
  end

  defp call(s, event, params), do: push(s, event, Map.put_new(params, "version", "0"))

  defp ok(s, event, params \\ %{}) do
    assert_reply call(s, event, params), :ok, %{"version" => "0"} = result
    Map.delete(result, "version")
  end

  defp error(s, event, params, reason) do
    assert_reply call(s, event, params), :error, %{version: "0", reason: ^reason} = result
    Map.drop(result, [:version, :reason])
  end

  defp pause(run) do
    pid = Process.whereis(StateSheets)
    :sys.suspend(pid)

    try do
      run.(pid)
    after
      if Process.alive?(pid), do: :sys.resume(pid)
    end
  end

  @panel %{"title" => "Title", "blocks" => [%{"text" => @secret}]}
  @put %{"target" => @gap, "panel_revision" => 0, "panel_content" => @panel}

  @v2 %{"panel_catalog" => "v2"}
  @include %{"include_panel" => true}
  @stage %{"key" => "s", "name" => "Build"}
  @row %{"key" => "r", "title" => "App", "agent_id" => nil, "cells" => ["done"]}
  @table %{@panel | "blocks" => [%{"stages" => [@stage], "rows" => [@row]}]}
  @assignments %{@put | "panel_content" => @table}

  test "only the current join can enable assignments, with both v1 capabilities" do
    for {sheet, panels} <- [{nil, "v1"}, {"v2", "v1"}, {"v1", nil}, {"v1", "v2"}] do
      s = join_sheet(@id, sheet, true, panels, @v2)
      reason = if sheet == "v1", do: "panel_unavailable", else: "sheet_unavailable"
      error(s, "put_panel", @assignments, reason)
      close(s)
    end

    for extra <- [%{}, %{"panel_catalog" => "v1"}, %{"panel_catalog" => true}] do
      s = join_sheet(@id, "v1", true, "v1", extra)
      error(s, "put_panel", Map.merge(@assignments, @v2), "invalid_payload")
      error(s, @read, Map.merge(@include, @v2), "invalid_payload")
      error(s, "put_panel", @assignments, "panel_unavailable")
      close(s)
    end
  end

  test "a valid v2 replacement cannot overwrite the v1 panel without negotiation" do
    s = join_sheet(@id, "v1", true, "v1")
    assert %{"panel_revision" => 1} = ok(s, "put_panel", @put)
    assert {:ok, _} = KaoiroServer.PanelCatalog.prepare_v2(@table, nil, ~U[2026-12-30 00:00:00Z])

    for n <- [0, 1] do
      params = %{@assignments | "panel_revision" => n}
      assert error(s, "put_panel", params, "panel_unavailable") == %{}
    end

    assert %{"panel" => @panel, "panel_revision" => 1} = ok(s, @read, @include)
  end

  test "losing and regaining v2 protects the saved panel without blocking reports" do
    s = join_sheet(@id, "v1", true, "v1", @v2)
    assert ok(s, "put_panel", @assignments) == %{"panel_revision" => 1, "drawn" => false}
    assert %{"panel_revision" => 1, "panel" => @table} = ok(s, @read, @include)
    assert %{panel_revision: 1} = error(s, "put_panel", @assignments, "stale_revision")
    close(s)

    old = join_sheet(@id, "v1", true, "v1")
    assert %{"revision" => 1} = ok(old, @write, report())

    assert ok(old, @read, @include) == %{
             "target" => @gap,
             "revision" => 1,
             "panel_unavailable" => true
           }

    for n <- [0, 1] do
      params = %{@put | "panel_revision" => n}
      assert error(old, "put_panel", params, "panel_unavailable") == %{}
    end

    close(old)

    s = join_sheet(@id, "v1", true, "v1", @v2)
    assert %{"panel_revision" => 1, "panel" => @table} = ok(s, @read, @include)
    long = %{@panel | "blocks" => List.duplicate(%{"text" => String.duplicate("\"", 384)}, 4)}
    params = %{@put | "panel_revision" => 1, "panel_content" => long}
    assert %{limit: 3072} = error(s, "put_panel", params, "too_large")
    assert %{"panel_revision" => 2} = ok(s, "put_panel", %{@put | "panel_revision" => 1})
    assert %{"panel" => @panel} = ok(s, @read, @include)
  end

  test "a neighbor's v2 panel leaves v1 usable and drawn still checks v1" do
    {:ok, %{"matter" => %{"id" => target}}} =
      Matters.request("open_matter", %{"room_id" => "lobby", "title" => "Test"})

    s = join_sheet(@id, "v1", true, "v1", @v2)
    other = join_sheet("sheet.other", "v1", true, "v1")
    Rooms.instructed(@id, ["panels.v2"])
    assert %{"drawn" => false} = ok(s, "put_panel", %{@assignments | "target" => target})
    assert %{"panel_revision" => 1} = ok(other, "put_panel", %{@put | "target" => target})
    assert %{"panel" => @panel} = ok(other, @read, @include)
    Rooms.instructed(@id, ["panels.v1"])
    assert %{"drawn" => true, "panel" => @table} = ok(s, @read, @include)
  end

  test "incomplete assignment blocks list only the negotiated choices" do
    blocks = [%{"stage" => [@stage], "rows" => [@row]}, %{"stages" => [@stage]}]

    for {extra, expected} <- [
          {%{}, "{text}, {columns,rows} or {items}"},
          {@v2, "{text}, {columns,rows}, {items} or {stages,rows}"}
        ] do
      s = join_sheet(@id, "v1", true, "v1", extra)

      for block <- blocks do
        bad = put_in(@assignments, ["panel_content", "blocks"], [block])

        assert %{field: "blocks[0]", expected: ^expected} =
                 error(s, "put_panel", bad, "invalid_payload")
      end

      close(s)
    end
  end

  test "an old channel cannot return an assignment after losing ownership" do
    s = join_sheet(@id, "v1", true, "v1", @v2)
    ok(s, "put_panel", @assignments)
    ref = hold_panel_reply(s, @read, @include)
    :ok = InterAgentReplyBasis.register(@id, self(), false, false, true)
    :sys.resume(s.channel_pid)
    assert_reply ref, :error, %{reason: "sheet_unavailable"} = reply
    refute Map.has_key?(reply, "panel")
  end

  test "panels need both capabilities, and never accept caller routing or display hints" do
    for version <- [nil, "v2"] do
      s = join_sheet(@id, "v1", true, version)
      error(s, "put_panel", @put, "panel_unavailable")
      error(s, @read, %{"include_panel" => true}, "panel_unavailable")
      close(s)
    end

    s = join_sheet(@id, "v1", true, "v1")

    for key <- ~w(room_id agent_id drawn surface revision) do
      error(s, "put_panel", Map.put(@put, key, "fake"), "invalid_payload")
    end

    error(s, @read, %{"include_panel" => nil}, "invalid_payload")

    assert ok(s, @read, %{"include_panel" => true}) ==
             %{
               "target" => @gap,
               "revision" => 0,
               "panel_revision" => 0,
               "panel" => nil,
               "drawn" => false
             }

    assert ok(s, "put_panel", @put) == %{"panel_revision" => 1, "drawn" => false}
    assert error(s, "put_panel", @put, "stale_revision") == %{target: @gap, panel_revision: 1}
    assert ok(s, @read) == %{"target" => @gap, "revision" => 0}
    assert %{"panel" => @panel, "row" => nil} = ok(s, @read, Map.put(@own, "include_panel", true))

    bad = %{
      @put
      | "panel_revision" => 1,
        "panel_content" => %{@panel | "blocks" => [%{"action" => @secret}]}
    }

    assert %{field: "blocks[0]", expected: _} = error(s, "put_panel", bad, "invalid_payload")
    scalar = put_in(bad, ["panel_content", "blocks"], ["text"])

    assert %{field: "blocks[0]", expected: "{text}, {columns,rows} or {items}"} =
             error(s, "put_panel", scalar, "invalid_payload")
  end

  test "a recorded operator instruction changes advice on reads and writes" do
    s = join_sheet(@id, "v1", true, "v1")
    old = Application.get_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "op:operator")
    on_exit(fn -> Application.put_env(:kaoiro_server, :client_tokens, old) end)

    :ok =
      KaoiroServer.AgentStates.put(%{
        "agent_id" => @id,
        "state" => "waiting_input",
        "version" => "0",
        "ts" => DateTime.utc_now() |> DateTime.to_iso8601(),
        "type" => "state_change"
      })

    {:ok, socket} = connect(KaoiroServerWeb.ClientSocket, %{"token" => "op"})
    declaration = %{name: "App", version: "1", features: ["panels.v1"]}
    {:ok, _, client} = join(socket, "agents:lobby", %{client_declaration: declaration})
    assert_reply call(client, "instruction", %{"agent_id" => @id, "text" => "hi"}), :ok
    assert ok(s, "put_panel", @put) == %{"panel_revision" => 1, "drawn" => true}
    assert %{"drawn" => true} = ok(s, @read, %{"include_panel" => true})
  end

  # Let the owner finish, but hold its reply before the channel looks up drawn.
  defp hold_panel_reply(s, event, params) do
    ref =
      pause(fn _ ->
        ref = call(s, event, params)
        error(s, @read, %{}, "sheet_busy")
        :sys.suspend(s.channel_pid)
        ref
      end)

    assert {:ok, %{panels: [_]}} = StateSheets.read({:room, "lobby"})
    ref
  end

  test "the channel checks ownership after looking up the panel hint" do
    s = join_sheet(@id, "v1", true, "v1")
    ref = hold_panel_reply(s, "put_panel", @put)
    rooms = Process.whereis(Rooms)
    :sys.suspend(rooms)

    try do
      :sys.resume(s.channel_pid)

      KaoiroServer.StatusLinesFixture.eventually(fn ->
        {:messages, messages} = Process.info(rooms, :messages)
        Enum.any?(messages, &match?({:"$gen_call", _, {:client_of, @id, "lobby"}}, &1))
      end)

      :ok = InterAgentReplyBasis.register(@id, self(), false, false, true)
    after
      :sys.resume(rooms)
    end

    assert_reply ref, :error, %{reason: "sheet_change_unconfirmed"}, TestTimeouts.store_step()
  end

  test "panel hints use the room where the target was fixed" do
    s = join_sheet(@id, "v1", true, "v1")

    for {event, params} <- [{"put_panel", @put}, {@read, %{"include_panel" => true}}] do
      {:ok, _} = Rooms.change({:move, @id, "lobby"})
      ref = hold_panel_reply(s, event, params)
      {:ok, %{room_id: room}} = Rooms.create("Next")

      try do
        {:ok, _} = Rooms.change({:move, @id, room})
        Rooms.instructed(@id, ["panels.v1"])
        assert {@id, ["panels.v1"]} = Rooms.client_of(@id, room, TestTimeouts.store_step())
      after
        :sys.resume(s.channel_pid)
      end

      assert_reply ref, :ok, %{"drawn" => false, "panel_revision" => 1} = view
      refute Jason.encode!(view) =~ room
    end
  end

  test "losing the owner after a panel save starts leaves the outcome unconfirmed" do
    s = join_sheet(@id, "v1", true, "v1")

    pause(fn _ ->
      ref = call(s, "put_panel", @put)
      error(s, @read, %{}, "sheet_busy")
      :ok = Supervisor.terminate_child(StateSheetSupervisor, StateSheets)

      try do
        assert_reply ref, :error, %{reason: "sheet_change_unconfirmed"}
        error(s, "put_panel", @put, "sheet_unavailable")
      after
        {:ok, _} = Supervisor.restart_child(StateSheetSupervisor, StateSheets)
      end
    end)
  end

  test "only a declared v1 join can use the commands and peers cannot see the capability" do
    for v <- [nil, "v2", true] do
      s = join_sheet(@id, v)
      for event <- [@read, @write], do: error(s, event, report(), "sheet_unavailable")
      close(s)
    end

    s = join_sheet()
    assert InterAgentReplyBasis.snapshot()[@id] == "legacy"
    assert InterAgentReplyBasis.sheets?(@id, s.channel_pid)
    refute InterAgentReplyBasis.sheets?(@id, self())
    InterAgentReplyBasis.register(@id, s.channel_pid, false, false, false)
    error(s, @write, report(), "agent_leaving")
    assert {:ok, %{rows: []}} = StateSheets.read({:room, "lobby"})
  end

  test "a full registry prevents the v1 echo and both sheet commands" do
    for n <- 1..1000, do: :ok = InterAgentReplyBasis.register("full.#{n}", self(), false)
    assert :unreported = InterAgentReplyBasis.register(@id, self(), false)
    s = join_sheet(@id, "v1", false, "v1", @v2)
    error(s, @read, @own, "sheet_unavailable")
    error(s, @write, report(), "sheet_unavailable")
  end

  test "own row only, no public copy, omission preserves the course while [] clears it" do
    s = join_sheet()
    {:ok, _} = Rooms.nominate("lobby", "offline.choice")
    assert ok(s, @read, @own) == %{"target" => @gap, "revision" => 0, "row" => nil}

    assert ok(s, @write, report(0, %{"next" => "Check", "course" => [@step]})) == %{
             "revision" => 1
           }

    assert ok(s, @read) == %{"target" => @gap, "revision" => 1}
    assert %{"revision" => 2} = ok(s, @write, report(1))
    assert %{"row" => row} = ok(s, @read, @own)
    assert %{"agent_id" => @id, "revision" => 2, "reached" => @secret, "course" => [@step]} = row
    refute Jason.encode!(row) =~ "offline.choice"
    refute Map.has_key?(row, "next")
    refute Map.has_key?(row, "text")
    assert %{"row" => nil, "revision" => 0} = ok(join_sheet("sheet.beta"), @read, @own)
    assert %{"revision" => 3} = ok(s, @write, report(2, %{"course" => []}))
    assert %{"row" => %{"course" => []}} = ok(s, @read, @own)
    assert {:ok, nil} = AgentStatusLines.read_latest(@id)
  end

  test "a stale report returns only the checked target and own revision" do
    s = join_sheet()
    ok(s, @write, report())
    assert error(s, @write, report(), "stale_revision") == %{target: @gap, revision: 1}

    {:ok, %{"matter" => %{"id" => id}}} =
      Matters.request("open_matter", %{"room_id" => "lobby", "title" => "Test"})

    assert error(s, @write, report(1), "stale_target") == %{target: id, revision: 0}
    assert %{"row" => nil} = ok(s, @read, @own)
  end

  for change <- [:move, :revoke, :rebind] do
    test "stale hint withheld after #{change} during load" do
      s = join_sheet()
      ok(s, @write, report())
      parent = self()
      original = :sys.get_state(StateSheets).io

      hold = fn :read_file, args ->
        send(parent, :reading)

        receive do
          :go -> original.(:read_file, args)
        end
      end

      :sys.replace_state(StateSheets, &%{&1 | io: hold})
      ref = call(s, @write, report())

      reason =
        try do
          assert_receive :reading, TestTimeouts.store_step()
          invalidate(unquote(change))
        after
          send(StateSheets, :go)
          :sys.replace_state(StateSheets, &%{&1 | io: original})
        end

      assert_reply ref, :error, payload
      assert payload == %{version: "0", reason: reason}
    end
  end

  defp invalidate(:move) do
    {:ok, %{room_id: room}} = Rooms.create("Other")
    {:ok, _} = Rooms.change({:move, @id, room})
    "stale_target"
  end

  defp invalidate(:revoke) do
    TokenDenylist.revoke(@id)
    "agent_revoked"
  end

  defp invalidate(:rebind) do
    DeliveryStates.bind_resync(@id, "new", self())
    "agent_leaving"
  end

  test "a pending save does not stall questions or retain the report in the socket" do
    s = join_sheet()

    ref =
      pause(fn pid ->
        ref = call(s, @write, report())
        error(s, @read, %{}, "sheet_busy")
        assert %{"questions" => []} = ok(s, "operator_question_read")
        assigns = :sys.get_state(s.channel_pid).assigns
        refute inspect(assigns, limit: :infinity) =~ @secret
        {request, ^pid, _, _, _} = assigns.sheet_request
        send(s.channel_pid, {:DOWN, request, :process, Process.whereis(Rooms), :noproc})
        send(s.channel_pid, {:DOWN, make_ref(), :process, pid, :noproc})
        error(s, @write, report(), "sheet_busy")
        ref
      end)

    assert_reply ref, :ok, %{"revision" => 1}
  end

  test "a superseded join cannot receive a private read or start another save" do
    s = join_sheet()
    ok(s, @write, report())

    ref =
      pause(fn _ ->
        ref = call(s, @read, @own)
        error(s, @read, %{}, "sheet_busy")
        InterAgentReplyBasis.register(@id, self(), false, false, true)
        ref
      end)

    assert_reply ref, :error, %{reason: "sheet_unavailable"}
    error(s, @write, report(1), "agent_leaving")
  end

  test "no owner differs from an owner lost after a write was queued" do
    s = join_sheet()

    pause(fn _ ->
      ref = call(s, @write, report())
      error(s, @read, %{}, "sheet_busy")
      :ok = Supervisor.terminate_child(StateSheetSupervisor, StateSheets)
      assert_reply ref, :error, %{reason: "sheet_change_unconfirmed"}
    end)

    for c <- [s, join_sheet("sheet.beta")] do
      error(c, @read, @own, "sheet_unavailable")
      error(c, @write, report(), "sheet_unavailable")
      assert %{"questions" => []} = ok(c, "operator_question_read")
    end

    {:ok, _} = Supervisor.restart_child(StateSheetSupervisor, StateSheets)
    assert %{"revision" => 0} = ok(s, @read)
  end

  test "a write times out before the wrapper and late messages cannot finish the next read" do
    s = join_sheet()

    {ref, next} =
      pause(fn owner ->
        started = System.monotonic_time(:millisecond)
        ref = call(s, @write, report())
        {id, ^owner, :write, _, _} = :sys.get_state(s.channel_pid).assigns.sheet_request

        assert_reply ref,
                     :error,
                     %{reason: "sheet_change_unconfirmed"},
                     9_000 + TestTimeouts.store_step()

        assert System.monotonic_time(:millisecond) - started < 10_000

        next = call(s, @read, @own)
        send(s.channel_pid, {:sheet_timeout, id})
        send(s.channel_pid, {[:alias | id], {:ok, %{revision: 99}}})
        send(s.channel_pid, {:DOWN, id, :process, owner, :noproc})
        error(s, @read, %{}, "sheet_busy")
        {ref, next}
      end)

    assert_reply next, :ok, %{"revision" => 1, "row" => %{"reached" => @secret}}
    refute_receive %Phoenix.Socket.Reply{ref: ^ref}, 0
  end

  test "strict fields, byte and item limits and filtered logs" do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    s = join_sheet(@id, "v1", true, "v1")

    log =
      capture_log(fn ->
        error(
          s,
          "put_panel",
          Map.merge(@put, %{
            "version" => %{"panel_content" => @secret},
            "probe" => "VisibleMarker"
          }),
          "invalid_payload"
        )

        for {event, base} <- [{@read, %{}}, {@write, report()}], key <- ["agent_id", "extra"] do
          assert error(s, event, Map.put(base, key, "VisibleMarker"), "invalid_payload") == %{
                   field: "unknown_field"
                 }
        end

        error(s, @read, %{"include_row" => nil}, "invalid_payload")
        error(s, @write, report(0, %{"course" => nil}), "invalid_payload")
        error(s, @write, report(0, %{"next" => nil}), "invalid_payload")
        error(s, @write, report(0, %{"reached" => "\t"}), "invalid_payload")

        error(
          s,
          @read,
          %{"version" => %{"sheet_content" => @secret}, "include_row" => 0},
          "invalid_payload"
        )

        too_many = report(0, %{"course" => List.duplicate(@step, 8)})

        assert error(s, @write, too_many, "too_large") == %{
                 field: "course",
                 actual: 8,
                 limit: 7,
                 unit: :items
               }

        exact = String.duplicate("字", 256)

        assert error(s, @write, report(0, %{"reached" => exact <> "x"}), "too_large") == %{
                 field: "reached",
                 actual: 769,
                 limit: 768,
                 unit: :bytes
               }

        ok(s, @write, report(0, %{"reached" => exact, "course" => List.duplicate(@step, 7)}))
        ok(s, @write, report(1))
        ok(s, @read, @own)
      end)

    assert log =~ "VisibleMarker"
    refute log =~ @secret
  end

  @matter %{"sheet_matter" => "v1"}
  @ask %{"include_matter" => true}

  defp open_matter(title, goal) do
    params = %{"room_id" => "lobby", "title" => title, "goal" => goal}
    {:ok, %{"matter" => %{"id" => id}}} = Matters.request("open_matter", params)
    id
  end

  test "only a join that negotiated sheet_matter can read the matter" do
    id = open_matter("Test", "Goal")

    for extra <- [%{}, %{"sheet_matter" => "v2"}, %{"sheet_matter" => true}] do
      s = join_sheet(@id, "v1", true, "v1", extra)
      assert error(s, @read, @ask, "invalid_payload") == %{field: "unknown_field"}
      assert ok(s, @read) == %{"target" => id, "revision" => 0}
      close(s)
    end

    s = join_sheet(@id, nil, true, nil, @matter)
    error(s, @read, @ask, "sheet_unavailable")
    close(s)

    s = join_sheet(@id, "v1", true, "v1", @matter)
    matter = %{"title" => "Test", "goal" => "Goal"}
    assert ok(s, @read, @ask) == %{"target" => id, "revision" => 0, "matter" => matter}
    assert %{"matter" => ^matter, "panel" => nil} = ok(s, @read, Map.merge(@ask, @include))

    for params <- [%{}, %{"include_matter" => false}],
        do: assert(ok(s, @read, params) == %{"target" => id, "revision" => 0})

    assert error(s, @read, %{"include_matter" => nil}, "invalid_payload") ==
             %{field: "include_matter"}

    assert error(s, @write, Map.merge(report(), @ask), "invalid_payload") ==
             %{field: "unknown_field"}
  end

  test "reading a matter never logs its text, but its tool result is logged at debug" do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    {title, goal} = {"MarkedTitle", "MarkedGoal"}
    id = open_matter(title, goal)
    s = join_sheet(@id, "v1", true, "v1", @matter)

    log =
      capture_log(fn ->
        assert %{"matter" => %{"title" => ^title, "goal" => ^goal}} = ok(s, @read, @ask)

        ref =
          pause(fn _ ->
            ref = call(s, @read, @ask)
            error(s, @read, %{}, "sheet_busy")
            :sys.suspend(Matters)
            ref
          end)

        try do
          assert_reply ref, :error, %{reason: "sheet_unavailable"}, TestTimeouts.store_step()
        after
          :sys.resume(Matters)
        end

        {:ok, _} = Matters.request("close_matter", %{"matter_id" => id})
        assert %{"matter" => nil} = ok(s, @read, @ask)
      end)

    assert log =~ "include_matter"
    refute log =~ title
    refute log =~ goal

    # The same scan finds the text where it does go into the log.
    result = %{
      "kind" => "tool_result",
      "text" => Jason.encode!(%{"title" => title, "goal" => goal})
    }

    log =
      capture_log(fn ->
        push(s, "envelope", %{"version" => "0", "type" => "log", "payload" => result})
        ok(s, @read)
      end)

    assert log =~ title and log =~ goal
  end

  test "owner lost between lookup and send has not received the report" do
    s = join_sheet()
    dead = Process.whereis(StateSheets)
    :ok = Supervisor.terminate_child(StateSheetSupervisor, StateSheets)
    ref = make_ref()

    # Exercise a real send_request to a dead PID from the joined process.
    :sys.replace_state(s.channel_pid, fn socket ->
      id = StateSheets.request(dead, :never_received)
      timer = Process.send_after(self(), {:sheet_timeout, id}, 9_000)
      dest = Phoenix.Channel.socket_ref(%{socket | ref: ref})

      Phoenix.Socket.assign(
        socket,
        :sheet_request,
        {id, dead, :write, dest, {timer, System.monotonic_time(:millisecond) + 9_000}}
      )
    end)

    assert_reply ref, :error, %{reason: "sheet_unavailable"}
    {:ok, _} = Supervisor.restart_child(StateSheetSupervisor, StateSheets)
  end

  test "an invalid owner response or dispatch failure cannot log a report" do
    s = join_sheet()

    log =
      capture_log(fn ->
        for {event, params, reason} <- [
              {@read, @own, "sheet_unavailable"},
              {@write, report(), "sheet_change_unconfirmed"}
            ] do
          pause(fn owner ->
            ref = call(s, event, params)
            error(s, @read, %{}, "sheet_busy")
            {:messages, messages} = Process.info(owner, :messages)
            [{:"$gen_call", from, _}] = messages
            GenServer.reply(from, {:ok, @secret})
            assert_reply ref, :error, %{reason: ^reason}
          end)
        end

        # Force a dispatch exception after accepting a request containing text.
        :sys.replace_state(s.channel_pid, fn socket ->
          %{socket | assigns: Map.delete(socket.assigns, :delivery_generation)}
        end)

        error(s, @write, report(), "sheet_change_unconfirmed")
        assert Process.alive?(s.channel_pid)
      end)

    assert length(Regex.scan(~r/state_sheets channel event failed/, log)) == 3
    refute log =~ @secret
    refute log =~ @id
  end
end
