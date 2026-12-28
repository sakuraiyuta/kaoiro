defmodule KaoiroServer.OperatorView do
  @moduledoc """
  What an agent may learn about the client its operator uses: one boolean per
  display feature (issue #2026, ADR-0088).

  It is display advice from an untrusted declaration. Never use it for
  authorization or routing, and never let it change what a tool saves.
  """

  alias KaoiroServer.{Rooms, TokenDenylist}

  @rooms_ms 200
  # `TokenDenylist.not_revoked?/1` waits this long at most.
  @denylist_ms 100

  @doc """
  Whether the last instruction recorded for `room_id` came from a client that
  declared `feature`. `room_id` is the room the caller's target was fixed for.

  `false` means "not known": nothing recorded, the caller is in another room
  now, the instructed agent was revoked or deleted, or no answer within
  `remaining_ms`.
  """
  @spec draws?(String.t(), String.t(), String.t(), integer()) :: boolean()
  def draws?(agent_id, room_id, feature, remaining_ms) do
    limit = min(@rooms_ms, remaining_ms - @denylist_ms)

    with true <- limit > 0,
         {instructed_id, features} <- Rooms.client_of(agent_id, room_id, limit),
         true <- feature in features do
      TokenDenylist.not_revoked?(instructed_id)
    else
      _ -> false
    end
  end
end
