defmodule KaoiroServer.Matters do
  @moduledoc """
  One writer for the room-independent matter history. Only open observes
  Rooms, once before queueing. A room can disappear during that interval.
  """

  use GenServer
  require Logger
  alias KaoiroServer.{MarkdownText, MatterFile, Rooms, VisibleText}

  @fields %{
    "open_matter" => ~w(room_id title goal),
    "update_matter" => ~w(matter_id title goal),
    "close_matter" => ~w(matter_id),
    "list_matters" => ~w(room_id after)
  }
  @page 100

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  def baseline(server \\ __MODULE__), do: GenServer.cast(server, {:baseline, self()})

  @doc "Order a sheet lookup against changes without calling the sheet owner."
  def sheet_target(key, server \\ __MODULE__) do
    GenServer.call(server, {:sheet_target, key}, 500)
  catch
    :exit, _ -> {:error, :matters_unavailable}
  end

  @doc "The sheet key and the open matter of a room, read in one call."
  def sheet_matter(room, server \\ __MODULE__) do
    GenServer.call(server, {:sheet_matter, room}, 500)
  catch
    :exit, _ -> {:error, :matters_unavailable}
  end

  @doc """
  The open matter of a room as a question keeps it. The loader takes titles
  that cannot be entered today. Those are null here, so that the copy stays
  within the limits of a question.
  """
  def link(room_id, server \\ __MODULE__) do
    with {:ok, %{"id" => id, "title" => stored}} <-
           GenServer.call(server, {:open_in, room_id}, 500) do
      title = if entered_title(stored) == {:ok, stored}, do: stored
      {:ok, %{"id" => id, "title" => title}}
    end
  catch
    :exit, _ -> {:error, :matters_unavailable}
  end

  def request(event, params, server \\ __MODULE__) do
    if Map.keys(params) -- ["version" | Map.fetch!(@fields, event)] == [] do
      with {:ok, command} <- prepare(event, params), do: submit(server, command)
    else
      {:error, :invalid_payload}
    end
  end

  defp prepare("open_matter", p) do
    with :ok <- room_id(p["room_id"]),
         {:ok, fields} <- fields(Map.put_new(p, "title", nil)),
         {:ok, %{rooms: rooms}} <- Rooms.snapshot(),
         {:ok, name} <- Map.fetch(rooms, p["room_id"]) do
      label =
        case title(name) do
          {:ok, value} -> value
          _ -> nil
        end

      {:ok, {:open, p["room_id"], label, Map.put_new(fields, "goal", nil)}}
    else
      :unavailable -> {:error, :rooms_unavailable}
      :error -> {:error, :unknown_room}
      error -> error
    end
  end

  defp prepare("list_matters", p) do
    with :ok <- if(Map.has_key?(p, "room_id"), do: room_id(p["room_id"]), else: :ok),
         :ok <- if(Map.has_key?(p, "after"), do: matter_id(p["after"]), else: :ok) do
      {:ok, {:list, p["room_id"], p["after"]}}
    end
  end

  defp prepare("close_matter", p) do
    with :ok <- matter_id(p["matter_id"]), do: {:ok, {:close, p["matter_id"]}}
  end

  defp prepare("update_matter", p) do
    with :ok <- matter_id(p["matter_id"]),
         {:ok, fields} <- fields(p),
         do: {:ok, {:update, p["matter_id"], fields}}
  end

  defp matter_id(id), do: if(MatterFile.id?(id), do: :ok, else: {:error, :invalid_payload})

  defp room_id(id) do
    cond do
      not is_binary(id) or id == "" -> {:error, :missing_room_id}
      byte_size(id) <= 128 and single_line?(id) -> :ok
      true -> {:error, :unknown_room}
    end
  end

  defp single_line?(s), do: String.valid?(s) and not Regex.match?(~r/[\x00-\x1f\x7f]/, s)

  defp fields(p) when not is_map_key(p, "title") and not is_map_key(p, "goal"),
    do: {:error, :invalid_payload}

  defp fields(p) do
    with {:ok, title} <-
           if(is_map_key(p, "title"), do: entered_title(p["title"]), else: {:ok, nil}),
         {:ok, goal} <- goal(p["goal"]) do
      {:ok, Map.take(%{"title" => title, "goal" => goal}, Map.keys(p))}
    end
  end

  # Not in title/1, which also copies existing room names.
  defp entered_title(value), do: value |> VisibleText.empty_blanks() |> title()

  defp title(value) do
    with true <- is_binary(value) and String.valid?(value),
         s = String.trim(value),
         true <- s != "" and byte_size(s) <= 256 and single_line?(s) and String.length(s) <= 64 do
      {:ok, s}
    else
      _ -> {:error, :invalid_title}
    end
  end

  defp goal(nil), do: {:ok, nil}

  defp goal(value) do
    case MarkdownText.validate(value, 4096) do
      {:ok, :clear} -> {:ok, nil}
      {:ok, {:set, s}} -> {:ok, s}
      {:error, {:too_large, _}} -> {:error, :goal_too_large}
      {:error, _} -> {:error, :invalid_goal}
    end
  end

  defp submit(server, {:list, _, _} = request) do
    GenServer.call(server, request, 500)
  catch
    :exit, _ -> {:error, :matters_unavailable}
  end

  defp submit(server, request) do
    GenServer.call(server, request, 5000)
  catch
    :exit, _ -> {:error, :matter_change_unconfirmed}
  end

  @impl true
  def init(opts) do
    announce = Keyword.get(opts, :announce, fn _ -> :ok end)
    state = {MatterFile.load(opts), announce}
    publish(state)
    {:ok, state}
  end

  @impl true
  def format_status(status) do
    Map.merge(status, %{state: :redacted, message: :redacted, log: [], reason: :redacted})
  end

  @impl true
  def handle_cast({:baseline, pid}, {data, _} = state) do
    send(pid, {:matters_snapshot, snapshot(data)})
    {:noreply, state}
  end

  defp snapshot(:unavailable), do: %{"unavailable" => true}
  defp snapshot(data), do: %{"matters" => data.open}

  defp publish({data, announce}) do
    :ok = announce.(snapshot(data))
  catch
    _, _ -> Logger.warning("matters: announcement failed")
  end

  @impl true
  def handle_call(_, _, {:unavailable, _} = state),
    do: {:reply, {:error, :matters_unavailable}, state}

  def handle_call({:sheet_target, {:room, room}}, _, {data, _} = state) do
    target = KaoiroServer.StateSheetRules.target(data, room)
    {:reply, {:ok, {room, target}}, state}
  end

  def handle_call({:sheet_matter, room}, _, {data, _} = state) do
    target = KaoiroServer.StateSheetRules.target(data, room)
    row = Enum.find(data.open, &(&1["room_id"] == room))
    {:reply, {:ok, {room, target}, row && Map.take(row, ~w(title goal))}, state}
  end

  def handle_call({:open_in, room}, _, {data, _} = state),
    do: {:reply, {:ok, Enum.find(data.open, &(&1["room_id"] == room))}, state}

  def handle_call({:sheet_target, {:closed, id}}, _, {data, _} = state) do
    result =
      case find(data, id) do
        nil -> {:error, :unknown_matter}
        %{"closed_at" => nil} -> {:error, :matter_open}
        row -> {:ok, {row["room_id"], id}}
      end

    {:reply, result, state}
  end

  def handle_call({:list, room, cursor}, _, {data, _} = state) do
    matches = fn row -> is_nil(room) or row["room_id"] == room end

    tail =
      if cursor,
        do: Enum.drop_while(data.closed, &(&1["id"] != cursor or not matches.(&1))),
        else: data.closed

    if cursor && tail == [] do
      {:reply, {:error, :unknown_matter}, state}
    else
      rest = if cursor, do: tl(tail), else: tail
      rows = rest |> Stream.filter(matches) |> Enum.take(@page + 1)
      {page, more} = Enum.split(rows, @page)
      next = if more != [], do: List.last(page)["id"]
      {:reply, {:ok, %{"matters" => page, "next" => next}}, state}
    end
  end

  def handle_call(request, _, {data, announce} = state) do
    case change(data, request) do
      {:error, _} = error ->
        {:reply, error, state}

      {row, ^data} ->
        {:reply, {:ok, %{"matter" => row}}, state}

      {row, changed} ->
        case MatterFile.save(changed) do
          :ok ->
            publish({changed, announce})
            {:reply, {:ok, %{"matter" => row}}, {changed, announce}}

          {:error, :matter_change_unconfirmed} = error ->
            Logger.error("matters: rename unconfirmed")
            publish({:unavailable, announce})
            {:reply, error, {:unavailable, announce}}

          {:error, :matter_not_saved} = error ->
            Logger.warning("matters: not saved")
            {:reply, error, state}
        end
    end
  end

  defp change(data, {:open, room, name, fields}) do
    id = Rooms.new_id()

    cond do
      Enum.any?(data.open, &(&1["room_id"] == room)) ->
        {:error, :matter_already_open}

      length(data.open) >= MatterFile.max_open() ->
        {:error, :too_many_open_matters}

      find(data, id) ->
        {:error, :matter_not_saved}

      true ->
        row =
          Map.merge(fields, %{
            "id" => id,
            "room_id" => room,
            "room_name" => name,
            "opened_at" => now(),
            "closed_at" => nil
          })

        {row, %{data | open: [row | data.open]}}
    end
  end

  defp change(data, {:update, id, fields}) do
    case find(data, id) do
      nil ->
        {:error, :unknown_matter}

      %{"closed_at" => nil} = row ->
        updated = Map.merge(row, fields)
        {updated, %{data | open: Enum.map(data.open, &if(&1 == row, do: updated, else: &1))}}

      _ ->
        {:error, :matter_closed}
    end
  end

  defp change(data, {:close, id}) do
    case find(data, id) do
      nil ->
        {:error, :unknown_matter}

      %{"closed_at" => nil} = row ->
        closed = %{row | "closed_at" => now()}
        {closed, %{data | open: List.delete(data.open, row), closed: [closed | data.closed]}}

      closed ->
        {closed, data}
    end
  end

  defp find(data, id) do
    match = &(&1["id"] == id)
    Enum.find(data.open, match) || Enum.find(data.closed, match)
  end

  defp now, do: DateTime.utc_now(:microsecond) |> DateTime.to_iso8601()
end
