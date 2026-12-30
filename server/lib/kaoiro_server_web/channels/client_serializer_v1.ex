defmodule KaoiroServerWeb.ClientSerializerV1 do
  @moduledoc false
  @behaviour Phoenix.Socket.Serializer

  defdelegate encode!(message), to: Phoenix.Socket.V1.JSONSerializer
  defdelegate decode!(data, options), to: KaoiroServerWeb.AgentSerializerV1
  defdelegate fastlane!(message), to: KaoiroServerWeb.ClientSerializer
end
