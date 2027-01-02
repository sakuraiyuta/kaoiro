defmodule KaoiroServerWeb.SheetAgentEvents do
  @moduledoc false

  import Phoenix.Channel, only: [reply: 2, socket_ref: 1]
  import Phoenix.Socket, only: [assign: 3]
  alias KaoiroServer.{InterAgentReplyBasis, OperatorView, StateSheets}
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

      not socket.assigns.panels and
          (kind == :panel or (kind == :read and Map.has_key?(payload, "include_panel"))) ->
        reject(socket, :panel_unavailable)

      true ->
        params = Map.delete(payload, "version")
        # Without the capability the key stays in and is refused as unknown.
        {matter, rest} =
          if kind == :read and socket.assigns.sheet_matter,
            do: Map.pop(params, "include_matter", false),
            else: {false, params}

        case if(is_boolean(matter), do: parse(kind, rest), else: {:error, "include_matter"}) do
          {:ok, command} when matter ->
            command = negotiate(command, socket.assigns.catalog_v2)
            enqueue(socket, owner, kind, {:with_matter, command})

          {:ok, command} ->
            enqueue(socket, owner, kind, negotiate(command, socket.assigns.catalog_v2))

          {:error, field} ->
            {:reply, {:error, Map.put(SheetEvents.error(:invalid_payload), :field, field)},
             socket}
        end
    end
  end

  defp negotiate({kind, value}, true) when kind in [:panel, :with_panel],
    do: {kind, {:v2, value}}

  defp negotiate(command, _), do: command

  defp parse(:read, params) do
    cond do
      Map.keys(params) -- ~w(include_row include_panel) != [] ->
        {:error, "unknown_field"}

      not is_boolean(Map.get(params, "include_row", false)) ->
        {:error, "include_row"}

      not is_boolean(Map.get(params, "include_panel", false)) ->
        {:error, "include_panel"}

      true ->
        mode = if params["include_row"], do: :own, else: :target
        {:ok, if(params["include_panel"], do: {:with_panel, mode}, else: mode)}
    end
  end

  defp parse(:panel, params) do
    if Map.keys(params) -- ~w(target panel_revision panel_content) == [],
      do: {:ok, {:panel, params}},
      else: {:error, "unknown_field"}
  end

  defp parse(:write, params) do
    if Map.keys(params) -- ~w(target revision sheet_content) == [],
      do: {:ok, {:report, params}},
      else: {:error, "unknown_field"}
  end

  defp enqueue(socket, owner, kind, command) do
    case Process.whereis(StateSheets) do
      nil ->
        reject(socket, :sheet_unavailable)

      pid ->
        a = socket.assigns
        binding = {a.agent_id, a.delivery_generation, owner, a.delivery_incarnation}
        deadline = System.monotonic_time(:millisecond) + @timeout
        id = StateSheets.request(pid, {:agent, binding, command})
        timer = Process.send_after(self(), {:sheet_timeout, id}, @timeout)
        # Neither report contents nor the binding travel with deferred routing data.
        request = {id, pid, kind, socket_ref(socket), {timer, deadline}}
        {:noreply, assign(socket, :sheet_request, request)}
    end
  end

  def finish(socket, id, msg) do
    case socket.assigns[:sheet_request] do
      {^id, pid, kind, ref, {timer, deadline}} ->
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

        result = hint(result, socket.assigns.agent_id, deadline)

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

  defp hint({:ok, %{hint_room: room} = view}, id, deadline) do
    remaining = deadline - System.monotonic_time(:millisecond)
    drawn = draws?(id, room, remaining) and System.monotonic_time(:millisecond) < deadline
    {:ok, Map.put(Map.delete(view, :hint_room), :drawn, drawn)}
  end

  defp hint(result, _, _), do: result

  defp draws?(id, room, remaining) do
    OperatorView.draws?(id, room, "panels.v1", remaining)
  catch
    _, _ -> false
  end

  defp lost(kind) when kind in [:write, :panel], do: {:error, :sheet_change_unconfirmed}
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
       when reason in ~w(invalid_payload sheet_busy panel_unavailable sheet_unavailable sheet_change_unconfirmed agent_leaving agent_revoked stale_target sheet_full revision_exhausted check_expired sheet_not_saved)a,
       do: {:error, SheetEvents.error(reason)}
end
