defmodule KaoiroServer.SessionResetsTest do
  use ExUnit.Case, async: false

  import KaoiroServer.TestTeardown

  alias KaoiroServer.AgentActivity
  alias KaoiroServer.SessionPointers
  alias KaoiroServer.SessionResets

  setup do
    # Isolated GenServer instance per test. SessionResets uses no DETS,
    # but SessionPointers.detach_session (invoked from resolve/6 on ok=true)
    # still writes DETS; run it on an isolated table too so the callback
    # cannot bleed between tests.
    resets_name = :"sr_#{System.unique_integer([:positive])}"
    pointers_name = :"sp_for_sr_#{System.unique_integer([:positive])}"
    pointers_path = Path.join([System.tmp_dir!(), "kaoiro_test_dets", "#{pointers_name}.dets"])
    File.rm(pointers_path)

    {:ok, sp_pid} =
      SessionPointers.start_link(name: pointers_name, path: pointers_path)

    {:ok, sr_pid} = SessionResets.start_link(name: resets_name)

    on_exit(fn ->
      # #159 / #161: ExUnit のリンク死と stop が競合して teardown だけが
      # 落ちる。良性の exit だけ吸収する (KaoiroServer.TestTeardown)。
      Enum.each([sr_pid, sp_pid], &stop_quietly/1)

      File.rm(pointers_path)
    end)

    %{resets: resets_name, pointers: pointers_name}
  end

  defp assert_waiter_stashed(server, agent_id, pid, attempts \\ 50)

  defp assert_waiter_stashed(server, agent_id, pid, attempts) do
    case :sys.get_state(server) do
      %{pending: %{^agent_id => %{early_join_from: {^pid, _}, early_join_monitor: monitor}}}
      when is_reference(monitor) ->
        :ok

      _ when attempts > 0 ->
        Process.sleep(10)
        assert_waiter_stashed(server, agent_id, pid, attempts - 1)

      state ->
        flunk("early waiter was not stashed: #{inspect(state)}")
    end
  end

  describe "check_and_acquire/5 (F6 の TOCTOU 芯)" do
    test "pending_ids exposes reset members without lock metadata", %{resets: sr} do
      assert SessionResets.pending_ids(sr) == MapSet.new()

      assert {:ok, first_request, _} =
               SessionResets.check_and_acquire("a.first", "new", "idle", nil, sr)

      assert {:ok, second_request, _} =
               SessionResets.check_and_acquire("a.second", "new", "idle", nil, sr)

      assert SessionResets.pending_ids(sr) == MapSet.new(["a.first", "a.second"])
      refute inspect(SessionResets.pending_ids(sr)) =~ first_request
      refute inspect(SessionResets.pending_ids(sr)) =~ second_request
    end

    test "idle 状態で lock を獲得、request_id と previous_session_id を返す", %{resets: sr} do
      assert {:ok, request_id, "sess-A"} =
               SessionResets.check_and_acquire("a.1", "new", "idle", "sess-A", sr)

      assert String.starts_with?(request_id, "rs_")
      assert SessionResets.pending?("a.1", sr)
    end

    test "waiting_input も受理", %{resets: sr} do
      assert {:ok, _, nil} =
               SessionResets.check_and_acquire("a.2", "clear", "waiting_input", nil, sr)
    end

    test "thinking など busy 状態は agent_busy で reject", %{resets: sr} do
      assert {:error, :agent_busy} =
               SessionResets.check_and_acquire("a.3", "new", "thinking", "sess", sr)

      assert {:error, :agent_busy} =
               SessionResets.check_and_acquire(
                 "a.3",
                 "new",
                 "waiting_permission",
                 "sess",
                 sr
               )

      refute SessionResets.pending?("a.3", sr)
    end

    test "既存 lock 有りでは session_reset_pending で reject (double reset ガード)", %{resets: sr} do
      assert {:ok, _, _} =
               SessionResets.check_and_acquire("a.4", "new", "idle", "sess", sr)

      assert {:error, :session_reset_pending} =
               SessionResets.check_and_acquire("a.4", "new", "idle", "sess", sr)

      assert {:error, :session_reset_pending} =
               SessionResets.check_and_acquire("a.4", "clear", "idle", "sess", sr)
    end

    test "guard_instruction 直後の check_and_acquire は agent_busy (async state-report lag 保護)",
         %{resets: sr} do
      # SessionResets の serial handle_call で連続実行される 2 call は
      # dispatch_cooldown_ms (2000ms) より遥かに短い間隔で発火するので、
      # AgentStates が idle と報告していても reset は refused される。
      assert :ok = SessionResets.guard_instruction("a.lag", sr)

      assert {:error, :agent_busy} =
               SessionResets.check_and_acquire("a.lag", "new", "idle", "sess", sr)

      refute SessionResets.pending?("a.lag", sr)
    end

    test "mode 引数は closed vocab 外だと FunctionClauseError", %{resets: sr} do
      assert_raise FunctionClauseError, fn ->
        SessionResets.check_and_acquire("a.5", "reset", "idle", "sess", sr)
      end
    end

    test "cancel は matching request_id の未relay lock だけを解除する", %{resets: sr} do
      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire("a.cancel", "new", "idle", "sess", sr)

      assert :noop = SessionResets.cancel("a.cancel", "stale", sr)
      assert SessionResets.pending?("a.cancel", sr)
      assert :ok = SessionResets.cancel("a.cancel", request_id, sr)
      refute SessionResets.pending?("a.cancel", sr)
      assert :noop = SessionResets.cancel("a.cancel", request_id, sr)
    end
  end

  describe "check_and_acquire/7 director origin (issue #677)" do
    @requester %{"kind" => "agent", "id" => "host.director"}
    @attribution %{requested_by: @requester, work_id: "wrk_677"}

    test "director lock carries requested_by and work_id; other origins carry nil", %{
      resets: sr
    } do
      assert {:ok, _rid, "sess-T"} =
               SessionResets.check_and_acquire(
                 "a.dir.target",
                 "new",
                 "idle",
                 "sess-T",
                 :director,
                 @attribution,
                 sr
               )

      assert %{origin: :director, requested_by: @requester, work_id: "wrk_677"} =
               :sys.get_state(sr).pending["a.dir.target"]

      assert {:ok, _rid, nil} =
               SessionResets.check_and_acquire("a.dir.op", "new", "idle", nil, sr)

      assert %{origin: :operator, requested_by: nil, work_id: nil} =
               :sys.get_state(sr).pending["a.dir.op"]
    end

    test "the guard keeps attribution and origin from mixing", %{resets: sr} do
      assert_raise FunctionClauseError, fn ->
        SessionResets.check_and_acquire("a.dir.bad", "new", "idle", nil, :director, %{}, sr)
      end

      assert_raise FunctionClauseError, fn ->
        SessionResets.check_and_acquire(
          "a.dir.bad",
          "new",
          "idle",
          nil,
          :operator,
          @attribution,
          sr
        )
      end

      # `apply/3` keeps the compiler's type checker from flagging a call it
      # can prove never matches (same device as the AgentAcceptance test).
      assert_raise FunctionClauseError, fn ->
        apply(SessionResets, :check_and_acquire, [
          "a.dir.bad",
          "new",
          "idle",
          nil,
          :runner,
          @attribution,
          sr
        ])
      end

      refute SessionResets.pending?("a.dir.bad", sr)
    end

    test "director origin is gated by state, cooldown and pending like the others", %{
      resets: sr
    } do
      assert {:error, :agent_busy} =
               SessionResets.check_and_acquire(
                 "a.dir.busy",
                 "new",
                 "thinking",
                 nil,
                 :director,
                 @attribution,
                 sr
               )

      assert {:ok, _, _} =
               SessionResets.check_and_acquire(
                 "a.dir.pending",
                 "new",
                 "idle",
                 nil,
                 :director,
                 @attribution,
                 sr
               )

      assert {:error, :session_reset_pending} =
               SessionResets.check_and_acquire(
                 "a.dir.pending",
                 "new",
                 "idle",
                 nil,
                 :director,
                 @attribution,
                 sr
               )
    end

    test "completion pushes peer_session_reset_result to the requester's topic", %{
      resets: sr,
      pointers: sp
    } do
      agent_id = "a.dir.complete"
      SessionPointers.record(agent_id, "sess-old", "/w", :codex, sp)
      KaoiroServerWeb.Endpoint.subscribe("wrapper:host.director")

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(
                 agent_id,
                 "new",
                 "idle",
                 "sess-old",
                 :director,
                 @attribution,
                 sr
               )

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "sess-new", nil, sr)
      _ = :sys.get_state(sr)
      :legacy_absent = SessionResets.confirm_connection(agent_id, nil, sr)

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "wrapper:host.director",
        event: "peer_session_reset_result",
        payload: %{
          "version" => "0",
          "request_id" => ^request_id,
          "agent_id" => ^agent_id,
          "mode" => "new",
          "work_id" => "wrk_677",
          "ok" => true,
          "to_session_id" => "sess-new"
        }
      }
    end

    test "failure and timeout push ok=false to the requester; operator locks push nothing",
         %{resets: held} do
      # Only the lock that is left to time out is taken here. The others are
      # taken on `held`, which has the default timeout.
      sr = :"sr_dir_fail_#{System.unique_integer([:positive])}"
      {:ok, pid} = SessionResets.start_link(name: sr, timeout_ms: 20)
      on_exit(fn -> stop_quietly(pid) end)
      KaoiroServerWeb.Endpoint.subscribe("wrapper:host.director")

      assert {:ok, failed_id, _} =
               SessionResets.check_and_acquire(
                 "a.dir.fail",
                 "clear",
                 "idle",
                 nil,
                 :director,
                 @attribution,
                 held
               )

      :ok = SessionResets.resolve("a.dir.fail", failed_id, false, "spawn_failed", nil, nil, held)

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "wrapper:host.director",
        event: "peer_session_reset_result",
        payload: %{"request_id" => ^failed_id, "ok" => false, "reason" => "spawn_failed"}
      }

      assert {:ok, timeout_id, _} =
               SessionResets.check_and_acquire(
                 "a.dir.timeout",
                 "new",
                 "idle",
                 nil,
                 :director,
                 @attribution,
                 sr
               )

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "wrapper:host.director",
        event: "peer_session_reset_result",
        payload: %{"request_id" => ^timeout_id, "ok" => false, "reason" => "timeout"}
      }

      assert {:ok, op_id, _} =
               SessionResets.check_and_acquire("a.dir.op-fail", "new", "idle", nil, held)

      :ok = SessionResets.resolve("a.dir.op-fail", op_id, false, "spawn_failed", nil, nil, held)

      refute_receive %Phoenix.Socket.Broadcast{
        event: "peer_session_reset_result",
        payload: %{"request_id" => ^op_id}
      }
    end
  end

  describe "guard_instruction/1" do
    test "lock 無し時は :ok を返し last_dispatch を stamp する", %{resets: sr} do
      assert :ok = SessionResets.guard_instruction("a.g1", sr)

      # 2 度目の guard も lock 無しなら :ok (自身の cooldown は自身を
      # blocking しない — cooldown は check_and_acquire 側のガードのみ)。
      assert :ok = SessionResets.guard_instruction("a.g1", sr)
    end

    test "既存 lock 有り時は session_reset_pending で reject", %{resets: sr} do
      assert {:ok, _, _} =
               SessionResets.check_and_acquire("a.g2", "new", "idle", "sess", sr)

      assert {:error, :session_reset_pending} =
               SessionResets.guard_instruction("a.g2", sr)
    end
  end

  describe "resolve/6" do
    test "failure callback は matching runner failure と store timeout を request_id 付きで通知する" do
      owner = self()

      callback = fn agent_id, request_id, reason ->
        send(owner, {:reset_failure, agent_id, request_id, reason})
      end

      name = :"sr_callback_#{System.unique_integer([:positive])}"

      start_supervised!({SessionResets, name: name, on_failure: callback})

      assert {:ok, failed_id, _} =
               SessionResets.check_and_acquire("a.failed", "new", "idle", nil, name)

      :ok = SessionResets.resolve("a.failed", failed_id, false, "rollback_failed", nil, nil, name)
      assert_receive {:reset_failure, "a.failed", ^failed_id, "rollback_failed"}

      assert {:ok, timeout_id, _} =
               SessionResets.check_and_acquire("a.timeout", "new", "idle", nil, name)

      # The message the timer sends.
      send(name, {:timeout, "a.timeout", timeout_id})
      assert_receive {:reset_failure, "a.timeout", ^timeout_id, "timeout"}
    end

    test "join transition_id は matched / mismatch / legacy_absent / noop を区別する", %{resets: sr} do
      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire("a.cas", "new", "idle", "old", sr)

      :ok = SessionResets.resolve("a.cas", request_id, true, nil, "new", nil, sr)
      :sys.get_state(sr)
      assert :mismatch = SessionResets.confirm_connection("a.cas", nil, "other", sr)
      assert SessionResets.pending?("a.cas", sr)
      assert :matched = SessionResets.confirm_connection("a.cas", nil, request_id, sr)
      refute SessionResets.pending?("a.cas", sr)

      assert :noop = SessionResets.confirm_connection("a.noop", nil, "anything", sr)
    end

    test "matching join が runner ok より先でも resolve(ok) が reset を完了する", %{resets: sr} do
      agent_id = "a.early-join"

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      caller =
        Task.async(fn -> SessionResets.confirm_connection(agent_id, "new", request_id, sr) end)

      :sys.get_state(sr)
      assert SessionResets.pending?(agent_id, sr)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "new", nil, sr)
      :sys.get_state(sr)
      assert :matched = Task.await(caller)
      refute SessionResets.pending?(agent_id, sr)
    end

    test "early mismatch is immediate suppression outcome and early join failure replies noop", %{
      resets: sr
    } do
      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire("a.early-fail", "new", "idle", "old", sr)

      assert :mismatch = SessionResets.confirm_connection("a.early-fail", nil, "wrong", sr)

      caller =
        Task.async(fn ->
          SessionResets.confirm_connection("a.early-fail", nil, request_id, sr)
        end)

      :sys.get_state(sr)
      :ok = SessionResets.resolve("a.early-fail", request_id, false, "spawn_failed", nil, nil, sr)
      assert :noop = Task.await(caller)
      refute SessionResets.pending?("a.early-fail", sr)
    end

    test "early absent join は runner ok まで commit せず、完了 broadcast は一度だけ送る", %{
      resets: sr
    } do
      agent_id = "a.early-absent-#{System.unique_integer([:positive])}"
      KaoiroServerWeb.Endpoint.subscribe("agents:lobby")
      on_exit(fn -> KaoiroServer.SessionStarts.delete(agent_id) end)

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      caller = Task.async(fn -> SessionResets.confirm_connection(agent_id, nil, sr) end)

      assert_waiter_stashed(sr, agent_id, caller.pid)
      assert SessionResets.pending?(agent_id, sr)
      refute_receive %Phoenix.Socket.Broadcast{event: "session_reset_completed"}

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "new", nil, sr)

      assert :legacy_absent = Task.await(caller)
      refute SessionResets.pending?(agent_id, sr)

      assert_receive %Phoenix.Socket.Broadcast{
        event: "session_reset_completed",
        payload: %{"agent_id" => ^agent_id, "to_session_id" => "new"}
      }

      refute_receive %Phoenix.Socket.Broadcast{event: "session_reset_completed"}
    end

    test "early join は default 5 秒を越えても lock timeout まで待機する", %{resets: sr} do
      agent_id = "a.early-over-five-#{System.unique_integer([:positive])}"

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      waiter =
        Task.async(fn -> SessionResets.confirm_connection(agent_id, nil, request_id, sr) end)

      assert_waiter_stashed(sr, agent_id, waiter.pid)
      assert Task.yield(waiter, 5_100) == nil

      :ok = SessionResets.resolve(agent_id, request_id, false, "spawn_failed", nil, nil, sr)
      assert :noop = Task.await(waiter)
    end

    test "dead early waiter は遅延 runner ok の commit witness にならない", %{resets: sr} do
      agent_id = "a.dead-waiter-#{System.unique_integer([:positive])}"
      KaoiroServerWeb.Endpoint.subscribe("agents:lobby")

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      waiter = spawn(fn -> SessionResets.confirm_connection(agent_id, nil, request_id, sr) end)

      assert_waiter_stashed(sr, agent_id, waiter)
      Process.exit(waiter, :kill)
      ref = Process.monitor(waiter)
      assert_receive {:DOWN, ^ref, :process, _pid, _reason}
      :sys.get_state(sr)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "new", nil, sr)
      :sys.get_state(sr)
      assert SessionResets.pending?(agent_id, sr)
      refute_receive %Phoenix.Socket.Broadcast{event: "session_reset_completed"}
    end

    test "second early join は first waiter を上書きせず duplicate_waiter で返す", %{resets: sr} do
      agent_id = "a.two-waiters-#{System.unique_integer([:positive])}"

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      first =
        Task.async(fn -> SessionResets.confirm_connection(agent_id, nil, request_id, sr) end)

      assert_waiter_stashed(sr, agent_id, first.pid)
      assert :duplicate_waiter = SessionResets.confirm_connection(agent_id, nil, request_id, sr)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "new", nil, sr)
      assert :matched = Task.await(first)
    end

    test "absent waiter は後着 exact request_id に譲り、single owner を維持する", %{resets: sr} do
      agent_id = "a.absent-yields-exact-#{System.unique_integer([:positive])}"

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      absent = Task.async(fn -> SessionResets.confirm_connection(agent_id, nil, sr) end)
      assert_waiter_stashed(sr, agent_id, absent.pid)

      exact =
        Task.async(fn -> SessionResets.confirm_connection(agent_id, nil, request_id, sr) end)

      assert :duplicate_waiter = Task.await(absent)
      assert_waiter_stashed(sr, agent_id, exact.pid)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "new", nil, sr)
      assert :matched = Task.await(exact)
    end

    test "dead first waiter の後の live reconnect が reset を完了できる", %{resets: sr} do
      agent_id = "a.dead-then-reconnect-#{System.unique_integer([:positive])}"

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      first = spawn(fn -> SessionResets.confirm_connection(agent_id, nil, request_id, sr) end)

      assert_waiter_stashed(sr, agent_id, first)
      Process.exit(first, :kill)
      :sys.get_state(sr)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "new", nil, sr)
      :sys.get_state(sr)
      assert :matched = SessionResets.confirm_connection(agent_id, nil, request_id, sr)
      refute SessionResets.pending?(agent_id, sr)
    end

    test "dead absent waiter の置換も legacy_absent で L0 suppression に入る", %{resets: sr} do
      agent_id = "a.dead-absent-replacement-#{System.unique_integer([:positive])}"

      activity =
        start_supervised!(
          {AgentActivity, name: :"activity_#{System.unique_integer([:positive])}"}
        )

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      first = spawn(fn -> SessionResets.confirm_connection(agent_id, nil, sr) end)
      assert_waiter_stashed(sr, agent_id, first)
      Process.exit(first, :kill)

      # DOWN delivery before the next call is scheduler-dependent. Replace
      # the live lock with the same dead waiter shape so this test pins the
      # actual replacement branch rather than only the already-cleared path.
      :sys.replace_state(sr, fn state ->
        update_in(state, [:pending, agent_id], fn lock ->
          %{
            lock
            | early_join_from: {first, make_ref()},
              early_join_monitor: make_ref(),
              early_join_outcome: :legacy_absent
          }
        end)
      end)

      replacement = Task.async(fn -> SessionResets.confirm_connection(agent_id, nil, sr) end)
      assert_waiter_stashed(sr, agent_id, replacement.pid)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "new", nil, sr)
      assert :legacy_absent = Task.await(replacement)

      :ok =
        AgentActivity.begin_transition(agent_id, request_id, :reset, "2026-07-28T00:00:00Z",
          server: activity
        )

      assert :rebound =
               AgentActivity.activate_or_rebind(agent_id, self(), :absent,
                 reset_result: :legacy_absent,
                 server: activity
               )

      assert %{projection_suppressed: true, session_start_observed: false} =
               AgentActivity.get(agent_id, activity)
    end

    test "delete は deferred waiter を :deleted で解除し reset を commit させない", %{resets: sr} do
      agent_id = "a.delete-waiter-#{System.unique_integer([:positive])}"
      KaoiroServerWeb.Endpoint.subscribe("agents:lobby")

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      waiter =
        Task.async(fn -> SessionResets.confirm_connection(agent_id, nil, request_id, sr) end)

      assert_waiter_stashed(sr, agent_id, waiter.pid)
      assert :ok = SessionResets.delete(agent_id, sr)
      assert :deleted = Task.await(waiter)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "new", nil, sr)
      refute_receive %Phoenix.Socket.Broadcast{event: "session_reset_completed"}
    end

    test "reset timeout は deferred waiter を :noop で解除して failed を broadcast する",
         %{resets: sr} do
      agent_id = "a.timeout-waiter-#{System.unique_integer([:positive])}"
      KaoiroServerWeb.Endpoint.subscribe("agents:lobby")
      KaoiroServerWeb.Endpoint.subscribe("wrapper:#{agent_id}")

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "old", sr)

      waiter =
        Task.async(fn -> SessionResets.confirm_connection(agent_id, nil, request_id, sr) end)

      # A join that arrives after the timeout also gets :noop. The timer has to
      # keep running while the join waits.
      assert_waiter_stashed(sr, agent_id, waiter.pid)
      assert is_integer(Process.read_timer(:sys.get_state(sr).pending[agent_id].timer_ref))
      send(sr, {:timeout, agent_id, request_id})
      assert :noop = Task.await(waiter)
      refute SessionResets.pending?(agent_id, sr)

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "agents:lobby",
        event: "session_reset_failed",
        payload: %{"agent_id" => ^agent_id, "request_id" => ^request_id, "reason" => "timeout"}
      }

      assert_receive %Phoenix.Socket.Broadcast{
        topic: topic,
        event: "session_reset_failed",
        payload: %{"request_id" => ^request_id, "reason" => "timeout"}
      }

      assert topic == "wrapper:" <> agent_id
    end

    test "ok=true は :awaiting_connect に移行 (broadcast はまだ、lock は保持)",
         %{resets: sr, pointers: sp} do
      # ADR-0036 F2 の two-phase completion: runner の ok=true は spawn 成功
      # の中間報告で、fresh wrapper の channel join まで completed broadcast を
      # 抑える (join 前に wrapper が死ぬと詐称になる)。
      SessionPointers.record("a.res.ok", "sess-old", "/w", :codex, sp)

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire("a.res.ok", "new", "idle", "sess-old", sr)

      :ok = SessionResets.resolve("a.res.ok", request_id, true, nil, "sess-new", nil, sr)

      _ = :sys.get_state(sr)
      # lock は保持されたまま (:awaiting_connect フェーズ)
      assert SessionResets.pending?("a.res.ok", sr)
    end

    test "confirm_connection で :awaiting_connect の lock を release + broadcast",
         %{resets: sr, pointers: sp} do
      SessionPointers.record("a.res.confirm", "sess-old", "/w", :codex, sp)

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(
                 "a.res.confirm",
                 "new",
                 "idle",
                 "sess-old",
                 sr
               )

      :ok = SessionResets.resolve("a.res.confirm", request_id, true, nil, "sess-new", nil, sr)
      _ = :sys.get_state(sr)
      assert SessionResets.pending?("a.res.confirm", sr)

      :legacy_absent = SessionResets.confirm_connection("a.res.confirm", nil, sr)
      refute SessionResets.pending?("a.res.confirm", sr)
    end

    test "clear completion は該当 agent の表示 projection を marker 1 行に絞り、durable IA は per-pane hide 用の watermark で残す (ADR-0036 F3 復元, 2026-07-24)",
         %{resets: sr} do
      agent_id = "a.res.clear-#{System.unique_integer([:positive])}"

      ia = %{
        "agent_id" => agent_id,
        "type" => "inter_agent_message",
        "payload" => %{
          "to" => "peer.clear",
          "conversation_id" => "clear-regression",
          "turn_number" => 1
        }
      }

      # 既存の表示 log を仕込む: put で latest state、append_log で history。
      pre_state = %{
        "version" => "0",
        "agent_id" => agent_id,
        "type" => "state_change",
        "state" => "idle",
        "session_id" => "sess-old",
        "persona" => %{},
        "ts" => "2026-07-24T00:00:00.000Z",
        "payload" => %{},
        "ext" => %{}
      }

      :ok = KaoiroServer.AgentStates.put(pre_state)

      pre_log = %{
        "version" => "0",
        "agent_id" => agent_id,
        "type" => "log",
        "session_id" => "sess-old",
        "ts" => "2026-07-24T00:00:01.000Z",
        "payload" => %{"text" => "旧 session の log"},
        "ext" => %{}
      }

      :ok = KaoiroServer.AgentStates.append_log(pre_log)

      # ADR-0051 D3-1: IA lives in the per-pane volatile projection now,
      # stamped with the same ingress-order tuple the watermark compares
      # against.
      ia_stamp = KaoiroServer.IngressOrder.allocate()
      :ok = KaoiroServer.AgentStates.upsert_ia(agent_id, ia_stamp, ia)

      on_exit(fn ->
        KaoiroServer.ClearWatermarks.delete(agent_id)
        KaoiroServer.SessionStarts.delete(agent_id)
      end)

      KaoiroServerWeb.Endpoint.subscribe("agents:lobby")

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "clear", "idle", "sess-old", sr)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "sess-new", nil, sr)
      :legacy_absent = SessionResets.confirm_connection(agent_id, nil, sr)

      # 表示 projection: history は session_boundary marker 1 行だけになる。
      histories = KaoiroServer.AgentStates.histories()
      assert [%{"type" => "session_boundary", "payload" => marker_payload}] = histories[agent_id]
      assert marker_payload["mode"] == "clear"
      assert marker_payload["previous_session_id"] == "sess-old"
      assert marker_payload["to_session_id"] == "sess-new"

      # ClearWatermarks: SessionStarts.advance_transition の {order, display}
      # を採用して record されている (per-pane IA hide の SSOT)。
      assert {{_us, _seq}, display_iso, "sess-new"} =
               KaoiroServer.SessionStarts.get(agent_id)

      assert KaoiroServer.ClearWatermarks.get_display(agent_id) == display_iso

      # IA pane は削除しない: 相手側 pane に IA が残る要件。hide は
      # agents_channel.merged_histories が watermark で per-pane に行う。
      assert [{^ia_stamp, ^ia}] = KaoiroServer.AgentStates.ia_projection()[agent_id]

      # session_reset_completed broadcast の payload に clear_watermark が入る。
      assert_receive %Phoenix.Socket.Broadcast{
        event: "session_reset_completed",
        payload: %{
          "mode" => "clear",
          "clear_watermark" => ^display_iso,
          "to_session_id" => "sess-new"
        }
      }

      # /clear は history_reset broadcast を発火しない (resume replay 専用)。
      refute_receive %Phoenix.Socket.Broadcast{event: "history_reset"}
    end

    test "new completion は表示 projection を維持し ClearWatermarks を触らない (ADR-0036 F3 復元, 2026-07-24)",
         %{resets: sr} do
      agent_id = "a.res.new-preserve-#{System.unique_integer([:positive])}"

      pre_state = %{
        "version" => "0",
        "agent_id" => agent_id,
        "type" => "state_change",
        "state" => "idle",
        "session_id" => "sess-old",
        "persona" => %{},
        "ts" => "2026-07-24T00:00:00.000Z",
        "payload" => %{},
        "ext" => %{}
      }

      :ok = KaoiroServer.AgentStates.put(pre_state)

      pre_log = %{
        "version" => "0",
        "agent_id" => agent_id,
        "type" => "log",
        "session_id" => "sess-old",
        "ts" => "2026-07-24T00:00:01.000Z",
        "payload" => %{"text" => "旧 session の log"},
        "ext" => %{}
      }

      :ok = KaoiroServer.AgentStates.append_log(pre_log)

      on_exit(fn ->
        KaoiroServer.ClearWatermarks.delete(agent_id)
        KaoiroServer.SessionStarts.delete(agent_id)
      end)

      KaoiroServerWeb.Endpoint.subscribe("agents:lobby")

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "sess-old", sr)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "sess-new", nil, sr)
      :legacy_absent = SessionResets.confirm_connection(agent_id, nil, sr)

      # 表示 projection は保持され、末尾に marker が append される。
      histories = KaoiroServer.AgentStates.histories()
      assert entries = histories[agent_id]
      assert Enum.any?(entries, &(Map.get(&1, "type") == "log"))
      assert Enum.any?(entries, &(Map.get(&1, "type") == "session_boundary"))

      # /new では ClearWatermarks は動かない (Trigger 1 は SessionStarts だけ更新)。
      assert KaoiroServer.ClearWatermarks.get(agent_id) == nil

      # session_reset_completed broadcast に clear_watermark は入らない (mode=new)。
      assert_receive %Phoenix.Socket.Broadcast{
        event: "session_reset_completed",
        payload: %{"mode" => "new"} = payload
      }

      refute Map.has_key?(payload, "clear_watermark")
    end

    test "confirm_connection は :spawning 中でも present mismatch を抑止として返す",
         %{resets: sr} do
      assert {:ok, _rid, _} =
               SessionResets.check_and_acquire("a.res.early", "new", "idle", "sess", sr)

      # runner ok より前でも stale id は :mismatch。legacy absent / matching
      # join は runner outcome まで caller を待たせるので、ここでは使わない。
      :mismatch = SessionResets.confirm_connection("a.res.early", nil, "wrong", sr)
      assert SessionResets.pending?("a.res.early", sr)
    end

    test "confirm_connection は pending 無し (通常 restart) では no-op",
         %{resets: sr} do
      assert :noop = SessionResets.confirm_connection("a.restart.norm", nil, sr)
      refute SessionResets.pending?("a.restart.norm", sr)
      # 実機検収 2 (2026-07-23 マスター指示) Trigger 1 の陰性 pin:
      # 通常 restart の confirm_connection では境界を advance しない
      # (dogfood 再起動 + resume 保護の要)。
      assert KaoiroServer.ClearWatermarks.get("a.restart.norm") == nil
    end

    test "Trigger 1: /new completion の confirm_connection は開始点だけを記録",
         %{resets: sr, pointers: sp} do
      agent_id = "a.res.trigger1-new-#{System.unique_integer([:positive])}"
      SessionPointers.record(agent_id, "sess-old", "/w", :codex, sp)
      on_exit(fn -> KaoiroServer.SessionStarts.delete(agent_id) end)

      {:ok, request_id, _} =
        SessionResets.check_and_acquire(agent_id, "new", "idle", "sess-old", sr)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "sess-new", nil, sr)
      # confirm_connection 直前は開始点未 seed。
      assert KaoiroServer.ClearWatermarks.get(agent_id) == nil

      :legacy_absent = SessionResets.confirm_connection(agent_id, nil, sr)

      assert {{us, seq}, iso, sid} = KaoiroServer.SessionStarts.get(agent_id)
      assert is_integer(us) and is_integer(seq)
      assert String.match?(iso, ~r/^\d{4}-\d{2}-\d{2}T/)
      # M3: Trigger 1 は resolve/6 の to_session_id を record に載せる。
      assert sid == "sess-new"
    end

    test "Trigger 1: /clear completion は開始点と ClearWatermarks 両方を記録 (ADR-0036 F3 復元, 2026-07-24)",
         %{resets: sr} do
      agent_id = "a.res.trigger1-clear-#{System.unique_integer([:positive])}"

      on_exit(fn ->
        KaoiroServer.ClearWatermarks.delete(agent_id)
        KaoiroServer.SessionStarts.delete(agent_id)
      end)

      {:ok, request_id, _} =
        SessionResets.check_and_acquire(agent_id, "clear", "idle", "sess-old", sr)

      :ok = SessionResets.resolve(agent_id, request_id, true, nil, "sess-new", nil, sr)
      :legacy_absent = SessionResets.confirm_connection(agent_id, nil, sr)

      assert {{us, seq}, iso, "sess-new"} =
               KaoiroServer.SessionStarts.get(agent_id)

      # /clear は SessionStarts の {order, display} を ClearWatermarks に採用する
      # (operator clear_history の adopt_session_start_watermark と同型)。
      # ClearWatermarks は transition sid を持たない (record/4 は sid=nil で
      # 呼ばれる) が、pane hide filter は order tuple だけを見るので機能する。
      assert {{^us, ^seq}, ^iso, nil} =
               KaoiroServer.ClearWatermarks.get(agent_id)
    end

    test "ok=false で lock を release、SessionPointers は変更しない", %{resets: sr} do
      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire("a.res.fail", "new", "idle", "sess", sr)

      :ok =
        SessionResets.resolve(
          "a.res.fail",
          request_id,
          false,
          "spawn_failed",
          nil,
          nil,
          sr
        )

      _ = :sys.get_state(sr)
      refute SessionResets.pending?("a.res.fail", sr)
    end

    # issue #397: permission_ceiling_conflict carries the structured per-axis
    # detail through resolve/6+ into the session_reset_failed broadcast.
    test "ok=false かつ ceiling_conflict 付きの resolve は broadcast に detail を含める",
         %{resets: sr} do
      agent_id = "a.res.ceiling-#{System.unique_integer([:positive])}"
      KaoiroServerWeb.Endpoint.subscribe("agents:lobby")

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "sess", sr)

      ceiling_conflict = [
        %{"axis" => "approval", "current" => "never", "ceiling" => "local"}
      ]

      :ok =
        SessionResets.resolve(
          agent_id,
          request_id,
          false,
          "permission_ceiling_conflict",
          nil,
          ceiling_conflict,
          sr
        )

      assert_receive %Phoenix.Socket.Broadcast{
        event: "session_reset_failed",
        payload: %{
          "agent_id" => ^agent_id,
          "reason" => "permission_ceiling_conflict",
          "ceiling_conflict" => ^ceiling_conflict
        }
      }

      refute SessionResets.pending?(agent_id, sr)
    end

    test "ceiling_conflict が nil の resolve は broadcast にキー自体を含めない", %{resets: sr} do
      agent_id = "a.res.no-ceiling-#{System.unique_integer([:positive])}"
      KaoiroServerWeb.Endpoint.subscribe("agents:lobby")

      assert {:ok, request_id, _} =
               SessionResets.check_and_acquire(agent_id, "new", "idle", "sess", sr)

      :ok = SessionResets.resolve(agent_id, request_id, false, "spawn_failed", nil, nil, sr)

      assert_receive %Phoenix.Socket.Broadcast{
        event: "session_reset_failed",
        payload: payload
      }

      refute Map.has_key?(payload, "ceiling_conflict")
    end

    test "stale request_id は silent drop (ADR-0036 F7)", %{resets: sr} do
      assert {:ok, _real_rid, _} =
               SessionResets.check_and_acquire("a.res.stale", "new", "idle", "sess", sr)

      # 別の request_id で resolve → lock は生き残る、broadcast も発火しない。
      :ok =
        SessionResets.resolve(
          "a.res.stale",
          "rs_ghost",
          true,
          nil,
          "sess-new",
          nil,
          sr
        )

      _ = :sys.get_state(sr)
      assert SessionResets.pending?("a.res.stale", sr)
    end

    test "未 pending の agent は silent drop", %{resets: sr} do
      :ok = SessionResets.resolve("a.res.none", "rs_x", true, nil, nil, nil, sr)
      _ = :sys.get_state(sr)
      refute SessionResets.pending?("a.res.none", sr)
    end
  end

  describe "delete/1" do
    test "lock と last_dispatch を purge、timer_ref を cancel", %{resets: sr} do
      assert {:ok, _rid, _} =
               SessionResets.check_and_acquire("a.del", "new", "idle", "sess", sr)

      assert :ok = SessionResets.guard_instruction("a.del.g", sr)

      assert :ok = SessionResets.delete("a.del", sr)
      assert :ok = SessionResets.delete("a.del.g", sr)

      refute SessionResets.pending?("a.del", sr)
      # cleanup 後の check_and_acquire は再度成立する (cooldown もリセット済み)。
      assert {:ok, _, _} =
               SessionResets.check_and_acquire("a.del.g", "new", "idle", "sess", sr)
    end

    test "未知 agent の delete は :ok の no-op", %{resets: sr} do
      assert :ok = SessionResets.delete("a.del.unknown", sr)
    end
  end
end
