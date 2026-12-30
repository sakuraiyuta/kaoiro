defmodule KaoiroServer.AssignmentTimes do
  @moduledoc false

  @timed ~w(active done)
  @zone ~r/\A(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z/
  @format "YYYY-MM-DDTHH:MM:SS with Z or an offset"
  @existing "plain done or active, since is only for a new row or stage"

  def check(state, _, :input) when state in @timed, do: :ok

  def check(%{"state" => state, "since" => since} = c, path, :input)
      when state in @timed and map_size(c) == 2 do
    if utc(since), do: :ok, else: invalid(path <> ".since", @format)
  end

  def check(%{"state" => state, "at" => at, "source" => source} = c, path, :stored)
      when state in @timed and source in ~w(server author) and map_size(c) == 3 do
    if is_binary(at) and utc(at) == at,
      do: :ok,
      else: invalid(path <> ".at", "UTC seconds with Z")
  end

  def check(_, path, :input),
    do: invalid(path, "null, done, active, {state,since} or {state:stopped|skipped,reason}")

  def check(_, path, :stored), do: invalid(path, "an assignment cell")

  defp invalid(field, expected),
    do: {:error, :invalid_payload, %{field: field, expected: expected}}

  defp utc(value) do
    with true <- is_binary(value) and byte_size(value) in [20, 25],
         true <- Regex.match?(@zone, value) and not String.ends_with?(value, "-00:00"),
         {:ok, time, _} when time.year in 1..9999 <- DateTime.from_iso8601(value) do
      DateTime.to_iso8601(time)
    else
      _ -> nil
    end
  end

  def resolve(panel, previous, now) do
    old = index(previous)
    at = now |> DateTime.to_unix() |> DateTime.from_unix!() |> DateTime.to_iso8601()

    blocks =
      Enum.with_index(panel["blocks"], fn
        %{"stages" => stages, "rows" => rows} = block, b ->
          updated =
            Enum.with_index(rows, fn row, r ->
              cells =
                Enum.with_index(row["cells"], fn cell, i ->
                  key = {row["key"], Enum.at(stages, i)["key"]}
                  path = "blocks[#{b}].rows[#{r}].cells[#{i}]"
                  stamp(cell, Map.get(old, key, :absent), at, path)
                end)

              %{row | "cells" => cells}
            end)

          %{block | "rows" => updated}

        block, _ ->
          block
      end)

    {:ok, %{panel | "blocks" => blocks}}
  catch
    {:error, :invalid_payload, _} = error -> error
  end

  defp index(nil), do: %{}

  defp index(%{"blocks" => blocks}) do
    for %{"stages" => stages, "rows" => rows} <- blocks,
        row <- rows,
        {stage, cell} <- Enum.zip(stages, row["cells"]),
        into: %{},
        do: {{row["key"], stage["key"]}, cell}
  end

  defp stamp(%{"state" => state, "since" => since}, old, at, path) do
    # Compare only canonical UTC seconds. A clock rollback cannot invalidate
    # a replay of the same author time.
    value = utc(since)

    case old do
      %{"state" => ^state, "at" => ^value, "source" => "author"} -> old
      :absent when value <= at -> %{"state" => state, "at" => value, "source" => "author"}
      :absent -> throw(invalid(path <> ".since", "not later than now"))
      _ -> throw(invalid(path <> ".since", @existing))
    end
  end

  defp stamp(state, %{"state" => state} = old, _, _) when state in @timed, do: old

  defp stamp(state, _, at, _) when state in @timed,
    do: %{"state" => state, "at" => at, "source" => "server"}

  defp stamp(cell, _, _, _), do: cell
end
