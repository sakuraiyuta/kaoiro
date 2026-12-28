defmodule KaoiroServer.StoreResetCoverageGuardTest do
  # Coverage checks for KaoiroServer.TestStores (issues 554 and 569).
  #
  # DETS coverage enumerates open DETS tables, not supervisor children: a table
  # opened by a process outside the application's supervisor is still seen,
  # and a table named differently from its owner is still seen under its own
  # name. Only tables in the test DETS directory count, so tables that a test
  # opens under its own scratch path are ignored.
  #
  # Memory-store coverage partitions all direct children of KaoiroServer.Supervisor
  # into persisted stores, memory stores, and explicit non-reset children. That
  # check only catches missing or stale direct supervisor children; it does not
  # prove a child in @non_reset_children is stateless or observe processes
  # outside KaoiroServer.Supervisor. Inspect a child's state and lifecycle before
  # placing it in @non_reset_children.
  use ExUnit.Case, async: false

  alias KaoiroServer.{PersistencePaths, StrayDetsStore, TestStores}

  # Direct KaoiroServer.Supervisor children intentionally excluded from
  # TestStores.reset!/0. Listing a child here satisfies the partition check only;
  # inspect state and lifecycle before adding a child here rather than to
  # TestStores.memory_stores/0 or dets_singletons/0.
  @non_reset_children [
    # Infrastructure supervisors (AgentAcceptance workers hold nil state and
    # AgentAcceptanceTest runs async: true against the global supervisor).
    KaoiroServerWeb.Telemetry,
    Phoenix.PubSub.Supervisor,
    KaoiroServer.AgentAcceptance.Registry,
    KaoiroServer.AgentAcceptance.Supervisor,
    # Lobby registrations belong to channel processes and expire on exit.
    KaoiroServer.ClientList.Registry,
    KaoiroServerWeb.Endpoint,
    # Ignored on ordinary test startup. Standalone tests start their own
    # supervised issuer, whose ETS table dies with the test process tree.
    KaoiroServer.LaunchTicket,
    # Push tests own an isolated store; ordinary startup leaves it closed.
    KaoiroServer.Push,
    # Stateless poller; TestStores.reset!/0 stops and restarts it around resets.
    KaoiroServerWeb.DeliveryLossDispatcher,
    # Asset caches / warm rebuild lock: FooterAssets keeps its :persistent_term
    # across restarts by design; PersonaRebuildLock runs warm: true pack
    # extraction in init/1.
    KaoiroServer.FooterAssets,
    KaoiroServer.PersonaRebuildLock,
    # Cluster discovery and filesystem / allowlist watchers (no per-test rows).
    DNSCluster,
    KaoiroServer.PersonaWatcher,
    KaoiroServer.FooterWatcher,
    KaoiroServer.OAuthAllowlistWatcher
  ]

  test "every DETS table in the test directory is listed, and every listed store runs" do
    listed = Enum.sort(TestStores.dets_singletons())

    assert {[], []} == diff(open_test_tables(), listed)

    for store <- listed do
      assert is_pid(Process.whereis(store)), "#{inspect(store)} is not running"
    end
  end

  test "every listed memory store is running and restarts on reset" do
    before_pids =
      Map.new(TestStores.memory_stores(), fn store ->
        pid = Process.whereis(store)
        assert is_pid(pid), "#{inspect(store)} is not running"
        {store, pid}
      end)

    assert :ok = TestStores.reset!()

    for {store, before_pid} <- before_pids do
      after_pid = Process.whereis(store)
      assert is_pid(after_pid), "#{inspect(store)} did not restart"
      assert after_pid != before_pid, "#{inspect(store)} kept the same pid across reset"
    end
  end

  test "every direct KaoiroServer.Supervisor child is classified in exactly one list" do
    classified = classified_children()

    assert length(classified) == length(Enum.uniq(classified)),
           "a KaoiroServer.Supervisor child is listed in more than one classification bucket"

    {unlisted, stale} = diff(supervisor_children(), classified)

    assert {[], []} == {unlisted, stale},
           """
           KaoiroServer.Supervisor child classification mismatch:
             unlisted: #{inspect(unlisted)}
             stale: #{inspect(stale)}

           Inspect each child's state and lifecycle before placing it in
           TestStores.dets_singletons/0, TestStores.memory_stores/0, or
           @non_reset_children. This guard only catches missing or stale direct
           supervisor children; it does not prove that a child in
           @non_reset_children is stateless or observe processes outside
           KaoiroServer.Supervisor.
           """
  end

  # The reset order is a contract. A store that reads another at start must be
  # reset after it, and IngressOrder after both of its seed sources. The
  # isolation fixture cannot observe the first pair, because the reset empties
  # AgentStatusLines' rows before it restarts, so this test pins the order.
  test "readers at start are reset after the stores they read" do
    order = TestStores.dets_singletons()

    assert position(order, KaoiroServer.TokenDenylist) <
             position(order, KaoiroServer.AgentStatusLines)

    assert position(order, KaoiroServer.TokenDenylist) <
             position(order, KaoiroServer.DeliveryPolicies)

    assert position(order, KaoiroServer.ClearWatermarks) <
             position(order, KaoiroServer.IngressOrder)

    assert position(order, KaoiroServer.SessionStarts) <
             position(order, KaoiroServer.IngressOrder)
  end

  test "the reset list matches the deployment manifest of persisted stores" do
    manifest =
      PersistencePaths.manifest()
      |> Enum.reject(&(&1.store == "push_subscriptions"))
      |> Enum.map(&Module.concat(KaoiroServer, Macro.camelize(&1.store)))
      |> Enum.sort()

    assert manifest == Enum.sort(persisted_stores())
  end

  test "control: a listed store that is missing from the list is reported" do
    listed = Enum.sort(TestStores.dets_singletons())

    assert {[KaoiroServer.Users], []} ==
             diff(open_test_tables(), List.delete(listed, KaoiroServer.Users))
  end

  test "control: an unlisted DETS table in the test directory is reported" do
    name = :"kaoiro_guard_stray_#{System.unique_integer([:positive])}"
    path = Path.join(test_dir(), "#{name}.dets")
    spec = %{id: name, start: {StrayDetsStore, :start_link, [{name, path}]}, restart: :temporary}
    {:ok, _pid} = Supervisor.start_child(KaoiroServer.Supervisor, spec)

    try do
      assert {[name], []} == diff(open_test_tables(), Enum.sort(TestStores.dets_singletons()))
    after
      :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, name)
      _ = File.rm(path)
    end
  end

  test "control: a memory store missing from the classified list is reported" do
    classified = classified_children()

    assert {[KaoiroServer.SessionResets], []} ==
             diff(supervisor_children(), List.delete(classified, KaoiroServer.SessionResets))
  end

  test "control: an unlisted child under KaoiroServer.Supervisor is reported" do
    name = :"kaoiro_guard_stray_child_#{System.unique_integer([:positive])}"
    spec = %{id: name, start: {Agent, :start_link, [fn -> :ok end]}, restart: :temporary}
    {:ok, _pid} = Supervisor.start_child(KaoiroServer.Supervisor, spec)

    try do
      assert {[name], []} == diff(supervisor_children(), classified_children())
    after
      :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, name)
    end
  end

  defp supervisor_children do
    for {id, _pid, _type, _mods} <- Supervisor.which_children(KaoiroServer.Supervisor), do: id
  end

  defp persisted_stores,
    do: [
      KaoiroServer.Matters,
      KaoiroServer.OperatorQuestions,
      KaoiroServer.StateSheets | TestStores.dets_singletons()
    ]

  defp classified_children do
    children =
      Enum.map(persisted_stores(), fn
        KaoiroServer.StateSheets -> KaoiroServer.StateSheetSupervisor
        store -> store
      end)

    children ++ TestStores.memory_stores() ++ @non_reset_children
  end

  defp test_dir, do: Path.dirname(Application.fetch_env!(:kaoiro_server, :delivery_states_path))

  defp open_test_tables do
    dir = test_dir()
    for table <- :dets.all(), in_dir?(table, dir), do: table
  end

  defp in_dir?(table, dir) do
    Path.dirname(to_string(:dets.info(table, :filename))) == dir
  end

  # {open but not listed, listed but not open}
  defp diff(open, listed), do: {Enum.sort(open -- listed), Enum.sort(listed -- open)}

  defp position(order, store), do: Enum.find_index(order, &(&1 == store))
end
