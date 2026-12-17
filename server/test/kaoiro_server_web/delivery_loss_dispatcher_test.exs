defmodule KaoiroServerWeb.DeliveryLossDispatcherTest do
  use KaoiroServerWeb.ChannelCase, async: false

  import ExUnit.CaptureLog

  alias KaoiroServer.{
    AgentStates,
    ConversationStates,
    DeliveryStates,
    IngressOrder
  }

  alias KaoiroServer.TestTimeouts
  alias KaoiroServerWeb.DeliveryLossDispatcher

  @supervisor KaoiroServer.Supervisor

  defp envelope(agent_id, state) do
    %{
      "version" => "0",
      "agent_id" => agent_id,
      "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
      "ts" => "2026-06-11T00:00:00Z",
      "type" => "state_change",
      "state" => state,
      "payload" => %{},
      "ext" => %{}
    }
  end

  defp join_wrapper(agent_id, params \\ %{}) do
    {:ok, _reply, socket} =
      KaoiroServerWeb.WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(
        KaoiroServerWeb.WrapperChannel,
        "wrapper:" <> agent_id,
        Map.merge(
          %{
            "inter_agent_delivery_ack" => "dispatch-v1",
            "delivery_resync" => "skip-v1",
            "delivery_generation" => agent_id
          },
          params
        )
        |> Map.put("persona_id", "default")
      )

    socket
  end

  defp seed_known(agent_id) do
    socket = join_wrapper(agent_id)
    assert_reply push(socket, "envelope", envelope(agent_id, "idle")), :ok
    socket
  end

  # A resync recipient holding one real loss intent: a peer's synthetic
  # `disconnected` notice (seq 1) retired by the recipient's resync. The
  # dispatcher's next tick sends the recipient a generic loss notice.
  defp recipient_with_loss(to_id) do
    on_exit(fn -> DeliveryStates.delete(to_id) end)

    recipient =
      join_wrapper(to_id, %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_generation" => "generation",
        "delivery_resync" => "skip-v1"
      })

    assert_reply push(recipient, "envelope", envelope(to_id, "idle")), :ok
    subject = to_id <> "-peer"
    subject_socket = seed_known(subject)
    cid = "loss-#{System.unique_integer([:positive])}"
    assert :ok = ConversationStates.record_message(cid, subject, to_id, "hello", 1, false, true)
    Process.unlink(subject_socket.channel_pid)
    :ok = close(subject_socket)
    assert %{issued_seq: 1} = DeliveryStates.get(to_id)
    seed_known(subject)
    @endpoint.subscribe("wrapper:" <> to_id)

    request = %{
      "version" => "0",
      "generation" => "generation",
      "request_id" => "loss-1",
      "cutoff" => 1,
      "missing_ranges" => [[1, 1]]
    }

    assert_reply push(recipient, "delivery_resync", request), :ok
    assert pending?(to_id)
    recipient
  end

  defp pending?(to_id),
    do: Enum.any?(DeliveryStates.pending_losses(), &(&1.recipient == to_id))

  defp assert_recovery_broadcast(to_id, budget) do
    topic = "wrapper:" <> to_id

    assert_receive %Phoenix.Socket.Broadcast{
                     topic: ^topic,
                     event: "envelope",
                     payload: %{"payload" => %{"loss_id" => _}}
                   },
                   budget
  end

  defp assert_recovery_notice(to_id) do
    assert_recovery_broadcast(to_id, TestTimeouts.out_of_band())
    refute pending?(to_id)
  end

  defp dispatcher do
    pid = Process.whereis(DeliveryLossDispatcher)
    assert is_pid(pid)
    pid
  end

  defp stop_store(store) do
    assert :ok = Supervisor.terminate_child(@supervisor, store)
  end

  defp start_store(store) do
    assert {:ok, _pid} = Supervisor.restart_child(@supervisor, store)
  end

  describe "a tick that finds a store restarting" do
    test "flush skips while DeliveryStates is absent and delivers once it is back" do
      to_id = "test.dispatcher-ledger-absent"
      _recipient = recipient_with_loss(to_id)
      pid = dispatcher()
      ref = Process.monitor(pid)

      stop_store(DeliveryStates)
      assert {:skipped, DeliveryStates} = DeliveryLossDispatcher.flush()
      refute_receive {:DOWN, ^ref, :process, ^pid, _}, 100
      assert Process.whereis(DeliveryLossDispatcher) == pid

      start_store(DeliveryStates)
      assert pending?(to_id)
      assert :ok = DeliveryLossDispatcher.flush()
      assert_recovery_notice(to_id)
    end

    test "the dispatcher's own timer skips while AgentStates is absent and the re-armed tick delivers" do
      to_id = "test.dispatcher-agents-absent"
      recipient = recipient_with_loss(to_id)
      pid = dispatcher()
      ref = Process.monitor(pid)

      stop_store(AgentStates)
      # Observe the pending timer's own `:flush` landing on the absent store.
      # No manual flush is sent in this test, so the second `:flush` below can
      # only come from the timer the skipped tick re-armed.
      :erlang.trace(pid, true, [:receive])
      on_exit(fn -> if Process.alive?(pid), do: :erlang.trace(pid, false, [:receive]) end)
      # The dispatcher re-arms its timer every second, so a tick is at most
      # one period away; twice that leaves room for scheduling.
      assert_receive {:trace, ^pid, :receive, :flush}, 2 * TestTimeouts.slow_path()
      # The tick finished before this call is served.
      :sys.get_state(pid)
      assert pending?(to_id)
      refute_receive {:DOWN, ^ref, :process, ^pid, _}, 0
      assert Process.whereis(DeliveryLossDispatcher) == pid

      start_store(AgentStates)
      assert_reply push(recipient, "envelope", envelope(to_id, "idle")), :ok
      assert_receive {:trace, ^pid, :receive, :flush}, 2 * TestTimeouts.slow_path()
      # A re-armed tick that ran before the re-seed delivers nothing, so sync
      # on the broadcast rather than on a particular tick: the notice is
      # broadcast before the loss is completed, and the barrier call is
      # served only after that tick finished.
      assert_recovery_broadcast(to_id, 2 * TestTimeouts.slow_path())
      :sys.get_state(pid)
      refute pending?(to_id)
    end

    test "flush skips while IngressOrder is absent and delivers once it is back" do
      to_id = "test.dispatcher-ingress-absent"
      _recipient = recipient_with_loss(to_id)
      pid = dispatcher()
      ref = Process.monitor(pid)

      stop_store(IngressOrder)
      assert {:skipped, IngressOrder} = DeliveryLossDispatcher.flush()
      refute_receive {:DOWN, ^ref, :process, ^pid, _}, 100
      assert pending?(to_id)

      start_store(IngressOrder)
      assert :ok = DeliveryLossDispatcher.flush()
      assert_recovery_notice(to_id)
    end
  end

  describe "tolerate_store_restart/1" do
    test "skips the noproc of each listed store's real call while it is absent" do
      # One real public call per store the tick makes, in the order the tick
      # reaches them. Each store is stopped on its own so the skipped name is
      # that store and nothing else is absent.
      calls = [
        {DeliveryStates, fn -> DeliveryStates.pending_losses() end},
        {AgentStates, fn -> AgentStates.connected?("x") end},
        {ConversationStates, fn -> ConversationStates.get("x") end},
        {IngressOrder, fn -> IngressOrder.allocate() end}
      ]

      for {store, call} <- calls do
        stop_store(store)

        # Restart in `after` so a failed assertion does not leave the store
        # down for the tests that run after this one.
        try do
          assert {:noproc, {GenServer, :call, [^store, _request, 5000]}} = catch_exit(call.())
          assert {:skipped, ^store} = DeliveryLossDispatcher.tolerate_store_restart(call)
        after
          start_store(store)
        end
      end
    end

    test "propagates a noproc call to a name outside the list unchanged" do
      assert {:noproc, {GenServer, :call, [:kohaku_no_such_name, :x, 5000]}} =
               catch_exit(
                 DeliveryLossDispatcher.tolerate_store_restart(fn ->
                   GenServer.call(:kohaku_no_such_name, :x)
                 end)
               )
    end

    test "propagates a non-call exit and an exception unchanged" do
      assert :boom =
               catch_exit(DeliveryLossDispatcher.tolerate_store_restart(fn -> exit(:boom) end))

      assert_raise ArgumentError, fn ->
        DeliveryLossDispatcher.tolerate_store_restart(fn -> raise ArgumentError end)
      end
    end

    test "a store call timeout still terminates the dispatcher" do
      to_id = "test.dispatcher-agents-timeout"
      _recipient = recipient_with_loss(to_id)
      pid = dispatcher()
      ref = Process.monitor(pid)

      :ok = :sys.suspend(AgentStates)
      on_exit(fn -> if Process.whereis(AgentStates), do: :sys.resume(AgentStates) end)

      # A longer outer timeout than the inner 5 s call, so the dispatcher's own
      # exit is what reaches the caller.
      capture_log(fn ->
        assert {{:timeout, {GenServer, :call, [AgentStates, {:connected?, ^to_id}, 5000]}}, _} =
                 catch_exit(GenServer.call(DeliveryLossDispatcher, :flush, 8_000))

        assert_receive {:DOWN, ^ref, :process, ^pid,
                        {:timeout, {GenServer, :call, [AgentStates, {:connected?, ^to_id}, 5000]}}},
                       TestTimeouts.out_of_band()
      end)

      :ok = :sys.resume(AgentStates)

      KaoiroServer.StatusLinesFixture.eventually(fn ->
        is_pid(Process.whereis(DeliveryLossDispatcher))
      end)

      assert Process.whereis(DeliveryLossDispatcher) != pid
    end
  end

  describe "digest notice body (issue 1725)" do
    test "the largest allowed item keeps the body within 8 KiB" do
      page = %{
        items: [
          %{
            "kind" => "disconnected",
            "subject" => String.duplicate("s", 100),
            "conversation_id" => String.duplicate("c", 5900)
          }
        ],
        unreadable: 1
      }

      body = DeliveryLossDispatcher.digest_body(page)

      assert byte_size(body) <= 8192
      assert body =~ "1 notice(s) could not be read"
    end

    test "a notice without a known subject says unknown and keeps its conversation id" do
      page = %{
        items: [%{"kind" => "reconnecting", "subject" => nil, "conversation_id" => "cid-x"}],
        unreadable: 0
      }

      body = DeliveryLossDispatcher.digest_body(page)

      assert body =~
               "- peer unknown: planned restart in progress (conversation cid-x)"

      refute body =~ "could not be read"
    end
  end

  describe "digest pages per tick (issue 1725)" do
    test "a tick sends at most four recipients a digest page; the rest wait for the next tick" do
      ids = for n <- 1..5, do: "digest-cap-#{n}-#{System.unique_integer([:positive])}"

      for id <- ids do
        on_exit(fn -> DeliveryStates.delete(id) end)
        _socket = seed_known(id)
        {_, _} = DeliveryStates.bind_resync(id, "old", self())

        assert is_integer(
                 DeliveryStates.issue_synthetic(id, %{
                   synthetic: true,
                   kind: "disconnected",
                   subject: "peer-" <> id,
                   conversation_id: "cid-" <> id
                 })
               )
      end

      for id <- ids do
        {_, _} = DeliveryStates.bind_resync(id, "new", self())
        @endpoint.subscribe("wrapper:" <> id)
      end

      # Suspend the periodic tick so only the direct calls below deliver.
      pid = Process.whereis(DeliveryLossDispatcher)
      :ok = :sys.suspend(pid)

      try do
        assert 4 = DeliveryLossDispatcher.deliver_digests(ids)

        for id <- Enum.take(ids, 4),
            do: assert_recovery_broadcast(id, TestTimeouts.out_of_band())

        last_topic = "wrapper:" <> List.last(ids)
        refute_receive %Phoenix.Socket.Broadcast{topic: ^last_topic, event: "envelope"}, 0

        assert 1 = DeliveryLossDispatcher.deliver_digests([List.last(ids)])
        assert_recovery_broadcast(List.last(ids), TestTimeouts.out_of_band())
      after
        :ok = :sys.resume(pid)
      end
    end
  end

  # A connected recipient with one loss of an old generation, rebound to a new
  # one: its digest row waits for the next pass (issue 1725).
  defp digest_ready(id) do
    on_exit(fn -> DeliveryStates.delete(id) end)
    _socket = seed_known(id)
    {_, _} = DeliveryStates.bind_resync(id, "old", self())

    assert is_integer(
             DeliveryStates.issue_synthetic(id, %{
               synthetic: true,
               kind: "disconnected",
               subject: "peer-" <> id,
               conversation_id: "cid-" <> id
             })
           )

    {_, _} = DeliveryStates.bind_resync(id, "new", self())
    @endpoint.subscribe("wrapper:" <> id)
    id
  end

  # Runs `fun` with the periodic tick suspended, so that only the tick the test
  # calls explicitly can deliver (issue 1725, review round 3). The tick is
  # resumed even when `fun` fails.
  defp suspending_tick(fun) do
    pid = Process.whereis(DeliveryLossDispatcher)
    :ok = :sys.suspend(pid)

    try do
      fun.()
    after
      :ok = :sys.resume(pid)
    end
  end

  describe "digest slots and ordering (issue 1725)" do
    test "a call that finds nothing to send still takes one of the four slots" do
      [r1, r3, r4, r5] =
        for n <- [1, 3, 4, 5], do: digest_ready("slot-#{n}-#{System.unique_integer([:positive])}")

      none = "slot-none-#{System.unique_integer([:positive])}"
      on_exit(fn -> DeliveryStates.delete(none) end)
      _socket = seed_known(none)

      pid = Process.whereis(DeliveryLossDispatcher)
      :ok = :sys.suspend(pid)

      try do
        assert 3 = DeliveryLossDispatcher.deliver_digests([r1, none, r3, r4, r5])

        for id <- [r1, r3, r4], do: assert_recovery_broadcast(id, TestTimeouts.out_of_band())

        last_topic = "wrapper:" <> r5
        refute_receive %Phoenix.Socket.Broadcast{topic: ^last_topic, event: "envelope"}, 0

        assert 1 = DeliveryLossDispatcher.deliver_digests([r5])
        assert_recovery_broadcast(r5, TestTimeouts.out_of_band())
      after
        :ok = :sys.resume(pid)
      end
    end

    test "a recipient that joins a new generation after the plan gets no individual notice that tick" do
      to_id = "m1-#{System.unique_integer([:positive])}"
      topic = "wrapper:" <> to_id

      suspending_tick(fn ->
        recipient = recipient_with_loss(to_id)

        :ok =
          DeliveryLossDispatcher.tick(fn ->
            Process.unlink(recipient.channel_pid)
            :ok = close(recipient)
            next = join_wrapper(to_id, %{"delivery_generation" => "generation-2"})
            assert_reply push(next, "envelope", envelope(to_id, "idle")), :ok
          end)

        refute_receive %Phoenix.Socket.Broadcast{
                         topic: ^topic,
                         event: "envelope",
                         payload: %{"payload" => %{"error" => %{"code" => "delivery_lost"}}}
                       },
                       0
      end)

      assert :ok = DeliveryLossDispatcher.flush()

      assert_receive %Phoenix.Socket.Broadcast{
                       topic: ^topic,
                       event: "envelope",
                       payload: %{"payload" => %{"loss_id" => _, "body" => body}}
                     },
                     TestTimeouts.out_of_band()

      assert body =~ "peer #{to_id}-peer: disconnected"
    end

    test "a digest survives a restart of the ledger on a live channel and is acknowledged after it" do
      suspending_tick(fn ->
        id = digest_ready("m5-#{System.unique_integer([:positive])}")
        {_, token} = DeliveryStates.bind_resync(id, "new", self())
        topic = "wrapper:" <> id

        stop_store(DeliveryStates)
        start_store(DeliveryStates)

        :ok = DeliveryLossDispatcher.tick()

        assert_receive %Phoenix.Socket.Broadcast{
                         topic: ^topic,
                         event: "envelope",
                         payload: %{"delivery_seq" => seq, "payload" => %{"loss_id" => _}}
                       },
                       TestTimeouts.out_of_band()

        DeliveryStates.acknowledge(id, "new", {self(), token}, seq)
        assert %{acked_seq: ^seq} = DeliveryStates.get(id)
      end)
    end

    test "a lost digest comes back with its items and no payload error, and the live channel acks it after a ledger restart" do
      to_id = "m2-#{System.unique_integer([:positive])}"
      on_exit(fn -> DeliveryStates.delete(to_id) end)
      topic = "wrapper:" <> to_id

      socket = join_wrapper(to_id, %{"delivery_generation" => "generation"})
      assert_reply push(socket, "envelope", envelope(to_id, "idle")), :ok
      @endpoint.subscribe(topic)

      # A digest row sent on the live channel, then lost by the channel's own
      # resync, so the channel keeps the binding token that the ledger holds.
      assert is_integer(
               DeliveryStates.issue_synthetic(to_id, %{
                 synthetic: true,
                 kind: "digest",
                 conversation_id: "server-digest-m2",
                 loss_id: "digest-m2",
                 items: [
                   %{
                     "kind" => "disconnected",
                     "subject" => "peer-m2",
                     "conversation_id" => "cid-m2"
                   }
                 ],
                 unreadable: 0
               })
             )

      request = %{
        "version" => "0",
        "generation" => "generation",
        "request_id" => "m2-1",
        "cutoff" => 1,
        "missing_ranges" => [[1, 1]]
      }

      suspending_tick(fn ->
        assert_reply push(socket, "delivery_resync", request), :ok

        # The digest is lost before the restart, and nothing has been sent yet.
        assert Enum.any?(DeliveryStates.pending_losses(), &(&1.recipient == to_id))

        stop_store(DeliveryStates)
        start_store(DeliveryStates)

        :ok = DeliveryLossDispatcher.tick()

        assert_receive %Phoenix.Socket.Broadcast{
                         topic: ^topic,
                         event: "envelope",
                         payload: %{"delivery_seq" => seq, "payload" => payload}
                       },
                       TestTimeouts.out_of_band()

        assert payload["body"] =~ "cid-m2"
        refute Map.has_key?(payload, "error")

        assert_reply push(socket, "delivery_ack", %{"version" => "0", "delivery_seq" => seq}),
                     :ok

        assert %{acked_seq: ^seq} = DeliveryStates.get(to_id)
      end)
    end
  end
end
