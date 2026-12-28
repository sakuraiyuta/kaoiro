defmodule KaoiroServer.StateSheetSupervisor do
  @moduledoc "Exhaustion takes only sheets offline until the server restarts."
  use Supervisor, restart: :temporary

  def start_link(opts) do
    Supervisor.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  @impl true
  def init(opts) do
    child = {KaoiroServer.StateSheets, Keyword.get(opts, :owner, [])}
    Supervisor.init([child], strategy: :one_for_one)
  end
end
