defmodule KaoiroServer.StateSheetFile do
  @moduledoc false
  alias KaoiroServer.{DetsStorePath, MatterFile, PanelCatalog, StateSheetRules, WholeFile}
  alias KaoiroServerWeb.AgentId

  def path(dir, {room, target}) do
    true = StateSheetRules.target?(target)

    if MatterFile.id?(target) do
      Path.join(dir, "m-#{target}.json")
    else
      Path.join(dir, "g-#{Base.url_encode64(room, padding: false)}.json")
    end
  end

  def path(dir, key, :report), do: path(dir, key)
  def path(dir, key, :panel), do: Path.join(dir, "p-" <> Path.basename(path(dir, key)))

  def load(path, key, io, kind) do
    dir = Path.dirname(path)

    case File.lstat(dir) do
      {:error, :enoent} ->
        DetsStorePath.prepare_parent!(dir)
        File.mkdir!(dir)
        File.chmod!(dir, 0o700)

      {:ok, %{type: :directory, mode: mode}} ->
        true = Bitwise.band(mode, 0o777) == 0o700
    end

    case File.lstat(path) do
      {:error, :enoent} ->
        {:ok, %{}}

      {:ok, %{type: :regular}} ->
        {:ok, bytes} = io.(:read_file, [path])
        {:ok, decode(Jason.decode!(bytes, strings: :copy), key, kind)}
    end
  catch
    _, _ -> {:error, :sheet_unavailable}
  end

  defp decode(
         %{"format" => 1, "room_id" => room, "target" => saved, "rows" => items} = doc,
         {room, target},
         kind
       )
       when map_size(doc) == 4 and is_list(items) and length(items) <= 128 do
    rows = Map.new(items, fn row -> {validate!(row, kind), row} end)
    true = map_size(rows) == length(items)

    cond do
      saved == target -> rows
      gap?(saved, room) and gap?(target, room) -> %{}
    end
  end

  defp gap?("none:room:" <> id, room), do: id == room
  defp gap?("none:closed:" <> id, _), do: MatterFile.id?(id)
  defp gap?(_, _), do: false

  def author?(id, name) do
    AgentId.valid?(id) and is_binary(name) and byte_size(name) in 1..256 and String.valid?(name)
  end

  defp validate!(row, kind) do
    id = Map.fetch!(row, "agent_id")
    true = AgentId.valid?(id)
    revision = Map.fetch!(row, "revision")
    true = StateSheetRules.revision?(revision) and revision > 0
    time = Map.fetch!(row, "reported_at")
    {:ok, dt, 0} = DateTime.from_iso8601(time)
    ^time = DateTime.to_iso8601(dt)

    validate_content!(row, kind)
    id
  end

  defp validate_content!(row, :panel) do
    true = map_size(row) == 5
    content = row["panel_content"]

    cond do
      row["catalog_id"] == PanelCatalog.id() -> :ok = PanelCatalog.validate(content)
      row["catalog_id"] == PanelCatalog.v2_id() -> :ok = PanelCatalog.validate_stored_v2(content)
      true -> raise ArgumentError
    end
  end

  defp validate_content!(row, :report) do
    true = author?(row["agent_id"], Map.fetch!(row, "display_name"))
    fields = Map.drop(row, ~w(agent_id display_name revision reported_at))
    true = Map.has_key?(fields, "course")
    {:ok, ^fields} = StateSheetRules.content(fields)
  end

  def save(path, {room, target}, rows, io, check) do
    items = Enum.map(Map.values(rows), &Jason.Fragment.new(Jason.encode!(&1)))
    doc = %{"format" => 1, "room_id" => room, "target" => target, "rows" => items}
    WholeFile.replace(path, Jason.encode_to_iodata!(doc), io, check)
  catch
    _, _ -> {:error, :not_saved}
  end
end
