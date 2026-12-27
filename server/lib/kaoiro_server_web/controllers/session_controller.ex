defmodule KaoiroServerWeb.SessionController do
  @moduledoc """
  The dashboard's auth cookie endpoints (ADR-0013, extended by ADR-0042).

  - `create` (`POST /session/new?token=…`): exchanges a token for the
    httpOnly session cookie. This is the client-driven path used by the
    dev Vite server (which serves the SPA itself and so never hits the
    prod `RootRedirect` exchange); the SPA calls it via the Vite proxy so
    a reload re-authenticates from the cookie.
  - `refresh` (`GET /session/refresh`): the open SPA calls it periodically
    to re-emit the cookie with a fresh max_age, so an open tab lasts until
    the login is thirty days old (issue #941) while a closed tab expires
    max_age after its last refresh. Both re-validate the token, so a
    revoked token stops authenticating (and the stale session is dropped)
    immediately; on a revoked token it also force-disconnects the live
    socket (issue #47).
  - `delete` (`DELETE /session`): explicit logout — empties the cookie and
    force-disconnects the user's live socket(s) (issue #47).
  - `auth_methods` (`GET /session/auth-methods`): tells the login screen
    which methods are actually usable, so it never offers a form that
    cannot authenticate. Unauthenticated on purpose — it exposes no more
    than which buttons to draw.

  A session carries exactly one credential: either a shared token
  (`client_token`) or an OAuth identity (`oauth_identity`, written by
  `KaoiroServerWeb.AuthController`). Both are re-validated on every
  request here — the token against `:client_tokens`, the identity against
  the allow-list — so revoking either takes effect at the next refresh
  rather than at cookie expiry.
  """

  use KaoiroServerWeb, :controller

  require Logger

  alias KaoiroServer.Auth
  alias KaoiroServer.DeviceAccessToken
  alias KaoiroServer.OAuth
  alias KaoiroServerWeb.SessionCredential

  # Matches ClientSocket's ticket salt.
  @ws_ticket_salt "client_ws"

  # GET /session/ticket: mints a short-lived ENCRYPTED WS ticket from a
  # valid cookie session (ADR-0013). The SPA fetches it on a reload — Vite
  # cannot carry the cookie on a WS upgrade, so the ticket (not the token)
  # rides the connect params. Encrypt (not sign): the embedded reusable
  # token must stay confidential so an XSS that reads the JS-held ticket
  # cannot Base64-decode the long-lived token out of it (ADR-0013 rejects
  # sign-only storage). The token itself never reaches JS. An OAuth
  # session carries its identity instead, which is not a secret but rides
  # the same encrypted envelope so ClientSocket has one thing to decrypt.
  #
  # A device access token (issue 801) gets the same ticket for its
  # identity. Its failure leaves the session alone: the cookie riding
  # along belongs to whoever else uses this browser, not to the bearer.
  def ticket(conn, _params) do
    case SessionCredential.resolve_request(conn) do
      {:bearer, {:ok, %{identity: identity, issued_at: issued_at}}} ->
        send_ticket(conn, identity, DeviceAccessToken.ends_at(issued_at))

      {:bearer, {:error, reason}} ->
        SessionCredential.reject_bearer(conn, reason, %{error: "unauthorized"})

      {:cookie, credential} ->
        case credential(credential) do
          {:ok, payload} ->
            ends_at = SessionCredential.login_ends_at(conn)
            send_ticket(conn, payload, ends_at, page_user(conn, payload))

          :error ->
            conn
            |> clear_session()
            |> put_status(:unauthorized)
            |> json(%{error: "unauthorized"})
        end
    end
  end

  defp send_ticket(conn, credential, ends_at, extra \\ %{}) do
    ticket = %{credential: credential, login_ends_at: ends_at}
    json(conn, Map.put(extra, :ticket, Phoenix.Token.encrypt(conn, @ws_ticket_salt, ticket)))
  end

  # Lets the page tell whether the next login is the same person (issue 1927).
  # Keyed, because a plain hash of an address can be guessed. A shared token
  # gets none: different people can hold it.
  defp page_user(conn, %{provider: provider, uid: uid}) do
    mac = :crypto.mac(:hmac, :sha256, conn.secret_key_base, ["page_user:", provider, 0, uid])
    %{user: Base.url_encode64(mac, padding: false)}
  end

  defp page_user(_conn, _token), do: %{}

  # Token read from the request body (not the query string) so it stays out
  # of access logs.
  #
  # A JSON content-type is REQUIRED, which is what keeps this endpoint
  # same-origin-only. SameSite=Lax alone does not: it withholds the
  # victim's cookie from a cross-site POST, but the response's
  # first-party Set-Cookie still lands, so a cross-site auto-submitting
  # form could swap an authenticated operator's session for one carrying
  # an attacker-chosen shared token. An HTML form can only send
  # urlencoded / multipart / text-plain, and a cross-origin `fetch` with
  # a JSON content-type is stopped by a CORS preflight this endpoint never
  # answers — so requiring JSON closes that displacement path without a
  # CSRF token round-trip.
  def create(conn, params) do
    if json_request?(conn) do
      exchange_token(conn, params)
    else
      send_resp(conn, :unsupported_media_type, "")
    end
  end

  defp exchange_token(conn, %{"token" => token}) when is_binary(token) and token != "" do
    case Auth.client_role(token) do
      {:ok, _role} ->
        # Resolves (or, on first use, creates) this token's kaoiro
        # user_id (issue #187, ADR-0050 D1). The raw token never leaves
        # this function; only its opaque hash becomes the store's lookup
        # key, and it is never logged.
        #
        # Authorization is already settled above (`Auth.client_role/1`);
        # `user` is used here only for the log line, never to gate this
        # login. So a `Users` outage (issue #305 M-B) must not block
        # login — proceed either way, logging `user_id=unavailable`
        # (never the hash) when the ledger can't be reached. The
        # ledger entry itself gets created on the agent's first
        # `set_permission` instead (`agents_channel.ex`'s
        # `resolve_permission_actor/1`, same source key, so the
        # eventual user_id does not diverge by path).
        case KaoiroServer.Users.get_or_create(
               {:token, Auth.client_token_hash(token)},
               "user",
               Auth.client_token_display_name(token)
             ) do
          {:ok, user} ->
            Logger.info("token login: user_id=#{user.id} name=#{inspect(user.display_name)}")

          {:error, :unavailable} ->
            Logger.info("token login: user_id=unavailable (Users store unreachable)")
        end

        conn
        # A token login supersedes any OAuth identity the browser held.
        |> SessionCredential.put_login({:token, token})
        |> send_resp(:no_content, "")

      {:error, _reason} ->
        send_resp(conn, :unauthorized, "")
    end
  end

  defp exchange_token(conn, _params), do: send_resp(conn, :bad_request, "")

  defp json_request?(conn) do
    case get_req_header(conn, "content-type") do
      [value | _rest] -> String.starts_with?(value, "application/json")
      [] -> false
    end
  end

  # A device access token (issue 801) is refreshed in the body instead:
  # no cookie is written, `iat` carries over so the absolute lifetime
  # still counts from the first issue, and a failure touches neither the
  # session nor any socket (an expired token is not a revocation; the
  # allow-list watcher already drops revoked identities).
  def refresh(conn, _params) do
    case SessionCredential.resolve_request(conn) do
      {:bearer, {:ok, %{identity: identity, issued_at: issued_at}}} ->
        refresh_bearer(conn, identity, issued_at)

      {:bearer, {:error, reason}} ->
        SessionCredential.reject_bearer(conn, reason, "")

      {:cookie, credential} ->
        refresh_cookie(conn, credential)
    end
  end

  defp refresh_bearer(conn, identity, issued_at) do
    now = System.system_time(:second)

    case DeviceAccessToken.expires_in(issued_at, now) do
      left when left > 0 ->
        json(conn, %{
          access_token: DeviceAccessToken.encrypt(identity, issued_at, now),
          token_type: "Bearer",
          expires_in: left
        })

      _none_left ->
        SessionCredential.reject_bearer(conn, :too_old, "")
    end
  end

  defp refresh_cookie(conn, credential) do
    case credential(credential) do
      {:ok, payload} ->
        # Re-put the same credential to mark the session written, so
        # Plug.Session re-emits the cookie with a fresh max_age (slides
        # the window).
        conn
        |> put_credential(payload)
        |> KaoiroServerWeb.PushController.refresh(credential)
        |> send_resp(:no_content, "")

      :error ->
        # Invalid/revoked: empty the session so the stale credential stops
        # authenticating (the cookie is re-emitted empty), and force-drop
        # any live socket still bound to it so revocation takes effect
        # immediately, not at the next reconnect (issue #47). For an OAuth
        # session that is what makes an allow-list line removal land on a
        # connected operator.
        disconnect_sockets(conn)

        conn
        |> clear_session()
        |> send_resp(:unauthorized, "")
    end
  end

  # DELETE /session: explicit logout. Empties the cookie and force-drops
  # the user's live socket(s) so an operator session ends at once rather
  # than lingering until the token expires or the tab reconnects (#47).
  def delete(conn, _params) do
    disconnect_sockets(conn)

    conn
    |> KaoiroServerWeb.PushController.logout()
    |> clear_session()
    |> send_resp(:no_content, "")
  end

  # GET /session/auth-methods: which login methods this deployment can
  # actually serve (ADR-0042). `token` is false when :client_tokens holds
  # no usable entry (the fail-closed state of issue #28), `oauth` lists
  # only providers whose credentials are complete.
  # `device` says whether the device authorization grant (issue 801) can
  # be served to this request (KaoiroServerWeb.DeviceAvailability).
  def auth_methods(conn, _params) do
    methods = %{
      token: Auth.token_auth_enabled?(),
      oauth: OAuth.enabled_providers(),
      device: KaoiroServerWeb.DeviceAvailability.check(conn) == :ok
    }

    if KaoiroServer.LaunchTicket.enabled?() do
      json(conn, %{methods | token: false} |> Map.put(:standalone, true))
    else
      json(conn, methods)
    end
  end

  # Takes the cookie credential SessionCredential re-validated and returns
  # the value that should ride the WS ticket / be re-written to the
  # cookie. The "is this still valid" check stays in SessionCredential
  # (issue #232) so RequireOperatorPlug's HTTP operator gate cannot drift
  # from this definition; this only unwraps its tagged-tuple shape back to
  # this controller's existing bare token / identity-map return.
  defp credential(resolved) do
    case resolved do
      {:oauth, identity} -> {:ok, identity}
      {:token, token} -> {:ok, token}
      nil -> :error
    end
  end

  defp put_credential(conn, %{provider: _provider, uid: _uid} = identity),
    do: put_session(conn, "oauth_identity", identity)

  defp put_credential(conn, token), do: put_session(conn, "client_token", token)

  # Broadcasts the Phoenix "disconnect" control event to the socket id of
  # whichever credential the session holds, so ClientSocket drops every
  # connection bound to it (issue #47). An empty session addresses
  # nothing. Neither does a login that only got too old (issue #941): the
  # id is shared by every session of the identity, and a newer one is valid.
  defp disconnect_sockets(conn) do
    unless SessionCredential.login_expired?(conn) do
      [
        Auth.socket_id(get_session(conn, "client_token")),
        identity_socket_id(get_session(conn, "oauth_identity"))
      ]
      |> Enum.reject(&is_nil/1)
      |> Enum.each(&KaoiroServerWeb.Endpoint.broadcast(&1, "disconnect", %{}))
    end
  end

  defp identity_socket_id(%{provider: provider, uid: uid}),
    do: Auth.oauth_socket_id(provider, uid)

  defp identity_socket_id(_identity), do: nil
end
