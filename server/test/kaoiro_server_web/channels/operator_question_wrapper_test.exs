defmodule KaoiroServerWeb.OperatorQuestionWrapperTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog

  alias KaoiroServer.{
    AgentStates,
    InterAgentReplyBasis,
    DeliveryStates,
    Matters,
    OperatorQuestions,
    Rooms,
    TestTimeouts,
    TokenDenylist
  }

  alias KaoiroServerWeb.{WrapperChannel, WrapperSocket}

  @agent "questions.one"
  @waiting "operator_question_waiting"
  @commands ~w(ask withdraw read claim accepted revise)
  @marker "ExampleQuestionText"
  @content %{
    "decision" => @marker,
    "background" => @marker,
    "recommendation" => @marker,
    "waiting" => false,
    "meanwhile" => @marker,
    "needed_by" => @marker,
    "cost_of_change" => @marker,
    "options" => List.duplicate(%{"label" => @marker, "description" => @marker}, 2)
  }

  defp wrapper(id \\ @agent, version \\ "v1", exchanges \\ nil) do
    params = %{
      "persona_id" => "default",
      "inter_agent_delivery_ack" => "dispatch-v1",
      "delivery_resync" => "skip-v1",
      "delivery_generation" => id
    }

    params = if version, do: Map.put(params, "operator_questions", version), else: params

    params =
      if exchanges, do: Map.put(params, "operator_question_exchanges", exchanges), else: params

    {:ok, caps, s} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(WrapperChannel, "wrapper:" <> id, params)

    if version == "v1" and exchanges == "v1" do
      assert caps["operator_question_exchanges"] == "v1"
    else
      refute Map.has_key?(caps, "operator_question_exchanges")
    end

    if version == "v1" do
      assert caps["operator_questions"] == "v1"
    else
      refute Map.has_key?(caps, "operator_questions")
    end

    s
  end

  defp waiting do
    assert_push @waiting, payload, TestTimeouts.durable_reply()
    assert payload == %{"version" => "0"}
  end

  defp request(s, action, payload) do
    push(s, "operator_question_" <> action, Map.put_new(payload, "version", "0"))
  end

  defp ok(s, action, payload \\ %{}) do
    ref = request(s, action, payload)
    assert_reply ref, :ok, %{"version" => "0"} = reply, TestTimeouts.durable_reply()
    Map.delete(reply, "version")
  end

  defp error(s, action, payload, reason) do
    ref = request(s, action, payload)

    assert_reply ref,
                 :error,
                 %{version: "0", reason: ^reason} = reply,
                 TestTimeouts.durable_reply()

    reply
  end

  defp ask(s) do
    reply = ok(s, "ask", %{"question_content" => @content})
    assert %{"question_id" => id, "revision" => 1} = reply
    assert map_size(reply) == 2
    id
  end

  defp answer(id) do
    {:ok, _} = OperatorQuestions.answer(id, 1, %{"question_comment" => @marker})
  end

  test "join only hints at answers kept for this agent, including offline saves" do
    Process.flag(:trap_exit, true)
    s = wrapper()
    id = ask(s)
    # The ask passed through the owner after the cast. Drain its earlier messages.
    :sys.get_state(s.channel_pid)
    refute_push @waiting, _, 0
    close(s)
    answer(id)
    other = wrapper("questions.two")
    assert ok(other, "read") == %{"questions" => []}
    :sys.get_state(other.channel_pid)
    refute_push @waiting, _, 0
    joined = wrapper()
    waiting()
    assert %{"question" => %{"id" => ^id}} = ok(joined, "claim")
    close(joined)
    again = wrapper()
    assert %{"question" => nil} = ok(again, "claim")
    :sys.get_state(again.channel_pid)
    refute_push @waiting, _, 0
    answer(ask(again))
    waiting()
  end

  test "only v1 joins can request or receive notices" do
    for v <- [nil, "v2", true] do
      s = wrapper("questions.#{to_string(v)}x", v)
      send(s.channel_pid, {:operator_question_waiting, s.assigns.agent_id, :answer})
      for action <- @commands, do: error(s, action, %{}, "questions_unavailable")
      refute_push @waiting, _, 0
    end
  end

  test "a notice has no body, reading does not claim, and a claim is never repeated" do
    s = wrapper()
    assert ok(s, "claim") == %{"question" => nil}
    {:ok, _} = Rooms.nominate("lobby", "offline.choice")
    id = ask(s)
    key = %{"question_id" => id}
    answer(id)
    waiting()
    assert %{"questions" => [summary]} = ok(s, "read")
    assert summary["decision"] == @marker
    assert summary["delivery"] == "kept"
    refute Map.has_key?(summary, "answer")
    refute Map.has_key?(summary, "content")
    assert %{"questions" => [kept]} = ok(s, "read", key)
    refute Jason.encode!(kept) =~ "offline.choice"
    assert kept["answer"]["comment"] == @marker
    assert kept["delivery"] == "kept"

    assert %{question: ^kept} =
             error(
               s,
               "withdraw",
               Map.merge(key, %{"revision" => 1, "question_reason" => "Done"}),
               "question_final"
             )

    error(s, "accepted", key, "question_final")
    assert %{"question" => %{"id" => ^id, "delivery" => "handed_over"}} = ok(s, "claim")
    assert ok(s, "claim") == %{"question" => nil}
    assert ok(s, "accepted", key) == %{}
    assert ok(s, "accepted", key) == %{}
    assert %{"questions" => [%{"delivery" => "accepted"}]} = ok(s, "read", key)
  end

  test "only the asking agent can read, withdraw, claim or confirm" do
    s = wrapper()
    other = wrapper("questions.two")
    id = ask(s)
    key = %{"question_id" => id}
    params = Map.merge(key, %{"revision" => 1, "question_reason" => "Done"})
    assert ok(other, "read") == %{"questions" => []}
    for action <- ["read", "accepted"], do: error(other, action, key, "unknown_question")
    error(other, "withdraw", params, "unknown_question")
    error(s, "withdraw", %{params | "revision" => 2}, "stale_revision")

    assert %{"question" => %{"state" => "withdrawn", "withdraw_reason" => "Done"}} =
             ok(s, "withdraw", params)

    answer(ask(s))
    waiting()
    assert ok(other, "claim") == %{"question" => nil}
    refute_push @waiting, _, 0
  end

  test "a new owner announces kept rows after a restart and a fresh join can claim" do
    Process.flag(:trap_exit, true)
    s = wrapper()
    id = ask(s)
    answer(id)
    waiting()
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, OperatorQuestions)
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, OperatorQuestions)
    waiting()
    close(s)
    joined = wrapper()
    waiting()
    assert %{"question" => %{"id" => ^id}} = ok(joined, "claim")
  end

  for cause <- [:takeover, :revoke] do
    test "all requests reject a binding lost to #{cause}" do
      s = modern()
      id = ask(s)
      answer(id)
      waiting()

      reason =
        case unquote(cause) do
          :takeover ->
            DeliveryStates.bind_resync(@agent, @agent, self())
            "agent_leaving"

          :revoke ->
            :ok = TokenDenylist.revoke(@agent)
            "agent_revoked"
        end

      key = %{"question_id" => id}
      error(s, "read", %{}, reason)
      error(s, "ask", %{"question_content" => @content}, reason)
      error(s, "claim", %{}, reason)

      error(
        s,
        "withdraw",
        Map.merge(key, %{"revision" => 1, "question_reason" => "Done"}),
        reason
      )

      error(s, "accepted", key, reason)
      error(s, "revise", revision(id), reason)
      error(s, "accepted", Map.put(key, "revision", 1), reason)
    end
  end

  test "invalid requests name bad fields without choosing an agent or claiming" do
    s = modern()

    for action <- @commands do
      assert_reply push(s, "operator_question_" <> action, []), :error, %{
        reason: "invalid_payload"
      }

      error(s, action, %{"agent_id" => "another"}, "invalid_payload")
    end

    assert %{fields: ~w(question_id question_reason revision)} =
             error(s, "withdraw", %{}, "invalid_payload")

    error(s, "read", %{"question_id" => nil}, "invalid_payload")
    extra = Map.new(1..100, &{"field#{&1}", 1}) |> Map.put(String.duplicate("x", 5000), nil)
    assert %{fields: ["unknown_field"]} = error(s, "claim", extra, "invalid_payload")
    content = Map.merge(@content, extra) |> Map.delete("background")

    assert %{fields: ["background", "unknown_field"]} =
             error(s, "ask", %{"question_content" => content}, "invalid_payload")

    assert %{fields: ~w(background decision)} =
             error(
               s,
               "ask",
               %{"question_content" => %{@content | "background" => nil, "decision" => ""}},
               "invalid_payload"
             )

    answer(ask(s))
    error(s, "claim", %{"question_id" => Rooms.new_id()}, "invalid_payload")
    assert %{"question" => %{"delivery" => "handed_over"}} = ok(s, "claim")
  end

  test "debug shows ordinary user text but filters accepted and refused question arguments" do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    s = wrapper()

    envelope = %{
      "version" => "0",
      "agent_id" => @agent,
      "persona" => %{"id" => "default", "name" => "Default", "sprite_set" => "default"},
      "ts" => "2026-12-27T00:00:00Z",
      "type" => "log",
      "state" => "thinking",
      "payload" => %{"kind" => "user", "text" => @marker},
      "ext" => %{}
    }

    assert capture_log(fn -> assert_reply push(s, "envelope", envelope), :ok end) =~ @marker

    log =
      capture_log(fn ->
        id = ask(s)
        params = %{"question_id" => id, "revision" => 1, "question_reason" => @marker}
        ok(s, "withdraw", params)
        error(s, "withdraw", params, "question_final")

        error(
          s,
          "ask",
          %{"question_content" => %{@content | "waiting" => nil}},
          "invalid_payload"
        )
      end)

    assert log =~ "operator_question_ask"
    assert log =~ "operator_question_withdraw"
    refute log =~ @marker
  end

  defp modern, do: wrapper(@agent, "v1", "v1")

  defp revision(id) do
    %{
      "question_id" => id,
      "revision" => 1,
      "question_reply" => "PrivateReply",
      "question_content" => %{@content | "decision" => "Changed?"}
    }
  end

  defp restart(module) do
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, module)
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, module)
  end

  defp no_notice(s) do
    ok(s, "read")
    :sys.get_state(s.channel_pid)
    refute_push @waiting, _, 0
  end

  test "asking back checks both declarations and follows the live connection" do
    Process.flag(:trap_exit, true)
    old = wrapper(@agent, "v1", "v2")
    id = ask(old)
    error(old, "revise", revision(id), "questions_unavailable")
    error(old, "accepted", %{"question_id" => id, "revision" => 1}, "invalid_payload")
    assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(id, 1, "Why?")
    restart(OperatorQuestions)
    assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(id, 1, "Why?")
    close(old)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "Why?")
    new = modern()
    waiting()
    second = ask(new)
    assert {:ok, _} = OperatorQuestions.ask_back(second, 1, "Why?")
    waiting()
    third = ask(new)
    close(new)
    wrapper(@agent, nil, "v1")
    assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(third, 1, "Why?")
  end

  test "a legacy rejoin cannot confirm a handover from a supporting connection" do
    Process.flag(:trap_exit, true)
    s = modern()
    id = ask(s)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "Why?")
    waiting()
    assert %{"question" => handed} = ok(s, "claim")
    close(s)

    old = wrapper()
    report = %{"question_id" => id, "revision" => 1}
    error(old, "accepted", report, "invalid_payload")
    assert %{"questions" => [^handed]} = ok(old, "read", %{"question_id" => id})
    close(old)
    assert ok(modern(), "accepted", report) == %{}
  end

  test "an unknown declaration after the first report refuses an exchange" do
    old = wrapper()
    id = ask(old)

    report = %{
      "version" => "0",
      "agent_id" => @agent,
      "persona" => %{"id" => "default", "name" => "Default", "sprite_set" => "default"},
      "ts" => "2026-12-28T00:00:00Z",
      "type" => "state_change",
      "state" => "idle",
      "payload" => %{},
      "ext" => %{}
    }

    assert_reply push(old, "envelope", report), :ok
    assert AgentStates.connected?(@agent)
    restart(InterAgentReplyBasis)
    assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(id, 1, "?")
    no_notice(old)
  end

  for outcome <- [:answer, :rejoin] do
    test "a wrong early notice cannot give the old wrapper an exchange before #{outcome}" do
      Process.flag(:trap_exit, true)
      old = wrapper()
      id = ask(old)
      # No state report yet. The registry restart hides the old join.
      refute AgentStates.connected?(@agent)
      restart(InterAgentReplyBasis)
      assert {:ok, pending} = OperatorQuestions.ask_back(id, 1, "Why?")
      no_notice(old)
      assert ok(old, "claim") == %{"question" => nil}
      assert hd(pending["exchanges"])["delivery"] == "kept"
      assert %{"questions" => [^pending]} = ok(old, "read", %{"question_id" => id})

      case unquote(outcome) do
        :answer ->
          answer(id)
          waiting()
          assert %{"question" => %{"id" => ^id, "state" => "answered"}} = ok(old, "claim")
          assert ok(old, "claim") == %{"question" => nil}

        :rejoin ->
          close(old)
          new = modern()
          waiting()
          assert %{"question" => %{"id" => ^id, "state" => "open"}} = ok(new, "claim")
          assert ok(new, "claim") == %{"question" => nil}
      end
    end
  end

  test "restart notifies once per supported kind even when an exchange comes first" do
    Process.flag(:trap_exit, true)

    for support <- [false, true] do
      s = modern()
      first = ask(s)
      second = ask(s)
      assert {:ok, _} = OperatorQuestions.ask_back(first, 1, "Why?")
      waiting()
      answer(second)
      waiting()
      third = ask(s)
      answer(third)
      waiting()
      close(s)
      joined = if support, do: modern(), else: wrapper()
      waiting()
      if support, do: waiting()
      no_notice(joined)
      restart(OperatorQuestions)
      waiting()
      if support, do: waiting()
      no_notice(joined)
      if support, do: assert(%{"question" => %{"id" => ^first}} = ok(joined, "claim"))
      assert %{"question" => %{"id" => ^second}} = ok(joined, "claim")
      assert %{"question" => %{"id" => ^third}} = ok(joined, "claim")
      assert ok(joined, "claim") == %{"question" => nil}

      unless support do
        answer(first)
        waiting()
        assert %{"question" => %{"id" => ^first}} = ok(joined, "claim")
      end

      close(joined)
    end
  end

  test "three lost acceptance replies can be repeated separately after rejoining" do
    Process.flag(:trap_exit, true)
    s = modern()
    id = ask(s)
    key = %{"question_id" => id}
    command = revision(id)

    for field <- Map.keys(command) do
      assert %{fields: [^field]} =
               error(s, "revise", Map.delete(command, field), "invalid_payload")
    end

    log =
      capture_log(fn ->
        error(s, "revise", Map.put(command, "version", "99"), "not_asked_back")
      end)

    assert log =~ "operator_question_revise: wrapper declared protocol version"
    error(s, "revise", command, "not_asked_back")
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "First?")
    waiting()
    other = wrapper("other.agent", "v1", "v1")
    error(other, "revise", command, "unknown_question")
    assert %{"question" => %{"id" => ^id}} = ok(s, "claim")
    assert ok(s, "revise", command) == Map.put(key, "revision", 2)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 2, "Second?")
    waiting()
    error(s, "revise", command, "stale_revision")
    assert %{"questions" => [%{"revision" => 2, "asked_back" => true}]} = ok(s, "read")
    assert %{"question" => %{"id" => ^id}} = ok(s, "claim")

    assert {:ok, final} =
             OperatorQuestions.answer(id, 2, %{"option" => 1, "knows_revisions" => true})

    waiting()

    assert %{question: ^final} =
             error(s, "revise", %{command | "revision" => 2}, "question_final")

    assert %{"question" => %{"id" => ^id}} = ok(s, "claim")

    for n <- [nil, 0, -1, 3, 9, 1.0] do
      error(s, "accepted", Map.put(key, "revision", n), "invalid_payload")
    end

    reports = [Map.put(key, "revision", 1), Map.put(key, "revision", 2), key]
    error(other, "accepted", hd(reports), "unknown_question")

    read = fn socket ->
      %{"questions" => [row]} = ok(socket, "read", key)
      row
    end

    deliveries = fn row -> Enum.map(row["exchanges"] ++ [row], & &1["delivery"]) end
    assert deliveries.(read.(s)) == List.duplicate("handed_over", 3)

    for {report, count} <- Enum.with_index(reports, 1) do
      request(s, "accepted", report)

      assert deliveries.(read.(s)) ==
               List.duplicate("accepted", count) ++ List.duplicate("handed_over", 3 - count)
    end

    before = read.(s)
    close(s)
    joined = modern()

    for report <- reports do
      assert ok(joined, "accepted", report) == %{}
      assert read.(joined) == before
    end

    assert ok(joined, "claim") == %{"question" => nil}
  end

  test "no reply to an agent names the matter, the lobby row does" do
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions")
    open = %{"room_id" => "lobby", "title" => "SecretMatter"}
    {:ok, _} = Matters.request("open_matter", open)
    s = modern()
    id = ask(s)
    key = %{"question_id" => id}

    assert_receive {:operator_question_changed, %{"question" => %{"matter" => shown}}},
                   TestTimeouts.store_step()

    assert shown["title"] == "SecretMatter"

    replies = [ok(s, "read"), ok(s, "read", key)]
    {:ok, _} = OperatorQuestions.ask_back(id, 1, "Why?")
    replies = [ok(s, "claim"), ok(s, "claim") | replies]
    assert {:ok, %{"matter" => ^shown}} = OperatorQuestions.answer(id, 1, %{"option" => 1})
    withdraw = %{"revision" => 1, "question_reason" => "Done"}
    refused = error(s, "withdraw", Map.merge(key, withdraw), "question_final")
    rewrite = error(s, "revise", revision(id), "question_final")
    other = %{"question_id" => ask(s)}
    withdrawn = ok(s, "withdraw", Map.merge(other, withdraw))
    replies = [ok(s, "claim"), refused, rewrite, withdrawn, ok(s, "accepted", key) | replies]

    for reply <- replies do
      text = inspect(reply, limit: :infinity)
      refute text =~ "SecretMatter"
      refute text =~ "matter"
    end

    assert %{question: %{"id" => ^id}} = refused
    assert %{question: %{"id" => ^id}} = rewrite
    assert %{"question" => %{"state" => "withdrawn"}} = withdrawn

    extra = %{"question_content" => @content, "matter" => nil}
    assert %{fields: ["unknown_field"]} = error(s, "ask", extra, "invalid_payload")
    extra = %{"question_content" => Map.put(@content, "room_id", "lobby")}
    assert %{fields: ["unknown_field"]} = error(s, "ask", extra, "invalid_payload")
  end

  test "only a connection with support can ask for an order or gets one" do
    Process.flag(:trap_exit, true)
    content = Map.put(@content, "order", true)
    s = modern()
    assert %{"question_id" => id} = ok(s, "ask", %{"question_content" => content})

    assert %{fields: ["order"]} =
             error(
               s,
               "ask",
               %{"question_content" => %{content | "order" => false}},
               "invalid_payload"
             )

    close(s)
    old = wrapper()
    error(old, "ask", %{"question_content" => content}, "questions_unavailable")
    {:ok, _} = OperatorQuestions.answer(id, 1, %{"order" => [2, 1], "knows_order" => true})
    no_notice(old)
    assert ok(old, "claim") == %{"question" => nil}
    restart(OperatorQuestions)
    no_notice(old)
    answer(ask(old))
    waiting()
    assert %{"question" => %{"answer" => %{"comment" => @marker}}} = ok(old, "claim")
    close(old)
    old = wrapper()
    no_notice(old)
    close(old)

    s = modern()
    waiting()
    assert %{"question" => %{"id" => ^id, "answer" => %{"order" => [2, 1]}}} = ok(s, "claim")
    assert ok(s, "claim") == %{"question" => nil}
    assert ok(s, "accepted", %{"question_id" => id}) == %{}
  end

  test "questions of one connection are looked up one after the other" do
    s = modern()
    matters = Process.whereis(Matters)
    :sys.suspend(matters)

    refs =
      try do
        for _ <- 1..2, do: request(s, "ask", %{"question_content" => @content})
      after
        # Both wait in the same channel process, so only one lookup is out.
        wait = fn wait, n ->
          {:messages, all} = Process.info(matters, :messages)
          found = for {:"$gen_call", {from, _}, {:open_in, _}} <- all, do: from
          if found == [] and n > 0, do: Process.sleep(1) && wait.(wait, n - 1), else: found
        end

        assert wait.(wait, 1_000) == [s.channel_pid]
        :sys.resume(matters)
      end

    for ref <- refs, do: assert_reply(ref, :ok, _, TestTimeouts.durable_reply())
  end

  test "debug hides the reply on both a successful and a refused revision" do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    s = modern()
    id = ask(s)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "Why?")

    for action <- [:ok, :stale] do
      log =
        capture_log(fn ->
          case action do
            :ok -> ok(s, "revise", revision(id))
            :stale -> error(s, "revise", revision(id), "stale_revision")
          end
        end)

      assert log =~ "operator_question_revise"
      assert log =~ id
      refute log =~ "PrivateReply"
      refute log =~ @marker
    end
  end
end
