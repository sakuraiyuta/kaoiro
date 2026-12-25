defmodule KaoiroServerWeb.PushControllerTest do
  use KaoiroServerWeb.ConnCase, async: false

  alias KaoiroServer.{Push, PushSender, TestTimeouts}
  import KaoiroServer.StatusLinesFixture, only: [eventually: 1, wait_dets_closed: 1]

  @root KaoiroServer.Supervisor
  @endpoint_url "https://fcm.googleapis.com/wp/test"
  @cookie %{"client_token" => "push-op"}
  @path "/api/push"

  setup do
    keys = [:client_tokens, :push_vapid, :push_subscriptions_path]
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
    :ok = :dets.insert(Push, {id, %{row | expires: System.system_time(:second) + 10}})
    assert get(conn(a), "/session/refresh").status == 204
    assert status(a)["expires_at"] == a["login_at"] + 30 * 86_400

    :ok = :sys.suspend(Push)

    try do
      assert get(conn(a), "/session/refresh").status == 204
      assert delete(conn(a), "/session").status == 204

      assert post(conn(a), "/session/new", Jason.encode!(%{token: @cookie["client_token"]})).status ==
               204

      assert get(conn(a), @path).status == 503
    after
      :ok = :sys.resume(Push)
    end

    assert status(a)["expires_at"] == nil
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
