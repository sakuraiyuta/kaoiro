defmodule KaoiroServer.AssignmentPanelTest do
  use ExUnit.Case, async: true
  import KaoiroServer.PanelCatalog
  alias KaoiroServerWeb.SheetEvents

  @now ~U[2026-12-30 03:00:59.987654Z]
  @back ~U[2026-12-27 00:00:00Z]
  @since %{"state" => "done", "since" => "2026-12-28T10:00:00+09:00"}
  @done %{"state" => "done", "at" => "2026-12-28T01:00:00Z", "source" => "author"}
  @active %{"state" => "active", "at" => "2026-12-30T03:00:59Z", "source" => "server"}
  @stop %{"state" => "stopped", "reason" => "Waiting for \"App\""}
  @skip %{"state" => "skipped", "reason" => "No change"}
  @plan %{"key" => "plan", "name" => "Design"}
  @build %{"key" => "build", "name" => "Build"}
  @check %{"key" => "check", "name" => "Check"}
  @app %{"key" => "app", "title" => "App", "agent_id" => "desk.writer"}
  @docs %{"key" => "docs", "title" => "Guide", "agent_id" => nil}
  @text %{"text" => "Note"}

  defp panel(rows, stages \\ [@plan]) do
    work = Enum.map(rows, fn {row, cells} -> Map.put(row, "cells", cells) end)
    %{"title" => "Release", "blocks" => [%{"stages" => stages, "rows" => work}]}
  end

  defp one(cell), do: panel([{@app, [cell]}])

  defp save(input, previous \\ nil, now \\ @now) do
    assert {:ok, saved} = prepare_v2(input, previous, now)
    assert :ok = validate_stored_v2(saved)
    saved
  end

  test "one display row matches the client fixture, including literal text" do
    stages = [@plan, @build, @check]
    rows = [{@app, [@since, "active", nil]}, {@docs, [@skip, @stop, nil]}]
    saved = save(panel(rows, stages))
    assert saved == panel([{@app, [@done, @active, nil]}, {@docs, [@skip, @stop, nil]}], stages)
    assert saved == save(panel(rows, stages), saved, @back)

    row = %{
      "agent_id" => "desk.lead",
      "revision" => 1,
      "reported_at" => "2026-12-30T03:00:59.987654Z",
      "catalog_id" => v2_id(),
      "panel_content" => saved
    }

    view = SheetEvents.panel_change({"lobby", "none:room:lobby"}, row, [])["row"]
    fixture = Path.expand("../../../protocol/fixtures/panels-v2.json", __DIR__)
    assert view == Jason.decode!(File.read!(fixture))
    assert view["surface"]["createSurface"]["catalogId"] == v2_id()
  end

  test "match by both keys across moves, renames, reassignment and one change" do
    old = save(panel([{@app, [@since, "active"]}, {@docs, ["active", nil]}], [@plan, @build]))
    stages = [@build, %{@plan | "name" => "Plan"}]
    moved = %{@app | "title" => "New", "agent_id" => nil}
    input = panel([{@docs, ["done", "active"]}, {moved, ["active", "done"]}], stages)
    new = %{"state" => "done", "at" => "2026-12-27T00:00:00Z", "source" => "server"}
    expected = panel([{@docs, [new, @active]}, {moved, [@active, @done]}], stages)
    add = &Map.update!(&1, "blocks", fn blocks -> [@text | blocks] end)
    assert save(add.(input), old, @back) == add.(expected)
  end

  test "a single assignment table can sit between all three v1 block types" do
    table = %{"columns" => ["a", "b"], "rows" => [["x", "y"]]}
    steps = %{"items" => [%{"state" => "done", "text" => "Ready"}]}
    work = hd(one(nil)["blocks"])
    input = %{"title" => "Plan", "blocks" => [table, work, steps, @text]}
    assert save(input) == input
    parts = surface(input)["createSurface"]["components"]
    assert Enum.map(parts, & &1["component"]) == ~w(Column Table Assignments Steps Text)
    assert Enum.at(parts, 2)["id"] == "b2"
    for extra <- [table, work, steps], do: reject(put_in(input, ["blocks", Access.at(3)], extra))
  end

  test "only adjacent revisions count, even when a key returns" do
    old = save(one(@since))
    fresh = one(%{@active | "state" => "done"})

    for next <- [panel([{@docs, ["done"]}]), panel([{@app, ["done"]}], [@build])] do
      middle = save(next, old, @back)
      assert save(one("done"), middle) == fresh
    end

    assert save(one("done"), %{"title" => "Old", "blocks" => [@text]}) == fresh
  end

  test "transitions discard old times, sources and reasons, including within one second" do
    old = save(one(@since))
    assert save(one("active"), old) == one(@active)
    assert save(one("done"), one(@active)) == one(%{@active | "state" => "done"})

    for cell <- [nil, @skip, @stop] do
      assert save(one(cell), old) == one(cell)
      assert save(one("active"), one(cell)) == one(@active)
    end

    changed = one(%{@stop | "reason" => "Later"})
    assert save(changed, one(@stop)) == changed
  end

  test "normalize before comparing, even after the clock goes back" do
    old = save(one(@since))

    for zone <- ["2026-12-27T20:00:00-05:00", "2026-12-28T01:00:00Z", "2026-12-28T01:00:00+00:00"] do
      assert save(one(%{@since | "since" => zone}), old, @back) == old
    end

    same = %{"state" => "active", "since" => "2026-12-30T12:00:59+09:00"}
    assert save(one(same)) == one(%{@active | "source" => "author"})
    refuse("2026-12-30T12:01:00+09:00", nil, "not later than now")

    for previous <- [
          nil,
          @stop,
          @active,
          %{@done | "source" => "server"},
          %{@active | "state" => "done"},
          %{@done | "at" => @active["at"]}
        ] do
      refuse(
        @since["since"],
        one(previous),
        "plain done or active, since is only for a new row or stage"
      )
    end
  end

  defp refuse(since, old, expected) do
    assert {:error, :invalid_payload,
            %{field: "blocks[0].rows[0].cells[0].since", expected: ^expected}} =
             prepare_v2(one(%{@since | "since" => since}), old, @now)
  end

  test "only whole seconds, real dates and explicit offsets within the UTC year range" do
    for bad <-
          [
            nil,
            1,
            "2026-12-28T01:00:00",
            "2026-02-29T01:00:00Z",
            "0000-01-01T00:00:00Z",
            "0001-01-01T00:00:00+01:00",
            "9999-12-31T23:59:59-01:00",
            "2026-12-28T01:00:00Z\n",
            "2026-12-28T01:00:60Z"
          ] ++
            Enum.map(~w(.1Z -00:00 +09:60 +24:00), &("2026-12-28T01:00:00" <> &1)) do
      refuse(bad, nil, "YYYY-MM-DDTHH:MM:SS with Z or an offset")
    end
  end

  test "shape errors list only the input forms for the requested catalog" do
    bad = %{"title" => "Release", "blocks" => [%{"stages" => [@plan]}]}

    assert {:error, :invalid_payload,
            %{field: "blocks[0]", expected: "{text}, {columns,rows} or {items}"}} = validate(bad)

    assert {:error, :invalid_payload,
            %{field: "blocks[0]", expected: "{text}, {columns,rows}, {items} or {stages,rows}"}} =
             prepare_v2(bad, nil, @now)

    assert {:error, :invalid_payload,
            %{
              field: "blocks[0].rows[0].cells[0]",
              expected: "null, done, active, {state,since} or {state:stopped|skipped,reason}"
            }} = prepare_v2(one(%{"state" => "done"}), nil, @now)
  end

  test "input and stored forms are distinct and use exact keys" do
    assert {:error, :invalid_payload, _} = validate(one("active"))

    for bad <- [
          @since,
          "active",
          %{@done | "at" => @since["since"]},
          %{@done | "source" => "other"},
          Map.put(@done, "since", @done["at"])
        ] do
      assert {:error, :invalid_payload, _} = validate_stored_v2(one(bad))
    end

    for cell <- [
          @done,
          "planned",
          "stopped",
          %{"state" => "skipped"},
          Map.put(@skip, "at", nil),
          %{@skip | "reason" => "\u200B"}
        ] do
      reject(one(cell))
    end

    assert :ok = validate_stored_v2(one(%{@skip | "reason" => "\u200B"}))

    for row <- [
          %{@app | "agent_id" => "x\n"},
          %{@app | "key" => "x\n"},
          Map.put(@app, "action", "run"),
          %{@app | "title" => "x\u202ey"}
        ] do
      reject(panel([{row, [nil]}]))
    end

    for stages <- [[@plan, %{@build | "key" => "plan"}], [@plan, %{@build | "name" => "Design"}]] do
      reject(panel([{@app, [nil, nil]}], stages))
    end

    reject(panel([{@app, [nil]}, {@app, [nil]}]))
    reject(one(nil) |> Map.put("blocks", [@text]))
    reject(Map.update!(one(nil), "blocks", &(&1 ++ &1)))
    for cells <- [[], [nil, nil]], do: reject(panel([{@app, cells}]))
  end

  defp reject(input), do: assert({:error, _, _} = prepare_v2(input, nil, @now))

  test "bounds on keys, strings, stages and rows" do
    for {max, build} <- [
          {32, &panel([{%{@app | "key" => &1}, [nil]}])},
          {32, &panel([{@app, [nil]}], [%{@plan | "key" => &1}])},
          {48, &panel([{@app, [nil]}], [%{@plan | "name" => &1}])},
          {96, &panel([{%{@app | "title" => &1}, [nil]}])},
          {96, &one(%{@stop | "reason" => &1})},
          {256, &panel([{%{@app | "agent_id" => &1}, [nil]}])}
        ] do
      reject(build.(""))
      for n <- [max - 1, max], do: save(build.(String.duplicate("a", n)))
      excess(build.(String.duplicate("a", max + 1)), max, :bytes)
    end

    for {max, build} <- [{6, &large(1, &1)}, {20, &large(&1, 1)}] do
      reject(build.(0))
      for n <- [max - 1, max], do: save(build.(n))
      excess(build.(max + 1), max, :items)
    end
  end

  defp large(n, m) do
    stages = for i <- 1..m//1, do: %{"key" => "#{i}", "name" => "Stage #{i}"}
    rows = for i <- 1..n//1, do: {%{@app | "key" => "#{i}"}, List.duplicate("active", m)}
    panel(rows, stages)
  end

  defp excess(input, max, unit) do
    assert {:error, :too_large, %{actual: actual, limit: ^max, unit: ^unit}} =
             prepare_v2(input, nil, @now)

    assert actual == max + 1
  end

  test "the 10240 bytes count escapes before stamping, never the expanded form" do
    base = large(20, 6)

    build = fn n ->
      rows =
        Enum.map(
          hd(base["blocks"])["rows"],
          &%{&1 | "agent_id" => String.duplicate("a", 256), "title" => String.duplicate("t", 53)}
        )

      work = %{hd(base["blocks"]) | "rows" => rows}
      quote = %{"text" => String.duplicate("\"", 384)}
      %{base | "blocks" => [work, quote, quote, %{"text" => String.duplicate("b", n)}]}
    end

    n = 10_240 - byte_size(Jason.encode!(build.(0)))
    save(build.(n - 1))
    full = build.(n)
    assert byte_size(Jason.encode!(full)) == 10_240
    saved = save(full)
    assert byte_size(Jason.encode!(saved)) == 16_960
    assert byte_size(Jason.encode!([surface(saved), text(saved)])) < 44_064
    excess(build.(n + 1), 10_240, :bytes)
  end
end
