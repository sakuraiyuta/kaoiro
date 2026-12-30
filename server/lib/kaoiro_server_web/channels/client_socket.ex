defmodule KaoiroServerWeb.ClientSocket do
  @moduledoc """
  Socket for client connections (public protocol, ADR-0009: Channels only,
  vsn=2.0.0). Access control resolves an admin/operator/viewer role
  (ADR-0050 D2) from one of
  two credentials: a shared token (ADR-0011, the ADR-0005 whitelist made
  concrete) or an OAuth identity checked against the allow-list
  (ADR-0042). Either one is resolved, in order, from: a short-lived
  `ticket` param (the reload path — the SPA mints it from the httpOnly
  cookie via GET /session/ticket, ADR-0013) or a `token` param (a raw
  shared token). The session cookie itself is not read here.

  A ticket carries the end of the login it was issued for (issue #942):
  thirty days after the browser login, or after the first issue of the
  device access token. No connection starts after that end, and an open
  one stops itself. A raw shared token has no login and no end.

  The role is resolved here on every connect, never carried in the
  credential: with no client tokens configured a token connection is
  rejected (fail-closed, issue #28), and an identity that has left the
  allow-list is rejected the same way. A misconfigured deployment is
  locked, not silently exposed as operator.

  A re-resolvable form of the credential is kept in the assigns so the
  resolution can be REPEATED while the socket is open: `role_for/1` is
  what `AgentsChannel`'s operator gate calls on every inbound operator
  action, so an allow-list demotion lands on a socket that is already
  connected instead of waiting for its next connect (issue #148).
  `role_for/1` is also what `AgentsChannel.join/3` calls before
  completing the join, closing the connect-to-join race where an
  allow-list change lands between this module resolving the snapshot
  role and the transport finishing its disconnect-topic subscription
  (issue #160). A shared token is reduced to its `Auth.socket_id/1`
  fingerprint first — the raw token never enters socket or channel
  state, so it cannot resurface in a crash report or heap dump.
  """

  use Phoenix.Socket
  use KaoiroServerWeb.Undecodable

  alias KaoiroServer.Auth
  alias KaoiroServer.DeviceAccessToken
  alias KaoiroServer.OAuthAllowlist

  @ws_ticket_max_age 30

  # An open socket compares the login's end with the wall clock at least this
  # often: a timer alone runs late after a suspend or a clock step.
  @login_check_seconds 600

  channel "agents:*", KaoiroServerWeb.AgentsChannel

  defoverridable init: 1, handle_info: 2

  # The transport process, not `connect/3`, owns the timer.
  @impl Phoenix.Socket.Transport
  def init({_state, %Phoenix.Socket{assigns: assigns}} = state) do
    schedule_login_check(assigns.login_ends_at)
    super(state)
  end

  # Ends this socket alone. The "disconnect" broadcast addresses every socket
  # of the identity, including those of a newer login.
  @impl Phoenix.Socket.Transport
  def handle_info({:login_check, ends_at}, state) do
    if login_ended?(ends_at) do
      {:stop, {:shutdown, :disconnected}, state}
    else
      schedule_login_check(ends_at)
      {:ok, state}
    end
  end

  # ClientSerializer's refusal marker must never reach the wire.
  def handle_info({:socket_push, :text, ""}, state), do: {:ok, state}

  def handle_info(message, state), do: super(message, state)

  defp schedule_login_check(nil), do: :ok

  defp schedule_login_check(ends_at) do
    wait = login_check_ms(ends_at, System.system_time(:second))
    Process.send_after(self(), {:login_check, ends_at}, wait)
  end

  @doc false
  def login_check_ms(ends_at, now),
    do: (ends_at - now) |> max(0) |> min(@login_check_seconds) |> Kernel.*(1000)

  defp login_ended?(nil), do: false
  defp login_ended?(ends_at), do: System.system_time(:second) >= ends_at

  @impl true
  def connect(params, socket, _connect_info) do
    {credential, ends_at} =
      ticket_credential(socket, params["ticket"]) || {credential(params["token"]), nil}

    case if(login_ended?(ends_at), do: nil, else: role_for(credential)) do
      nil ->
        :error

      role ->
        # Stamp a credential-derived id (issue #47) so a logout /
        # revocation can target this socket via Endpoint.disconnect.
        # Derived from the underlying token or identity, never stored raw.
        {:ok,
         socket
         |> assign(:role, role)
         |> assign(:credential, re_resolvable(credential))
         |> assign(:login_ends_at, ends_at)
         |> assign(:socket_id, socket_id(credential))}
    end
  end

  # What the gate re-resolves from later. A shared token is replaced by
  # its fingerprint so the secret itself is not retained (ふじ must-fix A
  # on issue #148); an OAuth identity is not a secret and is kept as is.
  defp re_resolvable({:token, token}), do: {:token_fingerprint, Auth.socket_id(token)}
  defp re_resolvable({:oauth, _identity} = credential), do: credential

  @doc """
  Resolves a credential to its role, or `nil` when it authorizes nothing
  (unknown token, identity off the allow-list, unusable shape).

  Both sources are consulted live rather than trusting a role captured
  at login time, so removing or downgrading an allow-list line lands at
  the next call — connect (ADR-0042) or an operator action on an
  already-open socket (issue #148).

  `{:token, token}` is the connect-time shape (the presented secret);
  `{:token_fingerprint, fp}` is what an open socket carries, resolved by
  digest so the token stays out of process state.
  """
  @spec role_for(term()) :: :viewer | :operator | :admin | nil
  def role_for({:token, token}), do: unwrap(Auth.client_role(token))

  def role_for({:token_fingerprint, fingerprint}),
    do: unwrap(Auth.client_role_by_fingerprint(fingerprint))

  def role_for({:oauth, %{provider: provider, uid: uid}}),
    do: OAuthAllowlist.role_for(provider, uid)

  def role_for(_credential), do: nil

  defp unwrap({:ok, role}), do: role
  defp unwrap({:error, _reason}), do: nil

  defp socket_id({:token, token}), do: Auth.socket_id(token)

  defp socket_id({:oauth, %{provider: provider, uid: uid}}),
    do: Auth.oauth_socket_id(provider, uid)

  # Decrypts a short-lived WS ticket back to its credential (ADR-0013), or
  # nil when absent/expired/forged — Vite cannot carry the cookie on a WS
  # upgrade, so the reload path authenticates with this ticket instead.
  # Decrypt (not verify): the ticket is encrypted so an embedded token
  # stays confidential against an XSS reading the JS-held ticket.
  defp ticket_credential(_socket, nil), do: nil

  defp ticket_credential(socket, ticket) do
    salt = DeviceAccessToken.ticket_salt()

    case Phoenix.Token.decrypt(socket, salt, ticket, max_age: @ws_ticket_max_age) do
      {:ok, %{credential: payload, login_ends_at: ends_at}} when is_integer(ends_at) ->
        {credential(payload), ends_at}

      _expired_forged_or_older ->
        nil
    end
  end

  # A ticket / session payload is either a raw token (ADR-0013) or an
  # OAuth identity map (ADR-0042); the shape tells them apart.
  defp credential(token) when is_binary(token) and token != "", do: {:token, token}

  defp credential(%{provider: provider, uid: uid})
       when is_binary(provider) and is_binary(uid),
       do: {:oauth, %{provider: provider, uid: uid}}

  defp credential(_payload), do: nil

  # Credential-derived id (issue #47): lets the server force-disconnect
  # this socket on logout / revocation. connect/3 only succeeds with a
  # valid credential, so the assign is always a binary here.
  @impl true
  def id(socket), do: socket.assigns[:socket_id]
end
