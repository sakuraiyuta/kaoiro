defmodule KaoiroServerWeb.OperatorQuestionLifecycleTest do
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{
    AgentDirectory,
    DeliveryStates,
    OperatorQuestions,
    TestStores,
    TestTimeouts,
    TokenDenylist
  }

  alias KaoiroServerWeb.ClientSocket

  @agent "test.questions"
  @content %{
    "decision" => "Go?",
    "background" => "Why",
    "recommendation" => "Yes",
    "waiting" => true,
    "meanwhile" => "Paused"
  }

  setup do
    {_, token} = DeliveryStates.bind_resync(@agent, "gen", self())
    binding = {@agent, "gen", {self(), token}, DeliveryStates.incarnation(@agent)}
    %{path: Application.fetch_env!(:kaoiro_server, :operator_questions_path), binding: binding}
  end

  defp ask(binding) do
    assert {:ok, row} = OperatorQuestions.agent(binding, {:ask, @content})
    row
  end

  defp snapshot do
    OperatorQuestions.baseline()

    assert_receive {:operator_questions_snapshot, %{"questions" => rows}},
                   TestTimeouts.store_step()

    rows
  end

  defp restart do
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, OperatorQuestions)
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, OperatorQuestions)
  end

  defp operator do
    previous = Application.get_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "op:operator")
    on_exit(fn -> Application.put_env(:kaoiro_server, :client_tokens, previous) end)
    AgentDirectory.record(@agent, "example", "Example")
    {:ok, socket} = connect(ClientSocket, %{"token" => "op"})
    {:ok, _, joined} = join(socket, "agents:lobby", %{})
    joined
  end

  test "question dependencies start before the owner and the owner before Endpoint" do
    children = Enum.map(KaoiroServer.Application.children(), &Supervisor.child_spec(&1, %{}).id)

    {before, [OperatorQuestions | remaining]} =
      Enum.split_while(children, &(&1 != OperatorQuestions))

    assert @endpoint in remaining

    for store <- [
          TokenDenylist,
          DeliveryStates,
          KaoiroServer.SessionResets,
          KaoiroServer.PlannedDisconnects,
          KaoiroServer.Rooms
        ] do
      assert store in before
    end
  end

  test "supervised owner saves, reloads, and resets only its run's file",
       %{path: path, binding: b} do
    dir = Path.dirname(Application.fetch_env!(:kaoiro_server, :rooms_path))
    "kaoiro_test_dets_" <> nonce = Path.basename(dir)
    assert path == Path.join(dir, "kaoiro_test_operator_questions_#{nonce}.json")
    row = ask(b)
    assert Jason.decode!(File.read!(path)) == %{"format" => 1, "questions" => [row]}
    assert Bitwise.band(File.stat!(path).mode, 0o777) == 0o600
    restart()
    assert snapshot() == [row]
    TestStores.reset!()
    refute File.exists?(path)
    assert snapshot() == []
  end

  test "an operator can retire an already delivered answer after restoring a backup",
       %{path: path, binding: b} do
    %{"id" => id} = ask(b)
    {:ok, kept} = OperatorQuestions.answer(id, 1, %{"question_comment" => "Yes"})
    backup = File.read!(path)
    assert {:ok, %{"delivery" => "handed_over"}} = OperatorQuestions.agent(b, :claim)
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, OperatorQuestions)

    %{"questions" => [^kept]} = doc = Jason.decode!(backup)
    stamp = "2026-12-27T20:00:00.000000Z"
    row = %{kept | "delivery" => "handed_over", "delivery_at" => stamp, "final_at" => stamp}
    File.write!(path, Jason.encode!(%{doc | "questions" => [row]}))
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, OperatorQuestions)
    assert snapshot() == [row]
    assert {:ok, nil} = OperatorQuestions.agent(b, :claim)
  end

  @tag :tmp_dir
  test "test reset refuses an unrelated file", %{path: path, tmp_dir: dir} do
    wrong = Path.join(dir, Path.basename(path))
    File.write!(wrong, "untouched")
    Application.put_env(:kaoiro_server, :operator_questions_path, wrong)

    try do
      assert_raise MatchError, &TestStores.reset!/0
      assert File.read!(wrong) == "untouched"
    after
      Application.put_env(:kaoiro_server, :operator_questions_path, path)
    end
  end

  test "deletion revokes the token before closing questions", %{binding: b} do
    socket = operator()
    ask(b)
    refute TokenDenylist.revoked?(@agent)
    owner = Process.whereis(OperatorQuestions)
    :erlang.trace(socket.channel_pid, true, [:send, {:tracer, self()}])
    :sys.suspend(owner)

    ref =
      try do
        ref = push(socket, "delete_agent", %{"version" => "0", "agent_id" => @agent})

        assert_receive {:trace, _, :send, {:"$gen_call", _, {:close, @agent}}, ^owner},
                       TestTimeouts.store_step()

        assert TokenDenylist.revoked?(@agent)
        ref
      after
        :sys.resume(owner)
        :erlang.trace(socket.channel_pid, false, [:send])
      end

    assert_reply(ref, :ok, %{}, TestTimeouts.purge_reply())
  end

  for event <- ["delete_agent", "revoke_wrapper_token"] do
    test "#{event} closes open and kept questions before replying", %{binding: b} do
      socket = operator()
      %{"id" => open} = ask(b)
      %{"id" => kept} = ask(b)
      {:ok, _} = OperatorQuestions.answer(kept, 1, %{"question_comment" => "Yes"})
      ref = push(socket, unquote(event), %{"version" => "0", "agent_id" => @agent})
      assert_reply(ref, :ok, %{}, TestTimeouts.purge_reply())
      assert TokenDenylist.revoked?(@agent)

      assert [%{"id" => ^open, "state" => "closed"}, %{"id" => ^kept, "delivery" => "impossible"}] =
               snapshot()

      assert {:error, :agent_revoked} = OperatorQuestions.agent(b, :claim)
    end
  end

  @tag capture_log: true
  test "delete still succeeds when the question store cannot save", %{binding: b, path: path} do
    socket = operator()
    %{"id" => id} = ask(b)
    File.rename!(path, path <> ".saved")
    File.mkdir!(path)

    try do
      ref = push(socket, "delete_agent", %{"version" => "0", "agent_id" => @agent})
      assert_reply(ref, :ok, %{}, TestTimeouts.purge_reply())
      assert TokenDenylist.revoked?(@agent)
      assert AgentDirectory.get(@agent) == nil
      OperatorQuestions.baseline()

      assert_receive {:operator_questions_snapshot, %{"unavailable" => true}},
                     TestTimeouts.store_step()
    after
      File.rmdir!(path)
      File.rename!(path <> ".saved", path)
    end

    restart()
    assert [%{"id" => ^id, "state" => "closed"}] = snapshot()
  end
end
