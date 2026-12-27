defmodule KaoiroServer.OperatorQuestionsTest do
  use ExUnit.Case, async: false

  alias KaoiroServer.{
    DeliveryStates,
    OperatorQuestions,
    PlannedDisconnects,
    Rooms,
    SessionResets,
    TestStores,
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
  @agent "asking.agent"

  setup %{tmp_dir: dir} do
    on_exit(&TestStores.reset!/0)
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
      request = :gen_server.send_request(pid, {:agent, b, :claim})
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
    assert {:error, :question_change_unconfirmed} = claim(pid, b)
    assert %{"unavailable" => true} = view(pid)
    assert {:error, :questions_unavailable} = claim(pid, b)
    assert {:ok, nil} = claim(restart(path), b)
  end

  test "a restart after the answer save recovers the missed notice", %{path: path, binding: b} do
    :ok = Phoenix.PubSub.subscribe(KaoiroServer.PubSub, "operator_questions:" <> @agent)
    pid = start(path)
    answer(pid, b)
    assert_receive {:operator_question_waiting, @agent}, TestTimeouts.store_step()
    assert {:ok, _} = claim(pid, b)
    pid = restart(path, announce: fn _ -> raise "notice lost" end)
    id = answer(pid, b)
    refute_received {:operator_question_waiting, _}
    pid = restart(path)
    assert_receive {:operator_question_waiting, @agent}, TestTimeouts.store_step()
    assert {:ok, %{"id" => ^id}} = claim(pid, b)
    assert {:ok, nil} = claim(pid, b)
  end

  for change <- [:takeover, :reset, :planned, :revoke] do
    test "queued claim rechecks #{change}", %{path: path, binding: b} do
      pid = start(path)
      id = answer(pid, b)
      :sys.suspend(pid)
      request = :gen_server.send_request(pid, {:agent, b, :claim})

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

    refute_received {:operator_question_waiting, _}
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
end
