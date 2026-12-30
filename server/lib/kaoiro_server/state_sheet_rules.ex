defmodule KaoiroServer.StateSheetRules do
  @moduledoc """
  Pure rules for one state sheet. The owner supplies rows keyed by agent
  for the current target only, the authenticated author and server metadata.
  Report and panel files use independent row sets.
  """
  alias KaoiroServer.{MatterFile, PanelCatalog, Rooms, VisibleText}

  @max_revision 9_007_199_254_740_991
  @forbidden ~r/[\x00-\x1f\x7f-\x9f\x{2028}-\x{202e}\x{2066}-\x{2069}]/u

  @doc "Resolve against Matters' newest-first close order, never wall time."
  def target(%{open: open, closed: closed}, room_id) do
    in_room = &(&1["room_id"] == room_id)

    case Enum.find(open, in_room) do
      nil ->
        case Enum.find(closed, in_room) do
          nil -> "none:room:" <> room_id
          row -> "none:closed:" <> row["id"]
        end

      row ->
        row["id"]
    end
  end

  def target?("none:closed:" <> id), do: MatterFile.id?(id)
  def target?("none:room:lobby"), do: true
  def target?("none:room:" <> id), do: MatterFile.id?(id)
  def target?(id), do: MatterFile.id?(id)

  def revision?(n), do: is_integer(n) and n >= 0 and n <= @max_revision

  def revision(rows, id) do
    case Map.fetch(rows, id) do
      :error -> 0
      {:ok, row} -> Map.fetch!(row, "revision")
    end
  end

  def change(rows, ctx, report) when is_map(report) do
    with :ok <- keys(report, ~w(target revision sheet_content), "report"),
         :ok <- check_target(report["target"], ctx.target),
         :ok <- check_revision(report["revision"], revision(rows, ctx.agent_id)),
         {:ok, fields} <- content(VisibleText.empty_blanks(report["sheet_content"])) do
      fields =
        fields
        |> Map.put_new("course", get_in(rows, [ctx.agent_id, "course"]) || [])
        |> Map.put("display_name", ctx.display_name || ctx.agent_id)

      replace(rows, ctx, fields)
    end
  end

  def change(_, _, _), do: invalid("report")

  def panel(rows, ctx, params) when is_map(params) do
    with :ok <- keys(params, ~w(target panel_revision panel_content), "panel"),
         :ok <- check_target(params["target"], ctx.target),
         :ok <- panel_revision(params["panel_revision"], revision(rows, ctx.agent_id)),
         {:ok, fields} <- panel_fields(params["panel_content"], rows[ctx.agent_id], ctx) do
      replace(rows, ctx, fields)
    end
  end

  def panel(_, _, _), do: invalid("panel")

  defp panel_fields(content, previous, ctx) do
    if ctx.catalog == :v2 and PanelCatalog.assignment_input?(content) do
      with {:ok, saved} <- PanelCatalog.prepare_v2(content, previous["panel_content"], ctx.now) do
        {:ok, %{"catalog_id" => PanelCatalog.v2_id(), "panel_content" => saved}}
      end
    else
      with :ok <- panel_input(content, ctx.catalog) do
        {:ok, %{"catalog_id" => PanelCatalog.id(), "panel_content" => content}}
      end
    end
  end

  # Bound depth and sizes before walking arbitrary input. A later change
  # to the invisible character set must not invalidate a stored file.
  defp panel_input(content, catalog) do
    with :ok <- PanelCatalog.validate(content, catalog) do
      case VisibleText.empty_blanks(content) do
        ^content -> :ok
        normalized -> PanelCatalog.validate(normalized, catalog)
      end
    end
  end

  defp panel_revision(value, current) do
    cond do
      not revision?(value) -> invalid("panel_revision")
      value != current -> {:error, :stale_revision}
      true -> :ok
    end
  end

  defp check_target(value, current) do
    cond do
      not target?(value) -> invalid("target")
      value != current -> {:error, :stale_target}
      true -> :ok
    end
  end

  defp check_revision(value, current) do
    cond do
      not revision?(value) -> invalid("revision")
      value != current -> {:error, :stale_revision}
      true -> :ok
    end
  end

  defp replace(rows, ctx, fields) do
    id = ctx.agent_id
    {base, removed} = plan(rows, ctx)
    kept = Map.drop(rows, removed)

    cond do
      base == @max_revision ->
        {:error, :revision_exhausted}

      map_size(kept) >= 128 and not Map.has_key?(kept, id) ->
        {:error, :sheet_full}

      true ->
        row =
          fields
          |> Map.merge(%{
            "agent_id" => id,
            "reported_at" => ctx.reported_at,
            "revision" => base + 1
          })

        {:ok, Map.put(kept, id, row), row, removed}
    end
  end

  # A returning author must never reuse a positive revision lost to pruning.
  defp plan(rows, %{target: "none:" <> _} = ctx) do
    ids = Map.keys(rows)
    base = Enum.reduce(ids, 0, &max(revision(rows, &1), &2))
    {base, Enum.reject(ids, &(&1 == ctx.agent_id or member?(&1, ctx)))}
  end

  defp plan(rows, ctx), do: {revision(rows, ctx.agent_id), []}

  defp member?(id, ctx) do
    (Map.has_key?(ctx.states, id) or Map.has_key?(ctx.directory, id)) and
      not Map.has_key?(ctx.revoked, id) and
      Rooms.room_of(ctx.rooms, id) == ctx.room_id
  end

  def content(raw) when is_map(raw) do
    with :ok <- keys(raw, ~w(reached next course), "sheet_content"),
         {:ok, reached} <- field(raw, "reached", 768),
         {:ok, fields} <- optional(%{"reached" => reached}, raw, "next", 384) do
      case Map.fetch(raw, "course") do
        :error -> {:ok, fields}
        {:ok, steps} -> course(fields, steps)
      end
    end
  end

  def content(_), do: invalid("sheet_content")

  defp course(fields, steps) when is_list(steps) and length(steps) <= 7 do
    Enum.reduce_while(steps, {:ok, []}, fn raw, {:ok, acc} ->
      case step(raw) do
        {:ok, item} -> {:cont, {:ok, [item | acc]}}
        error -> {:halt, error}
      end
    end)
    |> case do
      {:ok, items} -> {:ok, Map.put(fields, "course", Enum.reverse(items))}
      error -> error
    end
  end

  defp course(_, steps) when is_list(steps),
    do: excess("course", length(steps), 7, :items)

  defp course(_, _), do: invalid("course")

  defp step(raw) when is_map(raw) do
    with :ok <- keys(raw, ~w(name state note), "course"),
         {:ok, name} <- field(raw, "name", 96),
         state when state in ~w(done active planned) <- raw["state"] do
      optional(%{"name" => name, "state" => state}, raw, "note", 96)
    else
      {:error, _, _} = error -> error
      _ -> invalid("state")
    end
  end

  defp step(_), do: invalid("course")

  defp keys(raw, allowed, field) do
    if Map.keys(raw) -- allowed == [], do: :ok, else: invalid(field)
  end

  defp optional(fields, raw, key, limit) do
    if Map.has_key?(raw, key) do
      with {:ok, value} <- field(raw, key, limit) do
        {:ok, Map.put(fields, key, value)}
      end
    else
      {:ok, fields}
    end
  end

  defp field(raw, key, limit) do
    value = raw[key]

    with true <- is_binary(value) and String.valid?(value),
         false <- Regex.match?(@forbidden, value),
         text when text != "" <- String.trim(value) do
      size = byte_size(text)
      if size <= limit, do: {:ok, text}, else: excess(key, size, limit, :bytes)
    else
      _ -> invalid(key)
    end
  end

  defp invalid(key), do: {:error, :invalid_payload, %{field: key}}

  defp excess(key, actual, limit, unit) do
    {:error, :too_large, %{field: key, actual: actual, limit: limit, unit: unit}}
  end

  def text(row) do
    lines = ["Reached: " <> row["reached"]]
    lines = if row["next"], do: lines ++ ["Next: " <> row["next"]], else: lines

    case row["course"] do
      [] ->
        Enum.join(lines, "\n")

      steps ->
        items = Enum.with_index(steps, 1) |> Enum.map(&line/1)
        Enum.join(lines ++ ["Course:" | items], "\n")
    end
  end

  defp line({step, i}) do
    label = "#{i}. [#{step["state"]}] #{step["name"]}"
    if step["note"], do: label <> " (#{step["note"]})", else: label
  end
end
