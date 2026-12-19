defmodule KaoiroServerWeb.Issue1748ReproTest do
  @moduledoc """
  Reproduction of issue 1748: an ordinary message that the server accepts
  after the recipient's delivery generation was retired, while the
  recipient's channel process is still in `terminate/2`.

  The windows are forced with the real channel processes. A one-shot
  `:sys.install/2` debug function on a store reports the stopping channel's
  call to that store; the test then suspends that channel process alone
  (`:erlang.suspend_process/1`) and lets the store go on. The test writes no
  store state; it only orders the processes.

  - W1: the channel has retired its generation and is about to call
    `PlannedDisconnects.disconnect/1`, before the disconnect notice claim.
  - W2: the notice claim was read (`claim_unreachable`), or the notices were
    sent (`stage_return_notice`), and the process has not exited yet.

  The assertions pin what develop does today. Each test prints one
  `issue1748-observation` line. `subscribe_and_join/3` already subscribes
  the test process to the sender's wrapper topic, so the sender's notices
  arrive here once each as broadcasts.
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
    System.monotonic_time(:millisecond)
  end

  defp thaw(pid, ref, frozen_at) do
    held_ms = System.monotonic_time(:millisecond) - frozen_at
    true = :erlang.resume_process(pid)
    assert_receive {:DOWN, ^ref, :process, _, _}, TestTimeouts.out_of_band()
    held_ms
  end

  # What the stopping peer's ledger entry still holds for `seq`.
  defp stranded(id, seq) do
    entry = :sys.get_state(DeliveryStates).entries[id]

    %{
      descriptor: entry.metadata[seq],
      issued: entry.issued_seq,
      acked: entry.acked_seq,
      skipped?: seq in entry.skipped
    }
  end

  defp issue_last!(id, cid) do
    seq = DeliveryStates.get(id).issued_seq
    stranded = stranded(id, seq)
    assert %{descriptor: %{sender: @sender, conversation_id: ^cid}, skipped?: false} = stranded
    assert stranded.acked < seq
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

  # Two dispatcher ticks with a quiet wait after each: what the sender gets
  # while the stopped peer stays away.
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

  defp pending_losses(cid) do
    for loss <- DeliveryStates.pending_losses(),
        loss.descriptor[:conversation_id] == cid,
        do: {loss.seq, loss.reason}
  end

  defp return_peer(id) do
    peer(id, %{"delivery_generation" => "#{id}-back-#{System.unique_integer([:positive])}"})
  end

  defp observe(name, fields) do
    IO.puts("issue1748-observation #{name} #{inspect(fields)}")
  end

  test "W1 baseline: the disconnect notice covers a message accepted after retire" do
    sender = peer(@sender)
    stopping = peer(@peer)
    open = cid("open")
    pre = cid("pre")
    accept!(sender, @peer, open, 1)
    ack_all(stopping, @peer)
    # Left unacked, so the retirement turns it into a loss.
    accept!(sender, @peer, pre, 1)
    topic = "wrapper:" <> @sender

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(stopping)
    frozen_at = freeze(tag, pid)

    # Retired: the unacked `pre` turned into a loss.
    assert %{lost_count: 1, last_loss: %{reason: "interrupted"}} = DeliveryStates.get(@peer)
    assert AgentStates.connected?(@peer)
    accept!(sender, @peer, open, 2, %{"new_conversation" => false})
    seq = issue_last!(@peer, open)
    held_ms = thaw(pid, ref, frozen_at)

    notices = settle(topic)

    observe("w1-baseline", %{
      held_ms: held_ms,
      seq: seq,
      open: about(notices, open),
      pre: about(notices, pre),
      stranded: stranded(@peer, seq),
      pending: pending_losses(open)
    })

    assert :disconnected in about(notices, open)
    refute Enum.any?(about(notices, open), &match?({:loss, _}, &1))
    assert {:loss, "interrupted"} in about(notices, pre)
    assert stranded(@peer, seq).descriptor != nil
    assert pending_losses(open) == []
  end

  test "W1, already notified: the accepted message gets no notice and no loss" do
    sender = peer(@sender)
    first = peer(@peer)
    marked = cid("marked")
    accept!(sender, @peer, marked, 1)
    ack_all(first, @peer)
    topic = "wrapper:" <> @sender

    # An earlier disconnect notice marks `marked` for the peer.
    stop_and_wait(first)
    assert :disconnected in about(drain(topic), marked)

    second = peer(@peer, %{"delivery_generation" => "#{@peer}-second"})
    pre = cid("pre")
    accept!(sender, @peer, pre, 1)
    _return_notices = drain(topic)
    before = DeliveryStates.get(@peer)

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(second)
    frozen_at = freeze(tag, pid)

    assert DeliveryStates.get(@peer).lost_count == before.lost_count + 1
    assert AgentStates.connected?(@peer)
    accept!(sender, @peer, marked, 2, %{"new_conversation" => false})
    seq = issue_last!(@peer, marked)
    held_ms = thaw(pid, ref, frozen_at)

    notices = settle(topic)

    stranded = stranded(@peer, seq)
    pending = pending_losses(marked)

    # Positive control: only the peer's return turns it into a loss.
    _back = return_peer(@peer)
    :ok = DeliveryLossDispatcher.flush()
    after_return = drain(topic)

    observe("w1-notified", %{
      held_ms: held_ms,
      seq: seq,
      marked: about(notices, marked),
      pre: about(notices, pre),
      stranded: stranded,
      pending: pending,
      marked_after_return: about(after_return, marked)
    })

    assert about(notices, marked) == []
    assert :disconnected in about(notices, pre)
    assert {:loss, "interrupted"} in about(notices, pre)
    assert stranded.descriptor != nil
    assert pending == []
    assert {:loss, "interrupted"} in about(after_return, marked)
  end

  test "W1, notice cap: a conversation past the cap gets no notice and no loss" do
    sender = peer(@sender)
    stopping = peer(@peer)
    cids = for index <- 1..51, do: cid("cap#{index}")
    for cid <- cids, do: accept!(sender, @peer, cid, 1)
    ack_all(stopping, @peer)
    topic = "wrapper:" <> @sender

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(stopping)
    frozen_at = freeze(tag, pid)

    base = DeliveryStates.get(@peer).issued_seq

    refs =
      for cid <- cids, do: send_ia(sender, @peer, cid, 2, %{"new_conversation" => false})

    for ref <- refs, do: assert_reply(ref, :ok)
    assert DeliveryStates.get(@peer).issued_seq == base + 51
    held_ms = thaw(pid, ref, frozen_at)

    notices = settle(topic)
    silent = Enum.filter(cids, &(about(notices, &1) == []))
    seqs = for {cid, index} <- Enum.with_index(cids, 1), cid in silent, do: base + index

    observe("w1-cap", %{
      held_ms: held_ms,
      notified: Enum.count(cids, &(:disconnected in about(notices, &1))),
      silent: length(silent),
      silent_stranded: Enum.map(seqs, &(stranded(@peer, &1).descriptor != nil)),
      silent_pending: Enum.flat_map(silent, &pending_losses/1)
    })

    assert length(silent) >= 1
    assert Enum.all?(seqs, &(stranded(@peer, &1).descriptor != nil))
    assert Enum.flat_map(silent, &pending_losses/1) == []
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

  test "W1, finished work: a new message clears waits_ended, so the notice covers it" do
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
    topic = "wrapper:" <> @sender

    tag = hold_on(PlannedDisconnects, &match?({:disconnect, @peer}, &1))
    {pid, ref} = begin_stop(assignee)
    frozen_at = freeze(tag, pid)

    send_work(director, @peer, nil, %{"conversation_id" => quiet, "turn_number" => 2})
    seq = issue_last!(@peer, quiet)
    waits_after_send = waits_ended?(quiet)

    # The same conversation with the finished work named: observed, not pinned.
    {explicit_ref, _} =
      work_message(director, @peer, work, %{"conversation_id" => quiet, "turn_number" => 3})

    assert_receive %Phoenix.Socket.Reply{ref: ^explicit_ref, status: status, payload: reply},
                   TestTimeouts.durable_reply()

    held_ms = thaw(pid, ref, frozen_at)
    notices = settle(topic)

    observe("w1-finished-work", %{
      held_ms: held_ms,
      seq: seq,
      waits_after_send: waits_after_send,
      explicit_work: {status, reply},
      quiet: about(notices, quiet),
      pending: pending_losses(quiet)
    })

    assert waits_after_send == false
    assert :disconnected in about(notices, quiet)
  end

  test "W2: a new conversation opened after the notice claim gets no notice and no loss" do
    sender = peer(@sender)
    stopping = peer(@peer)
    old = cid("old")
    fresh = cid("fresh")
    accept!(sender, @peer, old, 1)
    ack_all(stopping, @peer)
    topic = "wrapper:" <> @sender

    tag = hold_on(ConversationStates, &match?({:claim_unreachable, @peer, _, _}, &1))
    {pid, ref} = begin_stop(stopping)
    frozen_at = freeze(tag, pid)

    assert AgentStates.connected?(@peer)
    accept!(sender, @peer, fresh, 1)
    seq = issue_last!(@peer, fresh)
    held_ms = thaw(pid, ref, frozen_at)

    notices = settle(topic)
    stranded = stranded(@peer, seq)
    pending = pending_losses(fresh)

    _back = return_peer(@peer)
    :ok = DeliveryLossDispatcher.flush()
    after_return = drain(topic)

    observe("w2-new-conversation", %{
      held_ms: held_ms,
      seq: seq,
      old: about(notices, old),
      fresh: about(notices, fresh),
      stranded: stranded,
      pending: pending,
      fresh_after_return: about(after_return, fresh)
    })

    assert :disconnected in about(notices, old)
    assert about(notices, fresh) == []
    assert stranded.descriptor != nil
    assert pending == []
    assert {:loss, "interrupted"} in about(after_return, fresh)
  end

  test "W2: a message accepted after the notice was sent gets nothing after it" do
    sender = peer(@sender)
    stopping = peer(@peer)
    open = cid("open")
    accept!(sender, @peer, open, 1)
    ack_all(stopping, @peer)
    topic = "wrapper:" <> @sender

    tag = hold_on(AgentStates, &match?({:stage_return_notice, @peer, _, _, _}, &1))
    {pid, ref} = begin_stop(stopping)
    frozen_at = freeze(tag, pid)

    # The held process waits on a call, so wait for this notice alone rather
    # than for a quiet period.
    assert_receive %Phoenix.Socket.Broadcast{
                     topic: ^topic,
                     event: "envelope",
                     payload: %{
                       "agent_id" => "server",
                       "payload" => %{"conversation_id" => ^open} = notice
                     }
                   },
                   TestTimeouts.out_of_band()

    earlier = [notice]
    assert :disconnected in about(earlier, open)
    assert AgentStates.connected?(@peer)
    accept!(sender, @peer, open, 2, %{"new_conversation" => false})
    seq = issue_last!(@peer, open)
    held_ms = thaw(pid, ref, frozen_at)

    later = settle(topic)

    observe("w2-after-notice", %{
      held_ms: held_ms,
      seq: seq,
      before_accept: about(earlier, open),
      after_accept: about(later, open),
      stranded: stranded(@peer, seq),
      pending: pending_losses(open)
    })

    assert about(later, open) == []
    assert stranded(@peer, seq).descriptor != nil
    assert pending_losses(open) == []
  end
end
