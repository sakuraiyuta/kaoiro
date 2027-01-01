defmodule KaoiroServerWeb.SessionLifetimeTest do
  # The absolute lifetime of a browser login (issue #941). Mutates :client_tokens
  # and the allow-list.
  use KaoiroServerWeb.ConnCase, async: false

  import KaoiroServer.OAuthAllowlistFixture

  alias KaoiroServer.Auth
  alias KaoiroServer.DeviceAccessToken
  alias KaoiroServerWeb.{Endpoint, SessionCredential}

  @limit 2_592_000
  @ao %{provider: "nextcloud", uid: "ao"}
  @token %{"client_token" => "tok-op"}
  @oauth %{"oauth_identity" => @ao}
  # Ages an hour from the bound: a request reads the real clock, so the exact
  # second is pinned below with a fixed one.
  @alive @limit - 3600

  setup do
    env = [
      client_tokens: "tok-op:operator",
      oauth_nextcloud_client_id: "id",
      oauth_nextcloud_client_secret: "secret",
      oauth_nextcloud_base_url: "https://cloud.test"
    ]

    for {key, value} <- env do
      Application.put_env(:kaoiro_server, key, value)
      on_exit(fn -> Application.delete_env(:kaoiro_server, key) end)
    end

    {:ok, allowlist: put_allowlist("nextcloud:ao:operator")}
  end

  defp session(session), do: init_test_session(build_conn(), session)

  describe "the bound, with a fixed clock" do
    @now 1_800_000_000

    defp at(login_at),
      do: SessionCredential.resolve_session(Map.put(@token, "login_at", login_at), @now)

    test "ends at exactly thirty days" do
      assert at(@now) == {:token, "tok-op"}
      assert at(@now - @limit + 1) == {:token, "tok-op"}
      assert at(@now - @limit) == nil
      assert at(@now - @limit - 1) == nil
    end

    test "allows sixty seconds of clock skew" do
      assert at(@now + 60) == {:token, "tok-op"}
      assert at(@now + 61) == nil
    end

    test "a missing or non-integer time is a login to repeat" do
      for value <- [nil, "1800000000", 1.8e9, :now, [@now]], do: assert(at(value) == nil)
      assert SessionCredential.resolve_session(@token, @now) == nil
      assert SessionCredential.resolve_session(@oauth, @now) == nil
    end
  end

  describe "every entry applies it" do
    for {label, credential} <- [token: @token, oauth: @oauth] do
      test "#{label}" do
        credential = unquote(Macro.escape(credential))
        assert entries(signed_in(credential, @alive)) == [200, 200, 204]

        for old <- [signed_in(credential, @limit), credential] do
          assert entries(old) == [401, 401, 401]
        end
      end
    end

    test "the device approval API" do
      lookup = fn session ->
        session(session)
        |> put_req_header("content-type", "application/json")
        |> post("/session/device/lookup", Jason.encode!(%{user_code: "BCDFGHJKL"}))
      end

      assert lookup.(signed_in(@oauth, @alive)).status == 404
      assert lookup.(signed_in(@oauth, @limit)).status == 401
    end

    defp entries(session) do
      for path <- ["/api/personas", "/session/ticket", "/session/refresh"],
          do: get(session(session), path).status
    end

    test "a ticket carries the end of the login, not of a refresh" do
      now = System.system_time(:second)
      first = now - 5 * 86_400

      for credential <- [@token, @oauth] do
        conn = get(session(Map.put(credential, "login_at", first)), "/session/refresh")
        assert ends_at(get(recycle(conn), "/session/ticket")) == first + @limit
      end

      bearer = &put_req_header(build_conn(), "authorization", "Bearer " <> &1)
      token = DeviceAccessToken.encrypt(@ao, first, now - 86_400)
      new = json_response(get(bearer.(token), "/session/refresh"), 200)["access_token"]

      for t <- [token, new],
          do: assert(ends_at(get(bearer.(t), "/session/ticket")) == first + @limit)
    end

    defp ends_at(conn) do
      ticket = json_response(conn, 200)["ticket"]
      {:ok, payload} = Phoenix.Token.decrypt(Endpoint, "client_ws", ticket, max_age: 30)
      payload.login_ends_at
    end
  end

  describe "the login time" do
    # The OAuth login is in AuthControllerTest, the launch link in LaunchTicketTest.
    test "each token login writes it over an older one" do
      old = signed_in(@token, @limit)
      before = System.system_time(:second)

      logins = [
        session(old)
        |> put_req_header("content-type", "application/json")
        |> post("/session/new", Jason.encode!(%{token: "tok-op"})),
        get(session(old), "/?token=tok-op")
      ]

      for conn <- logins do
        assert get_session(conn, "login_at") in before..System.system_time(:second)
        assert (conn |> recycle() |> get("/session/ticket")).status == 200
      end
    end

    test "nothing but a login moves it" do
      start = signed_in(@oauth, @alive)
      conn = get(session(start), "/session/refresh")

      last =
        Enum.reduce(
          [
            "/session/refresh",
            "/session/ticket",
            "/",
            "/?token=tok-op",
            "/?token=wrong",
            "/auth/nextcloud",
            "/auth/nextcloud/callback?code=x&state=wrong",
            "/session/refresh"
          ],
          conn,
          fn path, conn -> conn |> recycle() |> get(path) end
        )

      assert last.status == 204
      assert get_session(last) == start
    end
  end

  describe "an expired session ends alone" do
    test "refresh preserves the cookie, logout clears it, neither drops sockets" do
      topics = [Auth.socket_id("tok-op"), Auth.oauth_socket_id("nextcloud", "ao")]
      Enum.each(topics, &Endpoint.subscribe/1)

      for credential <- [@token, @oauth], old <- [signed_in(credential, @limit), credential] do
        fresh = session(signed_in(credential))

        refresh =
          get(
            Map.update!(session(old), :private, &Map.delete(&1, :plug_session_info)),
            "/session/refresh"
          )

        assert {refresh.status, get_session(refresh)} == {401, old}
        assert Enum.empty?(get_resp_header(refresh, "set-cookie"))
        logout = delete(session(old), "/session")
        assert {logout.status, get_session(logout)} == {204, %{}}
        assert get(fresh, "/session/refresh").status == 204
      end

      refute_received %Phoenix.Socket.Broadcast{event: "disconnect"}
    end

    test "a revoked identity still drops them, however old the login is", ctx do
      topic = Auth.oauth_socket_id("nextcloud", "ao")
      Endpoint.subscribe(topic)
      File.write!(ctx.allowlist, "")

      for old <- [signed_in(@oauth), signed_in(@oauth, @limit), @oauth] do
        assert get(session(old), "/session/refresh").status == 401
        assert_receive %Phoenix.Socket.Broadcast{topic: ^topic, event: "disconnect"}
      end
    end

    test "a shared token in a link never replaces an OAuth identity, even an expired one" do
      old = signed_in(@oauth, @limit)
      assert get_session(get(session(old), "/?token=tok-op")) == old
    end
  end
end
