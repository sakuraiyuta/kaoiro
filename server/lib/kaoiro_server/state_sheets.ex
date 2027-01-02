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
    PanelCatalog,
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
        {:agent, _, {kind, _}} when kind in [:report, :panel] ->
          {:error, :sheet_change_unconfirmed}

        _ ->
          {:error, :sheet_unavailable}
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
      {:load_failed, path, kind, result} ->
        unless MapSet.member?(state.failed_loads, path) do
          case kind do
            :report -> Logger.error("state_sheets load failed")
            :panel -> Logger.error("state_sheets panel load failed")
          end
        end

        {:reply, result, %{state | failed_loads: MapSet.put(state.failed_loads, path)}}

      {:retire, path, key, kind} ->
        case kind do
          :report ->
            Logger.error("state_sheets rename unconfirmed")
            publish(state, {:state_sheet_unavailable, key})

          :panel ->
            Logger.error("state_sheets panel rename unconfirmed")
            publish(state, {:panel_unavailable, key})
        end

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

    with {:ok, rows} <- load(state, key, :report) do
      panels(state, key, fn panels ->
        list = if is_map(panels), do: Map.values(panels), else: :unavailable
        {:ok, %{room_id: room, target: target, rows: Map.values(rows), panels: list}}
      end)
    end
  end

  defp run({:agent, binding, command}, state) do
    {id, room, rooms} = authorize(binding, :infinity)
    key = lookup(state, {:room, room})

    {matter?, command} =
      case command do
        {:with_matter, inner} -> {true, inner}
        other -> {false, other}
      end

    case command do
      {kind, input} when kind in [:report, :panel] ->
        with {:ok, rows} <- load(state, key, kind) do
          case write(state, binding, key, rooms, rows, kind, input) do
            {:error, reason} when reason in [:stale_target, :stale_revision] ->
              # Never follow a move and retry against another key.
              with :ok <- final_check(state, binding, key, fn _, _ -> :ok end) do
                fields =
                  Map.put(
                    %{target: elem(key, 1)},
                    revision_key(kind),
                    StateSheetRules.revision(rows, id)
                  )

                {:error, reason, fields}
              end

            other ->
              other
          end
        end

      read ->
        with {:ok, rows} <- load(state, key, :report) do
          view = %{target: elem(key, 1), revision: StateSheetRules.revision(rows, id)}

          case read do
            {:with_panel, request} ->
              {catalog, mode} = panel_request(request)

              panels(state, key, fn panels ->
                result = panel_view(panels, id, view, room, catalog)
                result = Map.merge(result, confirm(state, binding, key, matter?))
                {:ok, own(mode, rows, id, result)}
              end)

            mode ->
              view = Map.merge(view, confirm(state, binding, key, matter?))
              {:ok, own(mode, rows, id, view)}
          end
        end
    end
  end

  defp own(:own, rows, id, view), do: Map.put(view, :row, rows[id])
  defp own(:target, _, _, view), do: view

  # Only an internal command can carry this tag. JSON cannot encode a tuple.
  defp panel_request({:v2, value}), do: {:v2, value}
  defp panel_request(value), do: {:v1, value}

  defp accessible?(rows, id, catalog) do
    rows != :unavailable and
      (catalog == :v2 or get_in(rows, [id, "catalog_id"]) != PanelCatalog.v2_id())
  end

  defp panel_view(rows, id, view, room, catalog) do
    if accessible?(rows, id, catalog) do
      content = get_in(rows, [id, "panel_content"])

      Map.merge(view, %{
        hint_room: room,
        panel_revision: StateSheetRules.revision(rows, id),
        panel: content && PanelCatalog.for_author(content)
      })
    else
      Map.put(view, :panel_unavailable, true)
    end
  end

  defp revision_key(:panel), do: :panel_revision
  defp revision_key(:report), do: :revision

  # Preserve the report part of a read, including its final authority check.
  defp panels(state, key, read) do
    case load(state, key, :panel) do
      {:ok, rows} -> read.(rows)
      {:load_failed, path, :panel, _} -> {:load_failed, path, :panel, read.(:unavailable)}
      {:error, :panel_unavailable} -> read.(:unavailable)
    end
  end

  defp load(state, key, kind) do
    path = StateSheetFile.path(state.dir, key, kind)

    error =
      if kind == :report, do: {:error, :sheet_unavailable}, else: {:error, :panel_unavailable}

    if MapSet.member?(state.retired, path) do
      error
    else
      case StateSheetFile.load(path, key, state.io, kind) do
        {:error, :sheet_unavailable} -> {:load_failed, path, kind, error}
        result -> result
      end
    end
  end

  defp write(state, binding, {room, target} = key, rooms, rows, kind, input) do
    id = elem(binding, 0)
    name = if kind == :report, do: get_in(AgentDirectory.get(id), [:display_name])
    unless StateSheetFile.author?(id, name || id), do: refuse(:sheet_unavailable)

    {catalog, input} = if kind == :panel, do: panel_request(input), else: {nil, input}
    if kind == :panel and not accessible?(rows, id, catalog), do: refuse(:panel_unavailable)

    if catalog == :v1 and PanelCatalog.assignment_input?(input["panel_content"]),
      do: refuse(:panel_unavailable)

    # The staged row and the final check must use the same instant.
    now = DateTime.utc_now(:microsecond)

    ctx = %{
      agent_id: id,
      room_id: room,
      target: target,
      display_name: name,
      catalog: catalog,
      now: now,
      reported_at: DateTime.to_iso8601(now)
    }

    plan = fn snapshot, deadline ->
      context = members(ctx, snapshot, deadline)

      case kind do
        :report -> StateSheetRules.change(rows, context, input)
        :panel -> StateSheetRules.panel(rows, context, input)
      end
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

      path = StateSheetFile.path(state.dir, key, kind)

      case StateSheetFile.save(path, key, updated, state.io, check) do
        :ok ->
          event = if kind == :report, do: :state_sheet_changed, else: :panel_changed
          publish(state, {event, key, row, removed})
          result = %{revision_key(kind) => row["revision"]}
          {:ok, if(kind == :panel, do: Map.put(result, :hint_room, room), else: result)}

        {:error, :unconfirmed} ->
          {:retire, path, key, kind}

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

  defp confirm(state, binding, key, false) do
    :ok = recheck(state, binding, key, fn _, _ -> :ok end)
    %{}
  end

  defp confirm(state, binding, key, true),
    do: %{matter: recheck(state, binding, key, fn _, _ -> :ok end, &matter/2)}

  # Takes the place of the last lookup, so the text comes with the target that is compared.
  defp matter(state, room) do
    case Matters.sheet_matter(room, state.matters) do
      {:ok, key, matter} -> {key, matter}
      {:error, _} -> refuse(:sheet_unavailable)
    end
  end

  defp target_only(state, room), do: {lookup(state, {:room, room}), :ok}

  defp recheck(state, binding, {room, _} = key, verify, last \\ &target_only/2) do
    deadline = System.monotonic_time(:millisecond) + 500
    {_, current, rooms} = authorize(binding, deadline)
    if current != room, do: refuse(:stale_target)
    checked(deadline, fn -> verify.(rooms, deadline) end)

    checked(deadline, fn ->
      {found, value} = last.(state, room)
      if found != key, do: refuse(:stale_target)
      value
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
