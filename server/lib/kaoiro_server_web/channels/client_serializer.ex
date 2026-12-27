defmodule KaoiroServerWeb.ClientSerializer do
  @moduledoc false
  @behaviour Phoenix.Socket.Serializer
  require Logger

  defdelegate encode!(message), to: Phoenix.Socket.V2.JSONSerializer
  defdelegate decode!(data, options), to: Phoenix.Socket.V2.JSONSerializer

  # Fastlane bypasses handle_out. Raising here would stop every channel
  # using this serializer. Empty text fits the callback contract but cannot
  # be a JSON frame, so ClientSocket can consume it before transport.
  def fastlane!(%Phoenix.Socket.Broadcast{event: event}) do
    Logger.warning("Dropping unintercepted client broadcast #{inspect(event)}")
    {:socket_push, :text, ""}
  end
end
