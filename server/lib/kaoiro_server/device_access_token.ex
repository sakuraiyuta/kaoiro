defmodule KaoiroServer.DeviceAccessToken do
  @moduledoc """
  The bearer access token a native client receives from the device
  authorization grant (issue 801, RFC 8628). It is a `Phoenix.Token`
  encryption of `%{provider, uid, iat}` under its own salt, so it carries
  the same identity as the browser's OAuth session cookie and the server
  keeps no state for it.

  Two lifetimes apply. The sliding lifetime runs from the token's
  `signed_at` (the issue or refresh time) and is checked by
  `Phoenix.Token.decrypt/4`. The absolute lifetime runs from `iat`, the
  time of the first issue, which a refresh carries over unchanged, so a
  stolen token cannot be kept alive by refreshing it forever. The browser
  login has the same absolute lifetime in `KaoiroServerWeb.SessionCredential`;
  the constants are kept apart on purpose.
  """

  @salt "device_access"
  @sliding 259_200
  @absolute 2_592_000
  @skew 60

  @type identity :: %{provider: String.t(), uid: String.t()}

  @doc "Encrypts `identity` with first-issue time `iat`, signed at `now` (Unix seconds)."
  @spec encrypt(identity(), integer(), integer()) :: String.t()
  def encrypt(%{provider: provider, uid: uid}, iat, now) do
    Phoenix.Token.encrypt(
      KaoiroServerWeb.Endpoint,
      @salt,
      %{provider: provider, uid: uid, iat: iat},
      signed_at: now,
      max_age: @sliding
    )
  end

  @doc """
  Decrypts `token` and checks the absolute lifetime against `now` (Unix seconds).
  `Plug.Crypto` uses `System.os_time(:millisecond)` for the sliding lifetime.
  A failure carries no part of the payload.
  """
  @spec decrypt(String.t(), integer()) ::
          {:ok, %{identity: identity(), issued_at: integer()}}
          | {:error, :invalid | :expired | :too_old}
  def decrypt(token, now) do
    case Phoenix.Token.decrypt(KaoiroServerWeb.Endpoint, @salt, token, max_age: @sliding) do
      {:ok, payload} -> check_payload(payload, now)
      {:error, :expired} -> {:error, :expired}
      {:error, _reason} -> {:error, :invalid}
    end
  end

  @doc """
  Parses `KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO` to Unix seconds, 0 when unset.
  Raises on another form, on a time before 1970 or at its start, since 0 is
  unset, and on a future time, which would refuse every new token as well.
  """
  @spec parse_revoked_up_to!(String.t() | nil, integer()) :: integer()
  def parse_revoked_up_to!(value, now) do
    with value when value != "" <- String.trim(value || ""),
         {:ok, %DateTime{microsecond: {0, 0}} = time, _offset} <- DateTime.from_iso8601(value),
         unix when unix > 0 and unix <= now <- DateTime.to_unix(time) do
      unix
    else
      "" ->
        0

      _ ->
        raise "KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO: #{inspect(value)} is not a time such as " <>
                "2026-12-27T12:00:00Z: whole seconds, with an offset, after the start of 1970 " <>
                "and not after the server's time, " <>
                "#{now |> DateTime.from_unix!() |> DateTime.to_iso8601()}"
    end
  end

  @doc """
  The salt of the WebSocket ticket. With a revocation time it contains that
  time, so a ticket from before the setting, which can come from a revoked
  token, does not decrypt. Later tickets passed `decrypt/2` first.
  """
  @spec ticket_salt() :: String.t()
  def ticket_salt do
    case revoked_up_to() do
      0 -> "client_ws"
      time -> "client_ws:#{time}"
    end
  end

  @doc false
  def current_issue?(iat), do: iat > revoked_up_to()

  # The normal decrypt returns iat but hides the signing time. A second
  # check bounds that time from below without changing the token format.
  @doc false
  def push_expiry(token, iat, now) do
    case Phoenix.Token.decrypt(KaoiroServerWeb.Endpoint, @salt, token, max_age: 60) do
      {:ok, _} -> {:ok, min(now + @sliding - 60, ends_at(iat))}
      _ -> {:error, :refresh_required}
    end
  end

  defp revoked_up_to, do: Application.get_env(:kaoiro_server, :device_tokens_revoked_up_to, 0)

  @doc "When a token first issued at `issued_at` ends for good, however often it is refreshed."
  @spec ends_at(integer()) :: integer()
  def ends_at(issued_at), do: issued_at + @absolute

  @doc """
  Seconds left for a token first issued at `issued_at`, at `now`:
  `min(now + sliding, issued_at + absolute) - now`. Zero or less means
  no token may be issued.
  """
  @spec expires_in(integer(), integer()) :: integer()
  def expires_in(issued_at, now), do: min(now + @sliding, issued_at + @absolute) - now

  defp check_payload(%{provider: provider, uid: uid, iat: iat} = payload, now)
       when map_size(payload) == 3 and is_binary(provider) and provider != "" and
              is_binary(uid) and uid != "" and is_integer(iat) do
    cond do
      iat <= 0 or iat > now + @skew -> {:error, :invalid}
      now - iat >= @absolute or not current_issue?(iat) -> {:error, :too_old}
      true -> {:ok, %{identity: %{provider: provider, uid: uid}, issued_at: iat}}
    end
  end

  defp check_payload(_payload, _now), do: {:error, :invalid}
end
