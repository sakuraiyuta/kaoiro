defmodule KaoiroServerWeb.PendingRetentionTest do
  # issue 503: an ext-less envelope that follows a pending permission or
  # question must not erase the pending state the next join snapshot shows.
  # issue 2249: nor may a refusal erase the shown limits, context and model.
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.AgentStates

  setup do
    Application.put_env(:kaoiro_server, :client_tokens, "tok-operator:operator,tok-viewer:viewer")
    on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)
    id = "test.pending-retention-#{System.unique_integer([:positive])}"
    on_exit(fn -> AgentStates.delete(id) end)
    %{id: id}
  end

  defp join_operator, do: join_client(:operator)

  defp join_client(role, transport \\ self()) do
    fingerprint = KaoiroServer.Auth.socket_id("tok-#{role}")

    {:ok, _reply, socket} =
      KaoiroServerWeb.ClientSocket
      |> socket(nil, %{
        role: role,
        credential: {:token_fingerprint, fingerprint},
        socket_id: fingerprint
      })
      |> Map.put(:transport_pid, transport)
      |> subscribe_and_join(KaoiroServerWeb.AgentsChannel, "agents:lobby")

    socket
  end

  defp join_wrapper(id) do
    {:ok, _reply, socket} =
      KaoiroServerWeb.WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(KaoiroServerWeb.WrapperChannel, "wrapper:" <> id, %{
        "persona_id" => "default",
        "inter_agent_delivery_ack" => "dispatch-v1",
        "delivery_resync" => "skip-v1",
        "delivery_generation" => id
      })

    socket
  end

  defp envelope(id, type, state, ext, payload \\ %{}) do
    %{
      "version" => "0",
      "agent_id" => id,
      "persona" => %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"},
      "ts" => "2026-10-27T00:00:00Z",
      "type" => type,
      "state" => state,
      "payload" => payload,
      "ext" => ext
    }
  end

  defp pending_permission(request_id) do
    %{
      "pending_permission" => %{
        "request_id" => request_id,
        "tool_name" => "Bash",
        "input" => %{"command" => "ls"},
        "ts" => "2026-10-27T00:00:00Z"
      }
    }
  end

  defp pending_question(request_id) do
    %{
      "pending_question" => %{
        "request_id" => request_id,
        "questions" => [
          %{
            "question" => "Which?",
            "header" => "Pick",
            "multiSelect" => false,
            "options" => [
              %{"label" => "A", "description" => "a"},
              %{"label" => "B", "description" => "b"}
            ]
          }
        ],
        "ts" => "2026-10-27T00:00:00Z"
      }
    }
  end

  defp instruction_rejected(id, state) do
    envelope(id, "instruction_rejected", state, %{}, %{"reason" => "busy"})
  end

  defp attach_rejected(id, state) do
    envelope(id, "attach_rejected", state, %{}, %{"upload_id" => "u-1", "reason" => "too_large"})
  end

  defp push_ok(wrapper, env), do: assert_reply(push(wrapper, "envelope", env), :ok)

  # Each join pushes its own snapshot, so read it before the next join.
  defp join_snapshot(id) do
    socket = join_operator()
    assert_push "snapshot", %{"agents" => agents}
    {socket, agents[id]}
  end

  defp snapshot_entry(id), do: id |> join_snapshot() |> elem(1)

  defp refute_pending(entry) do
    ext = entry["ext"] || %{}
    refute Map.has_key?(ext, "pending_permission")
    refute Map.has_key?(ext, "pending_question")
  end

  for {label, rejected} <- [
        {"instruction_rejected", :instruction_rejected},
        {"attach_rejected", :attach_rejected}
      ] do
    test "pending permission survives a later #{label}, is answered, then stays cleared",
         %{id: id} do
      wrapper = join_wrapper(id)
      @endpoint.subscribe("wrapper:" <> id)

      push_ok(
        wrapper,
        envelope(id, "state_change", "waiting_permission", pending_permission("req-1"))
      )

      push_ok(
        wrapper,
        apply(__MODULE__, :__rejected__, [unquote(rejected), id, "waiting_permission"])
      )

      {operator, entry} = join_snapshot(id)
      assert entry["type"] == unquote(label)
      assert entry["state"] == "waiting_permission"
      request_id = get_in(entry, ["ext", "pending_permission", "request_id"])
      assert request_id == "req-1"

      ref =
        push(operator, "permission_decision", %{
          "agent_id" => id,
          "request_id" => request_id,
          "allow" => true
        })

      assert_reply ref, :ok
      assert_broadcast "permission_decision", %{"request_id" => ^request_id, "allow" => true}

      # The wrapper's authoritative clear after the broker settles.
      push_ok(wrapper, envelope(id, "state_change", "tool_running", %{}))
      push_ok(wrapper, apply(__MODULE__, :__rejected__, [unquote(rejected), id, "tool_running"]))

      refute_pending(snapshot_entry(id))
    end
  end

  def __rejected__(:instruction_rejected, id, state), do: instruction_rejected(id, state)
  def __rejected__(:attach_rejected, id, state), do: attach_rejected(id, state)

  test "pending question survives a later instruction_rejected, is answered, then stays cleared",
       %{id: id} do
    wrapper = join_wrapper(id)
    @endpoint.subscribe("wrapper:" <> id)
    push_ok(wrapper, envelope(id, "state_change", "waiting_question", pending_question("q-1")))
    push_ok(wrapper, instruction_rejected(id, "waiting_question"))

    {operator, entry} = join_snapshot(id)
    request_id = get_in(entry, ["ext", "pending_question", "request_id"])
    assert request_id == "q-1"

    ref =
      push(operator, "question_response", %{
        "agent_id" => id,
        "request_id" => request_id,
        "answers" => %{"Which?" => "A"}
      })

    assert_reply ref, :ok
    assert_broadcast "question_response", %{"request_id" => ^request_id}

    push_ok(wrapper, envelope(id, "state_change", "thinking", %{}))
    push_ok(wrapper, instruction_rejected(id, "thinking"))

    refute_pending(snapshot_entry(id))
  end

  test "the live broadcast of the ext-less envelope carries the retained pending", %{id: id} do
    wrapper = join_wrapper(id)

    push_ok(
      wrapper,
      envelope(id, "state_change", "waiting_permission", pending_permission("req-2"))
    )

    _operator = join_operator()
    assert_push "snapshot", _

    push_ok(wrapper, instruction_rejected(id, "waiting_permission"))

    assert_push "envelope", %{"type" => "instruction_rejected"} = pushed
    assert get_in(pushed, ["ext", "pending_permission", "request_id"]) == "req-2"
  end

  test "a state_change without pending clears it, and a later ext-less envelope does not revive it",
       %{id: id} do
    wrapper = join_wrapper(id)

    push_ok(
      wrapper,
      envelope(id, "state_change", "waiting_permission", pending_permission("req-3"))
    )

    push_ok(wrapper, envelope(id, "state_change", "tool_running", %{}))
    push_ok(wrapper, instruction_rejected(id, "tool_running"))

    refute_pending(snapshot_entry(id))
  end

  test "the ext-less envelope's own pending wins over the retained one", %{id: id} do
    wrapper = join_wrapper(id)

    push_ok(
      wrapper,
      envelope(id, "state_change", "waiting_permission", pending_permission("req-4"))
    )

    push_ok(
      wrapper,
      envelope(id, "instruction_rejected", "waiting_permission", pending_permission("req-5"), %{
        "reason" => "busy"
      })
    )

    entry = snapshot_entry(id)
    assert get_in(entry, ["ext", "pending_permission", "request_id"]) == "req-5"
  end

  test "an explicit null in the incoming ext wins over the retained pending", %{id: id} do
    wrapper = join_wrapper(id)

    push_ok(
      wrapper,
      envelope(id, "state_change", "waiting_permission", pending_permission("req-6"))
    )

    push_ok(
      wrapper,
      envelope(
        id,
        "instruction_rejected",
        "waiting_permission",
        %{"pending_permission" => nil},
        %{"reason" => "busy"}
      )
    )

    entry = snapshot_entry(id)
    assert Map.fetch!(entry["ext"], "pending_permission") == nil
  end

  test "a disconnect drops the retained pending and a reconnect does not revive it",
       %{id: id} do
    Process.flag(:trap_exit, true)
    wrapper = join_wrapper(id)

    push_ok(
      wrapper,
      envelope(id, "state_change", "waiting_permission", pending_permission("req-7"))
    )

    push_ok(wrapper, instruction_rejected(id, "waiting_permission"))
    assert get_in(snapshot_entry(id), ["ext", "pending_permission", "request_id"]) == "req-7"

    :ok = close(wrapper)
    entry = snapshot_entry(id)
    assert entry["state"] == "disconnected"
    refute_pending(entry)

    reconnected = join_wrapper(id)
    push_ok(reconnected, instruction_rejected(id, "idle"))
    refute_pending(snapshot_entry(id))
  end

  @refusals ~w(attach_rejected instruction_rejected)
  @shown %{
    "rate_limits" => %{"seven_day" => %{"utilization" => 0, "resets_at" => 1_800_000_000}},
    "context" => %{"used_tokens" => 10, "max_tokens" => 100, "used_percentage" => 10.0},
    "context_budget" => %{"target_tokens" => 50},
    "model" => "shown-model",
    "effort" => "high"
  }
  # The server decides by these, or the client chooses its controls by them.
  @decided %{
    "engine" => "codex",
    "session_capabilities" => %{"supports_context_usage" => true},
    "permission" => %{"sandbox" => "workspace-write"},
    "permission_mode" => "default",
    "permission_gate" => %{"status" => "open"},
    "effective" => %{"model" => "shown-model"}
  }

  defp said(id, type, ext, session \\ "s-1") do
    envelope = envelope(id, type, "idle", ext)
    if session, do: Map.put(envelope, "session_id", session), else: envelope
  end

  defp shown(entry), do: Map.delete(entry["ext"] || %{}, "delivery_policy")

  for refusal <- @refusals do
    test "#{refusal} keeps exactly the shown values, live and at join, until a state ends them",
         %{id: id} do
      wrapper = join_wrapper(id)
      push_ok(wrapper, said(id, "state_change", Map.merge(@decided, @shown)))
      join_operator()

      # The second one follows an envelope that holds only what was kept.
      for _ <- 1..2 do
        push_ok(wrapper, said(id, unquote(refusal), %{}))
        assert_push "envelope", %{"type" => unquote(refusal)} = live
        assert shown(live) == @shown
      end

      assert_push "snapshot", _
      assert shown(snapshot_entry(id)) == @shown

      push_ok(wrapper, said(id, "state_change", %{"model" => "next"}))
      push_ok(wrapper, said(id, unquote(refusal), %{}))
      assert shown(snapshot_entry(id)) == %{"model" => "next"}
    end
  end

  test "a shown value that the refusal names wins, also as null", %{id: id} do
    wrapper = join_wrapper(id)

    for refusal <- @refusals, key <- Map.keys(@shown), named <- [nil, "named"] do
      push_ok(wrapper, said(id, "state_change", @shown))
      push_ok(wrapper, said(id, refusal, %{key => named}))
      assert shown(AgentStates.get_envelope(id)) == Map.put(@shown, key, named)
    end
  end

  test "shown values stay only after a refusal, on one connection and in one session",
       %{id: id} do
    other = spawn_link(fn -> Process.sleep(:infinity) end)

    for {type, stored, next, owner, kept} <- [
          {"attach_rejected", "s-1", "s-1", self(), @shown},
          {"attach_rejected", nil, nil, self(), @shown},
          {"attach_rejected", nil, "s-1", self(), @shown},
          {"attach_rejected", "s-1", "s-2", self(), %{}},
          {"attach_rejected", "s-1", nil, self(), %{}},
          {"attach_rejected", "s-1", "s-1", other, %{}},
          {"permission_request", "s-1", "s-1", self(), %{}}
        ] do
      :ok = AgentStates.put(said(id, "state_change", @shown, stored), owner: self())
      :ok = AgentStates.put(said(id, type, %{}, next), owner: owner)
      got = shown(AgentStates.get_envelope(id))
      assert {type, stored, next, owner, got} == {type, stored, next, owner, kept}
    end
  end

  test "a reconnect after a disconnect shows none of the earlier values", %{id: id} do
    Process.flag(:trap_exit, true)
    wrapper = join_wrapper(id)
    push_ok(wrapper, said(id, "state_change", @shown))
    :ok = close(wrapper)
    push_ok(join_wrapper(id), said(id, "attach_rejected", %{}))
    assert shown(snapshot_entry(id)) == %{}
  end

  test "after a refusal peers see the shown values but the context, and viewers nothing",
       %{id: id} do
    wrapper = join_wrapper(id)
    asker = join_wrapper(id <> "-asker")
    push_ok(wrapper, said(id, "state_change", Map.merge(@decided, @shown)))

    row = fn ->
      assert_reply push(asker, "directory_request", %{"version" => "0"}), :ok, %{"agents" => all}
      all |> Enum.find(&(&1["agent_id"] == id)) |> Map.take(Map.keys(@shown))
    end

    assert row.() == Map.delete(@shown, "context_budget")
    join_client(:viewer)
    assert_push "snapshot", %{"agents" => %{^id => _}}
    push_ok(wrapper, said(id, "attach_rejected", %{}))
    assert row.() == Map.take(@shown, ~w(rate_limits model effort))

    refute_push "envelope", %{"agent_id" => ^id}
    join_client(:viewer)
    assert_push "snapshot", %{"agents" => agents}
    refute Map.has_key?(agents, id)
  end

  defp offer(marker) do
    %{
      "id" => "offered",
      "scope" => "session",
      "allows" => [%{"tool" => "Bash", "match" => "prefix", "value" => marker}]
    }
  end

  test "remember ids must be strings of 1 to 64 bytes before relay", %{id: id} do
    wrapper = join_wrapper(id)

    push_ok(
      wrapper,
      envelope(id, "state_change", "waiting_permission", pending_permission("req"))
    )

    @endpoint.subscribe("wrapper:" <> id)
    operator = join_operator()
    payload = %{"agent_id" => id, "allow" => true, "request_id" => "req"}

    for bad <- [nil, 1, false, %{}, "", String.duplicate("é", 33)] do
      ref = push(operator, "permission_decision", Map.put(payload, "remember", bad))
      assert_reply ref, :error, %{reason: "invalid_payload"}
    end

    refute_broadcast "permission_decision", %{}

    for valid <- ["a", String.duplicate("é", 32)] do
      ref = push(operator, "permission_decision", Map.put(payload, "remember", valid))
      assert_reply ref, :ok
      assert_broadcast "permission_decision", %{"remember" => ^valid}
    end
  end

  test "remember offers stay operator-only at join, live and on rejoin", %{id: id} do
    require Logger
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :info)
    marker = "permission-value-marker"
    wrapper = join_wrapper(id)
    request = Map.put(pending_permission("req")["pending_permission"], "remember", offer(marker))
    pending = %{"pending_permission" => request}

    log =
      ExUnit.CaptureLog.capture_log([level: :info], fn ->
        Logger.info("capture control")
        push_ok(wrapper, envelope(id, "permission_request", "waiting_permission", %{}, request))
        viewer = join_client(:viewer)
        assert_push "snapshot", %{"agents" => %{^id => first}}
        refute Jason.encode!(first) =~ marker

        # Keep operator pushes out of the viewer's mailbox.
        operator =
          Task.async(fn ->
            assert_push "snapshot", %{"agents" => %{^id => _}}
            assert_push "envelope", %{"agent_id" => ^id, "payload" => ^request}

            assert_push "envelope", %{
              "agent_id" => ^id,
              "ext" => %{"pending_permission" => ^request}
            }
          end)

        # The channel shuts down when its short-lived transport exits.
        socket = join_client(:operator, operator.pid)
        Process.unlink(socket.channel_pid)
        push_ok(wrapper, envelope(id, "permission_request", "waiting_permission", %{}, request))
        push_ok(wrapper, envelope(id, "state_change", "waiting_permission", pending))
        Task.await(operator)

        for _ <- 1..2 do
          assert_push "envelope", %{"agent_id" => ^id, "state" => "waiting_permission"} = live
          refute Jason.encode!(live) =~ marker
        end

        ref =
          push(viewer, "permission_decision", %{
            "agent_id" => id,
            "request_id" => "req",
            "allow" => true,
            "remember" => "offered"
          })

        assert_reply ref, :error, %{reason: "forbidden"}
        line = "Permission for the rest of this session was chosen: commands"

        push_ok(
          wrapper,
          envelope(id, "log", "waiting_permission", %{}, %{
            "kind" => "system",
            "text" => line
          })
        )

        join_client(:viewer)
        assert_push "snapshot", %{"agents" => %{^id => again}}
        refute Jason.encode!(again) =~ marker
        refute_push "envelope", %{"agent_id" => ^id, "type" => "log"}
        refute_push "history", %{}

        {_, entry} = join_snapshot(id)
        assert get_in(entry, ["ext", "pending_permission", "remember"]) == offer(marker)
        assert_push "history", %{"agents" => %{^id => history}}
        assert [%{"payload" => %{"text" => ^line}}] = history
        refute Jason.encode!(history) =~ marker
      end)

    assert log =~ "capture control"
    refute log =~ marker
  end
end
