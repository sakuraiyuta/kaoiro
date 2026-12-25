defmodule KaoiroServerWeb.LobbyInterceptTest do
  # Phoenix sends a broadcast to every client unchanged unless its event is in
  # the intercept list, so an event missing there skips the role check.
  #
  # Checked: direct calls to the broadcast functions of the endpoint,
  # Phoenix.Channel and Phoenix.PubSub, and direct calls to the relays below.
  # Not checked: `apply/3`, sending through a function value (such as a capture
  # run over a list later) or a store's callback, and any new way of sending.
  use ExUnit.Case, async: true

  alias KaoiroServerWeb.AgentsChannel

  @lobby "agents:lobby"
  @senders [KaoiroServerWeb.Endpoint, Phoenix.Channel, Phoenix.PubSub]

  # Functions that broadcast an event named by their caller, with the position
  # of that argument.
  @relays %{
    {KaoiroServer.AgentStates, :publish_marker_event, 3} => 1,
    {KaoiroServer.AgentStatusLines, :broadcast, 3} => 1,
    {KaoiroServerWeb.RunnerChannel, :forward_to_operators, 3} => 0,
    {KaoiroServerWeb.StatusLineBroadcast, :broadcast, 2} => 0
  }

  # The sends in each function that do not write out both the lobby and an
  # event: those the relays end in, a capture handed to the allow-list watcher,
  # and those that close a socket by its id.
  @unresolved %{
    {{KaoiroServer.Application, :children, 0}, :lobby, nil} => 1,
    {{KaoiroServerWeb.RunnerChannel, :forward_to_operators, 3}, :lobby, nil} => 1,
    {{KaoiroServerWeb.StatusLineBroadcast, :broadcast, 2}, :lobby, nil} => 1,
    {{KaoiroServer.OAuthAllowlistWatcher, :init, 1}, :capture, nil} => 1,
    {{KaoiroServerWeb.AgentsChannel, :current_role, 1}, :unknown, "disconnect"} => 1,
    {{KaoiroServerWeb.SessionController, :disconnect_sockets, 1}, :unknown, "disconnect"} => 1
  }

  test "every event broadcast to the lobby is intercepted" do
    {named, unresolved} =
      Application.spec(:kaoiro_server, :modules)
      |> Enum.flat_map(&sends/1)
      |> Enum.split_with(fn {_function, topic, event} -> topic == :lobby and event != nil end)

    assert Enum.frequencies(unresolved) == @unresolved

    events = named |> Enum.map(&elem(&1, 2)) |> Enum.uniq()
    assert Enum.sort(events) == Enum.sort(AgentsChannel.__intercepts__())
  end

  # Read from compiled code: aliases, imports and module attributes are already
  # resolved there.
  defp sends(module) do
    {:ok, {_, [debug_info: {:debug_info_v1, :elixir_erl, {:elixir_v1, info, _}}]}} =
      :beam_lib.chunks(:code.which(module), [:debug_info])

    for {{name, arity}, _kind, _meta, clauses} <- info.definitions,
        {_meta, _args, _guards, body} <- clauses,
        node <- Macro.prewalker(body),
        {topic, event} <- List.wrap(topic_and_event(module, node)),
        kind = kind(topic),
        kind != :elsewhere,
        do: {{module, name, arity}, kind, if(is_binary(event), do: event)}
  end

  defp topic_and_event(_caller, {{:., _, [module, name]}, _, args}) do
    position = @relays[{module, name, length(args)}]

    cond do
      position -> {@lobby, Enum.at(args, position)}
      module not in @senders or not String.contains?("#{name}", "broadcast") -> nil
      args == [] -> {:capture, nil}
      module == Phoenix.PubSub -> {Enum.at(args, 1), nil}
      true -> args |> Enum.take(-3) |> List.to_tuple() |> Tuple.delete_at(2)
    end
  end

  defp topic_and_event(caller, {name, _, args}) when is_atom(name) and is_list(args),
    do: topic_and_event(caller, {{:., [], [caller, name]}, [], args})

  defp topic_and_event(_caller, _node), do: nil

  defp kind(:capture), do: :capture
  defp kind(@lobby), do: :lobby
  defp kind(topic) when is_binary(topic), do: :elsewhere

  # A topic that is not written out may be the lobby.
  defp kind({:<<>>, _, [{:"::", _, [prefix, _type]} | _]}) when is_binary(prefix),
    do: if(String.starts_with?(@lobby, prefix), do: :unknown, else: :elsewhere)

  defp kind(_topic), do: :unknown
end
