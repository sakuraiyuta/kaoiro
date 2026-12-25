defmodule KaoiroServerWeb.PushControllerTest do
  use KaoiroServerWeb.ConnCase, async: false

  alias KaoiroServer.{AgentStates, Push, PushSender, PushWaits, TestTimeouts}
  alias KaoiroServerWeb.{WrapperChannel, WrapperSocket}
  import Phoenix.ChannelTest, except: [push: 3, join: 2]
  alias Phoenix.ChannelTest
  import ExUnit.CaptureLog
  import KaoiroServer.StatusLinesFixture, only: [eventually: 1, wait_dets_closed: 1]

  @root KaoiroServer.Supervisor
  @endpoint_url "https://fcm.googleapis.com/wp/test"
  @cookie %{"client_token" => "push-op"}
  @path "/api/push"

  setup do
    keys = [:client_tokens, :push_vapid, :push_subscriptions_path, :standalone]
    original = Enum.map(keys, &{&1, Application.fetch_env(:kaoiro_server, &1)})
    req = Req.default_options()

    on_exit(fn ->
      for {key, value} <- original do
        case value do
          {:ok, value} -> Application.put_env(:kaoiro_server, key, value)
          :error -> Application.delete_env(:kaoiro_server, key)
        end
      end

      Req.default_options(req)
      restart()
    end)

    Application.put_env(
      :kaoiro_server,
      :client_tokens,
      "push-op:operator,push-other:admin,push-view:viewer"
    )

    :ok
  end

  @tag :tmp_dir
  test "cookie ownership, quotas and bounds through the HTTP routes", %{tmp_dir: dir} do
    enable(dir)
    a = signed_in(@cookie)
    Application.put_env(:kaoiro_server, :standalone, true)
    assert json_response(get(conn(a), @path), 200) == %{"state" => "disabled"}
    Application.put_env(:kaoiro_server, :standalone, false)

    next = signed_in(@cookie, 2)
    b = signed_in(%{"client_token" => "push-other"})
    id = Push.digest(@endpoint_url)

    assert get(build_conn(), @path).status == 401
    assert get(conn(signed_in(%{"client_token" => "push-view"})), @path).status == 403

    assert get(put_req_header(conn(a), "authorization", "Bearer placeholder"), @path).status ==
             401

    assert status(a)["expires_at"] == nil
    assert get(put_req_header(conn(a), "x-push-device", "invalid"), @path).status == 400
    assert put(put_req_header(conn(a), "content-type", "text/plain"), @path, "{}").status == 415
    assert write(a, :put, %{"padding" => String.duplicate("x", 16_384)}).status == 413
    assert enroll(a, %{"excluded" => List.duplicate("agent", 257)}).status == 400
    assert enroll(a, %{"endpoint" => @endpoint_url <> String.duplicate("a", 2048)}).status == 400

    assert enroll(a).status == 204
    assert %{"expires_at" => expiry, "public_key" => public} = status(a)
    assert is_integer(expiry) and byte_size(Base.url_decode64!(public, padding: false)) == 65
    assert status(next)["expires_at"] == nil
    assert status(b)["expires_at"] == nil
    assert write(b, :delete, %{"device" => id}).status == 204
    assert status(a)["expires_at"] == expiry
    assert enroll(b).status == 204
    assert status(a)["expires_at"] == nil
    assert is_integer(status(b)["expires_at"])

    for n <- 1..10, do: assert(enroll(a, %{"endpoint" => @endpoint_url <> "#{n}"}).status == 204)
    assert enroll(a).status == 409
    assert enroll(a, %{"endpoint" => @endpoint_url <> "10"}).status == 204

    [{^id, original}] = :dets.lookup(Push, id)

    for n <- 1..89 do
      row = %{original | owner: "test-user-#{div(n, 10)}", endpoint: @endpoint_url <> "/#{n}"}
      assert Push.call({:put, row}) == :ok
    end

    assert enroll(b, %{"endpoint" => @endpoint_url <> "over"}).status == 409
    restart()
    assert is_integer(status(b)["expires_at"])
    enable(dir)
    assert status(b)["expires_at"] == nil
  end

  @tag :tmp_dir
  test "enrolling and removing are refused without a login and for a viewer", %{tmp_dir: dir} do
    enable(dir)
    operator = signed_in(@cookie)
    id = Push.digest(@endpoint_url)
    assert enroll(operator).status == 204
    rows = :dets.match_object(Push, :_)
    new_url = @endpoint_url <> "-new"

    for {session, status} <- [{%{}, 401}, {signed_in(%{"client_token" => "push-view"}), 403}] do
      assert enroll(session, %{"endpoint" => new_url}).status == status
      assert :dets.match_object(Push, :_) == rows
      assert write(session, :delete, %{"device" => id}).status == status
      assert :dets.match_object(Push, :_) == rows
    end

    # The same two requests are valid from the operator.
    assert enroll(operator, %{"endpoint" => new_url}).status == 204
    assert [_new] = :dets.lookup(Push, Push.digest(new_url))
    assert write(operator, :delete, %{"device" => id}).status == 204
    assert :dets.lookup(Push, id) == []
  end

  @tag :tmp_dir
  test "expiry, refresh, logout and slow or unavailable push", %{tmp_dir: dir} do
    a = signed_in(@cookie, 29 * 86_400)
    assert json_response(get(conn(a), @path), 200) == %{"state" => "disabled"}
    path = enable(dir)
    assert enroll(a).status == 204
    assert status(a)["expires_at"] == a["login_at"] + 30 * 86_400
    root = Process.whereis(@root)
    owner = Process.whereis(Push)
    Process.exit(owner, :kill)
    eventually(fn -> is_pid(Process.whereis(Push)) and Process.whereis(Push) != owner end)
    assert Process.whereis(@root) == root
    assert status(a)["expires_at"] == a["login_at"] + 30 * 86_400
    [{id, row}] = :dets.lookup(Push, Push.digest(@endpoint_url))
    other_url = @endpoint_url <> "-another-login"
    assert enroll(signed_in(@cookie), %{"endpoint" => other_url}).status == 204
    other_id = Push.digest(other_url)
    [{^other_id, other}] = :dets.lookup(Push, other_id)
    assert_in_delta other.expires, System.system_time(:second) + 259_200, 2
    earlier = %{other | expires: System.system_time(:second) + 60}
    :ok = :dets.insert(Push, {other_id, earlier})
    :ok = :dets.insert(Push, {id, %{row | expires: System.system_time(:second) + 10}})
    assert get(conn(a), "/session/refresh").status == 204
    assert status(a)["expires_at"] == a["login_at"] + 30 * 86_400

    assert :dets.lookup(Push, other_id) == [{other_id, earlier}]
    :ok = :sys.suspend(Push)

    try do
      assert get(conn(a), "/session/refresh").status == 204
      assert delete(conn(a), "/session").status == 204

      assert post(conn(a), "/session/new", Jason.encode!(%{token: @cookie["client_token"]})).status ==
               204

      assert get(conn(a), @path).status == 503
      assert enroll(a).status == 503
      for _ <- 1..129, do: Push.session({:refresh, :unmatched, 0})
      assert Process.info(Process.whereis(Push), :message_queue_len) == {:message_queue_len, 128}
    after
      :ok = :sys.resume(Push)
    end

    assert status(a)["expires_at"] == nil
    assert :dets.lookup(Push, other_id) == [{other_id, earlier}]
    :ok = :dets.insert(Push, {id, %{row | expires: System.system_time(:second) - 1}})
    assert get(conn(a), "/session/refresh").status == 204
    assert status(a)["expires_at"] == nil
    :ok = Supervisor.terminate_child(@root, Push)
    wait_dets_closed(Push)
    File.write!(path, "not a DETS file")
    assert {:ok, _} = Supervisor.start_child(@root, Push)
    assert get(conn(a), @path).status == 503
    assert get(conn(a), "/session/refresh").status == 204
    assert %{restart: :temporary} = Push.child_spec(nil)
  end

  @tag :tmp_dir
  test "allowed destinations, empty send and stale provider response", %{tmp_dir: dir} do
    enable(dir)
    a = signed_in(@cookie)
    id = Push.digest(@endpoint_url)

    for url <-
          ~w(https://fcm.googleapis.com/fcm/send/test https://updates.push.services.mozilla.com/wpush/test https://web.push.apple.com/test https://node.notify.windows.com/test) do
      assert {:ok, _} = PushSender.origin(url)
    end

    for url <-
          ~w(http://fcm.googleapis.com/wp/test https://user@fcm.googleapis.com/wp/test https://fcm.googleapis.com:444/wp/test https://fcm.googleapis.com/wp/test#x https://fcm.googleapis.com.evil.example/wp/test https://fcm.googleapis.com/other/test https://127.0.0.1/wp/test https://sub.web.push.apple.com/test) do
      assert {:error, :endpoint} = PushSender.origin(url)
    end

    assert enroll(a).status == 204
    parent = self()

    Req.default_options(
      adapter: fn request ->
        {below, acc} =
          request.into.({:data, String.duplicate("x", 4095)}, {request, Req.Response.new()})

        {at, _} = request.into.({:data, "x"}, acc)
        send(parent, {:sending, self(), request.method, request.body, request.options, below, at})
        receive do: ({:finish, status} -> {request, Req.Response.new(status: status)})
      end
    )

    task = Task.async(fn -> Push.deliver(id) end)
    assert_receive {:sending, sender, :post, "", _, :cont, :halt}, TestTimeouts.slow_path()
    send(sender, {:finish, 503})
    assert Task.await(task) == {:error, :delivery_failed}
    assert is_integer(status(a)["expires_at"])

    task = Task.async(fn -> Push.deliver(id) end)
    assert_receive {:sending, sender, :post, "", options, :cont, :halt}, TestTimeouts.slow_path()
    assert %{redirect: false, retry: false, compressed: false, raw: true} = options
    assert enroll(a).status == 204
    send(sender, {:finish, 404})
    assert Task.await(task) == {:error, :gone}
    assert is_integer(status(a)["expires_at"])
    tokens = Application.get_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "push-op:viewer")
    assert Push.deliver(id) == {:error, :ineligible}
    Application.put_env(:kaoiro_server, :client_tokens, tokens)

    task = Task.async(fn -> Push.deliver(id) end)
    assert_receive {:sending, sender, :post, "", _, :cont, :halt}, TestTimeouts.slow_path()
    send(sender, {:finish, 410})
    assert Task.await(task) == {:error, :gone}
    assert status(a)["expires_at"] == nil
  end

  @tag :tmp_dir
  test "opens a dirty DETS snapshot and restores the synced registration", %{tmp_dir: dir} do
    path = enable(dir)
    session = signed_in(@cookie)
    assert enroll(session).status == 204
    expiry = status(session)["expires_at"]
    [{_, row}] = :dets.lookup(Push, Push.digest(@endpoint_url))
    :ok = :dets.insert(Push, {:unsynced, row})
    snapshot = Path.join(dir, "dirty.dets")
    File.cp!(path, snapshot)

    assert {:error, {:needs_repair, _}} =
             :dets.open_file(:push_dirty_probe, file: to_charlist(snapshot), repair: false)

    :ok = Supervisor.terminate_child(@root, Push)
    wait_dets_closed(Push)
    File.rename!(snapshot, path)
    assert {:ok, _} = Supervisor.start_child(@root, Push)
    assert status(session)["expires_at"] == expiry
    assert Bitwise.band(File.stat!(path).mode, 0o777) == 0o600
  end

  @tag :tmp_dir
  test "store and sender failures redact subscription data", %{tmp_dir: dir} do
    enable(dir)
    session = signed_in(@cookie)
    assert enroll(session).status == 204
    id = Push.digest(@endpoint_url)
    token = "synthetic-vapid-for-log-test"

    log =
      capture_log(fn ->
        for abort <- [&exit/1, &throw/1] do
          Req.default_options(
            adapter: fn request ->
              abort.(
                {URI.to_string(request.url), Req.Request.get_header(request, "authorization")}
              )
            end
          )

          assert PushSender.post(@endpoint_url, token) == {:error, :transport}
        end

        :ok = :dets.insert(Push, {id, %{endpoint: @endpoint_url}})
        request = put_req_header(conn(session), "x-push-device", id)
        assert get(request, @path).status == 503
      end)

    assert log =~ "terminating"
    leaked? = Enum.any?([@endpoint_url, token, "PRIVATE KEY"], &String.contains?(log, &1))
    refute leaked?
  end

  test "stops a stalled Req request at the sender deadline" do
    parent = self()

    Req.default_options(
      adapter: fn _request ->
        send(parent, {:request_started, self()})
        Process.sleep(:infinity)
      end
    )

    start = System.monotonic_time(:millisecond)
    task = Task.async(fn -> PushSender.post(@endpoint_url, "test-vapid") end)
    assert_receive {:request_started, worker}, TestTimeouts.slow_path()
    ref = Process.monitor(worker)
    assert Task.await(task, 12_000) == {:error, :transport}
    assert (System.monotonic_time(:millisecond) - start) in 6_500..11_000
    assert_receive {:DOWN, ^ref, :process, ^worker, _}, TestTimeouts.out_of_band()
  end

  @tag :tmp_dir
  test "accepted live waits schedule bounded delivery and private lookup", %{tmp_dir: dir} do
    enable(dir)
    Process.flag(:trap_exit, true)
    a = signed_in(@cookie)
    id = Push.digest(@endpoint_url)
    assert enroll(a, %{"language" => "ja"}).status == 204
    for n <- 1..4, do: assert(enroll(a, %{"endpoint" => @endpoint_url <> "-#{n}"}).status == 204)
    parent = self()

    Req.default_options(
      adapter: fn request ->
        send(parent, {:provider, request.url.path, self()})
        receive do: (:finish -> {request, Req.Response.new(status: 201)})
      end
    )

    agent = "test.push-live"
    first = join(agent, "first")
    agent_state(first, agent, "waiting_input")
    refute_receive {:provider, _, _}
    agent_state(first, agent, "sending")
    # Simulate the registry handoff before the old channel finishes terminating.
    assert :ok = AgentStates.put(AgentStates.snapshot()[agent], owner: nil)
    second = join(agent, "second")
    agent_state(second, agent, "waiting_question")
    refute_receive {:provider, _, _}

    agent_state(second, agent, "thinking")
    assert_reply ChannelTest.push(second, "history_reset", %{"replay_id" => "probe"}), :ok
    agent_state(second, agent, "waiting_permission")
    refute_receive {:provider, _, _}

    assert_reply ChannelTest.push(second, "history_replay_complete", %{"replay_id" => "probe"}),
                 :ok

    agent_state(second, agent, "thinking")
    agent_state(second, agent, "done")
    agent_state(second, agent, "error")
    agent_state(second, agent, "waiting_input")
    drain_wave()

    assert json_response(wait(a, id), 200) == %{
             "wait" => %{"name" => agent, "kind" => "waiting_input"},
             "language" => "ja"
           }

    assert wait(signed_in(%{"client_token" => "push-other"}), id).status == 403
    assert wait(signed_in(%{"client_token" => "push-view"}), id).status == 403
    assert wait(signed_in(@cookie, 2), id).status == 403
    assert wait(%{}, id).status == 401
    assert wait(a, "invalid").status == 403

    agent_state(second, agent, "waiting_input")
    assert :sys.get_state(PushWaits).timer == nil
    agent_state(second, agent, "waiting_permission")
    timer = :sys.get_state(PushWaits).timer
    remaining = timer && :erlang.read_timer(timer)
    refute_receive {:provider, _, _}
    assert remaining in 28_000..30_000
    expire_cooldown()
    drain_wave()
    assert json_response(wait(a, id), 200)["wait"]["kind"] == "waiting_permission"

    agent_state(second, agent, "tool_running")
    agent_state(second, agent, "waiting_question")
    agent_state(second, agent, "idle")
    assert :sys.get_state(PushWaits).timer == nil
    expire_cooldown()
    refute_receive {:provider, _, _}
    assert json_response(wait(a, id), 200)["wait"] == nil
    [{^id, row}] = :dets.lookup(Push, id)
    :ok = :dets.insert(Push, {id, %{row | expires: System.system_time(:second) - 1}})
    assert wait(a, id).status == 403

    for dependency <- [PushWaits, Push] do
      :ok = :sys.suspend(dependency)

      try do
        agent_state(second, agent, "thinking")
        agent_state(second, agent, "waiting_input")
      after
        :ok = :sys.resume(dependency)
      end
    end

    dispatcher = Process.whereis(PushWaits)
    :ok = :sys.suspend(AgentStates)

    try do
      assert PushWaits.lookup(%{language: "en", turn_ends: true, excluded: []}) ==
               {:error, :unavailable}

      assert Process.whereis(PushWaits) == dispatcher and Process.alive?(dispatcher)
    after
      :ok = :sys.resume(AgentStates)
    end

    close(second)
    close(first)
  end

  @tag :tmp_dir
  test "applies device choices and serializes sends to a device", %{tmp_dir: dir} do
    Process.flag(:trap_exit, true)
    enable(dir)
    session = signed_in(@cookie)
    id = Push.digest(@endpoint_url)
    parent = self()

    Req.default_options(
      adapter: fn request ->
        send(parent, {:sent, self()})
        receive do: (:finish -> {request, Req.Response.new(status: 201)})
      end
    )

    agent = "test.push-choice"
    wrapper = join(agent, "choice")

    for {turn_ends, excluded} <- [{false, []}, {true, [agent]}] do
      assert enroll(session, %{"turn_ends" => turn_ends, "excluded" => excluded}).status == 204
      agent_state(wrapper, agent, "thinking")
      agent_state(wrapper, agent, "waiting_input")
      refute_receive {:sent, _}
      assert json_response(wait(session, id), 200)["wait"] == nil
    end

    assert enroll(session).status == 204
    older = join("test.push-older", "older")
    agent_state(older, "test.push-older", "thinking")
    agent_state(older, "test.push-older", "waiting_input")
    assert_receive {:sent, first}, TestTimeouts.slow_path()
    agent_state(wrapper, agent, "waiting_permission", String.duplicate("名", 90))

    assert json_response(wait(session, id), 200)["wait"] ==
             %{"name" => String.duplicate("名", 80), "kind" => "waiting_permission"}

    expire_cooldown()
    refute_receive {:sent, _}
    send(first, :finish)
    assert_receive {:sent, second}, TestTimeouts.slow_path()
    send(second, :finish)
    close(older)
    close(wrapper)
  end

  for dependency <- [AgentStates, Push] do
    @tag :tmp_dir
    test "retries a wait after #{inspect(dependency)} stalls", %{tmp_dir: dir} do
      Process.flag(:trap_exit, true)
      enable(dir)
      assert enroll(signed_in(@cookie)).status == 204
      parent = self()

      Req.default_options(
        adapter: fn request ->
          send(parent, :sent)
          {request, Req.Response.new(status: 201)}
        end
      )

      agent = "test.push-stall"
      wrapper = join(agent, "stall")
      agent_state(wrapper, agent, "thinking")
      :ok = :sys.suspend(PushWaits)
      agent_state(wrapper, agent, "waiting_input")
      for _ <- 1..129, do: PushWaits.observe(%{"agent_id" => "test.push-queue"})
      queue = Process.info(Process.whereis(PushWaits), :message_queue_len)
      dependency = unquote(dependency)
      :ok = :sys.suspend(dependency)
      :ok = :sys.resume(PushWaits)

      try do
        assert queue == {:message_queue_len, 128}
        eventually(fn -> is_reference(:sys.get_state(PushWaits).timer) end)
      after
        :ok = :sys.resume(dependency)
      end

      assert_receive :sent, TestTimeouts.store_step()
      close(wrapper)
    end
  end

  defp join(agent, generation) do
    {:ok, _, socket} =
      subscribe_and_join(socket(WrapperSocket), WrapperChannel, "wrapper:" <> agent, %{
        "persona_id" => "default",
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_resync" => "skip-v1",
        "delivery_generation" => generation
      })

    socket
  end

  defp agent_state(socket, agent, state, name \\ "") do
    ref =
      ChannelTest.push(socket, "envelope", %{
        "version" => "0",
        "agent_id" => agent,
        "ts" => DateTime.to_iso8601(DateTime.utc_now()),
        "type" => "state_change",
        "state" => state,
        "display_name" => name,
        "payload" => %{},
        "ext" => %{}
      })

    assert_reply ref, :ok
  end

  defp wait(session, device) do
    get(put_req_header(conn(session), "x-push-device", device), @path <> "/wait")
  end

  defp drain_wave do
    active =
      for _ <- 1..4 do
        assert_receive {:provider, path, sender}, TestTimeouts.slow_path()
        {path, sender}
      end

    refute_receive {:provider, _, _}
    [{_, first} | rest] = active
    send(first, :finish)
    assert_receive {:provider, last, sender}, TestTimeouts.slow_path()
    assert length(Enum.uniq([last | Enum.map(active, &elem(&1, 0))])) == 5
    for {_, pid} <- [{last, sender} | rest], do: send(pid, :finish)
    eventually(fn -> :sys.get_state(PushWaits).tasks == %{} end)
  end

  defp expire_cooldown do
    state =
      :sys.replace_state(PushWaits, fn state ->
        sent =
          Map.new(state.sent, fn {id, {seq, _}} ->
            {id, {seq, System.monotonic_time(:millisecond)}}
          end)

        %{state | sent: sent}
      end)

    send(PushWaits, {:timeout, state.timer, :dispatch})
  end

  defp conn(session),
    do:
      build_conn()
      |> init_test_session(session)
      |> put_req_header("content-type", "application/json")

  defp status(session) do
    conn(session)
    |> put_req_header("x-push-device", Push.digest(@endpoint_url))
    |> get(@path)
    |> json_response(200)
  end

  defp enroll(session, override \\ %{}) do
    params = %{
      "endpoint" => @endpoint_url,
      "language" => "en",
      "turn_ends" => true,
      "excluded" => []
    }

    write(session, :put, Map.merge(params, override))
  end

  defp write(session, method, body),
    do: dispatch(conn(session), @endpoint, method, @path, Jason.encode!(body))

  defp enable(dir) do
    key = :public_key.generate_key({:namedCurve, :secp256r1})
    pem = :public_key.pem_encode([:public_key.pem_entry_encode(:ECPrivateKey, key)])
    key_path = Path.join(dir, "key.pem")
    File.write!(key_path, pem)
    File.chmod!(key_path, 0o600)
    path = Path.join(dir, "rows.dets")
    Application.put_env(:kaoiro_server, :push_vapid, {key_path, "mailto:push@example.com"})
    Application.put_env(:kaoiro_server, :push_subscriptions_path, path)
    restart()
    path
  end

  defp restart do
    :ok = Supervisor.terminate_child(@root, Push)
    wait_dets_closed(Push)
    assert {:ok, _} = Supervisor.start_child(@root, Push)
  end
end
