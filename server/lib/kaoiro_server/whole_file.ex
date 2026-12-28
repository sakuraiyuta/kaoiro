defmodule KaoiroServer.WholeFile do
  @moduledoc false
  alias KaoiroServer.Rooms

  def replace(path, bytes, io), do: replace(path, bytes, io, fn -> :ok end)

  def replace(path, bytes, io, before_rename) do
    tmp = path <> "." <> Rooms.new_id()
    {:ok, fd} = io.(:open, [tmp, [:write, :exclusive, :raw, :binary]])

    try do
      try do
        :ok = io.(:change_mode, [tmp, 0o600])
        :ok = io.(:write, [fd, bytes])
        :ok = io.(:sync, [fd])
      after
        :ok = io.(:close, [fd])
      end

      with :ok <- before_rename.(), do: rename(io, tmp, path)
    catch
      _, _ -> {:error, :not_saved}
    end
    |> case do
      :ok ->
        :ok

      error ->
        File.rm(tmp)
        error
    end
  catch
    _, _ -> {:error, :not_saved}
  end

  # Once rename has been invoked even an exception can mean new bytes
  # reached the target. The owner must retire its view in that case.
  defp rename(io, tmp, path) do
    :ok = io.(:rename, [tmp, path])
  catch
    _, _ -> {:error, :unconfirmed}
  end
end
