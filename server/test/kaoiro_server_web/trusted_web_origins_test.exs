defmodule KaoiroServerWeb.TrustedWebOriginsTest.OtherRouter do
  use Phoenix.Router
  alias KaoiroServerWeb.SessionController, as: Any

  scope "/", host: "hosted.example" do
    get "/session/ticket", Any, :ticket
    forward "/api/personas", Plug.Head
  end

  scope "/" do
    get "/session/ticket", Any, :ticket, metadata: %{trusted_web: :bearer}
    get "/api/personas", Any, :ticket, metadata: %{trusted_web: :bearer}
    get "/unknown", Any, :ticket, metadata: %{trusted_web: :cookie}
    get "/true", Any, :ticket, metadata: %{trusted_web: true}
  end
end

defmodule KaoiroServerWeb.TrustedWebOriginsTest do
  # Web clients on trusted origins (issue #2027). The WebSocket upgrades and the
  # compressed `Vary` are in EndpointTransportTest, over a real listener.
  #
  # async: false - sets :trusted_web_origins, the allow-list, :client_tokens and
  # the endpoint's :check_origin.
  use KaoiroServerWeb.ConnCase, async: false

  import KaoiroServer.OAuthAllowlistFixture

  alias KaoiroServer.{Auth, DeviceAccessToken}

  alias KaoiroServerWeb.{
    Endpoint,
    OAuthDeviceController,
    PersonaController,
    PushController,
    Router,
    SessionController,
    TrustedWebOrigins
  }

  @trusted "https://client.example"
  @origins [@trusted, "http://localhost:5173"]
  @ao %{provider: "nextcloud", uid: "ao"}
  @mio %{provider: "nextcloud", uid: "mio"}

  # Every route that answers a trusted origin. Adding, moving or removing a mark,
  # or changing the pipeline of a marked route, has to change this list.
  @marked [
    {:get, "/api/push", PushController, :status, :push, [:browser, :api]},
    {:get, "/api/push/wait", PushController, :wait, :push, [:browser, :api]},
    {:put, "/api/push", PushController, :put, :push, [:browser, :api]},
    {:delete, "/api/push", PushController, :delete, :push, [:browser, :api]},
    {:get, "/api/personas", PersonaController, :manifest, :bearer, [:authenticated, :api]},
    {:get, "/api/personas/:id", PersonaController, :detail, :bearer, [:api, :operator_only]},
    {:get, "/personas/:sprite_set/:file", PersonaController, :file, :bearer, [:authenticated]},
    {:get, "/session/refresh", SessionController, :refresh, :bearer, [:browser, :device_api]},
    {:get, "/session/ticket", SessionController, :ticket, :bearer, [:browser, :device_api]},
    {:post, "/oauth/device", OAuthDeviceController, :device, :public, [:device_api]},
    {:post, "/oauth/token", OAuthDeviceController, :token, :public, [:device_api]}
  ]

  setup do
    Application.put_env(:kaoiro_server, :trusted_web_origins, @origins)
    Application.delete_env(:kaoiro_server, :client_tokens)
    put_allowlist("nextcloud:ao:operator\nnextcloud:mio:viewer\n")

    on_exit(fn ->
      for key <- [:trusted_web_origins, :client_tokens],
          do: Application.delete_env(:kaoiro_server, key)
    end)
  end

  describe "the marked routes" do
    test "are exactly the listed definitions" do
      marked =
        for %{metadata: %{trusted_web: mark}} = route <- Router.__routes__() do
          {route.verb, route.path, route.plug, route.plug_opts, mark, pipeline(route)}
        end

      assert Enum.sort(marked) == Enum.sort(@marked)
    end

    test "are the only ones that answer a trusted origin" do
      refute KaoiroServer.Push.configured?()

      marks =
        Map.new(Enum.reject(@marked, &(elem(&1, 4) == :push)), fn {verb, path, _, _, mark, _} ->
          {{verb, path}, mark}
        end)

      bearer = {"authorization", "Bearer " <> token(@ao)}

      for %{verb: verb, path: path} <- Router.__routes__() do
        mark = marks[{verb, path}]
        label = "#{verb} #{path}"

        preflight = preflight(concrete(path), verb)
        assert allowed(preflight) == if(mark == :bearer, do: [@trusted], else: []), label
        assert preflight.status == if(mark == :bearer, do: 204, else: 404), label

        with_key = request(verb, concrete(path), [origin(), bearer])
        assert allowed(with_key) == if(mark, do: [@trusted], else: []), label

        without = request(verb, concrete(path), [origin()])
        assert allowed(without) == if(mark == :public, do: [@trusted], else: []), label

        for conn <- [with_key, without],
            do: assert(vary(conn) == if(mark, do: ["origin, authorization"], else: []), label)

        for conn <- [preflight, with_key, without],
            do: assert(header(conn, "allow-credentials") == [], label)
      end
    end

    test "send the same headers whatever the preflight asks for" do
      conn = preflight("/session/ticket", :get, [{"access-control-request-headers", "x-other"}])

      assert {conn.resp_body, header(conn, "allow-methods"), header(conn, "allow-headers"),
              header(conn, "max-age")} == {"", ["GET"], ["authorization"], ["7200"]}

      # What the device login reads besides the body.
      for conn <- [
            request(:post, "/oauth/token", [origin()]),
            get_with(token(@ao), "/session/ticket")
          ],
          do: assert(header(conn, "expose-headers") == ["retry-after, www-authenticate"])
    end

    test "other spellings of a path" do
      key = token(@ao)

      # The router decodes this one and serves it, without permission.
      escaped = get_with(key, "/api/personas/%66uji")
      assert {escaped.status, allowed(escaped), vary(escaped)} == {200, [], []}
      assert preflight("/api/personas/%66uji", :get).status == 404

      slash = get_with(key, "/session/ticket/")
      assert {slash.status, allowed(slash)} == {200, [@trusted]}

      head = request(:head, "/session/ticket", headers(key))
      assert {head.status, allowed(head)} == {200, []}
      assert preflight("/session/ticket", :head).status == 404
    end

    test "a request that fails before the route gets no permission" do
      {400, headers, _body} =
        assert_error_sent(400, fn -> get_with(token(@ao), "/session/ticket?x=%ff") end)

      for name <- ["access-control-allow-origin", "vary"],
          do: refute(List.keymember?(headers, name, 0), name)

      # The device login reads its own input, so its 400 comes from the route.
      form = {"content-type", "application/x-www-form-urlencoded"}
      conn = request(:post, "/oauth/device?x=%ff", [origin(), form])
      assert {conn.status, allowed(conn)} == {400, [@trusted]}
    end

    test "a mark covers one definition, and only recognized values count" do
      for {host, path, answered?} <- [
            {"kaoiro.example", "/session/ticket", true},
            {"kaoiro.example", "/api/personas", true},
            {"hosted.example", "/session/ticket", false},
            {"hosted.example", "/api/personas", false},
            {"kaoiro.example", "/unknown", false},
            {"kaoiro.example", "/true", false}
          ],
          {method, extra} <- [
            {:get, {"authorization", "Bearer x"}},
            {:options, {"access-control-request-method", "GET"}}
          ] do
        conn = build_conn(method, "https://" <> host <> path)
        conn = with_headers(conn, [origin(), extra])
        after_plug = TrustedWebOrigins.call(conn, __MODULE__.OtherRouter)

        if answered?,
          do: assert(allowed(after_plug) == [@trusted], host <> path),
          else: assert(after_plug == conn, host <> path)
      end
    end
  end

  test "with an empty list no request is changed" do
    Application.put_env(:kaoiro_server, :trusted_web_origins, [])

    for %{verb: verb, path: path} <- Router.__routes__(),
        {method, extra} <- [
          {verb, []},
          {verb, headers(token(@ao))},
          {:options, [{"access-control-request-method", upcase(verb)}]}
        ] do
      conn = with_headers(build_conn(method, concrete(path)), [origin() | extra])
      assert TrustedWebOrigins.call(conn, Router) == conn, "#{method} #{path}"
    end
  end

  test "an origin is trusted only as the exact string, and only alone" do
    key = {"authorization", "Bearer " <> token(@ao)}

    others =
      ~w(https://client.example:8443 https://client.example:443 http://client.example
         https://xclient.example https://client.example.test https://a.client.example
         https://client.exampl https://client.example/ HTTPS://CLIENT.EXAMPLE
         http://localhost http://localhost:51730 http://127.0.0.1:5173 null) ++ [""]

    cases =
      for(origin <- others, do: [{"origin", origin}]) ++
        [
          [],
          [origin(), origin()],
          [{"origin", Enum.join(@origins, ", ")}]
        ]

    for origin <- cases do
      assert allowed(request(:get, "/session/ticket", [key | origin])) == [], inspect(origin)
      assert allowed(request(:post, "/oauth/device", origin)) == [], inspect(origin)

      preflight =
        request(:options, "/session/ticket", [{"access-control-request-method", "GET"} | origin])

      assert {preflight.status, allowed(preflight)} == {404, []}, inspect(origin)
    end

    for origin <- @origins do
      assert allowed(request(:get, "/session/ticket", [key, {"origin", origin}])) == [origin]
    end
  end

  describe "a request with a valid session cookie" do
    setup do
      topic = Auth.oauth_socket_id("nextcloud", "ao")
      Endpoint.subscribe(topic)
      {:ok, cookie: cookie_conn(@ao), paths: bearer_paths()}
    end

    test "alone is answered without permission", %{cookie: cookie, paths: paths} do
      for path <- paths do
        conn = cookie |> put_req_header("origin", @trusted) |> get(path)

        assert conn.status in [200, 204], path
        assert {allowed(conn), vary(conn)} == {[], ["origin, authorization"]}, path
      end
    end

    test "and any Authorization header is judged on the header", %{cookie: cookie, paths: paths} do
      expired = System.system_time(:second) - 3 * 86_400 - 1

      cases = [
        {[""], 401},
        {["Bearer"], 400},
        {["Bearer !!"], 400},
        {["Bearer a", "Bearer b"], 400},
        {["Basic YWxhZGRpbjpzZXNhbWU="], 401},
        {["Bearer not-a-token"], 401},
        {["Bearer " <> Phoenix.Token.encrypt(Endpoint, "client_ws", @ao)], 401},
        {["Bearer " <> DeviceAccessToken.encrypt(@ao, expired, expired)], 401}
      ]

      for {values, status} <- cases, path <- paths do
        extra = for value <- values, do: {"authorization", value}
        conn = cookie |> with_headers([origin() | extra]) |> get(path)

        label = "#{inspect(values)} #{path}"
        assert {conn.status, allowed(conn)} == {status, [@trusted]}, label
        assert get_resp_header(conn, "set-cookie") == [], label
        assert header(conn, "allow-credentials") == [], label
      end

      refute_received %Phoenix.Socket.Broadcast{event: "disconnect"}
    end

    test "does not lend its role to a viewer's token", %{cookie: cookie} do
      conn = cookie |> with_headers(headers(token(@mio))) |> get("/api/personas/fuji")
      assert {conn.status, allowed(conn)} == {403, [@trusted]}
    end
  end

  describe "parse!/1" do
    test "keeps the origins in the browser's spelling" do
      for value <- [nil, "", " ", ",", " , \n"], do: assert(TrustedWebOrigins.parse!(value) == [])

      accepted =
        ~w(https://client.example https://client.example:8443 https://client.example:65535
           https://client.example:80 https://a-b.xn--fiq228c.example https://intranet
           https://1.example https://#{String.duplicate("a", 63)}.example https://localhost
           http://localhost:5173 http://127.0.0.1:443 http://[::1]:5173 https://[::1])

      assert TrustedWebOrigins.parse!(Enum.join(accepted, ",")) == accepted

      assert TrustedWebOrigins.parse!(" https://a.example ,,\thttps://b.example\n") ==
               ["https://a.example", "https://b.example"]
    end

    test "refuses the whole list for one entry in another form" do
      refused =
        ~w(client.example http://client.example https://client.example/ https://client.example/app
           https://client.example?x https://user@client.example https://*.client.example
           https://Client.example HTTPS://client.example https://client.example.
           https://client..example https://-client.example https://client-.example
           https://a_b.example https://#{String.duplicate("a", 64)}.example
           https://client.example:443 http://localhost:80 https://client.example:
           https://client.example:0 https://client.example:08443 https://client.example:65536
           https://client.example:99999 https://192.0.2.1 https://127.1 https://2130706433
           https://0x7f.1 http://192.168.1 https://[2001:db8::1] wss://client.example null *)

      for entry <- refused ++ ["https://a.example https://b.example", "https://a.example\nx"] do
        assert_raise RuntimeError, ~r/^KAOIRO_TRUSTED_WEB_ORIGINS: /, fn ->
          TrustedWebOrigins.parse!("https://ok.example,#{entry}")
        end
      end
    end
  end

  # The CSP names destinations of the dashboard, not the origins of other pages.
  test "the dashboard's connect-src does not depend on the trusted origins" do
    own = ["https://kaoiro.example", "http://localhost:4000"]
    previous = Endpoint.config(:check_origin)
    on_exit(fn -> put_check_origin(previous) end)
    on_exit(fn -> Application.delete_env(:kaoiro_server, :dashboard_origins) end)
    Application.put_env(:kaoiro_server, :dashboard_origins, own)
    put_check_origin(own ++ @origins)

    for {origin, sources} <- [
          {"https://kaoiro.example", "'self' wss://kaoiro.example"},
          {"http://localhost:4000", "'self' ws://localhost:4000"},
          {@trusted, "'self'"},
          {"http://localhost:5173", "'self'"}
        ] do
      [csp] = build_conn(:get, origin <> "/favicon.ico") |> dispatch_as_is() |> csp()
      assert csp =~ "; connect-src #{sources}; ", origin
    end
  end

  defp pipeline(%{verb: verb, path: path}) do
    Phoenix.Router.route_info(Router, upcase(verb), concrete(path), "localhost").pipe_through
  end

  defp concrete(path) do
    path
    |> String.replace(":provider", "nextcloud")
    |> String.replace(":sprite_set", "fuji")
    |> String.replace(":file", "idle.png")
    |> String.replace(":id", "fuji")
  end

  defp bearer_paths do
    %{"personas" => %{"ao" => ao}} =
      get_with(token(@ao), "/api/personas") |> json_response(200)

    [
      "/api/personas",
      "/api/personas/fuji",
      ao["states"]["idle"]["url"],
      "/session/ticket",
      "/session/refresh"
    ]
  end

  defp token(identity) do
    now = System.system_time(:second)
    DeviceAccessToken.encrypt(identity, now, now)
  end

  # init_test_session alone marks the session written on every request.
  defp cookie_conn(identity) do
    build_conn()
    |> init_test_session(signed_in(%{"oauth_identity" => identity}))
    |> get("/session/refresh")
    |> recycle()
  end

  defp origin, do: {"origin", @trusted}
  defp headers(key), do: [origin(), {"authorization", "Bearer " <> key}]
  defp get_with(key, path), do: request(:get, path, headers(key))

  defp preflight(path, verb, extra \\ []) do
    request(:options, path, [
      origin(),
      {"access-control-request-method", upcase(verb)} | extra
    ])
  end

  defp request(method, path, headers),
    do: build_conn() |> with_headers(headers) |> dispatch(Endpoint, method, path)

  # Repeated names stay repeated.
  defp with_headers(conn, headers), do: %{conn | req_headers: conn.req_headers ++ headers}
  defp dispatch_as_is(conn), do: Endpoint.call(conn, Endpoint.init([]))

  defp header(conn, name), do: get_resp_header(conn, "access-control-" <> name)
  defp allowed(conn), do: header(conn, "allow-origin")
  defp vary(conn), do: get_resp_header(conn, "vary")
  defp csp(conn), do: get_resp_header(conn, "content-security-policy")
  defp upcase(verb), do: verb |> to_string() |> String.upcase()

  defp put_check_origin(value) do
    config = Keyword.put(Application.get_env(:kaoiro_server, Endpoint), :check_origin, value)
    Endpoint.config_change([{Endpoint, config}], [])
  end
end
