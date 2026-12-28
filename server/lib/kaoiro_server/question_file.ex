defmodule KaoiroServer.QuestionFile do
  @moduledoc false
  alias KaoiroServer.{DetsStorePath, MatterFile, QuestionRules, WholeFile}

  def load(path, io) do
    DetsStorePath.prepare_parent!(path)

    case File.lstat(path) do
      {:error, :enoent} ->
        []

      {:ok, %{type: :regular}} ->
        {:ok, bytes} = io.(:read_file, [path])
        parse(bytes)
    end
  catch
    _, _ -> {:error, :file}
  end

  defp parse(bytes) do
    decode(Jason.decode!(bytes, strings: :copy))
  catch
    _, _ -> {:error, :invalid}
  end

  def save(%{path: path, io: io}, rows) do
    fragments = Enum.map(rows, &(Jason.encode!(&1) |> Jason.Fragment.new()))
    bytes = Jason.encode_to_iodata!(%{"format" => format(rows), "questions" => fragments})
    WholeFile.replace(path, bytes, io)
  end

  # Format 1 is exactly what v2026.12.28.1 can read.
  defp format(rows) do
    finished = Enum.count(rows, &(not QuestionRules.active?(&1)))
    if finished > 50 or Enum.any?(rows, &extended?/1), do: 2, else: 1
  end

  defp extended?(%{"content" => %{"order" => _}}), do: true
  defp extended?(row), do: Map.has_key?(row, "exchanges") or Map.has_key?(row, "matter")

  defp decode(%{"format" => version, "questions" => rows} = doc)
       when map_size(doc) == 2 and is_list(rows) do
    ^version = format(rows)
    true = QuestionRules.within_limits?(rows)
    true = Enum.uniq_by(rows, & &1["id"]) == rows
    Enum.each(rows, &validate!/1)
    rows
  end

  # Reject inconsistent state instead of repairing a delivery back to kept.
  defp validate!(row) do
    true = QuestionRules.fits?(row)
    true = MatterFile.id?(row["id"]) and KaoiroServerWeb.AgentId.valid?(row["agent_id"])
    true = is_binary(row["room_id"]) and row["room_id"] != ""
    true = is_nil(Map.fetch!(row, "room_name")) or is_binary(row["room_name"])
    matter!(Map.get(row, "matter"))
    exchanges!(row)
    stamp!(row["asked_at"])
    content = row["content"]
    {:ok, ^content} = QuestionRules.content(content)

    case Map.take(row, ~w(state final_at withdraw_reason answer delivery delivery_at)) do
      %{
        "state" => state,
        "final_at" => at,
        "withdraw_reason" => reason,
        "answer" => nil,
        "delivery" => nil,
        "delivery_at" => nil
      } ->
        case {state, at, reason} do
          {"open", nil, nil} ->
            :ok

          {"closed", _, nil} ->
            stamp!(at)

          {"withdrawn", _, _} ->
            stamp!(at)
            {:ok, ^reason} = QuestionRules.reason(reason)
        end

      %{
        "state" => "answered",
        "final_at" => final,
        "withdraw_reason" => nil,
        "answer" => answer,
        "delivery" => delivery,
        "delivery_at" => at
      } ->
        stamp!(at)
        stamp!(answer["at"])

        params = %{
          "option" => answer["option"],
          "question_comment" => answer["comment"],
          "order" => answer["order"]
        }

        {:ok, ^answer} =
          QuestionRules.answer(content, Map.reject(params, &is_nil(elem(&1, 1))), answer["at"])

        case delivery do
          "kept" -> true = is_nil(final) and answer["at"] == at
          "accepted" -> stamp!(final)
          value when value in ["handed_over", "impossible"] -> ^final = at
        end
    end
  end

  # Only the form. A stricter rule for titles must not make a stored file
  # unreadable.
  defp matter!(nil), do: :ok

  defp matter!(%{"id" => id, "title" => title} = matter) when map_size(matter) == 2 do
    true = MatterFile.id?(id)

    true =
      is_nil(title) or
        (byte_size(title) in 1..256 and not Regex.match?(~r/[\x00-\x1f\x7f]/, title))
  end

  defp exchanges!(%{"exchanges" => entries} = row) do
    14 = map_size(Map.delete(row, "matter"))
    true = QuestionRules.room_for_exchanges?(row)
    true = length(entries) in 1..3

    revision =
      Enum.reduce(entries, 1, fn entry, revision ->
        6 = map_size(entry)
        text = Map.fetch!(entry, "text")
        {:ok, ^text} = QuestionRules.exchange_text(text, "question_comment")
        stamp!(entry["at"])
        stamp!(entry["delivery_at"])
        true = QuestionRules.valid_delivery?(row["state"], entry)

        case {Map.fetch!(entry, "reply"), Map.fetch!(entry, "replied_at")} do
          {nil, nil} ->
            true = revision == length(entries)
            revision

          {reply, at} ->
            {:ok, ^reply} = QuestionRules.exchange_text(reply, "question_reply")
            stamp!(at)
            revision + 1
        end
      end)

    ^revision = row["revision"]
  end

  defp exchanges!(row) do
    13 = map_size(Map.delete(row, "matter"))
    1 = row["revision"]
  end

  defp stamp!(value) do
    {:ok, _, 0} = DateTime.from_iso8601(value)
    true = byte_size(value) == 27
  end
end
