defmodule KaoiroServer.StateSheetRulesTest do
  use ExUnit.Case, async: true
  alias KaoiroServer.{Rooms, StateSheetRules}
  import StateSheetRules

  @matter "b1862045-a2e3-4504-b962-5ca5217a55b2"
  @gap "none:room:lobby"
  @ctx %{
    agent_id: "a",
    display_name: "Author",
    reported_at: "2026-12-28T12:00:00.000000Z",
    room_id: "lobby",
    target: @matter
  }
  @fields %{"reached" => "Ready"}
  @step %{"name" => "Review", "state" => "active"}
  @max 9_007_199_254_740_991

  defp report(target, revision, fields \\ @fields) do
    %{"target" => target, "revision" => revision, "sheet_content" => fields}
  end

  defp gap(states) do
    Map.merge(@ctx, %{
      target: @gap,
      rooms: %{members: %{}},
      directory: %{},
      states: states,
      revoked: %{}
    })
  end

  test "targets distinguish rooms, matters and gaps in close order" do
    room = Rooms.new_id()
    other = %{"room_id" => room, "id" => Rooms.new_id()}
    # The clock went backwards between the two closes.
    old = %{"room_id" => "lobby", "id" => Rooms.new_id(), "closed_at" => "2026-12-28T12:00:01Z"}
    last = %{"room_id" => "lobby", "id" => @matter, "closed_at" => "2026-12-28T12:00:00Z"}
    history = %{open: [], closed: [other, last, old]}

    assert target(history, "lobby") == "none:closed:" <> @matter
    assert target(%{history | open: [other, last]}, "lobby") == @matter
    empty = %{open: [], closed: []}
    assert target(empty, room) == "none:room:" <> room
    assert target(empty, "lobby") == @gap

    targets = [@gap, "none:room:" <> room, room, "none:closed:" <> room, @matter]

    for current <- targets, late <- targets, current != late do
      ctx = %{@ctx | target: current}
      assert {:error, :stale_target} = change(%{}, ctx, report(late, 0))
    end

    assert {:error, :stale_target} = change(%{}, @ctx, report(@gap, 1))

    for bad <- [nil, 1, "", "lobby", "none:closed:lobby", @gap <> "/", @matter <> "\n"] do
      assert {:error, :invalid_payload, %{field: "target"}} =
               change(%{}, @ctx, report(bad, 0))
    end
  end

  test "only the authenticated author and server metadata enter the row" do
    input = report(@matter, 0)

    for bad <-
          [nil, [], Map.put(input, "agent_id", "b")] ++
            Enum.map(Map.keys(input), &Map.delete(input, &1)) do
      assert {:error, :invalid_payload, _} = change(%{}, @ctx, bad)
    end

    assert {:ok, %{"a" => row}, row, []} = change(%{}, @ctx, input)

    assert row == %{
             "agent_id" => "a",
             "display_name" => "Author",
             "reported_at" => @ctx.reported_at,
             "revision" => 1,
             "reached" => "Ready",
             "course" => []
           }

    renamed = %{@ctx | display_name: "New name"}

    assert {:ok, _, %{"display_name" => "New name"}, []} =
             change(%{"a" => row}, renamed, report(@matter, 1))

    assert {:ok, _, %{"display_name" => "a"}, []} =
             change(%{}, %{@ctx | display_name: nil}, input)
  end

  test "course omission preserves, [] clears and a new list replaces in order" do
    clear = Map.put(@fields, "course", [])
    assert {:ok, _, %{"course" => []}, []} = change(%{}, @ctx, report(@matter, 0, clear))

    steps = [
      %{"name" => "Plan", "state" => "done"},
      Map.put(@step, "note", " Monday "),
      %{"name" => "Land", "state" => "planned"}
    ]

    full = %{"reached" => " Draft ", "next" => " Review ", "course" => steps}
    assert {:ok, rows, row, []} = change(%{}, @ctx, report(@matter, 0, full))

    assert text(row) ==
             "Reached: Draft\nNext: Review\nCourse:\n1. [done] Plan\n" <>
               "2. [active] Review (Monday)\n3. [planned] Land"

    assert {:ok, rows, kept, []} = change(rows, @ctx, report(@matter, 1))
    assert kept["course"] == row["course"]
    refute Map.has_key?(kept, "next")
    assert text(kept) =~ "Reached: Ready\nCourse:"

    one = Map.put(@fields, "course", [@step])
    assert {:ok, rows, %{"course" => [@step]}, []} = change(rows, @ctx, report(@matter, 2, one))
    assert {:ok, _, cleared, []} = change(rows, @ctx, report(@matter, 3, clear))
    assert cleared["course"] == []
    assert text(cleared) == "Reached: Ready"
  end

  test "refusals name only a known field, never an unknown key supplied by the author" do
    extra = &Map.put(&1, "private", 1)

    assert change(%{}, @ctx, extra.(report(@matter, 0))) ==
             {:error, :invalid_payload, %{field: "report"}}

    assert content(extra.(@fields)) == {:error, :invalid_payload, %{field: "sheet_content"}}

    assert content(Map.put(@fields, "course", [extra.(@step)])) ==
             {:error, :invalid_payload, %{field: "course"}}
  end

  test "reject unknown keys, missing fields, nulls and non-enum states" do
    for bad <- [
          nil,
          "x",
          %{},
          Map.put(@fields, "stage", "x"),
          Map.put(@fields, "course", nil),
          Map.put(@fields, "course", %{})
        ] do
      assert {:error, :invalid_payload, _} = content(bad)
    end

    for bad <- [
          nil,
          [],
          Map.delete(@step, "name"),
          Map.delete(@step, "state"),
          Map.put(@step, "extra", 1),
          %{@step | "state" => "waiting"},
          %{@step | "state" => " active "},
          %{@step | "state" => 1}
        ] do
      assert {:error, :invalid_payload, _} =
               content(%{"reached" => "x", "course" => [@step, bad]})
    end
  end

  defp field_input(key, value) when key in ~w(name note),
    do: Map.put(@fields, "course", [Map.put(@step, key, value)])

  defp field_input(key, value), do: Map.put(@fields, key, value)

  test "validate before trimming and measure UTF-8 bytes after trimming" do
    controls = Enum.concat([0..31, 127..159, 0x2028..0x202E, 0x2066..0x2069])
    forbidden = for c <- controls, do: <<c::utf8, ?x>>

    for {key, limit} <- [{"reached", 768}, {"next", 384}, {"name", 96}, {"note", 96}] do
      for bad <- [nil, [], 1, true, <<255>>, "", "　 "] ++ forbidden do
        assert {:error, :invalid_payload, %{field: ^key}} = content(field_input(key, bad))
      end

      exact = String.duplicate("進", div(limit, 3))
      expected = field_input(key, exact)
      assert {:ok, ^expected} = content(field_input(key, " " <> exact <> " "))
      actual = limit + 1

      assert {:error, :too_large, %{field: ^key, unit: :bytes, limit: ^limit, actual: ^actual}} =
               content(field_input(key, exact <> "x "))
    end
  end

  test "invisible text in a report is refused, a stored course is not looked at" do
    blank = "\u3164"

    for key <- ~w(reached next name note), text <- [blank, "\u2800", "\u200B"] do
      assert {:error, :invalid_payload, %{field: ^key}} =
               change(%{}, @ctx, report(@matter, 0, field_input(key, text)))
    end

    seen = Map.put(@fields, "next", "👩\u200D💻")
    assert {:ok, rows, row, []} = change(%{}, @ctx, report(@matter, 0, seen))
    course = [%{@step | "name" => blank}]
    rows = %{rows | "a" => %{row | "course" => course}}
    assert {:ok, _, %{"course" => ^course}, []} = change(rows, @ctx, report(@matter, 1))
  end

  test "seven steps fit, eight are refused without clipping" do
    seven = Map.put(@fields, "course", List.duplicate(@step, 7))
    assert {:ok, ^seven} = content(seven)

    assert {:error, :too_large, %{field: "course", unit: :items, actual: 8, limit: 7}} =
             content(Map.update!(seven, "course", &[@step | &1]))
  end

  test "matter revisions are independent and only the first competing report wins" do
    rows = %{"b" => %{"revision" => @max}}
    assert {:ok, saved, %{"revision" => 1}, []} = change(rows, @ctx, report(@matter, 0))
    assert saved["b"] == rows["b"]
    assert {:error, :stale_revision} = change(saved, @ctx, report(@matter, 0))
    assert {:error, :stale_revision} = change(saved, @ctx, report(@matter, 2))

    assert {:error, :revision_exhausted} =
             change(rows, %{@ctx | agent_id: "b"}, report(@matter, @max))

    for bad <- [nil, "0", -1, 0.0, @max + 1] do
      assert {:error, :invalid_payload, %{field: "revision"}} =
               change(rows, @ctx, report(@matter, bad))
    end
  end

  test "gaps keep offline members and use the maximum before pruning" do
    ctx = gap(%{"a" => %{}, "live" => %{}, "moved" => %{}, "revoked" => %{}})

    ctx = %{
      ctx
      | directory: %{"offline" => %{}},
        revoked: %{"revoked" => nil},
        rooms: %{members: %{"moved" => Rooms.new_id()}}
    }

    rows = for id <- ~w(live offline moved revoked), into: %{}, do: {id, %{"revision" => 1}}
    rows = Map.put(rows, "lost", %{"revision" => 7})

    assert {:ok, saved, %{"revision" => 8}, removed} = change(rows, ctx, report(@gap, 0))
    assert Enum.sort(removed) == ~w(lost moved revoked)
    assert Enum.sort(Map.keys(saved)) == ~w(a live offline)

    back = %{ctx | agent_id: "lost", states: Map.put(ctx.states, "lost", %{})}
    assert {:error, :stale_revision} = change(saved, back, report(@gap, 7))
    assert {:ok, _, %{"revision" => 9}, []} = change(saved, back, report(@gap, 0))

    assert {:error, :revision_exhausted} =
             change(put_in(rows, ["lost", "revision"], @max), ctx, report(@gap, 0))
  end

  test "after close outside the lobby, prune a return to lobby but never remove the writer" do
    room = Rooms.new_id()
    target = "none:closed:" <> @matter

    ctx = %{
      gap(%{"back" => %{}})
      | room_id: room,
        target: target,
        rooms: %{members: %{"a" => room}}
    }

    rows = %{"a" => %{"revision" => 1}, "back" => %{"revision" => 2}}

    assert {:ok, saved, %{"revision" => 3}, ["back"]} =
             change(rows, ctx, report(target, 1))

    assert Map.keys(saved) == ["a"]
  end

  test "128 matter authors stay, gaps free seats before counting" do
    rows = for i <- 1..128, into: %{}, do: {"id#{i}", %{"revision" => i}}
    assert {:error, :sheet_full} = change(rows, @ctx, report(@matter, 0))
    author = %{@ctx | agent_id: "id1"}
    assert {:ok, kept, %{"revision" => 2}, []} = change(rows, author, report(@matter, 1))
    assert map_size(kept) == 128

    ctx = gap(Map.put(rows, "a", %{}))
    assert {:error, :sheet_full} = change(rows, ctx, report(@gap, 0))

    assert {:ok, _, %{"revision" => 129}, []} =
             change(rows, %{ctx | agent_id: "id1"}, report(@gap, 1))

    moved = put_in(ctx.rooms.members["id128"], @matter)
    assert {:ok, kept, %{"revision" => 129}, ["id128"]} = change(rows, moved, report(@gap, 0))
    assert map_size(kept) == 128

    Enum.reduce(1..129, %{}, fn i, acc ->
      id = "id#{i}"
      only = %{gap(%{id => %{}}) | agent_id: id}
      assert {:ok, result, %{"revision" => ^i}, _} = change(acc, only, report(@gap, 0))
      assert Map.keys(result) == [id]
      result
    end)
  end
end
