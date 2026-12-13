defmodule KaoiroServer.AgentStatesTest do
  use ExUnit.Case, async: true

  alias KaoiroServer.AgentStates
  alias KaoiroServer.DisconnectAttribution
  alias KaoiroServer.TransportLimits

  describe "unexpected disconnect return notices" do
    @describetag :peer_return
    setup do
      clock = start_supervised!({Agent, fn -> 0 end})

      store =
        start_supervised!(
          {AgentStates, name: :return_notice_test_store, now_ms: fn -> Agent.get(clock, & &1) end}
        )

      %{store: store, clock: clock}
    end

    test "only eligible terminal attributions qualify" do
      for {origin, reason, expected} <- [
            {"agent_self", "stop", true},
            {"agent_self", "crash", true},
            {"unplanned", "socket_lost", true},
            {"operator", "stop", false},
            {"runner", "stop", false},
            {"agent_self", "quota_exhausted", false},
            {"unplanned", "crash", false}
          ] do
        assert DisconnectAttribution.return_notice?(%{"origin" => origin, "reason" => reason}) ==
                 expected
      end

      refute DisconnectAttribution.return_notice?(nil)
    end

    test "takes at most 50 targets once on the successor's live state before cutoff", ctx do
      targets = for n <- 1..51, do: {"cid-#{n}", make_ref(), "a.peer"}
      assert :ok = stage_return(ctx.store, "a.on-time", targets)
      assert :ok = stage_return(ctx.store, "a.expired", targets)

      assert {:ok, _, nil} = live_return(ctx.store, "a.on-time", self())

      other = start_supervised!({Agent, fn -> :successor end}, id: :return_successor)
      assert {:ok, _, nil} = live_return(ctx.store, "a.on-time", other, "disconnected")
      assert {:ok, _, nil} = live_return(ctx.store, "a.on-time", other, "idle", "event")
      Agent.update(ctx.clock, fn _ -> 59_999 end)

      assert {:ok, _, {observed_at, taken}} = live_return(ctx.store, "a.on-time", other)
      assert {:ok, _, 0} = DateTime.from_iso8601(observed_at)
      assert taken == Enum.take(targets, 50)
      assert {:ok, _, nil} = live_return(ctx.store, "a.on-time", other)

      Agent.update(ctx.clock, fn _ -> 60_000 end)
      assert {:ok, _, nil} = live_return(ctx.store, "a.expired", other)
      assert {:ok, _, nil} = live_return(ctx.store, "a.expired", other)
    end

    test "stop intent and purge veto or discard a return notice", %{store: store} do
      targets = [{"cid", make_ref(), "a.peer"}]
      successor = start_supervised!({Agent, fn -> :successor end}, id: :fence_successor)

      for {id, action, expected} <- [
            {"a.control", :none, targets},
            {"a.stop-before", :stop_before, []},
            {"a.stop-after", :stop_after, []},
            {"a.purge-before", :purge_before, []},
            {"a.purge-after", :purge_after, []}
          ] do
        ts = adopt_return_disconnect(store, id)

        if action == :stop_before,
          do:
            assert(
              :ok = AgentStates.record_disconnect_intent(id, "operator", "stop", server: store)
            )

        if action == :purge_before, do: assert(:ok = AgentStates.delete(id, server: store))

        stage = AgentStates.stage_return_notice(id, self(), ts, targets, store)
        assert stage == if(action in [:stop_before, :purge_before], do: :noop, else: :ok)

        if action == :stop_after,
          do:
            assert(
              :ok = AgentStates.record_disconnect_intent(id, "runner", "stop", server: store)
            )

        if action == :purge_after, do: assert(:ok = AgentStates.delete(id, server: store))
        assert {:ok, _, notice} = live_return(store, id, successor)
        assert if(notice, do: elem(notice, 1), else: []) == expected
      end
    end

    test "return dispatch needs the current live owner and a retained recipient", %{store: store} do
      owner = self()
      assert :ok = AgentStates.put(envelope("a.subject"), server: store, owner: owner)
      refute AgentStates.return_notice_allowed?("a.subject", owner, "a.peer", store)

      adopt_return_disconnect(store, "a.peer")
      assert AgentStates.return_notice_allowed?("a.subject", owner, "a.peer", store)

      other = start_supervised!({Agent, fn -> :other end}, id: :other_return_owner)
      refute AgentStates.return_notice_allowed?("a.subject", other, "a.peer", store)

      adopt_return_disconnect(store, "a.subject")
      refute AgentStates.return_notice_allowed?("a.subject", owner, "a.peer", store)
    end
  end

  defp adopt_return_disconnect(store, id) do
    ts = "2026-12-13T00:00:00Z"
    :ok = AgentStates.put(envelope(id), server: store, owner: self())
    {:ok, _} = AgentStates.disconnect(id, self(), ts, server: store)
    ts
  end

  defp stage_return(store, id, targets),
    do:
      AgentStates.stage_return_notice(
        id,
        self(),
        adopt_return_disconnect(store, id),
        targets,
        store
      )

  defp live_return(store, id, owner, state \\ "idle", type \\ "state_change") do
    AgentStates.put_with_delivery_policy(
      envelope(id, %{"type" => type, "state" => state}),
      nil,
      server: store,
      owner: owner,
      take_return_notice: true
    )
  end

  test "policy-aware store uses the initial seed and ignores wrapper policy" do
    store = start_supervised!({AgentStates, name: :agent_states_policy_seed_test})
    seed = KaoiroServer.DeliveryPolicies.State.view(%{policy: :on, revision: 1}, nil)

    forged =
      envelope("policy-seed", %{
        "ext" => %{"delivery_policy" => %{"policy" => "off"}, "other" => 1}
      })

    assert {:ok, stored} = AgentStates.put_with_delivery_policy(forged, seed, server: store)
    assert stored["ext"] == %{"delivery_policy" => seed, "other" => 1}
    assert stored == AgentStates.get_envelope("policy-seed", server: store)
  end

  test "policy-aware store returns a newer cached view instead of its stale seed" do
    store = start_supervised!({AgentStates, name: :agent_states_policy_cache_test})
    seed = KaoiroServer.DeliveryPolicies.State.view(%{policy: :on, revision: 1}, nil)
    newer = KaoiroServer.DeliveryPolicies.State.view(%{policy: :off, revision: 2}, nil)

    assert {:ok, _} =
             AgentStates.put_with_delivery_policy(envelope("policy-cache"), seed, server: store)

    assert :ok = AgentStates.overlay_delivery_policy("policy-cache", newer, server: store)

    assert {:ok, stored} =
             AgentStates.put_with_delivery_policy(envelope("policy-cache"), seed, server: store)

    assert stored["ext"]["delivery_policy"] == newer
    assert stored == AgentStates.get_envelope("policy-cache", server: store)
  end

  test "policy-aware store without a seed returns unknown rather than wrapper policy" do
    store = start_supervised!({AgentStates, name: :agent_states_policy_unknown_test})
    forged = envelope("policy-unknown", %{"ext" => %{"delivery_policy" => %{"policy" => "on"}}})
    assert {:ok, stored} = AgentStates.put_with_delivery_policy(forged, nil, server: store)
    assert stored["ext"]["delivery_policy"] == KaoiroServer.DeliveryPolicies.State.view(nil, nil)
  end

  defp envelope(agent_id, extra \\ %{}) do
    Map.merge(%{"agent_id" => agent_id, "state" => "idle"}, extra)
  end

  defp log_env(agent_id, i) do
    envelope(agent_id, %{
      "type" => "log",
      "payload" => %{"kind" => "assistant", "text" => "m#{i}"}
    })
  end

  defp inter_agent_env(agent_id, to, body \\ "hello") do
    envelope(agent_id, %{
      "type" => "inter_agent_message",
      "payload" => %{"to" => to, "conversation_id" => "cnv-105", "body" => body}
    })
  end

  test "新規 agent_id が上限を超えると拒否し、既知 agent_id の更新は通す" do
    store = start_supervised!({AgentStates, name: :agent_states_cap_test})

    for n <- 1..1000 do
      assert :ok = AgentStates.put(envelope("agent-#{n}"), server: store)
    end

    assert {:error, :too_many_agents} =
             AgentStates.put(envelope("agent-1001"), server: store)

    # Updates to an already-known agent_id still succeed at the cap.
    assert :ok = AgentStates.put(envelope("agent-1"), server: store)
    assert map_size(AgentStates.snapshot(store)) == 1000
  end

  test "wire projection は実運用上限で切り、pending を通常 entry より優先する" do
    ordinary =
      Map.new(1..200, fn n ->
        id = "agent-#{String.pad_leading(Integer.to_string(n), 3, "0")}"
        {id, envelope(id)}
      end)

    pending =
      envelope("z-pending", %{
        "ext" => %{"pending_question" => %{"request_id" => "q-1", "questions" => []}}
      })

    {projection, incomplete?} =
      AgentStates.wire_projection(Map.put(ordinary, "z-pending", pending))

    assert incomplete?
    assert map_size(projection) == 200
    assert projection["z-pending"] == pending
    refute Map.has_key?(projection, "agent-200")
  end

  test "wire projection は oversized display payload を落として frame を維持する" do
    oversized =
      envelope("agent-large", %{"payload" => %{"text" => String.duplicate("x", 8_000_000)}})

    {projection, incomplete?} = AgentStates.wire_projection(%{"agent-large" => oversized})

    assert incomplete?
    assert projection["agent-large"]["agent_id"] == "agent-large"
    refute Map.has_key?(projection["agent-large"], "payload")
  end

  test "wire projection は pending 付き oversized envelope を丸ごと省略する" do
    pending_oversized =
      envelope("agent-pending-large", %{
        "payload" => %{"text" => String.duplicate("x", 8_000_000)},
        "ext" => %{"pending_question" => %{"request_id" => "q-1", "questions" => []}}
      })

    {projection, incomplete?} =
      AgentStates.wire_projection(%{"agent-pending-large" => pending_oversized})

    assert incomplete?
    assert projection == %{}
  end

  test "wire projection preserves permission gates and compacts ordinary oversized envelopes" do
    gate =
      envelope("z-gate", %{
        "payload" => %{"text" => "keep"},
        "ext" => %{"permission_gate" => %{"status" => "blocked"}}
      })

    ordinary =
      envelope("a-large", %{
        "payload" => %{"text" => String.duplicate("x", 8_000_000)},
        "ext" => %{"extra" => "discard"}
      })

    {projection, incomplete?} =
      AgentStates.wire_projection(%{"a-large" => ordinary, "z-gate" => gate})

    assert incomplete?
    assert projection["z-gate"] == gate
    assert projection["a-large"]["ext"] == %{}
    refute Map.has_key?(projection["a-large"], "payload")

    oversized_gate = put_in(gate, ["payload", "text"], String.duplicate("x", 8_000_000))

    {oversized_projection, oversized_incomplete?} =
      AgentStates.wire_projection(%{"z-gate" => oversized_gate})

    assert oversized_incomplete?
    assert oversized_projection == %{}
  end

  test "wire projection は entry bytes 台帳で巨大 pending の一部を残して frame に収める" do
    pending = fn n ->
      envelope("agent-pending-#{n}", %{
        "payload" => %{"text" => String.duplicate("x", 50_000)},
        "ext" => %{"pending_question" => %{"request_id" => "q-#{n}", "questions" => []}}
      })
    end

    envelopes = Map.new(1..200, fn n -> {"agent-pending-#{n}", pending.(n)} end)

    {projection, incomplete?} = AgentStates.wire_projection(envelopes)

    assert incomplete?
    assert map_size(projection) > 0
    assert map_size(projection) < map_size(envelopes)

    assert TransportLimits.snapshot_frame_fits?("snapshot", %{
             "agents" => projection,
             "snapshot_incomplete" => true
           })
  end

  test "known?/2 はマップを複製せずに存在を判定する" do
    store = start_supervised!({AgentStates, name: :agent_states_known_test})

    :ok = AgentStates.put(envelope("agent-k1"), server: store)

    assert AgentStates.known?("agent-k1", server: store)
    refute AgentStates.known?("agent-k2", server: store)
  end

  describe "get_envelope/2" do
    setup do
      %{store: start_supervised!({AgentStates, name: :agent_states_get_envelope_test})}
    end

    test "returns the stored envelope and nil for an unknown agent", %{store: store} do
      stored = envelope("agent.present")
      :ok = AgentStates.put(stored, server: store)

      assert AgentStates.get_envelope("agent.present", server: store) == stored
      assert AgentStates.get_envelope("agent.absent", server: store) == nil
    end

    test "returns the stored disconnect attribution", %{store: store} do
      disconnect = %{"origin" => "operator", "reason" => "stop"}

      :ok =
        AgentStates.put(
          envelope("agent.disconnected", %{
            "state" => "disconnected",
            "ext" => %{"disconnect" => disconnect}
          }),
          server: store
        )

      assert get_in(
               AgentStates.get_envelope("agent.disconnected", server: store),
               ["ext", "disconnect"]
             ) == disconnect
    end
  end

  describe "connected?/2 (ADR-0024 D5)" do
    setup do
      %{store: start_supervised!({AgentStates, name: :agent_states_connected_test})}
    end

    test "生きた owner を持つ agent は connected?", %{store: store} do
      :ok = AgentStates.put(envelope("c.live"), owner: self(), server: store)
      assert AgentStates.connected?("c.live", server: store)
    end

    test "connected_ids は live owner だけを返す", %{store: store} do
      :ok = AgentStates.put(envelope("c.live"), owner: self(), server: store)
      :ok = AgentStates.put(envelope("c.unowned"), server: store)

      assert AgentStates.connected_ids(server: store) == MapSet.new(["c.live"])
    end

    test "未知 agent は connected? false", %{store: store} do
      refute AgentStates.connected?("c.unknown", server: store)
    end

    test "owner 無し(server 由来など)は connected? false", %{store: store} do
      :ok = AgentStates.put(envelope("c.noowner"), server: store)
      refute AgentStates.connected?("c.noowner", server: store)
    end

    test "死んだ owner は connected? false で再接続を許す", %{store: store} do
      dead = spawn(fn -> :ok end)
      ref = Process.monitor(dead)
      assert_receive {:DOWN, ^ref, :process, ^dead, _}
      :ok = AgentStates.put(envelope("c.dead"), owner: dead, server: store)
      refute AgentStates.connected?("c.dead", server: store)
    end
  end

  describe "delete/1 (issue #14)" do
    setup do
      %{store: start_supervised!({AgentStates, name: :agent_states_delete_test})}
    end

    test "disconnected の agent を削除する", %{store: store} do
      :ok =
        AgentStates.put(envelope("a.del", %{"state" => "disconnected"}), server: store)

      assert :ok = AgentStates.delete("a.del", server: store)
      refute AgentStates.known?("a.del", server: store)
    end

    test "稼働中の agent は not_disconnected で拒否", %{store: store} do
      :ok = AgentStates.put(envelope("a.live", %{"state" => "thinking"}), server: store)
      assert {:error, :not_disconnected} = AgentStates.delete("a.live", server: store)
      assert AgentStates.known?("a.live", server: store)
    end

    test "未知 agent は unknown_agent", %{store: store} do
      assert {:error, :unknown_agent} = AgentStates.delete("a.none", server: store)
    end
  end

  describe "disconnect/4" do
    setup do
      store = start_supervised!({AgentStates, name: :agent_states_disc_test})
      %{store: store}
    end

    test "recorded disconnect engine survives overlays, not a new owner", %{store: store} do
      id = "agent-external"
      engine = "sample-engine"
      live = envelope(id, %{"ext" => %{"engine" => "display-label"}})
      :ok = AgentStates.put(live, owner: self(), server: store)
      opts = [server: store, external_engine: engine, planned: true]

      assert {:ok, %{"ext" => %{"engine" => ^engine} = ext}} =
               AgentStates.disconnect(id, self(), "t1", opts)

      assert ext == %{"engine" => engine}
      assert AgentStates.snapshot(store)[id]["ext"] == %{}

      view = KaoiroServer.DeliveryPolicies.State.view(nil, nil)
      :ok = AgentStates.overlay_delivery_policy(id, view, server: store)
      assert {states, %{^id => ^engine} = engines} = AgentStates.operator_snapshot(store)
      assert states[id]["ext"] == %{"delivery_policy" => view}
      assert {projected, false} = AgentStates.wire_projection(states, engines)
      assert projected[id]["ext"] == %{"engine" => engine, "delivery_policy" => view}

      next_owner = spawn(fn -> :ok end)
      :ok = AgentStates.put(live, owner: next_owner, server: store)
      assert :noop = AgentStates.disconnect(id, self(), "t2", opts)
      assert {states, engines} = AgentStates.operator_snapshot(store)
      assert engines == %{}
      assert states[id]["state"] == "idle"
    end

    test "only disconnected external engines survive snapshot compaction" do
      id = "compact-disconnected"
      raw = envelope(id, %{"state" => "disconnected", "ext" => %{}})

      for engine <- ~w(claude-code codex antigravity grok claude) ++ [nil] do
        assert {%{^id => ^raw}, false} =
                 AgentStates.wire_projection(%{id => raw}, %{id => engine})
      end

      live = envelope(id)
      engines = %{id => "sample-engine"}
      assert {%{^id => ^live}, false} = AgentStates.wire_projection(%{id => live}, engines)
      large = String.duplicate("x", 8_000_000)

      assert {%{^id => compact}, true} =
               AgentStates.wire_projection(%{id => Map.put(raw, "payload", large)}, engines)

      assert compact["ext"] == %{"engine" => "sample-engine"}
      refute Map.has_key?(compact, "payload")

      assert {%{}, true} =
               AgentStates.wire_projection(%{id => Map.put(raw, "persona", large)}, engines)
    end

    test "a non-external disconnect never records the wrapper's engine label", %{store: store} do
      id = "agent-display-only"
      live = envelope(id, %{"ext" => %{"engine" => "display-label"}})

      for engine <- [nil | ~w(claude-code codex antigravity grok claude)] do
        :ok = AgentStates.put(live, owner: self(), server: store)

        assert {:ok, %{"state" => "disconnected", "ext" => ext}} =
                 AgentStates.disconnect(id, self(), "t1", server: store, external_engine: engine)

        refute Map.has_key?(ext, "engine")
        {_, engines} = AgentStates.operator_snapshot(store)
        refute Map.has_key?(engines, id)
      end
    end

    test "owner が一致すれば disconnected を導出して保存する", %{store: store} do
      owner = self()

      env =
        envelope("agent-d1", %{
          "version" => "0",
          "persona" => %{"id" => "ao"},
          "seq" => 7,
          "ts" => "2026-06-11T00:00:00Z",
          "type" => "state_change",
          "payload" => %{"label" => "x"}
        })

      :ok = AgentStates.put(env, server: store, owner: owner)

      assert {:ok, derived} =
               AgentStates.disconnect("agent-d1", owner, "2026-06-11T00:01:00Z", server: store)

      assert derived["state"] == "disconnected"
      assert derived["type"] == "state_change"
      assert derived["ts"] == "2026-06-11T00:01:00Z"
      assert derived["persona"] == %{"id" => "ao"}
      # seq is the wrapper's series; server-derived envelopes drop it.
      refute Map.has_key?(derived, "seq")
      assert AgentStates.snapshot(store)["agent-d1"] == derived
    end

    test "owner 不一致 (再接続後の stale terminate) は noop", %{store: store} do
      stale_owner = spawn(fn -> :ok end)
      env = envelope("agent-d2", %{"state" => "thinking"})
      :ok = AgentStates.put(env, server: store, owner: self())

      assert :noop =
               AgentStates.disconnect("agent-d2", stale_owner, "2026-06-11T00:01:00Z",
                 server: store
               )

      assert AgentStates.snapshot(store)["agent-d2"]["state"] == "thinking"
    end

    test "未知 agent_id は noop", %{store: store} do
      assert :noop =
               AgentStates.disconnect("agent-none", self(), "2026-06-11T00:01:00Z", server: store)
    end

    test "履歴を保持したまま disconnected を導出する", %{store: store} do
      owner = self()

      :ok =
        AgentStates.put(envelope("agent-dh", %{"state" => "thinking"}),
          server: store,
          owner: owner
        )

      :ok = AgentStates.append_log(log_env("agent-dh", 1), server: store)

      assert {:ok, _} =
               AgentStates.disconnect("agent-dh", owner, "2026-06-11T00:01:00Z", server: store)

      assert AgentStates.snapshot(store)["agent-dh"]["state"] == "disconnected"
      assert length(AgentStates.histories(store)["agent-dh"]) == 1
    end

    test "records the highest-precedence owner-bound disconnect intent", %{store: store} do
      owner = self()
      :ok = AgentStates.put(envelope("agent-intent"), server: store, owner: owner)

      assert :ok =
               AgentStates.record_disconnect_intent("agent-intent", "agent_self", "crash",
                 server: store,
                 owner: owner
               )

      assert :ok =
               AgentStates.record_disconnect_intent("agent-intent", "runner", "stop",
                 server: store
               )

      assert :ok =
               AgentStates.record_disconnect_intent("agent-intent", "operator", "stop",
                 server: store
               )

      assert {:ok, %{"ext" => %{"disconnect" => disconnect}}} =
               AgentStates.disconnect("agent-intent", owner, "2026-09-18T00:00:00Z",
                 server: store
               )

      assert disconnect == %{"origin" => "operator", "reason" => "stop"}
    end

    test "expired intents and owner replacements cannot be misattributed" do
      {:ok, clock} = Agent.start_link(fn -> 1_000 end)

      store =
        start_supervised!(
          {AgentStates,
           name: :agent_states_disc_expiry_test, now_ms: fn -> Agent.get(clock, & &1) end},
          id: :agent_states_disc_expiry_child
        )

      old_owner = self()
      :ok = AgentStates.put(envelope("agent-expiry"), server: store, owner: old_owner)
      :ok = AgentStates.record_disconnect_intent("agent-expiry", "runner", "stop", server: store)
      Agent.update(clock, fn _ -> 31_000 end)

      assert {:ok, expired} =
               AgentStates.disconnect("agent-expiry", old_owner, "2026-09-18T00:00:00Z",
                 server: store
               )

      assert get_in(expired, ["ext", "disconnect"]) == %{
               "origin" => "unplanned",
               "reason" => "socket_lost"
             }

      new_owner = spawn(fn -> Process.sleep(:infinity) end)
      :ok = AgentStates.put(envelope("agent-expiry"), server: store, owner: new_owner)

      assert {:error, :stale_disconnect_owner} =
               AgentStates.record_disconnect_intent(
                 "agent-expiry",
                 "agent_self",
                 "crash",
                 server: store,
                 owner: old_owner
               )

      Process.exit(new_owner, :kill)
    end

    test "planned disconnects consume intents without exposing terminal attribution", %{
      store: store
    } do
      owner = self()
      :ok = AgentStates.put(envelope("agent-planned"), server: store, owner: owner)
      :ok = AgentStates.record_disconnect_intent("agent-planned", "runner", "stop", server: store)

      assert {:ok, planned} =
               AgentStates.disconnect("agent-planned", owner, "2026-09-18T00:00:00Z",
                 server: store,
                 planned: true
               )

      assert planned["ext"] == %{}
    end
  end

  describe "reply-log history" do
    setup do
      store = start_supervised!({AgentStates, name: :agent_states_hist_test})
      %{store: store}
    end

    test "append_log は履歴へ追加し最新状態は変えない", %{store: store} do
      :ok = AgentStates.put(envelope("a", %{"state" => "thinking"}), server: store)
      :ok = AgentStates.append_log(log_env("a", 1), server: store)
      :ok = AgentStates.append_log(log_env("a", 2), server: store)

      # Reply lines never move the latest state.
      assert AgentStates.snapshot(store)["a"]["state"] == "thinking"

      # History is chronological (oldest first).
      assert [%{"payload" => %{"text" => "m1"}}, %{"payload" => %{"text" => "m2"}}] =
               AgentStates.histories(store)["a"]
    end

    test "履歴は @max_history を超えると最古を落とす", %{store: store} do
      :ok = AgentStates.put(envelope("a"), server: store)
      for i <- 1..205, do: :ok = AgentStates.append_log(log_env("a", i), server: store)

      history = AgentStates.histories(store)["a"]
      assert length(history) == 200
      assert List.first(history)["payload"]["text"] == "m6"
      assert List.last(history)["payload"]["text"] == "m205"
    end

    # ADR-0051 D6 reverses the #102 cap exemption: IA no longer rides the
    # transcript list at all, so the list caps like any other and the
    # "IA survives past the cap" behaviour is gone by construction.
    test "IA は history に入らず、history は cap で切られる (ADR-0051 D6)", %{store: store} do
      :ok = AgentStates.put(envelope("a"), server: store)
      :ok = AgentStates.upsert_ia("a", {1, 0}, inter_agent_env("a", "b", "ia-old"), server: store)
      for i <- 1..205, do: :ok = AgentStates.append_log(log_env("a", i), server: store)

      history = AgentStates.histories(store)["a"]
      assert length(history) == 200
      assert List.first(history)["payload"]["text"] == "m6"
      assert List.last(history)["payload"]["text"] == "m205"
      refute Enum.any?(history, &(&1["type"] == "inter_agent_message"))

      # The IA is intact — it lives in the per-pane projection, which the
      # channel merges with the transcript and caps once, at the end.
      assert [{{1, 0}, %{"payload" => %{"body" => "ia-old"}}}] =
               AgentStates.ia_projection(store)["a"]

      # Internal transcript storage remains newest-first.
      raw = :sys.get_state(store).agents["a"].history
      assert hd(raw)["payload"]["text"] == "m205"
      assert List.last(raw)["payload"]["text"] == "m6"
    end

    test "per-pane IA は ingress stamp 順に返り、同一 stamp は冪等 upsert", %{store: store} do
      :ok = AgentStates.put(envelope("a"), server: store)
      :ok = AgentStates.upsert_ia("a", {2, 0}, inter_agent_env("a", "b", "ia-2"), server: store)
      :ok = AgentStates.upsert_ia("a", {1, 0}, inter_agent_env("a", "b", "ia-1"), server: store)
      # A replay retry of the same message lands on the same key.
      :ok = AgentStates.upsert_ia("a", {1, 0}, inter_agent_env("a", "b", "ia-1"), server: store)

      assert [{{1, 0}, first}, {{2, 0}, second}] = AgentStates.ia_projection(store)["a"]
      assert first["payload"]["body"] == "ia-1"
      assert second["payload"]["body"] == "ia-2"
    end

    test "per-pane IA は 200 件で newest 側を残して cap される", %{store: store} do
      :ok = AgentStates.put(envelope("a"), server: store)

      for i <- 1..205 do
        :ok =
          AgentStates.upsert_ia("a", {i, 0}, inter_agent_env("a", "b", "ia-#{i}"), server: store)
      end

      entries = AgentStates.ia_projection(store)["a"]
      assert length(entries) == 200
      assert {{6, 0}, _} = List.first(entries)
      assert {{205, 0}, _} = List.last(entries)
    end

    test "未知 pane への upsert_ia は noop", %{store: store} do
      assert :noop =
               AgentStates.upsert_ia("ghost", {1, 0}, inter_agent_env("a", "b"), server: store)
    end

    test "put は履歴を保持し最新状態のみ更新", %{store: store} do
      :ok = AgentStates.put(envelope("a", %{"state" => "idle"}), server: store)
      :ok = AgentStates.append_log(log_env("a", 1), server: store)
      :ok = AgentStates.put(envelope("a", %{"state" => "thinking"}), server: store)

      assert AgentStates.snapshot(store)["a"]["state"] == "thinking"
      assert length(AgentStates.histories(store)["a"]) == 1
    end

    test "histories は空履歴の agent を省く", %{store: store} do
      :ok = AgentStates.put(envelope("a"), server: store)
      :ok = AgentStates.put(envelope("b"), server: store)
      :ok = AgentStates.append_log(log_env("a", 1), server: store)

      histories = AgentStates.histories(store)
      assert Map.has_key?(histories, "a")
      refute Map.has_key?(histories, "b")
    end

    test "append_log は未知 agent には noop", %{store: store} do
      assert :noop = AgentStates.append_log(log_env("ghost", 1), server: store)
    end
  end

  describe "clear_other_sessions/2 (issue #48)" do
    setup do
      store = start_supervised!({AgentStates, name: :agent_states_clear_test})
      %{store: store}
    end

    defp log_sid(agent_id, i, sid),
      do: Map.put(log_env(agent_id, i), "session_id", sid)

    test "現在のセッション以外(別 session_id / 無し)を落とし現在のみ残す", %{store: store} do
      # The latest state envelope's session_id defines "current" = s2.
      :ok =
        AgentStates.put(envelope("a", %{"state" => "thinking", "session_id" => "s2"}),
          server: store
        )

      :ok = AgentStates.append_log(log_sid("a", 1, "s1"), server: store)
      :ok = AgentStates.append_log(log_sid("a", 2, "s2"), server: store)
      # No session_id at all -> treated as "other" and dropped.
      :ok = AgentStates.append_log(log_env("a", 3), server: store)
      :ok = AgentStates.append_log(log_sid("a", 4, "s2"), server: store)

      assert {:ok, "s2"} = AgentStates.clear_other_sessions("a", server: store)

      texts = Enum.map(AgentStates.histories(store)["a"], & &1["payload"]["text"])
      assert texts == ["m2", "m4"]
    end

    test "現在の session_id が不明なら noop で履歴を残す", %{store: store} do
      :ok = AgentStates.put(envelope("a", %{"state" => "thinking"}), server: store)
      :ok = AgentStates.append_log(log_sid("a", 1, "s1"), server: store)

      assert :noop = AgentStates.clear_other_sessions("a", server: store)
      assert length(AgentStates.histories(store)["a"]) == 1
    end

    test "CAS clear は watermark fsync 前の session 遷移を検知して history を変えない", %{
      store: store
    } do
      :ok =
        AgentStates.put(envelope("a", %{"state" => "thinking", "session_id" => "s-current"}),
          server: store
        )

      :ok = AgentStates.append_log(log_sid("a", 1, "s-old"), server: store)
      :ok = AgentStates.append_log(log_sid("a", 2, "s-current"), server: store)

      # The channel reads this sid, then a new wrapper state races in before
      # the CAS clear. It must not prune with the stale sid.
      assert {:ok, "s-current"} = AgentStates.current_session_id("a", server: store)

      :ok =
        AgentStates.put(envelope("a", %{"state" => "thinking", "session_id" => "s-raced"}),
          server: store
        )

      assert :noop = AgentStates.clear_other_sessions("a", "s-current", server: store)

      texts = Enum.map(AgentStates.histories(store)["a"], & &1["payload"]["text"])
      assert texts == ["m1", "m2"]
    end

    test "未知 agent_id は noop", %{store: store} do
      assert :noop = AgentStates.clear_other_sessions("ghost", server: store)
    end

    test "disconnected overlay 後も session_id を保持して消去できる", %{store: store} do
      owner = self()

      :ok =
        AgentStates.put(
          envelope("a", %{
            "version" => "0",
            "persona" => %{"id" => "ao"},
            "type" => "state_change",
            "state" => "thinking",
            "session_id" => "s2"
          }),
          server: store,
          owner: owner
        )

      :ok = AgentStates.append_log(log_sid("a", 1, "s1"), server: store)
      :ok = AgentStates.append_log(log_sid("a", 2, "s2"), server: store)

      assert {:ok, _} =
               AgentStates.disconnect("a", owner, "2026-06-16T00:00:00Z", server: store)

      # The disconnected overlay keeps session_id, so clear still works.
      assert AgentStates.snapshot(store)["a"]["session_id"] == "s2"
      assert {:ok, "s2"} = AgentStates.clear_other_sessions("a", server: store)
      assert [%{"payload" => %{"text" => "m2"}}] = AgentStates.histories(store)["a"]
    end
  end

  describe "reset_history/1 (issue #50, ADR-0014 phase-2)" do
    setup do
      store = start_supervised!({AgentStates, name: :agent_states_reset_test})
      %{store: store}
    end

    test "JSONLで再構築する履歴を消去し最新状態は残す", %{store: store} do
      :ok = AgentStates.put(envelope("a", %{"state" => "thinking"}), server: store)
      :ok = AgentStates.append_log(log_env("a", 1), server: store)
      :ok = AgentStates.append_log(log_env("a", 2), server: store)

      assert :ok = AgentStates.reset_history("a", server: store)

      # All reply lines gone, latest state untouched.
      refute Map.has_key?(AgentStates.histories(store), "a")
      assert AgentStates.snapshot(store)["a"]["state"] == "thinking"
    end

    # ADR-0051 D3-3 reverses the #102 retention: the wrapper's sidecar
    # re-projects IA through `replay_ia` inside the same replay window, so
    # anything kept here would be a duplicate of what is about to arrive.
    test "IA pane も含めて表示投影を全消去する (ADR-0051 D3-3)", %{store: store} do
      :ok = AgentStates.put(envelope("a"), server: store)
      :ok = AgentStates.append_log(log_env("a", 1), server: store)
      :ok = AgentStates.upsert_ia("a", {1, 0}, inter_agent_env("a", "b"), server: store)

      assert :ok = AgentStates.reset_history("a", server: store)
      refute Map.has_key?(AgentStates.histories(store), "a")
      refute Map.has_key?(AgentStates.ia_projection(store), "a")
      # Latest state survives — only the display projection is dropped.
      assert AgentStates.snapshot(store)["a"]["state"] == "idle"
    end

    test "未知 agent_id は noop", %{store: store} do
      assert :noop = AgentStates.reset_history("ghost", server: store)
    end
  end

  # phase-17 17-7 (ADR-0036 F3): session_boundary marker + pending-patch
  # 経路。SessionResets が confirm_connection で書き込む marker envelope
  # を history に載せる path と、Codex lazy采番用の to_session_id 後追い
  # patch。
  describe "session_boundary marker (17-7)" do
    setup do
      store =
        start_supervised!({AgentStates, name: :"boundary_#{System.unique_integer([:positive])}"})

      :ok = AgentStates.put(envelope("a", %{"state" => "idle"}), server: store)
      %{store: store}
    end

    defp boundary_marker(mode, request_id, to_session_id, previous_session_id \\ nil) do
      payload =
        %{
          "mode" => mode,
          "request_id" => request_id,
          "to_session_id" => to_session_id
        }
        |> then(fn p ->
          if is_binary(previous_session_id),
            do: Map.put(p, "previous_session_id", previous_session_id),
            else: p
        end)

      %{
        "agent_id" => "a",
        "type" => "session_boundary",
        "state" => "idle",
        "payload" => payload
      }
    end

    test "append_boundary: 既存 history 末尾に marker を追加、状態はそのまま", %{store: store} do
      :ok = AgentStates.append_log(log_env("a", 1), server: store)
      marker = boundary_marker("new", "rs_1", "sess-new", "sess-old")

      assert :ok = AgentStates.append_boundary("a", marker, server: store)

      history = AgentStates.histories(store)["a"]
      # Chronological (oldest first): log first, marker last.
      assert length(history) == 2
      assert Enum.at(history, 0)["type"] == "log"
      assert Enum.at(history, 1)["type"] == "session_boundary"
      # Latest state is untouched.
      assert AgentStates.snapshot(store)["a"]["state"] == "idle"
    end

    test "append_boundary: to_session_id=nil で pending patch stash", %{store: store} do
      marker = boundary_marker("new", "rs_lazy", nil, "sess-old")
      assert :ok = AgentStates.append_boundary("a", marker, server: store)

      # 続く envelope で patch が発火するかを確認: session_id 付き envelope
      # 相当の patch call で marker の to_session_id が確定する。
      assert :ok = AgentStates.patch_boundary_to_session_id("a", "sess-new", server: store)

      history = AgentStates.histories(store)["a"]
      [marker_env] = Enum.filter(history, &(&1["type"] == "session_boundary"))
      assert marker_env["payload"]["to_session_id"] == "sess-new"
    end

    test "append_boundary: to_session_id=binary は pending 無し、後続 patch は noop", %{
      store: store
    } do
      marker = boundary_marker("new", "rs_eager", "sess-x", "sess-old")
      assert :ok = AgentStates.append_boundary("a", marker, server: store)

      # 後続 patch call は stash が無いので :noop、marker は変わらない。
      assert :noop = AgentStates.patch_boundary_to_session_id("a", "sess-other", server: store)

      history = AgentStates.histories(store)["a"]
      [marker_env] = Enum.filter(history, &(&1["type"] == "session_boundary"))
      assert marker_env["payload"]["to_session_id"] == "sess-x"
    end

    test "clear_history_with_boundary: 全 history を消去し marker を唯一の line として残す", %{
      store: store
    } do
      :ok = AgentStates.append_log(log_env("a", 1), server: store)
      :ok = AgentStates.append_log(log_env("a", 2), server: store)
      marker = boundary_marker("clear", "rs_c", "sess-new", "sess-old")

      assert :ok = AgentStates.clear_history_with_boundary("a", marker, server: store)

      history = AgentStates.histories(store)["a"]
      assert length(history) == 1
      assert hd(history)["type"] == "session_boundary"
      assert hd(history)["payload"]["mode"] == "clear"
      # Latest state is untouched.
      assert AgentStates.snapshot(store)["a"]["state"] == "idle"
    end

    test "clear_history_with_boundary: to_session_id=nil で pending stash + 後続 patch で確定", %{
      store: store
    } do
      marker = boundary_marker("clear", "rs_cl", nil)
      assert :ok = AgentStates.clear_history_with_boundary("a", marker, server: store)

      assert :ok = AgentStates.patch_boundary_to_session_id("a", "sess-new", server: store)

      history = AgentStates.histories(store)["a"]
      [marker_env] = Enum.filter(history, &(&1["type"] == "session_boundary"))
      assert marker_env["payload"]["to_session_id"] == "sess-new"
    end

    test "patch: pending stash 無し (通常 restart 経路) では noop", %{store: store} do
      # No boundary marker written; simulate a normal envelope with session_id.
      assert :noop = AgentStates.patch_boundary_to_session_id("a", "sess-any", server: store)
    end

    test "put が pending stash を保持する (reset 中の他 state_change で消えない)", %{store: store} do
      marker = boundary_marker("new", "rs_p", nil)
      assert :ok = AgentStates.append_boundary("a", marker, server: store)

      # 途中で state_change (session_id 未確定) が届いても stash は残る
      :ok = AgentStates.put(envelope("a", %{"state" => "thinking"}), server: store)

      # 後続の session_id 付き envelope の patch でようやく確定する
      assert :ok = AgentStates.patch_boundary_to_session_id("a", "sess-final", server: store)

      history = AgentStates.histories(store)["a"]
      [marker_env] = Enum.filter(history, &(&1["type"] == "session_boundary"))
      assert marker_env["payload"]["to_session_id"] == "sess-final"
    end

    test "未知 agent の append_boundary / clear_history_with_boundary は noop", %{store: store} do
      marker = boundary_marker("new", "rs_x", "s")
      assert :noop = AgentStates.append_boundary("ghost", marker, server: store)
      assert :noop = AgentStates.clear_history_with_boundary("ghost", marker, server: store)
    end
  end

  # ADR-0051 D2 / D4. The failure-matrix cases the plan marks [test] and
  # that live at this layer: (b) the replay_id/owner CAS, (c) no wasted
  # replay on an ordinary reconnect, plus the resume invalidation that is
  # (c)'s counterpart.
  describe "hydration state と projection epoch (ADR-0051 D2/D4)" do
    setup do
      store =
        start_supervised!(
          {AgentStates, name: :"agent_states_hydration_#{:erlang.unique_integer([:positive])}"}
        )

      {:ok, store: store}
    end

    test "boot 直後は unhydrated: 最初の join で replay を要求する", %{store: store} do
      assert {:required, replay_id} = AgentStates.hydration_verdict("a", self(), server: store)
      assert is_binary(replay_id) and replay_id != ""
    end

    test "(c) complete 後の再接続では replay を要求しない", %{store: store} do
      {:required, replay_id} = AgentStates.hydration_verdict("a", self(), server: store)
      assert :ok = AgentStates.complete_hydration("a", replay_id, self(), server: store)

      # Ordinary reconnect: a new channel pid, same live server.
      reconnect = spawn(fn -> :ok end)
      assert :not_required = AgentStates.hydration_verdict("a", reconnect, server: store)
    end

    test "(b) CAS: replay_id 不一致 / owner 不一致の complete は stale", %{store: store} do
      {:required, replay_id} = AgentStates.hydration_verdict("a", self(), server: store)
      other = spawn(fn -> :ok end)

      assert :stale = AgentStates.complete_hydration("a", "hydr-bogus", self(), server: store)
      assert :stale = AgentStates.complete_hydration("a", replay_id, other, server: store)
      assert :ok = AgentStates.complete_hydration("a", replay_id, self(), server: store)
    end

    test "(b) 古い attempt の complete は新しい attempt を hydrated にしない", %{store: store} do
      old_owner = spawn(fn -> :ok end)
      {:required, old_id} = AgentStates.hydration_verdict("a", old_owner, server: store)
      # The old connection dropped mid-replay; the next join re-requests.
      assert :ok = AgentStates.release_hydration("a", old_owner, server: store)
      {:required, new_id} = AgentStates.hydration_verdict("a", self(), server: store)
      assert new_id != old_id

      assert :stale = AgentStates.complete_hydration("a", old_id, old_owner, server: store)
      # The live attempt is still in flight, so `replay_ia` still accepts it.
      assert AgentStates.hydration_in_flight?("a", new_id, self(), server: store)
      refute AgentStates.hydration_in_flight?("a", old_id, old_owner, server: store)
    end

    test "(a) in_flight のまま切断すると unhydrated に戻り再要求される", %{store: store} do
      {:required, first} = AgentStates.hydration_verdict("a", self(), server: store)
      assert :ok = AgentStates.release_hydration("a", self(), server: store)

      assert {:required, second} = AgentStates.hydration_verdict("a", self(), server: store)
      assert second != first
    end

    test "stale terminate は新 connection の attempt を巻き戻さない", %{store: store} do
      stale_owner = spawn(fn -> :ok end)
      {:required, _} = AgentStates.hydration_verdict("a", stale_owner, server: store)
      {:required, live_id} = AgentStates.hydration_verdict("a", self(), server: store)

      assert :ok = AgentStates.release_hydration("a", stale_owner, server: store)
      assert AgentStates.hydration_in_flight?("a", live_id, self(), server: store)
    end

    test "hydrated な agent の切断は hydrated のまま (同一 session の継続)", %{store: store} do
      {:required, replay_id} = AgentStates.hydration_verdict("a", self(), server: store)
      :ok = AgentStates.complete_hydration("a", replay_id, self(), server: store)

      assert :ok = AgentStates.release_hydration("a", self(), server: store)
      assert :not_required = AgentStates.hydration_verdict("a", self(), server: store)
    end

    test "invalidate_hydration で hydrated が unhydrated へ戻る (resume 分岐)", %{store: store} do
      {:required, replay_id} = AgentStates.hydration_verdict("a", self(), server: store)
      :ok = AgentStates.complete_hydration("a", replay_id, self(), server: store)
      assert :not_required = AgentStates.hydration_verdict("a", self(), server: store)

      assert :ok = AgentStates.invalidate_hydration("a", server: store)
      assert {:required, _} = AgentStates.hydration_verdict("a", self(), server: store)
    end

    test "delete で hydration record も落ちる", %{store: store} do
      :ok = AgentStates.put(envelope("a", %{"state" => "disconnected"}), server: store)
      {:required, replay_id} = AgentStates.hydration_verdict("a", self(), server: store)
      :ok = AgentStates.complete_hydration("a", replay_id, self(), server: store)

      assert :ok = AgentStates.delete("a", server: store)
      assert {:required, _} = AgentStates.hydration_verdict("a", self(), server: store)
    end

    test "tracker が cap でも replay は要求する (記録だけ落ちる)", %{store: store} do
      # 記録できないときに :not_required を返すと「投影は無事」という嘘に
      # なり、timeline が永久に空のままになる。要求はして、CAS が外れる
      # ぶん次の join でまた要求されるほうが安全。
      full = Map.new(1..1000, fn n -> {"cap-#{n}", :hydrated} end)
      :sys.replace_state(store, fn state -> %{state | hydration: full} end)

      assert {:required, replay_id} = AgentStates.hydration_verdict("a", self(), server: store)
      refute AgentStates.hydration_in_flight?("a", replay_id, self(), server: store)
      assert :stale = AgentStates.complete_hydration("a", replay_id, self(), server: store)
    end

    test "epoch は boot ごとに変わり、同一 boot では安定する", %{store: store} do
      epoch = AgentStates.projection_epoch(store)
      assert is_binary(epoch) and epoch != ""
      assert AgentStates.projection_epoch(store) == epoch

      other =
        start_supervised!(
          Supervisor.child_spec({AgentStates, name: :agent_states_epoch_second}, id: :second)
        )

      assert AgentStates.projection_epoch(other) != epoch
    end
  end
end
