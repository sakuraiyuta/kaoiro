defmodule KaoiroServerWeb.ClientSocketTest do
  # Mutates :client_tokens; calls connect/3 directly (ADR-0013).
  use ExUnit.Case, async: false

  import KaoiroServer.OAuthAllowlistFixture

  alias KaoiroServer.TestTimeouts
  alias KaoiroServerWeb.ClientSocket

  # The tests below use logins that end in up to two seconds.
  @login_end_timeout 2_000 + TestTimeouts.slow_path()

  setup do
    clear_env()
    on_exit(&clear_env/0)
  end

  defp clear_env do
    Application.delete_env(:kaoiro_server, :client_tokens)
    Application.delete_env(:kaoiro_server, :oauth_allowlist_path)
  end

  test "the session cookie alone does not authenticate (issue #942)" do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")
    info = %{session: %{"client_token" => "tok-op", "login_at" => now()}}

    assert :error = ClientSocket.connect(%{}, %Phoenix.Socket{}, info)
  end

  test "a raw token param authenticates without a ticket" do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-v:viewer")

    assert {:ok, socket} =
             ClientSocket.connect(%{"token" => "tok-v"}, %Phoenix.Socket{}, %{})

    assert socket.assigns.role == :viewer
  end

  test "ticket が token param より優先される (解決順)" do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator,tok-v:viewer")
    socket = %Phoenix.Socket{endpoint: KaoiroServerWeb.Endpoint}
    ticket = ticket("tok-op")

    assert {:ok, authed} =
             ClientSocket.connect(
               %{"ticket" => ticket, "token" => "tok-v"},
               socket,
               %{}
             )

    assert authed.assigns.role == :operator
  end

  test "どちらにも token が無ければ拒否する (fail-closed)" do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")
    assert :error = ClientSocket.connect(%{}, %Phoenix.Socket{}, %{})
  end

  test "短命チケットの param で認証する (ADR-0013 reload 経路)" do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")
    socket = %Phoenix.Socket{endpoint: KaoiroServerWeb.Endpoint}
    ticket = ticket("tok-op")

    assert {:ok, authed} = ClientSocket.connect(%{"ticket" => ticket}, socket, %{})
    assert authed.assigns.role == :operator
  end

  test "改竄チケットは拒否する (fail-closed)" do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")
    socket = %Phoenix.Socket{endpoint: KaoiroServerWeb.Endpoint}

    assert :error = ClientSocket.connect(%{"ticket" => "garbage"}, socket, %{})
  end

  test "認証成功で token 由来の socket id を割り当て id/1 で公開する (#47)" do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")

    assert {:ok, socket} = connect_ticket("tok-op")
    assert socket.assigns.socket_id == KaoiroServer.Auth.socket_id("tok-op")
    # id/1 surfaces it so Endpoint.disconnect can target this socket.
    assert ClientSocket.id(socket) == socket.assigns.socket_id
  end

  describe "OAuth identity (ADR-0042)" do
    test "resolves the ticket's identity to its allow-list role" do
      put_allowlist("nextcloud:ao:operator")

      assert {:ok, socket} = connect_ticket(identity())
      assert socket.assigns.role == :operator
      assert socket.assigns.socket_id == KaoiroServer.Auth.oauth_socket_id("nextcloud", "ao")
    end

    test "role 省略のエントリは viewer になる" do
      put_allowlist("nextcloud:ao")

      assert {:ok, socket} = connect_ticket(identity())
      assert socket.assigns.role == :viewer
    end

    test "許可リストに無い identity は拒否する (毎回再照合)" do
      put_allowlist("nextcloud:kuroe:operator")

      assert :error = connect_ticket(identity())
    end

    test "許可リスト未設定なら identity でも拒否する (fail-closed)" do
      assert :error = connect_ticket(identity())
    end

    test "identity は token 認証の設定に依存しない" do
      # :client_tokens 未設定 (token 認証は fail-closed) でも OAuth は通る。
      put_allowlist("nextcloud:ao:operator")

      assert {:ok, socket} = connect_ticket(identity())
      assert socket.assigns.role == :operator
    end

    test "token と identity の socket id は衝突しない" do
      refute KaoiroServer.Auth.oauth_socket_id("nextcloud", "ao") ==
               KaoiroServer.Auth.socket_id("nextcloud:ao")

      assert KaoiroServer.Auth.oauth_socket_id("nextcloud", "") == nil
      assert KaoiroServer.Auth.oauth_socket_id(nil, "ao") == nil
    end
  end

  # ふじ must-fix A (#148): 稼働中 socket の role 再解決のために raw token を
  # 抱えると、crash report / heap dump へ secret が戻る回帰になる。
  describe "credential の再解決可能形 (#148)" do
    test "socket assigns に raw token を残さない" do
      Application.put_env(:kaoiro_server, :client_tokens, "tok-secret:operator")

      assert {:ok, socket} =
               ClientSocket.connect(%{"token" => "tok-secret"}, %Phoenix.Socket{}, %{})

      # assigns 全体を文字列化しても token が出てこないこと (crash report が
      # 撮るのはこの形)。
      refute inspect(socket.assigns, limit: :infinity) =~ "tok-secret"
      assert {:token_fingerprint, fingerprint} = socket.assigns.credential
      assert fingerprint == KaoiroServer.Auth.socket_id("tok-secret")
    end

    test "fingerprint からの再解決が降格と剥奪に追従する" do
      Application.put_env(:kaoiro_server, :client_tokens, "tok-secret:operator")

      {:ok, socket} =
        ClientSocket.connect(%{"token" => "tok-secret"}, %Phoenix.Socket{}, %{})

      credential = socket.assigns.credential
      assert ClientSocket.role_for(credential) == :operator

      Application.put_env(:kaoiro_server, :client_tokens, "tok-secret:viewer")
      assert ClientSocket.role_for(credential) == :viewer

      Application.put_env(:kaoiro_server, :client_tokens, "tok-other:operator")
      assert ClientSocket.role_for(credential) == nil
    end

    test "未設定・不正な fingerprint は fail-closed" do
      assert KaoiroServer.Auth.client_role_by_fingerprint("client_socket:xxx") ==
               {:error, :unauthorized}

      assert KaoiroServer.Auth.client_role_by_fingerprint(nil) ==
               {:error, :unauthorized}

      Application.put_env(:kaoiro_server, :client_tokens, "tok-secret:operator")

      assert KaoiroServer.Auth.client_role_by_fingerprint("") ==
               {:error, :unauthorized}
    end
  end

  # issue #942
  describe "the end of the login" do
    setup do
      Application.put_env(:kaoiro_server, :client_tokens, "tok-op:operator")
    end

    test "a ticket connects only before it" do
      assert {:ok, socket} = connect_ticket("tok-op", now() + 5)
      assert socket.assigns.login_ends_at in (now() + 3)..(now() + 5)
      assert :error = connect_ticket("tok-op", now())
      assert :error = connect_ticket("tok-op", now() - 1)
    end

    test "a ticket without a usable end is refused" do
      for value <- [nil, "1", 1.5], do: assert(:error = connect_ticket("tok-op", value))
      old = Phoenix.Token.encrypt(KaoiroServerWeb.Endpoint, "client_ws", "tok-op")
      assert :error = connect(%{"ticket" => old})
    end

    test "the open socket stops itself, and only itself" do
      Phoenix.PubSub.subscribe(KaoiroServer.PubSub, KaoiroServer.Auth.socket_id("tok-op"))
      {:ok, socket} = connect_ticket("tok-op", now() + 2)
      {:ok, state} = ClientSocket.init({%{}, %{socket | id: nil}})
      ends_at = socket.assigns.login_ends_at
      refute_receive {:login_check, _ends_at}, 500
      assert_receive {:login_check, ^ends_at} = check, @login_end_timeout
      assert now() >= ends_at
      assert {:stop, {:shutdown, :disconnected}, ^state} = ClientSocket.handle_info(check, state)
      refute_received %Phoenix.Socket.Broadcast{event: "disconnect"}
    end

    test "a check that comes too early waits again, at most ten minutes" do
      ends_at = now() + 2
      assert {:ok, :state} = ClientSocket.handle_info({:login_check, ends_at}, :state)
      assert_receive {:login_check, ^ends_at}, @login_end_timeout

      waits =
        for left <- [2_592_000, 601, 600, 599, 1, 0, -5], do: ClientSocket.login_check_ms(left, 0)

      assert waits == [600_000, 600_000, 600_000, 599_000, 1000, 0, 0]
    end

    test "a newer login of the same person keeps answering" do
      old = open_socket(now() + 2)
      new = open_socket(now() + 3600)
      on_exit(fn -> Process.exit(new, :kill) end)
      assert {old_id, new_id} = {ask(old), ask(new)}
      assert old_id == new_id

      ref = Process.monitor(old)
      assert_receive {:DOWN, ^ref, :process, ^old, {:shutdown, :disconnected}}, @login_end_timeout
      assert ask(new) == new_id
    end

    test "a raw token has no login and no end" do
      {:ok, socket} = connect(%{"token" => "tok-op"})
      assert socket.assigns.login_ends_at == nil
      {:ok, _state} = ClientSocket.init({%{}, %{socket | id: nil}})
      refute_receive {:login_check, _ends_at}, 100
    end
  end

  # Runs one connection the way a transport does, through the public callbacks.
  defp open_socket(ends_at) do
    endpoint = KaoiroServerWeb.Endpoint
    serializer = [{Phoenix.Socket.V2.JSONSerializer, "~> 2.0.0"}]

    {:ok, state} =
      ClientSocket.connect(%{
        endpoint: endpoint,
        transport: :websocket,
        options: [serializer: serializer],
        params: %{"vsn" => "2.0.0", "ticket" => ticket("tok-op", ends_at)},
        connect_info: %{}
      })

    spawn(fn ->
      {:ok, state} = ClientSocket.init(state)
      serve(state)
    end)
  end

  defp serve(state) do
    receive do
      {:ask, from} ->
        heartbeat = ~s([null,"1","phoenix","heartbeat",{}])

        {:reply, :ok, {:text, reply}, state} =
          ClientSocket.handle_in({heartbeat, opcode: :text}, state)

        send(from, {:answer, self(), IO.iodata_to_binary(reply), ClientSocket.id(elem(state, 1))})
        serve(state)

      message ->
        case ClientSocket.handle_info(message, state) do
          {:stop, reason, _state} -> exit(reason)
          {_ok_or_push, state} -> serve(state)
        end
    end
  end

  defp ask(socket) do
    send(socket, {:ask, self()})
    assert_receive {:answer, ^socket, reply, id}, TestTimeouts.out_of_band()
    assert reply =~ ~s("status":"ok")
    id
  end

  defp now, do: System.system_time(:second)

  defp ticket(credential, ends_at \\ System.system_time(:second) + 3600) do
    payload = %{credential: credential, login_ends_at: ends_at}
    Phoenix.Token.encrypt(KaoiroServerWeb.Endpoint, "client_ws", payload)
  end

  defp connect(params),
    do: ClientSocket.connect(params, %Phoenix.Socket{endpoint: KaoiroServerWeb.Endpoint}, %{})

  defp connect_ticket(credential), do: connect(%{"ticket" => ticket(credential)})

  defp connect_ticket(credential, ends_at),
    do: connect(%{"ticket" => ticket(credential, ends_at)})

  defp identity, do: %{provider: "nextcloud", uid: "ao"}
end
