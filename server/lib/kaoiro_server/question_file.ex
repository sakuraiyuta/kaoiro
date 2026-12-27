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
    bytes = Jason.encode_to_iodata!(%{"format" => 1, "questions" => fragments})
    WholeFile.replace(path, bytes, io)
  end

  defp decode(%{"format" => 1, "questions" => rows} = doc)
       when map_size(doc) == 2 and is_list(rows) do
    true = QuestionRules.within_limits?(rows)
    true = Enum.uniq_by(rows, & &1["id"]) == rows
    Enum.each(rows, &validate!/1)
    rows
  end

  # Reject inconsistent state instead of repairing a delivery back to kept.
  defp validate!(row) do
    true = map_size(row) == 13 and QuestionRules.fits?(row)
    true = MatterFile.id?(row["id"]) and KaoiroServerWeb.AgentId.valid?(row["agent_id"])
    true = is_binary(row["room_id"]) and row["room_id"] != ""
    true = is_nil(Map.fetch!(row, "room_name")) or is_binary(row["room_name"])
    1 = row["revision"]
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
        params = %{"option" => answer["option"], "question_comment" => answer["comment"]}

        {:ok, ^answer} =
          QuestionRules.answer(content, Map.reject(params, &is_nil(elem(&1, 1))), answer["at"])

        case delivery do
          "kept" -> true = is_nil(final) and answer["at"] == at
          "accepted" -> stamp!(final)
          value when value in ["handed_over", "impossible"] -> ^final = at
        end
    end
  end

  defp stamp!(value) do
    {:ok, _, 0} = DateTime.from_iso8601(value)
    true = byte_size(value) == 27
  end
end
