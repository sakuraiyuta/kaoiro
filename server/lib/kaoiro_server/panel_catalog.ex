defmodule KaoiroServer.PanelCatalog do
  @moduledoc """
  Compact panel catalogs. The default validator accepts only v1.
  Only project validated content, never caller-supplied components.
  """

  alias KaoiroServer.AssignmentTimes

  @id "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v1"
  @max_blocks 4
  @forbidden ~r/[\x00-\x1f\x7f-\x9f\x{061c}\x{200e}\x{200f}\x{2028}-\x{202e}\x{2066}-\x{2069}]/u

  def id, do: @id

  def v2_id, do: "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v2"

  # Basic panels keep the v1 rules even when the author can also use assignments.
  def validate(panel, catalog \\ :v1) do
    with :ok <- shape(panel, {:basic, catalog}), do: budget(panel, 3072)
  end

  @doc """
  Resolve one v2 replacement against the same author's previous validated
  content on this target (nil if absent). The caller supplies the write time.
  """
  def prepare_v2(panel, previous, %DateTime{} = now) do
    with :ok <- shape(panel, :input),
         :ok <- budget(panel, 10_240),
         :ok <- visible(panel) do
      AssignmentTimes.resolve(panel, previous, now)
    end
  end

  def validate_stored_v2(panel), do: shape(panel, :stored)

  # Inspect only the allowed block positions before validating untrusted input.
  def assignment_input?(%{"blocks" => blocks}) when is_list(blocks),
    do: assignments?(Enum.take(blocks, @max_blocks))

  def assignment_input?(_), do: false

  @doc "Return validated content to its author without exposing server-only fields."
  def for_author(%{"blocks" => blocks} = panel) do
    blocks =
      Enum.map(blocks, fn
        %{"stages" => _, "rows" => rows} = block ->
          rows =
            Enum.map(rows, fn row ->
              %{row | "cells" => Enum.map(row["cells"], &author_cell/1)}
            end)

          %{block | "rows" => rows}

        block ->
          block
      end)

    %{panel | "blocks" => blocks}
  end

  defp author_cell(%{"source" => "server", "state" => state}), do: state

  defp author_cell(%{"source" => "author", "state" => state, "at" => at}),
    do: %{"state" => state, "since" => at}

  defp author_cell(cell), do: cell

  defp visible(panel) do
    case KaoiroServer.VisibleText.empty_blanks(panel) do
      ^panel -> :ok
      normalized -> shape(normalized, :input)
    end
  end

  defp budget(panel, max),
    do: limit("panel_content", byte_size(Jason.encode!(panel)), max, :bytes)

  defp shape(%{"title" => title, "blocks" => blocks} = panel, mode) when map_size(panel) == 2 do
    with :ok <- line(title, "title", 96),
         :ok <- count(blocks, "blocks", 1, @max_blocks),
         :ok <- each(blocks, "blocks", &check_block(&1, &2, mode)),
         :ok <- unique(blocks) do
      if match?({:basic, _}, mode) or assignments?(blocks),
        do: :ok,
        else: invalid("blocks", "one Assignments")
    end
  end

  defp shape(_, _), do: invalid("panel_content", "{title,blocks}")
  defp assignments?(blocks), do: Enum.any?(blocks, &match?(%{"stages" => _, "rows" => _}, &1))

  defp check_block(%{"stages" => stages, "rows" => rows} = b, path, mode)
       when mode in [:input, :stored] and map_size(b) == 2 do
    with :ok <- count(stages, path <> ".stages", 1, 6),
         :ok <- count(rows, path <> ".rows", 1, 20),
         :ok <- each(stages, path <> ".stages", &stage/2),
         :ok <- distinct(stages, path <> ".stages", "key"),
         :ok <- distinct(stages, path <> ".stages", "name"),
         :ok <- each(rows, path <> ".rows", &row(&1, &2, length(stages), mode)) do
      distinct(rows, path <> ".rows", "key")
    end
  end

  defp check_block(block, path, mode), do: block(block, path, mode)

  defp distinct(items, path, field) do
    if length(Enum.uniq_by(items, & &1[field])) == length(items),
      do: :ok,
      else: invalid(path, "unique #{field} values")
  end

  defp stage(%{"key" => key, "name" => name} = s, path) when map_size(s) == 2 do
    with :ok <- key(key, path), do: line(name, path <> ".name", 48)
  end

  defp stage(_, path), do: invalid(path, "{key,name}")

  defp key(value, path) do
    with :ok <- line(value, path <> ".key", 32) do
      if Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, value),
        do: :ok,
        else: invalid(path <> ".key", "ASCII letters, digits, _ or -")
    end
  end

  defp row(
         %{"key" => key, "title" => title, "agent_id" => id, "cells" => cells} = r,
         path,
         width,
         mode
       )
       when map_size(r) == 4 do
    with :ok <- key(key, path),
         :ok <- line(title, path <> ".title", 96),
         :ok <- agent(id, path <> ".agent_id"),
         :ok <- count(cells, path <> ".cells", width, width) do
      each(cells, path <> ".cells", &assignment(&1, &2, mode))
    end
  end

  defp row(_, path, _, _), do: invalid(path, "{key,title,agent_id,cells}")
  defp agent(nil, _), do: :ok

  defp agent(id, path) do
    with :ok <- line(id, path, 256) do
      if Regex.match?(~r/\A[A-Za-z0-9._-]+\z/, id),
        do: :ok,
        else: invalid(path, "agent ID or null")
    end
  end

  defp assignment(nil, _, _), do: :ok

  defp assignment(%{"state" => state, "reason" => reason} = c, path, _)
       when map_size(c) == 2 and state in ~w(stopped skipped),
       do: line(reason, path <> ".reason", 96)

  defp assignment(cell, path, mode), do: AssignmentTimes.check(cell, path, mode)

  defp unique(blocks) do
    Enum.reduce_while(Enum.with_index(blocks), :ok, fn {block, i}, :ok ->
      type = component(block)

      if type != "Text" and Enum.any?(Enum.take(blocks, i), &(component(&1) == type)),
        do: {:halt, invalid("blocks[#{i}]", "at most one #{type}")},
        else: {:cont, :ok}
    end)
  end

  defp block(%{"text" => text} = b, path, _) when map_size(b) == 1,
    do: line(text, path <> ".text", 384)

  defp block(%{"items" => items} = b, path, _) when map_size(b) == 1 do
    with :ok <- count(items, path <> ".items", 1, 12),
         do: each(items, path <> ".items", &item/2)
  end

  defp block(%{"columns" => cols, "rows" => rows} = b, path, _)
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

  defp block(_, path, mode) when mode in [:input, {:basic, :v2}],
    do: invalid(path, "{text}, {columns,rows}, {items} or {stages,rows}")

  defp block(_, path, _), do: invalid(path, "{text}, {columns,rows} or {items}")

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

  defp component(%{"stages" => _}), do: "Assignments"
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
        "catalogId" => if(assignments?(blocks), do: v2_id(), else: @id),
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

  defp lines(%{"stages" => stages, "rows" => rows}) do
    header = "Assignments: Work | Agent | " <> cells(Enum.map(stages, & &1["name"]))

    body =
      Enum.with_index(rows, 1)
      |> Enum.map(fn {row, i} ->
        id = if row["agent_id"], do: Jason.encode!(row["agent_id"]), else: "Unassigned"
        values = Enum.map_join(row["cells"], " | ", &assignment_text/1)
        "Row #{i}: " <> Jason.encode!(row["title"]) <> " | " <> id <> " | " <> values
      end)

    [header | body]
  end

  defp assignment_text(nil), do: "Not started"

  defp assignment_text(%{"state" => state, "reason" => reason}) do
    label = if state == "stopped", do: "Stopped", else: "Left out"
    label <> " " <> Jason.encode!(reason)
  end

  defp assignment_text(%{"state" => state, "at" => at, "source" => source}) do
    label = if state == "done", do: "Done", else: "In progress"
    <<date::binary-size(10), "T", time::binary-size(5), _::binary>> = at
    suffix = if source == "author", do: " (author)", else: ""
    "#{label} #{date} #{time} UTC#{suffix}"
  end

  defp cells(row) do
    Enum.map_join(row, " | ", fn
      %{"mark" => mark, "text" => text} -> "[#{mark}] " <> Jason.encode!(text)
      text -> Jason.encode!(text)
    end)
  end
end
