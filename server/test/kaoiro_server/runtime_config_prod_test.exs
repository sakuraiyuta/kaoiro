defmodule KaoiroServer.RuntimeConfigProdTest do
  # Evaluates config/runtime.exs directly via Config.Reader against a
  # :prod env, so it exercises the same fail-fast raises a real release
  # boot hits (issue #134) without building one. Mutates process-wide
  # System env vars (PHX_HOST / SECRET_KEY_BASE / KAOIRO_BIND_IP) that no
  # other test reads, but keep this file async: false to avoid any
  # cross-test interleaving of that global state.
  use ExUnit.Case, async: false

  @runtime_exs Path.join([__DIR__, "..", "..", "config", "runtime.exs"])
  @prod_exs Path.join([__DIR__, "..", "..", "config", "prod.exs"])
  @valid_secret String.duplicate("a", 64)

  setup do
    on_exit(fn ->
      System.delete_env("PHX_HOST")
      System.delete_env("SECRET_KEY_BASE")
      System.delete_env("KAOIRO_BIND_IP")
      System.delete_env("KAOIRO_PLAIN_HTTP")
      System.delete_env("PORT")
      System.delete_env("KAOIRO_TRUSTED_WEB_ORIGINS")
    end)
  end

  describe "PHX_HOST (issue #134)" do
    test "未設定なら fail-fast する" do
      System.put_env("SECRET_KEY_BASE", @valid_secret)
      System.delete_env("PHX_HOST")

      assert_raise RuntimeError, ~r/PHX_HOST is missing/, fn ->
        Config.Reader.read!(@runtime_exs, env: :prod)
      end
    end

    test "設定済みなら endpoint url host に反映される" do
      System.put_env("SECRET_KEY_BASE", @valid_secret)
      System.put_env("PHX_HOST", "example.org")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      endpoint_config = config[:kaoiro_server][KaoiroServerWeb.Endpoint]

      assert endpoint_config[:url][:host] == "example.org"
    end
  end

  test "KAOIRO_DEFAULT_CLIENT defaults to web only in production" do
    name = "KAOIRO_DEFAULT_CLIENT"
    previous = System.get_env(name)

    on_exit(fn ->
      if previous, do: System.put_env(name, previous), else: System.delete_env(name)
    end)

    System.put_env("SECRET_KEY_BASE", @valid_secret)
    System.put_env("PHX_HOST", "example.org")

    for {env, default} <- [prod: :web, dev: :dashboard, test: :dashboard],
        {value, expected} <- [
          {nil, default},
          {"", default},
          {"dashboard", :dashboard},
          {"web", :web}
        ] do
      if value, do: System.put_env(name, value), else: System.delete_env(name)

      config = Config.Reader.read!(@runtime_exs, env: env)
      assert config[:kaoiro_server][:default_client] == expected
    end

    for value <- ["WEB", " web", "other"] do
      System.put_env(name, value)

      assert_raise RuntimeError, ~r/KAOIRO_DEFAULT_CLIENT must be dashboard or web/, fn ->
        Config.Reader.read!(@runtime_exs, env: :prod)
      end
    end
  end

  test "a blank VAPID key path leaves Web Push disabled" do
    env = "KAOIRO_PUSH_VAPID_KEY_PATH"
    previous = System.get_env(env)

    on_exit(fn ->
      if previous, do: System.put_env(env, previous), else: System.delete_env(env)
    end)

    System.put_env(env, "")
    refute Config.Reader.read!(@runtime_exs, env: :test)[:kaoiro_server][:push_vapid]

    System.put_env(env, "/test/vapid.pem")

    assert {"/test/vapid.pem", _} =
             Config.Reader.read!(@runtime_exs, env: :test)[:kaoiro_server][:push_vapid]
  end

  test "KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO is a whole second after 1970 began and up to now" do
    name = "KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO"
    on_exit(fn -> System.delete_env(name) end)

    read = fn value ->
      if value, do: System.put_env(name, value), else: System.delete_env(name)
      Config.Reader.read!(@runtime_exs, env: :test)[:kaoiro_server][:device_tokens_revoked_up_to]
    end

    for {value, seconds} <- [
          {nil, 0},
          {" ", 0},
          {"1970-01-01T00:00:01Z", 1},
          {"2026-01-02T03:04:05Z", 1_767_323_045},
          {"2026-01-02T12:04:05+09:00", 1_767_323_045}
        ],
        do: assert(read.(value) == seconds, inspect(value))

    future = DateTime.utc_now(:second) |> DateTime.add(1, :hour) |> DateTime.to_iso8601()

    for value <- [
          "1969-12-31T23:59:59Z",
          "1970-01-01T09:00:00+09:00",
          "2026-01-02T03:04:05.000Z",
          "2026-01-02T03:04:05",
          "2026-01-02",
          "1767323045",
          "now",
          future
        ] do
      error = assert_raise RuntimeError, fn -> read.(value) end
      assert error.message =~ inspect(value)
      assert error.message =~ ~r/the server's time, #{Date.utc_today().year}-/
    end
  end

  describe "KAOIRO_BIND_IP (issue #134)" do
    setup do
      System.put_env("SECRET_KEY_BASE", @valid_secret)
      System.put_env("PHX_HOST", "example.org")
      :ok
    end

    test "未設定なら prod 既定 (全インターフェース) のまま" do
      System.delete_env("KAOIRO_BIND_IP")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      endpoint_config = config[:kaoiro_server][KaoiroServerWeb.Endpoint]

      assert endpoint_config[:http][:ip] == {0, 0, 0, 0, 0, 0, 0, 0}
    end

    test "IPv4 を設定すると http.ip が上書きされる" do
      System.put_env("KAOIRO_BIND_IP", "192.168.1.10")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      endpoint_config = config[:kaoiro_server][KaoiroServerWeb.Endpoint]

      assert endpoint_config[:http][:ip] == {192, 168, 1, 10}
    end

    test "IPv6 を設定すると http.ip が上書きされる" do
      System.put_env("KAOIRO_BIND_IP", "::1")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      endpoint_config = config[:kaoiro_server][KaoiroServerWeb.Endpoint]

      assert endpoint_config[:http][:ip] == {0, 0, 0, 0, 0, 0, 0, 1}
    end

    test "不正な値は fail-fast する" do
      System.put_env("KAOIRO_BIND_IP", "not-an-ip")

      assert_raise RuntimeError, ~r/invalid KAOIRO_BIND_IP/, fn ->
        Config.Reader.read!(@runtime_exs, env: :prod)
      end
    end

    test ":dev では効かない (issue #134 review must-fix: dev.exs の loopback + " <>
           "既知の secret_key_base を KAOIRO_BIND_IP で誤って公開しないため)" do
      System.put_env("KAOIRO_BIND_IP", "0.0.0.0")

      # Only the :prod block reads KAOIRO_BIND_IP; runtime.exs's env-
      # agnostic top-level config sets `http: [port: ...]` only, so for
      # :dev the resulting http keyword list must carry no :ip key at
      # all — that leaves config/dev.exs's compile-time `ip: {127, 0, 0,
      # 1}}` (loopback) as the sole source of truth for dev's bind IP.
      config = Config.Reader.read!(@runtime_exs, env: :dev)
      endpoint_config = config[:kaoiro_server][KaoiroServerWeb.Endpoint]

      refute Keyword.has_key?(endpoint_config[:http] || [], :ip)
    end
  end

  describe "KAOIRO_PLAIN_HTTP (VPN 直結配備, 2026-07-26)" do
    test "plain-HTTP ビルドは force_ssl を落とし session_secure を無効化する" do
      System.put_env("KAOIRO_PLAIN_HTTP", "true")

      config = Config.Reader.read!(@prod_exs, env: :prod)

      refute Keyword.has_key?(
               config[:kaoiro_server][KaoiroServerWeb.Endpoint] || [],
               :force_ssl
             )

      assert config[:kaoiro_server][:session_secure] == false
      assert config[:kaoiro_server][:plain_http_build] == true
    end

    test "既定ビルドは force_ssl + Secure cookie のまま (現行挙動)" do
      System.delete_env("KAOIRO_PLAIN_HTTP")

      config = Config.Reader.read!(@prod_exs, env: :prod)
      endpoint_config = config[:kaoiro_server][KaoiroServerWeb.Endpoint]

      assert endpoint_config[:force_ssl][:rewrite_on] == [:x_forwarded_proto]
      assert config[:kaoiro_server][:session_secure] == true
      assert config[:kaoiro_server][:plain_http_build] == false
    end

    test "runtime: 未設定なら url は https/443 のまま" do
      System.put_env("SECRET_KEY_BASE", @valid_secret)
      System.put_env("PHX_HOST", "example.org")
      System.delete_env("KAOIRO_PLAIN_HTTP")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      url = config[:kaoiro_server][KaoiroServerWeb.Endpoint][:url]

      assert url[:scheme] == "https"
      assert url[:port] == 443
    end

    test "runtime: 設定時は url が http/PORT になる (check_origin 整合)" do
      System.put_env("SECRET_KEY_BASE", @valid_secret)
      System.put_env("PHX_HOST", "linux-host.example")
      System.put_env("KAOIRO_PLAIN_HTTP", "true")
      System.put_env("PORT", "8080")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      url = config[:kaoiro_server][KaoiroServerWeb.Endpoint][:url]

      assert url == [host: "linux-host.example", port: 8080, scheme: "http"]
    end
  end

  describe "check_origin (M1: scheme/port を含めた origin 固定)" do
    setup do
      System.put_env("SECRET_KEY_BASE", @valid_secret)
      System.put_env("PHX_HOST", "example.org")
      :ok
    end

    test "TLS 配備は https の公開 host + loopback の http を許可する" do
      System.delete_env("KAOIRO_PLAIN_HTTP")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      origins = config[:kaoiro_server][KaoiroServerWeb.Endpoint][:check_origin]

      # loopback は prod.exs が force_ssl から除外しているので http で来る
      # (dogfood)。それ以外の scheme/port は許可しない。
      assert origins == [
               "https://example.org",
               "http://localhost:4000",
               "http://127.0.0.1:4000"
             ]
    end

    test "plain-HTTP 配備は http の公開 host:PORT + loopback を許可する" do
      System.put_env("KAOIRO_PLAIN_HTTP", "true")
      System.put_env("PORT", "8080")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      origins = config[:kaoiro_server][KaoiroServerWeb.Endpoint][:check_origin]

      assert origins == [
               "http://example.org:8080",
               "http://localhost:8080",
               "http://127.0.0.1:8080"
             ]
    end

    test "KAOIRO_TRUSTED_WEB_ORIGINS adds to the check, not to the dashboard's own list" do
      own = ["https://example.org", "http://localhost:4000", "http://127.0.0.1:4000"]
      trusted = ["https://client.example", "http://localhost:5173"]

      for {value, added} <- [{"", []}, {Enum.join(trusted, ", "), trusted}] do
        System.put_env("KAOIRO_TRUSTED_WEB_ORIGINS", value)
        config = Config.Reader.read!(@runtime_exs, env: :prod)[:kaoiro_server]

        assert config[KaoiroServerWeb.Endpoint][:check_origin] == own ++ added
        assert config[:dashboard_origins] == own
        assert config[:trusted_web_origins] == added
      end
    end

    test "a malformed KAOIRO_TRUSTED_WEB_ORIGINS stops the boot, in :dev too" do
      System.put_env("KAOIRO_TRUSTED_WEB_ORIGINS", "https://client.example/")

      for env <- [:prod, :dev] do
        assert_raise RuntimeError, ~r/KAOIRO_TRUSTED_WEB_ORIGINS: "https:/, fn ->
          Config.Reader.read!(@runtime_exs, env: env)
        end
      end
    end

    test "既定の true (host のみ比較) にフォールバックしない" do
      System.delete_env("KAOIRO_PLAIN_HTTP")

      config = Config.Reader.read!(@runtime_exs, env: :prod)
      origins = config[:kaoiro_server][KaoiroServerWeb.Endpoint][:check_origin]

      assert is_list(origins)
      refute origins == true
    end
  end
end
