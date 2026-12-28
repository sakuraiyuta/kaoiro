defmodule KaoiroServerWeb.UnknownEventTest do
  # Issue 146 item 5. A name, or a payload shape, that no clause accepts gets
  # `unknown_event` and runs nothing (agents: `missing_agent_id` for a non-map
  # payload, which the earlier clause keeps). A known name does not crash in the
  # probed shapes, with or without a work_control join (issue 1952).
  use KaoiroServerWeb.ChannelCase, async: false

  import ExUnit.CaptureLog

  @unknown "no_such_event_146"
  @tokens "tok-operator:operator,tok-viewer:viewer,tok-admin:admin"

  @names %{
    agents: ~w(answer_operator_question ask_back_operator_question
        attach_chunk attach_close attach_open clear_action_marker clear_history
        clear_status_line close_conversation create_room delete_agent delete_room enumerate_sessions
        get_delivery_policy get_restore_cwd instruction interrupt launch_defaults
        list_clients list_conversations list_session_events list_users move_agent
        open_matter update_matter close_matter list_matters
        read_state_sheet read_closed_sheet
        permission_decision preview_room_delete preview_room_move question_response
        refresh_engine_catalog refresh_models rename_agent rename_room rename_user
        restart restore resume_session revoke_wrapper_token session_reset
        set_delivery_policy set_effort set_model set_permission set_permission_mode set_room_representative
        set_status_line_retention spawn status_line_history stop work_control
        work_yield_status),
    runner: ~w(catalog_result heartbeat register session_reset_result sessions
        spawn_result stop_agent),
    wrapper: ~w(action_marker_raise action_marker_withdraw conversation_close_request
        conversation_list_request delivery_ack delivery_policy_applied
        delivery_resync delivery_stage delivery_status_request directory_request
        disconnect_intent envelope history_replay_complete history_reset
        sheet_target report_state put_panel
        operator_question_ask operator_question_withdraw operator_question_read
        operator_question_claim operator_question_accepted operator_question_revise
        peer_session_reset_request replay_ia session_lifecycle session_reset_request
        status_line_get status_line_set work_check_request work_op_result_request
        work_status_request work_transfer_ack wrapper_build_info yield_claim)
  }

  @shapes [
    {"string", "not-a-map"},
    {"nil", nil},
    {"list", [1, 2]},
    {"wrong-map", %{"__wrong" => true}}
  ]

  setup do
    Application.put_env(:kaoiro_server, :client_tokens, @tokens)
    on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)
    Process.flag(:trap_exit, true)
    :ok
  end

  defp unique, do: Integer.to_string(System.unique_integer([:positive]))

  # A fresh channel per probe, so one crash cannot hide another. The optional
  # argument is the agents role or the runner host; default operator / unique.
  defp fresh(channel, arg \\ nil)

  defp fresh(:agents, arg) do
    role = arg || :operator
    fingerprint = KaoiroServer.Auth.socket_id("tok-#{role}")
    assigns = %{role: role, credential: {:token_fingerprint, fingerprint}, socket_id: fingerprint}

    {:ok, _reply, socket} =
      KaoiroServerWeb.ClientSocket
      |> socket(nil, assigns)
      |> subscribe_and_join(KaoiroServerWeb.AgentsChannel, "agents:lobby")

    socket
  end

  defp fresh(:runner, arg) do
    host = arg || "repro-146-r" <> unique()

    {:ok, _reply, socket} =
      KaoiroServerWeb.RunnerSocket
      |> socket(nil, %{})
      |> subscribe_and_join(KaoiroServerWeb.RunnerChannel, "runner:" <> host)

    socket
  end

  defp fresh(:wrapper, arg) do
    params = %{
      "persona_id" => "default",
      "inter_agent_delivery_ack" => "dispatch-v1",
      "delivery_resync" => "skip-v1",
      "delivery_generation" => "repro-146-generation"
    }

    params = if arg == :work_control, do: Map.put(params, "work_control", "v1"), else: params

    {:ok, _reply, socket} =
      KaoiroServerWeb.WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(
        KaoiroServerWeb.WrapperChannel,
        "wrapper:repro.146-w" <> unique(),
        params
      )

    socket
  end

  # One push, then wait for the channel to finish it (dead = crashed).
  defp probe(socket, name, payload) do
    ref = push(socket, name, payload)
    alive? = sync(socket.channel_pid) == :ok

    reply =
      receive do
        %Phoenix.Socket.Reply{ref: ^ref} = reply -> reply
      after
        0 -> nil
      end

    {alive?, reply}
  end

  defp sync(pid) do
    _ = :sys.get_state(pid)
    :ok
  catch
    :exit, _ -> :crashed
  end

  defp reply_reason?(reply, reason) do
    match?(%Phoenix.Socket.Reply{status: :error, payload: %{reason: ^reason}}, reply)
  end

  test "an unknown name replies unknown_event, missing_agent_id for an agents non-map" do
    for channel <- [:agents, :runner, :wrapper], {label, payload} <- @shapes do
      {alive?, reply} = probe(fresh(channel), @unknown, payload)

      nonmap = channel == :agents and not is_map(payload)
      reason = if nonmap, do: "missing_agent_id", else: "unknown_event"

      assert alive?, "#{channel} crashed on #{label}"
      assert reply_reason?(reply, reason), "#{channel} #{label}: #{inspect(reply)}"
    end

    assert KaoiroServerWeb.AgentsChannel.safe_reason(:unknown_event) == "unknown_event"
  end

  test "a known name never crashes its channel in the probed payload shapes" do
    joins = [{:agents, nil}, {:runner, nil}, {:wrapper, nil}, {:wrapper, :work_control}]

    for {channel, arg} <- joins, name <- @names[channel], {label, payload} <- @shapes do
      {alive?, reply} = probe(fresh(channel, arg), name, payload)
      assert alive?, "#{name} crashed on #{label} (#{inspect(arg)})"
      refute reply_reason?(reply, "unknown_event"), "#{name} fell through on #{label}"
    end
  end

  test "wrapper: work_status_request checks the payload shape" do
    socket = fresh(:wrapper, :work_control)

    for payload <- [nil, "not-a-map", 5, [1, 2], {:binary, <<1>>}] do
      {alive?, reply} = probe(socket, "work_status_request", payload)
      assert alive?, "crashed on #{inspect(payload)}"
      assert reply_reason?(reply, "invalid_payload"), "#{inspect(payload)}: #{inspect(reply)}"
    end

    assert {true, %Phoenix.Socket.Reply{status: :ok}} = probe(socket, "work_status_request", %{})

    assert {true, reply} = probe(fresh(:wrapper), "work_status_request", nil)
    assert reply_reason?(reply, "work_control_unavailable")
  end

  test "the same connection keeps working after an unknown name" do
    for {channel, known} <- [
          agents: "list_users",
          runner: "heartbeat",
          wrapper: "delivery_status_request"
        ] do
      socket = fresh(channel)
      assert {true, reply} = probe(socket, @unknown, %{"a" => 1})
      assert reply_reason?(reply, "unknown_event")
      assert {true, %Phoenix.Socket.Reply{}} = probe(socket, known, %{"__wrong" => true})
    end
  end

  test "runner: an unknown name keeps the host registration" do
    host = "repro-146-r" <> unique()
    socket = fresh(:runner, host)
    assert_reply push(socket, "register", %{"cwd_allowlist" => ["/home/user/proj"]}), :ok
    assert {true, reply} = probe(socket, @unknown, %{})
    assert reply_reason?(reply, "unknown_event")
    assert KaoiroServer.HostRegistry.get(host) != nil
  end

  test "viewer: an unknown name is unknown_event, an operator-only name is forbidden" do
    socket = fresh(:agents, :viewer)
    assert {true, reply} = probe(socket, @unknown, %{"a" => 1})
    assert reply_reason?(reply, "unknown_event")
    assert {true, reply} = probe(socket, "stop", %{"__wrong" => true})
    assert reply_reason?(reply, "forbidden")
  end

  test "unknown client events log at debug for viewers and warning for operators and admins" do
    previous = Logger.level()
    on_exit(fn -> Logger.configure(level: previous) end)
    Logger.configure(level: :debug)

    for {role, level} <- [viewer: :debug, operator: :warning, admin: :warning] do
      socket = fresh(:agents, role)

      log =
        capture_log([format: "$level $message\n"], fn ->
          assert {true, reply} = probe(socket, @unknown, %{})
          assert reply_reason?(reply, "unknown_event")
        end)

      assert Enum.filter(String.split(log, "\n"), &(&1 =~ "unhandled event")) ==
               ["#{level} unhandled event #{inspect(@unknown)}"]
    end
  end

  test "unknown client events still warn when the role is missing" do
    # A normal join supplies a role. Exercise the fallback directly.
    socket = %Phoenix.Socket{}

    log =
      capture_log([level: :warning, format: "$level $message\n"], fn ->
        assert {:reply, {:error, %{reason: "unknown_event"}}, ^socket} =
                 KaoiroServerWeb.AgentsChannel.handle_in(@unknown, %{}, socket)
      end)

    assert log =~ "warning unhandled event #{inspect(@unknown)}\n"
  end

  test "the warning is one line per push, shortened, printable, never the payload" do
    names = ["x\u0001" <> String.duplicate("a", 200), "b" <> String.duplicate("b", 200)]

    for channel <- [:agents, :runner, :wrapper], name <- names do
      log =
        capture_log(fn ->
          assert {true, _} = probe(fresh(channel), name, %{"secret" => "payload-146"})
        end)

      assert [line] = Enum.filter(String.split(log, "\n"), &(&1 =~ "unhandled event"))
      assert String.length(line) < 200
      refute log =~ "payload-146"
    end
  end
end
