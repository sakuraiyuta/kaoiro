defmodule KaoiroServerWeb.LobbyInterceptTest do
  # A missed intercept loses the update for every client. Catch names
  # visible in direct sends and known relays here. The client serializers
  # enforce refusal at runtime even for sends this scan cannot follow.
  use ExUnit.Case, async: true

  alias KaoiroServerWeb.{AgentsChannel, Endpoint, RunnerChannel}

  @lobby "agents:lobby"

  # Functions that broadcast an event named by their caller, with the position
  # of that argument.
  @relays %{
    {KaoiroServer.AgentStates, :publish_marker_event, 3} => 1,
    {KaoiroServer.AgentStatusLines, :broadcast, 3} => 1,
    {RunnerChannel, :forward_to_operators, 3} => 0,
    {KaoiroServerWeb.StatusLineBroadcast, :broadcast, 2} => 0
  }

  test "named lobby broadcasts match the intercept list" do
    events =
      Application.spec(:kaoiro_server, :modules)
      |> Enum.flat_map(&sends/1)
      |> Enum.uniq()

    assert Enum.sort(events) == Enum.sort(AgentsChannel.__intercepts__())
  end

  # Read from compiled code: aliases, imports and module attributes are already
  # resolved there.
  defp sends(module) do
    {:ok, {_, [debug_info: {:debug_info_v1, :elixir_erl, {:elixir_v1, info, _}}]}} =
      :beam_lib.chunks(:code.which(module), [:debug_info])

    for {_function, _kind, _meta, clauses} <- info.definitions,
        {_meta, _args, _guards, body} <- clauses,
        node <- Macro.prewalker(body),
        event = event_name(module, node),
        is_binary(event),
        do: event
  end

  defp event_name(_caller, {{:., _, [Endpoint, name]}, _, [@lobby, event, _]})
       when name in [:broadcast, :broadcast!, :local_broadcast],
       do: event

  defp event_name(_caller, {{:., _, [Endpoint, name]}, _, [_, @lobby, event, _]})
       when name in [:broadcast_from, :broadcast_from!, :local_broadcast_from],
       do: event

  defp event_name(_caller, {{:., _, [module, name]}, _, args}) do
    if pos = @relays[{module, name, length(args)}], do: Enum.at(args, pos)
  end

  defp event_name(caller, {name, _, args}) when is_atom(name) and is_list(args),
    do: event_name(caller, {{:., [], [caller, name]}, [], args})

  defp event_name(_caller, _node), do: nil
end
