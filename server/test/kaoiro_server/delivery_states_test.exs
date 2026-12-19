defmodule KaoiroServer.DeliveryStatesTest do
  use ExUnit.Case, async: false

  import KaoiroServer.TestTeardown

  alias KaoiroServer.DeliveryStates

  setup do
    name = :"delivery_states_#{System.unique_integer([:positive])}"
    path = Path.join([System.tmp_dir!(), "kaoiro_test_dets", "#{name}.dets"])
    File.rm(path)
    {:ok, _} = DeliveryStates.start_link(name: name, path: path)

    on_exit(fn ->
      stop_quietly(name)
      File.rm(path)
    end)

    %{name: name, path: path}
  end

  @tag :r1_fix
  test "M5 simultaneous early reservations share the recipient cap", %{name: name} do
    DeliveryStates.bind_resync("early-recipient", "generation", self(), name)
    parent = self()

    tasks =
      for index <- 1..17 do
        Task.async(fn ->
          sender = "sender-#{index}"
          {:ok, token} = DeliveryStates.reserve("early-recipient", self(), name)
          result = DeliveryStates.reserve_early(sender, "early-recipient", token, 4, 16, name)
          send(parent, {:early_reserved, sender, result})

          receive do
            :release -> DeliveryStates.release(token, name)
          end
        end)
      end

    results =
      for _ <- tasks do
        assert_receive {:early_reserved, _sender, result}
        result
      end

    assert Enum.count(results, &(&1 == :ok)) == 16
    assert Enum.count(results, &(&1 == {:error, :early_quota})) == 1
    assert {0, 16} = DeliveryStates.pending_early("other-sender", "early-recipient", name)
    for task <- tasks, do: send(task.pid, :release)
    for task <- tasks, do: assert(:ok = Task.await(task))
    assert {0, 0} = DeliveryStates.pending_early("other-sender", "early-recipient", name)
  end

  @tag :r2_fix
  test "M5 dispatch acknowledgement retains early pair slots until stage or generation", %{
    name: name,
    path: path
  } do
    recipient = "early-ack-recipient"
    sender = "early-ack-sender"
    owner = self()
    DeliveryStates.bind_resync(recipient, "generation", owner, name)
    incarnation = DeliveryStates.incarnation(recipient, name)

    for seq <- 1..4 do
      assert {:ok, token} = DeliveryStates.reserve(recipient, owner, name)
      assert :ok = DeliveryStates.reserve_early(sender, recipient, token, 4, 16, name)

      assert ^seq =
               DeliveryStates.issue_reserved(
                 recipient,
                 token,
                 %{sender: sender, conversation_id: "early-ack", turn_number: seq, mode: "early"},
                 name
               )
    end

    assert {4, 4} = DeliveryStates.pending_early(sender, recipient, name)
    assert %{acked_seq: 4} = DeliveryStates.acknowledge(recipient, "generation", owner, 4, name)

    assert {:ok, %{stages: %{"accepted" => _}}} =
             DeliveryStates.message_status(sender, "early-ack", 4, name)

    [{^recipient, _, _, _, _, %{early_pending: persisted}}] = :dets.lookup(name, recipient)
    assert map_size(persisted) == 4
    assert {4, 4} = DeliveryStates.pending_early(sender, recipient, name)
    assert {:ok, fifth} = DeliveryStates.reserve(recipient, owner, name)

    assert {:error, :early_quota} =
             DeliveryStates.reserve_early(sender, recipient, fifth, 4, 16, name)

    assert :ok = DeliveryStates.release(fifth, name)

    GenServer.stop(Process.whereis(name))
    {:ok, _} = DeliveryStates.start_link(name: name, path: path)
    DeliveryStates.bind_resync(recipient, "generation", owner, name)
    assert {4, 4} = DeliveryStates.pending_early(sender, recipient, name)

    GenServer.stop(Process.whereis(name))
    {:ok, ^name} = :dets.open_file(name, file: String.to_charlist(path))

    [{^recipient, generation, issued, acked, pending_since, recovery}] =
      :dets.lookup(name, recipient)

    :ok =
      :dets.insert(
        name,
        {recipient, generation, issued, acked, pending_since,
         Map.delete(recovery, :early_pending)}
      )

    :ok = :dets.sync(name)
    :ok = :dets.close(name)
    {:ok, _} = DeliveryStates.start_link(name: name, path: path)
    DeliveryStates.bind_resync(recipient, "generation", owner, name)
    assert {4, 4} = DeliveryStates.pending_early(sender, recipient, name)

    for {seq, stage, remaining} <- [{1, "submitted", 3}, {2, "settled", 2}, {3, "unknown", 1}] do
      report = %{
        "incarnation" => incarnation,
        "generation" => "generation",
        "delivery_seq" => seq,
        "stage" => stage,
        "at" => DateTime.utc_now() |> DateTime.to_iso8601()
      }

      report =
        if stage == "submitted", do: Map.put(report, "handoff", "prompt_hook"), else: report

      assert :ok = DeliveryStates.report_stage(recipient, "generation", owner, report, name)
      assert {^remaining, ^remaining} = DeliveryStates.pending_early(sender, recipient, name)
    end

    DeliveryStates.bind(recipient, "new-generation", name)
    assert {0, 0} = DeliveryStates.pending_early(sender, recipient, name)
    DeliveryStates.bind_resync(recipient, "new-generation", owner, name)
    assert {0, 0} = DeliveryStates.pending_early(sender, recipient, name)
  end

  @tag :r2_fix
  test "M5 dispatch acknowledgement retains the recipient cap and loss releases it", %{name: name} do
    recipient = "early-recipient-ack"
    owner = self()
    DeliveryStates.bind_resync(recipient, "generation", owner, name)

    for seq <- 1..16 do
      sender = "sender-#{seq}"
      assert {:ok, token} = DeliveryStates.reserve(recipient, owner, name)
      assert :ok = DeliveryStates.reserve_early(sender, recipient, token, 4, 16, name)

      assert ^seq =
               DeliveryStates.issue_reserved(
                 recipient,
                 token,
                 %{
                   sender: sender,
                   conversation_id: "early-recipient",
                   turn_number: seq,
                   mode: "early"
                 },
                 name
               )
    end

    assert %{acked_seq: 16} = DeliveryStates.acknowledge(recipient, "generation", owner, 16, name)
    assert {0, 16} = DeliveryStates.pending_early("seventeenth", recipient, name)
    assert {:ok, token} = DeliveryStates.reserve(recipient, owner, name)

    assert {:error, :early_quota} =
             DeliveryStates.reserve_early("seventeenth", recipient, token, 4, 16, name)

    assert :ok = DeliveryStates.release(token, name)

    assert :ok =
             DeliveryStates.report_stage(
               recipient,
               "generation",
               owner,
               %{
                 "incarnation" => DeliveryStates.incarnation(recipient, name),
                 "generation" => "generation",
                 "delivery_seq" => 1,
                 "stage" => "unknown",
                 "at" => DateTime.utc_now() |> DateTime.to_iso8601()
               },
               name
             )

    assert {0, 15} = DeliveryStates.pending_early("seventeenth", recipient, name)
    assert {:ok, token} = DeliveryStates.reserve(recipient, owner, name)
    assert :ok = DeliveryStates.reserve_early("seventeenth", recipient, token, 4, 16, name)

    assert 17 =
             DeliveryStates.issue_reserved(
               recipient,
               token,
               %{
                 sender: "seventeenth",
                 conversation_id: "early-recipient",
                 turn_number: 17,
                 mode: "early"
               },
               name
             )

    assert {1, 16} = DeliveryStates.pending_early("seventeenth", recipient, name)
    assert {:ok, _} = DeliveryStates.resync(recipient, "generation", owner, 17, [[17, 17]], name)
    assert {0, 15} = DeliveryStates.pending_early("seventeenth", recipient, name)
    DeliveryStates.bind_resync(recipient, "new-generation", owner, name)
    assert {0, 0} = DeliveryStates.pending_early("seventeenth", recipient, name)
  end

  @tag :r1_fix
  test "S1 non-prefix resolution is excluded from the unresolved count", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("count-recipient", "generation", owner, name)

    for seq <- 1..2 do
      assert ^seq =
               DeliveryStates.issue_synthetic(
                 "count-recipient",
                 %{sender: "sender", conversation_id: "count-cid", turn_number: seq},
                 name
               )
    end

    assert 2 = DeliveryStates.unresolved_count("count-recipient", name)

    assert :ok =
             DeliveryStates.report_stage(
               "count-recipient",
               "generation",
               owner,
               %{
                 "incarnation" => DeliveryStates.incarnation("count-recipient", name),
                 "generation" => "generation",
                 "delivery_seq" => 2,
                 "stage" => "submitted",
                 "handoff" => "prompt_hook",
                 "at" => DateTime.utc_now() |> DateTime.to_iso8601()
               },
               name
             )

    assert %{acked_seq: 0, issued_seq: 2} = DeliveryStates.get("count-recipient", name)
    assert 1 = DeliveryStates.unresolved_count("count-recipient", name)
  end

  test "submitted later sequence closes without crossing an earlier gap", %{
    name: name,
    path: path
  } do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    internal = :sys.get_state(name).entries["recipient"]

    for turn <- 1..2 do
      assert ^turn =
               DeliveryStates.issue_synthetic(
                 "recipient",
                 %{sender: "sender", conversation_id: "cid", turn_number: turn},
                 name
               )
    end

    report = %{
      "incarnation" => internal.incarnation,
      "generation" => "generation",
      "delivery_seq" => 2,
      "stage" => "submitted",
      "handoff" => "prompt_hook",
      "at" => DateTime.utc_now() |> DateTime.to_iso8601()
    }

    assert :ok = DeliveryStates.report_stage("recipient", "generation", owner, report, name)
    assert %{acked_seq: 0} = DeliveryStates.get("recipient", name)

    assert {:ok, %{stages: %{"submitted" => _}}} =
             DeliveryStates.message_status("sender", "cid", 2, name)

    GenServer.stop(Process.whereis(name))
    {:ok, _} = DeliveryStates.start_link(name: name, path: path)
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    assert %{acked_seq: 2} = DeliveryStates.acknowledge("recipient", "generation", owner, 1, name)

    assert {:ok, %{stages: %{"submitted" => _}}} =
             DeliveryStates.message_status("sender", "cid", 2, name)
  end

  test "submitted accepts the turn_start_accepted handoff and rejects an unknown one", %{
    name: name
  } do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = DeliveryStates.incarnation("recipient", name)

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "cid", turn_number: 1},
               name
             )

    report = %{
      "incarnation" => incarnation,
      "generation" => "generation",
      "delivery_seq" => 1,
      "stage" => "submitted",
      "at" => DateTime.utc_now() |> DateTime.to_iso8601()
    }

    assert {:error, :invalid_delivery_stage} =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               Map.put(report, "handoff", "app_server_unknown"),
               name
             )

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               Map.put(report, "handoff", "turn_start_accepted"),
               name
             )

    assert {:ok, %{stages: %{"submitted" => _}}} =
             DeliveryStates.message_status("sender", "cid", 1, name)
  end

  test "V30j submission persists history and resolution in one recipient object", %{
    name: name,
    path: path
  } do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = DeliveryStates.incarnation("recipient", name)

    for turn <- 1..2 do
      assert ^turn =
               DeliveryStates.issue_synthetic(
                 "recipient",
                 %{sender: "sender", conversation_id: "joint-stage-cid", turn_number: turn},
                 name
               )
    end

    table = :sys.get_state(name).table
    assert [{"recipient", _, _, _, _, before}] = :dets.lookup(table, "recipient")
    assert before.resolved == []

    refute Map.has_key?(
             before.stage_history[{"recipient", incarnation}][2].stages,
             "submitted"
           )

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               %{
                 "incarnation" => incarnation,
                 "generation" => "generation",
                 "delivery_seq" => 2,
                 "stage" => "submitted",
                 "handoff" => "prompt_hook",
                 "at" => DateTime.utc_now() |> DateTime.to_iso8601()
               },
               name
             )

    assert [{"recipient", _, _, _, _, persisted}] = :dets.lookup(table, "recipient")
    assert persisted.resolved == [2]
    assert persisted.metadata[2] == nil
    assert persisted.stage_history[{"recipient", incarnation}][2].stages["submitted"]
    assert [] = :dets.lookup(table, {:stage, {"recipient", incarnation}})

    GenServer.stop(name)
    {:ok, _} = DeliveryStates.start_link(name: name, path: path)
    DeliveryStates.bind_resync("recipient", "generation", owner, name)

    assert {:ok, %{acked_seq: 2, lost_count: 1}} =
             DeliveryStates.resync("recipient", "generation", owner, 2, [[1, 2]], name)

    assert {:ok, %{stages: %{"submitted" => _}}} =
             DeliveryStates.message_status("sender", "joint-stage-cid", 2, name)
  end

  test "V30j stage commit calls DETS with one recipient object", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = DeliveryStates.incarnation("recipient", name)

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "single-insert-cid", turn_number: 1},
               name
             )

    report = %{
      "incarnation" => incarnation,
      "generation" => "generation",
      "delivery_seq" => 1,
      "stage" => "submitted",
      "handoff" => "prompt_hook",
      "at" => DateTime.utc_now() |> DateTime.to_iso8601()
    }

    parent = self()

    tracer =
      spawn(fn ->
        receive do
          event -> send(parent, {:dets_trace, event})
        end
      end)

    pid = Process.whereis(name)
    :erlang.trace_pattern({:dets, :insert, 2}, true, [])
    :erlang.trace(pid, true, [:call, {:tracer, tracer}])

    try do
      assert :ok = DeliveryStates.report_stage("recipient", "generation", owner, report, name)
      assert_receive {:dets_trace, {:trace, ^pid, :call, {:dets, :insert, [^name, object]}}}
      refute is_list(object)
      assert elem(object, 0) == "recipient"
    after
      :erlang.trace(pid, false, [:call])
      :erlang.trace_pattern({:dets, :insert, 2}, false, [])
    end
  end

  test "stage history never enters public delivery projections", %{name: name} do
    DeliveryStates.bind_resync("recipient", "generation", self(), name)

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "private-stage-cid", turn_number: 1},
               name
             )

    assert is_map(:sys.get_state(name).entries["recipient"].stage_history)

    for projection <- [
          DeliveryStates.get("recipient", name),
          DeliveryStates.all(name)["recipient"]
        ] do
      refute Map.has_key?(projection, :stage_history)
      refute Map.has_key?(projection, "stage_history")
    end

    {wire, false} = DeliveryStates.wire_projection(DeliveryStates.all(name), MapSet.new())
    refute Map.has_key?(wire["recipient"], :stage_history)
  end

  test "history remains bounded across generations without changing the ledger", %{name: name} do
    previous = Application.fetch_env!(:kaoiro_server, :delivery_intent)

    Application.put_env(
      :kaoiro_server,
      :delivery_intent,
      Keyword.put(previous, :delivery_stage_max_records, 2)
    )

    on_exit(fn -> Application.put_env(:kaoiro_server, :delivery_intent, previous) end)
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation-one", owner, name)

    for turn <- 1..2 do
      assert ^turn =
               DeliveryStates.issue_synthetic(
                 "recipient",
                 %{sender: "sender", conversation_id: "history-cap-cid", turn_number: turn},
                 name
               )

      assert %{acked_seq: ^turn} =
               DeliveryStates.acknowledge("recipient", "generation-one", owner, turn, name)

      Process.sleep(2)
    end

    DeliveryStates.bind_resync("recipient", "generation-two", owner, name)

    assert 3 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "history-cap-cid", turn_number: 3},
               name
             )

    assert {:ok, %{status: "expired"}} =
             DeliveryStates.message_status("sender", "history-cap-cid", 1, name)

    assert {:ok, %{stages: %{"accepted" => _}}} =
             DeliveryStates.message_status("sender", "history-cap-cid", 2, name)

    entry = :sys.get_state(name).entries["recipient"]
    assert entry.issued_seq == 3
    assert map_size(entry.metadata) == 1
    assert entry.resolved == []
    assert entry.stage_history |> Map.values() |> Enum.map(&map_size/1) |> Enum.sum() == 2
  end

  test "V33 incarnation mismatch is stale and does not change stage history", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = DeliveryStates.incarnation("recipient", name)
    assert is_binary(incarnation)

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "stale-stage-cid", turn_number: 1},
               name
             )

    report = %{
      "incarnation" => "old-incarnation",
      "generation" => "generation",
      "delivery_seq" => 1,
      "stage" => "submitted",
      "handoff" => "prompt_hook",
      "at" => DateTime.utc_now() |> DateTime.to_iso8601()
    }

    assert {:error, :stale_channel} =
             DeliveryStates.report_stage("recipient", "generation", owner, report, name)

    assert {:ok, %{stages: stages}} =
             DeliveryStates.message_status("sender", "stale-stage-cid", 1, name)

    refute Map.has_key?(stages, "submitted")

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               %{report | "incarnation" => incarnation},
               name
             )
  end

  test "V30f old channel owner cannot resolve a current sequence", %{name: name} do
    old_owner = self()

    new_owner =
      spawn(fn ->
        receive do
          :stop -> :ok
        end
      end)

    on_exit(fn -> send(new_owner, :stop) end)
    DeliveryStates.bind_resync("recipient", "generation", old_owner, name)
    incarnation = DeliveryStates.incarnation("recipient", name)

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "old-owner-cid", turn_number: 1},
               name
             )

    DeliveryStates.bind_resync("recipient", "generation", new_owner, name)

    report = %{
      "incarnation" => incarnation,
      "generation" => "generation",
      "delivery_seq" => 1,
      "stage" => "submitted",
      "handoff" => "prompt_hook",
      "at" => DateTime.utc_now() |> DateTime.to_iso8601()
    }

    assert {:error, :invalid_delivery_stage} =
             DeliveryStates.report_stage("recipient", "generation", old_owner, report, name)

    assert {:error, :invalid_delivery_stage} =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               new_owner,
               %{report | "generation" => "old-generation"},
               name
             )

    assert :sys.get_state(name).entries["recipient"].resolved == []
    assert :ok = DeliveryStates.report_stage("recipient", "generation", new_owner, report, name)
  end

  test "range retirement counts only unresolved work and preserves submitted history", %{
    name: name
  } do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = :sys.get_state(name).entries["recipient"].incarnation

    for turn <- 1..2 do
      assert ^turn =
               DeliveryStates.issue_synthetic(
                 "recipient",
                 %{sender: "sender", conversation_id: "range-cid", turn_number: turn},
                 name
               )
    end

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               %{
                 "incarnation" => incarnation,
                 "generation" => "generation",
                 "delivery_seq" => 2,
                 "stage" => "submitted",
                 "handoff" => "prompt_hook",
                 "at" => DateTime.utc_now() |> DateTime.to_iso8601()
               },
               name
             )

    assert {:ok, %{acked_seq: 2, lost_count: 1, last_loss: %{count: 1, reason: "delivery_lost"}}} =
             DeliveryStates.resync("recipient", "generation", owner, 2, [[1, 2]], name)

    assert {:ok, %{stages: %{"submitted" => _}}} =
             DeliveryStates.message_status("sender", "range-cid", 2, name)
  end

  test "V30b V30c generation retirement loses only the unresolved sequence", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = DeliveryStates.incarnation("recipient", name)

    for turn <- 1..2 do
      assert ^turn =
               DeliveryStates.issue_synthetic(
                 "recipient",
                 %{sender: "sender", conversation_id: "owned-retirement-cid", turn_number: turn},
                 name
               )
    end

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               %{
                 "incarnation" => incarnation,
                 "generation" => "generation",
                 "delivery_seq" => 2,
                 "stage" => "submitted",
                 "handoff" => "prompt_hook",
                 "at" => DateTime.utc_now() |> DateTime.to_iso8601()
               },
               name
             )

    assert {:ok, %{acked_seq: 2, lost_count: 1, last_loss: %{count: 1}}} =
             DeliveryStates.retire_owned_generation("recipient", "generation", owner, name)

    key = {"recipient", incarnation}
    assert "lost" == :sys.get_state(name).entries["recipient"].stage_history[key][1].last_stage

    assert {:ok, %{stages: stages}} =
             DeliveryStates.message_status("sender", "owned-retirement-cid", 2, name)

    assert Map.has_key?(stages, "submitted")
    refute Map.has_key?(stages, "lost")
    DeliveryStates.bind_resync("recipient", "new-generation", owner, name)

    assert {:ok, %{stages: stages}} =
             DeliveryStates.message_status("sender", "owned-retirement-cid", 2, name)

    refute Map.has_key?(stages, "lost")
  end

  test "yield disposition is set once while stage timestamps merge", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = :sys.get_state(name).entries["recipient"].incarnation

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "disposition-cid", turn_number: 1},
               name
             )

    at = DateTime.utc_now() |> DateTime.to_iso8601()

    base = %{
      "incarnation" => incarnation,
      "generation" => "generation",
      "delivery_seq" => 1,
      "at" => at
    }

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               Map.merge(base, %{
                 "stage" => "settled",
                 "yield_disposition" => %{
                   "outcome" => "downgraded",
                   "reason" => "mixed_turn",
                   "at" => at
                 }
               }),
               name
             )

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               Map.merge(base, %{"stage" => "submitted", "handoff" => "prompt_hook"}),
               name
             )

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               Map.put(base, "stage", "queued"),
               name
             )

    later = DateTime.utc_now() |> DateTime.add(1, :second) |> DateTime.to_iso8601()

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               base |> Map.put("stage", "queued") |> Map.put("at", later),
               name
             )

    assert {:error, :invalid_delivery_stage} =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               Map.merge(base, %{
                 "stage" => "unknown",
                 "yield_disposition" => %{"outcome" => "cut", "at" => at}
               }),
               name
             )

    assert {:ok,
            %{
              stages: %{"settled" => ^at, "submitted" => ^at, "queued" => ^at},
              yield_disposition: %{"outcome" => "downgraded"}
            }} =
             DeliveryStates.message_status("sender", "disposition-cid", 1, name)
  end

  test "old stage history expires without clearing unresolved delivery metadata", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = :sys.get_state(name).entries["recipient"].incarnation

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "expired-stage-cid", turn_number: 1},
               name
             )

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               %{
                 "incarnation" => incarnation,
                 "generation" => "generation",
                 "delivery_seq" => 1,
                 "stage" => "queued",
                 "at" => DateTime.utc_now() |> DateTime.to_iso8601()
               },
               name
             )

    key = {"recipient", incarnation}
    assert %{^key => %{1 => _}} = :sys.get_state(name).entries["recipient"].stage_history

    :sys.replace_state(name, fn state ->
      entry = state.entries["recipient"]
      old = "2020-01-01T00:00:00Z"
      entry = put_in(entry.stage_history[key][1].changed_at, old)
      stages = state.stages

      %{
        state
        | entries: Map.put(state.entries, "recipient", entry),
          stages: put_in(stages[key][1].changed_at, old)
      }
    end)

    assert {:ok, %{status: "expired"}} =
             DeliveryStates.message_status("sender", "expired-stage-cid", 1, name)

    assert {:ok, %{lost_count: 1}} =
             DeliveryStates.retire_owned_generation("recipient", "generation", owner, name)

    assert [%{reason: "interrupted", descriptor: %{conversation_id: "expired-stage-cid"}}] =
             DeliveryStates.pending_losses(name)
  end

  test "V30h resolved history expires after prefix reclamation without a loss", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)
    incarnation = DeliveryStates.incarnation("recipient", name)

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "resolved-expiry-cid", turn_number: 1},
               name
             )

    assert :ok =
             DeliveryStates.report_stage(
               "recipient",
               "generation",
               owner,
               %{
                 "incarnation" => incarnation,
                 "generation" => "generation",
                 "delivery_seq" => 1,
                 "stage" => "submitted",
                 "handoff" => "prompt_hook",
                 "at" => DateTime.utc_now() |> DateTime.to_iso8601()
               },
               name
             )

    assert %{acked_seq: 1} =
             DeliveryStates.acknowledge("recipient", "generation", owner, 1, name)

    assert %{acked_seq: 1, lost_count: 0} = DeliveryStates.get("recipient", name)

    assert {:ok, %{stages: %{"submitted" => _}}} =
             DeliveryStates.message_status("sender", "resolved-expiry-cid", 1, name)

    key = {"recipient", incarnation}

    :sys.replace_state(name, fn state ->
      entry = state.entries["recipient"]
      old = "2020-01-01T00:00:00Z"
      entry = put_in(entry.stage_history[key][1].changed_at, old)
      stages = state.stages

      %{
        state
        | entries: Map.put(state.entries, "recipient", entry),
          stages: put_in(stages[key][1].changed_at, old)
      }
    end)

    assert {:ok, %{status: "expired"}} =
             DeliveryStates.message_status("sender", "resolved-expiry-cid", 1, name)

    assert %{acked_seq: 1, lost_count: 0} = DeliveryStates.get("recipient", name)
  end

  # Driving 2,000 records through the API costs about 60 s (one DETS sync
  # per call, issue #449). Seed records 2..2000 from the first real record,
  # then cross the default cap with one real delivery.
  test "V34a stage history retains exactly the newest 2000 records", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)

    assert Application.fetch_env!(:kaoiro_server, :delivery_intent)[:delivery_stage_max_records] ==
             2_000

    deliver = fn turn ->
      assert ^turn =
               DeliveryStates.issue_synthetic(
                 "recipient",
                 %{sender: "sender", conversation_id: "stage-bound-cid", turn_number: turn},
                 name
               )

      assert %{acked_seq: ^turn} =
               DeliveryStates.acknowledge("recipient", "generation", owner, turn, name)
    end

    deliver.(1)

    :sys.replace_state(name, fn state ->
      entry = state.entries["recipient"]
      [{key, %{1 => first}}] = Map.to_list(entry.stage_history)
      {:ok, first_at, _} = DateTime.from_iso8601(first.changed_at)

      seeded =
        Map.new(2..2_000, fn seq ->
          at = first_at |> DateTime.add(seq, :millisecond) |> DateTime.to_iso8601()

          {seq,
           %{
             first
             | delivery_seq: seq,
               turn_number: seq,
               stages: %{"accepted" => at},
               changed_at: at
           }}
        end)

      history = %{key => Map.merge(%{1 => first}, seeded)}
      entry = %{entry | stage_history: history, issued_seq: 2_000, acked_seq: 2_000}
      %{state | entries: Map.put(state.entries, "recipient", entry), stages: history}
    end)

    deliver.(2_001)

    history = :sys.get_state(name).entries["recipient"].stage_history

    assert 2_000 ==
             Enum.reduce(history, 0, fn {_key, records}, count -> count + map_size(records) end)

    assert {:ok, %{status: "expired"}} =
             DeliveryStates.message_status("sender", "stage-bound-cid", 1, name)

    for turn <- [2, 2_000, 2_001] do
      assert {:ok, %{stages: %{"accepted" => _}}} =
               DeliveryStates.message_status("sender", "stage-bound-cid", turn, name)
    end
  end

  test "legacy DETS watermarks migrate without inventing sender information", %{
    name: name,
    path: path
  } do
    GenServer.stop(Process.whereis(name))
    {:ok, table} = :dets.open_file(name, file: String.to_charlist(path))
    :ok = :dets.insert(table, {"recipient", "generation", 3, 1, "2026-09-18T00:00:00Z"})
    :ok = :dets.close(table)
    start_supervised!({DeliveryStates, name: name, path: path})

    assert {%{issued_seq: 3, acked_seq: 1}, _token} =
             DeliveryStates.bind_resync("recipient", "generation", self(), name)

    assert {:ok, %{acked_seq: 3, lost_count: 2, last_loss: %{reason: "untraceable"}}} =
             DeliveryStates.resync("recipient", "generation", self(), 3, [[2, 3]], name)
  end

  test "retiring the first missing sequence immediately releases the prefix", %{name: name} do
    DeliveryStates.bind_resync("recipient", "generation", self(), name)
    for _ <- 1..3, do: DeliveryStates.issue("recipient", name)

    assert {:ok, %{acked_seq: 1, lost_count: 1}} =
             DeliveryStates.resync("recipient", "generation", self(), 3, [[1, 1]], name)

    assert %{acked_seq: 3, pending_since: nil} =
             DeliveryStates.acknowledge("recipient", "generation", self(), 3, name)
  end

  test "skip advances only a resolved prefix and persists idempotent loss", %{
    name: name,
    path: path
  } do
    DeliveryStates.bind_resync("recipient", "generation", self(), name)
    for _ <- 1..3, do: DeliveryStates.issue("recipient", name)

    assert {:ok, %{acked_seq: 0, lost_count: 1}} =
             DeliveryStates.resync("recipient", "generation", self(), 3, [[2, 2]], name)

    assert {:ok, %{acked_seq: 0, lost_count: 1}} =
             DeliveryStates.resync("recipient", "generation", self(), 3, [[2, 2]], name)

    GenServer.stop(Process.whereis(name))
    start_supervised!({DeliveryStates, name: name, path: path})

    assert {:error, :stale_delivery_owner} =
             DeliveryStates.resync("recipient", "generation", self(), 3, [[2, 2]], name)

    DeliveryStates.bind_resync("recipient", "generation", self(), name)

    assert %{acked_seq: 2, lost_count: 1} =
             DeliveryStates.acknowledge("recipient", "generation", self(), 1, name)

    assert %{acked_seq: 3, pending_since: nil, last_loss: %{reason: "untraceable"}} =
             DeliveryStates.acknowledge("recipient", "generation", self(), 3, name)
  end

  test "recovery rejects stale owners, generations, unnegotiated and invalid ranges", %{
    name: name
  } do
    DeliveryStates.bind_resync("recipient", "generation", self(), name)
    DeliveryStates.issue("recipient", name)

    for ranges <- [[], [[0, 1]], [[1, 2]], [[1, 1], [1, 1]], [[1, 1.5]], "bad"] do
      assert {:error, :invalid_delivery_resync} =
               DeliveryStates.resync("recipient", "generation", self(), 1, ranges, name)
    end

    assert {:error, :stale_delivery_owner} =
             DeliveryStates.resync("recipient", "old", self(), 1, [[1, 1]], name)

    assert {:error, :stale_delivery_owner} =
             DeliveryStates.resync("recipient", "generation", :wrong_owner, 1, [[1, 1]], name)

    assert {:error, :stale_delivery_owner} = DeliveryStates.ack("recipient", 1, name)
    assert %{acked_seq: 0, lost_count: 0} = DeliveryStates.get("recipient", name)
    DeliveryStates.bind_resync("recipient", "new", self(), name)

    assert {:error, :stale_delivery_owner} =
             DeliveryStates.acknowledge("recipient", "generation", self(), 1, name)

    assert %{acked_seq: 1, lost_count: 0} = DeliveryStates.get("recipient", name)
    DeliveryStates.bind("legacy", "generation", name)
    DeliveryStates.issue("legacy", name)

    assert {:error, :stale_delivery_owner} =
             DeliveryStates.resync("legacy", "generation", self(), 1, [[1, 1]], name)

    refute Map.has_key?(DeliveryStates.get("legacy", name), :lost_count)
  end

  test "whole-generation retirement is owner and generation fenced", %{name: name} do
    owner = self()
    DeliveryStates.bind_resync("recipient", "generation", owner, name)

    assert 1 =
             DeliveryStates.issue_synthetic(
               "recipient",
               %{sender: "sender", conversation_id: "cid", turn_number: 1, kind: "request"},
               name
             )

    assert 2 = DeliveryStates.issue("recipient", name)

    assert {:error, :stale_delivery_owner} =
             DeliveryStates.retire_owned_generation("recipient", "old", owner, name)

    assert {:error, :stale_delivery_owner} =
             DeliveryStates.retire_owned_generation("recipient", "generation", :stale, name)

    assert %{acked_seq: 0, lost_count: 0} = DeliveryStates.get("recipient", name)

    assert {:ok,
            %{acked_seq: 2, issued_seq: 2, pending_since: nil, lost_count: 2, last_loss: loss}} =
             DeliveryStates.retire_owned_generation("recipient", "generation", owner, name)

    assert loss.reason == "interrupted"

    assert [%{reason: "interrupted", recipient: "recipient"}] =
             DeliveryStates.pending_losses(name)
  end

  test "a superseded generation retains one interrupted loss in either retirement order", %{
    name: name
  } do
    for order <- [:retire_before_bind, :bind_before_retire] do
      recipient = "watchdog-#{order}"
      owner = self()
      DeliveryStates.bind_resync(recipient, "old", owner, name)

      assert 1 =
               DeliveryStates.issue_synthetic(
                 recipient,
                 %{sender: "sender", conversation_id: recipient, turn_number: 1},
                 name
               )

      if order == :retire_before_bind do
        assert {:ok, %{acked_seq: 1}} =
                 DeliveryStates.retire(recipient, "old", owner, 1, [[1, 1]], name)
      end

      assert {%{issued_seq: 1, acked_seq: 1}, _token} =
               DeliveryStates.bind_resync(recipient, "new", owner, name)

      assert {:error, :stale_delivery_owner} =
               DeliveryStates.retire(recipient, "old", owner, 1, [[1, 1]], name)

      assert [%{generation: "old", seq: 1, reason: "interrupted"}] =
               Enum.filter(DeliveryStates.pending_losses(name), &(&1.recipient == recipient))

      assert {:ok, %{stages: %{"lost" => _}}} =
               DeliveryStates.message_status("sender", recipient, 1, name)
    end
  end

  test "same generation reconnect retains a real gap; new process generation abandons it", %{
    name: name
  } do
    assert %{issued_seq: 0, acked_seq: 0, pending_since: nil} =
             DeliveryStates.bind("momo", "generation-a", name)

    assert 1 = DeliveryStates.issue("momo", name)

    assert %{issued_seq: 1, acked_seq: 0, pending_since: pending} =
             DeliveryStates.get("momo", name)

    assert %{issued_seq: 1, acked_seq: 0, pending_since: ^pending} =
             DeliveryStates.bind("momo", "generation-a", name)

    assert %{issued_seq: 1, acked_seq: 1, pending_since: nil} =
             DeliveryStates.bind("momo", "generation-b", name)
  end

  test "ack is bounded and does not slide first pending timestamp", %{name: name} do
    DeliveryStates.bind("momo", "generation-a", name)
    assert 1 = DeliveryStates.issue("momo", name)
    assert %{pending_since: pending} = DeliveryStates.get("momo", name)
    assert 2 = DeliveryStates.issue("momo", name)

    assert %{issued_seq: 2, acked_seq: 1, pending_since: ^pending} =
             DeliveryStates.ack("momo", 1, name)

    assert %{issued_seq: 2, acked_seq: 1, pending_since: ^pending} =
             DeliveryStates.ack("momo", 99, name)

    assert %{issued_seq: 2, acked_seq: 2, pending_since: nil} =
             DeliveryStates.ack("momo", 2, name)
  end

  test "restart preserves a pending observation instead of turning it into healthy", %{
    name: name,
    path: path
  } do
    DeliveryStates.bind("momo", "generation-a", name)
    assert 1 = DeliveryStates.issue("momo", name)
    assert %{pending_since: pending} = DeliveryStates.get("momo", name)

    GenServer.stop(Process.whereis(name))
    {:ok, _} = DeliveryStates.start_link(name: name, path: path)

    assert %{issued_seq: 1, acked_seq: 0, pending_since: ^pending} =
             DeliveryStates.get("momo", name)
  end

  test "wire projection は store を変えずに実運用上限へ収める", %{name: name} do
    for n <- 1..201 do
      id = "agent-#{String.pad_leading(Integer.to_string(n), 3, "0")}"
      assert %{issued_seq: 0} = DeliveryStates.bind(id, "generation-#{n}", name)
    end

    {projection, incomplete?} = DeliveryStates.wire_projection(name)

    assert map_size(DeliveryStates.all(name)) == 201
    assert incomplete?
    assert map_size(projection) == 200
    assert Map.has_key?(projection, "agent-001")
    refute Map.has_key?(projection, "agent-201")
  end

  test "wire projection は接続中または未確認 gap の delivery を優先し、省略を明示する" do
    historical =
      Map.new(1..200, fn n ->
        id = "agent-#{String.pad_leading(Integer.to_string(n), 3, "0")}"
        {id, %{issued_seq: 4, acked_seq: 4, pending_since: nil}}
      end)

    deliveries =
      historical
      |> Map.put("z-live", %{issued_seq: 2, acked_seq: 2, pending_since: nil})
      |> Map.put("z-gap", %{issued_seq: 3, acked_seq: 2, pending_since: "2026-08-28T00:00:00Z"})

    {projection, incomplete?} =
      DeliveryStates.wire_projection(deliveries, MapSet.new(["z-live"]))

    assert incomplete?
    assert map_size(projection) == 200
    assert Map.has_key?(projection, "z-live")
    assert Map.has_key?(projection, "z-gap")
    refute Map.has_key?(projection, "agent-200")
  end

  describe "records ending on unknown are terminal for retention" do
    setup %{name: name} do
      owner = self()
      DeliveryStates.bind_resync("recipient", "generation", owner, name)
      incarnation = DeliveryStates.incarnation("recipient", name)
      %{owner: owner, incarnation: incarnation, key: {"recipient", incarnation}}
    end

    test "an unknown-ending record expires on the terminal schedule, a queued one does not",
         %{name: name} = ctx do
      unknown = retention_record(ctx, "unknown-cid", ["queued", "unknown"])
      queued = retention_record(ctx, "queued-cid", ["queued"])

      assert "unknown" == internal_record(name, ctx.key, unknown).last_stage
      assert {:ok, reply} = DeliveryStates.message_status("sender", "queued-cid", 1, name)
      refute Map.has_key?(reply, :last_stage)

      age_records(name, ctx.key, [unknown, queued], 2)

      assert {:ok, %{status: "expired"}} =
               DeliveryStates.message_status("sender", "unknown-cid", 1, name)

      assert {:ok, %{stages: %{"queued" => _}}} =
               DeliveryStates.message_status("sender", "queued-cid", 1, name)
    end

    test "a later report after unknown keeps the record non-terminal", %{name: name} = ctx do
      submitted = retention_record(ctx, "submitted-cid", ["queued", "unknown", "submitted"])
      repeated = retention_record(ctx, "repeated-cid", ["queued", "unknown", "queued"])
      age_records(name, ctx.key, [submitted, repeated], 2)

      assert {:ok, %{stages: %{"unknown" => _, "submitted" => _}}} =
               DeliveryStates.message_status("sender", "submitted-cid", 1, name)

      assert {:ok, %{stages: %{"unknown" => _, "queued" => _}}} =
               DeliveryStates.message_status("sender", "repeated-cid", 1, name)
    end

    test "settled still expires on the terminal schedule", %{name: name} = ctx do
      settled = retention_record(ctx, "settled-cid", ["queued", "settled"])
      age_records(name, ctx.key, [settled], 2)

      assert {:ok, %{status: "expired"}} =
               DeliveryStates.message_status("sender", "settled-cid", 1, name)
    end

    test "a record persisted without last_stage keeps the settled/lost rule",
         %{name: name} = ctx do
      legacy = retention_record(ctx, "legacy-cid", ["queued", "unknown"])

      :sys.replace_state(name, fn state ->
        drop = &Map.delete(&1, :last_stage)
        entry = state.entries["recipient"]
        entry = update_in(entry.stage_history[ctx.key][legacy], drop)
        stages = state.stages

        %{
          state
          | entries: Map.put(state.entries, "recipient", entry),
            stages: update_in(stages[ctx.key][legacy], drop)
        }
      end)

      age_records(name, ctx.key, [legacy], 2)

      assert {:ok, %{stages: %{"unknown" => _}}} =
               DeliveryStates.message_status("sender", "legacy-cid", 1, name)
    end

    test "at the cap an unknown-ending record is dropped before an older non-terminal one",
         %{name: name} = ctx do
      previous = Application.fetch_env!(:kaoiro_server, :delivery_intent)

      Application.put_env(
        :kaoiro_server,
        :delivery_intent,
        Keyword.put(previous, :delivery_stage_max_records, 2)
      )

      on_exit(fn -> Application.put_env(:kaoiro_server, :delivery_intent, previous) end)

      older = retention_record(ctx, "older-cid", ["queued"])
      unknown = retention_record(ctx, "newer-unknown-cid", ["queued", "unknown"])
      age_records(name, ctx.key, [older], 0.5)
      age_records(name, ctx.key, [unknown], 0.25)
      retention_record(ctx, "third-cid", [])

      assert {:ok, %{status: "expired"}} =
               DeliveryStates.message_status("sender", "newer-unknown-cid", 1, name)

      assert {:ok, %{stages: %{"queued" => _}}} =
               DeliveryStates.message_status("sender", "older-cid", 1, name)
    end

    test "last_stage survives DETS persistence and a restart", %{name: name, path: path} = ctx do
      unknown = retention_record(ctx, "persisted-cid", ["queued", "unknown"])

      GenServer.stop(Process.whereis(name))
      {:ok, ^name} = :dets.open_file(name, file: String.to_charlist(path))
      [{"recipient", _, _, _, _, recovery}] = :dets.lookup(name, "recipient")
      assert "unknown" == recovery.stage_history[ctx.key][unknown].last_stage
      :ok = :dets.close(name)

      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert "unknown" == internal_record(name, ctx.key, unknown).last_stage
      age_records(name, ctx.key, [unknown], 2)

      assert {:ok, %{status: "expired"}} =
               DeliveryStates.message_status("sender", "persisted-cid", 1, name)
    end
  end

  test "only a fenced, possibly written early steer resolves an unknown without loss", %{
    name: name,
    path: path
  } do
    recipient = "phase3-recipient"
    owner = self()
    DeliveryStates.bind_resync(recipient, "generation", owner, name)
    incarnation = DeliveryStates.incarnation(recipient, name)
    at = DateTime.utc_now() |> DateTime.to_iso8601()

    assert 1 =
             DeliveryStates.issue_synthetic(
               recipient,
               %{sender: "sender", conversation_id: "phase3", turn_number: 1, mode: "early"},
               name
             )

    base = %{
      "incarnation" => incarnation,
      "generation" => "generation",
      "delivery_seq" => 1,
      "mode" => "early",
      "at" => at
    }

    for changed <- [
          Map.merge(base, %{"stage" => "unknown", "reason" => "turn_steer_timeout"}),
          Map.merge(base, %{
            "stage" => "unknown",
            "handoff" => "turn_steer_write_uncertain",
            "reason" => "arbitrary"
          }),
          Map.merge(base, %{
            "stage" => "unknown",
            "handoff" => "turn_steer_write_uncertain",
            "reason" => "turn_steer_timeout",
            "generation" => "old"
          }),
          Map.merge(base, %{
            "stage" => "unknown",
            "handoff" => "turn_steer_write_uncertain",
            "reason" => "turn_steer_timeout",
            "incarnation" => "old"
          })
        ] do
      assert {:error, _} =
               DeliveryStates.report_stage(recipient, "generation", owner, changed, name)
    end

    uncertain =
      Map.merge(base, %{
        "stage" => "unknown",
        "handoff" => "turn_steer_write_uncertain",
        "reason" => "turn_steer_timeout"
      })

    assert {:error, _} =
             DeliveryStates.report_stage(
               recipient,
               "generation",
               spawn(fn -> :ok end),
               uncertain,
               name
             )

    assert :ok = DeliveryStates.report_stage(recipient, "generation", owner, uncertain, name)

    assert {:error, :invalid_delivery_stage} =
             DeliveryStates.report_stage(
               recipient,
               "generation",
               owner,
               Map.merge(base, %{"stage" => "settled", "reason" => "turn_end"}),
               name
             )

    assert :ok = DeliveryStates.report_stage(recipient, "generation", owner, uncertain, name)

    assert %{uncertain_count: 1, lost_count: 0, last_uncertain: %{delivery_seq: 1}} =
             DeliveryStates.get(recipient, name)

    entry = :sys.get_state(name).entries[recipient]
    assert 1 in entry.resolved
    refute Map.has_key?(entry.metadata, 1)

    assert {:error, :invalid_delivery_stage} =
             DeliveryStates.report_stage(
               recipient,
               "generation",
               owner,
               Map.put(uncertain, "reason", "turn_steer_disconnected"),
               name
             )

    DeliveryStates.bind_resync(recipient, "new-generation", owner, name)
    assert %{uncertain_count: 1, lost_count: 0} = DeliveryStates.get(recipient, name)

    GenServer.stop(Process.whereis(name))
    {:ok, _} = DeliveryStates.start_link(name: name, path: path)

    assert {%{uncertain_count: 1, last_uncertain: %{reason: "turn_steer_timeout"}}, _token} =
             DeliveryStates.bind_resync(recipient, "new-generation", owner, name)

    expired_at = DateTime.utc_now() |> DateTime.add(-7_200, :second) |> DateTime.to_iso8601()
    key = {recipient, incarnation}

    :sys.replace_state(name, fn state ->
      entry = state.entries[recipient]
      entry = put_in(entry.stage_history[key][1].changed_at, expired_at)

      %{
        state
        | entries: Map.put(state.entries, recipient, entry),
          stages: put_in(state.stages[key][1].changed_at, expired_at)
      }
    end)

    assert {:ok, %{status: "expired"}} =
             DeliveryStates.message_status("sender", "phase3", 1, name)

    assert %{uncertain_count: 1, lost_count: 0} = DeliveryStates.get(recipient, name)

    assert :ok = DeliveryStates.delete(recipient, name)

    assert {%{uncertain_count: 0, last_uncertain: nil}, _token} =
             DeliveryStates.bind_resync(recipient, "fresh", owner, name)
  end

  test "an older persisted ledger initializes uncertainty without inventing a history count", %{
    name: name,
    path: path
  } do
    recipient = "phase3-old-format"
    owner = self()

    assert {%{uncertain_count: 0}, _token} =
             DeliveryStates.bind_resync(recipient, "generation", owner, name)

    GenServer.stop(Process.whereis(name))
    {:ok, ^name} = :dets.open_file(name, file: String.to_charlist(path))

    [{^recipient, generation, issued, acked, pending_since, recovery}] =
      :dets.lookup(name, recipient)

    :ok =
      :dets.insert(
        name,
        {recipient, generation, issued, acked, pending_since,
         Map.drop(recovery, [:uncertain_count, :last_uncertain])}
      )

    :ok = :dets.sync(name)
    :ok = :dets.close(name)

    {:ok, _} = DeliveryStates.start_link(name: name, path: path)

    assert {%{uncertain_count: 0, last_uncertain: nil}, _token} =
             DeliveryStates.bind_resync(recipient, "generation", owner, name)
  end

  test "post-submission uncertainty counts once and legacy unknown remains history-only", %{
    name: name
  } do
    recipient = "phase3-submitted"
    owner = self()
    DeliveryStates.bind_resync(recipient, "generation", owner, name)
    incarnation = DeliveryStates.incarnation(recipient, name)
    at = DateTime.utc_now() |> DateTime.to_iso8601()

    for {seq, mode} <- [{1, "early"}, {2, "normal"}] do
      assert ^seq =
               DeliveryStates.issue_synthetic(
                 recipient,
                 %{
                   sender: "sender",
                   conversation_id: "phase3-#{seq}",
                   turn_number: seq,
                   mode: mode
                 },
                 name
               )
    end

    base = %{
      "incarnation" => incarnation,
      "generation" => "generation",
      "at" => at
    }

    submitted =
      Map.merge(base, %{
        "delivery_seq" => 1,
        "stage" => "submitted",
        "mode" => "early",
        "handoff" => "turn_steer_accepted"
      })

    assert :ok = DeliveryStates.report_stage(recipient, "generation", owner, submitted, name)

    uncertain =
      Map.merge(base, %{
        "delivery_seq" => 1,
        "stage" => "unknown",
        "mode" => "early",
        "reason" => "turn_steer_not_observed"
      })

    assert :ok = DeliveryStates.report_stage(recipient, "generation", owner, uncertain, name)
    assert :ok = DeliveryStates.report_stage(recipient, "generation", owner, uncertain, name)

    legacy =
      Map.merge(base, %{
        "delivery_seq" => 2,
        "stage" => "unknown",
        "mode" => "normal",
        "reason" => "legacy_timeout"
      })

    assert :ok = DeliveryStates.report_stage(recipient, "generation", owner, legacy, name)

    entry = :sys.get_state(name).entries[recipient]
    assert entry.resolved == [1]
    assert Map.has_key?(entry.metadata, 2)
    assert %{uncertain_count: 1, lost_count: 0} = DeliveryStates.get(recipient, name)

    assert {:error, :invalid_delivery_stage} =
             DeliveryStates.report_stage(
               recipient,
               "generation",
               owner,
               Map.put(uncertain, "reason", "turn_steer_item_conflict"),
               name
             )
  end

  # Issues one synthetic delivery for `cid` and reports `stages` in order.
  defp retention_record(%{owner: owner, incarnation: incarnation} = ctx, cid, stages) do
    name = ctx.name

    seq =
      DeliveryStates.issue_synthetic(
        "recipient",
        %{sender: "sender", conversation_id: cid, turn_number: 1},
        name
      )

    for stage <- stages do
      report =
        %{
          "incarnation" => incarnation,
          "generation" => "generation",
          "delivery_seq" => seq,
          "stage" => stage,
          "at" => DateTime.utc_now() |> DateTime.to_iso8601()
        }
        |> Map.merge(if(stage == "submitted", do: %{"handoff" => "prompt_hook"}, else: %{}))

      assert :ok = DeliveryStates.report_stage("recipient", "generation", owner, report, name)
    end

    seq
  end

  defp internal_record(name, key, seq),
    do: :sys.get_state(name).entries["recipient"].stage_history[key][seq]

  # Moves `changed_at` back by `hours` in both copies the store keeps.
  defp age_records(name, key, seqs, hours) do
    at =
      DateTime.utc_now()
      |> DateTime.add(-round(hours * 3_600_000), :millisecond)
      |> DateTime.to_iso8601()

    :sys.replace_state(name, fn state ->
      Enum.reduce(seqs, state, fn seq, state ->
        entry = state.entries["recipient"]
        entry = put_in(entry.stage_history[key][seq].changed_at, at)
        stages = state.stages

        %{
          state
          | entries: Map.put(state.entries, "recipient", entry),
            stages: put_in(stages[key][seq].changed_at, at)
        }
      end)
    end)
  end

  describe "a retirement and its loss intents" do
    @descriptor %{sender: "sender", conversation_id: "cid", turn_number: 1, kind: "request"}

    test "writes each intent as its own object before the recipient entry", %{name: name} do
      owner = self()
      DeliveryStates.bind_resync("recipient", "generation", owner, name)
      assert 1 = DeliveryStates.issue_synthetic("recipient", @descriptor, name)
      assert 2 = DeliveryStates.issue_synthetic("recipient", @descriptor, name)

      parent = self()

      tracer =
        spawn(fn ->
          for _ <- 1..3 do
            receive do
              event -> send(parent, {:dets_trace, event})
            end
          end
        end)

      pid = Process.whereis(name)
      :erlang.trace_pattern({:dets, :insert, 2}, true, [])
      :erlang.trace(pid, true, [:call, {:tracer, tracer}])

      try do
        assert {:ok, %{lost_count: 2}} =
                 DeliveryStates.retire("recipient", "generation", owner, 2, [[1, 2]], name)

        objects =
          for _ <- 1..3 do
            assert_receive {:dets_trace, {:trace, ^pid, :call, {:dets, :insert, [^name, object]}}}
            object
          end

        assert [{{:loss, _}, %{seq: 1}}, {{:loss, _}, %{seq: 2}}, entry] = objects
        assert elem(entry, 0) == "recipient"
      after
        :erlang.trace(pid, false, [:call])
        :erlang.trace_pattern({:dets, :insert, 2}, false, [])
      end
    end

    test "an intent whose retirement never committed is deleted at restart", %{
      name: name,
      path: path
    } do
      loss = uncommitted_retirement(name, path, "recipient")
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)

      assert DeliveryStates.pending_losses(name) == []
      assert %{acked_seq: 0, lost_count: 0} = DeliveryStates.get("recipient", name)

      # Once the delivery is acknowledged the entry no longer holds its
      # metadata; an intent left on disk would then look committed.
      DeliveryStates.bind_resync("recipient", "generation", self(), name)

      assert %{acked_seq: 1} =
               DeliveryStates.acknowledge("recipient", "generation", self(), 1, name)

      GenServer.stop(Process.whereis(name))
      assert raw(name, path, &:dets.lookup(&1, {:loss, loss.id})) == []
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert DeliveryStates.pending_losses(name) == []
    end

    test "the wrapper's resent retire rebuilds the dropped intent exactly once", %{
      name: name,
      path: path
    } do
      loss = uncommitted_retirement(name, path, "recipient")
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert DeliveryStates.pending_losses(name) == []

      DeliveryStates.bind_resync("recipient", "generation", self(), name)

      assert {:ok, %{acked_seq: 1, lost_count: 1}} =
               DeliveryStates.retire("recipient", "generation", self(), 1, [[1, 1]], name)

      assert DeliveryStates.pending_losses(name) == [loss]
    end

    test "a bind under another generation rebuilds the dropped intent exactly once", %{
      name: name,
      path: path
    } do
      loss = uncommitted_retirement(name, path, "recipient")
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert DeliveryStates.pending_losses(name) == []

      DeliveryStates.bind_resync("recipient", "replacement", self(), name)

      assert DeliveryStates.pending_losses(name) == [loss]
    end

    test "a committed intent survives a restart", %{name: name, path: path} do
      loss = committed_retirement(name, "recipient")
      GenServer.stop(Process.whereis(name))
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)

      assert DeliveryStates.pending_losses(name) == [loss]
    end

    test "an intent outlives its recipient's entry", %{name: name, path: path} do
      loss = committed_retirement(name, "recipient")
      assert :ok = DeliveryStates.delete("recipient", name)
      GenServer.stop(Process.whereis(name))
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)

      assert DeliveryStates.pending_losses(name) == [loss]
    end

    test "an intent survives a recreated entry that reissues the same sequence", %{
      name: name,
      path: path
    } do
      loss = committed_retirement(name, "recipient")
      assert :ok = DeliveryStates.delete("recipient", name)
      DeliveryStates.bind_resync("recipient", "generation", self(), name)

      # The recreated entry has issued nothing yet, so the intent's sequence
      # is above its issued_seq under the same generation name. Its other
      # incarnation keeps the intent committed (issue 1748).
      GenServer.stop(Process.whereis(name))
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert DeliveryStates.pending_losses(name) == [loss]

      assert 1 = DeliveryStates.issue_synthetic("recipient", @descriptor, name)
      GenServer.stop(Process.whereis(name))
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)

      assert DeliveryStates.pending_losses(name) == [loss]
    end

    test "an issue-time retirement whose entry never committed leaves no intent", %{
      name: name,
      path: path
    } do
      owner = self()
      DeliveryStates.bind_resync("recipient", "generation", owner, name)

      assert {:ok, _} =
               DeliveryStates.retire_owned_generation("recipient", "generation", owner, name)

      GenServer.stop(Process.whereis(name))
      [before_issue] = raw(name, path, &:dets.lookup(&1, "recipient"))

      # The mark is read back, so this issue is retired with the generation.
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert 1 = DeliveryStates.issue_synthetic("recipient", @descriptor, name)
      assert [%{seq: 1} = loss] = DeliveryStates.pending_losses(name)

      # A crash between the intent and the entry: the entry never issued 1.
      GenServer.stop(Process.whereis(name))
      raw(name, path, &:dets.insert(&1, before_issue))
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert DeliveryStates.pending_losses(name) == []
      assert %{issued_seq: 0} = DeliveryStates.get("recipient", name)

      # The row is gone before the sequence is issued again.
      GenServer.stop(Process.whereis(name))
      assert raw(name, path, &:dets.lookup(&1, {:loss, loss.id})) == []
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert 1 = DeliveryStates.issue_synthetic("recipient", @descriptor, name)
      assert [%{seq: 1}] = DeliveryStates.pending_losses(name)
    end

    test "a retired loss notice that never committed is rebuilt under the original id", %{
      name: name,
      path: path
    } do
      original = committed_retirement(name, "recipient")

      # The dispatcher delivers the notice to the sender as a synthetic
      # delivery that carries the original loss id.
      notice = Map.put(@descriptor, :loss_id, original.id)
      DeliveryStates.bind_resync("sender", "sender-generation", self(), name)
      assert 1 = DeliveryStates.issue_synthetic("sender", notice, name)
      GenServer.stop(Process.whereis(name))
      [before_retirement] = raw(name, path, &:dets.lookup(&1, "sender"))

      # Retiring the notice overwrites the original intent under the same key.
      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      DeliveryStates.bind_resync("sender", "sender-generation", self(), name)

      assert {:ok, _} =
               DeliveryStates.retire("sender", "sender-generation", self(), 1, [[1, 1]], name)

      assert [%{id: id, revision: revision, recipient: "sender"} = replacement] =
               DeliveryStates.pending_losses(name)

      assert id == original.id
      assert revision != original.revision
      GenServer.stop(Process.whereis(name))
      raw(name, path, &:dets.insert(&1, before_retirement))

      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert DeliveryStates.pending_losses(name) == []

      DeliveryStates.bind_resync("sender", "sender-generation", self(), name)

      assert {:ok, _} =
               DeliveryStates.retire("sender", "sender-generation", self(), 1, [[1, 1]], name)

      assert DeliveryStates.pending_losses(name) == [replacement]
    end
  end

  defp raw(name, path, fun) do
    {:ok, table} = :dets.open_file(:"#{name}_raw", file: String.to_charlist(path))

    try do
      fun.(table)
    after
      :dets.close(table)
    end
  end

  # Issues seq 1 to `recipient` and retires it, leaving one committed intent.
  defp committed_retirement(name, recipient) do
    DeliveryStates.bind_resync(recipient, "generation", self(), name)
    assert 1 = DeliveryStates.issue_synthetic(recipient, @descriptor, name)

    assert {:ok, %{acked_seq: 1, lost_count: 1}} =
             DeliveryStates.retire(recipient, "generation", self(), 1, [[1, 1]], name)

    assert [loss] = DeliveryStates.pending_losses(name)
    loss
  end

  # Leaves the store stopped with the state a crash between the intent write
  # and the entry write produces: the intent on disk, the entry not retired.
  defp uncommitted_retirement(name, path, recipient) do
    DeliveryStates.bind_resync(recipient, "generation", self(), name)
    assert 1 = DeliveryStates.issue_synthetic(recipient, @descriptor, name)
    GenServer.stop(Process.whereis(name))
    [before_retirement] = raw(name, path, &:dets.lookup(&1, recipient))

    {:ok, _} = DeliveryStates.start_link(name: name, path: path)
    DeliveryStates.bind_resync(recipient, "generation", self(), name)

    assert {:ok, _} =
             DeliveryStates.retire(recipient, "generation", self(), 1, [[1, 1]], name)

    assert [loss] = DeliveryStates.pending_losses(name)
    GenServer.stop(Process.whereis(name))
    raw(name, path, &:dets.insert(&1, before_retirement))
    loss
  end

  describe "binding token (issue #512)" do
    @gen "generation"

    # Restarts the isolated ledger the way `setup` started it (linked, not
    # supervised): a test here restarts it more than once, and a supervised
    # child would be restarted by the test supervisor on the first stop and
    # then collide with the next start. `setup`'s `on_exit` stops the last one.
    defp restart_ledger(name, path) do
      GenServer.stop(Process.whereis(name))
      {:ok, _pid} = DeliveryStates.start_link(name: name, path: path)
      :ok
    end

    defp bound_with_issued(name, owner \\ self()) do
      {%{issued_seq: 0}, token} = DeliveryStates.bind_resync("recipient", @gen, owner, name)
      assert is_binary(token) and byte_size(token) == 32

      assert 1 =
               DeliveryStates.issue_synthetic(
                 "recipient",
                 %{sender: "sender", conversation_id: "cid", turn_number: 1, kind: "request"},
                 name
               )

      assert 2 = DeliveryStates.issue("recipient", name)
      assert 3 = DeliveryStates.issue("recipient", name)
      token
    end

    defp stage_report(name, seq, stage) do
      %{
        "version" => "0",
        "generation" => @gen,
        "incarnation" => DeliveryStates.incarnation("recipient", name),
        "delivery_seq" => seq,
        "stage" => stage,
        "at" => DateTime.utc_now() |> DateTime.to_iso8601(),
        "handoff" => "tool_result"
      }
    end

    test "the bound channel's token is accepted after a restart and leaves no owner", %{
      name: name,
      path: path
    } do
      token = bound_with_issued(name)
      restart_ledger(name, path)
      assert :sys.get_state(name).owners == %{}

      assert %{acked_seq: 1} =
               DeliveryStates.acknowledge("recipient", @gen, {self(), token}, 1, name)

      assert :sys.get_state(name).owners["recipient"] == nil
    end

    test "a wrong token is rejected after a restart and changes nothing", %{
      name: name,
      path: path
    } do
      _token = bound_with_issued(name)
      restart_ledger(name, path)
      before = DeliveryStates.get("recipient", name)
      wrong = :crypto.strong_rand_bytes(32)

      assert {:error, :stale_delivery_owner} =
               DeliveryStates.acknowledge("recipient", @gen, {self(), wrong}, 1, name)

      assert DeliveryStates.get("recipient", name) == before
    end

    test "a persisted row without a token rejects the tuple shape until a rebind", %{
      name: name,
      path: path
    } do
      token = bound_with_issued(name)
      GenServer.stop(Process.whereis(name))
      {:ok, ^name} = :dets.open_file(name, file: String.to_charlist(path))
      [row] = :dets.lookup(name, "recipient")
      assert Map.has_key?(elem(row, 5), :binding_token)
      :ok = :dets.insert(name, put_elem(row, 5, Map.delete(elem(row, 5), :binding_token)))
      :ok = :dets.sync(name)
      :ok = :dets.close(name)
      start_supervised!({DeliveryStates, name: name, path: path})
      refute Map.has_key?(:sys.get_state(name).entries["recipient"], :binding_token)

      assert {:error, :stale_delivery_owner} =
               DeliveryStates.acknowledge("recipient", @gen, {self(), token}, 1, name)

      {%{issued_seq: 3}, fresh} = DeliveryStates.bind_resync("recipient", @gen, self(), name)

      assert %{acked_seq: 1} =
               DeliveryStates.acknowledge("recipient", @gen, {self(), fresh}, 1, name)
    end

    test "every bind mints a new token and the previous one stops working", %{name: name} do
      first = bound_with_issued(name)
      {%{issued_seq: 3}, second} = DeliveryStates.bind_resync("recipient", @gen, self(), name)
      refute first == second

      assert {:error, :stale_delivery_owner} =
               DeliveryStates.acknowledge("recipient", @gen, {self(), first}, 1, name)

      assert %{acked_seq: 1} =
               DeliveryStates.acknowledge("recipient", @gen, {self(), second}, 1, name)
    end

    test "the bare pid shape and a non-pid tuple are never accepted on an empty owners", %{
      name: name,
      path: path
    } do
      token = bound_with_issued(name)
      restart_ledger(name, path)
      before = DeliveryStates.get("recipient", name)

      # A bare `nil` equals the empty owner cache and must not count as the
      # recorded owner; neither may any other non-pid term.
      for owner <- [self(), nil, :not_an_owner, "owner", {nil, token}, {:not_a_pid, token}] do
        assert {:error, :stale_delivery_owner} =
                 DeliveryStates.acknowledge("recipient", @gen, owner, 1, name)

        assert {:error, :stale_delivery_owner} =
                 DeliveryStates.resync("recipient", @gen, owner, 3, [[2, 2]], name)

        assert {:error, :stale_delivery_owner} =
                 DeliveryStates.retire_owned_generation("recipient", @gen, owner, name)

        refute DeliveryStates.owns_delivery?(
                 "recipient",
                 @gen,
                 owner,
                 DeliveryStates.incarnation("recipient", name),
                 name
               )
      end

      assert DeliveryStates.get("recipient", name) == before
      assert :sys.get_state(name).owners["recipient"] == nil
    end

    test "a bare nil or atom is rejected while an owner is recorded", %{name: name} do
      _token = bound_with_issued(name)
      before = DeliveryStates.get("recipient", name)

      for owner <- [nil, :not_an_owner] do
        assert {:error, :stale_delivery_owner} =
                 DeliveryStates.acknowledge("recipient", @gen, owner, 1, name)
      end

      assert DeliveryStates.get("recipient", name) == before
      assert %{acked_seq: 1} = DeliveryStates.acknowledge("recipient", @gen, self(), 1, name)
    end

    test "a recorded live owner rejects another pid even with the right token", %{name: name} do
      other = spawn(fn -> receive do: (:stop -> :ok) end)
      on_exit(fn -> send(other, :stop) end)
      token = bound_with_issued(name, other)

      assert {:error, :stale_delivery_owner} =
               DeliveryStates.acknowledge("recipient", @gen, {self(), token}, 1, name)

      assert %{acked_seq: 1} =
               DeliveryStates.acknowledge("recipient", @gen, {other, token}, 1, name)
    end

    test "each fenced call accepts the tuple shape after a restart", %{name: name, path: path} do
      token = bound_with_issued(name)
      restart_ledger(name, path)
      owner = {self(), token}

      assert :ok =
               DeliveryStates.report_stage(
                 "recipient",
                 @gen,
                 owner,
                 stage_report(name, 1, "submitted"),
                 name
               )

      incarnation = DeliveryStates.incarnation("recipient", name)
      stages = :sys.get_state(name).stages
      assert stages[{"recipient", incarnation}][1].last_stage == "submitted"
      assert 1 in :sys.get_state(name).entries["recipient"].resolved
      assert DeliveryStates.owns_delivery?("recipient", @gen, owner, incarnation, name)
      refute DeliveryStates.owns_delivery?("recipient", @gen, owner, "other-incarnation", name)

      assert {:ok, %{lost_count: 1}} =
               DeliveryStates.resync("recipient", @gen, owner, 3, [[2, 2]], name)

      restart_ledger(name, path)

      assert {:ok, %{lost_count: 2}} =
               DeliveryStates.retire("recipient", @gen, owner, 3, [[3, 3]], name)

      assert 4 = DeliveryStates.issue("recipient", name)
      restart_ledger(name, path)

      assert {:ok, %{acked_seq: 4, lost_count: 3}} =
               DeliveryStates.retire_owned_generation("recipient", @gen, owner, name)
    end
  end

  @tag :issue_382
  test "checks exact live evidence without borrowing retained history", %{name: name} do
    recipient = "closeproof.recipient"
    sender = "closeproof.sender"
    cid = "c"
    slot = {sender, recipient, 1}
    owner = self()

    issue = fn generation ->
      {_, token} = DeliveryStates.bind_resync(recipient, generation, owner, name)
      {:ok, reservation} = DeliveryStates.reserve(recipient, owner, name)

      {seq, {^recipient, incarnation, ^generation, seq} = identity} =
        DeliveryStates.issue_reserved_with_identity(
          recipient,
          reservation,
          %{sender: sender, conversation_id: cid, turn_number: 1},
          name
        )

      {{recipient, generation, {owner, token}, incarnation}, identity, seq}
    end

    report = fn {_, generation, owner_token, incarnation}, seq, fields ->
      :ok =
        DeliveryStates.report_stage(
          recipient,
          generation,
          owner_token,
          Map.merge(fields, %{
            "at" => DateTime.utc_now() |> DateTime.to_iso8601(),
            "incarnation" => incarnation,
            "generation" => generation,
            "delivery_seq" => seq
          }),
          name
        )
    end

    {old_binding, old_identity, old_seq} = issue.("old")
    report.(old_binding, old_seq, %{"stage" => "submitted", "handoff" => "prompt_hook"})

    assert :ok =
             DeliveryStates.confirm_conversation_handoffs(
               old_binding,
               cid,
               %{slot => old_identity},
               name
             )

    {binding, identity, seq} = issue.("current")

    assert {:error, :conversation_delivery_unconfirmed} =
             DeliveryStates.confirm_conversation_handoffs(binding, cid, %{slot => identity}, name)

    report.(binding, seq, %{"stage" => "submitted", "handoff" => "turn_steer_accepted"})

    assert {:error, :conversation_delivery_unconfirmed} =
             DeliveryStates.confirm_conversation_handoffs(binding, cid, %{slot => identity}, name)

    report.(binding, seq, %{"stage" => "settled", "reason" => "turn_end"})

    assert :ok =
             DeliveryStates.confirm_conversation_handoffs(binding, cid, %{slot => identity}, name)

    report.(binding, seq, %{"stage" => "settled", "reason" => "terminal_skip"})

    assert {:error, :conversation_delivery_unconfirmed} =
             DeliveryStates.confirm_conversation_handoffs(binding, cid, %{slot => identity}, name)

    wrong_identity = put_elem(old_identity, 2, "current")

    assert {:error, :conversation_delivery_unconfirmed} =
             DeliveryStates.confirm_conversation_handoffs(
               binding,
               cid,
               %{slot => wrong_identity},
               name
             )

    assert {:error, :stale_channel} =
             DeliveryStates.confirm_conversation_handoffs(
               old_binding,
               cid,
               %{slot => old_identity},
               name
             )
  end

  describe "digest notices (issue 1725)" do
    @digest_old "generation-old"
    @digest_new "generation-new"

    defp notice(kind, subject, cid),
      do: %{synthetic: true, kind: kind, subject: subject, conversation_id: cid}

    # Issues the descriptors on the recipient's old generation, then rebinds it
    # to the new one: the rebind retires them into losses of the old generation.
    defp lose_on_old_generation(name, recipient, descriptors) do
      DeliveryStates.bind_resync(recipient, @digest_old, self(), name)

      for descriptor <- descriptors do
        assert is_integer(DeliveryStates.issue_synthetic(recipient, descriptor, name))
      end

      {_, _} = DeliveryStates.bind_resync(recipient, @digest_new, self(), name)
      :ok
    end

    test "one call folds old-generation notices into one digest and removes them", %{
      name: name
    } do
      lose_on_old_generation(name, "recipient", [
        notice("disconnected", "peer-1", "cid-1"),
        notice("reconnected", "peer-2", "cid-2"),
        notice("reconnecting", "peer-3", "cid-3")
      ])

      assert 3 = length(DeliveryStates.pending_losses(name))
      assert {:ok, page} = DeliveryStates.issue_digest("recipient", name)

      assert page.items == [
               %{"kind" => "disconnected", "subject" => "peer-1", "conversation_id" => "cid-1"},
               %{"kind" => "reconnected", "subject" => "peer-2", "conversation_id" => "cid-2"},
               %{"kind" => "reconnecting", "subject" => "peer-3", "conversation_id" => "cid-3"}
             ]

      assert page.unreadable == 0
      assert page.seq == 4
      assert String.starts_with?(page.conversation_id, "server-digest-")
      refute page.conversation_id in ["cid-1", "cid-2", "cid-3"]
      assert DeliveryStates.pending_losses(name) == []
      assert :none = DeliveryStates.issue_digest("recipient", name)
    end

    test "a notice without a subject keeps the subject nil, never a guessed name", %{
      name: name
    } do
      lose_on_old_generation(name, "recipient", [
        %{synthetic: true, kind: "disconnected", conversation_id: "cid-old"}
      ])

      assert {:ok, %{items: [%{"subject" => nil, "conversation_id" => "cid-old"}]}} =
               DeliveryStates.issue_digest("recipient", name)
    end

    test "a digest row waits for a resync, is excluded from the ordinary path, and survives a restart",
         %{name: name, path: path} do
      digest = %{
        synthetic: true,
        kind: "digest",
        conversation_id: "server-digest-old",
        loss_id: "digest-old",
        items: [%{"kind" => "disconnected", "subject" => "peer-1", "conversation_id" => "cid-1"}],
        unreadable: 0
      }

      lose_on_old_generation(name, "recipient", [digest])
      [loss] = DeliveryStates.pending_losses(name)

      DeliveryStates.bind("recipient", @digest_new, name)

      # One call decides both lists, so a digest row can never be ordinary.
      assert %{ordinary: ordinary, recipients: []} = DeliveryStates.delivery_plan(name)

      refute Enum.any?(ordinary, &(&1.id == loss.id))
      assert :none = DeliveryStates.issue_digest("recipient", name)
      assert [_] = DeliveryStates.pending_losses(name)

      restart_ledger(name, path)
      assert [_] = DeliveryStates.pending_losses(name)

      {_, _} = DeliveryStates.bind_resync("recipient", @digest_new, self(), name)
      assert {:ok, page} = DeliveryStates.issue_digest("recipient", name)
      assert [%{"subject" => "peer-1", "kind" => "disconnected"}] = page.items
    end

    test "same-generation and oversized notices stay on the ordinary path", %{name: name} do
      DeliveryStates.bind_resync("recipient", @digest_old, self(), name)

      assert 1 =
               DeliveryStates.issue_synthetic(
                 "recipient",
                 notice("disconnected", "peer-1", "cid-1"),
                 name
               )

      assert {:ok, _} =
               DeliveryStates.retire("recipient", @digest_old, self(), 1, [[1, 1]], name)

      oversized = String.duplicate("c", 6200)
      lose_on_old_generation(name, "recipient-big", [notice("disconnected", "peer", oversized)])

      assert %{ordinary: ordinary, recipients: []} = DeliveryStates.delivery_plan(name)
      assert length(ordinary) == 2
      assert :none = DeliveryStates.issue_digest("recipient-big", name)
      assert length(DeliveryStates.pending_losses(name)) == 2
    end

    test "a page holds at most 50 notices and the rest waits for the next page", %{name: name} do
      descriptors = for n <- 1..51, do: notice("disconnected", "peer", "cid-#{n}")
      lose_on_old_generation(name, "recipient", descriptors)

      assert {:ok, first} = DeliveryStates.issue_digest("recipient", name)
      assert length(first.items) == 50
      assert {:ok, second} = DeliveryStates.issue_digest("recipient", name)
      assert length(second.items) == 1
      assert :none = DeliveryStates.issue_digest("recipient", name)
    end

    test "unreadable digest parts are counted and carried, never dropped", %{name: name} do
      readable = %{"kind" => "disconnected", "subject" => "peer-1", "conversation_id" => "cid-1"}

      lose_on_old_generation(name, "recipient", [
        %{
          synthetic: true,
          kind: "digest",
          conversation_id: "server-digest-a",
          loss_id: "digest-a",
          items: [readable, %{"subject" => "unreadable"}],
          unreadable: 2
        },
        %{
          synthetic: true,
          kind: "digest",
          conversation_id: "server-digest-b",
          loss_id: "digest-b",
          items: "not a list",
          unreadable: 0
        }
      ])

      assert {:ok, page} = DeliveryStates.issue_digest("recipient", name)
      assert [%{"subject" => "peer-1", "kind" => "disconnected"}] = page.items
      assert page.unreadable == 2 + 1 + 1
    end

    test "digest rows with no items take one row each and their counts add up", %{name: name} do
      descriptors =
        for n <- 1..51 do
          %{
            synthetic: true,
            kind: "digest",
            conversation_id: "server-digest-#{n}",
            loss_id: "digest-#{n}",
            items: [],
            unreadable: 1
          }
        end

      lose_on_old_generation(name, "recipient", descriptors)

      assert {:ok, first} = DeliveryStates.issue_digest("recipient", name)
      assert first.items == []
      assert first.unreadable == 50
      assert {:ok, second} = DeliveryStates.issue_digest("recipient", name)
      assert second.unreadable == 1
      assert first.unreadable + second.unreadable == 51
    end

    test "a loss whose generation is not a string stays on the ordinary path", %{name: name} do
      for {old, recipient} <- [{42, "recipient-int"}, {nil, "recipient-nil"}] do
        DeliveryStates.bind_resync(recipient, old, self(), name)

        assert is_integer(
                 DeliveryStates.issue_synthetic(
                   recipient,
                   notice("disconnected", "peer", "cid-" <> recipient),
                   name
                 )
               )

        {_, _} = DeliveryStates.bind_resync(recipient, @digest_new, self(), name)
      end

      assert %{ordinary: ordinary, recipients: []} = DeliveryStates.delivery_plan(name)
      assert length(ordinary) == 2
      assert :none = DeliveryStates.issue_digest("recipient-int", name)
    end

    test "a readable item with a subject that is not a string keeps its kind and conversation id",
         %{name: name} do
      lose_on_old_generation(name, "recipient", [
        %{
          synthetic: true,
          kind: "digest",
          conversation_id: "server-digest-odd",
          loss_id: "digest-odd",
          items: [%{"kind" => "reconnected", "subject" => %{}, "conversation_id" => "cid-odd"}],
          unreadable: 0
        }
      ])

      assert {:ok, page} = DeliveryStates.issue_digest("recipient", name)

      assert page.items == [
               %{"kind" => "reconnected", "subject" => nil, "conversation_id" => "cid-odd"}
             ]

      assert page.unreadable == 0

      assert KaoiroServerWeb.DeliveryLossDispatcher.digest_body(page) =~
               "- peer unknown: reachable again (conversation cid-odd)"
    end

    test "two items that fit alone but not together go on two pages, each within the limits",
         %{name: name} do
      big = String.duplicate("あ", 1400)

      lose_on_old_generation(name, "recipient", [
        notice("disconnected", "peer-1", big <> "-1"),
        notice("disconnected", "peer-2", big <> "-2")
      ])

      assert {:ok, first} = DeliveryStates.issue_digest("recipient", name)
      assert {:ok, second} = DeliveryStates.issue_digest("recipient", name)
      assert :none = DeliveryStates.issue_digest("recipient", name)
      assert [%{"subject" => "peer-1"}] = first.items
      assert [%{"subject" => "peer-2"}] = second.items

      for page <- [first, second] do
        assert byte_size(Jason.encode!(page.items)) <= 6144
        assert byte_size(KaoiroServerWeb.DeliveryLossDispatcher.digest_body(page)) <= 8192
      end
    end

    # Receives the next traced dets call of the ledger process.
    defp receive_trace(pid) do
      assert_receive {:trace, ^pid, :call, op}
      op
    end

    test "the save is written and synced before the covered rows are removed", %{name: name} do
      lose_on_old_generation(name, "recipient", [notice("disconnected", "peer-1", "cid-1")])
      [loss] = DeliveryStates.pending_losses(name)
      loss_id = loss.id
      pid = Process.whereis(name)

      :erlang.trace_pattern({:dets, :insert, 2}, true, [])
      :erlang.trace_pattern({:dets, :delete, 2}, true, [])
      :erlang.trace_pattern({:dets, :sync, 1}, true, [])
      :erlang.trace(pid, true, [:call, {:tracer, self()}])

      try do
        assert {:ok, _} = DeliveryStates.issue_digest("recipient", name)

        assert [
                 {:dets, :insert, [^name, {"recipient", _, _, _, _, _}]},
                 {:dets, :sync, [^name]},
                 {:dets, :delete, [^name, {:loss, ^loss_id}]},
                 {:dets, :sync, [^name]}
               ] = for(_ <- 1..4, do: receive_trace(pid))
      after
        :erlang.trace(pid, false, [:call])
        :erlang.trace_pattern({:dets, :insert, 2}, false, [])
        :erlang.trace_pattern({:dets, :delete, 2}, false, [])
        :erlang.trace_pattern({:dets, :sync, 1}, false, [])
      end
    end

    test "a crash between the save and the removal repeats items and never drops them",
         %{name: name, path: path} do
      lose_on_old_generation(name, "recipient", [
        notice("disconnected", "peer-1", "cid-1"),
        notice("reconnected", "peer-2", "cid-2")
      ])

      covered_ids = Enum.map(DeliveryStates.pending_losses(name), & &1.id)
      GenServer.stop(Process.whereis(name))

      rows =
        raw(name, path, fn table ->
          Enum.flat_map(covered_ids, &:dets.lookup(table, {:loss, &1}))
        end)

      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      assert {:ok, _saved} = DeliveryStates.issue_digest("recipient", name)

      # The crash: the saved digest is on disk and the covered rows are back.
      GenServer.stop(Process.whereis(name))

      raw(name, path, fn table ->
        Enum.each(rows, fn row -> :ok = :dets.insert(table, row) end)
      end)

      {:ok, _} = DeliveryStates.start_link(name: name, path: path)
      {_, _} = DeliveryStates.bind_resync("recipient", "generation-3", self(), name)

      assert {:ok, page} = DeliveryStates.issue_digest("recipient", name)
      cids = page.items |> Enum.map(& &1["conversation_id"]) |> Enum.uniq() |> Enum.sort()
      assert cids == ["cid-1", "cid-2"]
    end

    test "a digest issued but not acknowledged comes back with the same items after a rebind",
         %{name: name, path: path} do
      lose_on_old_generation(name, "recipient", [
        notice("disconnected", "peer-1", "cid-1"),
        notice("reconnected", "peer-2", "cid-2")
      ])

      assert {:ok, first} = DeliveryStates.issue_digest("recipient", name)
      restart_ledger(name, path)
      {_, _} = DeliveryStates.bind_resync("recipient", "generation-3", self(), name)

      assert {:ok, again} = DeliveryStates.issue_digest("recipient", name)
      assert again.items == first.items
      refute again.conversation_id == first.conversation_id
    end

    test "a bad subject and a bad conversation id in a stored digest do not stop the next page",
         %{
           name: name
         } do
      bad = <<0xFF, 0xFE>>

      lose_on_old_generation(name, "recipient", [
        %{
          synthetic: true,
          kind: "digest",
          conversation_id: "server-digest-bad",
          loss_id: "digest-bad",
          items: [
            %{"kind" => "disconnected", "subject" => bad, "conversation_id" => "cid-bad-subject"},
            %{"kind" => "disconnected", "subject" => "peer-bad-id", "conversation_id" => bad}
          ],
          unreadable: 0
        },
        notice("reconnected", "peer-ok", "cid-ok")
      ])

      assert {:ok, page} = DeliveryStates.issue_digest("recipient", name)

      assert page.items == [
               %{
                 "kind" => "disconnected",
                 "subject" => nil,
                 "conversation_id" => "cid-bad-subject"
               },
               %{"kind" => "reconnected", "subject" => "peer-ok", "conversation_id" => "cid-ok"}
             ]

      assert page.unreadable == 1
    end

    test "an ordinary row whose conversation id is not UTF-8 does not stop the plan", %{
      name: name
    } do
      lose_on_old_generation(name, "recipient", [notice("disconnected", "peer", <<0xFF>>)])

      assert %{ordinary: [_], recipients: []} = DeliveryStates.delivery_plan(name)
    end
  end
end
