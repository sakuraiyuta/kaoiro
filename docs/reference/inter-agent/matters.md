---
title: Room matters
description: Operator requests, snapshots, history and recovery for room matters.
status: accepted
last_updated: 2027-01-02
---

# Room matters

A matter records a period of work in a [room](rooms.md). Operators and
admins can open one, edit its title or goal, and close it by hand. A room
can work without a matter. Opening and closing leave membership, routing,
sessions and permissions alone. No move, reset, rename or deletion closes
a matter. It keeps its original room ID and label even after deletion.
[Operator questions](operator-questions.md#matter) keep the ID and title of
the matter that was open when they were asked. Closing it leaves them open.

## What agents can read

An agent can read the title and goal of the open matter in its own room,
the lobby included, with [`sheet_target`](state-sheets.md#reading-the-matter).
It gets them only when it asks. It cannot read closed matters or other
rooms, and it cannot change a matter. Write no secrets in a title or goal.

- Text that an agent has read stays in its session history and goes to its
  model provider. Editing or closing the matter does not take it back.
- An agent that moves can talk about the old matter in its new room. If a
  move finishes between the last room check and the read that follows, the
  reply can still hold the text of the room that the agent just left. An
  edit or close right after that read does not change the reply either.
- The agent gets no notice when a matter is opened, edited or closed. The
  [notice of a move](rooms.md#notices) does not include the matter
  of the new room. The agent has to read again.
- While the rooms file cannot be read at startup, all agents count as
  members of the lobby and can read its matter.

## Lobby protocol

Check the `agents:lobby` join reply for `matters: "v1"`. Without it, omit
these requests. Viewers get neither this capability nor snapshots. The
bundled dashboard has no control for matters. It reads the snapshot only to
title its [state sheet](../ui/design.md#state-sheet).

Send a map containing `version: "0"` and only the fields below. The server
checks the current role before validating fields. It warns and continues
on missing or mismatched versions. A non-map receives `missing_agent_id`
before dispatch. The usual channel error reply carries a `reason`.

| Request | Required | Optional | Success |
|---|---|---|---|
| `open_matter` | `room_id`, `title` | `goal` | `{matter: row}` |
| `update_matter` | `matter_id` and at least one change | `title`, `goal` | `{matter: row}` |
| `close_matter` | `matter_id` | None | `{matter: row}` |
| `list_matters` | None | `room_id`, `after` | `{matters: [row], next: id or null}` |

Each row has seven fields. Byte limits count UTF-8.

- `id` is a lowercase UUIDv4. Use it as `matter_id` or `after`.
- `room_id` is an exact nonempty ID of up to 128 bytes, including `lobby`.
  Open observes the room once before queueing, using the rooms snapshot
  (including its fallback lobby). A rename or deletion after that read
  cannot invalidate the open. Other operations need no live room.
- `room_name` is the name observed then, or null when unnamed or outside
  the title limits.
- `title` is trimmed, then limited to 1–64 graphemes and 256 bytes.
  A supplied title with only
  [invisible characters](operator-questions.md#invisible-text) counts as
  empty. Stored titles and copied room names are not checked for this.
  Single-line text and IDs exclude C0 controls and DEL.
- `goal` is Markdown or null. Normalize CRLF and CR to LF, reject C0
  except LF and tab, reject DEL, trim and limit to 4,096 bytes.
  Null or blank clears it. Omission on open means null. An edit preserves
  every omitted field.
- `opened_at` and `closed_at` use UTC ISO 8601 with six fractional digits
  and Z. A null `closed_at` denotes an open matter. Wall time can go back.

Only one matter can be open per room. At most 200 can be open, including
those whose rooms have gone. A closed row is read-only. Closing it again
returns that row. A repeated close or unchanged edit causes no save or push.
There is no reopen, deletion, automatic expiry or pruning.

### State and history

The owner sends `matters_snapshot` after subscription, on startup and after
a visible change. Replace the entire open view with `{version: "0", matters:
[row]}`. An empty list means no open matters. On `{version: "0", unavailable:
true}` discard the view and show unavailable. This supplementary push is
outside the three initial snapshot frames. Delivery is best effort, ordered
from one owner to one subscribed channel on this server. A replacement
owner starts a new sequence. On rejoin clear the old view. Until a snapshot
arrives, show unknown and offer refresh by rejoining. Only snapshots
establish availability. Never replace a newer push with a late reply.

`list_matters` returns only closed rows in reverse close order, optionally
filtered by room ID. Take up to 100 at a time. If more matches remain,
`next` is the last returned ID. Supply it as `after` with the same filter.
Stop on null. Later closes go ahead of the cursor. A fixed-filter walk sees
its initial history once across ordinary saves and restarts, independent of
timestamps. Restart the walk after restoring a backup.

### Errors and uncertain outcomes

- `forbidden` denies access. `invalid_payload` covers extra keys, malformed
  or missing matter IDs, invalid cursors and edits without changes.
  An unknown ID or a cursor outside the selected history gives
  `unknown_matter`.
- `missing_room_id` covers a missing required ID or a supplied empty or
  non-string ID. An out-of-bounds ID or absent room on open gives
  `unknown_room`. A failed room read gives `rooms_unavailable`.
- `invalid_title` includes a missing title on open. A bad goal gives
  `invalid_goal` or `goal_too_large`. Editing a closed row gives
  `matter_closed`. Duplicate open gives `matter_already_open` before the
  global cap check (`too_many_open_matters`).
- `matter_not_saved` means the change failed before replacement. The
  previous state stands. A later explicit request can try again.
- `matters_unavailable` can mean a failed load, a retired owner or a read
  waiting over 500 ms behind a save. A read timeout does not disable the
  owner.
- On `matter_change_unconfirmed`, a timeout or lost reply, rejoin and
  inspect open and closed rows. Never replay automatically. A call can
  commit after the five-second write wait, even after a refresh. Opening
  again after an intervening close can create another row. Repeating an
  edit can overwrite a newer one. Only close by the same ID is safe to
  repeat. There is no request ledger or conflict check.

## Storage and recovery

Use a private local state directory, one server and one writer. Keep
`KAOIRO_MATTERS_PATH` on the persistent volume. The temporary fallback
cannot protect against container replacement. The file contains
`{"format":1,"matters":[...]}` with open rows followed by closed rows.
Keep space for the old and new copies and sufficient memory. Reads at
startup and saves scale with total history. Reassess capacity before
substantially exceeding 10,000 rows. There is no hard history cutoff.

The owner reads once at startup. Only an absent file in the prepared
directory starts empty. Check the startup log for `matters: absent` or
`matters: loaded` with open and closed counts. A missing mount or file
can look like first use. A link, unreadable file, unknown format, bad
shape, oversized fields, invalid matter ID, empty room ID, duplicate matter
ID, duplicate open room or excessive open count disables this feature.
Loading preserves existing text and timestamps without renormalizing or
parsing dates. Valid-looking corruption can go undetected.

Each save writes a new private sibling, syncs and closes it, then replaces
the target. Success survives ordinary restarts on the same intact volume.
Power loss and device failure are outside this guarantee. An uncertain
replacement disables both reads and writes. State sheets depend on
matter history and become unavailable too. Restore both stores together
as described in [state sheet recovery](../../operations/server-update-and-rollback.md#state-sheet-recovery).
No request or timer retries loading. Any fresh owner, including a supervised
replacement, reads disk again.

1. Stop the server before moving or changing files. Verify the volume and
   path. Preserve the original privately. A leftover staging file is never
   a backup.
2. Correct access or space problems. Use the actual file if readable. If
   invalid, restore a known good copy while stopped. Later changes can be
   lost. Starting empty requires an explicit decision after preservation.
3. Restart, check the loaded counts and inspect the open view and closed
   history, especially after an uncertain save. Investigate unexpected
   absence or mismatches before writing.

See [server update and rollback](../../operations/server-update-and-rollback.md)
for first deployment and downgrades, and [ADR-0090](../../adr/0090-room-matters.md)
for the storage decision.
