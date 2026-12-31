defmodule KaoiroServerWeb.RootRedirect do
  @moduledoc """
  Handles `/`: exchanges a shared token (ADR-0013) or a standalone
  launch ticket (ADR-0085) for the httpOnly session cookie and redirects
  to the configured client. The /web shortcut only redirects.
  Both return 404 when static serving is off (ADR-0007).
  """

  @behaviour Plug

  alias KaoiroServer.{Auth, LaunchTicket}
  alias KaoiroServerWeb.SessionCredential

  @impl true
  def init(opts), do: opts

  @impl true
  def call(conn, entry) do
    if Application.get_env(:kaoiro_server, :serve_dashboard, true) do
      conn |> redirect(entry) |> Plug.Conn.halt()
    else
      conn
      |> Plug.Conn.send_resp(404, "dashboard disabled")
      |> Plug.Conn.halt()
    end
  end

  defp redirect(conn, :root) do
    client = Application.fetch_env!(:kaoiro_server, :default_client)
    Phoenix.Controller.redirect(maybe_store_token(conn), to: path(client))
  end

  defp redirect(conn, :web), do: Phoenix.Controller.redirect(conn, to: path(:web))

  def path(:dashboard), do: "/index.html"
  def path(:web), do: "/web/index.html"

  # The redirect strips both credentials before serving the SPA. The
  # Vite dev server bypasses this plug and keeps its legacy token path.
  defp maybe_store_token(conn) do
    conn = Plug.Conn.fetch_query_params(conn)

    if LaunchTicket.enabled?() and Map.has_key?(conn.query_params, "launch_ticket") do
      conn = Plug.Conn.put_resp_header(conn, "cache-control", "no-store")

      # Redeem even when the current browser already has a working session,
      # which stays. One that no longer works (issue #941) is replaced, or
      # the user would have to run the launcher twice.
      # A failed exchange never falls through to shared-token login.
      if LaunchTicket.consume(conn.query_params["launch_ticket"]) and
           is_nil(SessionCredential.resolve(conn)) do
        store_token(conn, Auth.standalone_admin())
      else
        conn
      end
    else
      maybe_store_shared_token(conn)
    end
  end

  defp maybe_store_shared_token(conn) do
    # An established OAuth identity is never displaced here (ADR-0042).
    # This is a plain top-level navigation, so any site can trigger it and
    # SameSite=Lax still sends the victim's cookie — honouring the token
    # would let anyone holding a shared token swap an authenticated
    # operator's session out from under them. Switching credentials goes
    # through an explicit logout instead. The sibling POST /session/new
    # path is closed differently, by requiring a JSON content-type: there
    # Lax withholds the victim's cookie, so this session-shaped guard
    # would see an empty session and could not fire at all.
    if Plug.Conn.get_session(conn, "oauth_identity") do
      conn
    else
      store_token(conn, conn.query_params["token"])
    end
  end

  defp store_token(conn, token) when is_binary(token) and token != "" do
    case Auth.client_role(token) do
      {:ok, _role} -> SessionCredential.put_login(conn, {:token, token})
      {:error, _reason} -> conn
    end
  end

  defp store_token(conn, _token), do: conn
end
