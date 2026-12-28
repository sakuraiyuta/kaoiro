defmodule KaoiroServer.PanelCatalog do
  @moduledoc """
  The v1 panel catalog. Validate compact content before storage and on
  load. Only project validated content, never caller-supplied components.
  """

  @id "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v1"
  @forbidden ~r/[\x00-\x1f\x7f-\x9f\x{061c}\x{200e}\x{200f}\x{2028}-\x{202e}\x{2066}-\x{2069}]/u

  def id, do: @id

  def validate(%{"title" => title, "blocks" => blocks} = panel)
      when map_size(panel) == 2 do
    with :ok <- line(title, "title", 96),
         :ok <- count(blocks, "blocks", 1, 4),
         :ok <- each(blocks, "blocks", &block/2),
         :ok <- unique(blocks) do
      # Encode only after bounding depth, collection sizes and strings.
      limit("panel_content", byte_size(Jason.encode!(panel)), 3072, :bytes)
    end
  end

  def validate(_), do: invalid("panel_content", "{title,blocks}")

  defp unique(blocks) do
    Enum.reduce_while(Enum.with_index(blocks), :ok, fn {block, i}, :ok ->
      type = component(block)

      if type != "Text" and Enum.any?(Enum.take(blocks, i), &(component(&1) == type)),
        do: {:halt, invalid("blocks[#{i}]", "at most one #{type}")},
        else: {:cont, :ok}
    end)
  end

  defp block(%{"text" => text} = b, path) when map_size(b) == 1,
    do: line(text, path <> ".text", 384)

  defp block(%{"items" => items} = b, path) when map_size(b) == 1 do
    with :ok <- count(items, path <> ".items", 1, 12),
         do: each(items, path <> ".items", &item/2)
  end

  defp block(%{"columns" => cols, "rows" => rows} = b, path)
       when map_size(b) == 2 do
    with :ok <- count(cols, path <> ".columns", 2, 6),
         :ok <- count(rows, path <> ".rows", 1, 10),
         :ok <- each(cols, path <> ".columns", &line(&1, &2, 96)) do
      width = length(cols)

      each(rows, path <> ".rows", fn row, row_path ->
        case count(row, row_path, width, width) do
          :ok ->
            each(row, row_path, &cell/2)

          {:error, reason, fields} ->
            expected = "exactly #{width} cells to match the column headings"
            {:error, reason, Map.put(fields, :expected, expected)}
        end
      end)
    end
  end

  defp block(_, path), do: invalid(path, "{text}, {columns,rows} or {items}")

  defp cell(%{"mark" => mark, "text" => text} = cell, path)
       when map_size(cell) == 2 do
    if mark in ~w(plus minus equal),
      do: line(text, path <> ".text", 256),
      else: invalid(path <> ".mark", "plus, minus or equal")
  end

  defp cell(text, path) when is_binary(text), do: line(text, path, 256)
  defp cell(_, path), do: invalid(path, "string or {mark,text}")

  defp item(%{"state" => state, "text" => text} = item, path)
       when map_size(item) == 2 or (map_size(item) == 3 and is_map_key(item, "note")) do
    if state in ~w(done active planned) do
      with :ok <- line(text, path <> ".text", 256) do
        case Map.fetch(item, "note") do
          :error -> :ok
          {:ok, note} -> line(note, path <> ".note", 256)
        end
      end
    else
      invalid(path <> ".state", "done, active or planned")
    end
  end

  defp item(_, path), do: invalid(path, "{state,text,note?}")

  defp line(text, path, max) when is_binary(text) do
    with :ok <- limit(path, byte_size(text), max, :bytes) do
      if String.valid?(text) and not Regex.match?(@forbidden, text) and
           text != "",
         do: :ok,
         else: invalid(path, "visible single line without controls")
    end
  end

  defp line(_, path, _), do: invalid(path, "string")

  defp count(list, path, min, max) when is_list(list) and length(list) >= min,
    do: limit(path, length(list), max, :items)

  defp count(_, path, min, max), do: invalid(path, "array of #{min}..#{max} items")

  defp each(list, path, check) do
    Enum.reduce_while(Enum.with_index(list), :ok, fn {value, i}, :ok ->
      case check.(value, "#{path}[#{i}]") do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  defp limit(_, n, max, _) when n <= max, do: :ok

  defp limit(path, n, max, unit),
    do: {:error, :too_large, %{field: path, actual: n, limit: max, unit: unit}}

  defp invalid(path, expected),
    do: {:error, :invalid_payload, %{field: path, expected: expected}}

  defp component(%{"text" => _}), do: "Text"
  defp component(%{"items" => _}), do: "Steps"
  defp component(%{"columns" => _}), do: "Table"

  def surface(%{"blocks" => blocks}) do
    children =
      Enum.with_index(blocks, 1)
      |> Enum.map(fn {block, i} ->
        Map.merge(block, %{"id" => "b#{i}", "component" => component(block)})
      end)

    root = %{
      "id" => "root",
      "component" => "Column",
      "children" => Enum.map(children, & &1["id"])
    }

    %{
      "version" => "1.0",
      "createSurface" => %{
        "surfaceId" => "panel",
        "catalogId" => @id,
        "components" => [root | children]
      }
    }
  end

  def text(%{"title" => title, "blocks" => blocks}) do
    Enum.join(["Title: " <> Jason.encode!(title) | Enum.flat_map(blocks, &lines/1)], "\n")
  end

  defp lines(%{"text" => text}), do: ["Text: " <> Jason.encode!(text)]

  defp lines(%{"columns" => cols, "rows" => rows}) do
    body =
      Enum.with_index(rows, 1)
      |> Enum.map(fn {row, i} -> "Row #{i}: " <> cells(row) end)

    ["Columns: " <> cells(cols) | body]
  end

  defp lines(%{"items" => items}) do
    Enum.with_index(items, 1)
    |> Enum.map(fn {item, i} ->
      values = if item["note"], do: [item["text"], item["note"]], else: [item["text"]]
      "Step #{i}: [#{item["state"]}] " <> cells(values)
    end)
  end

  defp cells(row) do
    Enum.map_join(row, " | ", fn
      %{"mark" => mark, "text" => text} -> "[#{mark}] " <> Jason.encode!(text)
      text -> Jason.encode!(text)
    end)
  end
end
