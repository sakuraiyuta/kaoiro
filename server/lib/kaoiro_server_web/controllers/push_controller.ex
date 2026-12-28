defmodule KaoiroServerWeb.PushController do
  use KaoiroServerWeb, :controller

  alias KaoiroServer.{Auth, DeviceAccessToken, Push, PushSender, PushWaits, Users}
  alias KaoiroServerWeb.{ClientSocket, SessionCredential}

  @wait_salt "push_wait"

  def wait(conn, _), do: respond(conn, :wait)
  def status(conn, _), do: respond(conn, :status)
  def put(conn, _), do: respond(conn, :put)
  def delete(conn, _), do: respond(conn, :delete)

  defp respond(conn, operation) do
    conn = put_resp_header(conn, "cache-control", "no-store")

    result =
      case get_req_header(conn, "authorization") do
        [] -> cookie(conn, operation)
        headers -> web(conn, operation, headers, conn.private[:push_origin])
      end

    case result do
      {:ok, config} ->
        json(conn, config)

      :ok when operation == :put ->
        # Keep the server lease aligned with the cookie's sliding lifetime.
        conn |> put_session("login_at", get_session(conn, "login_at")) |> send_resp(204, "")

      :ok ->
        send_resp(conn, 204, "")

      {:bearer_error, :insufficient_scope} ->
        conn
        |> put_resp_header(
          "www-authenticate",
          SessionCredential.www_authenticate(:insufficient_scope)
        )
        |> put_status(:forbidden)
        |> json(%{error: :forbidden})

      {:bearer_error, reason} ->
        SessionCredential.reject_bearer(conn, reason, %{error: :unauthorized})

      {:error, :disabled} ->
        json(conn, %{state: "disabled"})

      {:error, reason} ->
        conn |> put_status(status_code(reason)) |> json(%{error: reason})
    end
  end

  defp cookie(conn, operation) do
    credential = SessionCredential.resolve(conn)

    with role when role in [:operator, :admin] <- ClientSocket.role_for(credential),
         true <- Push.configured?(),
         identity = source(credential),
         {:ok, %{id: owner}} <- Users.get_or_create(identity, "user", nil) do
      session = %{owner: owner, lease: lease(conn, identity), expires: expires(conn)}
      perform(conn, operation, session)
    else
      :viewer -> {:error, :forbidden}
      false -> {:error, :disabled}
      {:error, :unavailable} -> {:error, :unavailable}
      _ -> {:error, :unauthorized}
    end
  end

  defp web(_, _, _, nil), do: {:error, :unauthorized}

  defp web(conn, :wait, headers, origin) do
    with ["PushWait " <> token] <- headers,
         true <- SessionCredential.secure_transport?(conn) || {:error, :invalid_request},
         {:ok, {id, wait_id}} when is_binary(wait_id) and byte_size(wait_id) == 16 <-
           Phoenix.Token.verify(conn, @wait_salt, token, max_age: 259_200),
         true <- valid_digest?(id),
         {:ok, device} <- Push.call({:lookup, id, wait_id, origin}),
         :ok <- Push.lookup_role(device.owner) do
      PushWaits.lookup(device)
    else
      {:error, reason} when reason in [:unavailable, :forbidden, :invalid_request] ->
        {:error, reason}

      _ ->
        {:error, :unauthorized}
    end
  end

  defp web(conn, operation, headers, origin) do
    now = System.system_time(:second)

    with {:bearer, {:ok, %{identity: identity, issued_at: iat}}} <-
           SessionCredential.resolve_request(conn),
         role when role in [:operator, :admin] <- ClientSocket.role_for({:oauth, identity}),
         {:ok, %{id: owner}} <- Users.get_or_create(source({:oauth, identity}), "user", nil) do
      session = %{owner: owner, lease: {:web, origin, iat}}

      case operation do
        :status ->
          with {:ok, config} <- Push.call({:status, nil, session}),
               do: {:ok, Map.take(config, [:public_key])}

        :delete ->
          perform(conn, :delete, session)

        :put ->
          [header] = headers
          {:ok, token} = SessionCredential.bearer_token(header)

          with {:ok, expiry} <- DeviceAccessToken.push_expiry(token, iat, now),
               {:ok, pair} <- perform(conn, :put, Map.put(session, :expires, expiry)) do
            {:ok, %{expires_at: expiry, wait_token: Phoenix.Token.sign(conn, @wait_salt, pair)}}
          else
            {:error, :expired} -> {:bearer_error, :expired}
            error -> error
          end
      end
    else
      {:bearer, {:error, reason}} -> {:bearer_error, reason}
      :viewer -> {:bearer_error, :insufficient_scope}
      nil -> {:bearer_error, :not_allowed}
      {:error, :unavailable} -> {:error, :unavailable}
    end
  end

  defp perform(conn, :status, session) do
    case get_req_header(conn, "x-push-device") do
      [] ->
        Push.call({:status, nil, session})

      [id] ->
        if valid_digest?(id), do: Push.call({:status, id, session}), else: {:error, :invalid}

      _ ->
        {:error, :invalid}
    end
  end

  defp perform(conn, :wait, session) do
    with [id] <- get_req_header(conn, "x-push-device"),
         true <- valid_digest?(id),
         {:ok, device} <- Push.call({:device, id, session}) do
      PushWaits.lookup(device)
    else
      {:error, reason} -> {:error, reason}
      _ -> {:error, :forbidden}
    end
  end

  defp perform(conn, :put, session) do
    with {:ok,
          %{
            "endpoint" => endpoint,
            "language" => language,
            "turn_ends" => turn_ends,
            "excluded" => excluded
          }} <- read_json(conn),
         {:ok, _} <- PushSender.origin(endpoint),
         true <- language in ["en", "ja"] and is_boolean(turn_ends),
         true <- is_list(excluded) and length(excluded) <= 256,
         true <- Enum.all?(excluded, &(is_binary(&1) and byte_size(&1) in 1..128)) do
      Push.call(
        {:put,
         Map.merge(session, %{
           endpoint: endpoint,
           language: language,
           turn_ends: turn_ends,
           excluded: excluded
         })}
      )
    else
      {:error, reason} when reason != :endpoint -> {:error, reason}
      _ -> {:error, :invalid}
    end
  end

  defp perform(conn, :delete, session) do
    with {:ok, %{"device" => id}} <- read_json(conn),
         true <- valid_digest?(id) do
      Push.call({:delete, id, session})
    else
      {:error, reason} -> {:error, reason}
      _ -> {:error, :invalid}
    end
  end

  defp read_json(conn) do
    with [type] <- get_req_header(conn, "content-type"),
         {:ok, "application", "json", _} <- Plug.Conn.Utils.media_type(type) do
      case read_body(conn, length: 16_384) do
        {:ok, body, _} when byte_size(body) <= 16_384 ->
          case Jason.decode(body) do
            {:ok, value} -> {:ok, value}
            _ -> {:error, :invalid}
          end

        {stage, _, _} when stage in [:ok, :more] ->
          {:error, :too_large}

        _ ->
          {:error, :invalid}
      end
    else
      _ -> {:error, :unsupported_media_type}
    end
  end

  defp valid_digest?(id), do: is_binary(id) and Regex.match?(~r/\A[0-9a-f]{64}\z/, id)

  defp status_code(:invalid_request), do: :bad_request
  defp status_code(:refresh_required), do: :conflict
  defp status_code(:invalid), do: :bad_request
  defp status_code(:too_large), do: 413
  defp status_code(:limit), do: :conflict
  defp status_code(:unavailable), do: :service_unavailable
  defp status_code(reason), do: reason

  def refresh(conn, credential) do
    if Push.configured?() and credential do
      Push.session({:refresh, lease(conn, source(credential)), expires(conn)})
    end

    conn
  end

  def logout(conn) do
    if Push.configured?() do
      identity =
        case get_session(conn) do
          %{"oauth_identity" => %{provider: provider, uid: uid}} -> {:oauth, provider, uid}
          %{"client_token" => token} when is_binary(token) -> source({:token, token})
          _ -> nil
        end

      if identity, do: Push.session({:logout, lease(conn, identity)})
    end

    conn
  end

  defp source({:oauth, %{provider: provider, uid: uid}}), do: {:oauth, provider, uid}
  defp source({:token, token}), do: {:token, Auth.client_token_hash(token)}

  defp lease(conn, identity) do
    input = :erlang.term_to_binary({:push_lease, identity, get_session(conn, "login_at")})
    :crypto.mac(:hmac, :sha256, conn.secret_key_base, input)
  end

  defp expires(conn) do
    min(SessionCredential.login_ends_at(conn), System.system_time(:second) + 259_200)
  end
end
