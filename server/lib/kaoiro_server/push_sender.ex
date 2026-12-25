defmodule KaoiroServer.PushSender do
  @moduledoc false

  def load({path, contact}) do
    with true <- is_binary(contact) and byte_size(contact) <= 256,
         {:ok, %URI{scheme: scheme, userinfo: nil}} when scheme in ["https", "mailto"] <-
           URI.new(contact),
         {:ok, pem} <- File.read(path),
         [entry] <- :public_key.pem_decode(pem),
         {:ECPrivateKey, _, _, {:namedCurve, {1, 2, 840, 10045, 3, 1, 7}}, _, _} = decoded <-
           :public_key.pem_entry_decode(entry),
         {point, _} <- :crypto.generate_key(:ecdh, :secp256r1, elem(decoded, 2)) do
      public = Base.url_encode64(point, padding: false)
      {:ok, %{pem: pem, public: public, id: :crypto.hash(:sha256, point), contact: contact}}
    else
      _ -> {:error, :invalid_key}
    end
  end

  def origin(endpoint) when is_binary(endpoint) and byte_size(endpoint) <= 2048 do
    with true <- Regex.match?(~r/\A[\x21-\x5b\x5d-\x7e]+\z/, endpoint),
         {:ok,
          %URI{
            scheme: "https",
            port: 443,
            host: host,
            userinfo: nil,
            fragment: nil,
            path: "/" <> rest
          }}
         when is_binary(host) and rest != "" <- URI.new(endpoint),
         origin = "https://" <> host,
         true <- String.starts_with?(endpoint, [origin <> "/", origin <> ":443/"]),
         true <- provider?(host, rest) do
      {:ok, origin}
    else
      _ -> {:error, :endpoint}
    end
  end

  def origin(_), do: {:error, :endpoint}

  defp provider?("fcm.googleapis.com", path),
    do: Regex.match?(~r/\A(?:wp|fcm\/send)\/[A-Za-z0-9][A-Za-z0-9_:.~-]*\z/, path)

  defp provider?("updates.push.services.mozilla.com", _), do: true

  defp provider?(host, _),
    do:
      Regex.match?(
        ~r/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(push\.apple\.com|notify\.windows\.com)\z/,
        host
      )

  def authorization(key, tokens, origin, now) do
    case tokens do
      %{^origin => {jwt, until}} when now < until ->
        {header(key, jwt), tokens}

      _ ->
        claims = %{aud: origin, exp: now + 7200, sub: key.contact}

        {:ok, jwt} =
          Assent.JWTAdapter.AssentJWT.sign(claims, "ES256", key.pem, json_library: Jason)

        tokens = if map_size(tokens) < 100, do: tokens, else: %{}
        {header(key, jwt), Map.put(tokens, origin, {jwt, now + 3600})}
    end
  end

  defp header(key, jwt), do: "vapid t=" <> jwt <> ", k=" <> key.public

  def post(endpoint, header) do
    with {:ok, _} <- origin(endpoint) do
      task = Task.Supervisor.async_nolink(__MODULE__.Tasks, fn -> request(endpoint, header) end)

      case Task.yield(task, 8000) do
        {:ok, result} ->
          result

        _ ->
          Task.shutdown(task, :brutal_kill)
          {:error, :transport}
      end
    end
  end

  defp request(endpoint, header) do
    case Req.post(endpoint,
           headers: [
             {"authorization", header},
             {"ttl", "3600"},
             {"urgency", "high"},
             {"topic", "reply-wait"}
           ],
           body: "",
           redirect: false,
           retry: false,
           compressed: false,
           raw: true,
           connect_options: [timeout: 3000],
           into: &discard/2
         ) do
      {:ok, %{status: status}} -> {:ok, status}
      _ -> {:error, :transport}
    end
  rescue
    _ -> {:error, :transport}
  catch
    _, _ -> {:error, :transport}
  end

  defp discard({:data, data}, {request, response}) do
    size = Req.Response.get_private(response, :push_bytes, 0) + byte_size(data)
    response = Req.Response.put_private(response, :push_bytes, size)
    action = if size >= 4096, do: :halt, else: :cont
    {action, {request, response}}
  end
end
