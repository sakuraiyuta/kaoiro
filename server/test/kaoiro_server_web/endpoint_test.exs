defmodule KaoiroServerWeb.EndpointTest do
  use ExUnit.Case, async: true

  alias KaoiroServer.TransportLimits

  describe "Phoenix security floor" do
    test "locked Phoenix version is at least 1.8.18" do
      lock = File.read!(Path.expand("../../mix.lock", __DIR__))

      [_, version] =
        Regex.run(~r/^  "phoenix": \{:hex, :phoenix, "([^"]+)"/m, lock)

      assert Version.compare(version, "1.8.18") != :lt
    end

    test "endpoint socket mount options do not disable the parser heap limit" do
      for {_path, _module, opts} <- KaoiroServerWeb.Endpoint.__sockets__() do
        refute Keyword.get(opts, :max_parse_heap_size) == :infinity
      end
    end
  end

  # A trusted web origin (issue #2027) passes the origin check of every socket
  # here. A new or changed one needs that decision again.
  test "the sockets a trusted web origin can open" do
    mounts =
      for {path, handler, opts} <- KaoiroServerWeb.Endpoint.__sockets__(),
          do: {path, handler, opts[:websocket] not in [nil, false], opts[:longpoll]}

    assert Enum.sort(mounts) == [
             {"/client", KaoiroServerWeb.ClientSocket, true, false},
             {"/runner", KaoiroServerWeb.RunnerSocket, true, false},
             {"/wrapper", KaoiroServerWeb.WrapperSocket, true, false}
           ]
  end

  describe "socket max_frame_size (M2)" do
    test "3 ソケットすべてが TransportLimits の実 frame 上限を使う" do
      # A socket without an explicit cap falls back to Phoenix's
      # :infinity default, letting an unauthenticated peer park an
      # arbitrarily large frame in the receive buffer. /runner is the
      # easiest target: RunnerSocket.connect/3 accepts unconditionally
      # (auth happens at channel join).
      for path <- ["/wrapper", "/runner", "/client"] do
        {_path, _mod, opts} =
          Enum.find(KaoiroServerWeb.Endpoint.__sockets__(), fn {p, _, _} ->
            p == path
          end)

        assert get_in(opts, [:websocket, :max_frame_size]) == TransportLimits.max_frame_bytes(),
               "#{path} は max_frame_size 未設定 (Phoenix 既定の :infinity)"
      end
    end
  end

  describe "request method" do
    for {type, body} <- [
          {"application/x-www-form-urlencoded", "_method=PUT"},
          {"application/json", ~s({"_method":"PUT"})},
          {"multipart/form-data; boundary=x",
           "--x\r\ncontent-disposition: form-data; name=\"_method\"\r\n\r\nPUT\r\n--x--\r\n"}
        ] do
      test "is not changed by a value in a #{type} body" do
        conn =
          Plug.Test.conn(:post, "/api/health", unquote(body))
          |> Plug.Conn.put_req_header("content-type", unquote(type))
          |> KaoiroServerWeb.Endpoint.call([])

        assert %{method: "POST", body_params: %{"_method" => "PUT"}} = conn
      end
    end
  end
end
