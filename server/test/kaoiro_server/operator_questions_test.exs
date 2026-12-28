defmodule KaoiroServer.OperatorQuestionsTest do
  use KaoiroServerWeb.ChannelCase, async: false

  import ExUnit.CaptureLog

  alias KaoiroServer.{
    DeliveryStates,
    InterAgentReplyBasis,
    Matters,
    QuestionFile,
    OperatorQuestions,
    PlannedDisconnects,
    Rooms,
    SessionResets,
    TestTimeouts,
    TokenDenylist
  }

  @moduletag :tmp_dir
  @moduletag capture_log: true
  @content %{
    "decision" => "Go?",
    "background" => "Context",
    "recommendation" => "Yes",
    "waiting" => true,
    "meanwhile" => "Paused"
  }
  @answer %{"question_comment" => "Proceed."}
  @order Map.merge(@content, %{
           "order" => true,
           "options" => for(n <- 1..3, do: %{"label" => "L#{n}", "description" => "D"})
         })
  @ordered %{"order" => [3, 1, 2], "knows_order" => true}
  @agent "asking.agent"

  setup %{tmp_dir: dir} do
    %{path: Path.join(dir, "questions"), binding: bind(@agent)}
  end

  defp bind(id) do
    {_, token} = DeliveryStates.bind_resync(id, "gen", self())
    {id, "gen", {self(), token}, DeliveryStates.incarnation(id)}
  end

  defp start(path, opts \\ []),
    do: start_supervised!({OperatorQuestions, [name: nil, path: path] ++ opts})

  defp restart(path, opts \\ []) do
    stop_supervised!(OperatorQuestions)
    start(path, opts)
  end

  defp view(pid) do
    OperatorQuestions.baseline(pid)
    receive_snapshot()
  end

  defp ask(pid, binding) do
    assert {:ok, %{"id" => id}} = OperatorQuestions.agent(binding, {:ask, @content}, pid)
    id
  end

  defp answer(pid, binding) do
    id = ask(pid, binding)
    assert {:ok, %{"delivery" => "kept"}} = OperatorQuestions.answer(id, 1, @answer, pid)
    id
  end

  defp io(op, fun) do
    fn
      ^op, args -> fun.(args)
      name, args -> apply(:file, name, args)
    end
  end

  defp claim(pid, binding), do: OperatorQuestions.agent(binding, :claim, pid)

  test "private summaries and detail preserve the original room through recovery",
       %{path: path, binding: b} do
    {:ok, %{room_id: room}} = Rooms.create("First")
    {:ok, _} = Rooms.change({:move, @agent, room})
    pid = start(path)
    id = answer(pid, b)
    other = bind("other")
    assert {:ok, []} = OperatorQuestions.agent(other, {:read, nil}, pid)
    assert {:error, :unknown_question} = OperatorQuestions.agent(other, {:read, id}, pid)
    {:ok, _} = Rooms.change({:delete, room})
    pid = restart(path)

    assert {:ok, [%{"decision" => "Go?", "id" => ^id} = summary]} =
             OperatorQuestions.agent(b, {:read, nil}, pid)

    refute Map.has_key?(summary, "content")
    refute Map.has_key?(summary, "answer")

    assert {:ok, [%{"room_name" => "First", "delivery" => "kept", "answer" => answer}]} =
             OperatorQuestions.agent(b, {:read, id}, pid)

    assert {:ok, %{"id" => ^id, "answer" => ^answer}} = claim(pid, b)

    assert {:ok, %{"delivery" => "accepted"} = row} =
             OperatorQuestions.agent(b, {:accepted, id}, pid)

    pid = restart(path, io: io(:open, fn _ -> raise "unexpected write" end))
    assert {:ok, ^row} = OperatorQuestions.agent(b, {:accepted, id}, pid)
    assert {:ok, nil} = claim(pid, b)
  end

  test "first reply wins and precedes the next baseline", %{path: path, binding: b} do
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions")
    pid = start(path)
    assert %{"questions" => []} = receive_snapshot()
    id = ask(pid, b)

    assert_receive {:operator_question_changed, %{"question" => %{"id" => ^id}}},
                   TestTimeouts.store_step()

    a = :gen_server.send_request(pid, {:agent, b, {:withdraw, id, 1, "Done"}})
    c = :gen_server.send_request(pid, {:answer, id, 1, @answer})
    OperatorQuestions.baseline(pid)

    assert {:reply, {:ok, %{"state" => "withdrawn"} = row}} =
             :gen_server.receive_response(a, TestTimeouts.store_step())

    assert {:reply, {:error, :question_final, ^row}} =
             :gen_server.receive_response(c, TestTimeouts.store_step())

    assert_receive {event, payload}, TestTimeouts.store_step()
    assert event == :operator_question_changed
    assert payload == %{"question" => row, "removed" => []}
    assert %{"questions" => [^row]} = receive_snapshot()
    restart(path)
    assert %{"questions" => [^row]} = receive_snapshot()
  end

  defp receive_snapshot do
    assert_receive {:operator_questions_snapshot, payload}, TestTimeouts.store_step()
    payload
  end

  defp queue_claim(pid, b) do
    deadline = System.monotonic_time(:millisecond) + 5_000
    :gen_server.send_request(pid, {:agent, b, {:claim, deadline, false}})
  end

  for loss <- [:dead, :expired] do
    test "queued claim (#{loss}) leaves the answer kept", %{path: path, binding: b} do
      pid = start(path)
      id = answer(pid, b)
      :sys.suspend(pid)

      try do
        case unquote(loss) do
          :dead ->
            {child, ref} = spawn_monitor(fn -> queue_claim(pid, bind(@agent)) end)
            assert_receive {:DOWN, ^ref, :process, ^child, :normal}, TestTimeouts.store_step()

          :expired ->
            read = Task.async(fn -> OperatorQuestions.agent(b, {:read, id}, pid) end)
            assert {:error, :question_change_unconfirmed} = claim(pid, b)
            assert {:error, :questions_unavailable} = Task.await(read, TestTimeouts.store_step())
        end
      after
        :sys.resume(pid)
      end

      assert %{"questions" => [%{"delivery" => "kept"}]} = view(pid)
      fresh = bind(@agent)
      assert {:ok, %{"id" => ^id, "answer" => %{"comment" => "Proceed."}}} = claim(pid, fresh)
      assert {:ok, nil} = claim(pid, fresh)
    end
  end

  test "a refused claim returns no answer for an expired or incomplete binding",
       %{path: path, binding: b} do
    pid = start(path)
    answer(pid, b)
    deadline = System.monotonic_time(:millisecond)
    ref = :gen_server.send_request(pid, {:agent, b, {:claim, deadline, false}})

    assert {:reply, {:error, :agent_leaving}} =
             :gen_server.receive_response(ref, TestTimeouts.store_step())

    assert {:error, :agent_leaving} = claim(pid, put_elem(b, 2, self()))
    assert %{"questions" => [%{"delivery" => "kept"}]} = view(pid)
  end

  test "close leaves another agent's open and kept rows intact", %{path: path, binding: b} do
    pid = start(path)
    other = bind("other")
    ask(pid, other)
    answer(pid, other)
    %{"questions" => [open, kept]} = view(pid)
    ask(pid, b)
    :ok = OperatorQuestions.close(@agent, pid)
    assert %{"questions" => [^open, ^kept, %{"state" => "closed"}]} = view(restart(path))
  end

  test "a stopped denylist refuses both callers and blocks recovery", %{path: path, binding: b} do
    pid = start(path)
    id = ask(pid, b)
    before = view(pid)
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, TokenDenylist)

    try do
      assert {:error, :questions_unavailable} = claim(pid, b)
      assert {:error, :questions_unavailable} = OperatorQuestions.answer(id, 1, @answer, pid)
      assert view(pid) == before
      assert_stopped(path, :denylist)
    after
      {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, TokenDenylist)
    end
  end

  test "a crash hides question and answer text and reads report unavailability",
       %{path: path, binding: b} do
    pid = start(path)
    answer(pid, b)
    :sys.replace_state(pid, fn s -> %{s | rows: [hd(s.rows) | :broken]} end)

    log =
      capture_log(fn ->
        assert {:error, :question_change_unconfirmed} =
                 OperatorQuestions.agent(b, {:ask, @content}, pid)
      end)

    assert log =~ "terminating"
    refute log =~ "Proceed."
    refute log =~ "Go?"
    assert {:error, :questions_unavailable} = OperatorQuestions.agent(b, {:read, nil}, pid)
    assert {:error, :question_change_unconfirmed} = claim(pid, b)
  end

  test "the change names the evicted row", %{path: path, binding: b} do
    pid = start(path)

    [first | _] =
      for _ <- 1..200 do
        id = ask(pid, b)
        {:ok, _} = OperatorQuestions.agent(b, {:withdraw, id, 1, "Done"}, pid)
        id
      end

    id = ask(pid, b)
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions")
    {:ok, row} = OperatorQuestions.agent(b, {:withdraw, id, 1, "Done"}, pid)

    assert_receive {:operator_question_changed, %{"question" => ^row, "removed" => [^first]}},
                   TestTimeouts.store_step()
  end

  defp assert_stopped(path, reason, opts \\ []) do
    log =
      capture_log(fn ->
        assert %{"unavailable" => true} = view(restart(path, opts))
      end)

    assert log =~ "unavailable at start reason=#{reason}"
    refute log =~ path
    refute log =~ "Proceed."
  end

  test "unreadable files and invalid content stop startup with separate reasons",
       %{path: path, binding: b} do
    answer(start(path), b)
    assert_stopped(path, :file, io: io(:read_file, fn _ -> {:error, :eacces} end))
    assert_stopped(path <> String.duplicate("x", 256), :file)
    File.ln_s!(path, path <> ".link")
    assert_stopped(path <> ".link", :file)
    File.write!(path, "Proceed.")
    assert_stopped(path, :invalid)
  end

  for outcome <- [:reply, :timeout] do
    test "no body before rename, then #{outcome} leaves handed_over", %{path: path, binding: b} do
      pid = start(path)
      id = answer(pid, b)
      parent = self()

      hold =
        io(:rename, fn args ->
          send(parent, :saving)

          receive do
            :release -> apply(:file, :rename, args)
          end
        end)

      pid = restart(path, io: hold)
      request = queue_claim(pid, b)
      assert_receive :saving, TestTimeouts.store_step()

      try do
        assert :timeout = :gen_server.wait_response(request, 0)

        if unquote(outcome) == :timeout,
          do: assert(:timeout = :gen_server.receive_response(request, 0))
      after
        send(pid, :release)
      end

      if unquote(outcome) == :reply do
        assert {:reply, {:ok, %{"id" => ^id, "answer" => %{"comment" => "Proceed."}}}} =
                 :gen_server.receive_response(request, TestTimeouts.store_step())
      end

      assert %{"questions" => [%{"delivery" => "handed_over"}]} = view(pid)
      assert {:ok, nil} = claim(restart(path), b)
    end
  end

  test "a failed sync keeps the answer, an uncertain rename stops all access",
       %{path: path, binding: b} do
    answer(start(path), b)
    pid = restart(path, io: io(:sync, fn _ -> {:error, :enospc} end))
    assert {:error, :question_not_saved} = claim(pid, b)
    assert %{"questions" => [%{"delivery" => "kept"}]} = view(pid)

    uncertain =
      io(:rename, fn args ->
        :ok = apply(:file, :rename, args)
        raise "lost result"
      end)

    pid = restart(path, io: uncertain)
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions")
    assert {:error, :question_change_unconfirmed} = claim(pid, b)
    assert %{"unavailable" => true} = receive_snapshot()
    OperatorQuestions.notify_if_kept(@agent, pid)
    assert %{"unavailable" => true} = view(pid)
    refute_received {:operator_question_waiting, _, _}
    assert {:error, :questions_unavailable} = claim(pid, b)
    assert {:ok, nil} = claim(restart(path), b)
  end

  test "a restart after the answer save recovers the missed notice", %{path: path, binding: b} do
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions:" <> @agent)
    pid = start(path)
    answer(pid, b)
    assert_receive {:operator_question_waiting, @agent, :answer}, TestTimeouts.store_step()
    assert {:ok, _} = claim(pid, b)
    pid = restart(path, announce: fn _ -> raise "notice lost" end)
    id = answer(pid, b)
    refute_received {:operator_question_waiting, _, _}
    pid = restart(path)
    assert_receive {:operator_question_waiting, @agent, :answer}, TestTimeouts.store_step()
    assert {:ok, %{"id" => ^id}} = claim(pid, b)
    assert {:ok, nil} = claim(pid, b)
  end

  for change <- [:takeover, :reset, :planned, :revoke] do
    test "queued claim rechecks #{change}", %{path: path, binding: b} do
      pid = start(path)
      id = answer(pid, b)
      :sys.suspend(pid)
      request = queue_claim(pid, b)

      try do
        interfere(unquote(change))
      after
        :sys.resume(pid)
      end

      reason = if unquote(change) == :revoke, do: :agent_revoked, else: :agent_leaving

      assert {:reply, {:error, ^reason}} =
               :gen_server.receive_response(request, TestTimeouts.store_step())

      assert %{"questions" => [%{"delivery" => "kept"}]} = view(pid)

      if unquote(change) in [:takeover, :revoke] do
        for cmd <- [{:read, id}, {:ask, @content}, {:accepted, id}, {:withdraw, id, 1, "x"}] do
          assert {:error, ^reason} = OperatorQuestions.agent(b, cmd, pid)
        end
      end

      if unquote(change) == :takeover do
        assert {:ok, %{"id" => ^id}} = claim(pid, bind(@agent))
      end
    end
  end

  defp interfere(:takeover), do: bind(@agent)

  defp interfere(:reset),
    do: {:ok, _, _} = SessionResets.check_and_acquire(@agent, "new", "idle", nil)

  defp interfere(:planned), do: :ok = PlannedDisconnects.begin(@agent, "t", :restart)
  defp interfere(:revoke), do: :ok = TokenDenylist.revoke(@agent)

  test "failed close still bars answers, recovery closes open and kept",
       %{path: path, binding: b} do
    pid = start(path)
    id = ask(pid, b)
    answer(pid, b)
    pid = restart(path, io: io(:write, fn _ -> {:error, :enospc} end))
    :ok = TokenDenylist.revoke(@agent)
    assert {:error, :question_not_saved} = OperatorQuestions.close(@agent, pid)
    assert {:error, :agent_revoked} = OperatorQuestions.answer(id, 1, @answer, pid)
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions:" <> @agent)

    assert %{"questions" => [%{"state" => "closed"}, %{"delivery" => "impossible"}]} =
             view(restart(path))

    refute_received {:operator_question_waiting, _, _}
    :ok = TokenDenylist.restore(@agent)
    assert {:ok, nil} = claim(restart(path), b)
  end

  test "only an absent file starts empty", %{path: path, binding: b} do
    pid = start(path)
    assert %{"questions" => []} = view(pid)
    answer(pid, b)
    %{"questions" => [row]} = view(pid)
    encode = &Jason.encode!(%{"format" => 1, "questions" => &1})

    for bytes <- [
          "",
          "{}",
          Jason.encode!(%{"format" => 2, "questions" => [row]}),
          Jason.encode!(%{"format" => 1, "questions" => [], "extra" => 1}),
          encode.([%{row | "asked_at" => "2026-12-27T00:00:00Z"}]),
          encode.([%{row | "delivery" => "handed_over", "final_at" => nil}]),
          encode.([row, row]),
          encode.([%{row | "delivery" => "bogus"}]),
          encode.([%{row | "final_at" => row["asked_at"]}]),
          encode.([%{row | "asked_at" => "never"}]),
          encode.([%{row | "answer" => %{row["answer"] | "comment" => " "}}]),
          encode.([%{row | "agent_id" => "*"}]),
          encode.([%{row | "room_id" => nil}]),
          encode.([%{row | "room_name" => 0}]),
          encode.([%{row | "room_name" => String.duplicate("x", 24_001)}]),
          encode.([Map.put(row, "extra", 1)]),
          encode.(for _ <- 1..11, do: %{row | "id" => Rooms.new_id()}),
          encode.([%{row | "answer" => nil}]),
          encode.([%{row | "revision" => 2}]),
          encode.([%{row | "id" => "bad"}]),
          encode.([%{row | "content" => %{}}])
        ] do
      File.write!(path, bytes)
      pid = restart(path)
      assert %{"unavailable" => true} = view(pid)
      assert {:error, :questions_unavailable} = OperatorQuestions.agent(b, {:ask, @content}, pid)
      assert File.read!(path) == bytes
    end
  end

  defp revise(pid, b, id, rev \\ 1) do
    OperatorQuestions.agent(b, {:revise, id, rev, "Because", @content}, pid)
  end

  defp take_input(pid, b), do: OperatorQuestions.agent(b, {:claim, true}, pid)

  test "the owner orders repeated, stale, overtaken and unauthorized revisions",
       %{path: path, binding: b} do
    pid = start(path)
    id = ask(pid, b)
    assert {:error, :not_asked_back} = revise(pid, b, id)
    assert {:ok, pending} = OperatorQuestions.ask_back(id, 1, "Why?", pid)
    assert {:error, :already_asked_back} = OperatorQuestions.ask_back(id, 1, "Again?", pid)
    assert {:error, :unknown_question} = revise(pid, bind("other"), id)
    assert %{"questions" => [^pending]} = view(pid)

    assert {:ok, [%{"asked_back" => true, "revision" => 1}]} =
             OperatorQuestions.agent(b, {:read, nil}, pid)

    failed = restart(path, io: io(:sync, fn _ -> {:error, :enospc} end))
    assert {:error, :question_not_saved} = revise(failed, b, id)
    pid = restart(path)
    assert {:ok, %{"revision" => 2}} = revise(pid, b, id)
    assert {:error, :stale_revision} = revise(pid, b, id)
    assert {:error, :stale_revision} = OperatorQuestions.ask_back(id, 1, "?", pid)
    assert {:error, :stale_revision} = OperatorQuestions.answer(id, 1, @answer, pid)
    assert {:ok, nil} = take_input(pid, b)
    assert {:ok, pending} = OperatorQuestions.ask_back(id, 2, "Why again?", pid)
    assert {:error, :stale_revision} = revise(pid, b, id)
    assert {:error, :revision_unsupported} = OperatorQuestions.answer(id, 2, @answer, pid)
    assert %{"questions" => [^pending]} = view(restart(path))
  end

  test "the first final change wins, and only a kept answer survives",
       %{path: path, binding: b} do
    pid = start(path)
    answered = answer(pid, b)
    assert {:error, :question_final, _} = OperatorQuestions.ask_back(answered, 1, "?", pid)
    assert {:ok, %{"id" => ^answered}} = claim(pid, b)

    for action <- [:withdraw, :answer, :close] do
      id = ask(pid, b)
      assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "?", pid)

      case action do
        :answer -> assert {:ok, _} = OperatorQuestions.answer(id, 1, @answer, pid)
        :withdraw -> assert {:ok, _} = OperatorQuestions.agent(b, {:withdraw, id, 1, "x"}, pid)
        :close -> assert :ok = OperatorQuestions.close(@agent, pid)
      end

      assert {:error, :question_final, row} = revise(pid, b, id)
      assert row["id"] == id

      assert hd(row["exchanges"])["delivery"] ==
               if(action == :close, do: "impossible", else: "not_needed")

      if action == :answer,
        do: assert({:ok, %{"id" => ^id, "state" => "answered"}} = take_input(pid, b))

      assert {:ok, nil} = take_input(pid, b)
    end

    for _ <- 1..200, do: OperatorQuestions.agent(b, {:withdraw, ask(pid, b), 1, "x"}, pid)
    assert {:error, :unknown_question} = revise(pid, b, answered)
  end

  test "a counter-question cannot leave before rename or again after a lost reply",
       %{path: path, binding: b} do
    pid = start(path)
    id = ask(pid, b)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "?", pid)
    parent = self()

    hold =
      io(:rename, fn args ->
        send(parent, :saving)

        receive do
          :release -> apply(:file, :rename, args)
        end
      end)

    pid = restart(path, io: hold)
    assert {:ok, nil} = claim(pid, b)
    deadline = System.monotonic_time(:millisecond) + 5_000
    request = :gen_server.send_request(pid, {:agent, b, {:claim, deadline, true}})
    assert_receive :saving, TestTimeouts.store_step()

    try do
      assert :timeout = :gen_server.receive_response(request, 0)
    after
      send(pid, :release)
    end

    assert %{"questions" => [%{"exchanges" => [%{"delivery" => "handed_over"}]}]} = view(pid)
    pid = restart(path)
    assert {:ok, nil} = take_input(pid, b)
    assert {:ok, _} = OperatorQuestions.agent(b, {:accepted, id, 1}, pid)
    assert {:ok, %{"revision" => 2}} = revise(pid, b, id)
    assert {:ok, nil} = take_input(restart(path), b)
  end

  test "an unsupported connection does not hide the question state",
       %{path: path, binding: b} do
    pid = start(path)
    final = answer(pid, b)
    id = ask(pid, b)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "?", pid)
    assert {:ok, _} = revise(pid, b, id)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 2, "?", pid)
    open = ask(pid, b)
    before = File.read!(path)
    :ok = InterAgentReplyBasis.register(@agent, self(), true, false)

    assert {:error, :question_final, %{"id" => ^final, "state" => "answered"}} =
             OperatorQuestions.ask_back(final, 1, "?", pid)

    assert {:error, :stale_revision} = OperatorQuestions.ask_back(id, 1, "?", pid)
    assert {:error, :already_asked_back} = OperatorQuestions.ask_back(id, 2, "?", pid)
    assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(open, 1, "?", pid)
    assert File.read!(path) == before
  end

  test "declarations follow live joins independently of the question owner",
       %{path: path, binding: b} do
    pid = start(path)
    id = ask(pid, b)
    {dead, ref} = spawn_monitor(fn -> :ok end)
    assert_receive {:DOWN, ^ref, :process, ^dead, :normal}, TestTimeouts.store_step()
    :ok = InterAgentReplyBasis.register(@agent, self(), true)
    assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(id, 1, "?", pid)
    pid = restart(path)
    assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(id, 1, "?", pid)
    :ok = InterAgentReplyBasis.register(@agent, dead, false)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "?", pid)
    :ok = InterAgentReplyBasis.register(@agent, self(), false, true)
    :ok = InterAgentReplyBasis.unregister(@agent, dead)
    assert InterAgentReplyBasis.snapshot()[@agent] == "legacy"
    assert {:ok, _} = OperatorQuestions.ask_back(ask(pid, b), 1, "?", pid)
    :ok = InterAgentReplyBasis.unregister(@agent, self())

    :ok =
      KaoiroServer.AgentStates.put(
        %{"agent_id" => @agent, "state" => "idle", "ts" => "2026-12-28T00:00:00Z"},
        owner: self()
      )

    assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(ask(pid, b), 1, "?", pid)
  end

  test "revocation bars changes and cleanup precedes the first snapshot and notice",
       %{path: path, binding: b} do
    pid = start(path)
    id = ask(pid, b)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "?", pid)
    other = ask(pid, b)
    answer(pid, b)
    fresh = bind(@agent)
    assert {:error, :agent_leaving} = revise(pid, b, id)
    assert {:error, :agent_leaving} = take_input(pid, b)
    :ok = TokenDenylist.revoke(@agent)
    assert {:error, :agent_revoked} = revise(pid, fresh, id)
    assert {:error, :agent_revoked} = take_input(pid, fresh)
    assert {:error, :agent_revoked} = OperatorQuestions.ask_back(other, 1, "?", pid)
    parent = self()

    restart(path,
      announce: fn message ->
        send(parent, message)
        :ok
      end
    )

    assert %{"questions" => [closed, _, %{"delivery" => "impossible"}]} = receive_snapshot()
    assert closed["state"] == "closed"
    assert hd(closed["exchanges"])["delivery"] == "impossible"
    refute_received {:operator_question_waiting, _, _}
    :ok = TokenDenylist.restore(@agent)
    assert {:ok, nil} = take_input(restart(path), fresh)
  end

  defp legacy_bytes(rows) do
    fragments = Enum.map(rows, &(Jason.encode!(&1) |> Jason.Fragment.new()))
    Jason.encode!(%{"format" => 1, "questions" => fragments})
  end

  defp format(path), do: Jason.decode!(File.read!(path))["format"]

  test "each new form alone makes the file format 2, the last one gone format 1 again",
       %{path: path, binding: b} do
    pid = start(path)
    plain = ask(pid, b)
    answer(pid, b)
    %{"questions" => rows} = view(pid)
    assert File.read!(path) == legacy_bytes(rows)
    other = Path.join(Path.dirname(path), "other")
    save = &QuestionFile.save(%{path: other, io: fn op, args -> apply(:file, op, args) end}, &1)

    alone = fn row ->
      :ok = save.([hd(rows), row, List.last(rows)])
      format(other)
    end

    assert {:ok, asked} = OperatorQuestions.ask_back(plain, 1, "?", pid)
    assert alone.(asked) == 2
    assert format(path) == 2
    assert {:ok, ordered} = OperatorQuestions.agent(b, {:ask, @order}, pid)
    refute Map.has_key?(ordered, "matter")
    assert alone.(ordered) == 2
    {:ok, %{"matter" => %{"id" => matter}}} = open("lobby", "Release")
    assert {:ok, %{"matter" => %{}} = linked} = OperatorQuestions.agent(b, {:ask, @content}, pid)
    assert alone.(linked) == 2
    assert alone.(%{linked | "matter" => nil}) == 2
    assert alone.(Map.delete(linked, "matter")) == 1
    {:ok, _} = Matters.request("close_matter", %{"matter_id" => matter})
    assert {:ok, last} = OperatorQuestions.agent(b, {:ask, @content}, pid)
    assert alone.(last) == 1
    assert format(path) == 2

    :ok = save.(rows)
    assert File.read!(other) == legacy_bytes(rows)
  end

  test "more than 50 finished questions need format 2", %{path: path, binding: b} do
    pid = start(path)
    finish = fn -> OperatorQuestions.agent(b, {:withdraw, ask(pid, b), 1, "x"}, pid) end
    for _ <- 1..50, do: assert({:ok, _} = finish.())
    ask(pid, b)
    %{"questions" => rows} = view(pid)
    assert File.read!(path) == legacy_bytes(rows)
    assert {:ok, _} = finish.()
    %{"questions" => rows} = view(pid)
    assert length(rows) == 52
    assert format(path) == 2
    assert %{"questions" => ^rows} = view(restart(path))
    File.write!(path, legacy_bytes(rows))
    assert_stopped(path, :invalid)
  end

  defp open(room, title),
    do: Matters.request("open_matter", %{"room_id" => room, "title" => title})

  test "an exchange in the middle of the list still requires format 2",
       %{path: path, binding: b} do
    pid = start(path)
    first = ask(pid, b)
    assert {:ok, middle} = OperatorQuestions.ask_back(ask(pid, b), 1, "?", pid)
    last = ask(pid, b)

    assert %{
             "format" => 2,
             "questions" => [%{"id" => ^first}, ^middle, %{"id" => ^last}]
           } = Jason.decode!(File.read!(path))
  end

  defp invalid(path, row, format \\ 2) do
    bytes = Jason.encode!(%{"format" => format, "questions" => [row]})
    File.write!(path, bytes)
    assert QuestionFile.load(path, &apply(:file, &1, &2)) == {:error, :invalid}
    assert File.read!(path) == bytes
  end

  test "reject noncanonical entries and every illegal delivery, even a single kept one",
       %{path: path, binding: b} do
    pid = start(path)
    id = ask(pid, b)
    assert {:ok, open} = OperatorQuestions.ask_back(id, 1, "?", pid)
    assert {:ok, revised} = revise(pid, b, id)
    [entry] = open["exchanges"]
    [replied] = revised["exchanges"]
    invalid(path, open, 1)
    invalid(path, Map.put(open, "extra", 0))
    invalid(path, %{open | "room_name" => String.duplicate("a", 2_000)})
    invalid(path, %{open | "exchanges" => []})
    invalid(path, %{open | "exchanges" => [entry, entry]})
    invalid(path, %{open | "exchanges" => List.duplicate(replied, 4), "revision" => 5})
    invalid(path, %{revised | "revision" => 1})

    for bad <- [
          Map.put(entry, "extra", 0),
          %{entry | "at" => nil},
          %{entry | "delivery_at" => nil},
          %{entry | "text" => " "},
          %{entry | "text" => " Why? "},
          %{entry | "replied_at" => entry["at"]}
        ] do
      invalid(path, %{open | "exchanges" => [bad]})
    end

    for bad <- [
          %{replied | "reply" => " "},
          %{replied | "reply" => " Because "},
          %{replied | "replied_at" => nil}
        ] do
      invalid(path, %{revised | "exchanges" => [bad]})
    end

    for row <- [open, revised],
        command <- [
          nil,
          {:answer, id, row["revision"], Map.put(@answer, "knows_revisions", true)},
          {:withdraw, @agent, id, row["revision"], "x"},
          {:close, id}
        ] do
      final =
        if command do
          {:ok, _, changed, []} =
            KaoiroServer.QuestionRules.change([row], command, row["asked_at"])

          changed
        else
          row
        end

      [valid] = final["exchanges"]

      for bad <- ~w(kept not_needed impossible bogus) -- [valid["delivery"]] do
        invalid(path, %{final | "exchanges" => [%{valid | "delivery" => bad}]})
      end
    end
  end

  test "stored invisible text still loads, is answered and saved again",
       %{path: path, binding: b} do
    pid = start(path)
    blank = "\u3164"
    content = Map.new(@content, fn {k, v} -> {k, if(is_binary(v), do: blank, else: v)} end)
    choice = %{"label" => blank, "description" => blank}
    content = Map.put(content, "options", [choice, choice])

    # One rewritten, one withdrawn and one answered question.
    id = ask(pid, b)
    {:ok, _} = OperatorQuestions.ask_back(id, 1, "?", pid)
    {:ok, _} = OperatorQuestions.agent(b, {:revise, id, 1, "Because", @content}, pid)
    {:ok, _} = OperatorQuestions.agent(b, {:withdraw, ask(pid, b), 1, "x"}, pid)
    answer(pid, b)
    %{"questions" => [revised, withdrawn, answered]} = view(pid)
    [entry] = revised["exchanges"]

    rows = [
      %{
        revised
        | "content" => content,
          "exchanges" => [%{entry | "text" => blank, "reply" => blank}]
      },
      %{withdrawn | "content" => content, "withdraw_reason" => blank},
      %{answered | "content" => content, "answer" => %{answered["answer"] | "comment" => blank}}
    ]

    stop_supervised!(OperatorQuestions)
    File.write!(path, Jason.encode!(%{"format" => 2, "questions" => rows}))
    pid = start(path)
    assert %{"questions" => ^rows} = view(pid)
    assert {:ok, _} = OperatorQuestions.ask_back(id, 2, "And?", pid)
    params = Map.put(@answer, "knows_revisions", true)
    assert {:ok, last} = OperatorQuestions.answer(id, 2, params, pid)
    assert %{"content" => ^content, "exchanges" => [%{"text" => ^blank}, _]} = last
    assert %{"questions" => [_, _, ^last]} = view(restart(path))
  end

  test "refuse every form that this server does not write", %{path: path, binding: b} do
    load = fn row ->
      File.write!(path, Jason.encode!(%{"format" => 2, "questions" => [row]}))
      QuestionFile.load(path, &apply(:file, &1, &2))
    end

    pid = start(path)
    {:ok, open} = OperatorQuestions.agent(b, {:ask, @order}, pid)
    {:ok, final} = OperatorQuestions.answer(open["id"], 1, @ordered, pid)
    link = %{"id" => Rooms.new_id(), "title" => "Release"}

    for matter <- [
          nil,
          link,
          %{link | "title" => nil},
          %{link | "title" => String.duplicate("\u200B", 85)}
        ],
        row <- [open, final] do
      row = Map.put(row, "matter", matter)
      assert load.(row) == [row]
      invalid(path, row, 1)
    end

    for bad <- [
          false,
          %{},
          Map.delete(link, "title"),
          Map.put(link, "goal", nil),
          %{link | "id" => "lobby"},
          %{link | "id" => nil},
          %{link | "title" => ""},
          %{link | "title" => 1},
          %{link | "title" => "a\nb"},
          %{link | "title" => "\d"},
          %{link | "title" => String.duplicate("x", 257)}
        ] do
      invalid(path, Map.put(open, "matter", bad))
    end

    invalid(path, open, 1)
    invalid(path, final, 1)
    content = open["content"]

    for bad <- [%{content | "order" => false}, Map.delete(content, "options")] do
      invalid(path, %{open | "content" => bad})
    end

    given = final["answer"]
    comment = %{Map.delete(given, "order") | "comment" => "None"}
    assert [_] = load.(%{final | "answer" => comment})

    for bad <- [
          Map.delete(given, "order"),
          %{given | "order" => nil},
          %{given | "order" => [1, 2]},
          %{given | "order" => [1, 2, 2]},
          %{given | "order" => [1.0, 2, 3]},
          %{given | "option" => 1},
          %{comment | "option" => 1}
        ] do
      invalid(path, %{final | "answer" => bad})
    end

    # An order in a question that did not ask for one.
    plain = %{final | "content" => Map.delete(content, "order")} |> Map.put("matter", nil)
    invalid(path, plain)
    assert [_] = load.(%{plain | "answer" => %{comment | "option" => 1}})
  end

  test "a question keeps the matter that was open, whatever happens later",
       %{path: path, binding: b} do
    {:ok, %{room_id: first}} = Rooms.create("First")
    {:ok, _} = Rooms.change({:move, @agent, first})
    pid = start(path)
    {:ok, before} = OperatorQuestions.agent(b, {:ask, @content}, pid)
    refute Map.has_key?(before, "matter")
    {:ok, %{"matter" => %{"id" => matter}}} = open(first, "Release")
    # Another room's matter is none of its business.
    {:ok, _} = open("lobby", "Elsewhere")
    {:ok, row} = OperatorQuestions.agent(b, {:ask, @content}, pid)
    link = %{"id" => matter, "title" => "Release"}
    assert %{"matter" => ^link, "room_id" => ^first, "room_name" => "First"} = row

    args = %{"matter_id" => matter}
    {:ok, _} = Matters.request("update_matter", Map.put(args, "title", "Renamed"))
    {:ok, _} = Matters.request("close_matter", args)
    {:ok, late} = OperatorQuestions.agent(b, {:ask, @content}, pid)
    refute Map.has_key?(late, "matter")
    {:ok, _} = open(first, "Next")
    {:ok, _} = Rooms.change({:move, @agent, "lobby"})
    {:ok, _} = Rooms.change({:delete, first})

    pid = restart(path)
    id = row["id"]
    {:ok, _} = OperatorQuestions.ask_back(id, 1, "?", pid)
    assert {:ok, %{"matter" => ^link}} = revise(pid, b, id)
    params = Map.put(@answer, "knows_revisions", true)
    assert {:ok, %{"matter" => ^link}} = OperatorQuestions.answer(id, 2, params, pid)
    assert {:ok, %{"id" => ^id, "matter" => ^link}} = claim(restart(path), b)
  end

  # Each request must reach the held process before the next step.
  defp queued(pid, pattern, count, tries \\ 1_000)
  defp queued(_, _, _, 0), do: flunk("requests did not arrive")

  defp queued(pid, request, count, tries) do
    {:messages, messages} = Process.info(pid, :messages)
    callers = for {:"$gen_call", {from, _}, r} <- messages, request.(r), do: from

    if length(callers) >= count do
      callers
    else
      Process.sleep(1)
      queued(pid, request, count, tries - 1)
    end
  end

  defp lookup?(request), do: match?({:open_in, _}, request)

  defp ask_task(pid, b),
    do: Task.async(fn -> OperatorQuestions.agent(b, {:ask, @content}, pid) end)

  test "room and matter are read before the owner takes the question",
       %{path: path, binding: b} do
    matters = Process.whereis(Matters)
    {:ok, %{room_id: other}} = Rooms.create("Other")
    pid = start(path)

    held = fn process, steps ->
      :sys.suspend(process)

      try do
        steps.()
      after
        :sys.resume(process)
      end
    end

    # Room read, then a move, and the matter of the first room opens in between.
    {open, asked} =
      held.(matters, fn ->
        open = Task.async(fn -> open("lobby", "Opened") end)
        queued(matters, &match?({:open, _, _, _}, &1), 1)
        asked = ask_task(pid, b)
        queued(matters, &lookup?/1, 1)
        {:ok, _} = Rooms.change({:move, @agent, other})
        {open, asked}
      end)

    assert {:ok, %{"matter" => %{"id" => matter}}} = Task.await(open)
    {:ok, _} = Rooms.change({:move, @agent, "lobby"})

    assert {:ok, %{"room_id" => "lobby", "matter" => %{"id" => ^matter, "title" => "Opened"}}} =
             Task.await(asked)

    # Read, then renamed and closed before the save.
    args = %{"matter_id" => matter}

    asked =
      held.(pid, fn ->
        asked = ask_task(pid, b)
        queued(pid, &match?({:agent, _, {:ask, _, _}}, &1), 1)
        {:ok, _} = Matters.request("update_matter", Map.put(args, "title", "Renamed"))
        {:ok, _} = Matters.request("close_matter", args)
        asked
      end)

    assert {:ok, %{"matter" => %{"id" => ^matter, "title" => "Opened"}}} = Task.await(asked)

    # Closed before it is read.
    {:ok, %{"matter" => %{"id" => next}}} = open("lobby", "Next")

    {close, asked} =
      held.(matters, fn ->
        close = Task.async(fn -> Matters.request("close_matter", %{"matter_id" => next}) end)
        queued(matters, &match?({:close, _}, &1), 1)
        asked = ask_task(pid, b)
        queued(matters, &lookup?/1, 1)
        {close, asked}
      end)

    assert {:ok, _} = Task.await(close)
    assert {:ok, row} = Task.await(asked)
    refute Map.has_key?(row, "matter")
  end

  test "a held matter history delays only those who ask, for half a second",
       %{path: path, binding: b} do
    pid = start(path)
    kept = answer(pid, b)
    id = ask(pid, b)
    asking = for n <- 1..10, do: bind("asking.#{n}")
    matters = Process.whereis(Matters)
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions")
    :sys.suspend(matters)

    log =
      capture_log(fn ->
        try do
          started = System.monotonic_time(:millisecond)
          tasks = Enum.map(asking, &ask_task(pid, &1))
          callers = queued(matters, &lookup?/1, 10)
          # The owner is not among those who wait.
          assert Enum.sort(callers) == Enum.sort(Enum.map(tasks, & &1.pid))
          assert {:ok, _} = OperatorQuestions.answer(id, 1, @answer, pid)
          assert {:ok, %{"id" => ^kept}} = claim(pid, b)
          assert {:ok, [_, _]} = OperatorQuestions.agent(b, {:read, nil}, pid)

          for {:ok, row} <- Task.await_many(tasks, 30_000) do
            assert Map.fetch!(row, "matter") == nil
          end

          assert System.monotonic_time(:millisecond) - started >= 500
        after
          :sys.resume(matters)
        end
      end)

    assert length(String.split(log, "matter of a new question unknown")) == 11
    # The answer and the claim were saved before the first question.
    changed = for _ <- 1..3, do: assert_receive({:operator_question_changed, %{"question" => _}})

    assert [%{"id" => ^id}, %{"id" => ^kept}, %{"matter" => nil}] =
             Enum.map(changed, &elem(&1, 1)["question"])

    assert %{"questions" => rows} = view(restart(path))
    assert length(rows) == 12
  end

  test "questions do not need the matter history", %{path: path, binding: b} do
    pid = start(path)
    file = Application.fetch_env!(:kaoiro_server, :matters_path)
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, Matters)
    assert {:ok, %{"matter" => nil}} = OperatorQuestions.agent(b, {:ask, @content}, pid)
    File.write!(file, "bad")
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, Matters)
    assert {:ok, %{"matter" => nil}} = OperatorQuestions.agent(b, {:ask, @content}, pid)
    assert format(path) == 2
  end

  for change <- [:revoke, :takeover] do
    test "the owner checks the binding after the lookup: #{change}", %{path: path, binding: b} do
      pid = start(path)
      ask(pid, b)
      before = File.read!(path)
      matters = Process.whereis(Matters)
      :sys.suspend(matters)

      task =
        try do
          task = ask_task(pid, b)
          queued(matters, &lookup?/1, 1)
          # A rejoin of the same generation mints a new token.
          interfere(unquote(change))
          task
        after
          :sys.resume(matters)
        end

      reason = if unquote(change) == :revoke, do: :agent_revoked, else: :agent_leaving
      assert {:error, ^reason} = Task.await(task)
      assert File.read!(path) == before
    end
  end

  test "a question from a connection that was only lost can still be saved", %{path: path} do
    parent = self()
    {child, ref} = spawn_monitor(fn -> send(parent, {:bound, bind(@agent)}) end)
    assert_receive {:bound, b}, TestTimeouts.store_step()
    assert_receive {:DOWN, ^ref, :process, ^child, :normal}, TestTimeouts.store_step()
    pid = start(path)
    id = ask(pid, b)
    assert {:error, :agent_leaving} = claim(pid, b)
    assert {:ok, [%{"id" => ^id}]} = OperatorQuestions.agent(bind(@agent), {:read, nil}, pid)
  end

  test "titles from an older matter file never stop a question", %{path: path, binding: b} do
    file = Application.fetch_env!(:kaoiro_server, :matters_path)
    escaped = String.duplicate("\\", 64)

    for {title, copied} <- [
          {"", nil},
          {"\u3164", nil},
          {String.duplicate("x", 65), nil},
          {String.duplicate(<<1>>, 256), nil},
          {" padded ", nil},
          {String.duplicate("😀", 64), String.duplicate("😀", 64)},
          {escaped, escaped}
        ] do
      matter = Rooms.new_id()

      stored = %{
        "id" => matter,
        "title" => title,
        "room_id" => "lobby",
        "room_name" => nil,
        "goal" => nil,
        "opened_at" => "2026-01-01T00:00:00.000000Z",
        "closed_at" => nil
      }

      :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, Matters)
      bytes = Jason.encode!(%{"format" => 1, "matters" => [stored]})
      File.write!(file, bytes)
      {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, Matters)

      pid = start(path)
      {:ok, %{"id" => id} = row} = OperatorQuestions.agent(b, {:ask, @content}, pid)
      assert row["matter"] == %{"id" => matter, "title" => copied}
      assert {:ok, _} = OperatorQuestions.ask_back(id, 1, "?", pid)
      assert {:ok, final} = OperatorQuestions.answer(id, 1, @answer, restart(path))
      assert %{"questions" => [^final]} = view(restart(path))
      assert final["matter"] == row["matter"]
      assert File.read!(file) == bytes
      stop_supervised!(OperatorQuestions)
      File.rm!(path)
    end
  end

  test "an ordered answer waits for a connection that can carry it", %{path: path, binding: b} do
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions:" <> @agent)
    pid = start(path)
    {:ok, %{"id" => id}} = OperatorQuestions.agent(b, {:ask, @order}, pid)
    assert {:error, :order_unsupported} = OperatorQuestions.answer(id, 1, @answer, pid)
    before = File.read!(path)

    for bad <- [%{@ordered | "order" => [1, 2]}, Map.put(@ordered, "option", 1)] do
      assert {:error, :invalid_answer} = OperatorQuestions.answer(id, 1, bad, pid)
    end

    assert File.read!(path) == before
    assert {:ok, final} = OperatorQuestions.answer(id, 1, @ordered, pid)
    # The first of two competing answers wins.
    late = %{@ordered | "order" => [1, 2, 3]}
    assert {:error, :question_final, ^final} = OperatorQuestions.answer(id, 1, late, pid)

    assert_receive {:operator_question_waiting, @agent, :ordered_answer},
                   TestTimeouts.store_step()

    pid = restart(path)

    assert_receive {:operator_question_waiting, @agent, :ordered_answer},
                   TestTimeouts.store_step()

    assert {:ok, nil} = claim(pid, b)
    normal = answer(pid, b)
    assert {:ok, %{"id" => ^normal}} = claim(pid, b)
    assert {:ok, %{"id" => ^id, "answer" => %{"order" => [3, 1, 2]}}} = take_input(pid, b)
    assert {:ok, nil} = take_input(restart(path), b)
  end

  test "loaded names at either side of the reserve still allow later answers",
       %{path: path} do
    agent = String.duplicate("a", 256)
    b = bind(agent)
    pid = start(path)
    id = ask(pid, b)
    %{"questions" => [row]} = view(pid)
    text = "日\n\"\\"

    fill = fn term, size ->
      text <> String.duplicate("x", size - byte_size(Jason.encode!(term)))
    end

    base = %{@content | "background" => text}
    content = %{base | "background" => fill.(base, 15_000)}
    value = fill.(text, 1_500)
    params = %{"knows_revisions" => true, "question_comment" => fill.(text, 5_000)}

    for n <- [1_471, 1_472, 1_800] do
      initial = %{
        row
        | "room_id" => Rooms.new_id(),
          "room_name" => String.duplicate("a", n),
          "content" => content
      }

      stop_supervised!(OperatorQuestions)
      File.write!(path, legacy_bytes([initial]))
      pid = start(path)

      revision =
        if n == 1_471 do
          for rev <- 1..3 do
            assert {:ok, _} = OperatorQuestions.ask_back(id, rev, value, pid)
            assert {:ok, %{"id" => ^id}} = take_input(pid, b)
            assert {:ok, _} = OperatorQuestions.agent(b, {:revise, id, rev, value, content}, pid)
          end

          4
        else
          assert {:error, :ask_back_unsupported} = OperatorQuestions.ask_back(id, 1, value, pid)
          assert File.read!(path) == legacy_bytes([initial])
          1
        end

      assert {:ok, _} = OperatorQuestions.answer(id, revision, params, pid)
      later = answer(pid, b)
      pid = restart(path)
      assert {:ok, %{"id" => ^id} = handed} = claim(pid, b)
      if n == 1_471, do: assert(byte_size(Jason.encode!(handed)) == 31_650)
      pid = restart(path)
      assert {:ok, _} = OperatorQuestions.agent(b, {:accepted, id}, pid)
      assert {:ok, %{"id" => ^later}} = claim(pid, b)
      assert {:ok, nil} = take_input(restart(path), b)
    end
  end
end
