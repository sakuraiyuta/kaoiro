defmodule KaoiroServer.InterAgentReplyBasis do
  @moduledoc "Validated ordinary reply basis or a closed internal-notice contract."

  use GenServer

  def start_link(opts),
    do: GenServer.start_link(__MODULE__, %{}, name: Keyword.get(opts, :name, __MODULE__))

  def register(id, owner, protected?, exchanges? \\ false, sheets? \\ false),
    do: GenServer.call(__MODULE__, {:register, id, owner, protected?, exchanges?, sheets?})

  def sheets?(id, owner) do
    GenServer.call(__MODULE__, {:sheets, id, owner}, 100)
  catch
    :exit, _ -> false
  end

  def exchanges(id), do: GenServer.call(__MODULE__, {:exchanges, id})
  def unregister(id, owner), do: GenServer.call(__MODULE__, {:unregister, id, owner})
  def snapshot, do: GenServer.call(__MODULE__, :snapshot)
  @impl true
  def init(state), do: {:ok, state}
  @impl true
  def handle_call({:register, id, owner, protected?, exchanges?, sheets?}, _from, state) do
    if map_size(state) < 1000 or Map.has_key?(state, id) do
      {:reply, :ok,
       Map.put(state, id, {owner, if(protected?, do: "v1", else: "legacy"), exchanges?, sheets?})}
    else
      {:reply, :unreported, state}
    end
  end

  def handle_call({:unregister, id, owner}, _from, state) do
    next =
      case state[id] do
        {^owner, _mode, _, _} -> Map.delete(state, id)
        _ -> state
      end

    {:reply, :ok, next}
  end

  def handle_call({:sheets, id, owner}, _from, state),
    do: {:reply, match?({^owner, _, _, true}, state[id]), state}

  def handle_call({:exchanges, id}, _from, state) do
    result =
      case state[id] do
        nil -> :absent
        {owner, _, flag, _} -> if Process.alive?(owner), do: flag, else: :offline
      end

    {:reply, result, state}
  end

  def handle_call(:snapshot, _from, state),
    do: {:reply, Map.new(state, fn {id, {_owner, mode, _, _}} -> {id, mode} end), state}

  @max_safe_integer 9_007_199_254_740_991
  @messages %{
    "rate_limit" => "the peer hit a rate limit",
    "context_overflow" => "the peer's context window overflowed",
    "api_error" => "the peer reported an unspecified error",
    "auto_mode_unchecked" =>
      "the peer's turn ran to its end, but auto mode could not check some of its tool calls, so those calls did not run",
    "timeout" => "the peer's turn timed out",
    "interrupted" => "the peer's turn was interrupted",
    "watchdog_interrupted" => "the peer's turn was interrupted by its inactivity watchdog",
    "permission_gate_blocked" =>
      "the peer stopped waiting to start an execution because permission dispatch remained blocked; the operator must reapply the same permission values to create a new revision before you resend",
    "stale_turn" => "the peer's local turn counter had already advanced past this message"
  }

  @doc false
  # stale_turn belongs to stale_delivery rather than turn_failure.
  def turn_failure_codes, do: Map.keys(@messages) -- ["stale_turn"]

  def admission(payload, true) do
    cond do
      Map.has_key?(payload, "notice_type") ->
        if valid_notice?(payload), do: {:ok, :notice}, else: {:error, :invalid_internal_notice}

      is_integer(payload["in_reply_to"]) and payload["in_reply_to"] in 0..@max_safe_integer ->
        {:ok, payload["in_reply_to"]}

      true ->
        {:error, :invalid_reply_basis}
    end
  end

  def admission(payload, _) do
    if Map.has_key?(payload, "notice_type"),
      do: {:error, :invalid_internal_notice},
      else: {:ok, :legacy}
  end

  defp valid_notice?(%{"error" => %{"code" => code, "message" => message} = error} = payload) do
    allowed =
      ~w(to conversation_id turn_number kind body meta owner new_conversation error notice_type)

    permitted_code =
      case payload["notice_type"] do
        "stale_delivery" -> code == "stale_turn"
        "turn_failure" -> code in turn_failure_codes()
        _ -> false
      end

    permitted_code and Enum.all?(Map.keys(payload), &(&1 in allowed)) and
      payload["new_conversation"] == false and payload["kind"] == "inform" and
      payload["meta"] == %{"done" => false, "propose_next" => ""} and
      Enum.all?(
        Map.keys(error),
        &(&1 in ~w(code message reset_delay_seconds affected_deliveries))
      ) and
      valid_affected_deliveries?(payload["notice_type"], error) and
      valid_message?(code, message, error) and
      payload["body"] == "peer error (#{code}): #{message}"
  end

  defp valid_notice?(_), do: false

  defp valid_affected_deliveries?("turn_failure", %{"affected_deliveries" => items})
       when is_list(items) and length(items) in 1..16 do
    Enum.reduce_while(items, 0, fn item, previous ->
      case item do
        %{"delivery_seq" => seq, "peer_turn_number" => turn, "batch_id" => batch}
        when is_integer(seq) and seq > previous and seq <= @max_safe_integer and
               is_integer(turn) and turn > 0 and turn <= @max_safe_integer and
               is_binary(batch) and byte_size(batch) in 1..128 ->
          if map_size(item) == 3, do: {:cont, seq}, else: {:halt, false}

        _ ->
          {:halt, false}
      end
    end) != false
  end

  defp valid_affected_deliveries?("turn_failure", error),
    do: not Map.has_key?(error, "affected_deliveries")

  defp valid_affected_deliveries?(_type, error),
    do: not Map.has_key?(error, "affected_deliveries")

  defp valid_message?("rate_limit", message, %{"reset_delay_seconds" => seconds})
       when is_integer(seconds) and seconds in 0..@max_safe_integer do
    hours = div(seconds, 3600)
    minutes = div(rem(seconds, 3600), 60)
    remainder = rem(seconds, 60)

    duration =
      if(hours > 0, do: "#{hours}h", else: "") <>
        if(minutes > 0, do: "#{minutes}m", else: "") <>
        if remainder > 0 or seconds == 0, do: "#{remainder}s", else: ""

    message == @messages["rate_limit"] <> "; Resets in " <> duration
  end

  defp valid_message?(code, message, error),
    do: not Map.has_key?(error, "reset_delay_seconds") and message == @messages[code]
end
