defmodule KaoiroServerWeb.RetiredGenerationDeliveryTest do
  @moduledoc """
  Issue 1748: a delivery accepted after the recipient's generation was
  retired, while the recipient's channel process is still in `terminate/2`,
  reaches its sender as an `interrupted` loss without relying on the
  disconnect notice.

  The orders are forced with the real channel processes. A one-shot
  `:sys.install/2` debug function on a store reports one channel's call to
  that store; the test then suspends that channel process alone
  (`:erlang.suspend_process/1`) and lets the store go on. The test writes no
  store state; it only orders the processes.

  - W1: the stopping channel has retired its generation and is about to call
    `PlannedDisconnects.disconnect/1`, before the disconnect notice claim.
  - W2: the notice claim was read (`claim_unreachable`), or the notices were
    sent (`stage_return_notice`), and the process has not exited yet.

  `subscribe_and_join/3` subscribes the test process to each joined wrapper
  topic, so the sender's notices and the bodies pushed to the stopping peer
  arrive here as broadcasts.
  """
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{
    AgentStates,
    ConversationStates,
    DeliveryStates,
    PlannedDisconnects,
    TestTimeouts,
    WorkStore
  }

  alias KaoiroServerWeb.{DeliveryLossDispatcher, WrapperChannel}

  @operator %{"kind" => "user", "id" => "operator"}
  @sender "test.i1748-sender"
  @peer "test.i1748-peer"
  @sender_topic "wrapper:test.i1748-sender"
  @peer_topic "wrapper:test.i1748-peer"
  @done %{"done" => true, "propose_next" => ""}
  @aware %{
    "work_control" => "v1",
    "inter_agent_reply_basis" => "v1",
    "work_done_waits" => "v1",
    "inter_agent_delivery_modes" => %{
      "version" => "v1",
      "early" => "fold",
      "yield" => "tool_boundary",
      "stage_reports" => true
    }
  }

  defp frame(id, type, state, payload) do
    %{
      "version" => "0",
      "agent_id" => id,
      "persona" => %{"id" => "default", "name" => "Default", "sprite_set" => "default"},
      "ts" => DateTime.utc_now() |> DateTime.to_iso8601(),
      "type" => type,
      "state" => state,
      "payload" => payload,
      "ext" => %{}
    }
  end

  defp peer(id, params \\ %{}) do
    {:ok, _, socket} =
      KaoiroServerWeb.WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(
        WrapperChannel,
        "wrapper:" <> id,
        Map.merge(
          %{
            "persona_id" => "default",
            "inter_agent_delivery_ack" => "dispatch-v1",
            "delivery_generation" => id,
            "delivery_resync" => "skip-v1"
          },
          params
        )
      )

    assert_reply push(socket, "envelope", frame(id, "state_change", "idle", %{})), :ok
    socket
  end

  defp cid(label), do: "i1748-#{label}-#{System.unique_integer([:positive])}"

  defp send_ia(socket, to, cid, turn, extra) do
    payload =
      Map.merge(
        %{
          "to" => to,
          "conversation_id" => cid,
          "turn_number" => turn,
          "kind" => "request",
          "body" => "turn #{turn}",
          "owner" => @operator,
          "meta" => %{"done" => false, "propose_next" => ""},
          "new_conversation" => turn == 1
        },
        extra
      )

    frame = frame(socket.assigns.agent_id, "inter_agent_message", "tool_running", payload)
    push(socket, "envelope", frame)
  end

  defp accept!(socket, to, cid, turn, extra \\ %{}) do
    assert_reply send_ia(socket, to, cid, turn, extra), :ok
    :ok
  end

  defp ack_all(socket, id) do
    seq = DeliveryStates.get(id).issued_seq
    ack = %{"version" => "0", "delivery_seq" => seq}
    assert_reply push(socket, "delivery_ack", ack), :ok
  end

  # An intentional stop: the acked intent makes terminate/2 retire the
  # generation. The cast is what Phoenix.ChannelTest.close/2 sends, without
  # its 5 s kill timer, so the test can hold the process.
  defp begin_stop(socket) do
    intent = %{"version" => "0", "reason" => "stop"}
    assert_reply push(socket, "disconnect_intent", intent), :ok
    pid = socket.channel_pid
    Process.unlink(pid)
    ref = Process.monitor(pid)
    GenServer.cast(pid, :close)
    {pid, ref}
  end

  defp stop_and_wait(socket) do
    {_pid, ref} = begin_stop(socket)
    assert_receive {:DOWN, ^ref, :process, _, _}, TestTimeouts.out_of_band()
  end

  # One shot: the first call to `store` whose request matches is reported to
  # the test and held until the test has suspended the caller.
  defp hold_on(store, match) do
    test = self()
    tag = make_ref()

    fun = fn
      :armed, {:in, {:"$gen_call", {caller, _}, request}}, _name ->
        if match.(request) do
          send(test, {:held, tag, caller, self()})

          receive do
            {:release_store, ^tag} -> :ok
          after
            2_000 -> :ok
          end

          :done
        else
          :armed
        end

      :armed, _event, _name ->
        :armed
    end

    :ok = :sys.install(store, {fun, :armed})

    on_exit(fn ->
      try do
        :sys.remove(store, fun)
      catch
        :exit, _ -> :ok
      end
    end)

    tag
  end

  defp freeze(tag, pid) do
    assert_receive {:held, ^tag, caller, store}, TestTimeouts.out_of_band()
    assert caller == pid
    true = :erlang.suspend_process(pid)
    send(store, {:release_store, tag})
    :ok
  end

  defp thaw(pid, ref) do
    true = :erlang.resume_process(pid)
    assert_receive {:DOWN, ^ref, :process, _, _}, TestTimeouts.out_of_band()
  end

  defp ledger_entry(id), do: :sys.get_state(DeliveryStates).entries[id]

  # The sequence just issued to `id` for this conversation was retired with
  # it: no routing metadata is left and the sequence is resolved.
  defp assert_retired_last(id, cid) do
    entry = ledger_entry(id)
    seq = entry.issued_seq
    refute Map.has_key?(entry.metadata, seq)
    assert entry.acked_seq >= seq or seq in entry.skipped
    stage = entry.stage_history[{id, entry.incarnation}][seq]
    assert %{conversation_id: ^cid, sender: @sender, last_stage: "lost"} = stage
    seq
  end

  defp drain(topic, acc \\ []) do
    receive do
      %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "envelope",
        payload: %{"agent_id" => "server", "payload" => payload}
      } ->
        drain(topic, [payload | acc])
    after
      TestTimeouts.out_of_band() -> Enum.reverse(acc)
    end
  end

  # Two dispatcher ticks with a quiet wait after each.
  defp settle(topic) do
    :ok = DeliveryLossDispatcher.flush()
    first = drain(topic)
    :ok = DeliveryLossDispatcher.flush()
    first ++ drain(topic)
  end

  defp about(notices, cid) do
    for %{"conversation_id" => ^cid} = payload <- notices do
      case payload do
        %{"error" => %{"loss_id" => _, "code" => code}} -> {:loss, code}
        %{"loss_id" => _} -> :loss_digest
        %{"error" => %{"code" => "disconnected"}} -> :disconnected
        %{"error" => %{"code" => code}} -> {:error, code}
        _ -> {:other, payload["kind"]}
      end
    end
  end

  defp losses?(notices, cid), do: Enum.any?(about(notices, cid), &match?({:loss, _}, &1))

  defp pending_losses(cid) do
    for loss <- DeliveryStates.pending_losses(),
        loss.descriptor[:conversation_id] == cid,
        do: {loss.seq, loss.reason}
  end

  # Turn numbers of the sender's bodies for `cid` pushed to the peer's topic
  # so far. Broadcasts are delivered before the send's reply.
  defp peer_bodies(cid, acc \\ []) do
    receive do
      %Phoenix.Socket.Broadcast{
        topic: @peer_topic,
        event: "envelope",
        payload: %{
          "agent_id" => @sender,
          "payload" => %{"conversation_id" => ^cid, "turn_number" => turn}
        }
      } ->
        peer_bodies(cid, [turn | acc])
    after
      0 -> acc
    end
  end

  defp return_peer(id) do
    peer(id, %{"delivery_generation" => "#{id}-back-#{System.unique_integer([:positive])}"})
  end

  test "W1: an existing conversation gets its disconnect notice and the loss" do
    sender = peer(@sender)
    stopping = peer(@peer)
    open = cid("open")
    pre = cid("pre")
    accept!(sender, @peer, open, 1)
    ack_all(stopping, @peer)
    # Left unacked, so the retirement at the disconnect turns it into a loss.
    accept!(sender, @peer, pre, 1)

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(stopping)
    freeze(tag, pid)

    assert %{lost_count: 1, last_loss: %{reason: "interrupted"}} = DeliveryStates.get(@peer)
    assert AgentStates.connected?(@peer)
    accept!(sender, @peer, open, 2, %{"new_conversation" => false})
    assert_retired_last(@peer, open)
    thaw(pid, ref)

    notices = settle(@sender_topic)
    assert :disconnected in about(notices, open)
    assert {:loss, "interrupted"} in about(notices, open)
    assert :disconnected in about(notices, pre)
    assert {:loss, "interrupted"} in about(notices, pre)
    assert pending_losses(open) == []

    # Turn 1 reached the peer's topic; the retired turn 2 did not.
    turns = peer_bodies(open)
    assert 1 in turns
    refute 2 in turns
  end

  test "W1, already notified: the loss arrives without the peer's return" do
    sender = peer(@sender)
    first = peer(@peer)
    marked = cid("marked")
    accept!(sender, @peer, marked, 1)
    ack_all(first, @peer)

    # An earlier disconnect notice marks `marked` for the peer.
    stop_and_wait(first)
    assert :disconnected in about(drain(@sender_topic), marked)

    second = peer(@peer, %{"delivery_generation" => "#{@peer}-second"})
    _return_notices = drain(@sender_topic)

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(second)
    freeze(tag, pid)

    accept!(sender, @peer, marked, 2, %{"new_conversation" => false})
    assert_retired_last(@peer, marked)
    thaw(pid, ref)

    before_return = settle(@sender_topic)
    assert about(before_return, marked) == [{:loss, "interrupted"}]
    assert pending_losses(marked) == []

    _back = return_peer(@peer)
    :ok = DeliveryLossDispatcher.flush()
    refute losses?(drain(@sender_topic), marked)
  end

  test "W1, notice cap: every conversation gets the loss, 50 get the notice" do
    sender = peer(@sender)
    stopping = peer(@peer)
    cids = for index <- 1..51, do: cid("cap#{index}")
    for cid <- cids, do: accept!(sender, @peer, cid, 1)
    ack_all(stopping, @peer)

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(stopping)
    freeze(tag, pid)

    base = DeliveryStates.get(@peer).issued_seq

    refs =
      for cid <- cids, do: send_ia(sender, @peer, cid, 2, %{"new_conversation" => false})

    for ref <- refs, do: assert_reply(ref, :ok)
    assert %{issued_seq: issued, acked_seq: issued} = DeliveryStates.get(@peer)
    assert issued == base + 51
    thaw(pid, ref)

    notices = settle(@sender_topic)
    lost = MapSet.new(for cid <- cids, {:loss, "interrupted"} in about(notices, cid), do: cid)
    notified = MapSet.new(for cid <- cids, :disconnected in about(notices, cid), do: cid)
    assert lost == MapSet.new(cids)
    assert MapSet.size(notified) == 50
    assert MapSet.subset?(notified, MapSet.new(cids))
  end

  # Work helpers as in work_simplification_test.exs.
  defp opid,
    do:
      "op_#{System.system_time(:millisecond)}_" <>
        Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)

  defp grant(director, assignee) do
    {:ok, %{work: %{work_id: id}}} =
      WorkStore.apply(
        @operator,
        %{
          "op" => "assign",
          "operation_id" => opid(),
          "title" => "Issue 1748 work",
          "director" => %{"kind" => "agent", "id" => director},
          "assignee" => assignee,
          "requires_verdict" => true,
          "reviews" => "ignored-review"
        },
        %{operator: true}
      )

    WorkStore.all()[id]
  end

  defp work_message(socket, to, work, extra) do
    payload =
      Map.merge(
        %{
          "to" => to,
          "conversation_id" => cid("work"),
          "turn_number" => 1,
          "kind" => "inform",
          "body" => "Continue",
          "owner" => @operator,
          "meta" => %{"done" => false, "propose_next" => ""},
          "new_conversation" => true,
          "in_reply_to" => 0
        },
        extra
      )

    payload = if work, do: Map.put(payload, "work_id", work.work_id), else: payload
    frame = frame(socket.assigns.agent_id, "inter_agent_message", "idle", payload)
    {push(socket, "envelope", frame), payload["conversation_id"]}
  end

  defp send_work(socket, to, work, extra \\ %{}) do
    {ref, cid} = work_message(socket, to, work, extra)
    assert_reply ref, :ok
    cid
  end

  defp waits_ended?(cid), do: :sys.get_state(ConversationStates).conversations[cid][:waits_ended]

  test "W1, finished work: the notice and the loss both arrive" do
    director = peer(@sender, @aware)
    assignee = peer(@peer, @aware)
    work = grant(@sender, @peer)
    quiet = send_work(director, @peer, work)

    final =
      send_work(director, @peer, work, %{
        "meta" => @done,
        "work_control" => %{
          "op" => "complete",
          "operation_id" => opid(),
          "work_id" => work.work_id
        }
      })

    send_work(assignee, @sender, nil, %{
      "conversation_id" => final,
      "meta" => @done,
      "turn_number" => 2,
      "in_reply_to" => 1
    })

    assert %{status: :closed} = ConversationStates.get(final)
    assert waits_ended?(quiet) == true
    ack_all(assignee, @peer)

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(assignee)
    freeze(tag, pid)

    send_work(director, @peer, nil, %{"conversation_id" => quiet, "turn_number" => 2})
    assert_retired_last(@peer, quiet)
    assert waits_ended?(quiet) == false

    # Naming the finished work is refused before acceptance, as before.
    {explicit, _} =
      work_message(director, @peer, work, %{"conversation_id" => quiet, "turn_number" => 3})

    assert_reply explicit, :error, %{reason: "work_state_conflict"}
    thaw(pid, ref)

    notices = settle(@sender_topic)
    assert :disconnected in about(notices, quiet)
    assert {:loss, "interrupted"} in about(notices, quiet)
  end

  test "W2: a conversation opened after the notice claim gets the loss" do
    sender = peer(@sender)
    stopping = peer(@peer)
    old = cid("old")
    fresh = cid("fresh")
    accept!(sender, @peer, old, 1)
    ack_all(stopping, @peer)

    tag = hold_on(ConversationStates, &match?({:claim_unreachable, @peer, _, _}, &1))
    {pid, ref} = begin_stop(stopping)
    freeze(tag, pid)

    assert AgentStates.connected?(@peer)
    accept!(sender, @peer, fresh, 1)
    assert_retired_last(@peer, fresh)
    thaw(pid, ref)

    before_return = settle(@sender_topic)
    assert :disconnected in about(before_return, old)
    assert about(before_return, fresh) == [{:loss, "interrupted"}]

    _back = return_peer(@peer)
    :ok = DeliveryLossDispatcher.flush()
    refute losses?(drain(@sender_topic), fresh)
  end

  test "W2: a send accepted after the notice was sent gets the loss" do
    sender = peer(@sender)
    stopping = peer(@peer)
    open = cid("open")
    accept!(sender, @peer, open, 1)
    ack_all(stopping, @peer)

    tag = hold_on(AgentStates, &match?({:stage_return_notice, @peer, _, _, _}, &1))
    {pid, ref} = begin_stop(stopping)
    freeze(tag, pid)

    # The held process waits on a call, so wait for this notice alone rather
    # than for a quiet period.
    assert_receive %Phoenix.Socket.Broadcast{
                     topic: @sender_topic,
                     event: "envelope",
                     payload: %{
                       "agent_id" => "server",
                       "payload" => %{
                         "conversation_id" => ^open,
                         "error" => %{"code" => "disconnected"}
                       }
                     }
                   },
                   TestTimeouts.out_of_band()

    assert AgentStates.connected?(@peer)
    accept!(sender, @peer, open, 2, %{"new_conversation" => false})
    assert_retired_last(@peer, open)
    thaw(pid, ref)

    assert about(settle(@sender_topic), open) == [{:loss, "interrupted"}]
  end

  test "a send reserved before the retirement and issued after it is retired" do
    sender = peer(@sender)
    stopping = peer(@peer)
    open = cid("open")
    accept!(sender, @peer, open, 1)
    ack_all(stopping, @peer)

    # Hold the sender inside its conversation record: its reservation is
    # already taken, and its issue comes after the peer has gone.
    recording? = &(tuple_size(&1) == 9 and elem(&1, 0) == :record and elem(&1, 1) == open)
    tag = hold_on(ConversationStates, &(is_tuple(&1) and recording?.(&1)))
    ref = send_ia(sender, @peer, open, 2, %{"new_conversation" => false})
    freeze(tag, sender.channel_pid)

    stop_and_wait(stopping)
    true = :erlang.resume_process(sender.channel_pid)
    assert_reply ref, :ok
    assert_retired_last(@peer, open)

    assert {:loss, "interrupted"} in about(settle(@sender_topic), open)
  end

  for generation <- [:same, :another] do
    test "a peer back under #{generation} generation takes later sends" do
      sender = peer(@sender)
      stopping = peer(@peer)
      open = cid("open")
      accept!(sender, @peer, open, 1)
      ack_all(stopping, @peer)
      stop_and_wait(stopping)

      back =
        case unquote(generation) do
          :same -> peer(@peer)
          :another -> return_peer(@peer)
        end

      accept!(sender, @peer, open, 2, %{"new_conversation" => false})
      entry = ledger_entry(@peer)
      seq = entry.issued_seq
      assert %{sender: @sender, conversation_id: ^open} = entry.metadata[seq]
      assert 2 in peer_bodies(open)

      ack = %{"version" => "0", "delivery_seq" => seq}
      assert_reply push(back, "delivery_ack", ack), :ok
      assert DeliveryStates.get(@peer).acked_seq == seq
      refute losses?(settle(@sender_topic), open)
    end
  end

  test "a delivery whose loss reports to the recipient stays as metadata" do
    sender = peer(@sender, %{"inter_agent_reply_basis" => "v1"})
    stopping = peer(@peer)
    open = cid("open")
    accept!(stopping, @sender, open, 1)
    ack_all(sender, @sender)

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(stopping)
    freeze(tag, pid)

    failure = %{
      "new_conversation" => false,
      "kind" => "inform",
      "error" => %{"code" => "interrupted", "message" => "the peer's turn was interrupted"},
      "body" => "peer error (interrupted): the peer's turn was interrupted",
      "notice_type" => "turn_failure"
    }

    accept!(sender, @peer, open, 2, failure)
    failure_seq = ledger_entry(@peer).issued_seq
    notice = %{synthetic: true, kind: "reconnected", conversation_id: open}
    notice_seq = DeliveryStates.issue_synthetic(@peer, notice)
    thaw(pid, ref)

    entry = ledger_entry(@peer)
    assert %{notice_type: "turn_failure", sender: @sender} = entry.metadata[failure_seq]
    assert %{synthetic: true} = entry.metadata[notice_seq]
    assert entry.acked_seq < failure_seq
    refute losses?(settle(@sender_topic), open)

    # The failure notice is reported to the recipient once it is back (issue 1729).
    _back = return_peer(@peer)
    :ok = DeliveryLossDispatcher.flush()

    assert_receive %Phoenix.Socket.Broadcast{
                     topic: @peer_topic,
                     event: "envelope",
                     payload: %{
                       "agent_id" => "server",
                       "payload" => %{"conversation_id" => "server-turn-loss-" <> _}
                     }
                   },
                   TestTimeouts.out_of_band()
  end

  test "an ordinary send after a recipient-reported one retires only its own sequence" do
    sender = peer(@sender)
    stopping = peer(@peer)
    open = cid("open")
    accept!(sender, @peer, open, 1)
    ack_all(stopping, @peer)

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(stopping)
    freeze(tag, pid)

    acked = DeliveryStates.get(@peer).acked_seq
    notice = %{synthetic: true, kind: "reconnected", conversation_id: open}
    notice_seq = DeliveryStates.issue_synthetic(@peer, notice)
    accept!(sender, @peer, open, 2, %{"new_conversation" => false})
    thaw(pid, ref)

    entry = ledger_entry(@peer)
    send_seq = entry.issued_seq
    assert send_seq == notice_seq + 1
    assert %{synthetic: true} = entry.metadata[notice_seq]
    refute Map.has_key?(entry.metadata, send_seq)
    assert send_seq in entry.skipped
    assert entry.acked_seq == acked
    losses = Enum.filter(about(settle(@sender_topic), open), &match?({:loss, _}, &1))
    assert losses == [{:loss, "interrupted"}]
  end

  test "the retirement mark survives a restart of the ledger process" do
    sender = peer(@sender)
    stopping = peer(@peer)
    old = cid("old")
    fresh = cid("fresh")
    accept!(sender, @peer, old, 1)
    ack_all(stopping, @peer)

    tag = hold_on(ConversationStates, &match?({:claim_unreachable, @peer, _, _}, &1))
    {pid, ref} = begin_stop(stopping)
    freeze(tag, pid)

    assert :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, DeliveryStates)
    assert {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, DeliveryStates)
    assert AgentStates.connected?(@peer)
    accept!(sender, @peer, fresh, 1)
    assert_retired_last(@peer, fresh)
    thaw(pid, ref)

    assert about(settle(@sender_topic), fresh) == [{:loss, "interrupted"}]
  end
end
