defmodule KaoiroServer.AntigravityPermissionRefusalTest do
  @moduledoc false
  # Antigravity's report for a selection it cannot run (issue #1461), fed to
  # the real State transitions. The wrapper tests assert that the host emits
  # exactly these fixture objects.
  use ExUnit.Case, async: true

  alias KaoiroServer.PermissionSettings.State

  @fixture Path.expand(
             "../../../protocol/fixtures/antigravity-permission-refusal.json",
             __DIR__
           )
  @engine "antigravity"
  @actor %{kind: "user", id: "operator"}
  @at "2026-12-08T00:00:00Z"
  @constraints %{"approval" => "on-request", "enforcement" => "advisory"}

  defp fixture, do: @fixture |> File.read!() |> Jason.decode!()

  defp pair(wire) do
    %{
      sandbox: wire["sandbox"],
      network_access: wire["network_access"],
      approval: wire["approval"]
    }
  end

  defp observe(entry, report) do
    State.observe(entry, @engine, State.sanitize_control(report), entry.control.revision)
  end

  # The launch cell A applying at revision 0, then B and C submitted.
  defp submitted_b_and_c(fixture) do
    launch = fixture["selections"]["launch"]

    applying = %{
      "revision" => 0,
      "requested" => launch,
      "status" => "applying",
      "constraints" => @constraints,
      "submitted" => %{"revision" => 0, "requested" => launch, "execution_id" => "t0"}
    }

    {:ok, entry} = State.observe(nil, @engine, State.sanitize_control(applying), 0)

    {:ok, 1, entry} =
      State.submit(entry, 0, @engine, pair(fixture["selections"]["b"]), @actor, @at)

    {:ok, 2, entry} =
      State.submit(entry, 1, @engine, pair(fixture["selections"]["c"]), @actor, @at)

    entry
  end

  test "the uniform report for C fails C and keeps C as next" do
    fixture = fixture()
    entry = submitted_b_and_c(fixture)

    assert {:ok, entry} = observe(entry, fixture["uniform"])
    assert entry.control.revision == 2
    assert entry.control.status == :failed
    assert entry.control.reason == "unsupported_permission_pair"
    assert entry.control.rolled_back_to == nil
    assert entry.next == %{revision: 2, requested: pair(fixture["selections"]["c"])}
  end

  test "the rejoin view after the uniform report carries the failure and C as next" do
    fixture = fixture()
    {:ok, entry} = observe(submitted_b_and_c(fixture), fixture["uniform"])
    {control, next} = State.sync_view(entry)

    assert control["status"] == "failed"
    assert control["reason"] == "unsupported_permission_pair"
    refute Map.has_key?(control, "rolled_back_to")
    assert next == %{revision: 2, requested: pair(fixture["selections"]["c"])}
  end

  test "a delayed uniform report for B, after C was submitted, is stale" do
    fixture = fixture()
    b = fixture["selections"]["b"]

    report_b =
      fixture["uniform"]
      |> Map.merge(%{"revision" => 1, "requested" => b})
      |> Map.put("submitted", %{"revision" => 1, "requested" => b, "execution_id" => "t1"})

    entry = submitted_b_and_c(fixture)
    assert observe(entry, report_b) == :no_change
    {:ok, reported} = observe(entry, fixture["uniform"])
    assert observe(reported, report_b) == :no_change
    assert reported.next == %{revision: 2, requested: pair(fixture["selections"]["c"])}
  end

  test "the revision-0 launch report seeds next to the launch pair, and keeps a seed" do
    fixture = fixture()
    launch = fixture["launch"]
    c = pair(fixture["selections"]["c"])

    assert {:ok, seeded} = State.observe(nil, @engine, State.sanitize_control(launch), 0)
    assert seeded.control.status == :failed
    assert seeded.next == %{revision: 0, requested: c}

    baseline = %{
      "revision" => 0,
      "requested" => fixture["selections"]["c"],
      "status" => "pending",
      "constraints" => launch["constraints"]
    }

    {:ok, entry} = State.observe(nil, @engine, State.sanitize_control(baseline), 0)
    assert {:ok, entry} = observe(entry, launch)
    assert entry.control.status == :failed
    assert entry.control.rolled_back_to == nil
    assert entry.next == %{revision: 0, requested: c}
  end

  test "from an unknown revision-0 control, the wrapper's report for that next fails it and keeps it as next" do
    fixture = fixture()
    b = fixture["selections"]["b"]

    unknown = %{
      "revision" => 0,
      "requested" => b,
      "status" => "unknown",
      "constraints" => @constraints,
      "submitted" => %{"revision" => 0, "requested" => b, "execution_id" => "t0"}
    }

    report = %{
      "revision" => 0,
      "requested" => b,
      "status" => "failed",
      "constraints" => @constraints,
      "submitted" => %{"revision" => 0, "requested" => b, "execution_id" => "t1"},
      "reason" => "unsupported_permission_pair"
    }

    {:ok, entry} = State.observe(nil, @engine, State.sanitize_control(unknown), 0)
    assert entry.control.status == :unknown
    assert {:ok, entry} = observe(entry, report)
    assert entry.control.status == :failed
    assert entry.control.reason == "unsupported_permission_pair"
    assert entry.control.rolled_back_to == nil
    assert entry.next == %{revision: 0, requested: pair(b)}
  end

  describe "a selection whose server pair has no approval" do
    # The server merges a selection into its previous next, so a pair lacks
    # approval only when that next did; the wrapper reports it as pushed.
    defp submitted_without_approval do
      launch = %{"sandbox" => "workspace-write", "network_access" => false}

      applying = %{
        "revision" => 0,
        "requested" => launch,
        "status" => "applying",
        "constraints" => @constraints,
        "submitted" => %{"revision" => 0, "requested" => launch, "execution_id" => "t0"}
      }

      {:ok, entry} = State.observe(nil, @engine, State.sanitize_control(applying), 0)

      {:ok, 1, entry} =
        State.submit(
          entry,
          0,
          @engine,
          %{sandbox: "read-only", network_access: false},
          @actor,
          @at
        )

      entry
    end

    defp report(status, requested) do
      %{
        "revision" => 1,
        "requested" => requested,
        "status" => status,
        "constraints" => @constraints,
        "submitted" => %{"revision" => 1, "requested" => requested, "execution_id" => "t1"}
      }
    end

    test "the wrapper's report with the pair as pushed keeps it in flight" do
      entry = submitted_without_approval()
      assert entry.next.requested == %{sandbox: "read-only", network_access: false}
      pushed = %{"sandbox" => "read-only", "network_access" => false}
      assert {:ok, entry} = observe(entry, report("applying", pushed))
      assert entry.control.status == :applying
    end

    test "negative control: a report that fills approval in is a policy mismatch" do
      filled = %{"sandbox" => "read-only", "network_access" => false, "approval" => "on-request"}
      assert {:ok, entry} = observe(submitted_without_approval(), report("applying", filled))
      assert entry.control.status == :failed
      assert entry.control.reason == "policy_mismatch"
    end
  end

  test "negative control: the same report with rolled_back_to falls back to C's prior next" do
    fixture = fixture()
    entry = submitted_b_and_c(fixture)

    assert {:ok, entry} = observe(entry, fixture["uniform_with_rolled_back_to"])
    assert entry.control.status == :failed
    assert entry.next == %{revision: 1, requested: pair(fixture["selections"]["b"])}
    assert entry.control.rolled_back_to == pair(fixture["selections"]["b"])
  end
end
