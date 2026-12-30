defmodule KaoiroServerWeb.AgentSerializerV1 do
  @moduledoc false
  @behaviour Phoenix.Socket.Serializer
  defdelegate encode!(message), to: Phoenix.Socket.V1.JSONSerializer
  defdelegate fastlane!(message), to: Phoenix.Socket.V1.JSONSerializer

  def decode!(raw, opts),
    do: KaoiroServerWeb.Undecodable.decode!(Phoenix.Socket.V1.JSONSerializer, raw, opts)
end
