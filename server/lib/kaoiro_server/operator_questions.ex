defmodule KaoiroServer.OperatorQuestions do
  @moduledoc """
  Serializes questions, including authorization at dequeue and publication
  after the file replacement. Wrapper requests use the delivery binding
  {agent_id, generation, {pid, token}, incarnation} from their channel.
  """
  use GenServer
  require Logger

  alias KaoiroServer.{
    AgentStates,
    DeliveryStates,
    InterAgentReplyBasis,
    Matters,
    PlannedDisconnects,
    QuestionFile,
    QuestionRules,
    Rooms,
    SessionResets,
    TokenDenylist
  }

  def start_link(opts) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  def baseline(server \\ __MODULE__), do: GenServer.cast(server, {:baseline, self()})

  def notify_if_kept(agent_id, server \\ __MODULE__),
    do: GenServer.cast(server, {:notify_if_kept, self(), agent_id})

  @call_timeout 5_000

  def agent(binding, command, server \\ __MODULE__)

  # Leave half a second for replacement. A save already in flight can
  # still outlive the caller and must never be retried as a new delivery.
  def agent(binding, :claim, server), do: agent(binding, {:claim, false}, server)

  def agent(binding, {:claim, exchanges?}, server) when is_boolean(exchanges?) do
    deadline = System.monotonic_time(:millisecond) + @call_timeout - 500
    call(server, {:agent, binding, {:claim, deadline, exchanges?}})
  end

  # Read here, so that a slow matter history delays only the agent that asks.
  # The owner checks the binding afterwards.
  def agent(binding, {:ask, raw}, server) do
    with {:ok, place} <- place(elem(binding, 0)),
         do: call(server, {:agent, binding, {:ask, place, raw}})
  end

  def agent(binding, command, server), do: call(server, {:agent, binding, command})

  defp place(agent) do
    case Rooms.snapshot() do
      {:ok, rooms} ->
        %{"id" => id, "name" => name} = Rooms.wire(rooms, Rooms.room_of(rooms, agent))
        place = %{"room_id" => id, "room_name" => name}

        case Matters.link(id) do
          {:ok, nil} ->
            {:ok, place}

          {:ok, matter} ->
            {:ok, Map.put(place, "matter", matter)}

          {:error, _} ->
            Logger.warning("operator questions: matter of a new question unknown")
            {:ok, Map.put(place, "matter", nil)}
        end

      :unavailable ->
        {:error, :questions_unavailable}
    end
  end

  def ask_back(id, revision, text, server \\ __MODULE__),
    do: call(server, {:ask_back, id, revision, text})

  def answer(id, revision, params, server \\ __MODULE__),
    do: call(server, {:answer, id, revision, params})

  def close(agent_id, server \\ __MODULE__), do: call(server, {:close, agent_id})

  defp call(server, request) do
    GenServer.call(server, request, @call_timeout)
  catch
    :exit, _ ->
      case request do
        {:agent, _, {:read, _}} -> {:error, :questions_unavailable}
        _ -> {:error, :question_change_unconfirmed}
      end
  end

  @impl true
  def init(opts) do
    path = Keyword.get(opts, :path, default_path())
    io = Keyword.get(opts, :io, &apply(:file, &1, &2))

    state = %{
      path: path,
      io: io,
      rows: QuestionFile.load(path, io),
      announce: Keyword.get(opts, :announce, &broadcast/1)
    }

    state = recover(state)
    publish(state, snapshot(state))

    if is_list(state.rows) do
      Logger.info("operator questions: ready rows=#{length(state.rows)}")

      for {id, kind} <- kept(state.rows),
          do: publish(state, {:operator_question_waiting, id, kind})
    end

    {:ok, state}
  end

  defp default_path do
    Application.get_env(
      :kaoiro_server,
      :operator_questions_path,
      KaoiroServer.DetsStorePath.default_path("operator_questions.json")
    )
  end

  defp recover(%{rows: {:error, reason}} = state), do: unavailable(state, reason)

  defp recover(state) do
    denied = TokenDenylist.all()
    {rows, _} = close_rows(state.rows, &Map.has_key?(denied, &1))
    {_, next} = save(state, rows)
    next
  catch
    :exit, _ -> unavailable(state, :denylist)
  end

  defp unavailable(state, reason) do
    Logger.error("operator questions: unavailable at start reason=#{reason}")
    %{state | rows: :unavailable}
  end

  defp kept(rows) do
    for row <- rows, kind = QuestionRules.waiting(row), uniq: true, do: {row["agent_id"], kind}
  end

  @impl true
  def format_status(status),
    do: Map.merge(status, %{state: :redacted, message: :redacted, log: [], reason: :redacted})

  @impl true
  def handle_cast({:baseline, pid}, state) do
    send(pid, snapshot(state))
    {:noreply, state}
  end

  def handle_cast({:notify_if_kept, pid, id}, state) do
    if is_list(state.rows) do
      for {^id, kind} <- kept(state.rows), do: send(pid, {:operator_question_waiting, id, kind})
    end

    {:noreply, state}
  end

  defp snapshot(%{rows: :unavailable}),
    do: {:operator_questions_snapshot, %{"unavailable" => true}}

  defp snapshot(state), do: {:operator_questions_snapshot, %{"questions" => state.rows}}

  @impl true
  def handle_call(_, _, %{rows: :unavailable} = state),
    do: {:reply, {:error, :questions_unavailable}, state}

  def handle_call({:close, agent}, _, state) do
    {rows, changes} = close_rows(state.rows, &(&1 == agent))
    commit(state, rows, changes, :ok)
  end

  def handle_call(request, _, state) do
    case run(state.rows, request) do
      {:ok, rows, row, removed} -> commit(state, rows, [{row, removed}], {:ok, row})
      result -> {:reply, result, state}
    end
  end

  defp run(rows, {action, id, _, _} = command) when action in [:answer, :ask_back] do
    case Enum.find(rows, &(&1["id"] == id)) do
      nil ->
        {:error, :unknown_question}

      row ->
        with :ok <- allowed(row["agent_id"]),
             {:ok, _, _, _} = result <- QuestionRules.change(rows, command, now()),
             :ok <- supported(action, row["agent_id"]) do
          result
        end
    end
  catch
    :exit, _ -> {:error, :questions_unavailable}
  end

  defp run(rows, {:agent, {id, generation, owner, incarnation}, command}) do
    with :ok <- allowed(id),
         true <- DeliveryStates.owns_delivery?(id, generation, owner, incarnation),
         true <- ready?(command, id, owner) do
      agent_request(rows, id, command)
    else
      false -> {:error, :agent_leaving}
      error -> error
    end
  catch
    :exit, _ -> {:error, :questions_unavailable}
  end

  # The declaration can race with a join. Only the claiming channel
  # decides which inputs it can take.
  defp supported(:answer, _), do: :ok

  defp supported(:ask_back, id) do
    case InterAgentReplyBasis.exchanges(id) do
      :absent -> if AgentStates.connected?(id), do: {:error, :ask_back_unsupported}, else: :ok
      :offline -> :ok
      true -> :ok
      false -> {:error, :ask_back_unsupported}
    end
  catch
    :exit, _ -> {:error, :ask_back_unsupported}
  end

  defp ready?({:claim, deadline, _}, id, {pid, _}) do
    not SessionResets.pending?(id) and not PlannedDisconnects.active?(id) and
      Process.alive?(pid) and System.monotonic_time(:millisecond) < deadline
  end

  defp ready?({:claim, _, _}, _, _), do: false
  defp ready?(_, _, _), do: true

  defp allowed(id) do
    if TokenDenylist.revoked?(id), do: {:error, :agent_revoked}, else: :ok
  end

  defp agent_request(rows, agent, {:read, nil}) do
    summaries =
      for row <- rows, row["agent_id"] == agent do
        row
        |> Map.take(~w(id revision state delivery asked_at delivery_at final_at))
        |> Map.put("asked_back", QuestionRules.asked_back?(row))
        |> Map.put("decision", row["content"]["decision"])
        |> Map.put("answered_at", get_in(row, ["answer", "at"]))
      end

    {:ok, summaries}
  end

  defp agent_request(rows, agent, {:read, id}) do
    case Enum.find(rows, &(&1["id"] == id and &1["agent_id"] == agent)) do
      nil -> {:error, :unknown_question}
      row -> {:ok, [row]}
    end
  end

  defp agent_request(rows, agent, command) do
    change =
      case command do
        {:ask, place, raw} -> {:ask, Rooms.new_id(), agent, place, raw}
        {:withdraw, id, rev, reason} -> {:withdraw, agent, id, rev, reason}
        {:revise, id, rev, reply, content} -> {:revise, agent, id, rev, reply, content}
        {:claim, _, exchanges?} -> {:claim, agent, exchanges?}
        {:accepted, id, rev} -> {:accepted, agent, id, rev}
        {:accepted, id} -> {:accepted, agent, id}
      end

    QuestionRules.change(rows, change, now())
  end

  defp close_rows(rows, include?) do
    Enum.reduce(rows, {rows, []}, fn row, {next, changes} = acc ->
      if QuestionRules.active?(row) and include?.(row["agent_id"]) do
        {:ok, next, closed, removed} = QuestionRules.change(next, {:close, row["id"]}, now())
        {next, [{closed, removed} | changes]}
      else
        acc
      end
    end)
  end

  defp commit(%{rows: rows} = state, rows, _, reply), do: {:reply, reply, state}

  defp commit(state, rows, changes, reply) do
    case save(state, rows) do
      {:ok, next} ->
        for {row, removed} <- Enum.reverse(changes) do
          publish(next, {:operator_question_changed, %{"question" => row, "removed" => removed}})

          if kind = QuestionRules.waiting(row),
            do: publish(next, {:operator_question_waiting, row["agent_id"], kind})
        end

        {:reply, reply, next}

      {error, next} ->
        if next.rows == :unavailable, do: publish(next, snapshot(next))
        {:reply, error, next}
    end
  end

  defp save(%{rows: rows} = state, rows), do: {:ok, state}

  defp save(state, rows) do
    case QuestionFile.save(state, rows) do
      :ok ->
        {:ok, %{state | rows: rows}}

      {:error, :not_saved} ->
        Logger.warning("operator questions: not saved")
        {{:error, :question_not_saved}, state}

      {:error, :unconfirmed} ->
        Logger.error("operator questions: rename unconfirmed")
        {{:error, :question_change_unconfirmed}, %{state | rows: :unavailable}}
    end
  end

  defp publish(state, message) do
    :ok = state.announce.(message)
  catch
    _, _ -> Logger.warning("operator questions: announcement failed")
  end

  defp broadcast({:operator_question_waiting, agent, _} = message),
    do:
      Phoenix.PubSub.local_broadcast(KaoiroServer.PubSub, "operator_questions:" <> agent, message)

  defp broadcast(message),
    do: Phoenix.PubSub.local_broadcast(KaoiroServer.PubSub, "operator_questions", message)

  defp now, do: DateTime.utc_now(:microsecond) |> DateTime.to_iso8601()
end
