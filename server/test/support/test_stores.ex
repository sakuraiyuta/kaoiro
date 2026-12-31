defmodule KaoiroServer.TestStores do
  @moduledoc """
  Resets the process-global stores that channel tests share, between tests.
  Test-only: `test/support` is compiled in `:test` alone.

  Memory-only stores are reset by restart, which drops every entry. The
  DETS-backed stores keep their rows across a restart, because `init/1`
  reloads the file, so their rows are deleted from the file while the store
  is down. The store is stopped before its rows are deleted: a running store
  that holds rows in memory would write them back on its next append.

  `memory_stores/0` lists every memory-only stateful singleton under
  `KaoiroServer.Supervisor` (none reads another store at start).
  `dets_singletons/0` is the ordered list of every DETS-backed store the reset
  covers. The order is part of the contract:

    * a store that reads another store at start comes after it
      (DeliveryPolicies and AgentStatusLines read TokenDenylist), and
    * IngressOrder comes last, after the two stores it seeds from
      (ClearWatermarks and SessionStarts).

  Call this only from a case that is `async: false`. ExUnit runs async
  modules before sync ones, so no other test reads these stores meanwhile.
  See `KaoiroServer.StoreResetCoverageGuardTest` for the coverage checks.
  """

  @memory_stores [
    KaoiroServer.AgentStates,
    KaoiroServer.AgentActivity,
    KaoiroServer.WrapperBuildInfos,
    KaoiroServer.InterAgentReplyBasis,
    KaoiroServer.TaskStates,
    KaoiroServer.HostRegistry,
    KaoiroServer.SessionResets,
    KaoiroServer.ConversationStates,
    KaoiroServer.PlannedDisconnects,
    KaoiroServer.DeviceAuth,
    KaoiroServer.LoggedOutSessions
  ]

  @dets_singletons [
    KaoiroServer.SessionPointers,
    KaoiroServer.PermissionModes,
    KaoiroServer.PermissionSettings,
    KaoiroServer.SessionLifecycleEvents,
    KaoiroServer.DeliveryStates,
    KaoiroServer.WorkStore,
    KaoiroServer.Users,
    KaoiroServer.TokenDenylist,
    KaoiroServer.DeliveryPolicies,
    KaoiroServer.AgentDirectory,
    KaoiroServer.AgentStatusLines,
    KaoiroServer.Rooms,
    KaoiroServer.ClearWatermarks,
    KaoiroServer.SessionStarts,
    KaoiroServer.IngressOrder
  ]

  @spec dets_singletons :: [module()]
  def dets_singletons, do: @dets_singletons

  @spec memory_stores :: [module()]
  def memory_stores, do: @memory_stores

  @dispatcher KaoiroServerWeb.DeliveryLossDispatcher

  @spec reset! :: :ok
  def reset! do
    reset_sheets!()
    reset_json!(KaoiroServer.Matters, :matters_path, "matters")
    # The dispatcher polls DeliveryStates every second. A poll that lands while
    # DeliveryStates is down exits the dispatcher, so it is stopped first and
    # started again after the stores are back (issue 554).
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, @dispatcher)
    Enum.each(@memory_stores, &restart!/1)
    Enum.each(@dets_singletons, &reset_dets!/1)
    {:ok, _pid} = Supervisor.restart_child(KaoiroServer.Supervisor, @dispatcher)
    # Questions read TokenDenylist at start.
    reset_json!(KaoiroServer.OperatorQuestions, :operator_questions_path, "operator_questions")
    :ok
  end

  defp reset_sheets! do
    dir = Path.dirname(Application.fetch_env!(:kaoiro_server, :rooms_path))
    "kaoiro_test_dets_" <> nonce = Path.basename(dir)
    expected = Path.join(dir, "kaoiro_test_state_sheets_#{nonce}")
    ^expected = Application.fetch_env!(:kaoiro_server, :state_sheets_path)

    branch = KaoiroServer.StateSheetSupervisor
    :ok = Supervisor.terminate_child(branch, KaoiroServer.StateSheets)
    File.rm_rf!(expected)
    {:ok, _} = Supervisor.restart_child(branch, KaoiroServer.StateSheets)
  end

  defp reset_json!(store, key, name) do
    dir = Path.dirname(Application.fetch_env!(:kaoiro_server, :rooms_path))
    "kaoiro_test_dets_" <> nonce = Path.basename(dir)
    expected = Path.join(dir, "kaoiro_test_#{name}_#{nonce}.json")
    ^expected = Application.fetch_env!(:kaoiro_server, key)

    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, store)

    case File.rm(expected) do
      :ok -> :ok
      {:error, :enoent} -> :ok
    end

    {:ok, _} = Supervisor.restart_child(KaoiroServer.Supervisor, store)
  end

  defp restart!(store) do
    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, store)
    {:ok, _pid} = Supervisor.restart_child(KaoiroServer.Supervisor, store)
    :ok
  end

  defp reset_dets!(store) do
    # `:undefined` means the table is not open, and open_file/2 would then
    # create a file named "undefined" in the working directory. Fail instead.
    path =
      case :dets.info(store, :filename) do
        :undefined -> raise "#{inspect(store)} is not open; its rows cannot be reset"
        file -> file
      end

    :ok = Supervisor.terminate_child(KaoiroServer.Supervisor, store)
    {:ok, ^store} = :dets.open_file(store, file: path)
    :ok = :dets.delete_all_objects(store)
    :ok = :dets.sync(store)
    :ok = :dets.close(store)
    {:ok, _pid} = Supervisor.restart_child(KaoiroServer.Supervisor, store)
    :ok
  end
end
