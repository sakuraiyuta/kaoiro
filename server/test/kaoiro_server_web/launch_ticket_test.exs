defmodule KaoiroServerWeb.LaunchTicketTest do
  use KaoiroServerWeb.ConnCase, async: false

  import ExUnit.CaptureIO
  import ExUnit.CaptureLog
  import KaoiroServer.OAuthAllowlistFixture

  alias KaoiroServer.{Auth, LaunchTicket}
  alias KaoiroServerWeb.ClientSocket

  @day 86_400

  setup do
    # ExUnit includes the test name in tmp_dir, too long for a Unix socket.
    id = Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)
    dir = Path.join(System.tmp_dir!(), "launch-" <> id)
    File.mkdir!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)
    File.chmod!(dir, 0o700)

    for key <- [:client_tokens, :standalone, :default_client] do
      old = Application.fetch_env(:kaoiro_server, key)

      on_exit(fn ->
        case old do
          {:ok, value} -> Application.put_env(:kaoiro_server, key, value)
          :error -> Application.delete_env(:kaoiro_server, key)
        end
      end)
    end

    Application.put_env(:kaoiro_server, :client_tokens, "fixture:admin")
    {:ok, tmp_dir: dir}
  end

  defp start(dir) do
    Application.put_env(:kaoiro_server, :standalone, true)
    start_supervised!({LaunchTicket, directory: dir})
  end

  defp issue(dir) do
    line = capture_io(fn -> LaunchTicket.print!(dir) end)
    assert <<code::binary-size(43), "\n">> = line
    assert {:ok, <<_::256>>} = Base.url_decode64(code, padding: false)
    code
  end

  defp redeem(code, session \\ %{}),
    do: build_conn() |> init_test_session(session) |> get("/?launch_ticket=" <> code)

  defp refused(conn) do
    assert redirected_to(conn) == "/index.html"
    assert get_session(conn, "client_token") == nil
    assert get_resp_header(conn, "set-cookie") == []
  end

  test "regular deployments keep token login and do not issue codes", %{tmp_dir: dir} do
    refute LaunchTicket.enabled?()
    assert LaunchTicket in KaoiroServer.Application.children()
    assert :ignore = LaunchTicket.start_link(directory: dir)
    assert_raise RuntimeError, fn -> LaunchTicket.print!(dir) end
    methods = get(build_conn(), "/session/auth-methods") |> json_response(200)
    assert methods["token"]
    refute Map.has_key?(methods, "standalone")
    refused(redeem("missing"))
    assert get_session(get(build_conn(), "/?token=fixture"), "client_token") == "fixture"
  end

  test "web selection redeems a launch ticket and drops the query", %{tmp_dir: dir} do
    Application.put_env(:kaoiro_server, :default_client, :web)
    start(dir)
    conn = redeem(issue(dir))
    assert redirected_to(conn) == "/web/index.html"
    assert get_resp_header(conn, "cache-control") == ["no-store"]
    assert get_session(conn, "client_token")
  end

  test "one fresh browser obtains the admin session", %{tmp_dir: dir} do
    start(dir)
    methods = get(build_conn(), "/session/auth-methods") |> json_response(200)
    assert %{"standalone" => true, "token" => false} = methods
    code = issue(dir)
    assert {:error, :unauthorized} = Auth.client_role(code)

    clients = for _ <- 1..2, do: Task.async(fn -> receive do: (:go -> redeem(code)) end)
    for client <- clients, do: send(client.pid, :go)

    assert {[winner], [loser]} =
             clients
             |> Task.await_many()
             |> Enum.split_with(&get_session(&1, "client_token"))

    refused(loser)
    refused(redeem(code))
    assert redirected_to(winner) == "/index.html"
    assert get_resp_header(winner, "cache-control") == ["no-store"]
    response = winner |> recycle() |> get("/session/ticket") |> json_response(200)

    assert {:ok, %{credential: token}} =
             Phoenix.Token.decrypt(winner, "client_ws", response["ticket"])

    assert :admin = ClientSocket.role_for({:token, token})
  end

  test "bad guesses do not consume a code or use token login", %{tmp_dir: dir} do
    start(dir)
    code = issue(dir)

    for bad <- ["", String.duplicate("a", 43), "wrong&token=fixture"] do
      refused(redeem(bad))
    end

    refused(get(build_conn(), "/?launch_ticket[]=x&token=fixture"))
    assert get_session(redeem(code), "client_token") == "fixture"
  end

  test "reissue replaces the digest and expiry rejects it", %{tmp_dir: dir} do
    start(dir)
    before = System.monotonic_time(:millisecond)
    old = issue(dir)
    code = issue(dir)
    refused(redeem(old))
    assert [{:pending, digest, deadline}] = :ets.tab2list(LaunchTicket)
    assert digest == :crypto.hash(:sha256, code)
    # The link says 3 minutes.
    assert deadline >= before + 180_000
    assert deadline <= System.monotonic_time(:millisecond) + 180_000
    :ets.update_element(LaunchTicket, :pending, {3, System.monotonic_time(:millisecond)})
    refused(redeem(code))

    code = issue(dir)
    :ets.update_element(LaunchTicket, :pending, {3, System.monotonic_time(:millisecond) + 1_000})
    assert get_session(redeem(code), "client_token") == "fixture"
    refused(redeem(code))
  end

  test "owner loss and restart invalidate all pending tickets", %{tmp_dir: dir} do
    start(dir)
    code = issue(dir)
    stop_supervised!(LaunchTicket)
    refused(redeem(code))
    start(dir)
    refused(redeem(code))
    assert get_session(redeem(issue(dir)), "client_token") == "fixture"
  end

  test "a working session survives success and rejection", %{tmp_dir: dir} do
    start(dir)
    put_allowlist("github:a:operator")

    for credential <- [
          %{"client_token" => "fixture"},
          %{"oauth_identity" => %{provider: "github", uid: "a"}}
        ],
        input <- [issue(dir), "wrong"] do
      session = signed_in(credential, @day)
      assert get_session(redeem(input, session)) == session
    end
  end

  test "one link replaces a session that no longer works", %{tmp_dir: dir} do
    start(dir)

    for session <- [
          signed_in(%{"client_token" => "fixture"}, 30 * @day),
          %{"client_token" => "fixture"},
          signed_in(%{"client_token" => "stale"}),
          signed_in(%{"oauth_identity" => %{provider: "github", uid: "a"}})
        ] do
      assert get_session(redeem("wrong", session)) == session

      code = issue(dir)
      conn = redeem(code, session)
      assert %{"client_token" => "fixture", "login_at" => _} = get_session(conn)
      refute get_session(conn, "oauth_identity")
      assert conn |> recycle() |> get("/session/ticket") |> json_response(200)
      refused(redeem(code))
    end
  end

  test "no issuer for a missing or ambiguous admin", %{tmp_dir: dir} do
    Application.put_env(:kaoiro_server, :standalone, true)

    for tokens <- ["", "a:viewer", "a:admin,b:admin", "a:admin,b:viewer"] do
      Application.put_env(:kaoiro_server, :client_tokens, tokens)
      assert {:error, _} = start_supervised({LaunchTicket, directory: dir})
    end
  end

  test "refuse a public directory or an unrelated file", %{tmp_dir: dir} do
    Application.put_env(:kaoiro_server, :standalone, true)
    File.chmod!(dir, 0o755)
    assert {:error, _} = start_supervised({LaunchTicket, directory: dir})
    File.chmod!(dir, 0o700)
    path = Path.join(dir, "launch.sock")
    File.write!(path, "keep")
    assert {:error, _} = start_supervised({LaunchTicket, directory: dir})
    assert File.read!(path) == "keep"
  end

  test "log filtering covers the launch parameter", %{tmp_dir: dir} do
    start(dir)
    code = issue(dir)

    assert Phoenix.Logger.filter_values(%{"launch_ticket" => code}) ==
             %{"launch_ticket" => "[FILTERED]"}

    level = Logger.level()
    Logger.configure(level: :info)
    on_exit(fn -> Logger.configure(level: level) end)

    log = capture_log(fn -> redeem(code) end)
    assert log =~ "GET /"
    refute log =~ code
  end
end
