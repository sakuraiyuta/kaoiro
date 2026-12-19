defmodule KaoiroServerWeb.DeliveryLossDispatcher do
  @moduledoc "Delivers durable loss intents outside the delivery ledger process."
  use GenServer
  require Logger

  alias KaoiroServer.{
    AgentStates,
    ConversationStates,
    DeliveryStates,
    IngressOrder
  }

  alias KaoiroServerWeb.SynthEnvelope

  # Every registered process one tick calls, directly or through
  # SynthEnvelope.deliver/3. A tick that lands while one of them is between
  # a stop and its restart would exit this process with `noproc` and spend
  # one of the root supervisor's restarts on a store that was already being
  # restarted; such a tick is skipped and retried a second later instead.
  # Anything else (a timeout, a name outside this list, a non-call exit, an
  # exception) still terminates the dispatcher.
  @stores [AgentStates, ConversationStates, DeliveryStates, IngressOrder]

  # Recipients that get a digest page in one tick (issue 1725): a bound on the
  # ledger writes per tick, not a fairness rule.
  @digest_recipients_per_tick 4

  def start_link(opts \\ []), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  def flush, do: GenServer.call(__MODULE__, :flush)

  @impl true
  def init(_opts) do
    Process.send_after(self(), :flush, 1_000)
    {:ok, nil}
  end

  @impl true
  def handle_call(:flush, _from, state),
    do: {:reply, tolerate_store_restart(&deliver_pending/0), state}

  @impl true
  def handle_info(:flush, state) do
    tolerate_store_restart(&deliver_pending/0)
    Process.send_after(self(), :flush, 1_000)
    {:noreply, state}
  end

  @doc false
  def tolerate_store_restart(fun) do
    fun.()
  catch
    :exit, {:noproc, {GenServer, :call, [name | _]}} when name in @stores ->
      Logger.debug("delivery loss tick skipped: #{inspect(name)} is restarting")
      {:skipped, name}
  end

  defp deliver_pending, do: tick()

  # One tick. `between_plan_and_delivery` runs after the plan is read and before
  # anything is delivered; a test uses it to join a recipient in that window
  # (issue 1725, M1).
  @doc false
  def tick(between_plan_and_delivery \\ fn -> :ok end) do
    plan = DeliveryStates.delivery_plan()
    between_plan_and_delivery.()

    plan.ordinary
    |> Enum.filter(&AgentStates.connected?(loss_recipient(&1)))
    |> Enum.take(100)
    |> Enum.each(fn loss ->
      recipient = loss_recipient(loss)

      if AgentStates.connected?(recipient) and still_ordinary?(loss) do
        {payload, next_descriptor} = regenerate(loss, recipient)
        envelope = SynthEnvelope.build(payload, DateTime.to_iso8601(DateTime.utc_now()))
        SynthEnvelope.deliver(recipient, envelope, Map.put(next_descriptor, :loss_id, loss.id))
        DeliveryStates.complete_loss(loss.id, loss.revision)
      end
    end)

    _delivered = deliver_digests(plan.recipients)
    :ok
  end

  defp loss_recipient(%{descriptor: %{notice_type: "turn_failure"}} = loss), do: loss.recipient
  defp loss_recipient(%{descriptor: %{synthetic: true}} = loss), do: loss.recipient
  defp loss_recipient(loss), do: loss.descriptor.sender

  # A synthetic ordinary row that a join has turned into a digest row since the
  # plan was made stays for the next tick (issue 1725, M1). Other rows are
  # delivered as before.
  defp still_ordinary?(%{descriptor: descriptor} = loss) do
    if descriptor[:synthetic] == true,
      do: DeliveryStates.ordinary_loss?(loss.id, loss.revision),
      else: true
  end

  # Digest pages (issue 1725) go out after the ordinary losses of the tick, to
  # at most @digest_recipients_per_tick calls per tick.
  # Every call takes one of the slots, including a call that finds nothing to
  # send: the first connected recipients are the ones called (issue 1725, M2).
  @doc false
  def deliver_digests(recipients) do
    recipients
    |> Enum.filter(&AgentStates.connected?/1)
    |> Enum.take(@digest_recipients_per_tick)
    |> Enum.reduce(0, fn recipient, delivered ->
      case DeliveryStates.issue_digest(recipient) do
        {:ok, page} ->
          deliver_digest_page(recipient, page)
          delivered + 1

        :none ->
          delivered
      end
    end)
  end

  defp deliver_digest_page(recipient, page) do
    payload = %{
      "to" => recipient,
      "conversation_id" => page.conversation_id,
      "turn_number" => 0,
      "kind" => "inform",
      "body" => digest_body(page),
      "meta" => %{"done" => false, "propose_next" => ""},
      "owner" => %{"kind" => "user", "id" => "system"},
      "loss_id" => page.loss_id
    }

    envelope = SynthEnvelope.build(payload, DateTime.to_iso8601(DateTime.utc_now()))
    SynthEnvelope.deliver_issued(recipient, envelope, page.seq)
  end

  @doc false
  def digest_body(page) do
    lines = Enum.map(page.items, &digest_line/1)

    unreadable =
      if page.unreadable > 0,
        do: ["#{page.unreadable} notice(s) could not be read and are not listed."],
        else: []

    head = [
      "Notice from the server. Nothing here needs a reply.",
      "While you were away, connection changes were not delivered in time:"
    ]

    tail = ["Up to 50 entries are listed per notice; the rest follow in a later notice."]

    Enum.join(head ++ lines ++ unreadable ++ tail, "\n")
  end

  # A subject that is not known stays "unknown"; nothing is filled in from
  # elsewhere (issue 1725).
  defp digest_line(item) do
    subject = item["subject"] || "unknown"
    "- peer #{subject}: #{describe_kind(item["kind"])} (conversation #{item["conversation_id"]})"
  end

  defp describe_kind("reconnected"), do: "reachable again"
  defp describe_kind("reconnecting"), do: "planned restart in progress"
  defp describe_kind(kind), do: kind

  defp regenerate(%{descriptor: %{notice_type: "turn_failure"} = original} = loss, recipient) do
    peer = original[:subject] || original.sender
    cid = original.conversation_id

    message =
      "Peer #{Jason.encode!(peer)} reported a turn failure in conversation #{Jason.encode!(cid)}. " <>
        "Its notice may not have reached you. The outcome of your request is unknown. " <>
        "Check the conversation. Do not resend automatically or reply here."

    # Keep the original CID for another loss, but avoid a new waiter or
    # a closed track on that CID when the wrapper receives the warning.
    payload =
      base(recipient, loss, message)
      |> Map.put("conversation_id", "server-turn-loss-" <> loss.id)

    descriptor = %{
      synthetic: true,
      kind: "inform",
      notice_type: "turn_failure",
      subject: peer,
      conversation_id: cid
    }

    {payload, descriptor}
  end

  defp regenerate(
         %{descriptor: %{synthetic: true, kind: "conversation_closed"}} = loss,
         recipient
       ) do
    case ConversationStates.get(loss.descriptor.conversation_id) do
      %{status: :closed, agents: agents, reason: reason} ->
        if recipient in agents do
          payload = base(recipient, loss, "conversation closed: #{reason}")

          {Map.merge(payload, %{
             "kind" => "done",
             "meta" => %{"done" => true, "propose_next" => ""}
           }), loss.descriptor}
        else
          lost_notice(loss, recipient)
        end

      _ ->
        lost_notice(loss, recipient)
    end
  end

  defp regenerate(loss, recipient), do: lost_notice(loss, recipient)

  defp lost_notice(loss, recipient) do
    synthetic = loss.descriptor[:synthetic] == true

    message =
      if synthetic,
        do: "a server notice was lost; confirm the current peer or conversation state",
        else: "the peer did not dispatch the message; confirm its state before retrying"

    error = %{
      "code" => if(synthetic, do: "delivery_lost", else: loss.reason),
      "message" => message,
      "synthetic" => synthetic,
      "kind" => loss.descriptor.kind,
      "loss_id" => loss.id,
      "peer" => loss.recipient
    }

    payload = Map.put(base(recipient, loss, message), "error", error)
    # Recovery notices are recipient-addressed; their loss must never notify a sender.
    descriptor = %{
      synthetic: true,
      kind: loss.descriptor.kind,
      conversation_id: loss.descriptor.conversation_id
    }

    {payload, descriptor}
  end

  defp base(recipient, loss, message) do
    %{
      "to" => recipient,
      "conversation_id" => loss.descriptor.conversation_id,
      "turn_number" => 0,
      "kind" => "inform",
      "body" => message,
      "meta" => %{"done" => false, "propose_next" => ""},
      "owner" => %{"kind" => "user", "id" => "system"},
      "loss_id" => loss.id
    }
  end
end
