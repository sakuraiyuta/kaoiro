defmodule KaoiroServer.PanelCatalogTest do
  use ExUnit.Case, async: true
  import KaoiroServer.PanelCatalog

  @vectors Path.expand("../../../protocol/fixtures/panels-v1.json", __DIR__)
  @text %{"text" => "ok"}
  @item %{"text" => "ok", "state" => "done"}
  @cell %{"text" => "ok", "mark" => "plus"}

  defp panel(blocks), do: %{"title" => "Plan", "blocks" => blocks}
  defp steps(items), do: %{"items" => items}
  defp table(rows), do: %{"columns" => ["A", "B"], "rows" => rows}

  test "shared vectors pin component order, IDs, quoting and labels" do
    vectors = @vectors |> File.read!() |> Jason.decode!()
    assert [_, _] = vectors

    for vector <- vectors do
      input = vector["panel_content"]
      assert validate(input) == :ok
      assert surface(input) == vector["surface"]
      assert text(input) == vector["text"]
      assert id() == vector["surface"]["createSurface"]["catalogId"]
    end
  end

  test "only compact blocks, no surface, graph, data or behavior at any depth" do
    for key <- ~w(@catalogId @call @checks action component children id dataModel createSurface) do
      extra = &Map.put(&1, key, ["root"])
      reject(extra.(panel([@text])), "panel_content")
      reject(panel([extra.(@text)]), "blocks[0]")
      reject(panel([extra.(table([["x", "y"]]))]), "blocks[0]")
      reject(panel([extra.(steps([@item]))]), "blocks[0]")
      reject(panel([steps([extra.(@item)])]), "blocks[0].items[0]")
      reject(panel([table([["x", extra.(@cell)]])]), "blocks[0].rows[0][1]")
    end

    for bad <- [nil, 42, %{}, [], false, "Button"] do
      reject(bad, "panel_content")
      reject(panel([bad]), "blocks[0]")
      reject(panel([steps([bad])]), "blocks[0].items[0]")
    end

    for block <- [table([["x", "y"]]), steps([@item])] do
      reject(panel([block, @text, block]), "blocks[2]")
    end
  end

  test "a refusal never echoes an unknown key or a rejected value" do
    extra = &Map.put(&1, "private-key-marker", "private-value-marker")

    for input <- [
          extra.(panel([@text])),
          panel([extra.(@text)]),
          panel([%{"text" => ["private-value-marker"]}])
        ] do
      assert {:error, :invalid_payload, fields} = validate(input)
      refute Jason.encode!(fields) =~ "private-"
    end
  end

  test "marks and states are closed sets, note may be absent but never null" do
    for bad <- [nil, 1, "unknown", %{}, ["done"]] do
      reject(panel([steps([%{@item | "state" => bad}])]), "blocks[0].items[0].state")
      reject(panel([table([["x", %{@cell | "mark" => bad}]])]), "blocks[0].rows[0][1].mark")
    end

    reject(panel([steps([Map.put(@item, "note", nil)])]), "blocks[0].items[0].note")
    reject(panel([table([["x", @text]])]), "blocks[0].rows[0][1]")
    reject(panel([steps([@text])]), "blocks[0].items[0]")
  end

  test "each free string has its own byte limit and nonempty single-line rule" do
    fields = [
      {"title", 96, &%{"title" => &1, "blocks" => [@text]}},
      {"blocks[0].text", 384, &panel([%{"text" => &1}])},
      {"blocks[0].columns[1]", 96, &panel([%{table([["x", "y"]]) | "columns" => ["A", &1]}])},
      {"blocks[1].rows[2][1]", 256, &panel([@text, table([["x", "y"], ["a", "b"], ["x", &1]])])},
      {"blocks[0].rows[0][0].text", 256, &panel([table([[%{@cell | "text" => &1}, "y"]])])},
      {"blocks[0].items[0].text", 256, &panel([steps([%{@item | "text" => &1}])])},
      {"blocks[0].items[0].note", 256, &panel([steps([Map.put(@item, "note", &1)])])}
    ]

    for {path, max, build} <- fields do
      full = "界" <> String.duplicate("x", max - 3)
      assert :ok == validate(build.(binary_part(full, 0, max - 1)))
      assert :ok == validate(build.(full))
      excess(build.(full <> " "), path, max, :bytes)

      for bad <- ["", <<255>>, nil, 0, "a\nb"] do
        reject(build.(bad), path)
      end
    end
  end

  test "controls and bidi controls cannot forge labels or further lines" do
    for range <- [0..31, 127..159, [0x61C, 0x200E, 0x200F], 0x2028..0x202E, 0x2066..0x2069],
        cp <- range do
      reject(panel([%{"text" => "x" <> <<cp::utf8>>}]), "blocks[0].text")
    end
  end

  test "check array bounds before entries and require rectangular tables" do
    for {field, min, max, build} <- [
          {"blocks", 1, 4, &panel(List.duplicate(@text, &1))},
          {"blocks[0].items", 1, 12, &panel([steps(List.duplicate(@item, &1))])},
          {"blocks[0].rows", 1, 10, &panel([table(List.duplicate(["a", "b"], &1))])},
          {"blocks[0].columns", 2, 6,
           fn n ->
             cols = List.duplicate("a", n)
             panel([%{"columns" => cols, "rows" => [cols]}])
           end}
        ] do
      reject(build.(min - 1), field)
      for n <- [min, min + 1, max - 1, max], do: assert(validate(build.(n)) == :ok)
      excess(build.(max + 1), field, max, :items)
    end

    expected = "exactly 2 cells to match the column headings"
    path = "blocks[0].rows[0]"

    assert {:error, :invalid_payload, %{field: ^path, expected: ^expected}} =
             validate(panel([table([["x"]])]))

    assert {:error, :too_large,
            %{field: ^path, expected: ^expected, actual: 3, limit: 2, unit: :items}} =
             validate(panel([table([["x", "y", "z"]])]))

    reject(panel([table(["x"])]), "blocks[0].rows[0]")
    reject(panel([steps(nil)]), "blocks[0].items")
    excess(panel(List.duplicate(nil, 5)), "blocks", 4, :items)
  end

  test "compact size counts JSON escapes, and both projections fit their budgets" do
    cols = List.duplicate("header", 6)
    rows = List.duplicate(List.duplicate(@cell, 6), 10)
    items = List.duplicate(Map.put(@item, "note", "y"), 12)

    build = fn pad ->
      panel([
        %{"columns" => cols, "rows" => rows},
        steps(items),
        %{"text" => String.duplicate("\"", 192)},
        %{"text" => pad}
      ])
    end

    n = 3072 - byte_size(Jason.encode!(build.("")))
    full = build.(String.duplicate("a", n))
    assert byte_size(Jason.encode!(full)) == 3072
    assert :ok == validate(build.(String.duplicate("a", n - 1)))
    assert :ok == validate(full)
    excess(build.(String.duplicate("a", n + 1)), "panel_content", 3072, :bytes)
    assert byte_size(text(full)) <= 4096
    assert byte_size(Jason.encode!([surface(full), full["title"]])) <= 4096
  end

  defp reject(input, path) do
    assert {:error, :invalid_payload, %{field: ^path, expected: expected} = fields} =
             validate(input)

    assert map_size(fields) == 2 and is_binary(expected) and expected != ""
  end

  defp excess(input, path, max, unit) do
    assert validate(input) ==
             {:error, :too_large, %{field: path, actual: max + 1, limit: max, unit: unit}}
  end
end
