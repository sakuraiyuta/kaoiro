defmodule KaoiroServer.ClientList do
  @moduledoc """
  Local lobby channels and their optional, untrusted product declarations.
  Each channel owns its registration until exit.
  """
  require Logger

  @registry __MODULE__.Registry
  @vocabulary ["panels.v1", "panels.v2"]
  @label ~r/\A[A-Za-z0-9][A-Za-z0-9._+-]{0,63}\z/

  @doc """
  Lists the calling channel and returns the features it declared that this
  server knows, also when the registration failed.
  """
  def register(params) do
    declaration = declaration(params)

    case register_declaration(declaration) do
      {:ok, _} -> :ok
      {:error, _} -> Logger.warning("client_registration_failed")
    end

    if declaration, do: declaration.features, else: []
  end

  # Losing the list must not refuse an otherwise valid join.
  defp register_declaration(value) do
    Registry.register(@registry, :clients, value)
  rescue
    _ in [ArgumentError, ErlangError] -> {:error, :clients_unavailable}
  end

  defp declaration(%{"client_declaration" => %{"name" => name, "version" => version} = data}) do
    if label?(name) and label?(version) do
      %{
        name: :binary.copy(name),
        version: :binary.copy(version),
        features: features(data["features"], @vocabulary)
      }
    end
  end

  defp declaration(_), do: nil

  defp label?(value), do: is_binary(value) and Regex.match?(@label, value)

  @doc false
  def features(values, vocabulary) when is_list(values) do
    prefix = Enum.take(values, 16)
    Enum.filter(vocabulary, &(&1 in prefix))
  end

  def features(_, _), do: []

  def list do
    # Cleanup can lag behind channel exit. A caller that missed registration
    # cannot obtain a sample with its own row.
    rows =
      for {pid, declaration} <- lookup(), Process.alive?(pid) do
        %{self: pid == self(), declaration: declaration}
      end

    if Enum.any?(rows, & &1.self) do
      {:ok, Enum.sort_by(rows, &order/1)}
    else
      {:error, :clients_unavailable}
    end
  end

  defp lookup do
    Registry.lookup(@registry, :clients)
  rescue
    _ in [ArgumentError, ErlangError] -> []
  end

  defp order(%{self: true}), do: {0, "", ""}
  defp order(%{declaration: nil}), do: {2, "", ""}
  defp order(%{declaration: data}), do: {1, data.name, data.version}
end
