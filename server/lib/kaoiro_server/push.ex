defmodule KaoiroServer.Push do
  @moduledoc false
  use GenServer
  require Logger

  @timeout 500

  alias KaoiroServer.{DetsStorePath, PushSender, PushWaits, Users}

  def child_spec(_) do
    children = [
      %{id: __MODULE__, start: {__MODULE__, :start_link, [[]]}},
      PushWaits,
      {Task.Supervisor, name: PushSender.Tasks}
    ]

    %{
      id: __MODULE__,
      start: {Supervisor, :start_link, [children, [strategy: :rest_for_one]]},
      type: :supervisor,
      restart: :temporary
    }
  end

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  def configured? do
    not Application.get_env(:kaoiro_server, :standalone, false) and
      not is_nil(Application.get_env(:kaoiro_server, :push_vapid))
  end

  def digest(endpoint), do: Base.encode16(:crypto.hash(:sha256, endpoint), case: :lower)

  def call(message) do
    if configured?() do
      GenServer.call(
        __MODULE__,
        {System.monotonic_time(:millisecond) + @timeout, message},
        @timeout
      )
    else
      {:error, :disabled}
    end
  catch
    :exit, _ -> {:error, :unavailable}
  end

  def session(message) do
    if pid = Process.whereis(__MODULE__) do
      case Process.info(pid, :message_queue_len) do
        {:message_queue_len, count} when count < 128 -> GenServer.cast(pid, message)
        _ -> :ok
      end
    end
  end

  # B selects an eligible device and controls concurrency; A rechecks the grant.
  def deliver(id, revision \\ nil) do
    with {:ok, row, header} <- call({:dispatch, id, revision}),
         true <- operator?(row.owner) do
      case PushSender.post(row.endpoint, header) do
        {:ok, status} when status in [404, 410] ->
          GenServer.cast(__MODULE__, {:gone, id, row.revision})
          {:error, :gone}

        {:ok, status} when status in 200..299 ->
          :ok

        _ ->
          Logger.warning("Web Push delivery failed")
          {:error, :delivery_failed}
      end
    else
      _ -> {:error, :ineligible}
    end
  catch
    :exit, _ -> {:error, :unavailable}
  end

  # A failed Users call can carry the complete role snapshot in its exit
  # reason. Discard it in the task itself, before any crash report.
  def lookup_role(owner) do
    task =
      Task.Supervisor.async_nolink(PushSender.Tasks, fn ->
        try do
          if operator?(owner), do: :ok, else: {:error, :forbidden}
        catch
          _, _ -> {:error, :unavailable}
        end
      end)

    case Task.yield(task, @timeout) do
      {:ok, result} ->
        result

      _ ->
        Task.shutdown(task, :brutal_kill)
        {:error, :unavailable}
    end
  catch
    :exit, _ -> {:error, :unavailable}
  end

  defp operator?(owner) do
    Enum.any?(Users.all_with_role(), &(&1.id == owner and &1.role in [:operator, :admin]))
  end

  @impl true
  def init(nil), do: {:ok, nil, {:continue, :open}}

  @impl true
  def handle_continue(:open, nil) do
    if configured?() do
      with {:ok, key} <- PushSender.load(Application.fetch_env!(:kaoiro_server, :push_vapid)),
           :ok <- open(path()) do
        {:noreply, %{key: key, tokens: %{}}}
      else
        _ -> unavailable()
      end
    else
      {:noreply, nil}
    end
  rescue
    _ -> unavailable()
  end

  defp unavailable do
    Logger.warning("Web Push storage or configuration unavailable")
    {:noreply, nil}
  end

  defp path do
    Application.get_env(
      :kaoiro_server,
      :push_subscriptions_path,
      DetsStorePath.default_path("push_subscriptions.dets")
    )
  end

  defp open(path) do
    DetsStorePath.prepare_parent!(path)

    with {:ok, table} <- :dets.open_file(__MODULE__, file: to_charlist(path)) do
      case File.chmod(path, 0o600) do
        :ok ->
          :ok

        {:error, reason} ->
          :dets.close(table)
          {:error, reason}
      end
    end
  end

  @impl true
  def format_status(status) do
    Map.merge(status, %{state: :redacted, message: :redacted, log: [], reason: :redacted})
  end

  @impl true
  def handle_call({deadline, message}, _from, state) do
    if state && deadline > System.monotonic_time(:millisecond) do
      {reply, next} = handle_request(message, state, System.system_time(:second))
      {:reply, reply, next}
    else
      {:reply, {:error, :unavailable}, state}
    end
  end

  defp handle_request({:status, id, session}, state, now) do
    row = active(state, id, now)
    expires = if owned?(row, session), do: row.expires
    {{:ok, %{public_key: state.key.public, expires_at: expires}}, state}
  end

  defp handle_request(:devices, state, now) do
    devices =
      for {id, row} <- rows(),
          active?(state, row, now),
          into: %{},
          do: {id, Map.take(row, [:revision, :turn_ends, :excluded])}

    {{:ok, devices}, state}
  end

  defp handle_request({:device, id, session}, state, now) do
    row = active(state, id, now)

    reply =
      if owned?(row, session),
        do: {:ok, Map.take(row, [:turn_ends, :excluded, :language])},
        else: {:error, :forbidden}

    {reply, state}
  end

  defp handle_request({:lookup, id, wait_id, origin}, state, now) do
    case active(state, id, now) do
      %{lease: {:web, ^origin, _}, wait_id: ^wait_id} = row ->
        {{:ok, Map.take(row, [:owner, :language, :turn_ends, :excluded])}, state}

      _ ->
        {{:error, :unauthorized}, state}
    end
  end

  defp handle_request({:put, row}, state, now) do
    id = digest(row.endpoint)

    rows =
      Enum.flat_map(rows(), fn {key, existing} ->
        cond do
          not active?(state, existing, now) ->
            :ok = :dets.delete(__MODULE__, key)
            []

          key == id ->
            []

          true ->
            [existing]
        end
      end)

    result =
      cond do
        row.expires <= now and match?({:web, _, _}, row.lease) ->
          {:error, :expired}

        row.expires <= now or length(rows) >= 100 or
            Enum.count(rows, &(&1.owner == row.owner)) >= 10 ->
          {:error, :limit}

        true ->
          row = Map.merge(row, %{revision: :crypto.strong_rand_bytes(16), key_id: state.key.id})
          store(id, row)
      end

    {result, state}
  end

  defp handle_request({:delete, id, session}, state, now) do
    result =
      if removable?(active(state, id, now), session),
        do: save(:dets.delete(__MODULE__, id)),
        else: :ok

    {result, state}
  end

  defp handle_request({:dispatch, id, revision}, state, now) do
    with %{} = row <- active(state, id, now),
         true <- is_nil(revision) or row.revision == revision,
         {:ok, origin} <- PushSender.origin(row.endpoint) do
      {header, tokens} = PushSender.authorization(state.key, state.tokens, origin, now)
      {{:ok, row, header}, %{state | tokens: tokens}}
    else
      _ -> {{:error, :ineligible}, state}
    end
  end

  defp store(id, %{lease: {:web, _, _} = lease, owner: owner} = row) do
    # An acknowledged write can lose its response. Keep the previous
    # lookup key usable on renewal, independently of in-flight sends.
    wait_id =
      case :dets.lookup(__MODULE__, id) do
        [{_, %{owner: ^owner, lease: ^lease, wait_id: previous}}] -> previous
        [] -> :crypto.strong_rand_bytes(16)
        [{_, _}] -> :crypto.strong_rand_bytes(16)
      end

    web = Map.merge(row, %{key_id: {:web, row.key_id}, wait_id: wait_id})
    with :ok <- store_row(id, web), do: {:ok, {id, wait_id}}
  end

  defp store(id, row), do: store_row(id, row)
  defp store_row(id, row), do: save(:dets.insert(__MODULE__, {id, row}))

  defp removable?(%{owner: owner, lease: {:web, origin, _}}, %{
         owner: owner,
         lease: {:web, origin, _}
       }),
       do: true

  defp removable?(row, session), do: owned?(row, session)

  @impl true
  def handle_cast(_, nil), do: {:noreply, nil}

  def handle_cast({:logout, lease}, state) do
    for {id, %{lease: ^lease}} <- rows(), do: :ok = :dets.delete(__MODULE__, id)
    save(:ok)
    {:noreply, state}
  end

  def handle_cast({:refresh, lease, expires}, state) do
    now = System.system_time(:second)

    renewed =
      for {id, %{lease: ^lease} = row} <- rows(),
          active?(state, row, now) and expires > row.expires,
          do: {id, %{row | expires: expires}}

    for {id, row} <- renewed, do: :ok = :dets.insert(__MODULE__, {id, row})
    if renewed != [], do: save(:ok)
    {:noreply, state}
  end

  def handle_cast({:gone, id, revision}, state) do
    now = System.system_time(:second)

    if match?(%{revision: ^revision}, active(state, id, now)),
      do: save(:dets.delete(__MODULE__, id))

    {:noreply, state}
  end

  defp active(state, id, now) do
    case :dets.lookup(__MODULE__, id) do
      [{_, row}] -> if active?(state, row, now), do: row
      [] -> nil
      {:error, _} -> exit(:push_storage_error)
    end
  end

  defp active?(state, %{lease: {:web, origin, iat}} = row, now) do
    row.expires > now and row.key_id == {:web, state.key.id} and
      KaoiroServer.DeviceAccessToken.current_issue?(iat) and
      origin in Application.get_env(:kaoiro_server, :trusted_web_origins, [])
  end

  defp active?(state, row, now), do: row.expires > now and row.key_id == state.key.id

  defp owned?(row, session),
    do: not is_nil(row) and row.owner == session.owner and row.lease == session.lease

  defp rows do
    case :dets.match_object(__MODULE__, :_) do
      {:error, _} -> exit(:push_storage_error)
      rows -> rows
    end
  end

  defp save(:ok) do
    case :dets.sync(__MODULE__) do
      :ok -> :ok
      {:error, _} -> exit(:push_storage_error)
    end
  end

  defp save({:error, _}), do: exit(:push_storage_error)
end
