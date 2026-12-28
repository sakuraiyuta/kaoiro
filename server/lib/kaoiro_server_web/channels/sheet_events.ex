defmodule KaoiroServerWeb.SheetEvents do
  @moduledoc false
  require Logger
  alias KaoiroServer.{MatterFile, PanelCatalog, StateSheetRules, TransportLimits}

  # Phoenix would log the entire last message on a channel crash, including
  # private rows. Do not inspect either the failed payload or the exception.
  def protect(send_event, unavailable) do
    send_event.()
  catch
    _, _ ->
      Logger.error("state_sheets channel event failed")
      unavailable.()
  end

  def parse("read_state_sheet", params) do
    room = params["room_id"]
    id = params["request_id"]

    cond do
      Map.keys(params) -- ~w(version room_id request_id) != [] -> invalid("unknown_field")
      room != "lobby" and not MatterFile.id?(room) -> invalid("room_id")
      not MatterFile.id?(id) -> invalid("request_id")
      true -> {:ok, {:room, room}, %{"room_id" => room, "request_id" => id}}
    end
  end

  def parse("read_closed_sheet", params) do
    id = params["matter_id"]

    cond do
      Map.keys(params) -- ~w(version matter_id) != [] -> invalid("unknown_field")
      not MatterFile.id?(id) -> invalid("matter_id")
      true -> {:ok, {:closed, id}, nil}
    end
  end

  defp invalid(field), do: {:error, Map.put(error(:invalid_payload), :field, field)}
  def error(reason), do: %{version: "0", reason: Atom.to_string(reason)}

  def snapshot(%{room_id: room, target: target, rows: rows, panels: panels}) do
    %{
      "version" => "0",
      "room_id" => room,
      "target" => target,
      "rows" => Enum.map(rows, &row/1),
      "panels" => if(panels == :unavailable, do: "unavailable", else: Enum.map(panels, &panel/1))
    }
  end

  def panel_change({room, target}, row, removed) do
    %{
      "version" => "0",
      "room_id" => room,
      "target" => target,
      "row" => panel(row),
      "removed" => removed
    }
  end

  defp panel(row) do
    content = Map.fetch!(row, "panel_content")

    row
    |> Map.take(~w(agent_id revision reported_at))
    |> Map.merge(%{
      "title" => content["title"],
      "surface" => PanelCatalog.surface(content),
      "text" => PanelCatalog.text(content)
    })
  end

  def change({room, target}, row, removed) do
    %{
      "version" => "0",
      "room_id" => room,
      "target" => target,
      "row" => row(row),
      "removed" => removed
    }
  end

  defp row(row), do: Map.put(row, "text", StateSheetRules.text(row))

  def closed({:ok, view}) do
    result = snapshot(view)

    if TransportLimits.reply_frame_fits?("agents:lobby", result),
      do: {:ok, result},
      else: {:error, error(:sheet_unavailable)}
  end

  def closed({:error, reason}) when reason in [:matter_open, :unknown_matter],
    do: {:error, error(reason)}

  def closed(_), do: {:error, error(:sheet_unavailable)}
end
