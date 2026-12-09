defmodule KaoiroServerWeb.DirectoryLeafProjectionTest do
  # Issue #1439: every nested value the peer directory discloses is either
  # server-owned or rebuilt from documented leaves (ADR-0021 F6-2). Each case
  # reads the raw `directory_request` reply, the disclosure boundary itself.
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{AgentActivity, AgentDirectory, AgentStates, TestTimeouts}
  alias KaoiroServerWeb.{WrapperChannel, WrapperSocket}

  @persona %{"id" => "default", "name" => "Default", "sprite_set" => "default"}
  @modes %{"version" => "v1", "early" => "fold", "yield" => "none", "stage_reports" => true}
  @disclosed_modes %{"early" => "fold", "yield" => "none", "stage_reports" => true}

  # Shared verbatim with the wrapper test of the same name
  # (wrapper/core/test/transport.test.ts, "directory timestamps"): the shape
  # the server emits for session_started_at / last_activity_at / last_seen.
  @timestamp_pattern ~r/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/

  setup do
    observer = join_wrapper("leaf1439.observer")
    publish(observer, "leaf1439.observer", "idle", %{})
    %{observer: observer}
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

  defp close_and_wait(socket) do
    pid = socket.channel_pid
    ref = Process.monitor(pid)
    Process.unlink(pid)
    close(socket)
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

  defp entry(observer, id) do
    assert_reply push(observer, "directory_request", %{"version" => "0"}), :ok, %{
      "agents" => entries
    }

    Enum.find(entries, &(&1["agent_id"] == id))
  end
end
