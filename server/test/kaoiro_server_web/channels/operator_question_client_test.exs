defmodule KaoiroServerWeb.OperatorQuestionClientTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog

  alias KaoiroServer.{DeliveryStates, OperatorQuestions, Rooms, TestTimeouts}
  alias KaoiroServerWeb.ClientSocket

  @event "answer_operator_question"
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
end
