defmodule KaoiroServerWeb.WorkSimplificationTest do
  use KaoiroServerWeb.ChannelCase, async: false
  alias KaoiroServer.{ConversationStates, DeliveryStates, TestTimeouts, WorkStore}
  alias KaoiroServerWeb.{AgentsChannel, WrapperChannel}

  @legacy ~w(holds verdicts accepted_verdicts transfers subject requires_verdict reviews checks)a
  @removed ~w(revise hold release submit verdict withdraw_verdict accept_verdict revoke_verdict transfer release_transfer)
  @operator %{"kind" => "user", "id" => "operator"}
  defp agent(id), do: %{"kind" => "agent", "id" => id}

  defp opid,
    do:
      "op_#{System.system_time(:millisecond)}_#{Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)}"

  defp cid, do: "basic-#{System.unique_integer([:positive])}"

  defp frame(id, type, payload),
    do: %{
      "version" => "0",
      "agent_id" => id,
      "persona" => %{"id" => "default", "name" => "Default", "sprite_set" => "default"},
      "ts" => DateTime.utc_now() |> DateTime.to_iso8601(),
      "state" => "idle",
      "type" => type,
      "payload" => payload,
      "ext" => %{}
    }

  defp peer(id, opts \\ %{}) do
    {:ok, _, socket} =
      KaoiroServerWeb.WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(
        WrapperChannel,
        "wrapper:" <> id,
        Map.merge(
          %{
            "persona_id" => "default",
            "work_control" => "v1",
            "inter_agent_delivery_ack" => "dispatch-v1",
            "delivery_generation" => id,
            "delivery_resync" => "skip-v1",
            "inter_agent_delivery_modes" => %{
              "version" => "v1",
              "early" => "fold",
              "yield" => "tool_boundary",
              "stage_reports" => true
            }
          },
          opts
        )
      )

    assert_reply push(socket, "envelope", frame(id, "state_change", %{})), :ok
    socket
  end

  defp operator_socket do
    previous = Application.fetch_env(:kaoiro_server, :client_tokens)
    Application.put_env(:kaoiro_server, :client_tokens, "u1-operator:operator,u1-viewer:viewer")

    on_exit(fn ->
      case previous do
        {:ok, tokens} -> Application.put_env(:kaoiro_server, :client_tokens, tokens)
        :error -> Application.delete_env(:kaoiro_server, :client_tokens)
      end
    end)

    {:ok, connected} = connect(KaoiroServerWeb.ClientSocket, %{"token" => "u1-operator"})
    {:ok, _, socket} = subscribe_and_join(connected, AgentsChannel, "agents:lobby")

    socket
  end

  defp grant(director \\ "director", assignee \\ "assignee") do
    {:ok, %{work: %{work_id: id}}} =
      WorkStore.apply(
        @operator,
        %{
          "op" => "assign",
          "operation_id" => opid(),
          "title" => "Basic work",
          "director" => agent(director),
          "assignee" => assignee,
          "requires_verdict" => true,
          "reviews" => "ignored-review"
        },
        %{operator: true}
      )

    WorkStore.all()[id]
  end

  defp nominate(director \\ "director", assignee \\ "assignee") do
    {:ok, %{work: %{work_id: id}}} =
      WorkStore.apply(
        agent(director),
        %{"op" => "assign", "operation_id" => opid(), "title" => "Nomination"},
        %{recipient: assignee, conversation_id: cid(), turn_number: 1, new_conversation?: true}
      )

    WorkStore.all()[id]
  end

  defp apply_op(actor, work, op, extra \\ %{}) do
    WorkStore.apply(
      actor,
      Map.merge(%{"op" => op, "operation_id" => opid(), "work_id" => work.work_id}, extra),
      %{operator: true}
    )
  end

  defp message(socket, from, to, work, extra \\ %{}) do
    payload =
      Map.merge(
        %{
          "to" => to,
          "conversation_id" => cid(),
          "turn_number" => 1,
          "kind" => "inform",
          "body" => "Continue",
          "owner" => @operator,
          "meta" => %{"done" => false, "propose_next" => ""},
          "new_conversation" => true
        },
        extra
      )

    payload = if work, do: Map.put(payload, "work_id", work.work_id), else: payload

    {push(socket, "envelope", frame(from, "inter_agent_message", payload)),
     payload["conversation_id"]}
  end

  @aware %{"inter_agent_reply_basis" => "v1", "work_done_waits" => "v1"}
  @done %{"done" => true, "propose_next" => ""}

  defp send_work(socket, to, work, extra \\ %{}) do
    {ref, cid} =
      message(socket, socket.assigns.agent_id, to, work, Map.put_new(extra, "in_reply_to", 0))

    assert_reply ref, :ok
    cid
  end

  defp complete_work(x, work, done \\ true) do
    send_work(x, "assignee", work, %{
      "meta" => %{@done | "done" => done},
      "work_control" => %{"op" => "complete", "operation_id" => opid(), "work_id" => work.work_id}
    })
  end

  defp confirm_work(y, final) do
    send_work(y, "director", nil, %{
      "conversation_id" => final,
      "meta" => @done,
      "turn_number" => 2,
      "in_reply_to" => 1
    })
  end

  test "bulk restore recovers the live wait alone after mutual work completion" do
    a = "director"
    b = "assignee"
    x = peer(a, @aware)
    y = peer(b, @aware)
    work = grant()
    quiet = send_work(x, b, work)
    live = send_work(x, b, nil, %{"kind" => "request"})
    final = complete_work(x, work)
    confirm_work(y, final)
    assert %{status: :closed, reason: :both_done} = ConversationStates.get(final)
    assert %{status: :open} = ConversationStates.get(quiet)

    for {socket, id} <- [{x, a}, {y, b}] do
      assert_reply push(socket, "delivery_ack", %{
                     "version" => "0",
                     "delivery_seq" => DeliveryStates.get(id).issued_seq
                   }),
                   :ok
    end

    topic = "wrapper:" <> a
    @endpoint.subscribe(topic)
    before = DeliveryStates.get(a).issued_seq

    for s <- [y, x] do
      Process.unlink(s.channel_pid)
      :ok = close(s)
    end

    assert_receive %Phoenix.Socket.Broadcast{
                     topic: ^topic,
                     event: "envelope",
                     payload: %{
                       "payload" => %{
                         "conversation_id" => ^live,
                         "error" => %{"code" => "disconnected"}
                       }
                     }
                   },
                   TestTimeouts.out_of_band()

    assert DeliveryStates.get(a).issued_seq == before + 1

    sup = KaoiroServer.Supervisor
    :ok = Supervisor.terminate_child(sup, ConversationStates)
    {:ok, _} = Supervisor.restart_child(sup, ConversationStates)
    assert is_nil(ConversationStates.get(live))

    for id <- [a, b], do: peer(id, %{"delivery_generation" => "next-" <> id})
    KaoiroServerWeb.DeliveryLossDispatcher.flush()

    # The lost live notice reaches a as one digest page (issue 1725). The page
    # names the live conversation and no other, and it is the only seq issued
    # for a after the restore.
    assert_receive %Phoenix.Socket.Broadcast{
                     topic: ^topic,
                     event: "envelope",
                     payload: %{"payload" => %{"loss_id" => _, "body" => body}}
                   },
                   TestTimeouts.out_of_band()

    assert body =~ live
    assert body =~ "disconnected"
    refute body =~ quiet
    refute body =~ final
    assert body |> String.split("\n") |> Enum.count(&String.starts_with?(&1, "- peer ")) == 1

    assert DeliveryStates.get(a).issued_seq == before + 2
  end

  test "only unchanged older links leave ordinary claims, never planned targets" do
    x = peer("director", @aware)
    y = peer("assignee", @aware)
    work = grant()
    quiet = send_work(x, "assignee", work)
    active = send_work(x, "assignee", work)
    final = complete_work(x, work)
    send_work(x, "assignee", nil, %{"conversation_id" => active, "turn_number" => 2})
    confirm_work(y, final)
    {planned, 0} = ConversationStates.unreachable_targets("director", 50)
    assert Enum.sort(planned) == Enum.sort([{quiet, ["assignee"]}, {active, ["assignee"]}])

    assert {[{^active, ["assignee"]}], 0} =
             ConversationStates.claim_unreachable_targets("director", 1)

    assert {[{^active, ["director"]}], 0} =
             ConversationStates.claim_unreachable_targets("assignee", 1)

    send_work(x, "assignee", nil, %{"conversation_id" => quiet, "turn_number" => 2})

    assert {[{^quiet, ["director"]}], 0} =
             ConversationStates.claim_unreachable_targets("assignee", 1)
  end

  for speaker <- [:director, :assignee] do
    test "an intervening message by the #{speaker} breaks consent despite mutual done" do
      x = peer("director", @aware)
      y = peer("assignee", @aware)
      work = grant()
      old = send_work(x, "assignee", work)
      final = complete_work(x, work)

      {socket, to, basis, reply_basis} =
        case unquote(speaker) do
          :director -> {x, "assignee", 0, 2}
          :assignee -> {y, "director", 1, 1}
        end

      send_work(socket, to, nil, %{
        "conversation_id" => final,
        "turn_number" => 2,
        "in_reply_to" => basis
      })

      send_work(y, "director", nil, %{
        "conversation_id" => final,
        "turn_number" => 3,
        "in_reply_to" => reply_basis,
        "meta" => @done
      })

      assert %{reason: :both_done} = ConversationStates.get(final)
      assert {[{^old, _}], 0} = ConversationStates.claim_unreachable_targets("director", 50)
    end
  end

  test "an internal notice breaks a proposal or restores an ended wait" do
    x = peer("director", @aware)
    y = peer("assignee", @aware)

    for intervening? <- [true, false] do
      work = grant()
      old = send_work(x, "assignee", work)
      final = complete_work(x, work)
      unless intervening?, do: confirm_work(y, final)
      cid = if intervening?, do: final, else: old

      assert :ok =
               ConversationStates.record_bound_message(
                 cid,
                 "assignee",
                 "director",
                 "failure",
                 2,
                 false,
                 false,
                 :notice
               )

      if intervening? do
        send_work(y, "director", nil, %{
          "conversation_id" => final,
          "turn_number" => 3,
          "in_reply_to" => 1,
          "meta" => @done
        })
      end

      assert %{reason: :both_done} = ConversationStates.get(final)
      assert {[{^old, _}], 0} = ConversationStates.claim_unreachable_targets("director", 50)
    end
  end

  test "an assignee's done before completion does not confirm the proposal" do
    x = peer("director", @aware)
    y = peer("assignee", @aware)
    work = grant()
    old = send_work(x, "assignee", work)
    final = send_work(y, "director", work, %{"meta" => @done})

    send_work(x, "assignee", work, %{
      "conversation_id" => final,
      "turn_number" => 2,
      "in_reply_to" => 1,
      "meta" => @done,
      "work_control" => %{"op" => "complete", "operation_id" => opid(), "work_id" => work.work_id}
    })

    assert %{reason: :both_done} = ConversationStates.get(final)
    assert {[{^old, _}], 0} = ConversationStates.claim_unreachable_targets("director", 50)
  end

  test "a non-mutual close cannot settle older work links" do
    x = peer("director", @aware)
    peer("assignee", @aware)
    work = grant()
    old = send_work(x, "assignee", work)
    final = complete_work(x, work)
    assert {:ok, _} = ConversationStates.close_by_operator(final)
    assert {[{^old, _}], 0} = ConversationStates.claim_unreachable_targets("director", 50)
  end

  test "the ordinary cap counts live waits and legacy speech restores eligibility" do
    x = peer("director", @aware)
    y = peer("assignee", @aware)
    work = grant()
    quiet = send_work(x, "assignee", work)
    other = send_work(x, "assignee", grant())
    confirm_work(y, complete_work(x, work))

    for _ <- 1..49 do
      :ok = ConversationStates.record_message(cid(), "director", "assignee", "?", 1, false, true)
    end

    {targets, 0} = ConversationStates.claim_unreachable_targets_with_refs("director", 50)
    assert length(targets) == 50
    assert Enum.any?(targets, fn {id, _, _} -> id == other end)
    refute Enum.any?(targets, fn {id, _, _} -> id == quiet end)
    :ok = ConversationStates.record_message(quiet, "director", "assignee", "?", 2, false, false)
    assert {[{^quiet, _}], 0} = ConversationStates.claim_unreachable_targets("director", 50)
  end

  for {name, director, assignee, done} <- [
        {"old director", Map.delete(@aware, "work_done_waits"), @aware, true},
        {"unprotected director", Map.delete(@aware, "inter_agent_reply_basis"), @aware, true},
        {"old assignee", @aware, Map.delete(@aware, "work_done_waits"), true},
        {"unprotected basis", @aware, Map.delete(@aware, "inter_agent_reply_basis"), true},
        {"completion without done", @aware, @aware, false}
      ] do
    test "keep old waits for #{name}" do
      x = peer("director", unquote(Macro.escape(director)))
      y = peer("assignee", unquote(Macro.escape(assignee)))
      work = grant()
      old = send_work(x, "assignee", work)
      final = complete_work(x, work, unquote(done))
      confirm_work(y, final)
      {targets, 0} = ConversationStates.claim_unreachable_targets("director", 50)
      assert {old, ["assignee"]} in targets
    end
  end

  defp legacy(work, extra \\ %{}) do
    values = %{
      holds: [%{hold_id: "legacy-hold", reason: "pause", set_at_revision: 2}],
      transfers: [
        %{
          transfer_id: "legacy-transfer",
          old_assignee: agent("former"),
          new_assignee: work.assignee,
          epoch: 2,
          state: "pending"
        }
      ],
      verdicts: [%{verdict_id: "legacy-verdict", state: "recorded", outcome: "approve"}],
      requires_verdict: true
    }

    updated = Map.merge(work, Map.merge(values, extra))
    :sys.replace_state(WorkStore, fn state -> put_in(state, [:works, work.work_id], updated) end)
    updated
  end

  test "complete ignores artifacts and input revisions but preserves actor and state" do
    for extra <- [%{}, %{"subject_hash" => "unused", "expected_revision" => 999}] do
      work = grant()
      assert work.reviews == nil
      assert work.requires_verdict == false

      assert {:ok, %{work: %{state: "completed", revision: 2}}} =
               apply_op(agent("director"), work, "complete", extra)
    end

    work = nominate()
    assert {:error, :work_state_conflict} = apply_op(agent("director"), work, "complete")
    assert {:error, :work_not_authorized} = apply_op(agent("assignee"), work, "complete")
    assert {:ok, %{work: %{state: "declined"}}} = apply_op(agent("assignee"), work, "decline")
    work = nominate()

    assert {:ok, %{work: %{state: "active", revision: 1}}} =
             apply_op(agent("assignee"), work, "accept_assignment")

    assert {:error, :work_not_authorized} = apply_op(@operator, nominate(), "accept_assignment")
    assert {:ok, _} = apply_op(@operator, work, "cancel")
    assert {:error, :work_state_conflict} = apply_op(@operator, work, "cancel")
  end

  test "removed operations are rejected before identity and authority checks" do
    work = grant()
    before = WorkStore.all()

    for op <- @removed do
      assert {:error, :unsupported_work_operation} = apply_op(agent("stranger"), work, op)

      assert {:error, :unsupported_work_operation} =
               WorkStore.apply(
                 @operator,
                 %{"op" => op, "operation_id" => opid(), "work_id" => "missing"},
                 %{operator: true}
               )
    end

    assert WorkStore.all() == before
    sender = peer("stranger")
    _ = peer("assignee")
    id = opid()

    {ref, _} =
      message(sender, "stranger", "assignee", nil, %{
        "work_control" => %{"op" => "submit", "operation_id" => id, "work_id" => work.work_id}
      })

    assert_reply ref, :error, %{
      reason: "unsupported_work_operation",
      send_not_attempted: true,
      details: %{operation_id: ^id, delivery: "not_recorded"}
    }

    assert_reply push(sender, "work_op_result_request", %{"version" => "0", "operation_id" => id}),
                 :ok,
                 %{"error" => "unknown_operation"}

    assert WorkStore.all() == before
  end

  test "operator removed-operation errors preserve their public reason" do
    work = grant()
    operator = operator_socket()
    @endpoint.subscribe("wrapper:assignee")
    before = WorkStore.all()

    assert_reply push(operator, "work_control", %{
                   "version" => "0",
                   "work_control" => %{
                     "op" => "hold",
                     "operation_id" => opid(),
                     "work_id" => work.work_id,
                     "reason" => "pause"
                   }
                 }),
                 :error,
                 %{reason: "unsupported_work_operation"}

    assert WorkStore.all() == before
    refute_receive %Phoenix.Socket.Broadcast{event: "work_notice"}, 20
  end

  test "obsolete control requests are refused without disconnecting the channel" do
    socket = peer("director")

    for event <- ["work_check_request", "work_transfer_ack"] do
      assert_reply push(socket, event, %{
                     "version" => "0",
                     "work_id" => "unused",
                     "transfer_id" => "unused"
                   }),
                   :error,
                   %{reason: "unsupported_work_operation"}

      assert Process.alive?(socket.channel_pid)

      assert_reply push(socket, "work_status_request", %{"version" => "0"}), :ok, %{
        pending_transfers: []
      }
    end
  end

  test "legacy values remain intact on the wire but never grant access or block completion" do
    _ = peer("director")
    assignee = peer("assignee")
    _ = peer("former")
    for id <- ["director", "assignee", "former"], do: @endpoint.subscribe("wrapper:" <> id)
    work = legacy(grant(), %{authority_epoch: 2})
    review = grant("review-director", "reviewer") |> legacy(%{reviews: work.work_id})
    assert {:ok, %{pending_transfers: [], works: []}} = WorkStore.status(agent("former"))
    assert {:error, :work_not_authorized} = WorkStore.status(agent("former"), work.work_id)
    assert {:error, :work_not_authorized} = WorkStore.status(review.assignee, work.work_id)

    assert_reply push(assignee, "work_status_request", %{
                   "version" => "0",
                   "work_id" => work.work_id
                 }),
                 :ok,
                 %{work: %{verdicts: verdicts}}

    assert verdicts == work.verdicts
    operator = operator_socket()

    assert_reply push(operator, "work_control", %{
                   "version" => "0",
                   "work_control" => %{
                     "op" => "complete",
                     "operation_id" => opid(),
                     "work_id" => work.work_id
                   }
                 }),
                 :ok

    for id <- ["director", "assignee"] do
      topic = "wrapper:" <> id

      assert_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "work_notice",
        payload: %{"work" => noticed}
      }

      assert Map.take(noticed, @legacy) == Map.take(work, @legacy)
    end

    refute_receive %Phoenix.Socket.Broadcast{topic: "wrapper:former", event: "work_notice"}, 20
    assert Map.take(WorkStore.all()[work.work_id], @legacy) == Map.take(work, @legacy)
    assert WorkStore.all()[work.work_id].authority_epoch == 2
    other = legacy(grant())
    assert {:ok, _} = apply_op(@operator, other, "cancel")
    assert Map.take(WorkStore.all()[other.work_id], @legacy) == Map.take(other, @legacy)
  end

  test "ordinary links allow director assignee and early intent without receipts or revisions" do
    director = peer("director")
    assignee = peer("assignee")
    work = grant()

    for {socket, from, to, intent} <- [
          {director, "director", "assignee", "normal"},
          {assignee, "assignee", "director", "normal"},
          {director, "director", "assignee", "early"}
        ] do
      {ref, conversation} = message(socket, from, to, work, %{"delivery_intent" => intent})
      assert_reply ref, :ok, %{"work" => %{work_id: id, revision: 1}}
      assert id == work.work_id
      assert_push "envelope", %{"payload" => %{"work" => %{work_id: ^id}}}
      assert conversation in WorkStore.all()[id].links
    end

    assert WorkStore.all()[work.work_id].revision == work.revision
    assert WorkStore.all()[work.work_id].receipts == work.receipts
    before_restart = WorkStore.all()[work.work_id]
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, WorkStore)
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, WorkStore)
    assert WorkStore.all()[work.work_id] == before_restart
  end

  test "preview rejects foreign closed and stale conversations before mutating links" do
    director = peer("director")
    _ = peer("assignee")
    stranger = peer("stranger")
    _ = peer("other")
    work = grant()
    {first, foreign} = message(stranger, "stranger", "other", nil)
    assert_reply first, :ok
    {ref, _} = message(director, "director", "assignee", work, %{"conversation_id" => foreign})
    assert_reply ref, :error, %{reason: "participants_mismatch", send_not_attempted: true}
    assert WorkStore.all()[work.work_id].links == []
    {first, closed} = message(director, "director", "assignee", nil)
    assert_reply first, :ok
    assert {:ok, _} = ConversationStates.close_by_operator(closed)
    {ref, _} = message(director, "director", "assignee", work, %{"conversation_id" => closed})
    assert_reply ref, :error, %{reason: "conversation_closed"}
    {first, stale} = message(director, "director", "assignee", nil)
    assert_reply first, :ok
    {ref, _} = message(director, "director", "assignee", work, %{"conversation_id" => stale})
    assert_reply ref, :error, %{reason: "stale_turn"}
    assert WorkStore.all()[work.work_id].links == []
  end

  test "existing same-participant conversations require an explicit new declaration" do
    director = peer("director")
    _ = peer("assignee")

    for flag <- [false, :absent, true] do
      work = grant()
      {first, conversation} = message(director, "director", "assignee", nil)
      assert_reply first, :ok

      payload = %{
        "to" => "assignee",
        "conversation_id" => conversation,
        "turn_number" => 2,
        "kind" => "inform",
        "body" => "Link existing",
        "owner" => @operator,
        "meta" => %{"done" => false, "propose_next" => ""},
        "work_id" => work.work_id
      }

      payload = if flag == :absent, do: payload, else: Map.put(payload, "new_conversation", flag)
      ref = push(director, "envelope", frame("director", "inter_agent_message", payload))

      if flag == true do
        assert_reply ref, :ok
        assert WorkStore.all()[work.work_id].links == [conversation]

        {repeat, _} =
          message(director, "director", "assignee", work, %{
            "conversation_id" => conversation,
            "turn_number" => 3,
            "new_conversation" => false
          })

        assert_reply repeat, :ok
        assert WorkStore.all()[work.work_id].links == [conversation]
      else
        assert_reply ref, :error, %{reason: "work_carriage_invalid", send_not_attempted: true}
        assert WorkStore.all()[work.work_id].links == []
      end
    end
  end

  test "link authority and state conflict checks preserve the record" do
    director = peer("director")
    stranger = peer("stranger")
    _ = peer("assignee")
    _ = peer("other")
    work = grant()

    for {socket, from, to, target, reason} <- [
          {stranger, "stranger", "assignee", work, "work_carriage_invalid"},
          {stranger, "stranger", "director", work, "work_carriage_invalid"},
          {director, "director", "other", work, "work_carriage_invalid"},
          {director, "director", "assignee", %{work_id: "unknown"}, "unknown_work"},
          {director, "director", "assignee", nominate(), "work_state_conflict"}
        ] do
      before = WorkStore.all()
      {ref, _} = message(socket, from, to, target)
      assert_reply ref, :error, %{reason: ^reason, send_not_attempted: true}
      assert WorkStore.all() == before
    end

    cancelled = grant()
    assert {:ok, _} = apply_op(@operator, cancelled, "cancel")
    {ref, _} = message(director, "director", "assignee", cancelled)
    assert_reply ref, :error, %{reason: "work_state_conflict"}
    linked = cid()

    assert {:ok, _} =
             WorkStore.link(agent("director"), work.work_id, %{
               recipient: "assignee",
               conversation_id: linked,
               new_conversation?: true
             })

    {ref, _} = message(director, "director", "assignee", grant(), %{"conversation_id" => linked})
    assert_reply ref, :error, %{reason: "work_carriage_invalid"}

    {ref, _} =
      message(director, "director", "assignee", work, %{
        "work_control" => %{
          "op" => "complete",
          "work_id" => "different",
          "operation_id" => opid()
        }
      })

    assert_reply ref, :error, %{reason: "work_carriage_invalid"}

    {ref, _} =
      message(director, "director", "assignee", work, %{
        "work_control" => %{
          "op" => "complete",
          "work_id" => work.work_id,
          "operation_id" => opid()
        }
      })

    assert_reply ref, :ok, %{"work_control_result" => %{op: "complete"}}
  end

  test "link capacity rejects excess links and preserves repeated links" do
    director = peer("director")
    _ = peer("assignee")
    work = grant()

    for _ <- 1..32 do
      {ref, _} = message(director, "director", "assignee", work)
      assert_reply ref, :ok
    end

    before = WorkStore.all()[work.work_id]
    {ref, _} = message(director, "director", "assignee", work)

    assert_reply ref, :error, %{
      reason: "work_capacity",
      send_not_attempted: true,
      details: %{capacity: %{limit: "work_links_per_work", scope: "work", maximum: 32}}
    }

    assert WorkStore.all()[work.work_id] == before

    {repeat, _} =
      message(director, "director", "assignee", work, %{
        "conversation_id" => List.last(before.links),
        "turn_number" => 2
      })

    assert_reply repeat, :ok
    assert WorkStore.all()[work.work_id] == before
  end

  test "yield-only messages require an existing link and do not create one" do
    director = peer("director")
    _ = peer("assignee")
    other = grant()

    {ref, _} =
      message(director, "director", "assignee", other, %{
        "delivery_intent" => "yield",
        "expected_authority_epoch" => 1
      })

    assert_reply ref, :ok, %{"delivery_authority" => %{downgrade: "yield_not_authorized"}}
    assert WorkStore.all()[other.work_id].links == []
  end

  test "operation receipts deduplicate before delivery and reject different maps" do
    director = peer("director")
    _ = peer("assignee")
    op = %{"op" => "assign", "operation_id" => opid(), "title" => "Once"}
    {ref, _} = message(director, "director", "assignee", nil, %{"work_control" => op})
    assert_reply ref, :ok
    assert_push "envelope", %{"payload" => %{"body" => "Continue"}}

    {ref, _} =
      message(director, "director", "assignee", nil, %{
        "work_control" => op,
        "body" => "Changed body"
      })

    assert_reply ref, :error, %{reason: "work_operation_deduplicated"}
    refute_push "envelope", %{"payload" => %{"body" => "Changed body"}}

    {ref, _} =
      message(director, "director", "assignee", nil, %{
        "work_control" => %{op | "title" => "Different"}
      })

    assert_reply ref, :error, %{reason: "operation_id_conflict"}
    work = grant()
    old_op = %{"op" => "submit", "operation_id" => opid(), "work_id" => work.work_id}
    stamp = Map.take(work, [:work_id, :state, :revision, :authority_epoch])

    receipt = %{
      operation_id: old_op["operation_id"],
      principal: agent("director"),
      op_digest: WorkStore.digest(old_op),
      result: %{
        op: "submit",
        operation_id: old_op["operation_id"],
        outcome: "applied",
        work: stamp
      },
      issued_at_ms: System.system_time(:millisecond)
    }

    :sys.replace_state(WorkStore, fn state ->
      state
      |> put_in([:works, work.work_id, :receipts], [receipt | work.receipts])
      |> put_in(
        [:receipts, {{"agent", "director"}, old_op["operation_id"]}],
        {work.work_id, receipt}
      )
    end)

    {ref, _} = message(director, "director", "assignee", nil, %{"work_control" => old_op})

    assert_reply ref, :error, %{
      reason: "work_operation_deduplicated",
      details: %{work_control_result: %{op: "submit", deduplicated: true}}
    }
  end

  test "epoch-two grants preserve reset and yield authorization through completion" do
    work = legacy(grant(), %{authority_epoch: 2, links: ["epoch-conversation"]})

    assert {:ok, work.work_id, 2} ==
             WorkStore.authorize_peer_reset(agent("director"), "assignee", work.work_id, 2)

    for {actor, epoch} <- [{agent("stranger"), 2}, {agent("director"), 1}] do
      assert {:error, :reset_not_authorized} =
               WorkStore.authorize_peer_reset(actor, "assignee", work.work_id, epoch)
    end

    assert {:ok, token} =
             WorkStore.admit_yield(
               agent("director"),
               "assignee",
               "epoch-conversation",
               1,
               work.work_id,
               2
             )

    request = %{
      "incarnation" => "same",
      "generation" => "same",
      "yield_token" => token.yield_token,
      "conversation_id" => "epoch-conversation",
      "turn_number" => 1,
      "work_id" => work.work_id,
      "authority_epoch" => 2
    }

    assert {:ok, %{granted: true}} = WorkStore.claim(agent("assignee"), request)
    assert {:ok, %{granted: true, repeated: true}} = WorkStore.claim(agent("assignee"), request)

    assert {:error, :yield_not_authorized} =
             WorkStore.admit_yield(agent("director"), "assignee", "unlinked", 1, work.work_id, 2)

    # An unclaimed pre-upgrade token must not acquire a new authority epoch.
    second =
      legacy(grant("director", "other-assignee"), %{authority_epoch: 2, links: ["old-epoch"]})

    assert {:ok, old} =
             WorkStore.admit_yield(
               agent("director"),
               "other-assignee",
               "old-epoch",
               1,
               second.work_id,
               2
             )

    :sys.replace_state(WorkStore, fn state ->
      put_in(state, [:works, second.work_id, :authority_epoch], 3)
    end)

    old_request = %{
      request
      | "yield_token" => old.yield_token,
        "conversation_id" => "old-epoch",
        "work_id" => second.work_id
    }

    assert {:ok, %{granted: false, reason: :grant_changed}} =
             WorkStore.claim(agent("other-assignee"), old_request)

    assert {:ok, _} = apply_op(@operator, second, "cancel")

    assert {:ok, %{granted: false, reason: :work_not_active}} =
             WorkStore.claim(agent("other-assignee"), old_request)

    assert {:ok, _} = apply_op(@operator, work, "complete")

    assert {:error, :reset_not_authorized} =
             WorkStore.authorize_peer_reset(agent("director"), "assignee", work.work_id, 2)
  end

  test "link timeout reports an unknown work outcome without delivery or a channel crash" do
    Process.flag(:trap_exit, true)
    director = peer("director")
    _ = peer("assignee")
    work = grant()
    conversation = cid()
    :ok = :sys.suspend(WorkStore)

    try do
      {ref, _} =
        message(director, "director", "assignee", work, %{"conversation_id" => conversation})

      assert_reply ref,
                   :error,
                   %{
                     reason: "work_outcome_unknown",
                     send_not_attempted: true,
                     details: %{work_id: work_id, conversation_id: ^conversation}
                   } = rejection,
                   7 * KaoiroServer.TestTimeouts.slow_path()

      assert work_id == work.work_id
      refute Map.has_key?(rejection.details, :operation_id)
      refute Map.has_key?(rejection, :ingress_stamp)
      assert Process.alive?(director.channel_pid)
      assert ConversationStates.get(conversation) == nil
      refute_push "envelope", %{"payload" => %{"conversation_id" => ^conversation}}
    after
      :ok = :sys.resume(WorkStore)
    end

    # The timed-out call can still commit its link after the store resumes.
    loaded = WorkStore.all()[work.work_id]
    assert conversation in loaded.links
    assert loaded.revision == work.revision
    assert loaded.receipts == work.receipts
    assert ConversationStates.get(conversation) == nil

    assert_reply push(director, "work_status_request", %{"work_id" => work.work_id}),
                 :ok,
                 %{work: %{links: links}}

    assert conversation in links
  end

  test "terminal operations at the link cap deliver without attaching a new link" do
    for {op, state} <- [{"complete", "completed"}, {"cancel", "cancelled"}] do
      from = "director-" <> op
      to = "assignee-" <> op
      director = peer(from, @aware)
      assignee = peer(to, @aware)
      work = grant(from, to)
      id = work.work_id

      for _ <- 1..32 do
        conversation = send_work(director, to, work)
        assert {:ok, _} = ConversationStates.close_by_operator(conversation)
        assert %{status: :closed} = ConversationStates.get(conversation)
      end

      before = WorkStore.all()[id]
      %{links: links} = before
      assert length(links) == 32
      revision = before.revision + 1
      operation_id = opid()
      operation = %{"op" => op, "work_id" => id, "operation_id" => operation_id}
      extra = %{"work_control" => operation, "in_reply_to" => 0}

      {ref, conversation} = message(director, from, to, nil, extra)

      assert_reply(ref, :ok, %{
        "work_control_result" => %{outcome: "applied", operation_id: ^operation_id},
        "work" => %{work_id: ^id, state: ^state, revision: ^revision}
      })

      assert_push("envelope", %{
        "payload" => %{
          "conversation_id" => ^conversation,
          "work_control_result" => %{op: ^op, operation_id: ^operation_id},
          "work" => %{work_id: ^id, state: ^state, revision: ^revision}
        }
      })

      :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, WorkStore)
      {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, WorkStore)
      assert %{links: ^links, state: ^state, revision: ^revision} = WorkStore.all()[id]

      assert {:ok, %{delivery: %{status: "recorded", conversation_id: ^conversation}}} =
               WorkStore.op_result(agent(from), operation_id)

      issued = DeliveryStates.get(to).issued_seq
      {retry, _} = message(director, from, to, nil, extra)

      assert_reply(retry, :error, %{
        reason: "work_operation_deduplicated",
        send_not_attempted: true,
        details: %{delivery: "recorded"}
      })

      assert DeliveryStates.get(to).issued_seq == issued

      {reply, ^conversation} =
        message(assignee, to, from, nil, %{
          "conversation_id" => conversation,
          "new_conversation" => false,
          "turn_number" => 2,
          "in_reply_to" => 1,
          "body" => "Terminal acknowledgement"
        })

      assert_reply(reply, :ok, ack)
      refute Map.has_key?(ack, "work")
      assert_push("envelope", %{"payload" => %{"body" => "Terminal acknowledgement"}})

      {assign, ^conversation} =
        message(director, from, to, nil, %{
          "conversation_id" => conversation,
          "new_conversation" => false,
          "turn_number" => 3,
          "in_reply_to" => 2,
          "work_control" => %{
            "op" => "assign",
            "title" => "Next work",
            "operation_id" => opid()
          }
        })

      assert_reply(assign, :ok, %{"work" => %{work_id: next_id}})
      assert next_id != id
      assert WorkStore.all()[next_id].links == [conversation]
      assert WorkStore.all()[id].links == links
    end
  end

  test "terminal operations still attach the thirty-second link" do
    for {op, state} <- [{"complete", "completed"}, {"cancel", "cancelled"}] do
      work = grant()

      for _ <- 1..31 do
        assert {:ok, _} =
                 WorkStore.link(agent("director"), work.work_id, %{
                   recipient: "assignee",
                   conversation_id: cid(),
                   new_conversation?: true
                 })
      end

      before = WorkStore.all()[work.work_id]
      conversation = cid()

      assert {:ok, %{work: %{state: ^state}}} =
               WorkStore.apply(
                 agent("director"),
                 %{"op" => op, "work_id" => work.work_id, "operation_id" => opid()},
                 %{recipient: "assignee", conversation_id: conversation, new_conversation?: true}
               )

      assert WorkStore.all()[work.work_id].links == [conversation | before.links]
    end
  end

  test "other operations refuse a thirty-third link without a receipt or mutation" do
    for op <- ~w(accept_assignment decline) do
      # Ordinary work_id sends can only add links to active work.
      work = nominate()
      before = %{work | links: work.links ++ Enum.map(1..31, fn _ -> cid() end)}
      :sys.replace_state(WorkStore, fn state -> put_in(state, [:works, work.work_id], before) end)
      operation_id = opid()

      assert {:error,
              {:work_capacity, %{limit: "work_links_per_work", scope: "work", maximum: 32}}} =
               WorkStore.apply(
                 agent("assignee"),
                 %{"op" => op, "work_id" => work.work_id, "operation_id" => operation_id},
                 %{recipient: "director", conversation_id: cid(), new_conversation?: true}
               )

      assert WorkStore.all()[work.work_id] == before

      assert {:error, :unknown_operation} =
               WorkStore.op_result(agent("assignee"), operation_id)
    end
  end

  test "terminal operations at the cap still enforce carriage and actor" do
    work = grant()

    for _ <- 1..32 do
      assert {:ok, _} =
               WorkStore.link(agent("director"), work.work_id, %{
                 recipient: "assignee",
                 conversation_id: cid(),
                 new_conversation?: true
               })
    end

    before = WorkStore.all()[work.work_id]

    for op <- ~w(complete cancel),
        {from, to, new?, reason} <- [
          {"assignee", "director", true, :work_not_authorized},
          {"stranger", "director", true, :work_not_authorized},
          {"director", "stranger", true, :work_carriage_invalid},
          {"director", "assignee", false, :work_carriage_invalid}
        ] do
      assert {:error, ^reason} =
               WorkStore.apply(
                 agent(from),
                 %{"op" => op, "work_id" => work.work_id, "operation_id" => opid()},
                 %{recipient: to, conversation_id: cid(), new_conversation?: new?}
               )

      assert WorkStore.all()[work.work_id] == before
    end
  end

  test "mutual done in an unlinked completion ends waits on earlier links" do
    director = peer("director", @aware)
    assignee = peer("assignee", @aware)
    work = grant()
    quiet = send_work(director, "assignee", work)

    for _ <- 1..31 do
      conversation = send_work(director, "assignee", work)
      assert {:ok, _} = ConversationStates.close_by_operator(conversation)
    end

    final = complete_work(director, work)
    refute final in WorkStore.all()[work.work_id].links
    confirm_work(assignee, final)
    assert %{status: :closed, reason: :both_done} = ConversationStates.get(final)
    assert %{status: :open} = ConversationStates.get(quiet)
    assert {[], 0} = ConversationStates.claim_unreachable_targets("director", 50)
  end

  test "work events reach an operator and never a viewer" do
    operator = operator_socket()
    {:ok, client} = connect(KaoiroServerWeb.ClientSocket, %{"token" => "u1-viewer"})
    {:ok, _, viewer} = subscribe_and_join(client, AgentsChannel, "agents:lobby")

    for _ <- 1..2 do
      operation = %{
        "op" => "assign",
        "operation_id" => opid(),
        "title" => "Overlapping work",
        "director" => agent("director"),
        "assignee" => "assignee",
        "resource_scope" => ["work-events"]
      }

      assert_reply push(operator, "work_control", %{"work_control" => operation}), :ok
    end

    # Sent to both roles, after every event above.
    last = %{"agent_id" => "work-events-last"}
    KaoiroServerWeb.Endpoint.broadcast("agents:lobby", "agent_deleted", last)

    for %{join_ref: ref} <- [operator, viewer] do
      assert_receive %Phoenix.Socket.Message{
                       event: "agent_deleted",
                       join_ref: ^ref,
                       payload: %{"agent_id" => "work-events-last"}
                     },
                     TestTimeouts.out_of_band()
    end

    # An event that is not intercepted arrives without a join_ref.
    {:messages, messages} = Process.info(self(), :messages)

    assert for(
             %Phoenix.Socket.Message{event: "work_" <> _} = m <- messages,
             do: {m.event, m.join_ref}
           ) == [
             {"work_changed", operator.join_ref},
             {"work_changed", operator.join_ref},
             {"work_scope_overlap", operator.join_ref}
           ]
  end

  test "operator retries of removed operations return their existing receipts" do
    operator = operator_socket()

    assert_reply push(operator, "work_control", %{
                   "work_control" => %{
                     "op" => "assign",
                     "operation_id" => opid(),
                     "title" => "Operator receipt owner",
                     "director" => agent("director"),
                     "assignee" => "assignee"
                   }
                 }),
                 :ok,
                 %{"work_control_result" => %{work: %{work_id: work_id}}}

    assert_push "work_changed", %{"work" => %{work_id: ^work_id}}
    work = WorkStore.all()[work_id]
    principal = hd(work.receipts).principal

    for op <- @removed do
      operation_id = opid()
      operation = %{"op" => op, "operation_id" => operation_id, "work_id" => work.work_id}

      receipt = %{
        operation_id: operation_id,
        principal: principal,
        op_digest:
          :crypto.hash(:sha256, :erlang.term_to_binary(operation)) |> Base.encode16(case: :lower),
        result: %{
          op: op,
          operation_id: operation_id,
          outcome: "applied",
          work: Map.take(work, [:work_id, :state, :revision, :authority_epoch])
        },
        issued_at_ms: System.system_time(:millisecond)
      }

      :sys.replace_state(WorkStore, fn state ->
        state
        |> update_in([:works, work.work_id, :receipts], &[receipt | &1])
        |> put_in([:receipts, {{"user", principal["id"]}, operation_id}], {work.work_id, receipt})
      end)

      before = WorkStore.all()

      assert_reply push(operator, "work_control", %{"work_control" => operation}),
                   :error,
                   %{
                     reason: "work_operation_deduplicated",
                     details: %{
                       work_control_result: %{
                         op: ^op,
                         operation_id: ^operation_id,
                         deduplicated: true
                       }
                     }
                   }

      assert WorkStore.all() == before
      refute_push "work_changed", _
    end
  end

  test "operation digests include ignored subject hash revision and reason fields" do
    operation = %{
      "op" => "assign",
      "operation_id" => opid(),
      "title" => "Digest preservation",
      "assignee" => "assignee",
      "director" => agent("director"),
      "subject_hash" => "original",
      "expected_revision" => 7,
      "reason" => "original"
    }

    assert {:ok, _} = WorkStore.apply(@operator, operation, %{operator: true})
    before = WorkStore.all()

    for {key, value} <- [
          {"subject_hash", "changed"},
          {"expected_revision", 8},
          {"reason", "changed"}
        ] do
      assert {:error, :operation_id_conflict} =
               WorkStore.apply(@operator, Map.put(operation, key, value), %{operator: true})

      assert WorkStore.all() == before
    end

    assert {:duplicate, _} = WorkStore.apply(@operator, operation, %{operator: true})
  end

  test "basic updates sweep and restart preserve every legacy key and value" do
    work = legacy(grant())
    assert {:ok, _} = apply_op(@operator, work, "complete")
    assert :ok = WorkStore.sweep()
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, WorkStore)
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, WorkStore)
    loaded = WorkStore.all()[work.work_id]
    assert Map.take(loaded, @legacy) == Map.take(work, @legacy)
    assert Enum.all?(@legacy, &Map.has_key?(loaded, &1))
    assert loaded.state == "completed"
  end
end
