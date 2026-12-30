defmodule KaoiroServerWeb.AgentSerializer do
  @moduledoc false
  @behaviour Phoenix.Socket.Serializer
  defdelegate encode!(message), to: Phoenix.Socket.V2.JSONSerializer
  defdelegate fastlane!(message), to: Phoenix.Socket.V2.JSONSerializer

  def decode!(raw, opts),
    do: KaoiroServerWeb.Undecodable.decode!(Phoenix.Socket.V2.JSONSerializer, raw, opts)
end
