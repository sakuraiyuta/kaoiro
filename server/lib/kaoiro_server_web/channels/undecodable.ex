defmodule KaoiroServerWeb.Undecodable do
  @moduledoc false
  require Logger

  # Phoenix re-raises decoder failures from its bounded worker. Tag only
  # this step so the transport still propagates unrelated dispatch errors.
  def decode!(serializer, raw, opts) do
    msg = serializer.decode!(raw, opts)

    if is_binary(msg.topic) and is_binary(msg.event) and
         Enum.all?([msg.topic, msg.event, msg.ref, msg.join_ref], &valid_text?/1) do
      msg
    else
      throw({__MODULE__, nil})
    end
  rescue
    error -> throw({__MODULE__, position(error)})
  end

  defp valid_text?(value), do: not is_binary(value) or String.valid?(value)

  defp position(%Jason.DecodeError{position: position}), do: position
  defp position(_error), do: nil

  def drop({raw, _opts}, position, socket, state) do
    Logger.warning(
      "Dropped an undecodable frame on #{inspect(socket)}: " <>
        "#{IO.iodata_length(raw)} bytes, position #{inspect(position)}#{joined(state)}"
    )
  end

  # Only a single confirmed join identifies the sender unambiguously.
  # This diagnostic is optional if Phoenix changes its private state.
  defp joined({%{channels: channels}, _}) when map_size(channels) == 1 do
    case Map.to_list(channels) do
      [{topic, {_, _, :joined}}] when is_binary(topic) -> ", joined #{inspect(topic)}"
      _ -> ""
    end
  end

  defp joined(_), do: ""

  defmacro __using__(_opts) do
    quote do
      defoverridable handle_in: 2

      @impl Phoenix.Socket.Transport
      def handle_in(message, state) do
        super(message, state)
      catch
        :throw, {KaoiroServerWeb.Undecodable, position} ->
          KaoiroServerWeb.Undecodable.drop(message, position, __MODULE__, state)
          {:ok, state}
      end
    end
  end
end
