defmodule KaoiroServerWeb.QuestionEvents do
  @moduledoc false
  alias KaoiroServer.{MatterFile, OperatorQuestions}

  def answer(payload) do
    with :ok <- validate(payload, ~w(question_id revision), ~w(option question_comment)),
         {:ok, row} <-
           OperatorQuestions.answer(payload["question_id"], payload["revision"], payload) do
      ok(%{"question" => row})
    else
      error -> failure(error)
    end
  end

  defp validate(payload, required, optional) do
    bad =
      Enum.reject(required, fn
        "question_id" -> MatterFile.id?(payload["question_id"])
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
       when reason in ~w(unknown_question stale_revision invalid_answer question_too_large
                         agent_revoked questions_unavailable question_not_saved
                         question_change_unconfirmed)a,
       do: {:error, %{version: "0", reason: Atom.to_string(reason)}}
end
