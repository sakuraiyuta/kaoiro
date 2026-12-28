defmodule KaoiroServerWeb.SheetAgentEvents do
  @moduledoc false

  import Phoenix.Channel, only: [reply: 2, socket_ref: 1]
  import Phoenix.Socket, only: [assign: 3]
  alias KaoiroServer.{InterAgentReplyBasis, StateSheets}
  alias KaoiroServerWeb.SheetEvents

  # Stay below the wrapper's ten seconds, allowing for a burst of saves.
  @timeout 9_000

  def request(socket, owner, kind, payload) do
    SheetEvents.protect(
      fn -> dispatch(socket, owner, kind, payload) end,
      fn -> {:reply, wire(lost(kind)), socket} end
    )
  end

  defp dispatch(socket, owner, kind, payload) do
    cond do
      not socket.assigns.state_sheet ->
        reject(socket, :sheet_unavailable)

      not InterAgentReplyBasis.sheets?(socket.assigns.agent_id, self()) ->
        reject(socket, :agent_leaving)

      socket.assigns[:sheet_request] ->
        reject(socket, :sheet_busy)

      is_nil(socket.ref) or not is_map(payload) ->
        reject(socket, :invalid_payload)

      true ->
        case parse(kind, Map.delete(payload, "version")) do
          {:ok, command} ->
            enqueue(socket, owner, kind, command)

          {:error, field} ->
            {:reply, {:error, Map.put(SheetEvents.error(:invalid_payload), :field, field)},
             socket}
        end
    end
  end

  defp parse(:read, params) do
    cond do
      Map.keys(params) -- ["include_row"] != [] ->
        {:error, "unknown_field"}

      not Map.has_key?(params, "include_row") ->
        {:ok, :target}

      is_boolean(params["include_row"]) ->
        {:ok, if(params["include_row"], do: :own, else: :target)}

      true ->
        {:error, "include_row"}
    end
  end

  defp parse(:write, params) do
    if Map.keys(params) -- ~w(target revision sheet_content) == [],
      do: {:ok, {:report_with_hint, params}},
      else: {:error, "unknown_field"}
  end

  defp enqueue(socket, owner, kind, command) do
    case Process.whereis(StateSheets) do
      nil ->
        reject(socket, :sheet_unavailable)

      pid ->
        a = socket.assigns
        binding = {a.agent_id, a.delivery_generation, owner, a.delivery_incarnation}
        id = StateSheets.request(pid, {:agent, binding, command})
        timer = Process.send_after(self(), {:sheet_timeout, id}, @timeout)
        # Neither report contents nor the binding travel with deferred routing data.
        request = {id, pid, kind, socket_ref(socket), timer}
        {:noreply, assign(socket, :sheet_request, request)}
    end
  end

  def finish(socket, id, msg) do
    case socket.assigns[:sheet_request] do
      {^id, pid, kind, ref, timer} ->
        Process.cancel_timer(timer)

        result =
          case :gen_server.check_response(msg, id) do
            {:reply, value} ->
              value

            {:error, {:noproc, ^pid}} ->
              {:error, :sheet_unavailable}

            _ ->
              Process.demonitor(id, [:flush])
              lost(kind)
          end

        response =
          if InterAgentReplyBasis.sheets?(socket.assigns.agent_id, self()),
            do: result,
            else: lost(kind)

        SheetEvents.protect(
          fn -> reply(ref, wire(response)) end,
          fn -> reply(ref, wire(lost(kind))) end
        )

        {:noreply, assign(socket, :sheet_request, nil)}

      _ ->
        {:noreply, socket}
    end
  end

  defp lost(:write), do: {:error, :sheet_change_unconfirmed}
  defp lost(:read), do: {:error, :sheet_unavailable}
  defp reject(socket, reason), do: {:reply, wire({:error, reason}), socket}

  defp wire({:ok, view}) do
    fields = Map.new(view, fn {key, value} -> {Atom.to_string(key), value} end)
    {:ok, Map.put(fields, "version", "0")}
  end

  defp wire({:error, reason, fields})
       when reason in [:stale_target, :stale_revision, :invalid_payload, :too_large],
       do: {:error, Map.merge(SheetEvents.error(reason), fields)}

  defp wire({:error, reason})
       when reason in ~w(invalid_payload sheet_busy sheet_unavailable sheet_change_unconfirmed agent_leaving agent_revoked stale_target sheet_full revision_exhausted check_expired sheet_not_saved)a,
       do: {:error, SheetEvents.error(reason)}
end
