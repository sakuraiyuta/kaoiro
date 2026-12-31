defmodule KaoiroServerWeb.AuthControllerTest do
  # Mutates the :oauth_* config and stubs assent's HTTP adapter (ADR-0042).
  use KaoiroServerWeb.ConnCase, async: false

  import ExUnit.CaptureLog
  import KaoiroServer.OAuthAllowlistFixture

  alias KaoiroServer.{OAuth, OAuthTestAdapter, Users}

  @provider_token "secret-provider-access-token"

  @env_keys [
    :oauth_google_client_id,
    :oauth_google_client_secret,
    :oauth_nextcloud_client_id,
    :oauth_nextcloud_client_secret,
    :oauth_nextcloud_base_url,
    :oauth_allowlist_path,
    :client_tokens
  ]

  setup do
    clear_env()
    on_exit(&clear_env/0)
  end

  describe "GET /auth/:provider" do
    test "未設定 provider は 404", %{conn: conn} do
      assert conn |> get("/auth/nextcloud") |> response(404)
      assert conn |> get("/auth/facebook") |> response(404)
    end

    test "provider へ 302 し state を session に置く", %{conn: conn} do
      configure_nextcloud()

      conn = get(conn, "/auth/nextcloud")

      assert redirected_to(conn) =~ "https://cloud.test/apps/oauth2/authorize?"

      assert %{provider: "nextcloud", params: %{state: state}} =
               get_session(conn, "oauth_session_params")

      assert is_binary(state)
    end
  end

  describe "GET /auth/:provider/callback" do
    test "未設定 provider は 404", %{conn: conn} do
      assert conn |> get("/auth/nextcloud/callback") |> response(404)
    end

    test "許可リストにある identity を session に格納して dashboard へ返す", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()

      conn = callback(conn)

      assert redirected_to(conn) == "/index.html"
      assert get_session(conn, "oauth_identity") == %{provider: "nextcloud", uid: "ao"}
      # state は使い捨て。
      assert get_session(conn, "oauth_session_params") == nil
    end

    test "許可された login で user が解決され display_name に provider 名を使う (issue #187)", %{
      conn: conn
    } do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()

      callback(conn)

      {:ok, user} = KaoiroServer.Users.get_or_create({:oauth, "nextcloud", "ao"}, "user", nil)
      assert user.display_name == "ao"
    end

    test "同じ identity での再ログインは同じ user_id になる (issue #187)", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()
      callback(conn)
      {:ok, first} = KaoiroServer.Users.get_or_create({:oauth, "nextcloud", "ao"}, "user", nil)

      stub_provider()
      callback(build_conn())
      {:ok, second} = KaoiroServer.Users.get_or_create({:oauth, "nextcloud", "ao"}, "user", nil)

      assert first.id == second.id
    end

    # issue #305 M-B (director round-2 correction): authorization for an
    # OAuth login is already settled by `OAuthAllowlist.role_for/2`
    # above — `Users.get_or_create/4` only supplies a display log line,
    # so a Users outage must not turn an allow-listed login into a
    # failure.
    test "Users store が落ちていても許可済み OAuth login は成立する", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()

      :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, KaoiroServer.Users)
      on_exit(fn -> _ = Supervisor.restart_child(KaoiroServer.Supervisor, KaoiroServer.Users) end)

      log =
        capture_log(fn ->
          conn = callback(conn)
          assert redirected_to(conn) == "/index.html"
          assert get_session(conn, "oauth_identity") == %{provider: "nextcloud", uid: "ao"}
        end)

      refute log =~ "GenServer.call"

      # Convergence-after-recovery for THIS same {:oauth, "nextcloud",
      # "ao"} source is already pinned by "同じ identity での再ログインは
      # 同じ user_id になる" above — re-probing it here with a nil
      # display_name would risk creating/renaming the shared identity
      # out from under that sibling test depending on execution order,
      # since `Users` has no per-test isolation (real global singleton).
      _ = Supervisor.restart_child(KaoiroServer.Supervisor, KaoiroServer.Users)
    end

    test "provider の access token は session に残らない", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()

      conn = callback(conn)

      refute inspect(conn.private[:plug_session]) =~ @provider_token
      refute inspect(conn.resp_cookies) =~ @provider_token
    end

    test "OAuth ログインは同じ session の client_token を捨てる", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()
      Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")

      conn =
        conn
        |> init_test_session(signed_in(%{"client_token" => "tok-op"}, 2_592_000))
        |> callback()

      assert get_session(conn, "client_token") == nil
      assert get_session(conn, "oauth_identity") == %{provider: "nextcloud", uid: "ao"}
      assert conn |> recycle() |> get("/session/ticket") |> json_response(200)
    end

    test "許可リスト外は not_allowed で拒否する (fail-closed)", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:kuroe:operator")
      stub_provider()

      conn = callback(conn)

      assert redirected_to(conn) == "/index.html?auth_error=not_allowed"
      assert get_session(conn, "oauth_identity") == nil
    end

    test "許可リスト未設定は not_allowed で拒否する (fail-closed)", %{conn: conn} do
      configure_nextcloud()
      stub_provider()

      conn = callback(conn)

      assert redirected_to(conn) == "/index.html?auth_error=not_allowed"
      assert get_session(conn, "oauth_identity") == nil
    end

    test "state が一致しなければ invalid_state", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()

      conn = start_flow(conn)

      conn = get(conn, "/auth/nextcloud/callback", %{"code" => "c", "state" => "forged"})

      assert redirected_to(conn) == "/index.html?auth_error=invalid_state"
      assert get_session(conn, "oauth_identity") == nil
    end

    test "request を経ずに callback を叩けば invalid_state", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()

      conn = get(conn, "/auth/nextcloud/callback", %{"code" => "c", "state" => "whatever"})

      assert redirected_to(conn) == "/index.html?auth_error=invalid_state"
    end

    test "別 provider 用の state は流用できない", %{conn: conn} do
      configure_nextcloud()
      Application.put_env(:kaoiro_server, :oauth_github_client_id, "gh-id")
      Application.put_env(:kaoiro_server, :oauth_github_client_secret, "gh-secret")
      put_allowlist("nextcloud:ao:operator")
      stub_provider()

      conn = start_flow(conn)
      %{params: %{state: state}} = get_session(conn, "oauth_session_params")

      conn = get(conn, "/auth/github/callback", %{"code" => "c", "state" => state})

      assert redirected_to(conn) == "/index.html?auth_error=invalid_state"
    end

    test "provider がエラーを返せば provider_error", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()

      conn = start_flow(conn)
      %{params: %{state: state}} = get_session(conn, "oauth_session_params")

      conn =
        get(conn, "/auth/nextcloud/callback", %{
          "error" => "access_denied",
          "state" => state
        })

      assert redirected_to(conn) == "/index.html?auth_error=provider_error"
      assert get_session(conn, "oauth_identity") == nil
    end

    test "github も同じ経路で login を uid にする", %{conn: conn} do
      Application.put_env(:kaoiro_server, :oauth_github_client_id, "gh-id")
      Application.put_env(:kaoiro_server, :oauth_github_client_secret, "gh-secret")
      put_allowlist("github:ao:operator")

      # /user/emails は /user を含むので、先に並べた方が優先される。
      OAuthTestAdapter.install([
        {"/login/oauth/access_token", 200,
         %{"access_token" => @provider_token, "token_type" => "bearer"}},
        {"/user/emails", 200,
         [%{"email" => "ao@example.com", "primary" => true, "verified" => true}]},
        {"/user", 200, %{"id" => 42, "login" => "ao", "name" => "ao"}}
      ])

      conn = get(conn, "/auth/github")
      %{params: %{state: state}} = get_session(conn, "oauth_session_params")
      conn = get(conn, "/auth/github/callback", %{"code" => "auth-code", "state" => state})

      assert redirected_to(conn) == "/index.html"
      assert get_session(conn, "oauth_identity") == %{provider: "github", uid: "ao"}
      refute inspect(conn.resp_cookies) =~ @provider_token
    end

    test "token 交換が失敗すれば provider_error", %{conn: conn} do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")

      OAuthTestAdapter.install([
        {"/apps/oauth2/api/v1/token", 401, %{"error" => "invalid_client"}}
      ])

      conn = callback(conn)

      assert redirected_to(conn) == "/index.html?auth_error=provider_error"
      assert get_session(conn, "oauth_identity") == nil
    end
  end

  describe "login return" do
    setup do
      configure_nextcloud()
      put_allowlist("nextcloud:ao:operator")
      stub_provider()
      :ok
    end

    test "the start binds the client independently of the default and callback", %{conn: conn} do
      original = Application.fetch_env!(:kaoiro_server, :default_client)
      on_exit(fn -> Application.put_env(:kaoiro_server, :default_client, original) end)
      Application.put_env(:kaoiro_server, :default_client, :web)

      for {query, page} <- [
            {%{}, "/index.html"},
            {%{client: "dashboard"}, "/index.html"},
            {%{client: "//other.test"}, "/index.html"},
            {%{client: "web"}, "/web/index.html"},
            {%{client: "web", device: "1"}, "/device?resume=1#_"}
          ] do
        started = get(conn, "/auth/nextcloud", query)
        %{params: %{state: state}} = get_session(started, "oauth_session_params")
        path = "/auth/nextcloud/callback"
        params = %{code: "c", state: state, client: "dashboard"}
        result = get(recycle(started), path, params)
        assert redirected_to(result) == page
        assert get_session(result, "oauth_identity") == %{provider: "nextcloud", uid: "ao"}
        refute get_session(result, "oauth_session_params")

        replay = get(recycle(result), path, params)
        assert redirected_to(replay) == "/web/index.html?auth_error=invalid_state"
      end
    end

    test "/web login errors use the stored target and consume the state", %{conn: conn} do
      put_allowlist("nextcloud:other:viewer")

      for {params, reason} <- [
            {%{error: "access_denied"}, "provider_error"},
            {%{code: "c", state: "wrong"}, "invalid_state"},
            {%{code: "c"}, "not_allowed"}
          ] do
        started = get(conn, "/auth/nextcloud?client=web")
        %{params: %{state: state}} = get_session(started, "oauth_session_params")

        failed =
          get(recycle(started), "/auth/nextcloud/callback", Map.put_new(params, :state, state))

        assert redirected_to(failed) == "/web/index.html?auth_error=#{reason}"
        refute get_session(failed, "oauth_identity")
        refute get_session(failed, "oauth_session_params")
      end
    end

    test "only the start selects a fixed page, without changing the provider callback", %{
      conn: conn
    } do
      for {selector, location} <- [{"1", "/device?resume=1#_"}, {"//other.test", "/index.html"}] do
        started = get(conn, "/auth/nextcloud", %{device: selector, return_to: "//other.test"})

        query =
          started |> redirected_to() |> URI.parse() |> Map.fetch!(:query) |> URI.decode_query()

        path = "/auth/nextcloud/callback"
        assert query["redirect_uri"] == KaoiroServerWeb.Endpoint.url() <> path
        params = %{state: query["state"], code: "c", device: "1", return_to: "//other.test"}
        completed = get(recycle(started), path, params)
        assert redirected_to(completed) == location
        assert get_session(completed, "oauth_identity") == %{provider: "nextcloud", uid: "ao"}
        assert get_session(completed, "oauth_session_params") == nil

        assert redirected_to(get(recycle(completed), path, params)) ==
                 "/index.html?auth_error=invalid_state"
      end
    end

    test "a failed start preserves a pending login and returns to its own page", %{conn: conn} do
      # Only Nextcloud is stubbed. Google's discovery request fails.
      Application.put_env(:kaoiro_server, :oauth_google_client_id, "g-id")
      Application.put_env(:kaoiro_server, :oauth_google_client_secret, "g-test")

      for {query, page} <- [
            {"", "/index.html?auth_error=provider_error"},
            {"?client=web", "/web/index.html?auth_error=provider_error"},
            {"?device=1", "/device?resume=1&auth_error=provider_error#_"}
          ] do
        first = start_flow(conn)
        %{params: %{state: state}} = get_session(first, "oauth_session_params")
        failed = get(recycle(first), "/auth/google" <> query)
        assert redirected_to(failed) == page
        assert get_resp_header(failed, "set-cookie") == []

        result = get(recycle(failed), "/auth/nextcloud/callback", %{state: state, code: "c"})
        assert redirected_to(result) == "/index.html"
        assert get_session(result, "oauth_identity") == %{provider: "nextcloud", uid: "ao"}
      end
    end

    test "a mismatched provider returns to the device page without login", %{conn: conn} do
      Application.put_env(:kaoiro_server, :oauth_github_client_id, "gh-id")
      Application.put_env(:kaoiro_server, :oauth_github_client_secret, "gh-test")
      first = get(conn, "/auth/nextcloud?device=1")
      %{params: %{state: state}} = get_session(first, "oauth_session_params")
      failed = get(recycle(first), "/auth/github/callback", %{state: state, code: "c"})
      assert redirected_to(failed) == "/device?resume=1&auth_error=invalid_state#_"
      refute get_session(failed, "oauth_identity")
      refute get_session(failed, "oauth_session_params")
    end

    test "a state must match the same browser's most recent start", %{conn: conn} do
      first = start_flow(conn)
      %{params: %{state: state}} = get_session(first, "oauth_session_params")
      second = get(recycle(first), "/auth/nextcloud?device=1")
      %{params: %{state: next}} = get_session(second, "oauth_session_params")
      path = "/auth/nextcloud/callback"
      forged = get(recycle(second), path, %{state: state, code: "c"})
      assert redirected_to(forged) == "/device?resume=1&auth_error=invalid_state#_"
      refute get_session(forged, "oauth_identity")

      for browser <- [build_conn(), recycle(forged)] do
        rejected = get(browser, path, %{state: next, code: "c", device: "1"})
        assert redirected_to(rejected) == "/index.html?auth_error=invalid_state"
        refute get_session(rejected, "oauth_identity")
      end
    end

    test "errors return to the page and a missing binding never resumes", %{conn: conn} do
      put_allowlist("nextcloud:other:viewer")

      for {param, error} <- [
            {%{code: "c"}, "not_allowed"},
            {%{error: "access_denied"}, "provider_error"}
          ] do
        started = get(conn, "/auth/nextcloud?device=1")
        %{params: %{state: state}} = get_session(started, "oauth_session_params")
        failed = get(recycle(started), "/auth/nextcloud/callback", Map.put(param, :state, state))
        assert redirected_to(failed) == "/device?resume=1&auth_error=#{error}#_"
        refute get_session(failed, "oauth_session_params")
      end

      original = Application.fetch_env!(:kaoiro_server, :serve_dashboard)
      on_exit(fn -> Application.put_env(:kaoiro_server, :serve_dashboard, original) end)
      Application.put_env(:kaoiro_server, :serve_dashboard, false)

      assert redirected_to(get(conn, "/auth/nextcloud/callback")) ==
               "/device?auth_error=invalid_state#_"
    end
  end

  # A canned error page with the same made-up token, so the error the controller
  # gets carries it. The stub does not read the request.
  @error_page %{"request" => "Authorization: Bearer #{@provider_token}"}

  describe "the provider access token" do
    setup do
      level = Logger.level()
      on_exit(fn -> Logger.configure(level: level) end)
      # The test build hides lines that production writes.
      Logger.configure(level: :debug)
      configure_nextcloud()
      %{uid: "token-probe-#{System.unique_integer([:positive])}"}
    end

    for {login, allowed, failure, target, line} <- [
          {"accepted", true, nil, "", "OAuth login: user_id="},
          {"refused", false, nil, "?auth_error=not_allowed", "OAuth login rejected"},
          {"failed", true, @error_page, "?auth_error=provider_error", "OAuth callback failed"}
        ] do
      @tag allowed: allowed, failure: failure, target: target, logged: line
      test "is in neither the log nor the users store when a login is #{login}",
           %{conn: conn, uid: uid, failure: failure} = context do
        put_allowlist(if context.allowed, do: "nextcloud:#{uid}:operator", else: "")
        stub_provider(uid, failure)

        {conn, log} = with_log(fn -> callback(conn) end)

        assert redirected_to(conn) == "/index.html" <> context.target
        assert log =~ context.logged
        refute log =~ @provider_token

        rows = :dets.match_object(Users, :_)
        stored? = Enum.any?(rows, fn {_id, user} -> user.source == {:oauth, "nextcloud", uid} end)
        assert stored? == (context.target == "")
        refute inspect(rows, limit: :infinity, printable_limit: :infinity) =~ @provider_token

        if failure do
          params = %{"code" => "auth-code", "state" => "s"}
          assert {:error, error} = OAuth.callback("nextcloud", params, %{state: "s"})
          assert inspect(error) =~ @provider_token
        end
      end
    end
  end

  # Runs the whole flow: start it to mint the state, then hand that state
  # back on the callback the way the provider would.
  defp callback(conn) do
    conn = start_flow(conn)
    %{params: %{state: state}} = get_session(conn, "oauth_session_params")

    get(conn, "/auth/nextcloud/callback", %{"code" => "auth-code", "state" => state})
  end

  defp start_flow(conn), do: get(conn, "/auth/nextcloud")

  defp stub_provider(uid \\ "ao", failure \\ nil) do
    OAuthTestAdapter.install([
      {"/apps/oauth2/api/v1/token", 200,
       %{"access_token" => @provider_token, "token_type" => "bearer"}},
      {"/ocs/v2.php/cloud/user", if(failure, do: 500, else: 200),
       failure ||
         %{
           "ocs" => %{
             "meta" => %{"status" => "ok", "statuscode" => 200},
             "data" => %{"id" => uid, "display-name" => uid, "email" => "ao@example.com"}
           }
         }}
    ])
  end

  defp configure_nextcloud do
    Application.put_env(:kaoiro_server, :oauth_nextcloud_client_id, "nc-id")
    Application.put_env(:kaoiro_server, :oauth_nextcloud_client_secret, "nc-secret")
    Application.put_env(:kaoiro_server, :oauth_nextcloud_base_url, "https://cloud.test")
  end

  defp clear_env do
    Enum.each(@env_keys, &Application.delete_env(:kaoiro_server, &1))
    Application.delete_env(:kaoiro_server, :oauth_github_client_id)
    Application.delete_env(:kaoiro_server, :oauth_github_client_secret)
  end
end
