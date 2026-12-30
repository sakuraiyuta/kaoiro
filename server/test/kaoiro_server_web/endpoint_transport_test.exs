defmodule KaoiroServerWeb.EndpointTransportTest do
  use ExUnit.Case, async: false

  import KaoiroServer.OAuthAllowlistFixture

  alias KaoiroServer.DeviceAccessToken

  alias KaoiroServerWeb.{
    Endpoint,
    RunnerChannel,
    RunnerSocket,
    WrapperChannel,
    WrapperSocket
  }

  @config_dir Path.expand("../../config", __DIR__)
  @timeout 3_000

  setup do
    http = Keyword.merge(Endpoint.config(:http), ip: {127, 0, 0, 1}, port: 0)

    [spec] =
      Bandit.PhoenixAdapter.child_specs(Endpoint,
        otp_app: Endpoint.config(:otp_app),
        code_reloader: Endpoint.config(:code_reloader),
        http: http
      )

    listener = start_supervised!(spec)
    {:ok, {_ip, port}} = ThousandIsland.listener_info(listener)
    {:ok, port: port}
  end

  test "production runtime overrides preserve the HTTP/2 restriction" do
    overrides = %{
      "SECRET_KEY_BASE" => String.duplicate("a", 64),
      "PHX_HOST" => "example.invalid",
      "KAOIRO_BIND_IP" => "127.0.0.1",
      "PORT" => "4123"
    }

    saved = Map.new(overrides, fn {key, _value} -> {key, System.get_env(key)} end)
    System.put_env(overrides)

    try do
      base = Config.Reader.read!(Path.join(@config_dir, "config.exs"), env: :prod)
      runtime = Config.Reader.read!(Path.join(@config_dir, "runtime.exs"), env: :prod)
      config = Config.Reader.merge(base, runtime)
      http = config[:kaoiro_server][Endpoint][:http]

      assert http[:http_2_options][:enabled] == false
      assert http[:port] == 4123
      assert http[:ip] == {127, 0, 0, 1}
    after
      for {key, value} <- saved do
        if value, do: System.put_env(key, value), else: System.delete_env(key)
      end
    end
  end

  test "rejects HTTP/1.1 requests with userinfo in the absolute-form URI", %{port: port} do
    with_socket(port, fn socket ->
      :ok = :inet.setopts(socket, packet: :http_bin)

      :ok =
        :gen_tcp.send(socket, [
          "GET http://user@evil.example/api/health HTTP/1.1\r\n",
          "Host: localhost\r\n\r\n"
        ])

      assert {:ok, {:http_response, _version, 400, _reason}} =
               :gen_tcp.recv(socket, 0, @timeout)
    end)
  end

  test "accepts an absolute-form request whose authority matches the Host header", %{
    port: port
  } do
    with_socket(port, fn socket ->
      :ok = :inet.setopts(socket, packet: :http_bin)

      :ok =
        :gen_tcp.send(socket, [
          "GET http://localhost/api/health HTTP/1.1\r\n",
          "Host: localhost\r\n\r\n"
        ])

      assert {:ok, {:http_response, _version, 200, _reason}} =
               :gen_tcp.recv(socket, 0, @timeout)
    end)
  end

  test "the same listener serves HTTP/1.1 health and closes h2c without sending bytes", %{
    port: port
  } do
    response =
      Req.get!("http://127.0.0.1:#{port}/api/health",
        connect_options: [protocols: [:http1]],
        receive_timeout: @timeout,
        retry: false
      )

    assert response.status == 200
    assert response.body["status"] == "ok"

    with_socket(port, fn socket ->
      :ok =
        :gen_tcp.send(socket, [
          "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
          <<0::24, 4, 0, 0::32>>
        ])

      assert {:error, :closed} = :gen_tcp.recv(socket, 0, @timeout)
    end)
  end

  for {label, extension} <- [{"bare LF", ";a=b\nc=d"}, {"valid", ";a=b"}] do
    @extension extension
    @invalid label == "bare LF"
    @tag :bandit_chunk_extension
    test "#{label} chunk extension is checked before routing", %{port: port} do
      with_socket(port, fn socket ->
        :ok = :inet.setopts(socket, packet: :http_bin)

        :ok =
          :gen_tcp.send(socket, [
            "POST /api/health HTTP/1.1\r\nHost: localhost\r\n",
            "Content-Type: application/x-www-form-urlencoded\r\n",
            "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            "3",
            @extension,
            "\r\na=b\r\n0\r\n\r\n"
          ])

        assert {:ok, {:http_response, _version, status, _reason}} =
                 :gen_tcp.recv(socket, 0, @timeout)

        if @invalid do
          assert status == 400
        else
          # Plug.Parsers reads the body before the missing POST route produces 404.
          refute status == 400
        end
      end)
    end
  end

  describe "HTTP/1.1 WebSockets" do
    setup do
      saved = Application.fetch_env(:kaoiro_server, :client_tokens)
      token = Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)
      Application.put_env(:kaoiro_server, :client_tokens, "#{token}:viewer")

      on_exit(fn ->
        case saved do
          {:ok, value} -> Application.put_env(:kaoiro_server, :client_tokens, value)
          :error -> Application.delete_env(:kaoiro_server, :client_tokens)
        end
      end)

      {:ok, token: token}
    end

    for {path, handler, prefix} <- [
          {"/wrapper", WrapperSocket, "wrapper:"},
          {"/runner", RunnerSocket, "runner:"},
          {"/client", KaoiroServerWeb.ClientSocket, "agents:"}
        ],
        vsn <- ["1.0.0", "2.0.0"] do
      @tag :frame_decode
      test "#{path} #{vsn} keeps its join across decoder errors", %{port: port, token: token} do
        path = unquote(path)
        vsn = unquote(vsn)
        prefix = unquote(prefix)
        topic = prefix <> if(path == "/client", do: "lobby", else: "decode-#{vsn}")

        with_socket(port, fn socket ->
          send_upgrade(socket, path, token, nil, vsn)
          assert {:ok, {:http_response, _, 101, _}} = :gen_tcp.recv(socket, 0, @timeout)
          recv_headers(socket)
          :ok = :inet.setopts(socket, packet: :raw)
          client = {socket, vsn}

          join =
            if path == "/wrapper" do
              %{
                persona_id: "default",
                inter_agent_delivery_ack: "dispatch-v1",
                delivery_resync: "skip-v1",
                delivery_generation: "test",
                state_sheet: "v1"
              }
            else
              %{}
            end

          send_text(socket, message(vsn, topic, "phx_join", join))
          assert {"phx_reply", %{"status" => "ok"}} = read_event(client)
          if path == "/client", do: drain_join(client)

          control =
            ExUnit.CaptureLog.capture_log([format: "$message\n"], fn ->
              send_event(client, "private_marker", "phx_join")
              assert {"phx_reply", %{"status" => "error"}} = read_reply(client)
            end)

          assert control =~ "private_marker"

          for {opcode, raw} <- unreadable(vsn, topic) do
            log =
              ExUnit.CaptureLog.capture_log([format: "$message\n"], fn ->
                send_frame(socket, opcode, raw)
                send_event(client, "phoenix", "heartbeat")
                assert {"phx_reply", %{"status" => "ok"}} = read_reply(client)
              end)

            expected =
              "Dropped an undecodable frame on #{inspect(unquote(handler))}: " <>
                "#{byte_size(raw)} bytes, position "

            position =
              case Jason.decode(raw) do
                {:error, error} when opcode == 0x81 or vsn == "1.0.0" -> error.position
                _ -> nil
              end

            assert log == expected <> "#{inspect(position)}, joined #{inspect(topic)}\n"

            refute log =~ "private_marker"
          end

          send_event(client, topic, "unknown_probe")
          assert_channel_error(client, "unknown_event")

          if vsn == "2.0.0" do
            send_frame(socket, 0x82, binary_push(topic, "2"))
            reason = if path == "/client", do: "missing_agent_id", else: "unknown_event"
            assert_channel_error(client, reason)
          end

          if path == "/wrapper" do
            send_text(socket, message(vsn, topic, "sheet_target", %{version: "0"}))
            assert {"phx_reply", %{"status" => "ok"}} = read_reply(client)
          end
        end)
      end
    end

    test "unintercepted broadcasts never reach a client or stop delivery", %{
      port: port,
      token: token
    } do
      operator = Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)
      Application.put_env(:kaoiro_server, :client_tokens, "#{token}:viewer,#{operator}:operator")
      lobby = "agents:lobby"
      :ok = Endpoint.subscribe(lobby)

      viewers = for vsn <- [nil, "1.0.0", "2.0.0"], do: join_lobby(port, token, vsn)
      op = join_lobby(port, operator, "2.0.0")
      clients = [op | viewers]
      # Each owner sends its operator baseline asynchronously after join.
      events = for _ <- 1..2, do: elem(read_event(op), 0)
      assert Enum.sort(events) == ~w(matters_snapshot operator_questions_snapshot)
      deleted = %{"agent_id" => "before"}
      :ok = Endpoint.broadcast(lobby, "agent_deleted", deleted)

      for socket <- clients,
          do: assert({"agent_deleted", %{"version" => "0"}} = read_event(socket))

      payload = %{"private_marker" => true}
      local = &Endpoint.local_broadcast/3

      log =
        ExUnit.CaptureLog.capture_log([level: :warning], fn ->
          :ok = apply(Endpoint, :broadcast, [lobby, "undeclared", payload])
          :ok = local.(lobby, "snapshot", payload)
        end)

      assert_received %Phoenix.Socket.Broadcast{event: "undeclared", payload: ^payload}
      assert_received %Phoenix.Socket.Broadcast{event: "snapshot", payload: ^payload}
      # Check the next frame before sending binary data, which stock V1 rejects.
      :ok = Endpoint.broadcast(lobby, "work_changed", %{"work" => %{}})
      :ok = Endpoint.broadcast(lobby, "agent_deleted", %{"agent_id" => "after"})
      assert {"work_changed", %{"version" => "0"}} = read_event(op)

      for socket <- clients do
        assert {"agent_deleted", %{"agent_id" => "after", "version" => "0"}} = read_event(socket)
      end

      assert log =~ ~s("undeclared")
      assert log =~ ~s("snapshot")
      refute log =~ "private_marker"
      refute log =~ lobby

      ExUnit.CaptureLog.capture_log(fn ->
        :ok = local.(lobby, "binary_probe", {:binary, "private_marker"})
      end)

      assert_received %Phoenix.Socket.Broadcast{event: "binary_probe"}
      :ok = Endpoint.broadcast(lobby, "agent_deleted", %{"agent_id" => "barrier"})

      for socket <- clients do
        assert {"agent_deleted", %{"agent_id" => "barrier"}} = read_event(socket)
        send_event(socket, "phoenix", "heartbeat")
        assert {"phx_reply", %{"status" => "ok"}} = read_event(socket)
      end

      for key <- [token, operator] do
        :ok = Endpoint.broadcast(KaoiroServer.Auth.socket_id(key), "disconnect", %{})
      end

      for {socket, _} <- clients,
          do: assert({:ok, <<0x88, _>>} = :gen_tcp.recv(socket, 2, @timeout))
    end

    for path <- ["/wrapper", "/runner", "/client"],
        {extensions, suffix} <- [
          {nil, ""},
          {"permessage-deflate; client_max_window_bits", " with a valid extension offer"}
        ] do
      @path path
      @extensions extensions
      test "#{path} upgrades and replies to a Phoenix heartbeat#{suffix}", %{
        port: port,
        token: token
      } do
        with_socket(port, fn socket ->
          key = send_upgrade(socket, @path, token, @extensions)

          assert {:ok, {:http_response, {1, 1}, 101, _reason}} =
                   :gen_tcp.recv(socket, 0, @timeout)

          headers = recv_headers(socket)

          expected =
            Base.encode64(:crypto.hash(:sha, key <> "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))

          assert headers["sec-websocket-accept"] == expected
          refute Map.has_key?(headers, "sec-websocket-extensions")
          :ok = :inet.setopts(socket, packet: :raw)

          payload = Jason.encode!([nil, "1", "phoenix", "heartbeat", %{}])
          send_text(socket, payload)
          assert {:ok, <<0x81, length>>} = :gen_tcp.recv(socket, 2, @timeout)
          assert length < 126
          assert {:ok, reply} = :gen_tcp.recv(socket, length, @timeout)

          assert Jason.decode!(reply) == [
                   nil,
                   "1",
                   "phoenix",
                   "phx_reply",
                   %{"status" => "ok", "response" => %{}}
                 ]
        end)
      end
    end

    for path <- ["/wrapper", "/runner", "/client"] do
      @path path
      test "#{path} rejects a malformed extension offer", %{port: port, token: token} do
        with_socket(port, fn socket ->
          send_upgrade(socket, @path, token, "permessage-deflate; =x")

          assert {:ok, {:http_response, _version, 400, _reason}} =
                   :gen_tcp.recv(socket, 0, @timeout)
        end)
      end
    end
  end

  describe "trusted web origins (issue #2027)" do
    setup %{port: port} do
      own = "https://kaoiro.example"
      trusted = "https://client.example"
      put_allowlist("nextcloud:ao:operator\n")
      Application.put_env(:kaoiro_server, :trusted_web_origins, [trusted])
      Application.put_env(:kaoiro_server, :runner_tokens, "h1:runner-secret")
      Application.put_env(:kaoiro_server, :wrapper_tokens, "a1:wrapper-secret")
      previous = Endpoint.config(:check_origin)
      put_check_origin([own, trusted])

      on_exit(fn ->
        put_check_origin(previous)

        for key <- [:trusted_web_origins, :runner_tokens, :wrapper_tokens],
            do: Application.delete_env(:kaoiro_server, key)
      end)

      now = System.system_time(:second)
      key = DeviceAccessToken.encrypt(%{provider: "nextcloud", uid: "ao"}, now, now)

      answer =
        Req.get!("http://127.0.0.1:#{port}/session/ticket",
          headers: [authorization: "Bearer " <> key, origin: trusted, accept_encoding: "gzip"],
          raw: true,
          retry: false
        )

      ticket = answer.body |> :zlib.gunzip() |> Jason.decode!() |> Map.fetch!("ticket")
      {:ok, own: own, trusted: trusted, key: key, ticket: ticket, answer: answer}
    end

    test "Vary names both headers next to the encoding", %{answer: answer, trusted: trusted} do
      assert Req.Response.get_header(answer, "content-encoding") == ["gzip"]
      assert Req.Response.get_header(answer, "access-control-allow-origin") == [trusted]

      vary = answer |> Req.Response.get_header("vary") |> Enum.flat_map(&String.split(&1, ","))

      assert Enum.sort(Enum.map(vary, &(&1 |> String.trim() |> String.downcase()))) ==
               ["accept-encoding", "authorization", "origin"]
    end

    @tag :capture_log
    test "one ticket connects from the listed origins only", context do
      for {origin, status} <- [
            {context.own, 101},
            {context.trusted, 101},
            {nil, 101},
            {context.trusted <> ":8443", 403},
            {"http://client.example", 403},
            {"https://other.example", 403},
            {"null", 403}
          ] do
        assert upgrade(context.port, "/client", "ticket=#{context.ticket}", origin) == status,
               inspect(origin)
      end
    end

    test "/runner and /wrapper upgrade but refuse a client's key and ticket", context do
      for credential <- [context.key, context.ticket],
          {path, socket, channel, topic} <- [
            {"/runner", RunnerSocket, RunnerChannel, "runner:h1"},
            {"/wrapper", WrapperSocket, WrapperChannel, "wrapper:a1"}
          ] do
        assert upgrade(context.port, path, "token=#{credential}", context.trusted) == 101
        {:ok, connected} = socket.connect(%{"token" => credential}, %Phoenix.Socket{}, %{})
        assert {:error, %{reason: "unauthorized"}} = channel.join(topic, %{}, connected)
      end
    end
  end

  defp upgrade(port, path, query, origin) do
    with_socket(port, fn socket ->
      :ok = :inet.setopts(socket, packet: :http_bin)

      :ok =
        :gen_tcp.send(socket, [
          "GET #{path}/websocket?vsn=2.0.0&#{query} HTTP/1.1\r\nHost: localhost\r\n",
          "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n",
          "Sec-WebSocket-Key: #{Base.encode64(:crypto.strong_rand_bytes(16))}\r\n",
          if(origin, do: "Origin: #{origin}\r\n", else: ""),
          "\r\n"
        ])

      {:ok, {:http_response, _version, status, _reason}} = :gen_tcp.recv(socket, 0, @timeout)
      status
    end)
  end

  defp put_check_origin(value) do
    config = Keyword.put(Application.get_env(:kaoiro_server, Endpoint), :check_origin, value)
    Endpoint.config_change([{Endpoint, config}], [])
  end

  defp join_lobby(port, token, vsn) do
    {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false], @timeout)
    send_upgrade(socket, "/client", token, nil, vsn)
    assert {:ok, {:http_response, _, 101, _}} = :gen_tcp.recv(socket, 0, @timeout)
    recv_headers(socket)
    :ok = :inet.setopts(socket, packet: :raw)
    client = {socket, vsn}
    send_event(client, "agents:lobby", "phx_join")
    assert {"phx_reply", %{"status" => "ok"}} = read_event(client)
    drain_join(client)
    client
  end

  defp drain_join(client) do
    case read_event(client) do
      {"open_conversations_snapshot", _} -> :ok
      _ -> drain_join(client)
    end
  end

  # Wrapper startup pushes can arrive between the join and the next reply.
  defp read_reply(client) do
    case read_event(client) do
      {"phx_reply", _} = reply -> reply
      _ -> read_reply(client)
    end
  end

  defp assert_channel_error(client, reason) do
    assert {"phx_reply", %{"status" => "error", "response" => %{"reason" => ^reason}}} =
             read_reply(client)
  end

  defp binary_push(topic, ref) do
    event = "unknown_probe"

    <<0, 1, byte_size(ref), byte_size(topic), byte_size(event), "1", ref::binary, topic::binary,
      event::binary, "private_marker", 255>>
  end

  defp unreadable(vsn, topic) do
    bad =
      message(vsn, topic, "envelope", %{text: "private_marker"})
      |> String.replace("private_marker", ~S(private_marker\ud83d))

    [
      {0x81, bad},
      {0x81, String.duplicate(" ", 300_000) <> bad},
      {0x81, ~S({"private_marker":)},
      {0x81, ~S("private_marker")},
      {0x81,
       if(vsn == "2.0.0", do: ~S(["private_marker"]), else: ~S({"topic":"private_marker"}))},
      {0x82, <<7, "private_marker">>},
      {0x82, <<0, 255, 255, 255, "private_marker">>},
      {0x81, message(vsn, %{}, "phx_join", %{text: "private_marker"})},
      {0x81, message(vsn, topic, %{}, %{text: "private_marker"})}
    ] ++ unreadable_headers(vsn, topic)
  end

  defp unreadable_headers("2.0.0", topic) do
    n = byte_size(topic)

    [
      {0x82, binary_push(<<255>>, "2")},
      {0x82, binary_push(topic, <<255>>)},
      {0x82, <<0, 1, 1, n, 8, 255, "2", topic::binary, "phx_join", "private_marker">>},
      {0x82, <<0, 1, 1, n, 1, "1", "2", topic::binary, 255, "private_marker">>}
    ]
  end

  defp unreadable_headers(_, _), do: []

  defp message("2.0.0", topic, event, body), do: Jason.encode!(["1", "1", topic, event, body])

  defp message(_, topic, event, body),
    do: Jason.encode!(%{topic: topic, event: event, ref: "1", payload: body})

  defp send_event({socket, vsn}, topic, event) do
    send_text(socket, message(vsn, topic, event, %{}))
  end

  defp read_event({socket, vsn}) do
    assert {:ok, <<0x81, size>>} = :gen_tcp.recv(socket, 2, @timeout)
    assert size > 0

    length =
      case size do
        126 -> :binary.decode_unsigned(recv_bytes(socket, 2))
        127 -> :binary.decode_unsigned(recv_bytes(socket, 8))
        n -> n
      end

    case Jason.decode!(recv_bytes(socket, length)) do
      [_, _, _, event, data] when vsn == "2.0.0" -> {event, data}
      %{"event" => event, "payload" => data} when vsn != "2.0.0" -> {event, data}
    end
  end

  defp recv_bytes(socket, n) do
    {:ok, bytes} = :gen_tcp.recv(socket, n, @timeout)
    bytes
  end

  defp send_text(socket, payload), do: send_frame(socket, 0x81, payload)

  defp send_frame(socket, opcode, payload) do
    mask = :crypto.strong_rand_bytes(4)

    masked =
      for {byte, index} <- Enum.with_index(:binary.bin_to_list(payload)), into: <<>> do
        <<Bitwise.bxor(byte, :binary.at(mask, rem(index, 4)))>>
      end

    header =
      case byte_size(payload) do
        n when n < 126 -> <<opcode, 1::1, n::7>>
        n when n < 65_536 -> <<opcode, 1::1, 126::7, n::16>>
        n -> <<opcode, 1::1, 127::7, n::64>>
      end

    :ok = :gen_tcp.send(socket, [header, mask, masked])
  end

  defp send_upgrade(socket, path, token, extensions, vsn \\ "2.0.0") do
    :ok = :inet.setopts(socket, packet: :http_bin)
    key = Base.encode64(:crypto.strong_rand_bytes(16))
    version = if vsn, do: "&vsn=#{vsn}", else: ""
    target = "#{path}/websocket?token=#{token}#{version}"
    extension_header = if extensions, do: "Sec-WebSocket-Extensions: #{extensions}\r\n", else: ""

    :ok =
      :gen_tcp.send(socket, [
        "GET #{target} HTTP/1.1\r\nHost: localhost\r\n",
        "Connection: Upgrade\r\nUpgrade: websocket\r\n",
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: #{key}\r\n",
        extension_header,
        "\r\n"
      ])

    key
  end

  defp with_socket(port, fun) do
    {:ok, socket} =
      :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false], @timeout)

    try do
      fun.(socket)
    after
      :gen_tcp.close(socket)
    end
  end

  defp recv_headers(socket, headers \\ %{}) do
    case :gen_tcp.recv(socket, 0, @timeout) do
      {:ok, :http_eoh} ->
        headers

      {:ok, {:http_header, _index, name, _reserved, value}} ->
        recv_headers(socket, Map.put(headers, String.downcase(to_string(name)), value))
    end
  end
end
