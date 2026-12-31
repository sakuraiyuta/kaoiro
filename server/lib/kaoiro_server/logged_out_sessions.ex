defmodule KaoiroServer.LoggedOutSessions do
  @moduledoc "Keeps recently logged-out cookie login IDs in memory."
  use GenServer

  @limit 10_000

  def start_link(_opts), do: GenServer.start_link(__MODULE__, :ok, name: __MODULE__)

  @impl true
  def init(:ok) do
    :ets.new(__MODULE__, [:named_table, :public, :set, read_concurrency: true])
    {:ok, nil}
  end

  def member?(id) when is_binary(id), do: :ets.member(__MODULE__, id)
  def member?(_id), do: false

  def put(id, ends_at) when is_binary(id) and is_integer(ends_at) do
    now = System.system_time(:second)
    :ets.select_delete(__MODULE__, [{{:_, :"$1"}, [{:"=<", :"$1", now}], [true]}])
    if ends_at > now, do: :ets.insert(__MODULE__, {id, ends_at})
    trim()
  end

  def put(_id, _ends_at), do: :ok

  defp trim do
    if :ets.info(__MODULE__, :size) > @limit do
      earliest =
        :ets.foldl(
          fn {_, expiry} = row, best ->
            if best == nil or expiry < elem(best, 1), do: row, else: best
          end,
          nil,
          __MODULE__
        )

      if earliest do
        :ets.delete(__MODULE__, elem(earliest, 0))
        trim()
      else
        :ok
      end
    else
      :ok
    end
  end
end
