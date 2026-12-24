defmodule KaoiroServer.LaunchTicket do
  @moduledoc """
  Single-use dashboard entry for the standalone server (ADR-0085).

  The launcher can connect only from inside the server container.
  The listener owns one volatile ETS row. A new issue replaces it and
  losing the listener invalidates it, including on a release restart.
  """

  alias KaoiroServer.Auth

  @directory "/var/lib/kaoiro/standalone"
  @timeout 5_000
  @lifetime 180_000

  def enabled?, do: Application.get_env(:kaoiro_server, :standalone) == true

  def child_spec(opts) do
    %{id: __MODULE__, start: {__MODULE__, :start_link, [opts]}}
  end

  def start_link(opts) do
    if enabled?() do
      :proc_lib.start_link(__MODULE__, :init, [opts])
    else
      :ignore
    end
  end

  @doc false
  def init(opts) do
    directory = Keyword.get(opts, :directory, @directory)

    unless Auth.standalone_admin() do
      raise "standalone requires exactly one admin client token"
    end

    # Only the server entry point provisions this private directory.
    with {:ok, %{type: :directory, mode: mode}} <- File.lstat(directory),
         0o700 <- Bitwise.band(mode, 0o777),
         :ok <- clear_socket(Path.join(directory, "launch.sock")),
         {:ok, listener} <-
           :gen_tcp.listen(0, [:binary, ip: address(directory), active: false]) do
      :ets.new(__MODULE__, [:named_table, :public, :set])
      :proc_lib.init_ack({:ok, self()})
      accept(listener)
    else
      _ -> raise "cannot open private standalone launch socket"
    end
  end

  defp address(directory) do
    {:local, String.to_charlist(Path.join(directory, "launch.sock"))}
  end

  defp clear_socket(path) do
    case File.lstat(path) do
      {:error, :enoent} -> :ok
      {:ok, %{mode: m}} when Bitwise.band(m, 0o170000) == 0o140000 -> File.rm(path)
      _ -> :error
    end
  end

  defp accept(listener) do
    case :gen_tcp.accept(listener) do
      {:ok, socket} ->
        code = Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)
        deadline = System.monotonic_time(:millisecond) + @lifetime
        :ets.insert(__MODULE__, {:pending, :crypto.hash(:sha256, code), deadline})
        # A disconnected launcher can request a replacement.
        _ = :gen_tcp.send(socket, code)
        :gen_tcp.close(socket)
        accept(listener)

      {:error, :closed} ->
        :ok

      {:error, _} ->
        receive do
        after
          100 -> accept(listener)
        end
    end
  end

  @doc "Release eval entry. Only the fresh code goes to the launcher's pipe."
  def print!(directory \\ @directory) do
    with true <- enabled?(),
         {:ok, socket} <-
           :gen_tcp.connect(address(directory), 0, [:binary, active: false], @timeout) do
      try do
        case :gen_tcp.recv(socket, 43, @timeout) do
          {:ok, code} -> IO.puts(code)
          _ -> raise "cannot receive standalone launch ticket"
        end
      after
        :gen_tcp.close(socket)
      end
    else
      _ -> raise "standalone launch unavailable"
    end
  end

  @doc "Atomically remove only a matching, unexpired ticket."
  def consume(code) when is_binary(code) and byte_size(code) == 43 do
    digest = :crypto.hash(:sha256, code)
    now = System.monotonic_time(:millisecond)
    match = {{:pending, digest, :"$1"}, [{:>, :"$1", now}], [true]}
    enabled?() and :ets.select_delete(__MODULE__, [match]) == 1
  rescue
    # The owner may have exited between receiving a URL and redeeming it.
    ArgumentError -> false
  end

  def consume(_), do: false
end
