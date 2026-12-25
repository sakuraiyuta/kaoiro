defmodule KaoiroServerWeb.OpenConversationsChannelTest do
  # Which agents have an open conversation, as each client connection is told
  # (issue #536). Everything is read from the frames of a real channel: a viewer
  # gets four fields, for conversations among agents it may see, and no more.
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{AgentStates, ConversationStates, Rooms, WorkStore}
  alias KaoiroServerWeb.{AgentsChannel, WrapperChannel}

  @event "open_conversations_snapshot"
  # The view is compared every 1,000 ms, so a due frame comes well within this.
  @due 3_000
  # Longer than one beat: what has not come by then was not sent.
  @quiet 1_400

  setup do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-operator:operator,tok-viewer:viewer")

    on_exit(fn ->
      Application.delete_env(:kaoiro_server, :client_tokens)
      for store <- [ConversationStates, AgentStates], do: start(store)
      for store <- [ConversationStates, AgentStates], do: :sys.resume(store)
    end)

    n = System.unique_integer([:positive])
    Map.new(~w(a b c d e f)a, &{&1, "test.open#{n}-#{&1}"})
  end

  defp stop(store), do: :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, store)
  defp start(store), do: Supervisor.restart_child(KaoiroServer.Supervisor, store)

  defp frame(id, type, payload) do
    %{
      "version" => "0",
      "agent_id" => id,
      "persona" => %{"id" => "default", "name" => "Default", "sprite_set" => "default"},
      "ts" => DateTime.utc_now() |> DateTime.to_iso8601(),
      "state" => "idle",
      "type" => type,
      "payload" => payload,
      "ext" => %{}
    }
  end

  # A live agent whose last envelope a viewer is shown, or is not: a viewer
  # never gets `instruction_rejected`. No envelope is broadcast.
  defp show(id), do: put(id, "state_change", "idle")
  defp hide(id), do: put(id, "instruction_rejected", "idle")

  defp put(id, type, state),
    do: :ok = AgentStates.put(%{frame(id, type, %{}) | "state" => state}, owner: self())

  defp client(role) do
    fingerprint = KaoiroServer.Auth.socket_id("tok-#{role}")
    assigns = %{role: role, credential: {:token_fingerprint, fingerprint}, socket_id: fingerprint}

    {:ok, _, socket} =
      KaoiroServerWeb.ClientSocket
      |> socket(nil, assigns)
      |> subscribe_and_join(AgentsChannel, "agents:lobby")

    socket
  end

  defp say(cid, from, to, turn, done? \\ false),
    do: ConversationStates.record_message(cid, from, to, "x", turn, done?, turn == 1)

  defp open(from, to) do
    cid = "open-cnv-#{System.unique_integer([:positive])}"
    :ok = say(cid, from, to, 1)
    cid
  end

  # The next frame of this connection. Every client here pushes to the test
  # process; `join_ref` tells them apart.
  defp next(%{join_ref: ref}) do
    assert_receive %Phoenix.Socket.Message{event: @event, join_ref: ^ref, payload: payload}, @due
    payload
  end

  defp assert_quiet(%{join_ref: ref}),
    do: refute_receive(%Phoenix.Socket.Message{event: @event, join_ref: ^ref}, @quiet)

  # Everything this connection is sent, up to the list of exactly these pairs.
  # Changes made one after another can fall on both sides of a beat.
  defp until(%{join_ref: ref} = client, wanted, seen \\ []) do
    assert_receive %Phoenix.Socket.Message{join_ref: ^ref} = message, @due
    seen = [message.payload | seen]

    if message.event == @event and rows(message.payload) == Enum.sort(wanted),
      do: seen,
      else: until(client, wanted, seen)
  end

  defp rows(payload),
    do: payload["conversations"] |> Enum.map(&{&1["participants"], &1["turns"]}) |> Enum.sort()

  test "no frame of a viewer carries the text, an id or the work of a conversation", ctx do
    [sa, sb] =
      for id <- [ctx.a, ctx.b] do
        {:ok, _, socket} =
          KaoiroServerWeb.WrapperSocket
          |> socket(nil, %{})
          |> subscribe_and_join(WrapperChannel, "wrapper:" <> id, %{
            "persona_id" => "default",
            "work_control" => "v1",
            "inter_agent_delivery_ack" => "dispatch-v1",
            "delivery_generation" => id,
            "delivery_resync" => "skip-v1"
          })

        assert_reply push(socket, "envelope", frame(id, "state_change", %{})), :ok
        socket
      end

    clients = [client(:viewer), client(:operator)]
    cid = "SECRET-CID"
    opid = "op_#{System.system_time(:millisecond)}_" <> String.duplicate("a", 22)
    assign = %{"op" => "assign", "operation_id" => opid, "title" => "SECRET-TITLE"}

    send_turn = fn socket, from, to, turn, done?, extra ->
      payload = %{
        "to" => to,
        "conversation_id" => cid,
        "turn_number" => turn,
        "kind" => "inform",
        "body" => "SECRET-BODY",
        "owner" => %{"kind" => "user", "id" => "operator"},
        "meta" => %{"done" => done?, "propose_next" => ""},
        "new_conversation" => turn == 1
      }

      envelope = frame(from, "inter_agent_message", Map.merge(payload, extra))
      assert_reply push(socket, "envelope", envelope), :ok
      wanted = if turn == 3, do: [], else: [{[ctx.a, ctx.b], turn}]
      for client <- clients, do: until(client, wanted)
    end

    steps = [
      send_turn.(sa, ctx.a, ctx.b, 1, false, %{"work_control" => assign}),
      send_turn.(sb, ctx.b, ctx.a, 2, true, %{}),
      send_turn.(sa, ctx.a, ctx.b, 3, true, %{})
    ]

    [work_id] = Map.keys(WorkStore.all())
    [to_viewer, to_operator] = steps |> Enum.zip_with(&Jason.encode!/1)

    for secret <- ["SECRET-BODY", "SECRET-TITLE", cid, work_id] do
      refute to_viewer =~ secret, secret
      # The same scan finds each of them in what the operator got.
      assert to_operator =~ secret, secret
    end
  end

  test "a frame holds the open conversations with four fields each, for any role", ctx do
    for id <- [ctx.a, ctx.b], do: show(id)
    cid = open(ctx.a, ctx.b)
    closed = open(ctx.a, ctx.b)
    {:ok, _} = ConversationStates.close_by_operator(closed)
    stored = Enum.find(ConversationStates.list_for_operator(), &(&1["conversation_id"] == cid))

    for role <- [:viewer, :operator] do
      assert next(client(role)) == %{
               "version" => "0",
               "conversations" => [
                 %{
                   "participants" => [ctx.a, ctx.b],
                   "turns" => 1,
                   "tokens" => stored["tokens"],
                   "started_at" => stored["started_at"]
                 }
               ]
             }
    end
  end

  test "a viewer is sent nothing while only a hidden conversation moves", ctx do
    for id <- [ctx.a, ctx.b], do: show(id)
    hide(ctx.c)
    [viewer, operator] = [client(:viewer), client(:operator)]
    for client <- [viewer, operator], do: until(client, [])

    pair = [ctx.a, ctx.c]
    cid = open(ctx.a, ctx.c)
    until(operator, [{pair, 1}])
    :ok = say(cid, ctx.c, ctx.a, 2)
    until(operator, [{pair, 2}])
    {:ok, _} = ConversationStates.close_by_operator(cid)
    until(operator, [])
    assert_quiet(viewer)
  end

  test "the list follows every way a conversation opens, moves on and ends", ctx do
    %{a: a, b: b, c: c, d: d, e: e, f: f} = ctx
    for id <- [a, b, c, d, e, f], do: show(id)
    viewer = client(:viewer)
    until(viewer, [])
    {:ok, %{room_id: room}} = Rooms.create("Blue")
    {:ok, _} = ConversationStates.apply_room_change({:move, e, room})
    {:ok, _} = ConversationStates.apply_room_change({:move, f, room})

    [kept, done, limit, by_operator, by_peer] =
      for {x, y} <- [{a, b}, {a, c}, {a, d}, {b, c}, {b, d}], do: open(x, y)

    moved = open(c, d)
    in_room = open(e, f)
    pairs = [[a, b], [a, c], [a, d], [b, c], [b, d], [c, d], [e, f]]
    until(viewer, for(pair <- pairs, do: {pair, 1}))

    :ok = say(kept, b, a, 2)
    :ok = say(done, c, a, 2, true)
    :ok = say(by_peer, b, d, 2, true)
    moved_on = [[a, b], [a, c], [b, d]]
    until(viewer, for(pair <- pairs, do: {pair, if(pair in moved_on, do: 2, else: 1)}))

    say(done, a, c, 3, true)
    limits = :sys.get_state(ConversationStates).limits
    :sys.replace_state(ConversationStates, &put_in(&1.limits.max_turns, 1))
    {:exceeded, :max_turns} = say(limit, d, a, 2)
    :sys.replace_state(ConversationStates, &%{&1 | limits: limits})
    {:ok, _} = ConversationStates.close_by_operator(by_operator)
    entry_ref = ConversationStates.get(by_peer).entry_ref

    for turn <- 1..2,
        do: ConversationStates.attach_delivery(by_peer, entry_ref, {b, d, turn}, {d, "x", "x", 1})

    {:ok, snapshot, _} = ConversationStates.prepare_peer_close(by_peer, d)
    {:ok, _} = ConversationStates.commit_peer_close(by_peer, d, snapshot)
    # Out of the lobby: the conversation is split. A deleted room sends both
    # members to the lobby, where theirs goes on; one member leaving ends it.
    {:ok, %{closed: [{^moved, _}]}} = ConversationStates.apply_room_change({:move, d, room})
    {:ok, %{closed: [{^in_room, _}]}} = ConversationStates.apply_room_change({:move, f, "lobby"})
    until(viewer, [{[a, b], 2}])

    split = open(e, d)
    until(viewer, [{[a, b], 2}, {[d, e], 1}])
    {:ok, %{closed: closed}} = ConversationStates.apply_room_change({:delete, room})
    refute List.keymember?(closed, split, 0)

    :sys.replace_state(ConversationStates, &put_in(&1.limits.open_conversation_ttl_ms, -1))
    send(Process.whereis(ConversationStates), :gc)
    until(viewer, [])
  end

  test "the list follows what a viewer may see, with no envelope to announce it", ctx do
    for id <- [ctx.a, ctx.b], do: show(id)
    open(ctx.a, ctx.b)
    viewer = client(:viewer)
    shown = [{[ctx.a, ctx.b], 1}]
    until(viewer, shown)

    hide(ctx.b)
    until(viewer, [])
    show(ctx.b)
    until(viewer, shown)

    # Hidden and shown again before the next beat: the view is the same.
    hide(ctx.b)
    show(ctx.b)
    assert_quiet(viewer)

    # A disconnected agent is still in the list; a deleted one is not.
    put(ctx.b, "state_change", "disconnected")
    assert_quiet(viewer)
    :ok = AgentStates.delete(ctx.b)
    until(viewer, [])
  end

  test "200 rows are sent, the newest a viewer may see, and a cut is marked", ctx do
    for id <- [ctx.a, ctx.b, ctx.d], do: show(id)
    hide(ctx.c)

    row = fn pair, second ->
      wall = ~U[2026-12-25 00:00:00Z] |> DateTime.add(second) |> DateTime.to_iso8601()
      base = %{status: :open, turns: second, tokens: 1, started_at: 0, started_at_wall: wall}
      Map.put(base, :agents, MapSet.new(pair))
    end

    for {visible, hidden, incomplete} <- [{200, 0, nil}, {201, 0, true}, {200, 300, nil}] do
      seen = for i <- 1..visible, into: %{}, do: {"v#{i}", row.([ctx.a, ctx.b], i)}
      unseen = for i <- 1..hidden//1, into: %{}, do: {"h#{i}", row.([ctx.c, ctx.d], 1_000 + i)}
      put = &%{&1 | conversations: Map.merge(seen, unseen)}
      :sys.replace_state(ConversationStates, put)
      payload = next(client(:viewer))
      newest = Enum.to_list(visible..(visible - 199)//-1)
      assert Enum.map(payload["conversations"], & &1["turns"]) == newest
      assert payload["snapshot_incomplete"] == incomplete
    end

    # The same start: the id decides the order, and is not sent.
    same = for i <- 1..50, into: %{}, do: {"s#{100 + i}", %{row.([ctx.a, ctx.b], 0) | turns: i}}
    :sys.replace_state(ConversationStates, &%{&1 | conversations: same})

    assert Enum.map(next(client(:viewer))["conversations"], & &1["turns"]) ==
             Enum.to_list(50..1//-1)
  end

  test "a conversation store that is down or silent empties the list until it is back", ctx do
    for id <- [ctx.a, ctx.b], do: show(id)
    open(ctx.a, ctx.b)
    viewer = client(:viewer)
    until(viewer, [{[ctx.a, ctx.b], 1}])
    down = %{"version" => "0", "conversations" => [], "snapshot_incomplete" => true}

    stop(ConversationStates)
    assert next(viewer) == down
    {:ok, store} = start(ConversationStates)
    assert next(viewer) == Map.delete(down, "snapshot_incomplete")
    open(ctx.a, ctx.b)
    until(viewer, [{[ctx.a, ctx.b], 1}])

    :sys.suspend(store)
    asked? = fn -> Process.info(store, :message_queue_len) != {:message_queue_len, 0} end
    assert Enum.any?(1..300, fn _ -> asked?.() or (Process.sleep(10) && false) end)
    # The channel is waiting for the store now, for a second at most.
    ref = push(viewer, "status_line_history", %{"version" => "0", "agent_id" => ctx.a})
    assert_reply ref, :ok, %{}, @due
    assert next(viewer) == down
    :sys.resume(store)
    until(viewer, [{[ctx.a, ctx.b], 1}])
  end

  test "a viewer has no request that answers with a conversation", ctx do
    for id <- [ctx.a, ctx.b], do: show(id)
    cid = open(ctx.a, ctx.b)
    viewer = client(:viewer)

    names =
      "lib/kaoiro_server_web/channels/agents_channel.ex"
      |> File.read!()
      |> Code.string_to_quoted!()
      |> Macro.prewalk([], fn
        {:def, _, [{:when, _, [{:handle_in, _, [name | _]}, guard]} | _]} = node, found ->
          {node, [name | listed(guard)] ++ found}

        {:def, _, [{:handle_in, _, [name | _]} | _]} = node, found ->
          {node, [name | found]}

        node, found ->
          {node, found}
      end)
      |> elem(1)
      |> Enum.filter(&is_binary/1)
      |> Enum.uniq()

    # The two ends of the range: the scan reads both forms of a clause head.
    for name <- ~w(list_conversations close_conversation create_room), do: assert(name in names)

    # `attach_chunk` takes a binary frame; `status_line_history` is open to a
    # viewer and answers with an agent's own status lines.
    for name <- names -- ~w(attach_chunk status_line_history) do
      ref = push(viewer, name, %{"version" => "0", "conversation_id" => cid})
      assert_reply ref, :error, %{reason: "forbidden"}
    end

    ref = push(viewer, "list_conversations", %{"version" => "0", "scope" => "open"})
    assert_reply ref, :error, %{reason: "forbidden"}
    assert ConversationStates.get(cid).status == :open
  end

  defp listed({:in, _, [_event, names]}) when is_list(names), do: names
  defp listed({_op, _, args}) when is_list(args), do: Enum.flat_map(args, &listed/1)
  defp listed(_other), do: []

  test "the rows are those among the members of the same connection's rooms", ctx do
    for id <- [ctx.a, ctx.b, ctx.d], do: show(id)
    hide(ctx.c)
    pairs = [[ctx.a, ctx.b], [ctx.a, ctx.c], [ctx.b, ctx.d], [ctx.c, ctx.d]]
    for [x, y] <- pairs, do: open(x, y)

    for {role, count} <- [viewer: 2, operator: 4] do
      %{join_ref: ref} = client = client(role)
      payload = next(client)
      assert_received %{event: "rooms_snapshot", join_ref: ^ref, payload: rooms}
      members = rooms["memberships"]
      wanted = Enum.filter(pairs, fn pair -> Enum.all?(pair, &is_map_key(members, &1)) end)
      assert rows(payload) == Enum.sort(for pair <- wanted, do: {pair, 1})
      assert length(wanted) == count
    end
  end

  test "an agent store that is down reads the same with and without a hidden row", ctx do
    for hidden? <- [false, true] do
      hide(ctx.c)
      show(ctx.d)
      if hidden?, do: open(ctx.c, ctx.d)
      viewer = client(:viewer)
      up = %{"version" => "0", "conversations" => []}
      assert next(viewer) == up
      stop(AgentStates)
      assert next(viewer) == Map.put(up, "snapshot_incomplete", true), inspect(hidden?)
      {:ok, _} = start(AgentStates)
      assert next(viewer) == up
    end
  end
end
