defmodule KaoiroServerWeb.DirectoryLeafProjectionTest do
  # Issue #1439: every nested value the peer directory discloses is either
  # server-owned or rebuilt from documented leaves (ADR-0021 F6-2). Issue #1440
  # adds the caller's own row and the effective permission under the same rule.
  # Each case reads the raw `directory_request` reply, the disclosure boundary
  # itself.
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{AgentActivity, AgentDirectory, AgentStates, AgentStatusLines, TestTimeouts}
  alias KaoiroServer.TaskStates
  alias KaoiroServerWeb.{WrapperChannel, WrapperSocket}

  @persona %{"id" => "default", "name" => "Default", "sprite_set" => "default"}
  @modes %{"version" => "v1", "early" => "fold", "yield" => "none", "stage_reports" => true}
  @disclosed_modes %{"early" => "fold", "yield" => "none", "stage_reports" => true}

  # Shared verbatim with the wrapper test of the same name
  # (wrapper/core/test/transport.test.ts, "directory timestamps"): the shape
  # the server emits for session_started_at / last_activity_at / last_seen.
  @timestamp_pattern ~r/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/

  # The request the wrapper sends for `list_agents`; shared verbatim with
  # wrapper/core/test/transport.test.ts.
  @with_self %{"version" => "0", "include_self" => true}

  # Shared verbatim with the producer tests (issue #1440): Grok in
  # wrapper/grok/test/permission_switch.test.ts, Codex in
  # wrapper/codex/test/cli_permission_sync_composition.test.ts. Only the parts
  # the directory reads, plus the `permission_control` it must not fall back to.
  # Grok sends the same profile while `pending` and while `applying`.
  @grok_profile %{
    "permission" => %{
      "sandbox" => "workspace-write",
      "approval" => "on-request",
      "enforcement" => "os"
    },
    "effective" => %{"sandbox" => "workspace-write", "network_access" => true}
  }
  @grok_unknown %{
    "permission_control" => %{
      "revision" => 0,
      "requested" => %{"sandbox" => "workspace-write", "network_access" => true},
      "constraints" => %{"approval" => "on-request", "enforcement" => "os"},
      "status" => "unknown",
      "reason" => "observation_unavailable"
    }
  }
  @codex_applied %{
    "permission" => %{
      "sandbox" => "danger-full-access",
      "approval" => "never",
      "enforcement" => "os"
    },
    "effective" => %{"sandbox" => "danger-full-access", "network_access" => true}
  }

  setup do
    observer = join_wrapper("leaf1439.observer")
    publish(observer, "leaf1439.observer", "idle", %{})
    %{observer: observer}
  end

  test "compacting is literal true, live only, and survives logs", ctx do
    id = "compact175"
    socket = join_wrapper(id)
    publish(socket, id, "thinking", %{"compacting" => true})
    assert entry(ctx.observer, id)["compacting"] == true
    publish(socket, id, "thinking", %{}, @persona, %{"type" => "log"})
    assert entry(ctx.observer, id)["compacting"] == true

    for ext <- [
          %{},
          %{"compacting" => false},
          %{"compacting" => nil},
          %{"compacting" => "true"},
          %{"compacting" => 1},
          %{"compacting" => []},
          %{"compacting" => %{}}
        ] do
      publish(socket, id, "thinking", ext)
      refute Map.has_key?(entry(ctx.observer, id), "compacting")
    end

    publish(socket, id, "thinking", %{"compacting" => true}, @persona, %{"type" => "log"})
    refute Map.has_key?(entry(ctx.observer, id), "compacting")
    publish(socket, id, "disconnected", %{"compacting" => true})
    refute Map.has_key?(entry(ctx.observer, id), "compacting")
    AgentDirectory.record(id, "default", "Compact")
    on_exit(fn -> AgentDirectory.delete(id) end)
    :ok = AgentStates.delete(id)
    assert entry(ctx.observer, id)["directory_only"] == true
    refute Map.has_key?(entry(ctx.observer, id), "compacting")
  end

  describe "persona (live row)" do
    test "keeps exactly the three string leaves", ctx do
      id = "leaf1439.persona-extra"
      socket = join_wrapper(id)
      publish(socket, id, "idle", %{}, Map.put(@persona, "personality", "secret"))

      assert entry(ctx.observer, id)["persona"] == @persona
    end

    test "drops a leaf of the wrong type and keeps the others", ctx do
      id = "leaf1439.persona-malformed"
      socket = join_wrapper(id)
      publish(socket, id, "idle", %{}, Map.put(@persona, "name", 1))

      assert entry(ctx.observer, id)["persona"] == %{"id" => "default", "sprite_set" => "default"}
    end
  end

  describe "delivery_modes" do
    test "a valid join discloses only early / yield / stage_reports", ctx do
      id = "leaf1439.modes-valid"
      socket = join_wrapper(id, %{"inter_agent_delivery_modes" => @modes})
      publish(socket, id, "idle", %{})

      assert entry(ctx.observer, id)["delivery_modes"] == @disclosed_modes
    end

    test "an extra join key is not disclosed", ctx do
      id = "leaf1439.modes-extra"
      modes = Map.put(@modes, "probe_extra", %{"nested" => "x"})
      socket = join_wrapper(id, %{"inter_agent_delivery_modes" => modes})
      publish(socket, id, "idle", %{})

      assert entry(ctx.observer, id)["delivery_modes"] == @disclosed_modes
    end

    test "a malformed join declares nothing", ctx do
      id = "leaf1439.modes-malformed"
      modes = Map.put(@modes, "early", "bogus")
      socket = join_wrapper(id, %{"inter_agent_delivery_modes" => modes})
      publish(socket, id, "idle", %{})

      refute Map.has_key?(entry(ctx.observer, id), "delivery_modes")
    end
  end

  describe "disconnect from the server's own terminal disconnect" do
    test "a socket close without an intent is unplanned / socket_lost", ctx do
      id = "leaf1439.disc-socket"
      socket = join_wrapper(id)
      publish(socket, id, "idle", %{})
      close_and_wait(socket)

      assert %{"state" => "disconnected"} = row = entry(ctx.observer, id)
      assert row["disconnect"] == %{"origin" => "unplanned", "reason" => "socket_lost"}
    end

    test "a recorded self intent is the attribution", ctx do
      id = "leaf1439.disc-intent"
      socket = join_wrapper(id)
      publish(socket, id, "idle", %{})

      assert_reply push(socket, "disconnect_intent", %{
                     "version" => "0",
                     "reason" => "quota_exhausted"
                   }),
                   :ok

      close_and_wait(socket)

      assert entry(ctx.observer, id)["disconnect"] ==
               %{"origin" => "agent_self", "reason" => "quota_exhausted"}
    end
  end

  describe "disconnect supplied by a wrapper" do
    for {name, disconnect} <- [
          {"operator stop", %{"origin" => "operator", "reason" => "stop"}},
          {"self quota", %{"origin" => "agent_self", "reason" => "quota_exhausted"}},
          {"operator stop with an extra member",
           %{"origin" => "operator", "reason" => "stop", "probe_extra" => "x"}}
        ] do
      @disconnect disconnect
      test "is not disclosed: #{name}", ctx do
        id = "leaf1439.disc-wrapper-" <> String.replace(unquote(name), " ", "-")
        socket = join_wrapper(id)
        publish(socket, id, "disconnected", %{"disconnect" => @disconnect})

        assert %{"state" => "disconnected"} = row = entry(ctx.observer, id)
        refute Map.has_key?(row, "disconnect")
      end
    end
  end

  test "a stored disconnect with an extra member is rebuilt to origin / reason", ctx do
    id = "leaf1439.disc-stored"
    on_exit(fn -> AgentStates.delete(id) end)

    stored = %{
      "version" => "0",
      "agent_id" => id,
      "persona" => @persona,
      "ts" => "2026-12-07T00:00:00Z",
      "type" => "state_change",
      "state" => "disconnected",
      "payload" => %{},
      "ext" => %{"disconnect" => %{"origin" => "operator", "reason" => "stop", "x" => 1}}
    }

    assert :ok = AgentStates.put(stored, owner: self())

    assert entry(ctx.observer, id)["disconnect"] == %{"origin" => "operator", "reason" => "stop"}
  end

  describe "directory timestamps" do
    test "session_started_at and last_activity_at use the emitted shape", ctx do
      id = "leaf1439.ts-live"
      sid = "leaf1439-sid"
      socket = join_wrapper(id)
      # Production callers pass `DateTime.utc_now() |> DateTime.to_iso8601()`.
      started_at = DateTime.utc_now() |> DateTime.to_iso8601()
      assert :ok = AgentActivity.begin_transition(id, "leaf1439-transition", :reset, started_at)

      assert :activated =
               AgentActivity.activate_or_rebind(id, socket.channel_pid, "leaf1439-transition")

      publish(socket, id, "thinking", %{}, @persona, %{"session_id" => sid})
      publish(socket, id, "idle", %{}, @persona, %{"session_id" => sid, "type" => "result"})
      :sys.get_state(AgentActivity)

      row = entry(ctx.observer, id)
      assert row["session_started_at"] =~ @timestamp_pattern
      assert row["last_activity_at"] =~ @timestamp_pattern
    end

    test "last_seen uses the emitted shape", ctx do
      id = "leaf1439.ts-directory-only"
      on_exit(fn -> AgentDirectory.delete(id) end)
      AgentDirectory.record(id, "default", "Leaf")
      AgentDirectory.touch(id)
      _ = AgentDirectory.get(id)

      assert entry(ctx.observer, id)["last_seen"] =~ @timestamp_pattern
    end
  end

  describe "retained subagent and workflow reports" do
    setup do
      id = "child887.parent"
      on_exit(fn -> TaskStates.discard_for_agent(id) end)
      socket = join_wrapper(id, generation())
      publish(socket, id, "waiting_input", %{"has_running_subagents" => true})
      %{parent: socket, id: id}
    end

    test "only the presence flag reaches peers and the caller", ctx do
      # Any envelope may advance the existing activity timestamp.
      read = fn -> Map.delete(entry(ctx.observer, ctx.id), "last_activity_at") end
      before = read.()
      refute Map.has_key?(before, "has_running_subagents")

      task(ctx, "worker", "local_agent", "started")
      expected = Map.put(before, "has_running_subagents", true)
      assert read.() == expected
      own = Enum.find(rows(ctx.parent, @with_self), &(&1["self"] == true))
      assert Map.delete(own, "last_activity_at") == Map.put(expected, "self", true)
      refute Map.has_key?(entry(ctx.parent, "leaf1439.observer"), "has_running_subagents")

      task(ctx, "flow", "local_workflow", "updated")
      assert read.() == expected
      task(ctx, "worker", "local_agent", "completed")
      assert read.() == expected
      task(ctx, "flow", "local_workflow", "completed")
      assert read.() == before
    end

    test "Bash, Monitor and unknown types never qualify", ctx do
      for type <- ~w(local_bash monitor_ws future_type) do
        task(ctx, type, type, "started")
        refute Map.has_key?(entry(ctx.observer, ctx.id), "has_running_subagents")
      end

      assert map_size(TaskStates.snapshot()[ctx.id]) == 3
    end

    test "a disconnected state hides a retained report", ctx do
      task(ctx, "flow", "local_workflow", "started")
      publish(ctx.parent, ctx.id, "disconnected", %{})
      assert MapSet.member?(TaskStates.running_subagent_parents(), ctx.id)
      assert %{"state" => "disconnected"} = row = entry(ctx.observer, ctx.id)
      refute Map.has_key?(row, "has_running_subagents")
    end

    test "directory-only entries never inherit a retained report", ctx do
      task(ctx, "worker", "local_agent", "started")
      on_exit(fn -> AgentDirectory.delete(ctx.id) end)
      AgentDirectory.record(ctx.id, "default", "Parent")
      publish(ctx.parent, ctx.id, "disconnected", %{})
      :ok = AgentStates.delete(ctx.id)
      assert MapSet.member?(TaskStates.running_subagent_parents(), ctx.id)
      assert %{"directory_only" => true} = row = entry(ctx.observer, ctx.id)
      refute Map.has_key?(row, "has_running_subagents")
    end

    test "an unclean loss can leave a report until orderly departure", ctx do
      task(ctx, "worker", "local_agent", "started")
      stop_and_wait(ctx.parent, &Process.exit(&1, :kill))
      replacement = join_wrapper(ctx.id, generation())
      publish(replacement, ctx.id, "idle", %{})
      assert entry(ctx.observer, ctx.id)["has_running_subagents"] == true

      close_and_wait(replacement)
      refute MapSet.member?(TaskStates.running_subagent_parents(), ctx.id)
      refute Map.has_key?(entry(ctx.observer, ctx.id), "has_running_subagents")
    end
  end

  defp task(ctx, task_id, type, kind) do
    payload = %{
      "agent_id" => ctx.id,
      "task_id" => task_id,
      "task_type" => type,
      "kind" => kind,
      "status" => if(kind == "completed", do: "completed", else: "running"),
      "description" => "private",
      "summary" => "private",
      "skip_transcript" => true,
      "usage" => %{"total_tokens" => 123}
    }

    publish(ctx.parent, ctx.id, "waiting_input", %{}, @persona, %{
      "type" => "task",
      "payload" => payload
    })
  end

  describe "the caller's own row (issue #1440)" do
    test "is marked and otherwise equals the row a peer reads", ctx do
      id = "own1440.caller"
      on_exit(fn -> AgentStatusLines.purge(id) end)
      socket = join_wrapper(id)
      started_at = DateTime.utc_now() |> DateTime.to_iso8601()
      assert :ok = AgentActivity.begin_transition(id, "own1440-transition", :reset, started_at)

      assert :activated =
               AgentActivity.activate_or_rebind(id, socket.channel_pid, "own1440-transition")

      session = %{"session_id" => "own1440-sid"}
      publish(socket, id, "thinking", @codex_applied, @persona, session)

      publish(
        socket,
        id,
        "idle",
        @codex_applied,
        @persona,
        Map.put(session, "type", "result")
      )

      assert_reply push(socket, "status_line_set", %{"version" => "0", "text" => "working"}), :ok
      :sys.get_state(AgentActivity)

      assert [own] = Enum.filter(rows(socket, @with_self), &Map.has_key?(&1, "self"))
      assert %{"agent_id" => ^id, "self" => true} = own

      for key <- ~w(conversation session_started_at turns last_activity_at status_line
                    permission network_access) do
        assert Map.has_key?(own, key), "own row lacks #{key}"
      end

      assert Map.delete(own, "self") == entry(ctx.observer, id)
    end

    test "leaves one candidate of a shared persona once the marked row is left out" do
      persona = %{@persona | "name" => "Twin1440"}
      caller = join_wrapper("own1440.twin-caller")
      publish(caller, "own1440.twin-caller", "idle", %{}, persona)
      peer = join_wrapper("own1440.twin-peer")
      publish(peer, "own1440.twin-peer", "idle", %{}, persona)
      twins = fn request -> Enum.filter(rows(caller, request), &(&1["persona"] == persona)) end

      # A wrapper that predates the request bit.
      assert [%{"agent_id" => "own1440.twin-peer"}] = twins.(%{"version" => "0"})

      assert [_, _] = both = twins.(@with_self)

      assert [%{"agent_id" => "own1440.twin-peer"}] =
               Enum.reject(both, &(&1["self"] == true))
    end

    test "needs a literal true in the request" do
      id = "own1440.bit"
      socket = join_wrapper(id)
      publish(socket, id, "idle", %{})
      assert own_rows(socket, id, @with_self) == [true]

      for bit <- [false, "true", 1, nil] do
        request = %{"version" => "0", "include_self" => bit}
        assert own_rows(socket, id, request) == [], "bit #{inspect(bit)}"
        refute Enum.any?(rows(socket, request), &Map.has_key?(&1, "self"))
      end
    end

    test "is the socket's, whatever id the request names" do
      [first, second] =
        for id <- ["own1440.first", "own1440.second"] do
          socket = join_wrapper(id)
          publish(socket, id, "idle", %{})
          socket
        end

      marked = fn socket, request ->
        for %{"self" => _} = row <- rows(socket, request), do: row["agent_id"]
      end

      hint = Map.put(@with_self, "agent_id", "own1440.second")
      assert marked.(first, hint) == ["own1440.first"]
      assert marked.(first, @with_self) == ["own1440.first"]
      assert marked.(second, @with_self) == ["own1440.second"]
    end

    # The previous channel never ran its cleanup, so its live-looking envelope
    # is still stored when the replacement joins.
    test "is withheld from a replacement of a killed channel until it reports" do
      id = "own1440.killed"
      socket = join_wrapper(id, generation())
      publish(socket, id, "idle", %{})
      stop_and_wait(socket, &Process.exit(&1, :kill))
      assert AgentStates.get_envelope(id)["state"] == "idle"

      assert_reports_before_own_row(id)
    end

    test "is withheld after an orderly reconnect until the first report" do
      id = "own1440.closed"
      socket = join_wrapper(id, generation())
      publish(socket, id, "idle", %{})
      close_and_wait(socket)
      assert AgentStates.get_envelope(id)["state"] == "disconnected"

      assert_reports_before_own_row(id)
    end

    # Two channels are admitted when neither has reported; a live owner alone
    # does not make the entry the caller's own report.
    test "is withheld while another admitted channel owns the entry" do
      id = "own1440.contended"
      first = join_wrapper(id, generation())
      second = join_wrapper(id, generation())
      publish(second, id, "idle", %{})

      assert own_rows(first, id, @with_self) == []
      assert own_rows(second, id, @with_self) == [true]
    end

    test "is withheld while the wrapper itself reports disconnected" do
      id = "own1440.self-disconnected"
      socket = join_wrapper(id)
      publish(socket, id, "disconnected", %{})

      assert own_rows(socket, id, @with_self) == []
    end
  end

  describe "effective permission (issue #1440)" do
    setup do
      id = "perm1440.peer"
      %{id: id, socket: join_wrapper(id, generation())}
    end

    test "publishes an OS-enforced profile, also while a turn runs", ctx do
      for {state, ext, permission, network} <- [
            {"idle", @grok_profile, {"workspace-write", "on-request"}, true},
            {"tool_running", @grok_profile, {"workspace-write", "on-request"}, true},
            {"idle", @codex_applied, {"danger-full-access", "never"}, true},
            {"idle", put_in(@grok_profile, ["effective", "network_access"], false),
             {"workspace-write", "on-request"}, false}
          ] do
        {sandbox, approval} = permission

        assert published(ctx, state, ext) ==
                 {%{"sandbox" => sandbox, "approval" => approval}, network}
      end
    end

    test "publishes every value of both axes", ctx do
      for sandbox <- ~w(read-only workspace-write danger-full-access),
          approval <- ~w(untrusted on-request local on-failure never) do
        axes = %{"sandbox" => sandbox, "approval" => approval}
        ext = %{@grok_profile | "permission" => Map.put(axes, "enforcement", "os")}
        assert {^axes, true} = published(ctx, "idle", ext)
      end
    end

    test "publishes nothing without OS enforcement", ctx do
      for enforcement <- ["mode", "advisory", "bogus", nil] do
        ext = put_in(@grok_profile, ["permission", "enforcement"], enforcement)
        assert published(ctx, "idle", ext) == {nil, nil}, "enforcement #{inspect(enforcement)}"
      end

      {_, without} = pop_in(@grok_profile, ["permission", "enforcement"])
      assert published(ctx, "idle", without) == {nil, nil}
    end

    test "a report without the values withdraws both", ctx do
      assert {%{}, true} = published(ctx, "idle", @grok_profile)
      assert published(ctx, "idle", @grok_unknown) == {nil, nil}
    end

    test "drops an unknown member", ctx do
      ext = put_in(@grok_profile, ["permission", "probe_extra"], "x")

      assert published(ctx, "idle", ext) ==
               {%{"sandbox" => "workspace-write", "approval" => "on-request"}, true}
    end

    test "drops each malformed value on its own", ctx do
      kept = %{"sandbox" => "workspace-write", "approval" => "on-request"}

      for {path, value, expected} <- [
            {["permission", "sandbox"], "bogus", {nil, true}},
            {["permission", "sandbox"], nil, {nil, true}},
            {["permission", "approval"], "bogus", {nil, true}},
            {["permission", "approval"], 1, {nil, true}},
            {["effective", "network_access"], "true", {kept, nil}},
            {["effective", "network_access"], nil, {kept, nil}},
            {["effective"], "workspace-write", {kept, nil}},
            {["permission"], "os", {nil, nil}},
            {["permission"], [], {nil, nil}}
          ] do
        ext = put_in(@grok_profile, path, value)
        assert published(ctx, "idle", ext) == expected, "#{inspect(path)} = #{inspect(value)}"
      end
    end

    test "adds no other key to the row", ctx do
      ext =
        Map.merge(@codex_applied, %{
          "engine" => "codex",
          "model" => "m",
          "effort" => "high",
          "rate_limits" => %{"seven_day" => %{"utilization" => 0.5}},
          "context" => %{"used_tokens" => 1, "max_tokens" => 2, "used_percentage" => 50},
          "session_capabilities" => %{"supports_context_usage" => true},
          "permission_control" => @grok_unknown["permission_control"],
          "cwd" => "/secret",
          "session_id" => "s",
          "permission_mode" => "default",
          "fast_mode" => "on",
          "pending_permission" => %{"request_id" => "r", "input" => %{}},
          "pending_question" => %{"request_id" => "q"},
          "slash_commands" => ["/x"],
          "models" => [%{"value" => "m"}],
          "resume_snapshot" => %{"model" => "m"},
          "resume_drift" => %{"entries" => []},
          "model_source" => "config",
          "effort_source" => "config",
          "cost" => 1,
          "api_key" => "k",
          "auth_token" => "t"
        })

      publish(ctx.socket, ctx.id, "idle", ext)

      assert entry(ctx.observer, ctx.id) |> Map.keys() |> Enum.sort() ==
               ~w(agent_id context conversation effort engine inter_agent_delivery
                  inter_agent_reply_basis last_activity_at model network_access permission
                  persona rate_limits room state)
    end
  end

  defp assert_reports_before_own_row(id) do
    replacement = join_wrapper(id, generation())
    assert own_rows(replacement, id, @with_self) == []
    publish(replacement, id, "idle", %{})
    assert own_rows(replacement, id, @with_self) == [true]
  end

  # The `self` value of each row that carries the caller's id.
  defp own_rows(socket, id, request),
    do: for(%{"agent_id" => ^id} = row <- rows(socket, request), do: row["self"])

  defp published(ctx, state, ext) do
    publish(ctx.socket, ctx.id, state, ext)
    row = entry(ctx.observer, ctx.id)
    assert row["state"] == state

    # A nil in the result stands for an omitted key, never for a JSON null.
    for key <- ["permission", "network_access"] do
      refute Map.get(row, key, :omitted) == nil, "#{key} is an explicit null"
    end

    {row["permission"], row["network_access"]}
  end

  defp generation, do: %{"delivery_generation" => "g#{System.unique_integer([:positive])}"}

  defp close_and_wait(socket), do: stop_and_wait(socket, fn _pid -> close(socket) end)

  defp stop_and_wait(socket, stop) do
    pid = socket.channel_pid
    ref = Process.monitor(pid)
    Process.unlink(pid)
    stop.(pid)
    assert_receive {:DOWN, ^ref, :process, ^pid, _}, TestTimeouts.out_of_band()
    :sys.get_state(AgentStates)
  end

  defp join_wrapper(id, params \\ %{}) do
    {:ok, _, socket} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(
        WrapperChannel,
        "wrapper:#{id}",
        Map.merge(
          %{
            "inter_agent_delivery_ack" => "dispatch-v1",
            "delivery_resync" => "skip-v1",
            "delivery_generation" => id
          },
          params
        )
        |> Map.put("persona_id", "default")
      )

    socket
  end

  defp publish(socket, id, state, ext, persona \\ @persona, extra \\ %{}) do
    envelope =
      Map.merge(
        %{
          "version" => "0",
          "agent_id" => id,
          "persona" => persona,
          "ts" => "2026-12-07T00:00:00Z",
          "type" => "state_change",
          "state" => state,
          "payload" => %{},
          "ext" => ext
        },
        extra
      )

    assert_reply push(socket, "envelope", envelope), :ok
  end

  defp entry(observer, id),
    do: Enum.find(rows(observer, %{"version" => "0"}), &(&1["agent_id"] == id))

  defp rows(socket, request) do
    assert_reply push(socket, "directory_request", request), :ok, %{"agents" => entries}
    entries
  end
end
