defmodule KaoiroServerWeb.AuthController do
  @moduledoc """
  The browser's OAuth login endpoints (ADR-0042).

  - `request` (`GET /auth/:provider`): starts the flow — redirects to the
    provider and stashes the OAuth2 `state` in the session cookie, bound
    to the provider it was minted for.
  - `callback` (`GET /auth/:provider/callback`): verifies that state,
    resolves the identity, checks it against
    `KaoiroServer.OAuthAllowlist`, and on success stores only
    `%{provider:, uid:}` in the session before redirecting to the
    initiating page. The role is deliberately NOT stored: it is re-resolved
    from the allow-list on every connect / refresh (ADR-0042), the same
    way the token path re-resolves `Auth.client_role/1`.

  An unknown or unconfigured provider 404s. Every other failure ends as
  a redirect with `auth_error` set to one of
  `provider_error` | `not_allowed` | `invalid_state`, which is the
  contract both login screens render.
  """

  use KaoiroServerWeb, :controller

  require Logger

  alias KaoiroServer.OAuth
  alias KaoiroServer.OAuthAllowlist
  alias KaoiroServerWeb.{RootRedirect, SessionCredential}

  @state_key "oauth_session_params"

  def request(conn, %{"provider" => provider}) do
    if OAuth.enabled?(provider) do
      start_flow(conn, provider, login_target(conn.query_params))
    else
      unknown_provider(conn)
    end
  end

  defp login_target(%{"device" => "1"}), do: :device
  defp login_target(%{"client" => "web"}), do: :web
  defp login_target(_), do: :dashboard

  def callback(conn, %{"provider" => provider} = params) do
    # The state is single-use: drop it before doing anything else so a
    # replayed callback cannot reuse it, whatever the outcome below.
    stored = get_session(conn, @state_key)
    conn = delete_session(conn, @state_key)

    if OAuth.enabled?(provider) do
      conn = assign(conn, :oauth_return, return_target(stored))
      finish_flow(conn, provider, params, stored)
    else
      unknown_provider(conn)
    end
  end

  defp return_target(%{target: :device}), do: :device
  defp return_target(%{target: :web}), do: :web

  defp return_target(nil) do
    if Application.get_env(:kaoiro_server, :serve_dashboard, true),
      do: Application.fetch_env!(:kaoiro_server, :default_client),
      else: :expired_device
  end

  defp return_target(_), do: :dashboard

  defp start_flow(conn, provider, target) do
    case OAuth.authorize_url(provider) do
      {:ok, %{url: url, session_params: session_params}} ->
        conn
        # The provider is stored alongside the state so a state minted
        # for one provider cannot be spent on another provider's
        # callback.
        |> put_session(@state_key, %{provider: provider, params: session_params, target: target})
        |> redirect(external: url)

      {:error, error} ->
        log_failure(provider, "authorize_url", error)
        return_to_login(assign(conn, :oauth_return, target), "provider_error")
    end
  end

  defp finish_flow(conn, provider, params, %{provider: provider, params: session_params}) do
    case OAuth.callback(provider, params, session_params) do
      {:ok, identity} ->
        grant(conn, identity)

      {:error, %Assent.CallbackCSRFError{} = error} ->
        log_failure(provider, "callback", error)
        return_to_login(conn, "invalid_state")

      {:error, %Assent.MissingParamError{key: "state"} = error} ->
        log_failure(provider, "callback", error)
        return_to_login(conn, "invalid_state")

      {:error, error} ->
        log_failure(provider, "callback", error)
        return_to_login(conn, "provider_error")
    end
  end

  # No stored state at all, or one minted for a different provider: the
  # request did not start here, so there is nothing to verify against.
  defp finish_flow(conn, provider, _params, _stored) do
    Logger.warning("OAuth callback for #{provider} carried no matching state")
    return_to_login(conn, "invalid_state")
  end

  defp grant(conn, %{provider: provider, uid: uid, display_name: display_name}) do
    case OAuthAllowlist.role_for(provider, uid) do
      nil ->
        # The uid is logged on purpose: it is the exact string the
        # operator has to add to the allow-list to let this person in,
        # and it is an identity the provider just vouched for, not a
        # secret.
        Logger.warning("OAuth login rejected, not on the allow-list: #{provider}:#{uid}")

        return_to_login(conn, "not_allowed")

      _role ->
        # Resolves (or, on a first login, creates) this identity's kaoiro
        # user_id (issue #187, ADR-0050 D1). display_name falls back to
        # uid when the provider gave none (マスター決裁 2026-08-09 #1).
        #
        # Authorization is already settled above (`OAuthAllowlist.role_for/2`);
        # `user` is used here only for the log line, never to gate this
        # login. A `Users` outage (issue #305 M-B) must not block login —
        # proceed either way, logging `user_id=unavailable` when the
        # ledger can't be reached. The ledger entry itself gets created
        # on the agent's first `set_permission` instead
        # (`agents_channel.ex`'s `resolve_permission_actor/1`, same
        # source key, so the eventual user_id does not diverge by path).
        case KaoiroServer.Users.get_or_create(
               {:oauth, provider, uid},
               "user",
               display_name || uid
             ) do
          {:ok, user} ->
            Logger.info(
              "OAuth login: user_id=#{user.id} name=#{inspect(user.display_name)} " <>
                "provider=#{provider}"
            )

          {:error, :unavailable} ->
            Logger.info(
              "OAuth login: user_id=unavailable (Users store unreachable) provider=#{provider}"
            )
        end

        conn
        # One credential per session: an OAuth login supersedes any
        # shared token the same browser had exchanged earlier. The
        # session keeps only provider/uid — display_name is not
        # re-derived from it (Users is the SoT after creation).
        |> SessionCredential.put_login({:oauth, %{provider: provider, uid: uid}})
        |> return_to_login(nil)
    end
  end

  # Set an explicit fragment so the browser cannot inherit one from an
  # earlier redirect in the login flow.
  defp return_to_login(conn, error) do
    path =
      case {conn.assigns.oauth_return, error} do
        {:device, nil} -> "/device?resume=1#_"
        {:device, reason} -> "/device?resume=1&auth_error=#{reason}#_"
        {:expired_device, _} -> "/device?auth_error=invalid_state#_"
        {client, nil} -> RootRedirect.path(client)
        {client, reason} -> RootRedirect.path(client) <> "?auth_error=#{reason}"
      end

    redirect(conn, to: path)
  end

  defp unknown_provider(conn), do: send_resp(conn, :not_found, "unknown provider")

  # Log only the type. Assent 0.3.2 can include the provider's response
  # headers and body in the message. Either may contain sensitive data.
  defp log_failure(provider, phase, %{__struct__: type}) do
    Logger.warning("OAuth #{phase} failed for #{provider}: #{inspect(type)}")
  end

  defp log_failure(provider, phase, error) do
    Logger.warning("OAuth #{phase} failed for #{provider}: #{inspect(error)}")
  end
end
