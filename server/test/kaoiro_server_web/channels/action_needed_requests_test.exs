defmodule KaoiroServerWeb.ActionNeededRequestsTest do
  # issue 1657: pending permissions and questions in the operator's list of
  # open items, next to the manual markers.
  use KaoiroServerWeb.ChannelCase, async: false

  alias KaoiroServer.{AgentStates, SessionPointers, TransportLimits}
  alias KaoiroServerWeb.{AgentsChannel, ClientSocket, WrapperChannel, WrapperSocket}

  @cases "../../../../protocol/fixtures/action-needed-requests.json"
         |> Path.expand(__DIR__)
         |> File.read!()
         |> Jason.decode!()

  @capabilities %{
    "supports_attachments" => true,
    "supports_user_input_dialog" => true,
    "supports_permission_switch" => true,
    "supports_session_reset" => true,
    "session_reset_modes" => ["new", "clear"]
  }
  @permission %{"kind" => "permission"}
  @question %{"kind" => "question"}
  @rejections ~w(instruction_rejected attach_rejected)

  setup do
    Application.put_env(
      :kaoiro_server,
      :client_tokens,
      "requests-operator:operator,requests-viewer:viewer"
    )

    on_exit(fn -> Application.delete_env(:kaoiro_server, :client_tokens) end)
    %{id: "requests-#{System.unique_integer([:positive])}"}
  end

  defp client(role) do
    fingerprint = KaoiroServer.Auth.socket_id("requests-#{role}")

    {:ok, _reply, channel} =
      ClientSocket
      |> socket(nil, %{role: role, credential: {:token_fingerprint, fingerprint}})
      |> subscribe_and_join(AgentsChannel, "agents:lobby")

    channel
  end

  # A join pushes its own snapshots; return them with the channel.
  defp join_operator do
    channel = client(:operator)
    assert_push "snapshot", %{"agents" => agents}
    assert_push "action_marker_snapshot", items
    {channel, agents, items}
  end

  defp wrapper(id) do
    {:ok, %{"action_marker" => "v1"}, channel} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(WrapperChannel, "wrapper:" <> id, %{
        "persona_id" => "default",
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
      "state" => "waiting_permission",
      "payload" => %{},
      "ext" => ext
    }

    if session, do: Map.put(base, "session_id", session), else: base
  end

  defp send_ok(channel, envelope), do: assert_reply(push(channel, "envelope", envelope), :ok)

  defp pending_permission(request_id \\ "p-1"),
    do: %{"pending_permission" => %{"request_id" => request_id, "tool_name" => "Bash"}}

  defp pending_question(request_id \\ "q-1"),
    do: %{"pending_question" => %{"request_id" => request_id, "questions" => []}}

  defp supported(ext), do: Map.put(ext, "session_capabilities", @capabilities)

  defp both, do: supported(Map.merge(pending_permission(), pending_question()))

  defp raise_marker(channel, reason) do
    ref = push(channel, "action_marker_raise", %{"version" => "0", "reason" => reason})
    assert_reply ref, :ok, %{"id" => mark}
    mark
  end

  defp clear(channel, id, mark) do
    push(channel, "clear_action_marker", %{"version" => "0", "agent_id" => id, "id" => mark})
  end

  defp items(id) do
    {:ok, %{"agents" => markers, "requests" => requests}} = AgentStates.action_marker_snapshot()
    {markers |> Map.get(id, []) |> Enum.map(& &1["id"]), Map.get(requests, id, [])}
  end

  defp requests(id), do: id |> items() |> elem(1)
  defp stored(id), do: AgentStates.get_envelope(id)

  # The process dies without running `terminate/2`, so no disconnect is stored
  # and the next connection meets the live entry of the previous one.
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

  describe "which records are listed" do
    for {%{"name" => name, "ext" => ext, "kinds" => kinds}, index} <- Enum.with_index(@cases) do
      test "case #{index}: #{name}", %{id: id} do
        channel = wrapper(id)
        mark = raise_marker_after_state(channel, id)
        send_ok(channel, envelope(id, "state_change", unquote(Macro.escape(ext))))
        assert items(id) == {[mark], Enum.map(unquote(kinds), &%{"kind" => &1})}
      end
    end

    test "a wait state without a record lists nothing", %{id: id} do
      channel = wrapper(id)
      {_operator, _agents, _items} = join_operator()

      for state <- ~w(waiting_input waiting_permission waiting_question error) do
        send_ok(channel, %{envelope(id, "state_change", supported(%{})) | "state" => state})
        assert requests(id) == []
      end

      refute_push "action_marker_changed", _
    end

    test "a row carries only its kind, and a viewer receives no row", %{id: id} do
      channel = wrapper(id)
      _viewer = client(:viewer)
      long = String.duplicate("secret", 500)

      ext =
        supported(%{
          "pending_permission" => %{
            "request_id" => long,
            "tool_name" => long,
            "input" => %{"command" => long},
            "ts" => long
          },
          "pending_question" => %{
            "request_id" => long,
            "questions" => [%{"question" => long}],
            "ts" => long
          }
        })

      send_ok(channel, envelope(id, "state_change", ext))
      send_ok(channel, envelope(id, "instruction_rejected", %{}))
      assert requests(id) == [@permission, @question]
      refute_push "action_marker_snapshot", _
      refute_push "action_marker_changed", _

      {_operator, _agents, _items} = join_operator()
      send_ok(channel, envelope(id, "state_change", supported(pending_question(long))))
      assert_push "action_marker_changed", change

      assert Map.delete(change, "agent_id") ==
               %{"version" => "0", "markers" => [], "requests" => [@question]}
    end
  end

  describe "start and end" do
    for {kind, record} <- [{"permission", :pending_permission}, {"question", :pending_question}] do
      test "a #{kind} is listed until a state_change omits it", %{id: id} do
        channel = wrapper(id)
        {_operator, _agents, _items} = join_operator()
        row = %{"kind" => unquote(kind)}
        record = apply(__MODULE__, :__record__, [unquote(record)])

        send_ok(channel, envelope(id, "state_change", supported(record)))
        assert_push "action_marker_changed", %{"agent_id" => ^id, "requests" => [^row]}

        for type <- @rejections do
          send_ok(channel, envelope(id, type, %{}))
          assert requests(id) == [row]
        end

        refute_push "action_marker_changed", _

        send_ok(channel, envelope(id, "state_change", supported(%{})))
        assert_push "action_marker_changed", %{"agent_id" => ^id, "requests" => []}
        send_ok(channel, envelope(id, "instruction_rejected", %{}))
        assert requests(id) == []
      end
    end

    for {first, second, type} <- [
          {"permission", "question", "question_request"},
          {"question", "permission", "permission_request"}
        ] do
      test "a #{first} stays while a #{second} starts and ends", %{id: id} do
        channel = wrapper(id)
        {_operator, _agents, _items} = join_operator()
        first_record = __record__(String.to_existing_atom("pending_" <> unquote(first)))
        key = "pending_" <> unquote(first)
        row = %{"kind" => unquote(first)}

        send_ok(channel, envelope(id, "state_change", supported(first_record)))
        send_ok(channel, envelope(id, unquote(type), %{}))

        # The initial notification carries no record of either kind.
        assert_push "envelope", %{"type" => unquote(type), "ext" => live}
        assert live[key] == first_record[key]
        assert requests(id) == [row]
        {_other, agents, items} = join_operator()
        assert agents[id]["ext"][key] == first_record[key]
        assert items["requests"][id] == [row]

        send_ok(channel, envelope(id, "state_change", both()))
        assert requests(id) == [@permission, @question]
        send_ok(channel, envelope(id, "state_change", supported(first_record)))
        assert requests(id) == [row]
      end
    end

    test "a disconnect drops requests and keeps markers until the state is resent", %{id: id} do
      channel = wrapper(id)
      mark = raise_marker_after_state(channel, id)
      {_operator, _agents, _items} = join_operator()
      send_ok(channel, envelope(id, "state_change", both()))
      assert items(id) == {[mark], [@permission, @question]}

      # Wrapper replies do not wait for the operator channel's broadcasts.
      # Receive each replacement in order before comparing the last bucket.
      assert_push "action_marker_changed",
                  %{"agent_id" => ^id, "requests" => [@permission, @question]}

      disconnect(channel)
      assert items(id) == {[mark], []}
      assert_push "action_marker_changed", %{"agent_id" => ^id, "requests" => []}

      again = wrapper(id)
      send_ok(again, envelope(id, "state_change", both()))
      assert items(id) == {[mark], [@permission, @question]}
      assert_push "action_marker_changed", %{"agent_id" => ^id} = held

      # A client that stayed connected ends where a new join starts.
      {_other, _agents, fresh} = join_operator()
      refute_push "action_marker_changed", _
      assert held["markers"] == fresh["agents"][id]
      assert held["requests"] == fresh["requests"][id]
    end

    test "a restart of the state owner empties both lists", %{id: id} do
      channel = wrapper(id)
      send_ok(channel, envelope(id, "state_change", both()))
      {_operator, _agents, items} = join_operator()
      assert items["requests"][id] == [@permission, @question]

      assert :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, AgentStates)
      assert {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, AgentStates)

      assert_push "action_marker_snapshot", emptied
      assert emptied == %{"version" => "0", "agents" => %{}, "requests" => %{}}
    end
  end

  describe "separate lifetimes" do
    test "three markers and two requests of one peer are independent", %{id: id} do
      channel = wrapper(id)
      other_id = id <> "-other"
      other = wrapper(other_id)
      send_ok(other, envelope(other_id, "state_change", pending_permission()))
      first = raise_marker_after_state(channel, id)
      second = raise_marker(channel, "second")
      third = raise_marker(channel, "third")
      {operator, _agents, _items} = join_operator()

      send_ok(channel, envelope(id, "state_change", supported(pending_permission())))
      send_ok(channel, envelope(id, "question_request", %{}))
      assert_push "action_marker_changed", %{"markers" => [_, _, _], "requests" => [@permission]}

      # Between an initial notification and its state_change.
      before = stored(id)
      assert_reply clear(operator, id, second), :ok
      assert_push "action_marker_changed", %{"markers" => [_, _], "requests" => [@permission]}
      assert stored(id) == before

      send_ok(channel, envelope(id, "state_change", both()))
      assert items(id) == {[third, first], [@permission, @question]}

      for mark <- [second, "p-1", "q-1", "permission", "question"] do
        assert_reply clear(operator, id, mark), :error, _
      end

      assert items(id) == {[third, first], [@permission, @question]}

      ref = push(channel, "action_marker_withdraw", %{"version" => "0", "id" => third})
      assert_reply ref, :ok
      assert items(id) == {[first], [@permission, @question]}

      send_ok(channel, envelope(id, "state_change", supported(pending_question())))
      assert items(id) == {[first], [@question]}
      assert_reply clear(operator, id, first), :ok
      assert items(id) == {[], [@question]}
      assert items(other_id) == {[], [@permission]}
    end
  end

  describe "a question after an envelope without capabilities" do
    test "stays listed for live and new clients, and nothing else comes back", %{id: id} do
      channel = wrapper(id)
      {operator, _agents, _items} = join_operator()
      ext = pending_question() |> supported() |> Map.put("engine", "codex")
      send_ok(channel, envelope(id, "state_change", ext))

      for type <- @rejections ++ ["permission_request"] do
        send_ok(channel, envelope(id, type, %{}))
        assert_push "envelope", %{"type" => ^type, "ext" => live}
        assert Map.delete(live, "delivery_policy") == pending_question()
        assert requests(id) == [@question]
      end

      {_other, agents, items} = join_operator()
      assert Map.delete(agents[id]["ext"], "delivery_policy") == pending_question()
      assert items["requests"][id] == [@question]

      assert_reply push(operator, "set_permission", %{
                     "version" => "0",
                     "agent_id" => id,
                     "sandbox" => "read-only",
                     "network_access" => false
                   }),
                   :error,
                   %{reason: "permission_not_ready"}

      for mode <- ~w(new clear) do
        ref = push(operator, "session_reset", %{"agent_id" => id, "mode" => mode})
        assert_reply ref, :error, %{reason: "unsupported_session_reset"}
      end
    end

    test "is not listed without support, or when the envelope speaks for itself", %{id: id} do
      channel = wrapper(id)
      unsupported = %{@capabilities | "supports_user_input_dialog" => false}

      for ext <- [
            pending_question(),
            Map.put(pending_question(), "session_capabilities", unsupported)
          ] do
        send_ok(channel, envelope(id, "state_change", ext))
        send_ok(channel, envelope(id, "instruction_rejected", %{}))
        assert Map.has_key?(stored(id)["ext"], "pending_question")
        assert requests(id) == []
      end

      for named <- [nil, false, [], unsupported] do
        send_ok(channel, envelope(id, "state_change", supported(pending_question())))
        assert requests(id) == [@question]
        ext = %{"session_capabilities" => named}
        send_ok(channel, envelope(id, "instruction_rejected", ext))
        assert requests(id) == []
        send_ok(channel, envelope(id, "instruction_rejected", %{}))
        assert requests(id) == []
      end

      # A question of its own is not the one whose support was known.
      send_ok(channel, envelope(id, "state_change", supported(pending_question())))
      send_ok(channel, envelope(id, "instruction_rejected", pending_question("q-2")))
      assert requests(id) == []
    end

    test "an external engine's null is still an answer after its projection", %{id: id} do
      engine = "sample-engine"
      SessionPointers.record(id, nil, "/launch", engine)
      assert %{engine: ^engine} = SessionPointers.get(id)
      channel = wrapper(id)

      for {ext, expected} <- [
            {%{}, [@question]},
            {%{"session_capabilities" => nil}, []},
            {%{"session_capabilities" => "none"}, []}
          ] do
        send_ok(channel, envelope(id, "state_change", supported(pending_question())))
        assert requests(id) == [@question]
        send_ok(channel, envelope(id, "instruction_rejected", ext))
        refute Map.has_key?(stored(id)["ext"], "session_capabilities")
        assert requests(id) == expected
      end
    end
  end

  describe "what may be inherited" do
    for {from, to, kept?} <- [
          {"s-1", "s-1", true},
          {nil, nil, true},
          {nil, "s-1", true},
          {"s-1", "s-2", false},
          {"s-1", nil, false}
        ],
        type <- ["instruction_rejected", "permission_request", "question_request"] do
      test "#{type} with session #{inspect(from)} then #{inspect(to)}", %{id: id} do
        channel = wrapper(id)
        send_ok(channel, envelope(id, "state_change", both(), unquote(from)))
        assert requests(id) == [@permission, @question]
        send_ok(channel, envelope(id, unquote(type), %{}, unquote(to)))
        assert_inherited(id, unquote(kept?))
      end
    end

    test "a new session's own capabilities do not revive the old question", %{id: id} do
      channel = wrapper(id)
      {_operator, _agents, _items} = join_operator()
      send_ok(channel, envelope(id, "state_change", both(), "s-1"))
      assert_push "action_marker_changed", %{"requests" => [@permission, @question]}
      send_ok(channel, envelope(id, "instruction_rejected", supported(%{}), "s-2"))
      assert_push "envelope", %{"type" => "instruction_rejected", "ext" => live}
      refute Map.has_key?(live, "pending_permission")
      refute Map.has_key?(live, "pending_question")
      assert_push "action_marker_changed", %{"requests" => []}
      assert_inherited(id, false)
    end

    for {from, to} <- [{"s-1", "s-1"}, {nil, nil}, {nil, "s-1"}] do
      test "another connection, session #{inspect(from)} then #{inspect(to)}", %{id: id} do
        previous = wrapper(id)
        send_ok(previous, envelope(id, "state_change", both(), unquote(from)))
        kill(previous)
        assert requests(id) == [@permission, @question]

        current = wrapper(id)
        send_ok(current, envelope(id, "instruction_rejected", %{}, unquote(to)))
        assert_inherited(id, false)
      end
    end
  end

  test "the largest snapshot of both lists fits the production frame budget" do
    rows =
      for i <- 1..1000, into: %{} do
        markers =
          for j <- 1..3,
              do: %{
                "id" => Base.url_encode64(<<i::64, j::64>>, padding: false),
                "reason" => String.duplicate("\\", 512),
                "updated_at" => "2026-12-16T00:00:00.000000Z"
              }

        {String.pad_leading(Integer.to_string(i), 256, "x"), markers}
      end

    requests = Map.new(rows, fn {id, _markers} -> {id, [@permission, @question]} end)
    frame = %{"agents" => rows, "requests" => requests, "version" => "0"}
    assert TransportLimits.snapshot_frame_fits?("action_marker_snapshot", frame)
  end

  def __record__(:pending_permission), do: pending_permission()
  def __record__(:pending_question), do: pending_question()

  # A marker needs a live entry, so the peer reports a first state.
  defp raise_marker_after_state(channel, id) do
    send_ok(channel, envelope(id, "state_change", %{}))
    raise_marker(channel, "first")
  end

  defp assert_inherited(id, kept?) do
    expected = if kept?, do: [@permission, @question], else: []
    keys = if kept?, do: ~w(pending_permission pending_question), else: []
    assert requests(id) == expected

    assert stored(id)["ext"] |> Map.take(~w(pending_permission pending_question)) |> Map.keys() ==
             keys

    {_operator, agents, items} = join_operator()
    assert Map.get(items["requests"], id, []) == expected

    assert agents[id]["ext"] |> Map.take(~w(pending_permission pending_question)) |> Map.keys() ==
             keys
  end
end
