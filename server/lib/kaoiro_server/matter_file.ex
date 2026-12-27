defmodule KaoiroServer.MatterFile do
  @moduledoc false

  require Logger
  alias KaoiroServer.{DetsStorePath, Rooms}

  @max_open 200
  def max_open, do: @max_open

  @uuid ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/
  def id?(id), do: is_binary(id) and byte_size(id) == 36 and Regex.match?(@uuid, id)

  def load(opts) do
    path = Keyword.get(opts, :path, default_path())
    io = Keyword.get(opts, :io, &apply(:file, &1, &2))
    validate = Keyword.get(opts, :validate, &validate!/1)
    DetsStorePath.prepare_parent!(path)

    {open, closed} =
      case File.lstat(path) do
        {:error, :enoent} ->
          Logger.info("matters: absent")
          {[], []}

        {:ok, %{type: :regular}} ->
          {:ok, bytes} = io.(:read_file, [path])
          {open, closed} = validate.(Jason.decode!(bytes, strings: :copy))
          Logger.info("matters: loaded open=#{length(open)} closed=#{length(closed)}")
          {open, closed}
      end

    %{path: path, io: io, open: open, closed: closed}
  catch
    _, _ ->
      Logger.error("matters: load failed")
      :unavailable
  end

  defp default_path do
    Application.get_env(:kaoiro_server, :matters_path, DetsStorePath.default_path("matters.json"))
  end

  # Keep stored values verbatim. Only shape, transport bounds and uniqueness
  # are required to serve this file and safely write the next one.
  defp validate!(%{"format" => 1, "matters" => rows} = doc)
       when map_size(doc) == 2 and is_list(rows) do
    Enum.each(rows, fn row ->
      true = map_size(row) == 7 and id?(Map.fetch!(row, "id"))
      true = bounded?(Map.fetch!(row, "room_id"), 128) and row["room_id"] != ""
      true = nullable?(Map.fetch!(row, "room_name"), 256)
      true = bounded?(Map.fetch!(row, "title"), 256)
      true = nullable?(Map.fetch!(row, "goal"), 4096)
      true = bounded?(Map.fetch!(row, "opened_at"), 27)
      true = nullable?(Map.fetch!(row, "closed_at"), 27)
    end)

    {open, closed} = Enum.split_with(rows, &is_nil(&1["closed_at"]))
    true = length(open) <= @max_open
    true = Enum.uniq_by(open, & &1["room_id"]) == open
    true = Enum.uniq_by(rows, & &1["id"]) == rows
    {open, closed}
  end

  defp bounded?(s, limit), do: is_binary(s) and byte_size(s) <= limit
  defp nullable?(s, limit), do: is_nil(s) or bounded?(s, limit)

  def save(%{path: path, io: io, open: open, closed: closed}) do
    # Flatten each escaped row before encoding the next one. Keeping all
    # escape fragments alive together is expensive for long quoted goals.
    rows = Enum.map(open ++ closed, &(Jason.encode!(&1) |> Jason.Fragment.new()))
    bytes = Jason.encode_to_iodata!(%{"format" => 1, "matters" => rows})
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

      replace(io, tmp, path)
    catch
      _, _ -> {:error, :matter_not_saved}
    end
    |> case do
      :ok ->
        :ok

      error ->
        File.rm(tmp)
        error
    end
  catch
    _, _ -> {:error, :matter_not_saved}
  end

  # Once rename has been invoked even an exception can mean new bytes
  # reached the target. The owner must retire its view in that case.
  defp replace(io, tmp, path) do
    :ok = io.(:rename, [tmp, path])
  catch
    _, _ -> {:error, :matter_change_unconfirmed}
  end
end
