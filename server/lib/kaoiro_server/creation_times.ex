defmodule KaoiroServer.CreationTimes do
  @moduledoc false

  # Older servers can delete identities without updating the time index.
  # Its absence or corruption must never discard the primary records.
  def load(table, key, records) do
    case :dets.lookup(table, key) do
      [{^key, times}] when is_map(times) ->
        for {id, ms} <- times,
            Map.has_key?(records, id),
            is_integer(ms) and ms in 0..9_007_199_254_740_991,
            into: %{},
            do: {id, ms}

      _ ->
        %{}
    end
  end
end
