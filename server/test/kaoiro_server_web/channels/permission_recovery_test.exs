defmodule KaoiroServerWeb.PermissionRecoveryTest do
  # issue 1657: a Codex or Grok agent that waits for its permission settings, in
  # the operator's list, and the operator's request while the latest envelope
  # carries no metadata.
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{
    AgentAcceptance,
    AgentStates,
    PermissionRecovery,
    PermissionSettings,
    SessionLifecycleEvents,
    SessionPointers,
    TransportLimits
  }

  alias KaoiroServerWeb.{AgentsChannel, ClientSocket, WrapperChannel, WrapperSocket}

  @cases "../../../../protocol/fixtures/permission-recovery.json"
         |> Path.expand(__DIR__)
         |> File.read!()
         |> Jason.decode!()

  @engines ~w(codex grok)
  @rejections ~w(instruction_rejected attach_rejected)
  @named_keys ~w(engine session_capabilities permission_gate permission_control)
  @axes %{
    "sandbox" => %{"max" => "workspace-write"},
    "network_access" => %{"max" => true}
  }
  @requested %{"sandbox" => "workspace-write", "network_access" => false}

  setup do
    Application.put_env(:kaoiro_server, :client_tokens, "recovery-operator:operator")
    on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)
    %{id: "recovery-#{System.unique_integer([:positive])}"}
  end

  defp operator do
    fingerprint = KaoiroServer.Auth.socket_id("recovery-operator")

    {:ok, _reply, channel} =
      ClientSocket
      |> socket(nil, %{role: :operator, credential: {:token_fingerprint, fingerprint}})
      |> subscribe_and_join(AgentsChannel, "agents:lobby")

    channel
  end

  defp wrapper(id, engine) do
    {:ok, _reply, channel} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(WrapperChannel, "wrapper:" <> id, %{
        "persona_id" => "default",
        "permission_sync" => %{"engine" => engine},
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_resync" => "skip-v1",
        "delivery_generation" => id
      })

    channel
  end

  defp envelope(id, type, ext, session \\ "s-1") do
    base = %{
      "version" => "0",
      "agent_id" => id,
      "persona" => %{"id" => "mio", "name" => "Mio", "sprite_set" => "mio"},
      "ts" => "2026-12-16T00:00:00Z",
      "type" => type,
      "state" => "waiting_input",
      "payload" => %{},
      "ext" => ext
    }

    if session, do: Map.put(base, "session_id", session), else: base
  end

  defp capabilities(axes) do
    base = %{
      "supports_attachments" => true,
      "supports_user_input_dialog" => true,
      "supports_permission_switch" => true,
      "supports_session_reset" => true,
      "session_reset_modes" => ["new", "clear"]
    }

    if axes == :absent, do: base, else: Map.put(base, "permission_switch_axes", axes)
  end

  defp control(engine, revision \\ 0) do
    %{
      "revision" => revision,
      "requested" => @requested,
      "status" => "unknown",
      "reason" => "observation_unavailable",
      "constraints" => %{
        "approval" => if(engine == "codex", do: "never", else: "on-request"),
        "enforcement" => "os"
      },
      "submitted" => %{
        "revision" => revision,
        "requested" => @requested,
        "execution_id" => "e-#{revision}"
      }
    }
  end

  @gate %{
    "status" => "blocked",
    "reason" => "observation_unavailable",
    "revision" => 0,
    "since" => "2026-12-16T00:00:00Z"
  }

  # What a blocked agent reports with every state.
  defp blocked(engine, axes \\ @axes) do
    ext = %{
      "engine" => engine,
      "session_capabilities" => capabilities(axes),
      "permission_control" => control(engine)
    }

    if engine == "grok", do: Map.put(ext, "permission_gate", @gate), else: ext
  end

  # The same agent once it can run again.
  defp running("codex") do
    applied = control("codex") |> Map.drop(["reason"]) |> Map.put("status", "applying")
    Map.put(blocked("codex"), "permission_control", applied)
  end

  defp running("grok"), do: Map.delete(blocked("grok"), "permission_gate")

  defp send_ok(channel, envelope),
    do: assert_reply(push(channel, "envelope", envelope), :ok)

  defp report(channel, id, ext, session \\ "s-1"),
    do: send_ok(channel, envelope(id, "state_change", ext, session))

  defp reject(channel, id, ext \\ %{}, session \\ "s-1"),
    do: send_ok(channel, envelope(id, "instruction_rejected", ext, session))

  # A blocked agent whose latest envelope names nothing.
  defp gap(id, engine) do
    channel = wrapper(id, engine)
    report(channel, id, blocked(engine))
    reject(channel, id)
    channel
  end

  defp request(channel, id, patch \\ %{"network_access" => true}),
    do: push(channel, "set_permission", Map.merge(%{"version" => "0", "agent_id" => id}, patch))

  defp rows(id) do
    {:ok, %{"requests" => requests}} = AgentStates.action_marker_snapshot()
    for %{"kind" => "permission_recovery"} = row <- Map.get(requests, id, []), do: row
  end

  defp listed?(id), do: rows(id) != []

  defp saved(id) do
    counters = :sys.get_state(PermissionSettings).counters
    {PermissionSettings.get(id), Map.get(counters, id, 0)}
  end

  defp audited(id) do
    for %{kind: "permission_requested"} = event <- SessionLifecycleEvents.list_for_agent(id),
        do: event
  end

  defp kill(channel) do
    Process.unlink(channel.channel_pid)
    monitor = Process.monitor(channel.channel_pid)
    Process.exit(channel.channel_pid, :kill)
    assert_receive {:DOWN, ^monitor, :process, _, :killed}
  end

  defp disconnect(channel) do
    Process.unlink(channel.channel_pid)
    monitor = Process.monitor(channel.channel_pid)
    assert :ok = close(channel)
    assert_receive {:DOWN, ^monitor, :process, _, _}
  end

  defp wait_until(check, left \\ 200) do
    cond do
      check.() -> :ok
      left == 0 -> flunk("condition not reached")
      true -> Process.sleep(5) && wait_until(check, left - 1)
    end
  end

  # Keeps the agent's acceptance worker busy, so that a request waits there
  # after its early checks.
  defp hold_worker(id) do
    test = self()

    spawn_link(fn ->
      AgentAcceptance.run(id, :set_permission, fn ->
        send(test, {:held, self()})

        receive do
          :release -> :ok
        end
      end)
    end)

    assert_receive {:held, worker}
    worker
  end

  defp waiting_request(id, operator, patch \\ %{"network_access" => true}) do
    worker = hold_worker(id)
    ref = request(operator, id, patch)
    wait_until(fn -> Process.info(worker, :message_queue_len) == {:message_queue_len, 1} end)
    {worker, ref}
  end

  # The refusal leaves no trace in any store, on the wire or in the audit.
  defp assert_refused_at_release(id, worker, ref) do
    @endpoint.subscribe("wrapper:" <> id)
    before = {saved(id), AgentStates.get_envelope(id)}
    send(worker, :release)
    assert_reply ref, :error, %{reason: "permission_not_ready"}
    assert {saved(id), AgentStates.get_envelope(id)} == before
    assert {_, 0} = elem(before, 0)
    refute_receive %{event: "set_permission"}, 20
    assert audited(id) == []
  end

  defp overlay_pending(id) do
    pending =
      "codex"
      |> control(1)
      |> Map.drop(~w(reason submitted))
      |> Map.put("status", "pending")

    assert :ok = AgentStates.overlay_permission_control(id, pending)
  end

  describe "the list row" do
    for {%{"name" => name, "ext" => ext, "row" => row}, index} <- Enum.with_index(@cases) do
      test "case #{index}: #{name}", %{id: id} do
        channel = wrapper(id, "codex")
        report(channel, id, unquote(Macro.escape(ext)))
        assert rows(id) == List.wrap(unquote(Macro.escape(row)))
      end
    end

    test "follows the block, not the wait state", %{id: id} do
      channel = wrapper(id, "codex")

      for state <- ~w(waiting_permission waiting_input) do
        send_ok(channel, %{envelope(id, "state_change", blocked("codex")) | "state" => state})
        assert listed?(id)
        send_ok(channel, %{envelope(id, "state_change", running("codex")) | "state" => state})
        refute listed?(id)
      end
    end

    test "has no external engine", %{id: id} do
      SessionPointers.record(id, nil, "/launch", "sample-engine")
      assert %{engine: "sample-engine"} = SessionPointers.get(id)
      channel = wrapper(id, "codex")

      for engine <- @engines do
        report(channel, id, blocked(engine))
        refute listed?(id)
      end
    end

    test "leaves Codex with the accepted request, in its store call", %{id: id} do
      channel = wrapper(id, "codex")
      operator = operator()
      report(channel, id, blocked("codex"))
      assert_push "action_marker_changed", %{"requests" => [%{"engine" => "codex"}]}

      assert_reply request(operator, id), :ok, %{"revision" => 1}
      assert_push "action_marker_changed", %{"agent_id" => ^id, "requests" => []}
      # A report from before the request arrives late.
      report(channel, id, blocked("codex"))
      refute listed?(id)
      reject(channel, id)
      refute listed?(id)
      # The next execution fails in the same way.
      report(channel, id, %{blocked("codex") | "permission_control" => control("codex", 1)})
      assert listed?(id)
    end

    test "leaves Grok only with a report without the gate", %{id: id} do
      channel = wrapper(id, "grok")
      report(channel, id, blocked("grok"))
      assert_reply request(operator(), id), :ok, %{"revision" => 1}
      assert listed?(id)

      refused = %{
        "revision" => 1,
        "requested" => %{@requested | "network_access" => true},
        "status" => "failed",
        "reason" => "exceeds_launch_ceiling",
        "constraints" => %{"approval" => "on-request", "enforcement" => "os"}
      }

      report(channel, id, %{blocked("grok") | "permission_control" => refused})
      assert listed?(id)
      report(channel, id, running("grok"))
      refute listed?(id)
    end

    for engine <- @engines do
      test "#{engine}: ends with the connection and returns with its state", %{id: id} do
        channel = gap(id, unquote(engine))
        assert [row] = rows(id)
        disconnect(channel)
        refute listed?(id)

        again = wrapper(id, unquote(engine))
        refute listed?(id)
        report(again, id, blocked(unquote(engine)))
        assert rows(id) == [row]

        operator()
        assert_push "action_marker_snapshot", %{"requests" => %{^id => [^row]}}
      end
    end

    test "is independent of the markers and the other requests", %{id: id} do
      channel = wrapper(id, "grok")
      pending = %{"pending_permission" => %{"request_id" => "p", "tool_name" => "Bash"}}
      question = %{"pending_question" => %{"request_id" => "q", "questions" => []}}
      all = blocked("grok") |> Map.merge(pending) |> Map.merge(question)
      report(channel, id, all)

      marks =
        for reason <- ~w(one two three) do
          ref = push(channel, "action_marker_raise", %{"version" => "0", "reason" => reason})
          assert_reply ref, :ok, %{"id" => mark}
          mark
        end

      kinds = fn ->
        {:ok, %{"agents" => agents, "requests" => requests}} =
          AgentStates.action_marker_snapshot()

        {length(Map.get(agents, id, [])), Enum.map(Map.get(requests, id, []), & &1["kind"])}
      end

      assert kinds.() == {3, ~w(permission question permission_recovery)}
      operator = operator()

      for mark <- [hd(marks), "permission_recovery"] do
        push(operator, "clear_action_marker", %{
          "version" => "0",
          "agent_id" => id,
          "id" => mark
        })
        |> assert_reply(_status, _reply)
      end

      assert kinds.() == {2, ~w(permission question permission_recovery)}
      report(channel, id, Map.drop(all, ["pending_permission"]))
      assert kinds.() == {2, ~w(question permission_recovery)}
      report(channel, id, Map.drop(all, ~w(pending_permission permission_gate)))
      assert kinds.() == {2, ~w(question)}
    end

    test "keeps the largest snapshot within the production frame budget" do
      requests = [
        %{"kind" => "permission"},
        %{"kind" => "question"},
        for(
          %{"ext" => ext} <- @cases,
          record = PermissionRecovery.from_report(ext),
          do: PermissionRecovery.row(record)
        )
        |> Enum.max_by(&byte_size(Jason.encode!(&1)))
      ]

      assert %{
               "switch_axes" => %{"sandbox" => _, "network_access" => _, "approval" => _},
               "gate" => %{"reason" => _, "revision" => _, "step" => _}
             } = List.last(requests)

      agents = for i <- 1..1000, do: String.pad_leading(Integer.to_string(i), 256, "x")

      markers =
        for j <- 1..3 do
          %{
            "id" => Base.url_encode64(<<j::128>>, padding: false),
            "reason" => String.duplicate("\\", 512),
            "updated_at" => "2026-12-16T00:00:00.000000Z"
          }
        end

      assert TransportLimits.snapshot_frame_fits?("action_marker_snapshot", %{
               "version" => "0",
               "agents" => Map.new(agents, &{&1, markers}),
               "requests" => Map.new(agents, &{&1, requests})
             })
    end
  end

  # Without a refusal both pass, so nothing else in the report stops them. The
  # values that a refusal leaves on display (issue 2249) must not let them pass.
  test "a refusal stops a reset and a request that were possible before", %{id: id} do
    operator = operator()
    limits = %{"rate_limits" => %{"seven_day" => %{"utilization" => 0.5}}, "model" => "m"}

    for rejection <- [nil | @rejections],
        {command, body, reason} <- [
          {"session_reset", %{"mode" => "new"}, "unsupported_session_reset"},
          {"set_permission", %{"network_access" => true}, "permission_not_ready"}
        ] do
      agent = "#{id}-#{command}-#{rejection}"
      on_exit(fn -> KaoiroServer.SessionResets.delete(agent) end)
      channel = wrapper(agent, "codex")
      report(channel, agent, Map.merge(running("codex"), limits))
      if rejection, do: send_ok(channel, envelope(agent, rejection, %{}))
      ref = push(operator, command, Map.merge(%{"version" => "0", "agent_id" => agent}, body))
      assert_reply ref, status, reply
      expected = if rejection, do: {:error, reason}, else: {:ok, nil}
      assert {rejection, command, {status, reply[:reason]}} == {rejection, command, expected}
    end
  end

  describe "a request while the latest envelope names nothing" do
    for engine <- @engines, rejection <- @rejections do
      test "#{engine} after #{rejection}: accepted within the reported limits", %{id: id} do
        channel = wrapper(id, unquote(engine))
        operator = operator()
        @endpoint.subscribe("wrapper:" <> id)
        report(channel, id, blocked(unquote(engine)))
        before = saved(id)
        send_ok(channel, envelope(id, unquote(rejection), %{}))
        assert saved(id) == before
        assert listed?(id)

        stored = AgentStates.get_envelope(id)
        for key <- @named_keys -- ["permission_control"], do: refute(stored["ext"][key])

        assert_reply request(operator, id, %{"sandbox" => "danger-full-access"}), :error, %{
          reason: "exceeds_launch_ceiling"
        }

        for mode <- ~w(new clear) do
          ref = push(operator, "session_reset", %{"agent_id" => id, "mode" => mode})
          assert_reply ref, :error, %{reason: "unsupported_session_reset"}
        end

        assert saved(id) == before
        assert_reply request(operator, id), :ok, %{"revision" => 1, "status" => "pending"}
        assert_receive %{event: "set_permission", payload: %{"network_access" => true}}
        assert {%{next: %{revision: 1}}, 1} = saved(id)
        assert [_] = audited(id)
      end
    end

    for engine <- @engines do
      test "#{engine}: the limits answer as before the rejection", %{id: id} do
        operator = operator()
        fixed = "unsupported_permission_switch"
        above = "exceeds_launch_ceiling"
        low = %{"sandbox" => %{"max" => "read-only"}, "network_access" => %{"max" => false}}

        for {name, axes, sandbox, network} <- [
              {"null", nil, fixed, fixed},
              {"list", [], fixed, fixed},
              {"empty", %{}, fixed, fixed},
              {"partial", %{@axes | "sandbox" => %{"max" => "x"}}, fixed, :ok},
              {"lower", low, above, above},
              {"absent", :absent, :ok, :ok}
            ],
            {axis, value, expected} <- [
              {"sandbox", "workspace-write", sandbox},
              {"network_access", true, network}
            ],
            rejection <- [nil | @rejections] do
          agent = "#{id}-#{name}-#{axis}-#{rejection}"
          channel = wrapper(agent, unquote(engine))
          report(channel, agent, blocked(unquote(engine), axes))
          if rejection, do: send_ok(channel, envelope(agent, rejection, %{}))
          ref = request(operator, agent, %{axis => value})

          if expected == :ok,
            do: assert_reply(ref, :ok, _),
            else: assert_reply(ref, :error, %{reason: ^expected})
        end
      end
    end

    test "Codex waits for the wrapper after the first one, Grok does not", %{id: id} do
      operator = operator()

      for {engine, again} <- [{"codex", :error}, {"grok", :ok}] do
        agent = id <> engine
        channel = gap(agent, engine)
        assert_reply request(operator, agent), :ok, %{"revision" => 1}
        reject(channel, agent)
        assert_reply request(operator, agent), ^again, _
        report(channel, agent, running(engine))
        assert_reply request(operator, agent), :ok, _
        reject(channel, agent)
        assert_reply request(operator, agent), :error, %{reason: "permission_not_ready"}
      end
    end

    for engine <- @engines do
      test "#{engine}: nothing is inherited without a live block", %{id: id} do
        operator = operator()

        refused = fn agent ->
          refute listed?(agent)
          before = saved(agent)

          assert_reply request(operator, agent), :error, %{reason: "permission_not_ready"}
          assert saved(agent) == before
        end

        not_blocked = id <> "-running"
        channel = wrapper(not_blocked, unquote(engine))
        report(channel, not_blocked, running(unquote(engine)))
        reject(channel, not_blocked)
        refused.(not_blocked)

        for {session, index} <- Enum.with_index(["s-2", nil]) do
          agent = "#{id}-session-#{index}"
          channel = wrapper(agent, unquote(engine))
          report(channel, agent, blocked(unquote(engine)))
          reject(channel, agent, %{}, session)
          refused.(agent)
        end

        killed = id <> "-killed"
        kill(gap(killed, unquote(engine)))
        assert_reply request(operator, killed), :error, %{reason: "permission_not_ready"}
        reject(wrapper(killed, unquote(engine)), killed)
        refused.(killed)

        for key <- @named_keys, first? <- [true, false] do
          agent = "#{id}-#{key}-#{first?}"
          channel = wrapper(agent, unquote(engine))
          report(channel, agent, blocked(unquote(engine)))
          unless first?, do: reject(channel, agent)
          reject(channel, agent, %{key => nil})
          refused.(agent)
          reject(channel, agent)
          refused.(agent)
        end
      end

      test "#{engine}: a withdrawal counts although normalization drops it", %{id: id} do
        operator = operator()
        paired = %{"permission_control" => nil, "antigravity_launch_control" => nil}
        alone = %{"antigravity_launch_control" => nil}

        for {name, ext, allowed?} <- [
              {"paired", paired, false},
              {"empty", %{}, true},
              {"alone", alone, true}
            ],
            position <- [:first, :later, :waiting] do
          agent = "#{id}-#{name}-#{position}"
          channel = wrapper(agent, unquote(engine))
          report(channel, agent, blocked(unquote(engine)))
          unless position == :first, do: reject(channel, agent)

          # Refused early without a record, or at the end of the wait.
          {worker, ref} =
            if position == :waiting,
              do: waiting_request(agent, operator),
              else: {nil, nil}

          reject(channel, agent, ext)

          cond do
            worker && allowed? ->
              send(worker, :release)
              assert_reply ref, :ok, %{"revision" => 1}

            worker ->
              assert_refused_at_release(agent, worker, ref)

            allowed? ->
              assert_reply request(operator, agent), :ok, %{"revision" => 1}

            true ->
              assert_reply request(operator, agent), :error, %{reason: "permission_not_ready"}
              assert {_, 0} = saved(agent)
          end

          refute Map.has_key?(
                   AgentStates.get_envelope(agent)["ext"],
                   "antigravity_launch_control"
                 )
        end
      end
    end

    test "a report without its own block ends it, whatever the store still shows", %{id: id} do
      operator = operator()

      withdrawn = fn ext, changes ->
        Enum.reduce(changes, ext, fn
          {key, :absent}, ext -> Map.delete(ext, key)
          {key, value}, ext -> Map.put(ext, key, value)
        end)
      end

      for {engine, changes, index} <- [
            {"codex", %{"permission_control" => nil}, 0},
            {"codex", %{"permission_control" => :absent}, 1},
            {"codex", %{"permission_control" => nil, "antigravity_launch_control" => nil}, 2},
            {"codex", %{"antigravity_launch_control" => nil}, 3},
            {"grok", %{"permission_gate" => nil}, 4},
            {"grok", %{"permission_gate" => :absent}, 5}
          ] do
        agent = "#{id}-#{index}"
        channel = wrapper(agent, engine)
        report(channel, agent, blocked(engine))
        assert listed?(agent)
        report(channel, agent, withdrawn.(blocked(engine), changes))
        # The store keeps the old control for display, as before this rule.
        assert AgentStates.get_envelope(agent)["ext"]["permission_control"] == control(engine)
        refute listed?(agent)
        reject(channel, agent)
        refute listed?(agent)
        assert_reply request(operator, agent), :error, %{reason: "permission_not_ready"}
      end
    end

    test "a blocked report older than the stored control gives no record", %{id: id} do
      channel = wrapper(id, "codex")
      report(channel, id, blocked("codex"))
      assert_reply request(operator(), id), :ok, %{"revision" => 1}
      report(channel, id, %{blocked("codex") | "permission_control" => control("codex", 1)})
      assert listed?(id)
      report(channel, id, blocked("codex"))
      assert AgentStates.get_envelope(id)["ext"]["permission_control"]["revision"] == 1
      refute listed?(id)
    end
  end

  describe "a request that waits for its turn" do
    lowered = %{@axes | "network_access" => %{"max" => false}}

    for engine <- @engines,
        {name, steps} <-
          [
            {"a disconnect", [:disconnect]},
            {"a reconnect with the same report", [:disconnect, :join, :report]},
            {"a reconnect and a rejection", [:disconnect, :join, :report, :reject]},
            {"the death of the connection", [:kill]},
            {"another session", [{:reject, %{}, "s-2"}]},
            {"a lost session", [{:reject, %{}, nil}]},
            {"the same report", [:report]},
            {"the same block lost again", [:report, :reject]},
            {"lower limits", [{:report, {:axes, lowered}}]},
            {"lower limits lost again", [{:report, {:axes, lowered}}, :reject]},
            {"the end of the block", [{:report, :running}]},
            {"the end of the block, lost again", [{:report, :running}, :reject]},
            {"a withdrawn switch", [{:report, :fixed}]}
          ] ++
            for(key <- @named_keys, do: {"a null #{key}", [{:reject, %{key => nil}, "s-1"}]}) do
      test "#{engine}: refused after #{name}", %{id: id} do
        channel = gap(id, unquote(engine))
        operator = operator()
        {worker, ref} = waiting_request(id, operator)

        Enum.reduce(unquote(Macro.escape(steps)), channel, fn step, channel ->
          step(step, channel, id, unquote(engine))
        end)

        assert_refused_at_release(id, worker, ref)
      end
    end

    test "Codex: refused once the server shows another request as pending", %{id: id} do
      gap(id, "codex")
      {worker, ref} = waiting_request(id, operator())
      overlay_pending(id)
      send(worker, :release)
      assert_reply ref, :error, %{reason: "permission_not_ready"}
      assert {_, 0} = saved(id)
    end

    test "Grok: accepted while the gate stands, whatever the control says", %{id: id} do
      gap(id, "grok")
      {worker, ref} = waiting_request(id, operator())
      overlay_pending(id)
      send(worker, :release)
      assert_reply ref, :ok, %{"revision" => 1}
    end

    for engine <- @engines do
      test "#{engine}: accepted after another empty rejection or an unshown request",
           %{id: id} do
        channel = gap(id, unquote(engine))
        {worker, ref} = waiting_request(id, operator())
        reject(channel, id)

        actor = %{"kind" => "user", "id" => "other"}
        at = "2026-12-16T00:00:00Z"
        patch = %{sandbox: "read-only"}

        assert {:ok, 1, _} =
                 PermissionSettings.submit_request(id, unquote(engine), patch, actor, at)

        send(worker, :release)

        assert_reply ref, :ok, %{
          "revision" => 2,
          "requested" => %{"sandbox" => "read-only", "network_access" => true}
        }
      end
    end

    test "refused when it waited longer than it may", %{id: id} do
      gap(id, "grok")
      {worker, ref} = waiting_request(id, operator())
      Process.sleep(5_050)
      send(worker, :release)
      assert_reply ref, :error, %{reason: "permission_not_ready"}
      assert {_, 0} = saved(id)
    end
  end

  describe "the final check in the settings store" do
    defp submit(id, engine, admitted?) do
      actor = %{"kind" => "user", "id" => "u"}
      at = "2026-12-16T00:00:00Z"
      patch = %{network_access: true}
      PermissionSettings.submit_admitted_request(id, engine, patch, actor, at, admitted?)
    end

    defp final_check(id, deadline \\ PermissionRecovery.deadline()) do
      {_envelope, ref} = AgentStates.permission_view(id)
      assert is_reference(ref)
      current? = &AgentStates.recovery_current?(id, ref, &1)
      fn -> PermissionRecovery.admitted?(deadline, current?) end
    end

    # The wrapper channel would wait for the held store, so write as it does.
    defp put(channel, id, type, ext),
      do: AgentStates.put(envelope(id, type, ext), owner: channel.channel_pid)

    for engine <- @engines do
      test "#{engine}: refuses what ended while the submit itself waited", %{id: id} do
        channel = gap(id, unquote(engine))
        check = final_check(id)
        before = saved(id)
        store = Process.whereis(PermissionSettings)
        :ok = :sys.suspend(store)

        caller =
          try do
            caller = Task.async(fn -> submit(id, unquote(engine), check) end)

            wait_until(fn ->
              Process.info(store, :message_queue_len) == {:message_queue_len, 1}
            end)

            if unquote(engine) == "codex" do
              overlay_pending(id)
            else
              put(channel, id, "state_change", blocked("grok"))
              put(channel, id, "instruction_rejected", %{})
            end

            caller
          after
            :ok = :sys.resume(store)
          end

        assert Task.await(caller) == {:error, :permission_not_ready}
        assert saved(id) == before
      end
    end

    test "refuses without an answer, and the store serves the next agent", %{id: id} do
      gap(id, "grok")
      other = id <> "-other"
      gap(other, "grok")
      check = final_check(id)
      before = saved(id)
      states = Process.whereis(AgentStates)

      # Held: the check waits no longer than the time left.
      :ok = :sys.suspend(states)

      try do
        soon = System.monotonic_time(:millisecond) + 100
        ref = make_ref()
        current? = &AgentStates.recovery_current?(id, ref, &1)
        started = System.monotonic_time(:millisecond)

        assert submit(id, "grok", fn -> PermissionRecovery.admitted?(soon, current?) end) ==
                 {:error, :permission_not_ready}

        assert System.monotonic_time(:millisecond) - started < 900

        # An ordinary submit asks the state owner nothing.
        actor = %{"kind" => "user", "id" => "u"}
        patch = %{network_access: true}

        assert {:ok, 1, _} =
                 PermissionSettings.submit_request(
                   other,
                   "grok",
                   patch,
                   actor,
                   "2026-12-16T00:00:00Z"
                 )
      after
        :ok = :sys.resume(states)
      end

      store = Process.whereis(PermissionSettings)
      assert :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, AgentStates)

      try do
        assert submit(id, "grok", check) == {:error, :permission_not_ready}
      after
        assert {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, AgentStates)
      end

      assert submit(id, "grok", check) == {:error, :permission_not_ready}
      assert saved(id) == before
      assert Process.whereis(PermissionSettings) == store
    end

    test "asks within the time left and refuses an answer after it" do
      clock = fn times ->
        {:ok, agent} = Agent.start_link(fn -> times end)
        fn -> Agent.get_and_update(agent, fn [now | later] -> {now, later} end) end
      end

      test = self()

      answer = fn value ->
        fn timeout ->
          send(test, {:asked, timeout})
          value
        end
      end

      for expired <- [1_000, 1_001] do
        refute PermissionRecovery.admitted?(1_000, answer.(true), clock.([expired, expired]))
        refute_received {:asked, _}
      end

      # Each call takes its own message, so none is left for the next check.
      admitted? = fn value, times ->
        result = PermissionRecovery.admitted?(1_000, answer.(value), clock.(times))
        assert_received {:asked, timeout}
        {result, timeout}
      end

      for {now, timeout} <- [{900, 100}, {0, 1_000}, {-1, 1_000}, {-4_000, 1_000}] do
        assert admitted?.(true, [now, 999]) == {true, timeout}
        assert admitted?.(true, [now, 1_000]) == {false, timeout}
        assert admitted?.(false, [now, now]) == {false, timeout}
      end

      assert PermissionRecovery.deadline(fn -> 7 end) == 5_007
    end
  end

  # One thing that happens while a request waits. Returns the live connection.
  defp step(:join, _channel, id, engine), do: wrapper(id, engine)

  defp step(step, channel, id, engine) do
    case step do
      :disconnect -> disconnect(channel)
      :kill -> kill(channel)
      :report -> report(channel, id, blocked(engine))
      :reject -> reject(channel, id)
      {:reject, ext, session} -> reject(channel, id, ext, session)
      {:report, {:axes, axes}} -> report(channel, id, blocked(engine, axes))
      {:report, :running} -> report(channel, id, running(engine))
      {:report, :fixed} -> report(channel, id, fixed(engine))
    end

    channel
  end

  defp fixed(engine),
    do: put_in(blocked(engine), ["session_capabilities", "supports_permission_switch"], false)
end
