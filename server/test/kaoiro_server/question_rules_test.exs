defmodule KaoiroServer.QuestionRulesTest do
  use ExUnit.Case, async: true
  alias KaoiroServer.{QuestionRules, Rooms, TransportLimits}
  import QuestionRules, only: [change: 3]

  @now "2026-12-27T00:00:00.000000Z"
  @room %{"id" => "lobby", "name" => nil}
  @question %{
    "decision" => "Proceed?",
    "background" => "Why",
    "recommendation" => "Yes",
    "waiting" => true,
    "meanwhile" => "Paused"
  }
  @choice %{"label" => "Yes", "description" => "Continue"}
  @answer %{"question_comment" => "OK"}

  defp ask(rows, agent, content \\ @question) do
    id = Rooms.new_id()

    assert {:ok, rows, %{"id" => ^id, "revision" => 1}, []} =
             change(rows, {:ask, id, agent, @room, content}, @now)

    {rows, id}
  end

  defp answer(rows, id) do
    assert {:ok, rows, %{"delivery" => "kept"}, []} =
             change(rows, {:answer, id, 1, @answer}, @now)

    rows
  end

  test "both kinds require nonblank text and report all invalid fields" do
    raw =
      Map.merge(@question, %{
        "waiting" => false,
        "meanwhile" => " ",
        "extra" => 1,
        "background" => <<1>>,
        "options" => [@choice]
      })

    assert {:error, :invalid_payload,
            ~w(background cost_of_change extra meanwhile needed_by options)} =
             QuestionRules.content(raw)

    for field <- ~w(needed_by cost_of_change) do
      assert {:error, :invalid_payload, [^field]} =
               QuestionRules.content(Map.put(@question, field, " "))

      with_detail = Map.put(@question, field, "later")
      assert {:ok, ^with_detail} = QuestionRules.content(with_detail)
    end

    later =
      Map.merge(@question, %{
        "waiting" => false,
        "needed_by" => "today",
        "cost_of_change" => "redo",
        "background" => " A\r\nB "
      })

    assert {:ok, %{"background" => "A\nB"}} = QuestionRules.content(later)

    for value <- [nil, "true", 1] do
      assert {:error, :invalid_payload, ["waiting"]} =
               QuestionRules.content(%{later | "waiting" => value})
    end

    for invalid <- [
          nil,
          [],
          [@choice],
          List.duplicate(@choice, 7),
          [@choice, nil],
          [@choice, %{@choice | "description" => " "}],
          [@choice, Map.put(@choice, "x", "x")]
        ] do
      assert {:error, :invalid_payload, ["options"]} =
               QuestionRules.content(Map.put(later, "options", invalid))
    end
  end

  test "short stored text releases the rest of its input frame" do
    frame = String.duplicate("x", 100) <> String.duplicate(" ", 100_000)
    text = binary_part(frame, 0, 100)
    assert :binary.referenced_byte_size(text) >= byte_size(frame)

    assert {:ok, %{"background" => value}} =
             QuestionRules.content(%{@question | "background" => text})

    assert value == text
    assert :binary.referenced_byte_size(value) == byte_size(value)
  end

  test "options are one-based and optional, free text works alone or with one choice" do
    for n <- [2, 6] do
      {rows, id} = ask([], "a", Map.put(@question, "options", List.duplicate(@choice, n)))

      for option <- [1, n], base <- [%{}, @answer] do
        assert {:ok, _, %{"answer" => %{"option" => ^option}}, []} =
                 change(rows, {:answer, id, 1, Map.put(base, "option", option)}, @now)
      end

      assert {:error, :invalid_answer} =
               change(rows, {:answer, id, 1, %{"option" => 1, "question_comment" => " "}}, @now)

      for bad <- [0, n + 1, 1.0, "1", nil] do
        assert {:error, :invalid_answer} =
                 change(rows, {:answer, id, 1, Map.put(@answer, "option", bad)}, @now)
      end
    end

    {rows, id} = ask([], "a")

    for raw <- [
          %{},
          %{"option" => 1},
          %{"question_comment" => "\t"},
          %{"question_comment" => <<0>>}
        ] do
      assert {:error, :invalid_answer} = change(rows, {:answer, id, 1, raw}, @now)
    end
  end

  test "answer, withdrawal and close are final, private and revision-checked" do
    {rows, id} = ask([], "a")

    assert {:error, :question_not_saved} =
             change(rows, {:ask, id, "b", @room, @question}, @now)

    assert {:error, :unknown_question} = change(rows, {:withdraw, "b", id, 1, "why"}, @now)
    assert {:error, :stale_revision} = change(rows, {:withdraw, "a", id, 2, "why"}, @now)
    assert {:error, :stale_revision} = change(rows, {:answer, id, 1.0, @answer}, @now)
    assert {:error, :invalid_payload, _} = change(rows, {:withdraw, "a", id, 1, " "}, @now)

    for {command, state} <- [
          {{:withdraw, "a", id, 1, "why"}, "withdrawn"},
          {{:close, id}, "closed"},
          {{:answer, id, 1, @answer}, "answered"}
        ] do
      assert {:ok, changed, %{"state" => ^state} = row, []} = change(rows, command, @now)
      assert {:error, :question_final, ^row} = change(changed, {:answer, id, 1, @answer}, @now)
      assert {:error, :question_final, ^row} = change(changed, {:withdraw, "a", id, 1, "x"}, @now)
    end
  end

  test "take in answer order even at equal timestamps, never deliver twice" do
    {rows, one} = ask([], "a")
    {rows, two} = ask(rows, "a")
    rows = rows |> answer(two) |> answer(one)
    assert {:ok, ^rows, nil, []} = change(rows, {:claim, "b"}, @now)
    assert {:error, :question_final} = change(rows, {:accepted, "a", two}, @now)

    assert {:ok, rows, %{"id" => ^two, "delivery" => "handed_over"}, []} =
             change(rows, {:claim, "a"}, @now)

    assert {:ok, ^rows, nil, []} = change(rows, {:close, two}, @now)

    assert {:ok, rows, %{"id" => ^one, "delivery" => "impossible"}, []} =
             change(rows, {:close, one}, @now)

    assert {:ok, ^rows, nil, []} = change(rows, {:claim, "a"}, @now)
    assert {:error, :unknown_question} = change(rows, {:accepted, "b", two}, @now)

    assert {:ok, rows, %{"delivery" => "accepted"} = ok, []} =
             change(rows, {:accepted, "a", two}, @now)

    assert {:ok, ^rows, ^ok, []} = change(rows, {:accepted, "a", two}, "later")
  end

  test "open and kept share both limits, history drops only the oldest completion" do
    {rows, first} = ask([], "a")
    {:ok, initial, _, []} = change(answer(rows, first), {:claim, "a"}, @now)

    finished =
      Enum.reduce(2..50, initial, fn _, acc ->
        {acc, id} = ask(acc, "a")
        assert {:ok, result, _, []} = change(acc, {:close, id}, @now)
        result
      end)

    {:ok, finished, _, []} = change(finished, {:accepted, "a", first}, @now)

    add = fn i, acc ->
      {acc, id} = ask(acc, "agent-#{div(i, 10)}")
      if rem(i, 2) == 0, do: answer(acc, id), else: acc
    end

    ten = Enum.reduce(0..9, finished, add)

    assert {:error, :too_many_questions} =
             change(ten, {:ask, "x", "agent-0", @room, @question}, @now)

    full = Enum.reduce(10..199, ten, add)
    assert length(full) == 250

    assert {:error, :too_many_questions} =
             change(full, {:ask, "x", "new", @room, @question}, @now)

    assert {:ok, rest, _, [^first]} = change(full, {:claim, "agent-0"}, @now)
    assert length(rest) == 249
    refute Enum.any?(rest, &(&1["id"] == first))
    ask(rest, "new")
  end

  test "limits count JSON bytes including quotes, multibyte text and escapes" do
    text = "日\n\"\\"

    fill = fn term, size ->
      text <> String.duplicate("x", size - byte_size(Jason.encode!(term)))
    end

    content = %{@question | "background" => text}
    full = %{content | "background" => fill.(content, 15_000)}
    assert {:ok, ^full} = QuestionRules.content(full)

    assert {:error, :question_too_large} =
             QuestionRules.content(%{full | "background" => full["background"] <> "x"})

    comment = fill.(text, 5_000)
    reason = fill.(text, 2_000)
    {rows, id} = ask([], "a", full)

    assert {:ok, _, _, []} =
             change(rows, {:answer, id, 1, %{"question_comment" => comment}}, @now)

    assert {:error, :question_too_large} =
             change(rows, {:answer, id, 1, %{"question_comment" => comment <> "x"}}, @now)

    assert {:ok, _, _, []} = change(rows, {:withdraw, "a", id, 1, reason}, @now)

    assert {:error, :question_too_large} =
             change(rows, {:withdraw, "a", id, 1, reason <> "x"}, @now)

    [row] = rows
    value = fill.(%{row | "room_name" => text}, 24_000)
    room = %{@room | "name" => value}
    assert {:ok, _, full_row, []} = change([], {:ask, id, "a", room, full}, @now)
    assert byte_size(Jason.encode!(full_row)) == 24_000

    assert {:error, :question_too_large} =
             change([], {:ask, id, "a", %{room | "name" => value <> "x"}, full}, @now)

    snapshot = %{"version" => "0", "questions" => List.duplicate(full_row, 250)}

    assert TransportLimits.push_frame_fits?(
             "agents:lobby",
             "operator_questions_snapshot",
             snapshot
           )
  end
end
