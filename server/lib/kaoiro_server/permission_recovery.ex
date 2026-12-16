defmodule KaoiroServer.PermissionRecovery do
  @moduledoc """
  Pure rules for a Codex or Grok agent that cannot run its next instruction
  until the operator applies the permission settings again (issue #1657).

  `AgentStates` keeps one record per report of such a block and drops it when
  the report stops being current. The record outlives the report's envelope: a
  rejection replaces that envelope with one that names no engine, capability or
  gate. Its `ref` stands for exactly that report, and its values never change
  under one `ref`, so comparing the `ref` also confirms the launch limits.

  See docs/reference/protocol/permission-requests.md.
  """

  @named_keys ~w(engine session_capabilities permission_gate permission_control)
  @max_safe_integer 9_007_199_254_740_991
  @sandbox_values ~w(read-only workspace-write danger-full-access)
  @approval_values ~w(untrusted on-request local never)
  @observed_approval_values ["on-failure" | @approval_values]
  @enforcement_values ~w(os mode advisory)
  @failed_reasons ~w(observation_unavailable policy_mismatch approval_policy_mismatch)
  @gate_reasons ~w(awaiting_server_next observation_unavailable)
  @gate_steps ~w(inspect spawn initialize load readiness loading_exit deadline
                 next_over_ceiling)

  @admission_ms 5_000
  @question_ms 1_000

  @doc """
  Whether the wrapper's own `ext` has any key that speaks about the block,
  whatever its value. Ask before any normalization: it can drop one.
  """
  def named?(%{"ext" => ext}) when is_map(ext), do: Enum.any?(@named_keys, &Map.has_key?(ext, &1))
  def named?(_envelope), do: false

  @doc """
  The record for a report whose own `ext` says that the agent is blocked and
  that the operator can choose again, or `nil`. Accepts any wrapper input.
  """
  def from_report(
        %{
          "engine" => engine,
          "session_capabilities" =>
            %{
              "supports_attachments" => attachments,
              "supports_user_input_dialog" => dialog,
              "supports_permission_switch" => true
            } = capabilities
        } = ext
      )
      when is_boolean(attachments) and is_boolean(dialog) do
    if blocked?(engine, ext) do
      %{
        ref: make_ref(),
        engine: engine,
        switch_axes: Map.fetch(capabilities, "permission_switch_axes"),
        gate: if(engine == "grok", do: ext["permission_gate"])
      }
    end
  end

  def from_report(_ext), do: nil

  # The same conditions as the dashboard's two recovery docks, so a listed
  # agent has one (`permissionControlFrom`, `permissionGateFrom`).
  defp blocked?("codex", %{"permission_control" => %{} = control}), do: control_blocks?(control)
  defp blocked?("grok", %{"permission_gate" => %{} = gate}), do: gate_blocks?(gate)
  defp blocked?(_engine, _ext), do: false

  defp gate_blocks?(gate) do
    gate["status"] == "blocked" and gate["reason"] in @gate_reasons and
      revision?(gate["revision"]) and is_binary(gate["since"]) and
      optional?(gate, "step", &(&1 in @gate_steps))
  end

  defp control_blocks?(control) do
    revision?(control["revision"]) and configuration?(control["requested"]) and
      constraints?(control["constraints"]) and not Map.has_key?(control, "rolled_back_to") and
      status_blocks?(control["status"], control)
  end

  defp status_blocks?("unknown", control) do
    submitted = control["submitted"]

    nonempty?(control["reason"]) and not Map.has_key?(control, "effective") and
      submission?(submitted) and submitted["revision"] == control["revision"] and
      axes(submitted["requested"]) == axes(control["requested"])
  end

  defp status_blocks?("failed", control) do
    control["reason"] in @failed_reasons and optional?(control, "submitted", &submission?/1) and
      optional?(control, "effective", &observation?/1)
  end

  defp status_blocks?(_status, _control), do: false

  defp constraints?(%{"approval" => approval, "enforcement" => enforcement}),
    do: approval in @observed_approval_values and enforcement in @enforcement_values

  defp constraints?(_value), do: false

  defp configuration?(%{"sandbox" => sandbox, "network_access" => network} = value) do
    sandbox in @sandbox_values and is_boolean(network) and
      optional?(value, "approval", &(&1 in @approval_values))
  end

  defp configuration?(_value), do: false

  defp submission?(%{"revision" => revision, "requested" => requested, "execution_id" => id}),
    do: revision?(revision) and configuration?(requested) and nonempty?(id)

  defp submission?(_value), do: false

  defp observation?(
         %{
           "session_id" => session_id,
           "network_access" => network,
           "permission" => %{"sandbox" => sandbox, "approval" => approval} = permission
         } = value
       ) do
    submission?(value) and nonempty?(session_id) and is_boolean(network) and
      optional?(value, "turn_id", &nonempty?/1) and sandbox in @sandbox_values and
      approval in @observed_approval_values and
      optional?(permission, "enforcement", &(&1 in @enforcement_values))
  end

  defp observation?(_value), do: false

  defp axes(configuration), do: Map.take(configuration, ~w(sandbox network_access approval))
  defp revision?(value), do: is_integer(value) and value in 0..@max_safe_integer
  defp nonempty?(value), do: is_binary(value) and value != ""

  # Only an omitted key is absent; null is a value of the wrong type.
  defp optional?(map, key, valid?) do
    case Map.fetch(map, key) do
      {:ok, value} -> valid?.(value)
      :error -> true
    end
  end

  @doc """
  The operator's list row: closed values only, without the `ref`.
  `switch_axes` is absent if it was not advertised, null if it was not a map,
  and otherwise has the well-formed axes.
  """
  def row(%{engine: engine, switch_axes: switch_axes, gate: gate}) do
    row = %{"kind" => "permission_recovery", "engine" => engine}

    row =
      case switch_axes do
        {:ok, %{} = axes} -> Map.put(row, "switch_axes", closed_axes(axes))
        {:ok, _malformed} -> Map.put(row, "switch_axes", nil)
        :error -> row
      end

    if gate, do: Map.put(row, "gate", Map.take(gate, ~w(reason revision step))), else: row
  end

  defp closed_axes(axes) do
    for {axis, %{"max" => max} = spec} <- Map.take(axes, ~w(sandbox network_access approval)),
        closed = closed_axis(axis, max, spec),
        into: %{},
        do: {axis, closed}
  end

  defp closed_axis("sandbox", max, _spec) when max in @sandbox_values, do: %{"max" => max}
  defp closed_axis("network_access", max, _spec) when is_boolean(max), do: %{"max" => max}

  defp closed_axis("approval", max, spec) when max in @approval_values do
    case Map.fetch(spec, "values") do
      :error ->
        %{"max" => max}

      {:ok, values} when is_list(values) ->
        if values == Enum.uniq(values) and max in values and
             Enum.all?(values, &(&1 in @approval_values)),
           do: %{"max" => max, "values" => values}

      {:ok, _malformed} ->
        nil
    end
  end

  defp closed_axis(_axis, _max, _spec), do: nil

  @doc """
  A private copy of `envelope` for the checks of `set_permission`, with the
  record's engine and switch capability and nothing else. Never store, publish
  or ingest it. A null or malformed axes value stays what it was.
  """
  def fill(envelope, %{engine: engine, switch_axes: switch_axes}) do
    capabilities =
      case switch_axes do
        {:ok, axes} -> %{"permission_switch_axes" => axes}
        :error -> %{}
      end
      |> Map.put("supports_permission_switch", true)

    ext = if is_map(envelope["ext"]), do: envelope["ext"], else: %{}

    Map.put(
      envelope,
      "ext",
      Map.merge(ext, %{"engine" => engine, "session_capabilities" => capabilities})
    )
  end

  @doc "When a recovery request received now stops being admissible (monotonic ms)."
  def deadline(now \\ &monotonic_ms/0), do: now.() + @admission_ms

  @doc """
  The final check of a recovery request, run where the request is submitted.
  `current?` asks, for at most the given time, whether the block is still the
  one the request was checked against. A request that outlived its deadline may
  have no caller left, so it is refused whatever the answer is.
  """
  def admitted?(deadline, current?, now \\ &monotonic_ms/0) do
    left = deadline - now.()
    left > 0 and current?.(min(left, @question_ms)) == true and now.() < deadline
  end

  defp monotonic_ms, do: System.monotonic_time(:millisecond)
end
