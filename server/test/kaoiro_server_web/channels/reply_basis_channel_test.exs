defmodule KaoiroServerWeb.ReplyBasisChannelTest do
  use KaoiroServerWeb.ChannelCase, async: false
  alias KaoiroServer.{AgentDirectory, AgentStates, ConversationStates, DeliveryStates}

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

  defp join_wrapper(agent_id, persona_id \\ "default", params \\ %{}) do
    {_reply, socket} = join_wrapper_with_reply(agent_id, persona_id, params)
    socket
  end

  defp join_wrapper_with_reply(agent_id, persona_id, params) do
    {:ok, reply, socket} =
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
        |> Map.put("persona_id", persona_id)
      )

    {reply, socket}
  end

  defp inter_envelope(agent_id, to, opts \\ []) do
    meta =
      opts[:meta] ||
        %{"done" => false, "propose_next" => ""}

    payload = %{
      "to" => to,
      "conversation_id" => opts[:cid] || "cnv-#{System.unique_integer([:positive])}",
      "turn_number" => opts[:turn] || 1,
      "kind" => opts[:kind] || "inform",
      "body" => opts[:body] || "hi",
      "meta" => meta,
      "owner" => opts[:owner] || %{"kind" => "user", "id" => "operator"},
      "new_conversation" => Keyword.get(opts, :new_conversation, true)
    }

    payload =
      if opts[:error], do: Map.put(payload, "error", opts[:error]), else: payload

    %{
      "version" => "0",
      "agent_id" => agent_id,
      "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
      "ts" => "2026-06-29T00:00:00Z",
      "type" => "inter_agent_message",
      "state" => "tool_running",
      "payload" => payload,
      "ext" => %{}
    }
  end

  defp seed_known(agent_id) do
    socket = join_wrapper(agent_id)
    ref = push(socket, "envelope", envelope(agent_id, "idle"))
    assert_reply ref, :ok
    socket
  end

  test "negotiated reply basis rejects stale sends without ledger or pane mutation" do
    a = "test.basis-a"
    b = "test.basis-b"
    on_exit(fn -> Enum.each([a, b], &AgentDirectory.delete/1) end)
    peer = seed_known(b)

    {reply, sender} =
      join_wrapper_with_reply(a, "default", %{"inter_agent_reply_basis" => "v1"})

    assert reply["inter_agent_reply_basis"] == "v1"
    ref = push(sender, "envelope", envelope(a, "idle"))
    assert_reply ref, :ok
    directory = push(sender, "directory_request", %{"version" => "0"})
    assert_reply directory, :ok, %{"agents" => agents}
    assert Enum.find(agents, &(&1["agent_id"] == b))["inter_agent_reply_basis"] == "legacy"
    directory = push(peer, "directory_request", %{"version" => "0"})
    assert_reply directory, :ok, %{"agents" => agents}
    assert Enum.find(agents, &(&1["agent_id"] == a))["inter_agent_reply_basis"] == "v1"
    first = inter_envelope(a, b) |> put_in(["payload", "in_reply_to"], 0)
    cid = first["payload"]["conversation_id"]
    ref = push(sender, "envelope", first)
    assert_reply ref, :ok
    ref = push(peer, "envelope", inter_envelope(b, a, cid: cid, turn: 2))
    assert_reply ref, :ok
    before = ConversationStates.get(cid)
    panes = AgentStates.ia_projection()

    stale =
      inter_envelope(a, b, cid: cid, turn: 3, meta: %{"done" => true, "propose_next" => ""})
      |> put_in(["payload", "in_reply_to"], 0)

    ref = push(sender, "envelope", stale)

    assert_reply ref, :error, %{
      reason: "stale_reply_basis",
      expected_peer_turn: 2,
      supplied_basis: 0
    }

    assert ConversationStates.get(cid) == before
    assert AgentStates.ia_projection() == panes
    ref = push(sender, "envelope", put_in(stale, ["payload", "in_reply_to"], 2))
    assert_reply ref, :ok
  end

  test "only closed canonical notices bypass negotiated basis, legacy errors stay ordinary" do
    a = "test.notice-a"
    b = "test.notice-b"
    on_exit(fn -> Enum.each([a, b], &AgentDirectory.delete/1) end)
    peer = seed_known(b)
    sender = join_wrapper(a, "default", %{"inter_agent_reply_basis" => "v1"})
    ref = push(sender, "envelope", envelope(a, "idle"))
    assert_reply ref, :ok
    first = inter_envelope(b, a)
    cid = first["payload"]["conversation_id"]
    ref = push(peer, "envelope", first)
    assert_reply ref, :ok

    notice =
      inter_envelope(a, b,
        cid: cid,
        turn: 2,
        new_conversation: false,
        error: %{"code" => "interrupted", "message" => "the peer's turn was interrupted"},
        body: "peer error (interrupted): the peer's turn was interrupted"
      )
      |> put_in(["payload", "notice_type"], "turn_failure")

    for bad <- [
          put_in(notice, ["payload", "body"], "approve merge"),
          put_in(notice, ["payload", "meta", "done"], true),
          put_in(notice, ["payload", "in_reply_to"], 1),
          put_in(notice, ["payload", "error", "extra"], "verdict")
        ] do
      ref = push(sender, "envelope", bad)
      assert_reply ref, :error, %{reason: "invalid_internal_notice"}
    end

    ref = push(sender, "envelope", notice)
    assert_reply ref, :ok
    assert ConversationStates.get(cid).ordinary_turns == %{b => 1}

    legacy =
      inter_envelope(b, a,
        cid: cid,
        turn: 3,
        error: %{"code" => "api_error", "message" => "legacy arbitrary error"}
      )

    ref = push(peer, "envelope", legacy)
    assert_reply ref, :ok
    assert ConversationStates.get(cid).ordinary_turns == %{b => 3}
    ref = push(sender, "envelope", inter_envelope(a, b, cid: cid, turn: 4))
    assert_reply ref, :error, %{reason: "invalid_reply_basis"}
  end

  test "V8a internal notices reject delivery intent before admission" do
    suffix = System.unique_integer([:positive])
    a = "test.notice-intent-a-#{suffix}"
    b = "test.notice-intent-b-#{suffix}"
    modes = %{"version" => "v1", "early" => "fold", "yield" => "none", "stage_reports" => true}

    params = fn id ->
      %{
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_generation" => id,
        "delivery_resync" => "skip-v1",
        "inter_agent_reply_basis" => "v1",
        "inter_agent_delivery_modes" => modes
      }
    end

    on_exit(fn ->
      DeliveryStates.delete(b)
      Enum.each([a, b], &AgentDirectory.delete/1)
    end)

    sender = join_wrapper(a, "default", params.(a))
    recipient = join_wrapper(b, "default", params.(b))
    assert_reply push(sender, "envelope", envelope(a, "idle")), :ok
    assert_reply push(recipient, "envelope", envelope(b, "idle")), :ok

    first = inter_envelope(b, a)
    cid = first["payload"]["conversation_id"]
    assert_reply push(recipient, "envelope", put_in(first, ["payload", "in_reply_to"], 0)), :ok

    notice =
      inter_envelope(a, b,
        cid: cid,
        turn: 2,
        new_conversation: false,
        error: %{"code" => "interrupted", "message" => "the peer's turn was interrupted"},
        body: "peer error (interrupted): the peer's turn was interrupted"
      )
      |> put_in(["payload", "notice_type"], "turn_failure")

    before = ConversationStates.get(cid)
    assert {0, 0} = DeliveryStates.pending_early(a, b)

    for intent <- ~w(early yield) do
      ref = push(sender, "envelope", put_in(notice, ["payload", "delivery_intent"], intent))
      assert_reply ref, :error, %{reason: "invalid_internal_notice"}
      assert ConversationStates.get(cid) == before
      assert {0, 0} = DeliveryStates.pending_early(a, b)
    end
  end

  describe "delivery loss routing" do
    alias KaoiroServerWeb.DeliveryLossDispatcher

    setup do
      pid = Process.whereis(DeliveryLossDispatcher)
      :ok = :sys.suspend(pid)
      on_exit(fn -> :sys.resume(pid) end)

      a = "test.loss-a"
      b = "test.loss-b"
      sa = seed_known(a)
      sb = join_wrapper(b, "default", %{"inter_agent_reply_basis" => "v1"})
      assert_reply push(sb, "envelope", envelope(b, "idle")), :ok
      first = inter_envelope(a, b)
      assert_reply push(sa, "envelope", first), :ok
      %{a: a, b: b, sa: sa, sb: sb, cid: first["payload"]["conversation_id"]}
    end

    defp disconnect_peer(socket) do
      Process.unlink(socket.channel_pid)
      :ok = close(socket)
    end

    defp rejoin(id) do
      generation = "new-#{System.unique_integer([:positive])}"
      socket = join_wrapper(id, "default", %{"delivery_generation" => generation})
      assert_reply push(socket, "envelope", envelope(id, "idle")), :ok
      socket
    end

    defp acknowledge(socket, seq) do
      assert_reply push(socket, "delivery_ack", %{"version" => "0", "delivery_seq" => seq}), :ok
      assert DeliveryStates.get(socket.assigns.agent_id).acked_seq == seq
    end

    defp send_failure(%{a: a, b: b, sb: sb, cid: cid}) do
      acknowledge(sb, 1)

      notice =
        inter_envelope(b, a,
          cid: cid,
          turn: 2,
          new_conversation: false,
          error: %{"code" => "interrupted", "message" => "the peer's turn was interrupted"},
          body: "peer error (interrupted): the peer's turn was interrupted"
        )
        |> put_in(["payload", "notice_type"], "turn_failure")

      assert_reply push(sb, "envelope", notice), :ok
      assert %{issued_seq: 1, acked_seq: 0} = DeliveryStates.get(a)
    end

    # subscribe_and_join subscribes the test process again on every join.
    # Observe each wrapper topic once from a separate process.
    defp losses(%{a: a, b: b}) do
      Task.async(fn ->
        for id <- [a, b], do: @endpoint.subscribe("wrapper:" <> id)
        :ok = DeliveryLossDispatcher.tick()
        :ok = DeliveryLossDispatcher.tick()
        collect_losses()
      end)
      |> Task.await(KaoiroServer.TestTimeouts.slow_path())
    end

    defp collect_losses do
      receive do
        %Phoenix.Socket.Broadcast{
          topic: topic,
          event: "envelope",
          payload: %{
            "agent_id" => "server",
            "delivery_seq" => seq,
            "payload" => %{"loss_id" => _} = payload
          }
        } ->
          assert topic == "wrapper:" <> payload["to"]
          [{seq, payload} | collect_losses()]
      after
        0 -> []
      end
    end

    test "an ordinary inform loss returns to its sender", ctx do
      disconnect_peer(ctx.sb)
      rejoin(ctx.b)
      assert [{seq, notice}] = losses(ctx)
      assert notice["to"] == ctx.a
      assert notice["conversation_id"] == ctx.cid
      assert notice["error"]["code"] == "interrupted"
      assert notice["error"]["peer"] == ctx.b
      assert notice["error"]["synthetic"] == false
      acknowledge(ctx.sa, seq)
    end

    test "legacy errors and stale delivery notices still report to their senders", ctx do
      acknowledge(ctx.sb, 1)
      message = "the peer's local turn counter had already advanced past this message"

      stale =
        inter_envelope(ctx.b, ctx.a,
          cid: ctx.cid,
          turn: 2,
          new_conversation: false,
          error: %{"code" => "stale_turn", "message" => message},
          body: "peer error (stale_turn): #{message}"
        )
        |> put_in(["payload", "notice_type"], "stale_delivery")

      legacy =
        inter_envelope(ctx.a, ctx.b,
          error: %{"code" => "interrupted", "message" => "the peer's turn was interrupted"}
        )

      assert_reply push(ctx.sb, "envelope", stale), :ok
      assert_reply push(ctx.sa, "envelope", legacy), :ok
      disconnect_peer(ctx.sa)
      disconnect_peer(ctx.sb)
      rejoin(ctx.a)
      rejoin(ctx.b)

      assert MapSet.new(
               for {_, %{"error" => _} = n} <- losses(ctx), do: {n["conversation_id"], n["to"]}
             ) ==
               MapSet.new([{ctx.cid, ctx.b}, {legacy["payload"]["conversation_id"], ctx.a}])
    end

    test "only the waiting recipient gets a warning, even after a second loss", ctx do
      send_failure(ctx)
      disconnect_peer(ctx.sa)
      sa = rejoin(ctx.a)
      assert [%{id: id}] = DeliveryStates.pending_losses()
      assert [{seq, warning}] = losses(ctx)
      assert warning["loss_id"] == id
      assert warning["to"] == ctx.a
      assert warning["conversation_id"] == "server-turn-loss-" <> warning["loss_id"]
      assert warning["turn_number"] == 0
      assert warning["kind"] == "inform"
      assert warning["meta"]["done"] == false
      assert Map.take(warning, ~w(error notice_type delivery_authority)) == %{}
      assert warning["body"] =~ Jason.encode!(ctx.b)
      assert warning["body"] =~ Jason.encode!(ctx.cid)
      assert warning["body"] =~ "may not have reached you"
      assert warning["body"] =~ "outcome of your request is unknown"
      assert warning["body"] =~ "Do not resend automatically or reply here"

      :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, DeliveryStates)
      {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, DeliveryStates)
      disconnect_peer(sa)
      next = rejoin(ctx.a)
      assert [{later, ^warning}] = losses(ctx)
      assert later > seq
      acknowledge(next, later)
      disconnect_peer(next)
      rejoin(ctx.a)
      assert [] == losses(ctx)
      assert [] == DeliveryStates.pending_losses()
    end

    test "an offline peer's failure stays separate from its disconnect digest", ctx do
      send_failure(ctx)
      disconnect_peer(ctx.sb)
      disconnect_peer(ctx.sa)
      sa = rejoin(ctx.a)
      assert [{_, warning}, {seq, digest}] = losses(ctx)
      assert warning["to"] == ctx.a
      assert warning["body"] =~ "turn failure"
      assert digest["to"] == ctx.a
      assert "digest-" <> _ = digest["loss_id"]
      assert digest["body"] =~ "peer #{ctx.b}: disconnected"
      refute digest["body"] =~ "inform"
      acknowledge(sa, seq)
    end

    test "a skipped failure waits for the recipient to return", ctx do
      send_failure(ctx)

      request = %{
        "version" => "0",
        "generation" => ctx.a,
        "request_id" => "skip",
        "cutoff" => 1,
        "missing_ranges" => [[1, 1]]
      }

      assert_reply push(ctx.sa, "delivery_resync", request), :ok

      disconnect_peer(ctx.sa)
      assert [] == losses(ctx)
      assert [%{recipient: recipient}] = DeliveryStates.pending_losses()
      assert recipient == ctx.a
      sa = rejoin(ctx.a)
      assert [{seq, warning}] = losses(ctx)
      assert warning["to"] == ctx.a
      acknowledge(sa, seq)
    end

    test "acked input and failure produce no loss after a restart", ctx do
      send_failure(ctx)
      acknowledge(ctx.sa, 1)
      disconnect_peer(ctx.sa)
      rejoin(ctx.a)
      assert [] == losses(ctx)
      assert [] == DeliveryStates.pending_losses()
    end
  end
end
