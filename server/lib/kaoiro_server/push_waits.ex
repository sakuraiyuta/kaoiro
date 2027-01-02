defmodule KaoiroServer.PushWaits do
  @moduledoc false
  use GenServer

  alias KaoiroServer.{AgentStates, Push, PushSender}

  @waiting ~w(waiting_input waiting_permission waiting_question)
  @busy ~w(sending thinking tool_running)

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  def observe(envelope) do
    with true <- Push.configured?(),
         pid when is_pid(pid) <- Process.whereis(__MODULE__),
         {:message_queue_len, count} when count < 128 <- Process.info(pid, :message_queue_len) do
      GenServer.cast(
        pid,
        {self(), envelope["agent_id"], envelope["state"], envelope["display_name"]}
      )
    end

    :ok
  end

  def lookup(device) do
    GenServer.call(__MODULE__, {:lookup, device}, 500)
  catch
    :exit, _ -> {:error, :unavailable}
  end

  @impl true
  def init(nil), do: {:ok, %{agents: %{}, sent: %{}, tasks: %{}, timer: nil, pending: false}}

  @impl true
  def handle_cast({owner, id, kind, name}, state) do
    {previous, number} =
      case state.agents[id] do
        {^owner, previous, number, _} -> {previous, number}
        _ -> {nil, nil}
      end

    {kind, ticket} = transition(previous, number, kind)
    name = if is_binary(name) and name != "", do: name, else: id

    agents =
      case {kind, state.agents[id]} do
        {"disconnected", {^owner, _, _, _}} -> Map.delete(state.agents, id)
        {"disconnected", _} -> state.agents
        _ -> Map.put(state.agents, id, {owner, kind, ticket, name})
      end

    state = %{state | agents: agents}

    next =
      cond do
        ticket && ticket != number -> dispatch(%{state | pending: true})
        number && !ticket -> dispatch(state)
        true -> state
      end

    {:noreply, next}
  end

  defp transition(kind, number, kind), do: {kind, number}
  defp transition(_, _, kind) when kind in @busy, do: {"busy", nil}
  defp transition("busy", _, kind) when kind in ~w(done error), do: {"busy", nil}

  defp transition(previous, _, kind)
       when kind in @waiting and previous in ~w(busy waiting_input),
       do: {kind, System.unique_integer([:positive, :monotonic])}

  # Moving between an open approval and an open question keeps the ticket, so
  # the device gets no second wake for the same agent (issue 2286).
  defp transition(previous, number, kind)
       when kind in ~w(waiting_permission waiting_question) and
              previous in ~w(waiting_permission waiting_question),
       do: {kind, number}

  defp transition(_, _, kind), do: {kind, nil}

  @impl true
  def handle_call({:lookup, device}, _from, state) do
    result =
      with {:ok, live} <- snapshot() do
        wait =
          case newest(state.agents, live, device) do
            {_, _, name, kind} ->
              %{name: name |> String.codepoints() |> Enum.take(80) |> Enum.join(), kind: kind}

            nil ->
              nil
          end

        {:ok, %{wait: wait, language: device.language}}
      end

    {:reply, result, state}
  end

  @impl true
  def handle_info({:timeout, ref, :dispatch}, %{timer: ref} = state),
    do: {:noreply, dispatch(%{state | timer: nil})}

  def handle_info({:timeout, _, :dispatch}, state), do: {:noreply, state}

  def handle_info({ref, _result}, state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    {:noreply, dispatch(%{state | tasks: Map.delete(state.tasks, ref)})}
  end

  def handle_info({:DOWN, ref, :process, _pid, _reason}, state),
    do: {:noreply, dispatch(%{state | tasks: Map.delete(state.tasks, ref)})}

  defp dispatch(%{pending: false} = state), do: state

  defp dispatch(state) do
    if state.timer, do: Process.cancel_timer(state.timer)
    now = System.monotonic_time(:millisecond)

    with true <-
           Enum.any?(state.agents, fn {_, {owner, _, ticket, _}} ->
             ticket && Process.alive?(owner)
           end),
         {:ok, devices} <- Push.call(:devices),
         {:ok, live} <- snapshot() do
      sent =
        Map.filter(state.sent, fn {id, {_, due}} -> due > now or Map.has_key?(devices, id) end)

      {state, wake} =
        Enum.reduce(
          devices,
          {%{state | sent: sent, pending: false}, nil},
          &send_if_due(&1, &2, now, live)
        )

      timer = if wake, do: :erlang.start_timer(max(0, wake - now), self(), :dispatch)
      %{state | timer: timer}
    else
      false -> %{state | timer: nil, pending: false}
      {:error, :disabled} -> %{state | timer: nil, pending: false}
      _ -> %{state | timer: :erlang.start_timer(1_000, self(), :dispatch)}
    end
  end

  defp send_if_due({id, device}, {state, wake}, now, live) do
    {last, due} = Map.get(state.sent, id, {0, now})

    with {number, _, _, _} when number > last <- newest(state.agents, live, device) do
      cond do
        now < due ->
          {%{state | pending: true}, min(wake || due, due)}

        map_size(state.tasks) < 4 and id not in Map.values(state.tasks) ->
          task =
            Task.Supervisor.async_nolink(PushSender.Tasks, fn ->
              Push.deliver(id, device.revision)
            end)

          stamp = System.unique_integer([:positive, :monotonic])

          state = %{
            state
            | tasks: Map.put(state.tasks, task.ref, id),
              sent: Map.put(state.sent, id, {stamp, now + 30_000})
          }

          {state, wake}

        true ->
          {%{state | pending: true}, wake}
      end
    else
      _ -> {state, wake}
    end
  end

  defp newest(agents, live, device) do
    for {id, {owner, kind, number, name}} <- agents,
        number && Process.alive?(owner) && live[id] == {owner, kind},
        kind != "waiting_input" or (device.turn_ends and id not in device.excluded),
        reduce: nil do
      current -> max(current || {0}, {number, id, name, kind})
    end
  end

  defp snapshot do
    {:ok, AgentStates.push_snapshot()}
  catch
    :exit, _ -> {:error, :unavailable}
  end
end
