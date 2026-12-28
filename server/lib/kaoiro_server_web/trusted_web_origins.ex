defmodule KaoiroServerWeb.TrustedWebOrigins do
  @moduledoc """
  CORS for web clients on the origins listed in `KAOIRO_TRUSTED_WEB_ORIGINS`
  (issue #2027, docs/adr/0089-trusted-web-origins.md). With an empty list this
  plug changes nothing.

  A route takes part only when its own definition in the router carries
  `metadata: %{trusted_web: mark}`:

    * `:public` - the native device login endpoints. They use no credential
      the browser adds, so a listed origin can always read the response. A
      form post needs no preflight, and none is answered.
    * `:bearer` - GET routes that take a device access token. The response is
      readable only if the request has an `Authorization` header, the
      condition under which `SessionCredential.resolve_request/1` leaves the
      cookie alone. The preflight allows that header and nothing else.

    * `:push` - when delivery is configured, header-only access to the
      marked method. Only the two JSON writes need content-type. The
      controller requires the origin passed here for any header login.

  Every other route, and any other value of the mark, is left as it is. The
  mark belongs to one definition: a scope, a forward or a route for another
  host does not inherit it. `Access-Control-Allow-Credentials` is never sent.

  The WebSocket side is `:check_origin` in `config/runtime.exs`.
  """

  @behaviour Plug

  import Plug.Conn

  @doc """
  Parses the comma-separated list, or raises: a dropped entry would leave the
  operator with a client that cannot connect and no reason why. Entries are
  compared with the `Origin` header as strings, so only the spelling a browser
  sends is accepted: `https://` and a DNS name, or either scheme and a
  loopback host, with a port unless it is the default one.
  """
  @spec parse!(String.t() | nil) :: [String.t()]
  def parse!(value) do
    for entry <- String.split(value || "", ","), entry = String.trim(entry), entry != "" do
      if origin?(entry) do
        entry
      else
        raise "KAOIRO_TRUSTED_WEB_ORIGINS: #{inspect(entry)} is not an origin such as " <>
                "https://client.example or http://localhost:5173 (lowercase, no path, " <>
                "no default port, https unless loopback)"
      end
    end
  end

  # The last label starts with a letter: a browser rewrites `127.1` or `0x7f.1`
  # to an IPv4 address, so such an entry would never match.
  defp origin?(entry) do
    label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    name = "(?:#{label}\\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?"
    loopback = "localhost|127\\.0\\.0\\.1|\\[::1\\]"

    case Regex.run(
           ~r"\A(?:(https)://(?:#{name}|#{loopback})|(http)://(?:#{loopback}))(?::([1-9][0-9]{0,4}))?\z",
           entry
         ) do
      nil -> false
      [_, "https", _, port] -> port?(port, "443")
      [_, "", "http", port] -> port?(port, "80")
      _no_port -> true
    end
  end

  defp port?(port, default), do: port != default and String.to_integer(port) <= 65_535

  @doc "Takes the router whose marks decide."
  @impl true
  def init(router) when is_atom(router), do: router

  @impl true
  def call(conn, router) do
    case Application.get_env(:kaoiro_server, :trusted_web_origins, []) do
      [] -> conn
      origins -> answer(conn, router, origins)
    end
  end

  defp answer(%Plug.Conn{method: "OPTIONS"} = conn, router, origins) do
    with [method] <- get_req_header(conn, "access-control-request-method"),
         kind when kind in [:bearer, :push] <- mark(conn, router, method),
         {:ok, origin} <- listed(conn, origins) do
      headers =
        if kind == :push and method in ["PUT", "DELETE"],
          do: "authorization, content-type",
          else: "authorization"

      conn
      |> merge_resp_headers([
        {"access-control-allow-origin", origin},
        {"access-control-allow-methods", method},
        {"access-control-allow-headers", headers},
        {"access-control-max-age", "7200"}
      ])
      |> send_resp(204, "")
      |> halt()
    else
      _ -> conn
    end
  end

  defp answer(conn, router, origins) do
    case mark(conn, router, conn.method) do
      nil ->
        conn

      mark ->
        # Whatever the route answers, since the headers below depend on both. Only
        # an error of the parsers is rendered from the request without them.
        conn = put_resp_header(conn, "vary", "origin, authorization")

        with true <- mark == :public or get_req_header(conn, "authorization") != [],
             {:ok, origin} <- listed(conn, origins) do
          conn = if mark == :push, do: put_private(conn, :push_origin, origin), else: conn

          merge_resp_headers(conn, [
            {"access-control-allow-origin", origin},
            {"access-control-expose-headers", "retry-after, www-authenticate"}
          ])
        else
          _ -> conn
        end
    end
  end

  defp listed(conn, origins) do
    with [origin] <- get_req_header(conn, "origin"),
         true <- origin in origins,
         do: {:ok, origin}
  end

  # The mark of the route the router will choose. The router decodes percent
  # escapes before it matches and `route_info/4` does not, so a path with one
  # is left out; no marked route needs it.
  defp mark(conn, router, method) do
    with false <- Enum.any?(conn.path_info, &String.contains?(&1, "%")),
         %{trusted_web: mark} when mark in [:public, :bearer, :push] <-
           Phoenix.Router.route_info(router, method, conn.path_info, conn.host) do
      if mark != :push or KaoiroServer.Push.configured?(), do: mark
    else
      _ -> nil
    end
  end
end
