defmodule KaoiroServerWeb.OperatorQuestionClientTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog

  alias KaoiroServer.{DeliveryStates, OperatorQuestions, Rooms, TestTimeouts}
  alias KaoiroServerWeb.ClientSocket

  @event "answer_operator_question"
  @back "ask_back_operator_question"
  @snapshot "operator_questions_snapshot"
  @changed "operator_question_changed"
  @agent "test.questions"
  @content %{
    "decision" => "Go?",
    "background" => "Why",
    "recommendation" => "Yes",
    "waiting" => true,
    "meanwhile" => "Paused",
    "options" => [
      %{"label" => "Yes", "description" => "Go"},
      %{"label" => "No", "description" => "Stay"}
    ]
  }

  setup do
    Process.flag(:trap_exit, true)
    old = Application.get_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "op:operator,admin:admin,view:viewer")
    on_exit(fn -> Application.put_env(:kaoiro_server, :client_tokens, old) end)
    {_, token} = DeliveryStates.bind_resync(@agent, "gen", self())
    %{binding: {@agent, "gen", {self(), token}, DeliveryStates.incarnation(@agent)}}
  end

  defp client(token) do
    {:ok, socket} = connect(ClientSocket, %{"token" => token})
    {:ok, caps, joined} = join(socket, "agents:lobby", %{})

    if token == "view",
      do: refute(Map.has_key?(caps, :operator_questions)),
      else: assert(caps.operator_questions == "v1")

    if token == "view",
      do: refute(Map.has_key?(caps, :operator_question_exchanges)),
      else: assert(caps.operator_question_exchanges == "v1")

    joined
  end

  defp ask(binding) do
    {:ok, row} = OperatorQuestions.agent(binding, {:ask, @content})
    row
  end

  defp answer(socket, id, fields) do
    push(
      socket,
      @event,
      Map.merge(%{"version" => "0", "question_id" => id, "revision" => 1}, fields)
    )
  end

  defp back(s, id, extra \\ %{}) do
    fields = %{
      "version" => "0",
      "question_id" => id,
      "revision" => 1,
      "question_comment" => "HiddenCounter"
    }

    push(s, @back, Map.merge(fields, extra))
  end

  defp snapshot(rows) do
    assert_push @snapshot, %{"version" => "0", "questions" => ^rows}, TestTimeouts.durable_reply()
  end

  for role <- ["op", "admin"] do
    test "#{role} sees ordered changes and a retry returns only the first answer", %{binding: b} do
      s = client(unquote(role))
      snapshot([])
      %{"id" => id} = row = ask(b)
      assert_push @changed, %{"version" => "0", "question" => ^row, "removed" => []}

      for {fields, reason} <- [
            {%{"revision" => 2}, "stale_revision"},
            {%{"question_id" => Rooms.new_id()}, "unknown_question"},
            {%{"option" => 3}, "invalid_answer"},
            {%{"option" => 1, "extra" => true}, "invalid_payload"},
            {%{"question_comment" => String.duplicate("x", 5000)}, "question_too_large"}
          ] do
        assert_reply answer(s, id, fields), :error, %{reason: ^reason}
      end

      assert_reply answer(s, id, %{"option" => 2, "question_comment" => "Later"}),
                   :ok,
                   %{"version" => "0", "question" => kept},
                   TestTimeouts.durable_reply()

      assert kept["delivery"] == "kept"
      assert %{"option" => 2, "comment" => "Later"} = kept["answer"]
      assert_push @changed, %{"question" => ^kept}

      assert_reply answer(s, id, %{"option" => 1}), :error, %{
        reason: "question_final",
        question: ^kept
      }

      close(s)
      client(unquote(role))
      snapshot([kept])
      refute_push @changed, _, 0
    end
  end

  for token <- ["view", "op"] do
    test "#{token} with viewer rights gets no updates or answer data", %{binding: b} do
      s = client(unquote(token))
      if unquote(token) == "op", do: snapshot([])
      Application.put_env(:kaoiro_server, :client_tokens, "op:viewer,view:viewer")
      row = ask(b)
      send(s.channel_pid, {:operator_questions_snapshot, %{"questions" => [row]}})

      send(s.channel_pid, {:operator_question_changed, %{"question" => row, "removed" => []}})

      assert_reply back(s, row["id"]), :error, %{reason: "forbidden"}
      assert_reply answer(s, row["id"], %{"option" => 1}), :error, %{reason: "forbidden"}
      refute_push @snapshot, _, 0
      refute_push @changed, _, 0
      assert {:ok, [^row]} = OperatorQuestions.agent(b, {:read, row["id"]})
    end
  end

  test "a demotion during the save also gates the reply", %{binding: b} do
    row = ask(b)
    s = client("op")
    snapshot([row])
    pid = Process.whereis(OperatorQuestions)
    :sys.suspend(pid)

    ref =
      try do
        ref = answer(s, row["id"], %{"option" => 1})
        pending(pid, 1000)
        Application.put_env(:kaoiro_server, :client_tokens, "op:viewer")
        ref
      after
        :sys.resume(pid)
      end

    assert_reply ref, :error, %{reason: "forbidden"}, TestTimeouts.durable_reply()
    :sys.get_state(s.channel_pid)
    refute_push @changed, _, 0
    assert {:ok, [%{"state" => "answered"}]} = OperatorQuestions.agent(b, {:read, row["id"]})
  end

  defp pending(_, 0), do: flunk("no pending answer")

  defp pending(pid, n) do
    {:messages, messages} = Process.info(pid, :messages)

    unless Enum.any?(messages, &match?({:"$gen_call", _, {:answer, _, _, _}}, &1)) do
      Process.sleep(1)
      pending(pid, n - 1)
    end
  end

  test "unavailable snapshot replaces all rows on owner restart" do
    s = client("admin")
    snapshot([])
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, OperatorQuestions)
    File.write!(Application.fetch_env!(:kaoiro_server, :operator_questions_path), "bad")
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, OperatorQuestions)

    assert_push @snapshot,
                %{"version" => "0", "unavailable" => true},
                TestTimeouts.durable_reply()

    assert_reply answer(s, Rooms.new_id(), %{"option" => 1}), :error, %{
      reason: "questions_unavailable"
    }
  end

  test "channel parameters hide accepted and refused text at debug level", %{binding: b} do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    s = client("op")
    snapshot([])
    row = ask(b)

    log =
      capture_log(fn ->
        ref = answer(s, row["id"], %{"question_comment" => "HiddenAnswer"})
        assert_reply ref, :ok, _, TestTimeouts.durable_reply()

        ref =
          answer(s, nil, %{
            "probe" => "VisibleMarker",
            "revision" => nil,
            "question_content" => %{"decision" => "HiddenDecision"},
            "question_comment" => "HiddenRetry",
            "question_reason" => "HiddenReason"
          })

        assert_reply ref, :error, %{
          reason: "invalid_payload",
          fields: ~w(probe question_content question_id question_reason revision)
        }
      end)

    assert log =~ "VisibleMarker"
    refute log =~ "Hidden"
  end

  test "an old client cannot confirm a stale draft against new options or text", %{binding: b} do
    s = client("op")
    snapshot([])
    %{"id" => id} = ask(b)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "Why?")
    content = %{@content | "options" => Enum.reverse(@content["options"])}
    assert {:ok, revised} = OperatorQuestions.agent(b, {:revise, id, 1, "Details", content})
    for _ <- 1..3, do: assert_push(@changed, _, TestTimeouts.durable_reply())

    for draft <- [%{"option" => 1}, %{"question_comment" => "old text"}] do
      assert_reply answer(s, id, Map.put(draft, "revision", 2)),
                   :error,
                   %{reason: "revision_unsupported"},
                   TestTimeouts.durable_reply()
    end

    assert {:ok, [^revised]} = OperatorQuestions.agent(b, {:read, id})
    refute_push @changed, _, 0
  end

  for role <- ["op", "admin"] do
    test "#{role} can ask back and still decide or wait for a rewrite", %{binding: b} do
      %{"id" => id} = row = ask(b)
      s = client(unquote(role))
      snapshot([row])

      assert_reply back(s, id),
                   :ok,
                   %{"version" => "0", "question" => pending},
                   TestTimeouts.durable_reply()

      assert pending["state"] == "open"
      assert [%{"text" => "HiddenCounter", "delivery" => "kept"}] = pending["exchanges"]
      assert_push @changed, %{"question" => ^pending}
      assert_reply back(s, id), :error, %{reason: "already_asked_back"}

      assert_reply answer(s, id, %{"option" => 1}),
                   :ok,
                   %{"question" => final},
                   TestTimeouts.durable_reply()

      assert hd(final["exchanges"])["delivery"] == "not_needed"
      assert_reply back(s, id), :error, %{reason: "question_final", question: ^final}

      %{"id" => another} = ask(b)

      for n <- 1..3 do
        assert_reply back(s, another, %{"revision" => n}), :ok, _, TestTimeouts.durable_reply()
        assert {:ok, _} = OperatorQuestions.agent(b, {:revise, another, n, "OK", @content})
      end

      assert_reply back(s, another), :error, %{reason: "stale_revision"}
      assert_reply back(s, another, %{"revision" => 4}), :error, %{reason: "ask_back_limit"}

      assert_reply answer(s, another, %{"revision" => 4, "option" => 2, "knows_revisions" => true}),
                   :ok,
                   %{"question" => %{"answer" => %{"option" => 2}}},
                   TestTimeouts.durable_reply()
    end
  end

  test "only the exact acknowledgment is accepted and the exchange has its own fields", %{
    binding: b
  } do
    %{"id" => id} = row = ask(b)
    s = client("op")
    snapshot([row])

    for value <- [false, "true", 1, nil] do
      assert_reply answer(s, id, %{"knows_revisions" => value, "option" => 1}), :error, %{
        reason: "invalid_payload",
        fields: ["knows_revisions"]
      }
    end

    for extra <- [
          %{"question_comment" => nil},
          %{"question_comment" => " "},
          %{"option" => 1},
          %{"revision" => 1.0},
          %{"knows_revisions" => true}
        ] do
      assert_reply back(s, id, extra), :error, %{reason: "invalid_payload"}
    end

    assert_reply back(s, id, %{"question_comment" => String.duplicate("a", 1499)}), :error, %{
      reason: "question_too_large"
    }

    :ok = KaoiroServer.InterAgentReplyBasis.register(@agent, self(), true, false)
    assert_reply back(s, id), :error, %{reason: "ask_back_unsupported"}
    assert {:ok, [^row]} = OperatorQuestions.agent(b, {:read, id})
    refute_push @changed, _, 0
  end

  test "an order needs a client that knows it, and nothing else changes", %{binding: b} do
    {:ok, row} = OperatorQuestions.agent(b, {:ask, Map.put(@content, "order", true)})
    plain = ask(b)
    s = client("op")
    snapshot([row, plain])
    id = row["id"]
    order = %{"order" => [2, 1], "knows_order" => true}

    for {fields, reason} <- [
          {%{"option" => 1}, "order_unsupported"},
          {%{"question_comment" => "Later"}, "order_unsupported"},
          {%{"order" => [2, 1]}, "order_unsupported"},
          {%{order | "order" => [2]}, "invalid_answer"},
          {%{order | "order" => "21"}, "invalid_answer"},
          {Map.put(order, "option", 1), "invalid_answer"}
        ] do
      assert_reply answer(s, id, fields), :error, %{reason: ^reason}
    end

    for value <- [false, "true", 1, nil] do
      assert_reply answer(s, id, %{order | "knows_order" => value}), :error, %{
        reason: "invalid_payload",
        fields: ["knows_order"]
      }
    end

    assert_reply answer(s, plain["id"], order), :error, %{reason: "invalid_answer"}
    refute_push @changed, _, 0

    assert_reply answer(s, id, Map.put(order, "question_comment", "No hurry")),
                 :ok,
                 %{"question" => final},
                 TestTimeouts.durable_reply()

    assert %{"option" => nil, "comment" => "No hurry", "order" => [2, 1]} = final["answer"]

    assert_reply answer(s, id, %{order | "order" => [1, 2]}), :error, %{
      reason: "question_final",
      question: ^final
    }
  end

  test "a demotion at rename keeps the exchange but hides both reply and push", %{binding: b} do
    %{"id" => id} = row = ask(b)
    s = client("op")
    snapshot([row])
    parent = self()
    %{io: original} = :sys.get_state(OperatorQuestions)

    hold = fn
      :rename, args ->
        send(parent, :saving)

        receive do
          :continue -> original.(:rename, args)
        end

      op, args ->
        original.(op, args)
    end

    :sys.replace_state(OperatorQuestions, &%{&1 | io: hold})
    ref = back(s, id)

    try do
      assert_receive :saving, TestTimeouts.store_step()
      Application.put_env(:kaoiro_server, :client_tokens, "op:viewer")
    after
      send(OperatorQuestions, :continue)
      :sys.replace_state(OperatorQuestions, &%{&1 | io: original})
    end

    assert_reply ref, :error, reply, TestTimeouts.durable_reply()
    assert reply == %{reason: "forbidden"}
    :sys.get_state(s.channel_pid)
    refute_push @changed, _, 0

    assert {:ok, [%{"exchanges" => [%{"text" => "HiddenCounter"}]}]} =
             OperatorQuestions.agent(b, {:read, id})
  end

  test "asking back checks version and filters the text on success and refusal", %{binding: b} do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    %{"id" => id} = row = ask(b)
    s = client("op")
    snapshot([row])

    for status <- [:ok, :error] do
      log =
        capture_log(fn ->
          ref = back(s, id, %{"version" => "99"})
          assert_reply ref, ^status, _, TestTimeouts.durable_reply()
        end)

      assert log =~ "ask_back_operator_question: client declared protocol version"
      assert log =~ id
      refute log =~ "HiddenCounter"
    end
  end
end
