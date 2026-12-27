defmodule KaoiroServerWeb.OperatorQuestionWrapperTest do
  use KaoiroServerWeb.ChannelCase, async: false
  import ExUnit.CaptureLog

  alias KaoiroServer.{DeliveryStates, OperatorQuestions, Rooms, TestTimeouts, TokenDenylist}
  alias KaoiroServerWeb.{WrapperChannel, WrapperSocket}

  @agent "questions.one"
  @waiting "operator_question_waiting"
  @commands ~w(ask withdraw read claim accepted)
  @marker "ExampleQuestionText"
  @content %{
    "decision" => @marker,
    "background" => @marker,
    "recommendation" => @marker,
    "waiting" => false,
    "meanwhile" => @marker,
    "needed_by" => @marker,
    "cost_of_change" => @marker,
    "options" => List.duplicate(%{"label" => @marker, "description" => @marker}, 2)
  }

  defp wrapper(id \\ @agent, version \\ "v1") do
    params = %{
      "persona_id" => "default",
      "inter_agent_delivery_ack" => "dispatch-v1",
      "delivery_resync" => "skip-v1",
      "delivery_generation" => id
    }

    params = if version, do: Map.put(params, "operator_questions", version), else: params

    {:ok, caps, s} =
      WrapperSocket
      |> socket(nil, %{})
      |> subscribe_and_join(WrapperChannel, "wrapper:" <> id, params)

    if version == "v1" do
      assert caps["operator_questions"] == "v1"
    else
      refute Map.has_key?(caps, "operator_questions")
    end

    s
  end

  defp waiting do
    assert_push @waiting, payload, TestTimeouts.durable_reply()
    assert payload == %{"version" => "0"}
  end

  defp request(s, action, payload) do
    push(s, "operator_question_" <> action, Map.put_new(payload, "version", "0"))
  end

  defp ok(s, action, payload \\ %{}) do
    ref = request(s, action, payload)
    assert_reply ref, :ok, %{"version" => "0"} = reply, TestTimeouts.durable_reply()
    Map.delete(reply, "version")
  end

  defp error(s, action, payload, reason) do
    ref = request(s, action, payload)

    assert_reply ref,
                 :error,
                 %{version: "0", reason: ^reason} = reply,
                 TestTimeouts.durable_reply()

    reply
  end

  defp ask(s) do
    reply = ok(s, "ask", %{"question_content" => @content})
    assert %{"question_id" => id, "revision" => 1} = reply
    assert map_size(reply) == 2
    id
  end

  defp answer(id) do
    {:ok, _} = OperatorQuestions.answer(id, 1, %{"question_comment" => @marker})
  end

  test "join only hints at answers kept for this agent, including offline saves" do
    Process.flag(:trap_exit, true)
    s = wrapper()
    id = ask(s)
    # The ask passed through the owner after the cast. Drain its earlier messages.
    :sys.get_state(s.channel_pid)
    refute_push @waiting, _, 0
    close(s)
    answer(id)
    other = wrapper("questions.two")
    assert ok(other, "read") == %{"questions" => []}
    :sys.get_state(other.channel_pid)
    refute_push @waiting, _, 0
    joined = wrapper()
    waiting()
    assert %{"question" => %{"id" => ^id}} = ok(joined, "claim")
    close(joined)
    again = wrapper()
    assert %{"question" => nil} = ok(again, "claim")
    :sys.get_state(again.channel_pid)
    refute_push @waiting, _, 0
    answer(ask(again))
    waiting()
  end

  test "only v1 joins can request or receive notices" do
    for v <- [nil, "v2", true] do
      s = wrapper("questions.#{to_string(v)}x", v)
      send(s.channel_pid, {:operator_question_waiting, s.assigns.agent_id})
      for action <- @commands, do: error(s, action, %{}, "questions_unavailable")
      refute_push @waiting, _, 0
    end
  end

  test "a notice has no body, reading does not claim, and a claim is never repeated" do
    s = wrapper()
    assert ok(s, "claim") == %{"question" => nil}
    id = ask(s)
    key = %{"question_id" => id}
    answer(id)
    waiting()
    assert %{"questions" => [summary]} = ok(s, "read")
    assert summary["decision"] == @marker
    assert summary["delivery"] == "kept"
    refute Map.has_key?(summary, "answer")
    refute Map.has_key?(summary, "content")
    assert %{"questions" => [kept]} = ok(s, "read", key)
    assert kept["answer"]["comment"] == @marker
    assert kept["delivery"] == "kept"

    assert %{question: ^kept} =
             error(
               s,
               "withdraw",
               Map.merge(key, %{"revision" => 1, "question_reason" => "Done"}),
               "question_final"
             )

    error(s, "accepted", key, "question_final")
    assert %{"question" => %{"id" => ^id, "delivery" => "handed_over"}} = ok(s, "claim")
    assert ok(s, "claim") == %{"question" => nil}
    assert ok(s, "accepted", key) == %{}
    assert ok(s, "accepted", key) == %{}
    assert %{"questions" => [%{"delivery" => "accepted"}]} = ok(s, "read", key)
  end

  test "only the asking agent can read, withdraw, claim or confirm" do
    s = wrapper()
    other = wrapper("questions.two")
    id = ask(s)
    key = %{"question_id" => id}
    params = Map.merge(key, %{"revision" => 1, "question_reason" => "Done"})
    assert ok(other, "read") == %{"questions" => []}
    for action <- ["read", "accepted"], do: error(other, action, key, "unknown_question")
    error(other, "withdraw", params, "unknown_question")
    error(s, "withdraw", %{params | "revision" => 2}, "stale_revision")

    assert %{"question" => %{"state" => "withdrawn", "withdraw_reason" => "Done"}} =
             ok(s, "withdraw", params)

    answer(ask(s))
    waiting()
    assert ok(other, "claim") == %{"question" => nil}
    refute_push @waiting, _, 0
  end

  test "a new owner announces kept rows after a restart and a fresh join can claim" do
    Process.flag(:trap_exit, true)
    s = wrapper()
    id = ask(s)
    answer(id)
    waiting()
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, OperatorQuestions)
    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, OperatorQuestions)
    waiting()
    close(s)
    joined = wrapper()
    waiting()
    assert %{"question" => %{"id" => ^id}} = ok(joined, "claim")
  end

  for cause <- [:takeover, :revoke] do
    test "all requests reject a binding lost to #{cause}" do
      s = wrapper()
      id = ask(s)
      answer(id)
      waiting()

      reason =
        case unquote(cause) do
          :takeover ->
            DeliveryStates.bind_resync(@agent, @agent, self())
            "agent_leaving"

          :revoke ->
            :ok = TokenDenylist.revoke(@agent)
            "agent_revoked"
        end

      key = %{"question_id" => id}
      error(s, "read", %{}, reason)
      error(s, "ask", %{"question_content" => @content}, reason)
      error(s, "claim", %{}, reason)

      error(
        s,
        "withdraw",
        Map.merge(key, %{"revision" => 1, "question_reason" => "Done"}),
        reason
      )

      error(s, "accepted", key, reason)
    end
  end

  test "invalid requests name bad fields without choosing an agent or claiming" do
    s = wrapper()

    for action <- @commands do
      assert_reply push(s, "operator_question_" <> action, []), :error, %{
        reason: "invalid_payload"
      }

      error(s, action, %{"agent_id" => "another"}, "invalid_payload")
    end

    assert %{fields: ~w(question_id question_reason revision)} =
             error(s, "withdraw", %{}, "invalid_payload")

    error(s, "read", %{"question_id" => nil}, "invalid_payload")
    extra = Map.new(1..100, &{"field#{&1}", 1}) |> Map.put(String.duplicate("x", 5000), nil)
    assert %{fields: ["unknown_field"]} = error(s, "claim", extra, "invalid_payload")
    content = Map.merge(@content, extra) |> Map.delete("background")

    assert %{fields: ["background", "unknown_field"]} =
             error(s, "ask", %{"question_content" => content}, "invalid_payload")

    assert %{fields: ~w(background decision)} =
             error(
               s,
               "ask",
               %{"question_content" => %{@content | "background" => nil, "decision" => ""}},
               "invalid_payload"
             )

    answer(ask(s))
    error(s, "claim", %{"question_id" => Rooms.new_id()}, "invalid_payload")
    assert %{"question" => %{"delivery" => "handed_over"}} = ok(s, "claim")
  end

  test "debug shows ordinary user text but filters accepted and refused question arguments" do
    old = Logger.level()
    on_exit(fn -> Logger.configure(level: old) end)
    Logger.configure(level: :debug)
    s = wrapper()

    envelope = %{
      "version" => "0",
      "agent_id" => @agent,
      "persona" => %{"id" => "default", "name" => "Default", "sprite_set" => "default"},
      "ts" => "2026-12-27T00:00:00Z",
      "type" => "log",
      "state" => "thinking",
      "payload" => %{"kind" => "user", "text" => @marker},
      "ext" => %{}
    }

    assert capture_log(fn -> assert_reply push(s, "envelope", envelope), :ok end) =~ @marker

    log =
      capture_log(fn ->
        id = ask(s)
        params = %{"question_id" => id, "revision" => 1, "question_reason" => @marker}
        ok(s, "withdraw", params)
        error(s, "withdraw", params, "question_final")

        error(
          s,
          "ask",
          %{"question_content" => %{@content | "waiting" => nil}},
          "invalid_payload"
        )
      end)

    assert log =~ "operator_question_ask"
    assert log =~ "operator_question_withdraw"
    refute log =~ @marker
  end
end
