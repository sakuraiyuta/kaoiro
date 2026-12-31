defmodule KaoiroServerWeb.LogoutRaceTest do
  use KaoiroServerWeb.ConnCase, async: false

  alias KaoiroServer.{Auth, LoggedOutSessions}
  alias KaoiroServerWeb.Endpoint

  setup do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")

    on_exit(fn ->
      Application.delete_env(:kaoiro_server, :client_tokens)
      :ets.delete_all_objects(LoggedOutSessions)
    end)
  end

  defp login do
    conn =
      build_conn()
      |> put_req_header("content-type", "application/json")
      |> dispatch(Endpoint, :post, "/session/new", ~s({"token":"tok-op"}))

    assert conn.status == 204
    conn
  end

  # Apply the response's actual Set-Cookie to a browser's current cookie.
  defp apply_cookie(conn, old \\ nil) do
    case get_resp_header(conn, "set-cookie") do
      [] -> old
      [header] -> header |> String.split(";", parts: 2) |> hd()
    end
  end

  defp request(method, path, cookie) do
    conn = build_conn()
    conn = if cookie, do: put_req_header(conn, "cookie", cookie), else: conn
    dispatch(conn, Endpoint, method, path)
  end

  for order <- [:normal, :late] do
    test "refresh and logout responses: #{order}" do
      original = login()
      cookie = apply_cookie(original)
      refresh = request(:get, "/session/refresh", cookie)
      assert refresh.status == 204
      assert get_session(refresh, "login_id") == get_session(original, "login_id")
      logout = request(:delete, "/session", cookie)
      assert logout.status == 204
      responses = if unquote(order) == :normal, do: [refresh, logout], else: [logout, refresh]
      browser = Enum.reduce(responses, cookie, &apply_cookie/2)
      assert request(:get, "/session/ticket", browser).status == 401
    end

    for path <- ["/session/refresh", "/session/ticket"] do
      test "401 #{path} and new login responses: #{order}" do
        old = login() |> apply_cookie()
        Application.put_env(:kaoiro_server, :client_tokens, "")
        refusal = request(:get, unquote(path), old)
        assert refusal.status == 401
        assert Enum.empty?(get_resp_header(refusal, "set-cookie"))
        Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")
        fresh = login()
        responses = if unquote(order) == :normal, do: [refusal, fresh], else: [fresh, refusal]
        browser = Enum.reduce(responses, old, &apply_cookie/2)
        assert request(:get, "/session/ticket", browser).status == 200
      end
    end
  end

  test "logout rejects only that login and disconnects only once" do
    topic = Auth.socket_id("tok-op")
    Endpoint.subscribe(topic)
    first = login()
    second = login()
    first_id = get_session(first, "login_id")
    second_id = get_session(second, "login_id")
    assert is_binary(first_id) and is_binary(second_id) and first_id != second_id
    old = apply_cookie(first)
    other = apply_cookie(second)

    assert request(:delete, "/session", old).status == 204
    assert_receive %Phoenix.Socket.Broadcast{topic: ^topic, event: "disconnect"}
    ends_at = get_session(first, "login_at") + 2_592_000
    assert :ets.lookup(LoggedOutSessions, first_id) == [{first_id, ends_at}]

    for tokens <- ["tok-op:operator", ""] do
      Application.put_env(:kaoiro_server, :client_tokens, tokens)
      assert request(:get, "/session/refresh", old).status == 401
      assert request(:get, "/session/ticket", old).status == 401
      assert request(:delete, "/session", old).status == 204
      refute_received %Phoenix.Socket.Broadcast{topic: ^topic, event: "disconnect"}
    end

    Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")
    assert request(:get, "/session/ticket", other).status == 200
  end

  test "legacy sessions without an ID retain their previous behavior" do
    old = signed_in(%{"client_token" => "tok-op"})
    conn = init_test_session(build_conn(), old)
    assert delete(conn, "/session").status == 204
    assert get(init_test_session(build_conn(), old), "/session/ticket").status == 200
  end

  test "recording removes expired entries" do
    now = System.system_time(:second)
    :ets.insert(LoggedOutSessions, [{"expired", now - 1}, {"live", now + 100}])
    LoggedOutSessions.put("new", now + 100)
    refute LoggedOutSessions.member?("expired")
    assert LoggedOutSessions.member?("live") and LoggedOutSessions.member?("new")
  end

  test "the oldest expiry is evicted over the limit" do
    now = System.system_time(:second)
    :ets.insert(LoggedOutSessions, for(i <- 1..10_000, do: {"id-#{i}", now + i}))

    1..16
    |> Task.async_stream(fn i -> LoggedOutSessions.put("new-#{i}", now + 10_000 + i) end,
      max_concurrency: 16
    )
    |> Enum.each(fn result -> assert result == {:ok, :ok} end)

    assert :ets.info(LoggedOutSessions, :size) <= 10_000
    refute LoggedOutSessions.member?("id-1")
    assert LoggedOutSessions.member?("new-16")
  end
end
