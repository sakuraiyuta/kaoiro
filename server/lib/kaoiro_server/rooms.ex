defmodule KaoiroServer.Rooms do
  @moduledoc """
  Rooms and the single room each agent belongs to (issue #537 Phase 0,
  ADR-0072, docs/reference/inter-agent/rooms.md).

  The lobby (`"lobby"`) always exists and cannot be deleted; its name is `nil`
  until an operator renames it. An agent with no stored membership is in the
  lobby, so only non-lobby memberships are stored.

  ## Storage

  One primary DETS object, `{:rooms_v1, rooms, members}` (`rooms`: id => name,
  `members`: agent_id => room id), remains readable on rollback. Write the
  separate `{:room_created_ms_v1, id_to_unix_ms}` index before creating a
  room and after deleting one. If the store process stops between writes,
  an unused time can remain, but rooms and memberships stay together.
  Write the complete `{:room_representatives_v1, room_to_agent}` index
  first. It grants no permissions. A nomination writes only this index.
  Publish only after all inserts and the final sync succeed.

  A failed save fails that one request with `:rooms_unavailable` and keeps the
  last committed memory, which the same-room check goes on using. The next
  create, rename, move, delete or purge closes and reopens the file once and
  saves all records from memory, even for a rename, move or purge. The
  process never reloads the file. Reads never reopen it.

  At start, a file that cannot be opened or read leaves everyone in the lobby
  with a warning instead of stopping the server. Only a file that is not a
  DETS file is removed and created again. A stored room or membership that is
  malformed, or a membership naming a room that does not exist, is dropped
  with a warning, which puts that agent in the lobby.

  ## Callers

  `move` and `delete` change who shares a room, so they are reached only
  through `KaoiroServer.ConversationStates.apply_room_change/2`, which also
  closes the conversations the change splits. Call timeouts: 500 ms for a
  read, 2,000 ms for a save. An exit of the call itself (no process,
  timeout) is `:unavailable` / `:rooms_unavailable` for a read and
  `:room_change_unconfirmed` for a save, whose outcome is then unknown.

  ## The last instructing client

  For each room the process also remembers, in memory only, the agent of the
  last recorded instruction and the display features its sender declared
  (issue #2026, `KaoiroServer.OperatorView`). A record saves and announces
  nothing. Only the saved deletion of the room, or a restart, drops it.
  """

  use GenServer

  require Logger

  alias KaoiroServer.DetsStorePath

  @lobby "lobby"
  @read_timeout 500
  @save_timeout 2_000

  @type snapshot :: %{
          representatives: %{String.t() => String.t()},
          primary_ready?: boolean(),
          rooms: %{String.t() => String.t() | nil},
          members: %{String.t() => String.t()},
          created_at_ms: %{String.t() => non_neg_integer()}
        }
  @type command :: {:move, String.t(), String.t()} | {:delete, String.t()}

  def lobby_id, do: @lobby

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  @doc "The committed rooms and memberships, or `:unavailable`."
  @spec snapshot(GenServer.server()) :: {:ok, snapshot()} | :unavailable
  def snapshot(server \\ __MODULE__), do: read(server, :snapshot)

  @doc "The room id `agent_id` is in according to `snapshot`."
  @spec room_of(snapshot(), String.t()) :: String.t()
  def room_of(%{members: members}, agent_id), do: Map.get(members, agent_id, @lobby)

  @doc "A room as the wire carries it; an unrenamed lobby has `name: null`."
  @spec wire(snapshot(), String.t()) :: %{String.t() => String.t() | nil}
  def wire(%{rooms: rooms}, room_id), do: %{"id" => room_id, "name" => Map.get(rooms, room_id)}

  @doc "Whether two agents share a room right now, read in one call."
  @spec same_room(String.t(), String.t(), GenServer.server()) ::
          :ok | {:error, :room_mismatch | :rooms_unavailable}
  def same_room(from, to, server \\ __MODULE__) do
    case read(server, {:rooms_of, from, to}) do
      {:ok, {room, room}} -> :ok
      {:ok, _different} -> {:error, :room_mismatch}
      :unavailable -> {:error, :rooms_unavailable}
    end
  end

  @doc "What `change/2` would do, without saving anything."
  def preview(command, server \\ __MODULE__) do
    case read(server, {:preview, command}) do
      :unavailable -> {:error, :rooms_unavailable}
      reply -> reply
    end
  end

  @doc """
  Creates a room. The caller validates the name. Like `rename/3`, returns the
  rooms and memberships as saved, with the room's id under `:room_id`.
  """
  def create(name, server \\ __MODULE__) when is_binary(name) and name != "",
    do: save(server, {:create, name})

  @doc "Renames a room; the lobby can be renamed."
  def rename(room_id, name, server \\ __MODULE__) when is_binary(name) and name != "",
    do: save(server, {:rename, room_id, name})

  @doc """
  Moves one agent, or deletes a room and returns its members to the lobby.
  Returns `%{moved: agent_ids, rooms: rooms, members: members}` with the
  memberships as saved. Only `ConversationStates` calls this (see the
  moduledoc).
  """
  @spec change(command(), GenServer.server()) :: {:ok, map()} | {:error, atom()}
  def change(command, server \\ __MODULE__), do: save(server, command)

  @doc "Choose a member for display or explicitly clear the choice."
  def nominate(room, agent, server \\ __MODULE__),
    do: save(server, {:nominate, room, agent})

  @doc """
  Records an accepted instruction to `agent_id` for the room it is in now,
  without waiting. The id is copied, since it can refer to the whole frame.
  """
  @spec instructed(String.t(), [String.t()], GenServer.server()) :: :ok
  def instructed(agent_id, features, server \\ __MODULE__),
    do: GenServer.cast(server, {:instructed, :binary.copy(agent_id), features})

  @doc """
  The agent and features last recorded for `room_id`, or `nil` when there are
  none or `agent_id` is not in that room now.
  """
  @spec client_of(String.t(), String.t(), pos_integer(), GenServer.server()) ::
          {String.t(), [String.t()]} | nil | :unavailable
  def client_of(agent_id, room_id, timeout, server \\ __MODULE__),
    do: read(server, {:client_of, agent_id, room_id}, timeout)

  @doc "Drops a deleted agent's membership."
  def purge(agent_id, server \\ __MODULE__) do
    with {:ok, _change} <- save(server, {:purge, agent_id}), do: :ok
  end

  @doc "A fresh UUID (version 4), as used for room ids."
  def new_id do
    <<a::48, _::4, b::12, _::2, c::62>> = :crypto.strong_rand_bytes(16)

    <<p1::binary-size(8), p2::binary-size(4), p3::binary-size(4), p4::binary-size(4), p5::binary>> =
      Base.encode16(<<a::48, 4::4, b::12, 2::2, c::62>>, case: :lower)

    Enum.join([p1, p2, p3, p4, p5], "-")
  end

  # Only the exit of the call itself is mapped, as in AgentStatusLines.
  defp read(server, request, timeout \\ @read_timeout) do
    GenServer.call(server, request, timeout)
  catch
    :exit, {_reason, {GenServer, :call, _args}} -> :unavailable
  end

  defp save(server, request) do
    GenServer.call(server, {:save, request}, @save_timeout)
  catch
    :exit, {_reason, {GenServer, :call, _args}} -> {:error, :room_change_unconfirmed}
  end

  ## Server

  @impl true
  def init(opts) do
    name = Keyword.get(opts, :name, __MODULE__)

    state = %{
      name: name,
      path: Keyword.get(opts, :path) || default_path(),
      announce: Keyword.get(opts, :announce, fn _ -> :ok end),
      sync_fun: Keyword.get(opts, :sync_fun, &:dets.sync/1),
      between_writes: Keyword.get(opts, :between_writes, fn _ -> :ok end),
      stored?: false,
      primary_ready?: false,
      representatives: %{},
      rooms: %{@lobby => nil},
      created_at_ms: %{},
      members: %{},
      clients: %{}
    }

    state =
      case open(state) do
        :ok ->
          load(%{state | stored?: true})

        {:error, reason} ->
          Logger.warning(
            "rooms: the store cannot be opened (#{brief(reason)}); " <>
              "every agent is in the lobby until a room change is saved"
          )

          state
      end

    publish(state, :startup)
    {:ok, state}
  end

  # Startup is best effort if PubSub is not yet available. After a save,
  # warn on failure but keep the committed result even if the caller timed out.
  defp publish(state, phase) do
    :ok = state.announce.(view(state))
  catch
    _, _ -> if phase == :save, do: Logger.warning("rooms: announcement failed")
  end

  @impl true
  def handle_cast({:instructed, agent_id, features}, state) do
    {:noreply, put_in(state.clients[room_of(state, agent_id)], {agent_id, features})}
  end

  @impl true
  def handle_call(:snapshot, _from, state), do: {:reply, {:ok, view(state)}, state}

  def handle_call({:client_of, agent_id, room_id}, _from, state) do
    {:reply, if(room_of(state, agent_id) == room_id, do: state.clients[room_id]), state}
  end

  def handle_call({:rooms_of, from, to}, _from, state) do
    {:reply, {:ok, {room_of(state, from), room_of(state, to)}}, state}
  end

  def handle_call({:preview, command}, _from, state) do
    reply =
      case plan(state, command) do
        {:error, _reason} = error -> error
        {_ok_or_noop, change} -> {:ok, change}
      end

    {:reply, reply, state}
  end

  def handle_call({:save, command}, _from, state) do
    case plan(state, command) do
      {:error, _reason} = error ->
        {:reply, error, state}

      {:noop, change} ->
        {:reply, {:ok, change}, state}

      {:ok, change} ->
        change =
          case command do
            {:create, _} ->
              put_in(change.created_at_ms[change.room_id], System.system_time(:millisecond))

            _ ->
              change
          end

        case persist(state, command, change) do
          {:ok, state} ->
            publish(state, :save)
            {:reply, {:ok, change}, state}

          {:error, state} ->
            {:reply, {:error, :rooms_unavailable}, state}
        end
    end
  end

  @impl true
  def terminate(_reason, state), do: :dets.close(state.name)

  ## Planning: pure, shared by preview and save.

  defp plan(state, {:create, name}), do: plan(state, {:put, new_id(), name})

  defp plan(state, {:rename, room_id, name}) do
    if Map.has_key?(state.rooms, room_id),
      do: plan(state, {:put, room_id, name}),
      else: {:error, :unknown_room}
  end

  defp plan(state, {:put, room_id, name}) do
    {:ok, planned(state, [], rooms: Map.put(state.rooms, room_id, name), room_id: room_id)}
  end

  defp plan(%{primary_ready?: false}, {:nominate, _, _}), do: {:error, :rooms_unavailable}

  defp plan(state, {:nominate, room, agent}) do
    cond do
      not Map.has_key?(state.rooms, room) ->
        {:error, :unknown_room}

      is_nil(agent) ->
        {:ok, planned(state, [], representatives: Map.delete(state.representatives, room))}

      room_of(state, agent) != room ->
        {:error, :room_mismatch}

      true ->
        {:ok, planned(state, [], representatives: Map.put(state.representatives, room, agent))}
    end
  end

  defp plan(state, {:move, agent_id, room_id}) do
    cond do
      not Map.has_key?(state.rooms, room_id) ->
        {:error, :unknown_room}

      room_of(state, agent_id) == room_id ->
        {:noop, planned(state, [], [])}

      room_id == @lobby ->
        {:ok, planned(state, [agent_id], members: Map.delete(state.members, agent_id))}

      true ->
        {:ok, planned(state, [agent_id], members: Map.put(state.members, agent_id, room_id))}
    end
  end

  defp plan(_state, {:delete, @lobby}), do: {:error, :lobby_protected}

  defp plan(state, {:delete, room_id}) do
    if Map.has_key?(state.rooms, room_id) do
      moved = for {agent_id, ^room_id} <- state.members, do: agent_id

      {:ok,
       planned(state, moved,
         rooms: Map.delete(state.rooms, room_id),
         created_at_ms: Map.delete(state.created_at_ms, room_id),
         members: Map.drop(state.members, moved)
       )}
    else
      {:error, :unknown_room}
    end
  end

  defp plan(state, {:purge, agent_id}) do
    room = room_of(state, agent_id)

    choices = state.representatives
    owns? = choices[room] == agent_id

    if owns? or Map.has_key?(state.members, agent_id) do
      {:ok,
       planned(state, [],
         members: Map.delete(state.members, agent_id),
         representatives: if(owns?, do: Map.delete(choices, room), else: choices)
       )}
    else
      {:noop, planned(state, [], [])}
    end
  end

  defp planned(state, moved, updates) do
    change = state |> view() |> Map.merge(Map.new(updates)) |> Map.put(:moved, moved)

    if moved == [],
      do: change,
      else: %{change | representatives: eligible(change, change.representatives)}
  end

  defp eligible(state, index) do
    Map.filter(index, fn {room, agent} ->
      Map.has_key?(state.rooms, room) and KaoiroServerWeb.AgentId.valid?(agent) and
        room_of(state, agent) == room
    end)
  end

  defp view(state),
    do: Map.take(state, [:rooms, :members, :created_at_ms, :representatives, :primary_ready?])

  ## Storage

  # A failed `{:error, _}` result, a raise and an exit from a DETS step all
  # take the same road: the request fails and memory stays as committed.
  defp persist(state, command, change) do
    restore_times? = not state.stored? and elem(command, 0) in [:rename, :move, :purge]
    nomination? = match?({:nominate, _, _}, command)
    # An index-only write cannot repair the other records after a failure.
    stored? = state.stored? or not nomination?
    state = reopen(state, nomination?)

    with :ok <- if(state.stored?, do: :ok, else: {:error, :not_open}),
         :ok <- :dets.insert(state.name, {:room_representatives_v1, change.representatives}),
         :ok <- if(restore_times?, do: write_times(state, change), else: :ok),
         :ok <- write_records(state, command, change),
         :ok <- state.sync_fun.(state.name) do
      state = state |> Map.merge(view(change)) |> forget_client(command)
      {:ok, %{state | primary_ready?: true, stored?: stored?}}
    else
      failure -> {:error, save_failed(state, failure)}
    end
  rescue
    error -> {:error, save_failed(state, {:raised, error.__struct__})}
  catch
    kind, reason -> {:error, save_failed(state, {kind, reason})}
  end

  defp forget_client(state, {:delete, room_id}),
    do: %{state | clients: Map.delete(state.clients, room_id)}

  defp forget_client(state, _command), do: state

  defp write_records(_, {:nominate, _, _}, _), do: :ok

  defp write_records(state, {:create, _}, change) do
    with :ok <- write_times(state, change),
         :ok <- state.between_writes.(state.name),
         do: write_rooms(state, change)
  end

  defp write_records(state, {:delete, _}, change) do
    with :ok <- write_rooms(state, change),
         :ok <- state.between_writes.(state.name),
         do: write_times(state, change)
  end

  defp write_records(state, _, change), do: write_rooms(state, change)

  defp write_rooms(state, change),
    do: :dets.insert(state.name, {:rooms_v1, change.rooms, change.members})

  defp write_times(state, change),
    do: :dets.insert(state.name, {:room_created_ms_v1, change.created_at_ms})

  defp save_failed(state, reason) do
    Logger.warning(
      "rooms: a room change was not saved (#{brief(reason)}); " <>
        "memory keeps the last saved rooms and memberships"
    )

    %{state | stored?: false}
  end

  # One reopen per management request after a storage failure. Memory is not
  # reloaded: the caller saves its candidate over whatever the file holds.
  defp reopen(%{stored?: true} = state, _), do: state

  defp reopen(state, nomination?) do
    _ = :dets.close(state.name)
    %{state | stored?: open(state, nomination?) == :ok}
  end

  defp open(state, nomination? \\ false) do
    DetsStorePath.prepare_parent!(state.path)

    with {:error, {:not_a_dets_file, _path}} when not nomination? <- open_file(state) do
      Logger.warning("rooms: #{state.path} is not a DETS file; creating it again")
      _ = File.rm(state.path)
      open_file(state)
    end
  rescue
    error -> {:error, {:raised, error.__struct__}}
  end

  defp open_file(state) do
    with {:ok, _table} <-
           :dets.open_file(state.name, file: String.to_charlist(state.path), type: :set) do
      # DETS has no creation-mode option; the parent directory is owner-only.
      _ = File.chmod(state.path, 0o600)
      :ok
    end
  end

  defp load(state) do
    case :dets.lookup(state.name, :rooms_v1) do
      [] ->
        load_representatives(state)

      [{:rooms_v1, rooms, members}] when is_map(rooms) and is_map(members) ->
        rooms = normalize_rooms(rooms)
        times = KaoiroServer.CreationTimes.load(state.name, :room_created_ms_v1, rooms)

        %{
          state
          | rooms: rooms,
            members: normalize_members(members, rooms),
            created_at_ms: Map.delete(times, @lobby)
        }
        |> load_representatives()

      [_unknown_shape] ->
        Logger.warning("rooms: the stored snapshot is malformed; every agent is in the lobby")
        state

      {:error, reason} ->
        Logger.warning(
          "rooms: the store cannot be read (#{brief(reason)}); every agent is in the lobby"
        )

        %{state | stored?: false}
    end
  end

  defp load_representatives(state) do
    index =
      case :dets.lookup(state.name, :room_representatives_v1) do
        [] ->
          %{}

        [{:room_representatives_v1, index}] when is_map(index) ->
          index

        _ ->
          Logger.warning("rooms: cannot read representatives; starting without them")
          %{}
      end

    kept = eligible(state, index)
    warn_dropped(map_size(index) - map_size(kept), "representative(s)")
    %{state | primary_ready?: true, representatives: kept}
  end

  defp normalize_rooms(rooms) do
    kept = for {id, name} <- rooms, valid_room?(id, name), into: %{}, do: {id, name}
    warn_dropped(map_size(rooms) - map_size(kept), "room record(s)")
    Map.put_new(kept, @lobby, nil)
  end

  defp valid_room?(@lobby, nil), do: true
  defp valid_room?(id, name), do: text?(id) and text?(name)

  defp normalize_members(members, rooms) do
    kept =
      for {agent_id, room_id} <- members,
          text?(agent_id),
          room_id != @lobby,
          Map.has_key?(rooms, room_id),
          into: %{},
          do: {agent_id, room_id}

    warn_dropped(
      map_size(members) - map_size(kept),
      "membership(s); those agents are in the lobby"
    )

    kept
  end

  defp text?(value), do: is_binary(value) and value != "" and String.valid?(value)

  defp warn_dropped(0, _what), do: :ok
  defp warn_dropped(count, what), do: Logger.warning("rooms: dropped #{count} malformed #{what}")

  # Never the stored record: the failure kind only.
  defp brief(reason), do: inspect(reason, limit: 5, printable_limit: 120)

  defp default_path do
    Application.get_env(:kaoiro_server, :rooms_path) || DetsStorePath.default_path("rooms.dets")
  end
end
