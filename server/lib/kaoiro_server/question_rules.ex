defmodule KaoiroServer.QuestionRules do
  @moduledoc """
  Operator questions in owner order. The list also records the order of
  counter-questions, answers and completions across restart, even when
  the clock goes back.
  Accepting a delivery never changes its place in the finished history.
  """
  alias KaoiroServer.{MarkdownText, VisibleText}

  @required ~w(decision background recommendation meanwhile)
  @later ~w(needed_by cost_of_change)
  @fields @required ++ @later ++ ~w(waiting options)

  def active?(row), do: row["state"] == "open" or row["delivery"] == "kept"

  def within_limits?(rows) do
    {active, finished} = Enum.split_with(rows, &active?/1)

    length(finished) <= 50 and length(active) <= 200 and
      Enum.all?(Enum.frequencies_by(active, & &1["agent_id"]), fn {_, n} -> n <= 10 end)
  end

  def fits?(%{"exchanges" => _} = row), do: bytes(row) <= 31_000
  def fits?(row), do: bytes(row) <= 24_000
  defp bytes(value), do: byte_size(Jason.encode!(value))

  # Reserve the largest final form before the first exchange. Besides the
  # fixed map, allow 15,000 for content, 9,000 for six texts, 5,000 for
  # the answer comment and 800 for keys, stamps and handed_over states.
  def room_for_exchanges?(row) do
    bytes(Map.take(row, ~w(id agent_id room_id room_name))) + 29_800 <= 31_000
  end

  def asked_back?(row), do: row["state"] == "open" and match?(%{"reply" => nil}, last(row))
  defp last(row), do: List.last(Map.get(row, "exchanges", []))

  def waiting(row) do
    cond do
      row["delivery"] == "kept" -> :answer
      asked_back?(row) and last(row)["delivery"] == "kept" -> :exchange
      true -> nil
    end
  end

  def valid_delivery?(state, entry) do
    undelivered =
      cond do
        entry["reply"] != nil -> "not_needed"
        state == "open" -> "kept"
        state == "closed" -> "impossible"
        true -> "not_needed"
      end

    entry["delivery"] in [undelivered, "handed_over", "accepted"]
  end

  def exchange_text(raw, field) do
    case text(raw) do
      nil -> {:error, :invalid_payload, [field]}
      value -> if bytes(value) <= 1_500, do: {:ok, value}, else: {:error, :question_too_large}
    end
  end

  def change(rows, {:ask, id, agent, room, raw}, now) do
    with {:ok, content} <- content(VisibleText.empty_blanks(raw)) do
      row = %{
        "id" => id,
        "agent_id" => agent,
        "room_id" => room["id"],
        "room_name" => room["name"],
        "revision" => 1,
        "asked_at" => now,
        "content" => content,
        "state" => "open",
        "final_at" => nil,
        "withdraw_reason" => nil,
        "answer" => nil,
        "delivery" => nil,
        "delivery_at" => nil
      }

      cond do
        Enum.any?(rows, &(&1["id"] == id)) -> {:error, :question_not_saved}
        not within_limits?([row | rows]) -> {:error, :too_many_questions}
        true -> append(rows, row)
      end
    end
  end

  def change(rows, {:ask_back, id, revision, raw}, now) do
    with {:ok, row} <- open(rows, id, revision, :any),
         {:ok, value} <- exchange_text(VisibleText.empty_blanks(raw), "question_comment") do
      entries = Map.get(row, "exchanges", [])

      cond do
        asked_back?(row) ->
          {:error, :already_asked_back}

        length(entries) >= 3 ->
          {:error, :ask_back_limit}

        entries == [] and not room_for_exchanges?(row) ->
          {:error, :ask_back_unsupported}

        true ->
          entry = %{
            "text" => value,
            "at" => now,
            "delivery" => "kept",
            "delivery_at" => now,
            "reply" => nil,
            "replied_at" => nil
          }

          append(rows, Map.put(row, "exchanges", entries ++ [entry]))
      end
    end
  end

  def change(rows, {:revise, agent, id, revision, raw, body}, now) do
    with {:ok, row} <- open(rows, id, revision, agent),
         true <- asked_back?(row) || {:error, :not_asked_back},
         {:ok, reply} <- exchange_text(VisibleText.empty_blanks(raw), "question_reply"),
         {:ok, content} <- content(VisibleText.empty_blanks(body)) do
      row = retire(row, "not_needed", now)
      entry = %{last(row) | "reply" => reply, "replied_at" => now}
      revised = %{row | "content" => content, "revision" => revision + 1}
      append(rows, put_entry(revised, revision, entry))
    end
  end

  def change(rows, {:answer, id, revision, params}, now) do
    with {:ok, row} <- open(rows, id, revision, :any),
         :ok <- knows_revision(row, params),
         {:ok, answer} <- answer(row["content"], VisibleText.empty_blanks(params), now) do
      row = retire(row, "not_needed", now)

      append(rows, %{
        row
        | "state" => "answered",
          "answer" => answer,
          "delivery" => "kept",
          "delivery_at" => now
      })
    end
  end

  def change(rows, {:withdraw, agent, id, revision, value}, now) do
    with {:ok, row} <- open(rows, id, revision, agent),
         {:ok, reason} <- reason(VisibleText.empty_blanks(value)) do
      row = retire(row, "not_needed", now)

      append(rows, %{row | "state" => "withdrawn", "withdraw_reason" => reason, "final_at" => now})
    end
  end

  def change(rows, {:claim, agent}, now), do: change(rows, {:claim, agent, false}, now)

  def change(rows, {:claim, agent, exchanges?}, now) do
    kinds = if exchanges?, do: [:answer, :exchange], else: [:answer]

    case Enum.find(rows, &(&1["agent_id"] == agent and waiting(&1) in kinds)) do
      nil -> {:ok, rows, nil, []}
      %{"state" => "open"} = row -> append(rows, retire(row, "handed_over", now))
      row -> finish(rows, row, "handed_over", now)
    end
  end

  def change(rows, {:accepted, agent, id}, now),
    do: change(rows, {:accepted, agent, id, :answer}, now)

  def change(rows, {:accepted, agent, id, target}, now) do
    case find(rows, id, agent) do
      nil ->
        {:error, :unknown_question}

      row ->
        case input(row, target) do
          nil ->
            {:error, :invalid_payload, ["revision"]}

          %{"delivery" => "accepted"} ->
            {:ok, rows, row, []}

          %{"delivery" => "handed_over"} = item ->
            item = %{item | "delivery" => "accepted", "delivery_at" => now}
            updated = if target == :answer, do: item, else: put_entry(row, target, item)
            {:ok, Enum.map(rows, &if(&1 == row, do: updated, else: &1)), updated, []}

          _ ->
            {:error, :question_final}
        end
    end
  end

  def change(rows, {:close, id}, now) do
    case find(rows, id, :any) do
      %{"state" => "open"} = row ->
        row = retire(row, "impossible", now)
        append(rows, %{row | "state" => "closed", "final_at" => now})

      %{"delivery" => "kept"} = row ->
        finish(rows, row, "impossible", now)

      _ ->
        {:ok, rows, nil, []}
    end
  end

  defp knows_revision(%{"revision" => 1}, _), do: :ok
  defp knows_revision(_, %{"knows_revisions" => true}), do: :ok
  defp knows_revision(_, _), do: {:error, :revision_unsupported}

  defp input(row, :answer), do: row
  defp input(row, n) when n in 1..3, do: Enum.at(Map.get(row, "exchanges", []), n - 1)
  defp input(_, _), do: nil

  defp put_entry(row, n, entry),
    do: %{row | "exchanges" => List.replace_at(row["exchanges"], n - 1, entry)}

  defp retire(row, delivery, now) do
    if waiting(row) == :exchange do
      entry = %{last(row) | "delivery" => delivery, "delivery_at" => now}
      put_entry(row, row["revision"], entry)
    else
      row
    end
  end

  defp finish(rows, row, delivery, now) do
    append(rows, %{row | "delivery" => delivery, "delivery_at" => now, "final_at" => now})
  end

  defp find(rows, id, agent) do
    Enum.find(rows, &(&1["id"] == id and (agent == :any or &1["agent_id"] == agent)))
  end

  defp open(rows, id, revision, agent) do
    case find(rows, id, agent) do
      nil -> {:error, :unknown_question}
      %{"revision" => current} when current !== revision -> {:error, :stale_revision}
      %{"state" => "open"} = row -> {:ok, row}
      row -> {:error, :question_final, row}
    end
  end

  defp append(rows, row) do
    if fits?(row) do
      next = Enum.reject(rows, &(&1["id"] == row["id"])) ++ [row]
      finished = Enum.reject(next, &active?/1)
      removed = Enum.map(Enum.drop(finished, -50), & &1["id"])
      {:ok, Enum.reject(next, &(&1["id"] in removed)), row, removed}
    else
      {:error, :question_too_large}
    end
  end

  def content(raw) when is_map(raw) do
    fields = if raw["waiting"] == true, do: @required, else: @required ++ @later
    names = Enum.uniq(fields ++ Enum.filter(@later, &Map.has_key?(raw, &1)))
    texts = Map.new(names, &{&1, text(raw[&1])})
    invalid = for {name, nil} <- texts, do: name
    invalid = if is_boolean(raw["waiting"]), do: invalid, else: ["waiting" | invalid]
    options = if Map.has_key?(raw, "options"), do: options(raw["options"]), else: :absent
    invalid = if options == nil, do: ["options" | invalid], else: invalid
    errors = invalid ++ (Map.keys(raw) -- @fields)
    content = Map.put(texts, "waiting", raw["waiting"])
    content = if options == :absent, do: content, else: Map.put(content, "options", options)

    cond do
      errors != [] -> {:error, :invalid_payload, Enum.sort(errors)}
      # Keep the limit in sync with agent-common/src/operator_questions.ts.
      bytes(content) > 15_000 -> {:error, :question_too_large}
      true -> {:ok, content}
    end
  end

  def content(_), do: {:error, :invalid_payload, ["question_content"]}

  defp options(values) when is_list(values) and length(values) in 2..6 do
    items =
      Enum.map(values, fn
        %{"label" => label, "description" => description} = item when map_size(item) == 2 ->
          with l when is_binary(l) <- text(label),
               d when is_binary(d) <- text(description),
               do: %{"label" => l, "description" => d}

        _ ->
          nil
      end)

    if Enum.all?(items), do: items
  end

  defp options(_), do: nil

  def reason(raw) do
    case text(raw) do
      nil -> {:error, :invalid_payload, ["question_reason"]}
      value -> if bytes(value) <= 2_000, do: {:ok, value}, else: {:error, :question_too_large}
    end
  end

  def answer(content, params, now) when is_map(params) do
    option = params["option"]
    comment = text(params["question_comment"])
    last = length(Map.get(content, "options", []))

    cond do
      Map.has_key?(params, "option") and
          not (is_integer(option) and option >= 1 and option <= last) ->
        {:error, :invalid_answer}

      Map.has_key?(params, "question_comment") and is_nil(comment) ->
        {:error, :invalid_answer}

      is_nil(option) and is_nil(comment) ->
        {:error, :invalid_answer}

      bytes(comment) > 5_000 ->
        {:error, :question_too_large}

      true ->
        {:ok, %{"option" => option, "comment" => comment, "at" => now}}
    end
  end

  def answer(_, _, _), do: {:error, :invalid_answer}

  # Apply size limits to the normalized, JSON-encoded fields above.
  defp text(raw) when is_binary(raw) do
    case MarkdownText.validate(raw, max(1, byte_size(raw))) do
      {:ok, {:set, value}} -> :binary.copy(value)
      _ -> nil
    end
  end

  defp text(_), do: nil
end
