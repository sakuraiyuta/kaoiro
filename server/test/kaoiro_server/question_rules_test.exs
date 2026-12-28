defmodule KaoiroServer.QuestionRulesTest do
  use ExUnit.Case, async: true
  alias KaoiroServer.{QuestionRules, Rooms, TransportLimits}
  import QuestionRules, only: [change: 3]

  @now "2026-12-27T00:00:00.000000Z"
  @room %{"room_id" => "lobby", "room_name" => nil}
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

  test "invisible text counts as missing in every field, and changes nothing else" do
    {rows, id} = ask([], "a")
    {:ok, pending, _, []} = change(rows, {:ask_back, id, 1, "Why?"}, @now)
    later = Map.merge(@question, %{"needed_by" => "today", "cost_of_change" => "redo"})
    ask = &change([], {:ask, "x", "a", @room, &1}, @now)
    revise = &change(pending, {:revise, "a", id, 1, &1, &2}, @now)

    for blank <- ["\u3164", "\u2800", "\u200B\u200D", "\u00A0\uFEFF"] do
      for field <- Map.keys(later) -- ["waiting"] do
        assert {:error, :invalid_payload, [^field]} = ask.(%{later | field => blank})
        assert {:error, :invalid_payload, [^field]} = revise.("OK", %{later | field => blank})
      end

      for key <- ~w(label description) do
        content = Map.put(later, "options", [@choice, %{@choice | key => blank}])
        assert {:error, :invalid_payload, ["options"]} = ask.(content)
      end

      assert {:error, :invalid_payload, ["question_reply"]} = revise.(blank, @question)

      assert {:error, :invalid_payload, ["question_comment"]} =
               change(rows, {:ask_back, id, 1, blank}, @now)

      assert {:error, :invalid_payload, ["question_reason"]} =
               change(rows, {:withdraw, "a", id, 1, blank}, @now)

      assert {:error, :invalid_answer} =
               change(rows, {:answer, id, 1, %{"question_comment" => blank}}, @now)
    end

    for text <- ["👩\u200D💻", "\u3099", "a\u200Db"] do
      content = %{@question | "decision" => text}
      assert {:ok, _, %{"content" => ^content}, []} = ask.(content)

      assert {:ok, _, %{"answer" => %{"comment" => ^text}}, []} =
               change(rows, {:answer, id, 1, %{"question_comment" => text}}, @now)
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
      Enum.reduce(2..200, initial, fn _, acc ->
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
    assert length(full) == 400

    assert {:error, :too_many_questions} =
             change(full, {:ask, "x", "new", @room, @question}, @now)

    assert {:ok, rest, _, [^first]} = change(full, {:claim, "agent-0"}, @now)
    assert length(rest) == 399
    refute Enum.any?(rest, &(&1["id"] == first))
    ask(rest, "new")
  end

  defp finished(size) do
    row = %{"id" => Rooms.new_id(), "state" => "closed", "delivery" => nil, "text" => ""}
    %{row | "text" => String.duplicate("x", size - byte_size(Jason.encode!(row)))}
  end

  test "finished rows stay up to 200 and 1,585,000 bytes, without gaps" do
    {[open], id} = ask([], "a")
    size = byte_size(Jason.encode!(%{open | "state" => "closed", "final_at" => @now}))
    close = &change(&1 ++ [open], {:close, id}, @now)
    ids = fn rows -> Enum.map(rows, & &1["id"]) end

    # The count
    full = for _ <- 1..199, do: finished(200)
    assert {:ok, next, _, []} = close.(full)
    assert length(next) == 200
    assert QuestionRules.within_limits?(next)
    [first | rest] = more = [finished(200) | full]
    refute QuestionRules.within_limits?([finished(200) | next])
    removed = first["id"]
    assert {:ok, next, _, [^removed]} = close.(more)
    assert ids.(next) == ids.(rest) ++ [id]

    # The bytes, without the separators between the rows
    left = 1_585_000 - size
    exact = [finished(left - 49 * 31_700) | for(_ <- 1..49, do: finished(31_700))]
    assert {:ok, next, _, []} = close.(exact)
    assert length(next) == 51
    assert QuestionRules.within_limits?(next)
    [first | rest] = exact
    over = [Map.update!(first, "text", &(&1 <> "x")) | rest]

    refute QuestionRules.within_limits?(
             over ++ [Map.put(open, "state", "closed") |> Map.put("final_at", @now)]
           )

    removed = first["id"]
    assert {:ok, _, _, [^removed]} = close.(over)

    # A small row behind one that does not fit goes as well.
    small = finished(200)
    rows = [small, finished(31_700) | for(_ <- 1..49, do: finished(31_700))]
    assert {:ok, next, _, removed} = close.(rows)
    assert removed == ids.(Enum.take(rows, 2))
    assert length(next) == 50

    # 50 rows at the limit of a row stay, whatever is active.
    {active, _} = ask([], "b")
    rows = for(_ <- 1..50, do: finished(31_700))
    assert QuestionRules.within_limits?(active ++ rows)
    refute QuestionRules.within_limits?([small | rows])
  end

  test "active and finished rows at every limit fit one frame" do
    row = &%{"q" => String.duplicate("x", &1 - 8)}
    fits? = &TransportLimits.push_frame_fits?("agents:lobby", "operator_questions_snapshot", &1)
    rows = List.duplicate(row.(31_700), 200) ++ List.duplicate(row.(7_925), 200)
    assert fits?.(%{"version" => "0", "questions" => rows})

    refute fits?.(%{
             "version" => "0",
             "questions" => List.duplicate(row.(32_100), 200) ++ Enum.take(rows, -200)
           })
  end

  @order Map.merge(@question, %{
           "order" => true,
           "options" => for(n <- 1..3, do: %{"label" => "L#{n}", "description" => "D"})
         })

  test "a question asks for an order only with options and exactly true" do
    assert {:ok, @order} = QuestionRules.content(@order)

    for bad <- [false, nil, "true", 1] do
      assert {:error, :invalid_payload, ["order"]} =
               QuestionRules.content(%{@order | "order" => bad})
    end

    for raw <- [Map.delete(@order, "options"), %{@order | "options" => [@choice]}] do
      assert {:error, :invalid_payload, ["options"]} = QuestionRules.content(raw)
    end
  end

  test "only what was asked for can be answered" do
    choice = Map.delete(@order, "order")
    all = %{"order" => [3, 1, 2], "knows_order" => true}
    both = Map.merge(all, @answer)

    for {content, good, bad} <- [
          {@order, [all, both, Map.delete(both, "order")],
           [
             %{"option" => 1, "knows_order" => true},
             Map.put(both, "option", 1),
             %{"knows_order" => true}
             | for order <- [
                     [],
                     [1, 2],
                     [1, 2, 2],
                     [1, 2, 3, 3],
                     [0, 1, 2],
                     [1, 2, 7],
                     [1.0, 2, 3],
                     ["1", 2, 3],
                     nil,
                     "123",
                     %{}
                   ] do
                 %{both | "order" => order}
               end
           ]},
          {choice, [%{"option" => 2}, @answer, Map.put(@answer, "knows_order", true)],
           [all, both, Map.put(all, "option", 1), %{@answer | "question_comment" => " "}]},
          {@question, [@answer], [all, both, %{"option" => 1}, %{"order" => []}]}
        ] do
      {rows, id} = ask([], "a", content)

      for params <- good do
        assert {:ok, _, %{"answer" => given}, []} = change(rows, {:answer, id, 1, params}, @now)
        assert given["option"] == params["option"]
        assert given["comment"] == params["question_comment"]
        assert Map.fetch(given, "order") == Map.fetch(params, "order")
      end

      for params <- bad do
        assert {:error, :invalid_answer} = change(rows, {:answer, id, 1, params}, @now)
      end
    end
  end

  test "a client that does not know orders cannot answer such a question" do
    {rows, id} = ask([], "a", @order)

    for params <- [@answer, %{"order" => [1, 2, 3]}, %{"option" => 1}, %{}, %{"knows_order" => 1}] do
      assert {:error, :order_unsupported} = change(rows, {:answer, id, 1, params}, @now)
      assert {:error, :stale_revision} = change(rows, {:answer, id, 2, params}, @now)
    end

    rows = step(rows, {:ask_back, id, 1, "Why?"})
    # A rewrite can drop the order, and take it up again.
    plain = step(rows, {:revise, "a", id, 1, "So", @question})
    knows = Map.put(@answer, "knows_revisions", true)
    assert {:ok, final, row, []} = change(plain, {:answer, id, 2, knows}, @now)
    assert {:error, :question_final, ^row} = change(final, {:answer, id, 2, @answer}, @now)
    again = plain |> step({:ask_back, id, 2, "?"}) |> step({:revise, "a", id, 2, "So", @order})
    assert {:error, :revision_unsupported} = change(again, {:answer, id, 3, @answer}, @now)
    assert {:error, :order_unsupported} = change(again, {:answer, id, 3, knows}, @now)
  end

  test "an ordered answer passes an older connection by, a comment alone does not" do
    {rows, first} = ask([], "a", @order)
    {rows, second} = ask(rows, "a", @order)
    {rows, third} = ask(rows, "a", @order)
    all = %{"order" => [2, 3, 1], "knows_order" => true}
    comment = Map.put(@answer, "knows_order", true)

    rows =
      rows
      |> step({:answer, first, 1, all})
      |> step({:answer, second, 1, Map.merge(all, @answer)})
      |> step({:answer, third, 1, comment})

    assert Enum.map(rows, &QuestionRules.waiting/1) == [:ordered_answer, :ordered_answer, :answer]
    assert {:ok, older, %{"id" => ^third}, []} = change(rows, {:claim, "a"}, @now)
    assert {:ok, ^older, nil, []} = change(older, {:claim, "a"}, @now)

    assert {:ok, next, %{"id" => ^first, "answer" => %{"order" => [2, 3, 1]}}, []} =
             change(older, {:claim, "a", true}, @now)

    assert {:ok, next, %{"id" => ^second}, []} = change(next, {:claim, "a", true}, @now)
    assert {:ok, ^next, nil, []} = change(next, {:claim, "a", true}, @now)
    assert {:ok, _, %{"delivery" => "accepted"}, []} = change(next, {:accepted, "a", first}, @now)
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
    room = %{@room | "room_name" => value}
    assert {:ok, _, full_row, []} = change([], {:ask, id, "a", room, full}, @now)
    assert byte_size(Jason.encode!(full_row)) == 24_000

    assert {:error, :question_too_large} =
             change([], {:ask, id, "a", %{room | "room_name" => value <> "x"}, full}, @now)

    snapshot = %{"version" => "0", "questions" => List.duplicate(full_row, 250)}

    assert TransportLimits.push_frame_fits?(
             "agents:lobby",
             "operator_questions_snapshot",
             snapshot
           )
  end

  defp step(rows, command) do
    assert {:ok, next, row, []} = change(rows, command, @now)
    assert List.last(next) == row
    next
  end

  test "only a pending exchange on this revision can be answered by its agent" do
    {rows, id} = ask([], "a")
    content = Map.put(@question, "options", [@choice, @choice])
    revise = {:revise, "a", id, 1, " A\r\nB ", content}
    assert {:error, :not_asked_back} = change(rows, revise, @now)
    back = {:ask_back, id, 1, " Why? "}
    pending = step(rows, back)
    assert QuestionRules.asked_back?(hd(pending))
    assert {:error, :already_asked_back} = change(pending, back, @now)
    assert {:error, :unknown_question} = change(pending, put_elem(revise, 1, "b"), @now)
    assert {:error, :invalid_payload, _} = change(pending, put_elem(revise, 5, %{}), @now)

    for bad <- [" ", nil, <<1>>, 1] do
      assert {:error, :invalid_payload, ["question_comment"]} =
               change(rows, put_elem(back, 3, bad), @now)

      assert {:error, :invalid_payload, ["question_reply"]} =
               change(pending, put_elem(revise, 4, bad), @now)
    end

    [row] = revised = step(pending, revise)
    refute QuestionRules.asked_back?(row)
    assert row["content"] == content
    assert row["revision"] == 2

    assert [
             %{
               "text" => "Why?",
               "reply" => "A\nB",
               "replied_at" => @now,
               "delivery" => "not_needed"
             }
           ] = row["exchanges"]

    assert {:ok, ^revised, nil, []} = change(revised, {:claim, "a", true}, @now)
    assert {:error, :stale_revision} = change(revised, revise, @now)
    assert {:error, :stale_revision} = change(revised, back, @now)
    again = step(revised, {:ask_back, id, 2, "And?"})
    assert {:error, :stale_revision} = change(again, revise, @now)
    assert {:error, :stale_revision} = change(again, {:answer, id, 1, @answer}, @now)

    for params <- [@answer, %{"option" => 1}] do
      for old <- [params, Map.put(params, "knows_revisions", "true")] do
        assert {:error, :revision_unsupported} = change(again, {:answer, id, 2, old}, @now)
      end

      [final] = step(again, {:answer, id, 2, Map.put(params, "knows_revisions", true)})
      assert {:error, :question_final, ^final} = change([final], {:answer, id, 2, params}, @now)
    end
  end

  test "a decision overtakes only a kept exchange" do
    {rows, id} = ask([], "a")
    pending = step(rows, {:ask_back, id, 1, "Why?"})
    assert {:error, :question_final} = change(pending, {:accepted, "a", id, 1}, @now)

    for {cmd, expected} <- [
          {{:answer, id, 1, @answer}, "not_needed"},
          {{:withdraw, "a", id, 1, "Done"}, "not_needed"},
          {{:close, id}, "impossible"}
        ] do
      [final] = step(pending, cmd)
      assert [%{"delivery" => ^expected, "reply" => nil}] = final["exchanges"]
      refute QuestionRules.asked_back?(final)
      claimed = step(pending, {:claim, "a", true})
      [row] = step(claimed, cmd)
      assert [%{"delivery" => "handed_over"}] = row["exchanges"]
      assert {:ok, _, _, []} = change([row], {:accepted, "a", id, 1}, @now)
    end
  end

  test "two counter-questions are claimed in exchange order, even at the same time" do
    {rows, a} = ask([], "a")
    {rows, b} = ask(rows, "a")
    {:ok, rows, _, []} = change(rows, {:ask_back, b, 1, "B?"}, @now)
    {:ok, rows, _, []} = change(rows, {:ask_back, a, 1, "A?"}, @now)
    assert {:ok, rows, %{"id" => ^b}, []} = change(rows, {:claim, "a", true}, @now)
    assert {:ok, _, %{"id" => ^a}, []} = change(rows, {:claim, "a", true}, @now)
  end

  test "the exchange keeps the time of each event independently" do
    {rows, id} = ask([], "a")
    {:ok, pending, row, []} = change(rows, {:ask_back, id, 1, "Why?"}, "asked")
    [entry] = row["exchanges"]
    assert %{"at" => "asked", "delivery_at" => "asked", "replied_at" => nil} = entry

    {:ok, claimed, row, []} = change(pending, {:claim, "a", true}, "claimed")
    handed = %{entry | "delivery" => "handed_over", "delivery_at" => "claimed"}
    assert row["exchanges"] == [handed]
    {:ok, accepted, row, []} = change(claimed, {:accepted, "a", id, 1}, "accepted")
    received = %{handed | "delivery" => "accepted", "delivery_at" => "accepted"}
    assert row["exchanges"] == [received]

    {:ok, _, row, []} = change(accepted, {:revise, "a", id, 1, "OK", @question}, "revised")
    assert row["exchanges"] == [%{received | "reply" => "OK", "replied_at" => "revised"}]
    {:ok, _, row, []} = change(pending, {:withdraw, "a", id, 1, "Done"}, "cancelled")

    assert row["exchanges"] == [
             %{entry | "delivery" => "not_needed", "delivery_at" => "cancelled"}
           ]
  end

  test "claim in input order, skipping exchanges for an older connection" do
    {rows, first} = ask([], "a")
    {rows, second} = ask(rows, "a")
    rows = rows |> step({:ask_back, second, 1, "?"}) |> answer(first)
    assert {:ok, ^rows, nil, []} = change(rows, {:claim, "b", true}, @now)
    assert {:ok, older, %{"id" => ^first}, []} = change(rows, {:claim, "a"}, @now)
    assert {:ok, ^older, nil, []} = change(older, {:claim, "a"}, @now)
    assert {:ok, next, %{"id" => ^second}, []} = change(rows, {:claim, "a", true}, @now)
    assert {:ok, _, %{"id" => ^first}, []} = change(next, {:claim, "a", true}, @now)
  end

  test "three outstanding reports with one id affect only the named input, in place" do
    {rows, id} = ask([], "a")

    rows =
      rows
      |> step({:ask_back, id, 1, "First?"})
      |> step({:claim, "a", true})
      |> step({:revise, "a", id, 1, "One", @question})
      |> step({:ask_back, id, 2, "Second?"})
      |> step({:claim, "a", true})
      |> step({:answer, id, 2, Map.put(@answer, "knows_revisions", true)})
      |> step({:claim, "a", true})

    {[row, other], _} = ask(rows, "a")

    for bad <- [nil, 0, -1, 3, 9, 1.0] do
      assert {:error, :invalid_payload, ["revision"]} =
               change(rows, {:accepted, "a", id, bad}, @now)
    end

    Enum.reduce([1, 2, :answer], row, fn target, before ->
      cmd = {:accepted, "a", id, target}
      path = if target == :answer, do: [], else: ["exchanges", Access.at!(target - 1)]

      expected =
        before
        |> put_in(path ++ ["delivery"], "accepted")
        |> put_in(path ++ ["delivery_at"], "later")

      assert {:ok, next, ^expected, []} = change([before, other], cmd, "later")
      assert next == [expected, other]
      assert {:ok, ^next, ^expected, []} = change(next, cmd, "again")
      assert {:ok, ^next, nil, []} = change(next, {:claim, "a", true}, @now)
      expected
    end)
  end

  test "delivery table admits only the matching undelivered state" do
    for state <- ~w(open answered withdrawn closed),
        reply <- [nil, "ok"],
        delivery <- ~w(kept not_needed impossible handed_over accepted bogus) do
      expected =
        case {state, reply} do
          {"closed", nil} -> "impossible"
          {"open", nil} -> "kept"
          _ -> "not_needed"
        end

      entry = %{"delivery" => delivery, "reply" => reply}

      assert QuestionRules.valid_delivery?(state, entry) ==
               delivery in ["handed_over", "accepted", expected]
    end
  end

  test "the first exchange reserves three rounds and the longest answer through handover" do
    agent = String.duplicate("a", 256)
    id = Rooms.new_id()
    text = "日\n\"\\"

    fill = fn term, size ->
      text <> String.duplicate("x", size - byte_size(Jason.encode!(term)))
    end

    options = List.duplicate(@choice, 6)
    content = Map.merge(@question, %{"background" => text, "options" => options, "order" => true})
    full = %{content | "background" => fill.(content, 15_000)}
    value = fill.(text, 1_500)

    params = %{
      "question_comment" => fill.(text, 5_000),
      "knows_revisions" => true,
      "knows_order" => true,
      "order" => [6, 5, 4, 3, 2, 1]
    }

    answer = Map.put(@answer, "knows_order", true)
    back = {:ask_back, id, 1, value}
    claim = {:claim, agent, true}

    slashes = String.duplicate("\\", 256)
    link = %{"matter" => %{"id" => Rooms.new_id(), "title" => slashes}}

    # Every name that can be entered fits, then the last byte of the reserve.
    for {name, link, expected} <- [
          {slashes, link, 31_291},
          {String.duplicate("a", 893), link, 31_672},
          {String.duplicate("a", 1_471), %{}, 31_672}
        ] do
      room = Map.merge(%{"room_id" => Rooms.new_id(), "room_name" => name}, link)
      rows = step([], {:ask, id, agent, room, full})
      assert {:error, :question_too_large} = change(rows, put_elem(back, 3, value <> "x"), @now)

      revised =
        Enum.reduce(1..3, rows, fn rev, acc ->
          pending = step(acc, put_elem(back, 2, rev))
          assert {:error, :already_asked_back} = change(pending, put_elem(back, 2, rev), @now)
          revise = {:revise, agent, id, rev, value, full}

          assert {:error, :question_too_large} =
                   change(pending, put_elem(revise, 4, value <> "x"), @now)

          pending |> step(claim) |> step(revise)
        end)

      assert {:error, :ask_back_limit} = change(revised, put_elem(back, 2, 4), @now)
      [row] = revised |> step({:answer, id, 4, params}) |> step(claim)
      assert byte_size(Jason.encode!(row)) == expected
      snapshot = %{"version" => "0", "questions" => List.duplicate(row, 250)}

      assert TransportLimits.push_frame_fits?(
               "agents:lobby",
               "operator_questions_snapshot",
               snapshot
             )

      assert {:ok, _, %{"delivery" => "accepted"}, []} =
               change([row], {:accepted, agent, id}, @now)
    end

    for {n, link} <- [{894, link}, {1_472, %{}}, {2_000, %{}}, {8_400, %{}}] do
      room =
        Map.merge(%{"room_id" => Rooms.new_id(), "room_name" => String.duplicate("a", n)}, link)

      rows = step([], {:ask, id, agent, room, full})
      assert {:error, :ask_back_unsupported} = change(rows, back, @now)

      if n == 8_400 do
        assert {:error, :question_too_large} = change(rows, {:answer, id, 1, answer}, @now)
      else
        rows |> step({:answer, id, 1, params}) |> step(claim)
      end
    end
  end
end
