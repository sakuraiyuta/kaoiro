defmodule KaoiroServer.StateSheets do
  @moduledoc """
  One writer and publication order for all state sheets. Reads go through
  this owner too: a close may follow admission to rename but precede the
  rename itself. The first read of a closed sheet must see that last save.
  """
  use GenServer
  require Logger

  alias KaoiroServer.{
    AgentDirectory,
    AgentStates,
    DeliveryStates,
    DetsStorePath,
    MatterFile,
    Matters,
    Rooms,
    StateSheetFile,
    StateSheetRules,
    TokenDenylist
  }

  def start_link(opts) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  def read(key, server \\ __MODULE__), do: call(server, {:read, key})

  @doc "Queue a request from the subscriber so replies and later publications stay ordered."
  def request(owner, command) when is_pid(owner), do: :gen_server.send_request(owner, command)

  def agent(binding, command, server \\ __MODULE__),
    do: call(server, {:agent, binding, command})

  defp call(server, request) do
    GenServer.call(server, request, 5_000)
  catch
    :exit, {:noproc, _} ->
      {:error, :sheet_unavailable}

    :exit, _ ->
      case request do
        {:agent, _, {:report, _}} -> {:error, :sheet_change_unconfirmed}
        _ -> {:error, :sheet_unavailable}
      end
  end

  defp default_path do
    Application.get_env(
      :kaoiro_server,
      :state_sheets_path,
      DetsStorePath.default_path("state_sheets")
    )
  end

  @impl true
  def init(opts) do
    state = %{
      dir: Keyword.get(opts, :path, default_path()),
      io: Keyword.get(opts, :io, &apply(:file, &1, &2)),
      matters: Keyword.get(opts, :matters, Matters),
      announce: Keyword.get(opts, :announce, &broadcast/1),
      failed_loads: MapSet.new(),
      retired: MapSet.new()
    }

    Logger.info("state_sheets owner started")
    publish(state, :state_sheet_reset)
    {:ok, state}
  end

  @impl true
  def format_status(status),
    do: Map.merge(status, %{state: :redacted, message: :redacted, log: [], reason: :redacted})

  @impl true
  def handle_call(request, _, state) do
    case run(request, state) do
      {:load_failed, path} ->
        unless MapSet.member?(state.failed_loads, path),
          do: Logger.error("state_sheets load failed")

        {:reply, {:error, :sheet_unavailable},
         %{state | failed_loads: MapSet.put(state.failed_loads, path)}}

      {:retire, path, key} ->
        Logger.error("state_sheets rename unconfirmed")
        publish(state, {:state_sheet_unavailable, key})

        {:reply, {:error, :sheet_change_unconfirmed},
         %{state | retired: MapSet.put(state.retired, path)}}

      result ->
        {:reply, result, state}
    end
  catch
    :throw, {:refuse, reason} -> {:reply, {:error, reason}, state}
    _, _ -> {:reply, {:error, :sheet_unavailable}, state}
  end

  defp run({:read, {kind, id} = query}, state)
       when kind in [:room, :closed] and is_binary(id) do
    key = lookup(state, query)
    {room, target} = key

    # A deleted room can still have an open matter, but never a live gap.
    if not MatterFile.id?(target) do
      rooms = rooms()
      unless Map.has_key?(rooms.rooms, room), do: refuse(:unknown_room)
    end

    with {:ok, rows} <- load(state, key) do
      {:ok, %{room_id: room, target: target, rows: Map.values(rows)}}
    end
  end

  defp run({:agent, binding, command}, state) do
    {id, room, rooms} = authorize(binding, :infinity)
    key = lookup(state, {:room, room})

    with {:ok, rows} <- load(state, key) do
      case command do
        {:report, report} ->
          report(state, binding, key, rooms, rows, report)

        {:report_with_hint, report} ->
          case report(state, binding, key, rooms, rows, report) do
            {:error, reason} when reason in [:stale_target, :stale_revision] ->
              # A refusal is not permission to disclose the old room or
              # revision. Never follow a move and retry against another key.
              with :ok <- final_check(state, binding, key, fn _, _ -> :ok end) do
                {:error, reason,
                 %{target: elem(key, 1), revision: StateSheetRules.revision(rows, id)}}
              end

            other ->
              other
          end

        read when read in [:target, :own] ->
          recheck(state, binding, key, fn _rooms, _deadline -> :ok end)
          view = %{target: elem(key, 1), revision: StateSheetRules.revision(rows, id)}
          {:ok, if(read == :own, do: Map.put(view, :row, rows[id]), else: view)}
      end
    end
  end

  defp load(state, key) do
    path = StateSheetFile.path(state.dir, key)
    if MapSet.member?(state.retired, path), do: refuse(:sheet_unavailable)

    case StateSheetFile.load(path, key, state.io) do
      {:error, :sheet_unavailable} -> {:load_failed, path}
      result -> result
    end
  end

  defp report(state, binding, {room, target} = key, rooms, rows, report) do
    id = elem(binding, 0)
    name = get_in(AgentDirectory.get(id), [:display_name])
    unless StateSheetFile.author?(id, name || id), do: refuse(:sheet_unavailable)

    ctx = %{
      agent_id: id,
      room_id: room,
      target: target,
      display_name: name,
      reported_at: DateTime.utc_now(:microsecond) |> DateTime.to_iso8601()
    }

    plan = fn snapshot, deadline ->
      StateSheetRules.change(rows, members(ctx, snapshot, deadline), report)
    end

    with {:ok, updated, row, removed} <- plan.(rooms, :infinity) do
      check = fn ->
        final_check(state, binding, key, fn snapshot, deadline ->
          # One owner holds the only current revision during staging.
          case plan.(snapshot, deadline) do
            {:ok, _, ^row, ^removed} -> :ok
            _ -> refuse(:sheet_busy)
          end
        end)
      end

      path = StateSheetFile.path(state.dir, key)

      case StateSheetFile.save(path, key, updated, state.io, check) do
        :ok ->
          publish(state, {:state_sheet_changed, key, row, removed})
          {:ok, %{revision: row["revision"]}}

        {:error, :unconfirmed} ->
          {:retire, path, key}

        {:error, :not_saved} ->
          {:error, :sheet_not_saved}

        veto ->
          veto
      end
    end
  end

  defp members(%{target: "none:" <> _} = ctx, rooms, deadline) do
    Map.merge(ctx, %{
      rooms: rooms,
      states: checked(deadline, &AgentStates.snapshot/0),
      directory: checked(deadline, &AgentDirectory.all/0),
      revoked: checked(deadline, &TokenDenylist.all/0)
    })
  end

  defp members(ctx, _, _), do: ctx

  defp final_check(state, binding, key, verify) do
    recheck(state, binding, key, verify)
  catch
    :throw, {:refuse, :check_expired} ->
      Logger.warning("state_sheets check_expired")
      {:error, :check_expired}

    :throw, {:refuse, reason} ->
      {:error, reason}

    _, _ ->
      {:error, :sheet_unavailable}
  end

  defp recheck(state, binding, {room, _} = key, verify) do
    deadline = System.monotonic_time(:millisecond) + 500
    {_, current, rooms} = authorize(binding, deadline)
    if current != room, do: refuse(:stale_target)
    checked(deadline, fn -> verify.(rooms, deadline) end)

    checked(deadline, fn ->
      if lookup(state, {:room, room}) != key, do: refuse(:stale_target)
      :ok
    end)
  end

  defp authorize({id, gen, {pid, _} = owner, inc}, deadline) do
    unless checked(deadline, fn -> DeliveryStates.owns_delivery?(id, gen, owner, inc) end),
      do: refuse(:agent_leaving)

    unless checked(deadline, fn -> TokenDenylist.not_revoked?(id) end),
      do: refuse(:agent_revoked)

    snapshot = checked(deadline, &rooms/0)
    unless Process.alive?(pid), do: refuse(:agent_leaving)
    {id, Rooms.room_of(snapshot, id), snapshot}
  end

  defp checked(:infinity, fun), do: fun.()

  # A blocked dependency can also exit or refuse after the deadline.
  defp checked(deadline, fun) do
    fun.()
  after
    if System.monotonic_time(:millisecond) >= deadline, do: refuse(:check_expired)
  end

  defp rooms do
    case Rooms.snapshot() do
      {:ok, snapshot} -> snapshot
      :unavailable -> refuse(:sheet_unavailable)
    end
  end

  defp lookup(state, query) do
    case Matters.sheet_target(query, state.matters) do
      {:ok, key} -> key
      {:error, :matters_unavailable} -> refuse(:sheet_unavailable)
      {:error, reason} -> refuse(reason)
    end
  end

  defp refuse(reason), do: throw({:refuse, reason})

  defp publish(state, message) do
    :ok = state.announce.(message)
  catch
    _, _ -> Logger.warning("state_sheets announcement failed")
  end

  defp broadcast(message),
    do: Phoenix.PubSub.local_broadcast(KaoiroServer.PubSub, "state_sheets", message)
end
