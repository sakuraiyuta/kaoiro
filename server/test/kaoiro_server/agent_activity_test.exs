defmodule KaoiroServer.AgentActivityTest do
  use ExUnit.Case, async: true

  alias KaoiroServer.AgentActivity

  defp ts(second),
    do: "2026-07-28T00:00:#{String.pad_leading(Integer.to_string(second), 2, "0")}Z"

  defp env(agent_id, type \\ "state_change", sid \\ "sid-a") do
    %{"agent_id" => agent_id, "type" => type, "session_id" => sid}
  end

  setup do
    name = String.to_atom("activity_#{System.unique_integer([:positive])}")
    %{store: start_supervised!({AgentActivity, name: name, pending_ttl_ms: 20})}
  end

  test "replayed results touch activity without adopting or changing a live session", %{
    store: store
  } do
    AgentActivity.record_envelope(env("replay", "result", "historical"), self(), ts(1),
      server: store,
      replay: true
    )

    assert %{session_id: nil, turns: 0, last_activity_at: activity} =
             AgentActivity.get("replay", store)

    assert activity == ts(1)

    AgentActivity.record_envelope(env("live", "result", "current"), self(), ts(2), server: store)

    AgentActivity.record_envelope(env("live", "result", "historical"), self(), ts(3),
      server: store,
      replay: true
    )

    assert %{session_id: "current", turns: 1, last_activity_at: activity} =
             AgentActivity.get("live", store)

    assert activity == ts(3)
  end

  test "unknown agent is bound to its owner and result increments once", %{store: store} do
    AgentActivity.record_envelope(env("a", "result"), self(), ts(1), server: store)
    :sys.get_state(store)

    assert %{owner: owner, session_start_observed: false, turns: 1, last_activity_at: activity} =
             AgentActivity.get("a", store)

    assert owner == self()
    assert activity == ts(1)
  end

  test "new session result resets before it increments", %{store: store} do
    AgentActivity.record_envelope(env("a", "result", "old"), self(), ts(1), server: store)
    :sys.get_state(store)
    AgentActivity.record_envelope(env("a", "result", "new"), self(), ts(2), server: store)
    :sys.get_state(store)

    assert %{
             session_id: "new",
             session_start_observed: true,
             turns: 1,
             session_started_at: started
           } =
             AgentActivity.get("a", store)

    assert started == ts(2)
  end

  test "matching join activates a pending transition and lazy sid adopts without reset", %{
    store: store
  } do
    assert :ok = AgentActivity.begin_transition("a", "p1", :restore, ts(1), server: store)
    assert :activated = AgentActivity.activate_or_rebind("a", self(), "p1", server: store)

    AgentActivity.record_envelope(env("a", "result", "lazy-sid"), self(), ts(2), server: store)
    :sys.get_state(store)

    assert %{
             session_id: "lazy-sid",
             awaiting_sid: false,
             turns: 1,
             session_origin: "resumed",
             session_started_at: started
           } =
             AgentActivity.get("a", store)

    assert started == ts(1)
  end

  test "spawn origin is independent of failure cleanup kind", %{store: store} do
    :ok =
      AgentActivity.begin_transition("a", "p", :spawn, ts(1),
        server: store,
        session_origin: "resumed"
      )

    assert :activated = AgentActivity.activate_or_rebind("a", self(), "p", server: store)
    assert %{session_origin: "resumed", awaiting_sid: true} = AgentActivity.get("a", store)
    assert :rebound = AgentActivity.activate_or_rebind("a", self(), nil, server: store)
    assert %{session_origin: nil} = AgentActivity.get("a", store)
  end

  test "only matching transitions grant their origin", %{store: store} do
    for {kind, expected} <- [spawn: "new", reset: "new", restore: "resumed"] do
      id = Atom.to_string(kind)
      :ok = AgentActivity.begin_transition(id, "first", kind, ts(1), server: store)
      assert :rebound = AgentActivity.activate_or_rebind(id, self(), "other", server: store)
      assert %{session_origin: nil} = AgentActivity.get(id, store)
      assert :activated = AgentActivity.activate_or_rebind(id, self(), "first", server: store)
      assert %{session_origin: ^expected} = AgentActivity.get(id, store)

      AgentActivity.record_envelope(env(id, "result", "sid"), self(), ts(2), server: store)
      AgentActivity.record_envelope(env(id, "result", "later"), self(), ts(3), server: store)

      assert %{session_origin: nil, session_id: "later", turns: 1} =
               AgentActivity.get(id, store)
    end
  end

  test "pending_ids exposes a positive transition without transaction metadata" do
    store =
      start_supervised!({AgentActivity, name: nil, pending_ttl_ms: 5_000},
        id: :pending_ids_activity
      )

    assert AgentActivity.pending_ids(store) == MapSet.new()

    assert :ok =
             AgentActivity.begin_transition("a", "private-transition", :restore, ts(1),
               server: store
             )

    assert AgentActivity.pending_ids(store) == MapSet.new(["a"])
    refute inspect(AgentActivity.pending_ids(store)) =~ "private-transition"
  end

  test "old-owner casts cannot affect an activated generation", %{store: store} do
    old_owner = self()
    AgentActivity.record_envelope(env("a", "result", "old"), old_owner, ts(1), server: store)
    :sys.get_state(store)
    assert :ok = AgentActivity.begin_transition("a", "p1", :restore, ts(2), server: store)

    new_owner = spawn(fn -> Process.sleep(100) end)
    assert :activated = AgentActivity.activate_or_rebind("a", new_owner, "p1", server: store)
    AgentActivity.record_envelope(env("a", "result", "old"), old_owner, ts(3), server: store)
    :sys.get_state(store)

    assert %{owner: ^new_owner, turns: 0, session_id: nil} = AgentActivity.get("a", store)
  end

  test "begin から activate まで旧 current の result は継続計測される", %{store: store} do
    AgentActivity.record_envelope(env("a", "result", "old"), self(), ts(1), server: store)
    :sys.get_state(store)
    assert :ok = AgentActivity.begin_transition("a", "p1", :restore, ts(2), server: store)

    AgentActivity.record_envelope(env("a", "result", "old"), self(), ts(3), server: store)
    :sys.get_state(store)
    assert %{turns: 2, session_id: "old"} = AgentActivity.get("a", store)
  end

  test "restore failure keeps old current entry while spawn failure removes it", %{store: store} do
    AgentActivity.record_envelope(env("a", "result", "old"), self(), ts(1), server: store)
    :sys.get_state(store)
    :ok = AgentActivity.begin_transition("a", "restore", :restore, ts(2), server: store)
    assert :aborted = AgentActivity.resolve_transition("a", "restore", false, server: store)
    assert %{turns: 1, session_id: "old"} = AgentActivity.get("a", store)

    :ok = AgentActivity.begin_transition("fresh", "spawn", :spawn, ts(3), server: store)
    assert :aborted = AgentActivity.resolve_transition("fresh", "spawn", false, server: store)
    assert AgentActivity.get("fresh", store) == nil
  end

  test "superseded p1 join cannot activate p2 pending" do
    store =
      start_supervised!({AgentActivity, name: nil, pending_ttl_ms: 60_000},
        id: :superseded_activity
      )

    :ok = AgentActivity.begin_transition("a", "p1", :restore, ts(1), server: store)
    assert is_integer(Process.cancel_timer(:sys.get_state(store).pending["a"].timer_ref))
    :ok = AgentActivity.begin_transition("a", "p2", :restore, ts(2), server: store)
    assert is_integer(Process.cancel_timer(:sys.get_state(store).pending["a"].timer_ref))
    assert :rebound = AgentActivity.activate_or_rebind("a", self(), "p1", server: store)
    assert %{projection_suppressed: true} = AgentActivity.get("a", store)
    assert :activated = AgentActivity.activate_or_rebind("a", self(), "p2", server: store)

    assert %{session_started_at: started, projection_suppressed: false} =
             AgentActivity.get("a", store)

    assert started == ts(2)
  end

  test "error result も加算し log/state/IA は加算しない", %{store: store} do
    AgentActivity.record_envelope(env("a", "state_change"), self(), ts(1), server: store)
    AgentActivity.record_envelope(env("a", "log"), self(), ts(2), server: store)
    AgentActivity.record_envelope(env("a", "inter_agent_message"), self(), ts(3), server: store)
    AgentActivity.record_envelope(env("a", "result"), self(), ts(4), server: store)
    :sys.get_state(store)
    assert %{turns: 1} = AgentActivity.get("a", store)
  end

  test "L2 mismatch is force-suppressed even without an Activity pending", %{store: store} do
    assert :rebound =
             AgentActivity.activate_or_rebind("a", self(), "stale",
               reset_result: :mismatch,
               server: store
             )

    assert %{projection_suppressed: true} = AgentActivity.get("a", store)
  end

  test "legacy absent is force-suppressed and a consumed id reconnect is not", %{store: store} do
    :ok = AgentActivity.begin_transition("a", "p1", :reset, ts(1), server: store)

    assert :rebound =
             AgentActivity.activate_or_rebind("a", self(), :absent,
               reset_result: :legacy_absent,
               server: store
             )

    assert %{projection_suppressed: true} = AgentActivity.get("a", store)
    assert :activated = AgentActivity.activate_or_rebind("a", self(), "p1", server: store)
    assert %{projection_suppressed: false} = AgentActivity.get("a", store)
    assert :rebound = AgentActivity.activate_or_rebind("a", self(), "p1", server: store)
    assert %{projection_suppressed: false} = AgentActivity.get("a", store)
  end

  test "pending CAS, failure behavior, and ttl preserve newer transactions", %{store: store} do
    assert :ok = AgentActivity.begin_transition("a", "p1", :spawn, ts(1), server: store)
    assert :ok = AgentActivity.begin_transition("a", "p2", :restore, ts(2), server: store)
    assert :noop = AgentActivity.resolve_transition("a", "p1", false, server: store)
    assert :aborted = AgentActivity.resolve_transition("a", "p2", false, server: store)

    assert :ok = AgentActivity.begin_transition("a", "p3", :restore, ts(3), server: store)
    Process.sleep(30)
    assert :rebound = AgentActivity.activate_or_rebind("a", self(), "p3", server: store)
    assert %{projection_suppressed: false} = AgentActivity.get("a", store)
  end

  test "unmatched pending join suppresses projections until a trusted reset", %{store: store} do
    AgentActivity.record_envelope(env("a", "result", "old"), self(), ts(1), server: store)
    :sys.get_state(store)
    assert :ok = AgentActivity.begin_transition("a", "p1", :restore, ts(2), server: store)
    assert :rebound = AgentActivity.activate_or_rebind("a", self(), nil, server: store)
    assert %{projection_suppressed: true} = AgentActivity.get("a", store)

    AgentActivity.record_envelope(env("a", "state_change", "new"), self(), ts(3), server: store)
    :sys.get_state(store)
    assert %{projection_suppressed: false, session_id: "new"} = AgentActivity.get("a", store)
  end

  test "last_activity_at never regresses", %{store: store} do
    AgentActivity.record_envelope(env("a"), self(), ts(8), server: store)
    :sys.get_state(store)
    AgentActivity.record_envelope(env("a"), self(), ts(3), server: store)
    :sys.get_state(store)
    assert %{last_activity_at: activity} = AgentActivity.get("a", store)
    assert activity == ts(8)
  end

  test "ordinary reconnect rebinds owner without resetting observed session", %{store: store} do
    :ok = AgentActivity.begin_transition("a", "p1", :restore, ts(1), server: store)
    :activated = AgentActivity.activate_or_rebind("a", self(), "p1", server: store)
    AgentActivity.record_envelope(env("a", "result", "sid"), self(), ts(2), server: store)
    :sys.get_state(store)

    next_owner = spawn(fn -> Process.sleep(50) end)
    assert :rebound = AgentActivity.activate_or_rebind("a", next_owner, nil, server: store)

    assert %{owner: ^next_owner, session_id: "sid", turns: 1, session_started_at: started} =
             AgentActivity.get("a", store)

    assert started == ts(1)
  end

  test "absent correlation degrades without activation and TTL does not revive suppression", %{
    store: store
  } do
    :ok = AgentActivity.begin_transition("a", "p1", :restore, ts(1), server: store)
    assert :rebound = AgentActivity.activate_or_rebind("a", self(), nil, server: store)
    assert %{projection_suppressed: true} = AgentActivity.get("a", store)
    Process.sleep(30)
    assert :rebound = AgentActivity.activate_or_rebind("a", self(), nil, server: store)
    assert %{projection_suppressed: true} = AgentActivity.get("a", store)
  end

  test "activate cannot bypass the active-entry cap", %{store: store} do
    for n <- 1..1000 do
      AgentActivity.record_envelope(env("cap-#{n}"), self(), ts(1), server: store)
    end

    :sys.get_state(store)
    :ok = AgentActivity.begin_transition("overflow", "p1", :spawn, ts(2), server: store)
    assert :capped = AgentActivity.activate_or_rebind("overflow", self(), "p1", server: store)
    assert AgentActivity.get("overflow", store) == nil
    assert map_size(AgentActivity.snapshot(store)) == 1000
  end

  test "first rebind cannot bypass the active-entry cap", %{store: store} do
    for n <- 1..1000 do
      AgentActivity.record_envelope(env("rebind-cap-#{n}"), self(), ts(1), server: store)
    end

    :sys.get_state(store)

    assert :capped =
             AgentActivity.activate_or_rebind("rebind-overflow", self(), nil, server: store)

    assert AgentActivity.get("rebind-overflow", store) == nil
    assert map_size(AgentActivity.snapshot(store)) == 1000
  end
end
