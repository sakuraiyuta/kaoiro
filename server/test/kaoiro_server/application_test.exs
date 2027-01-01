defmodule KaoiroServer.ApplicationTest do
  # verify_plain_http_config!/0 compares the compile-baked
  # :plain_http_build flag (set only by config/prod.exs) with the runtime
  # KAOIRO_PLAIN_HTTP env var. Mutates global app env + System env that
  # no other test reads, but keep async: false to avoid interleaving.
  use ExUnit.Case, async: false

  setup do
    on_exit(fn ->
      Application.delete_env(:kaoiro_server, :plain_http_build)
      System.delete_env("KAOIRO_PLAIN_HTTP")
    end)
  end

  # This case requires the selected entry to be absent.
  if File.regular?(Application.app_dir(:kaoiro_server, "priv/static/web/index.html")) do
    @tag skip: "The local kaoiro-client.web build includes the entry under test"
  end

  test "start/2 refuses to start without the selected /web entry" do
    original = Application.fetch_env!(:kaoiro_server, :default_client)
    on_exit(fn -> Application.put_env(:kaoiro_server, :default_client, original) end)
    Application.put_env(:kaoiro_server, :default_client, :web)

    assert_raise RuntimeError, ~r/KAOIRO_DEFAULT_CLIENT=web requires/, fn ->
      KaoiroServer.Application.start(:normal, [])
    end
  end

  @tag :tmp_dir
  test "startup requires a regular /web entry only when selected and served", %{tmp_dir: dir} do
    for key <- [:default_client, :serve_dashboard] do
      original = Application.fetch_env!(:kaoiro_server, key)
      on_exit(fn -> Application.put_env(:kaoiro_server, key, original) end)
    end

    Application.put_env(:kaoiro_server, :serve_dashboard, true)
    Application.put_env(:kaoiro_server, :default_client, :dashboard)
    assert :ok = KaoiroServer.Application.verify_default_client!(dir)

    Application.put_env(:kaoiro_server, :default_client, :web)
    Application.put_env(:kaoiro_server, :serve_dashboard, false)
    assert :ok = KaoiroServer.Application.verify_default_client!(dir)

    Application.put_env(:kaoiro_server, :serve_dashboard, true)
    entry = Path.join(dir, "web/index.html")

    File.mkdir_p!(entry)

    for root <- [dir, Path.join(dir, "missing")] do
      error =
        assert_raise RuntimeError,
                     ~r|KAOIRO_DEFAULT_CLIENT=web requires priv/static/web/index.html|,
                     fn ->
                       KaoiroServer.Application.verify_default_client!(root)
                     end

      assert error.message =~ "Set KAOIRO_DEFAULT_CLIENT=dashboard"
    end

    File.rmdir!(entry)
    File.write!(entry, "client")
    assert :ok = KaoiroServer.Application.verify_default_client!(dir)
  end

  test "dev/test (flag 未設定) では env の値に関わらず :ok" do
    Application.delete_env(:kaoiro_server, :plain_http_build)
    System.put_env("KAOIRO_PLAIN_HTTP", "true")

    assert KaoiroServer.Application.verify_plain_http_config!() == :ok
  end

  test "build と runtime が一致すれば :ok" do
    Application.put_env(:kaoiro_server, :plain_http_build, true)
    System.put_env("KAOIRO_PLAIN_HTTP", "true")
    assert KaoiroServer.Application.verify_plain_http_config!() == :ok

    Application.put_env(:kaoiro_server, :plain_http_build, false)
    System.delete_env("KAOIRO_PLAIN_HTTP")
    assert KaoiroServer.Application.verify_plain_http_config!() == :ok
  end

  test "TLS build を KAOIRO_PLAIN_HTTP=true で起動すると raise" do
    Application.put_env(:kaoiro_server, :plain_http_build, false)
    System.put_env("KAOIRO_PLAIN_HTTP", "true")

    assert_raise RuntimeError, ~r/KAOIRO_PLAIN_HTTP mismatch/, fn ->
      KaoiroServer.Application.verify_plain_http_config!()
    end
  end

  test "plain-HTTP build を env なしで起動すると raise" do
    Application.put_env(:kaoiro_server, :plain_http_build, true)
    System.delete_env("KAOIRO_PLAIN_HTTP")

    assert_raise RuntimeError, ~r/KAOIRO_PLAIN_HTTP mismatch/, fn ->
      KaoiroServer.Application.verify_plain_http_config!()
    end
  end
end
