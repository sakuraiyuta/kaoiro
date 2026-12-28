defmodule KaoiroServerWeb.QuestionEvents do
  @moduledoc false
  alias KaoiroServer.{MatterFile, OperatorQuestions}

  def operator("ask_back_operator_question", payload) do
    with :ok <- validate(payload, ~w(question_id revision question_comment), []),
         {:ok, row} <-
           OperatorQuestions.ask_back(
             payload["question_id"],
             payload["revision"],
             payload["question_comment"]
           ) do
      ok(%{"question" => row})
    else
      error -> failure(error)
    end
  end

  def operator("answer_operator_question", payload) do
    required =
      if Map.has_key?(payload, "knows_revisions"),
        do: ~w(question_id revision knows_revisions),
        else: ~w(question_id revision)

    with :ok <- validate(payload, required, ~w(option question_comment)),
         {:ok, row} <-
           OperatorQuestions.answer(payload["question_id"], payload["revision"], payload) do
      ok(%{"question" => row})
    else
      error -> failure(error)
    end
  end

  # Never reflect arbitrary input keys into a wrapper tool result.
  @wrapper_fields ~w(question_id revision question_reason question_reply question_content
                     decision background recommendation waiting meanwhile
                     options needed_by cost_of_change)

  def agent(_, _, payload, _) when not is_map(payload),
    do: failure({:error, :invalid_payload, ["payload"]})

  def agent(_, :revise, _, false), do: failure({:error, :questions_unavailable})

  def agent(binding, action, payload, exchanges?) do
    id = payload["question_id"]

    {required, command} =
      case action do
        :ask ->
          {~w(question_content), {:ask, payload["question_content"]}}

        :revise ->
          {~w(question_id revision question_reply question_content),
           {:revise, id, payload["revision"], payload["question_reply"],
            payload["question_content"]}}

        :withdraw ->
          {~w(question_id revision question_reason),
           {:withdraw, id, payload["revision"], payload["question_reason"]}}

        :read ->
          {if(Map.has_key?(payload, "question_id"), do: ["question_id"], else: []), {:read, id}}

        :claim ->
          {[], {:claim, exchanges?}}

        :accepted ->
          if exchanges? and Map.has_key?(payload, "revision") do
            {~w(question_id revision), {:accepted, id, payload["revision"]}}
          else
            {~w(question_id), {:accepted, id}}
          end
      end

    with :ok <- validate(payload, required, []),
         {:ok, result} <- OperatorQuestions.agent(binding, command) do
      case action do
        kind when kind in [:ask, :revise] ->
          ok(%{"question_id" => result["id"], "revision" => result["revision"]})

        :read ->
          ok(%{"questions" => result})

        :accepted ->
          ok(%{})

        _ ->
          ok(%{"question" => result})
      end
    else
      {:error, :invalid_payload, fields} ->
        {known, unknown} = Enum.split_with(fields, &(&1 in @wrapper_fields))
        names = if unknown == [], do: known, else: known ++ ["unknown_field"]
        failure({:error, :invalid_payload, names})

      error ->
        failure(error)
    end
  end

  defp validate(payload, required, optional) do
    bad =
      Enum.reject(required, fn
        "question_id" -> MatterFile.id?(payload["question_id"])
        "question_content" -> is_map(payload["question_content"])
        "knows_revisions" -> payload["knows_revisions"] == true
        "question_comment" -> is_binary(payload["question_comment"])
        "question_reply" -> is_binary(payload["question_reply"])
        "question_reason" -> is_binary(payload["question_reason"])
        "revision" -> is_integer(payload["revision"])
      end)

    extra = Map.keys(payload) -- ["version" | required ++ optional]
    if bad ++ extra == [], do: :ok, else: {:error, :invalid_payload, Enum.sort(bad ++ extra)}
  end

  defp ok(fields), do: {:ok, Map.put(fields, "version", "0")}

  defp failure({:error, :question_final, row}),
    do: {:error, %{version: "0", reason: "question_final", question: row}}

  defp failure({:error, :invalid_payload, fields}),
    do: {:error, %{version: "0", reason: "invalid_payload", fields: fields}}

  defp failure({:error, reason})
       when reason in ~w(unknown_question stale_revision revision_unsupported invalid_answer question_too_large
                         agent_revoked agent_leaving too_many_questions question_final not_asked_back
                         already_asked_back ask_back_limit ask_back_unsupported
                         questions_unavailable question_not_saved
                         question_change_unconfirmed)a,
       do: {:error, %{version: "0", reason: Atom.to_string(reason)}}
end
