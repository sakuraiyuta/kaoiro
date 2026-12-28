---
title: Rooms
description: Rooms and single membership - who can message whom, how an operator manages rooms, what a move or delete closes, the notices, and how the store fails.
status: provisional
last_updated: 2026-12-29
related: [directory, conversations, messages]
---

# Rooms

A room is a group of agents. An agent is in exactly one room, and the server
accepts `send_to_agent` only between agents in the same room. Rooms keep a
message from reaching the wrong team; they are not a permission system
([enforcement boundaries](../security/enforcement-boundaries.md#rooms)). The
decision record is [ADR-0072](../../adr/0072-rooms-single-membership-send-boundary.md)
([issue #537](https://github.com/sakuraiyuta/kaoiro/issues/537), Phase 0).

## Rooms and membership

- The lobby has the fixed id `lobby`. It always exists and cannot be deleted.
  Its `name` is `null` until an operator renames it; a client shows its own
  default label for `null`.
- Every other room has a server-generated UUID as its id and a name. The name
  follows the agent display name rule (at most 64 grapheme clusters and 256
  UTF-8 bytes, no control characters, not blank). Names need not be unique;
  the id identifies a room.
- An agent with no stored membership is in the lobby. Every agent of an
  installation that has never used rooms is therefore in the lobby, and with
  no room in use the server behaves as it did before rooms. A **new** agent
  starts in the room its launch named ([the room a launch
  names](#the-room-a-launch-names)).
- Membership is keyed by `agent_id`. It survives a disconnect, a reconnect, a
  session reset, a restore under the same id, and a server restart.
  `delete_agent` removes it.
- The number of rooms and of members per room is not capped. The existing
  list limits still apply: the join snapshot of 200 agents, the 32
  directory-only entries of `list_agents`, and the 8 MB frame. Phase 0 adds no
  paging, so an agent that the dashboard does not list cannot be moved from
  it.
- Users are not members of a room. An operator's own controls reach every
  room.

## The same-room rule

The server refuses an inter-agent message whose sender and recipient are in
different rooms with `room_mismatch`. Nothing a wrapper sends (a payload or
`ext` field) takes part in the decision.

The rule is checked twice:

1. Early, in the wrapper channel, after `self_routing` and `unknown_agent` and
   before every other check. A refusal here changes nothing: no reachability
   notice is tracked, no delivery is reserved, no work operation runs, and no
   conversation or pane is touched.
2. Again inside `ConversationStates`, in the same call that records the
   message. Room changes run in that same process, so none can land between
   this check and the record.

The rule has no exception by message kind: a new or an existing conversation,
`done`, an error notice, `early` and `yield` delivery, and a message that
carries `work_id` or `work_control` are all refused. An agent that must
complete or cancel a work item across rooms cannot; the operator's
`work_control` on the dashboard channel still can.

Server-authored notices (`agent_id: "server"`) are not messages between
agents and cross rooms: a conversation closed by a move is announced to both
ends. Operator instructions, state, log and result envelopes, and history
replay are not subject to the rule.

If the server cannot read the rooms for one send (the store process did not
answer within 500 ms), that send alone is refused with `rooms_unavailable`.
The wrapper may retry it later.

### A move racing a send

The boundary is the moment the conversation records the message.

| Order | Outcome |
|---|---|
| The message is recorded, then the move runs | The message is delivered through the normal path, possibly after the move and after the close notice. The move closes the conversation. |
| The move runs, then the record | The record is refused with `room_mismatch` and the delivery reservation is released. If a `work_control` operation carried by the message was already applied, the reply is `work_applied_message_rejected` with `conversation_error: "room_mismatch"`, and the work operation stays applied. |

A message already handed to a wrapper or an engine is not recalled.

### The director-requested peer session reset

`request_peer_session_reset` ([session tools](session-tools.md)) is refused
across rooms as well, with `room_mismatch`
([issue #1078](https://github.com/sakuraiyuta/kaoiro/issues/1078)). When the
store does not answer that one read within 500 ms the reply is
`rooms_unavailable`, and the wrapper may retry it later.

Three things differ from a send.

- **The check runs after the authority check.** A requester that does not
  direct the work still gets `reset_not_authorized`, which keeps
  [ADR-0068](../../adr/0068-director-requested-peer-session-reset.md) D1's
  single word for every authority failure; a cross-room refusal says nothing
  about rooms to someone without the grant.
- **It runs once, immediately before the acceptance lock**, not twice. A send
  has a second boundary - the moment the conversation records the message -
  and a reset has no equivalent record. A move that lands between the check
  and the acquisition does not stop that reset, and the outcome cannot be
  told apart from a reset acquired just before the move.
- **A move does not revoke the grant.** The work item stays active with the
  same epoch, as [Managing rooms](#managing-rooms) already states, so holding
  a valid grant no longer implies the reset is possible. The director asks the
  operator to move one of the two.

Checking after authority has one accepted cost: when a cross-room target is
also unknown, unable to reset, or in a third party's conversation, that reason
comes back first and the room mismatch only after it is resolved. Nothing is
changed in the meantime. The gates inside the acceptance lock (state,
cooldown, pending reset) run after the room check instead, so a target that is
both busy and in another room answers `room_mismatch`.

## Managing rooms

Only an operator or admin manages rooms, through the dashboard channel
([channel events](../protocol/channels.md)). The role is checked at the
channel entry.

- **Create, rename.** They do not change who shares a room.
- **Move** one agent to a room. A move to the room the agent is already in
  changes nothing and announces nothing.
- **Delete** a room. All its members return to the lobby in one change, so a
  conversation among them stays open.

A move or a delete saves the membership and then closes every open
conversation that has a moved agent and whose participants are no longer all
in one room. Both happen inside one `ConversationStates` call. A closed
conversation becomes the usual tombstone
([lifecycle](conversations.md#conversation-lifecycle-and-post-close-handling-issue-167))
with reason `room_changed` (move) or `room_deleted` (delete), and each
participant receives the `conversation closed: <reason>` notice. Work items
are not cancelled or reassigned.

The two preview requests answer how many conversations a move or delete would
close if it ran now. The number is advisory: the real request decides again,
and its reply carries the count it closed.

### The room a launch names

A launch (`spawn`) may carry `room_id`, and the new agent starts there
([ADR-0073](../../adr/0073-initial-room-at-launch.md)). The operator picks it
in the launch dialog, in both the new and the resume mode: the resume mode
allocates a new agent id, which has no stored room to keep. A `restore` or a
`resume_session` of an **existing** agent id carries no room and leaves the
stored membership untouched; changing it is a move, with its preview.

- An absent `room_id`, or one naming the lobby, reads and writes nothing. The
  lobby is the absence of a membership, so a launch into it does not depend on
  the rooms store at all.
- A `room_id` that is present but not a usable string is refused
  (`invalid_payload`) rather than quietly placed in the lobby.
- The room must exist. It is checked before anything is recorded, so a typo
  leaves nothing behind, and the save decides again under a room deleted in
  between.
- The membership is saved, and the `rooms_snapshot` broadcast, **before** the
  launch reaches the runner. The agent's own first registration therefore
  never reads the lobby.
- The reply carries `room_id` as a plain string (`"lobby"` when none was
  named). A server that does not support this answers no `room_id`, which is
  how a client can tell its choice was dropped. The bundled dashboard does
  not compare it: it always runs the same version as its server.
- While a launch is in flight the identity can exist before its membership, so
  a dashboard and `list_agents` may briefly show a starting agent in the
  lobby.

## Notices

- **Conversation closed.** The existing server notice (`kind: "done"`,
  `turn_number: 0`, `meta.done: true`). The wrapper closes its track without
  waking the model.
- **Room changed.** Sent to an agent that is connected when it is moved, or
  when its room is deleted. It is a server status notice: `agent_id:
  "server"`, `kind: "inform"`, `turn_number: 0`, `meta.done: false`,
  `notice_type: "room_changed"`, `owner: {kind: "user", id: "system"}`, on a
  fresh `conversation_id` under which no conversation is recorded. The
  wrapper injects it as a status notice that asks for no reply, creates no
  conversation track for it, and gives it no reply basis. The server refuses
  `notice_type: "room_changed"` from a wrapper.
- An agent moved while it is disconnected is not notified, then or when it
  reconnects. It reads its room from `whoami` and `list_agents`, and a send
  across rooms tells it `room_mismatch`.

## Reading rooms

- `list_agents` lists the agents of every room; each entry carries `room`
  ([directory](directory.md#exposed-fields)). `whoami` carries the caller's
  own `room`.
- A dashboard receives `rooms_snapshot` after joining and after every room
  change. For operators and admins, `rooms[].created_at_ms` is the server
  Unix time in milliseconds sampled at creation. The lobby and rooms with
  no valid time carry null. Rename, move and agent deletion leave it alone.
  The server keeps lobby-first ID order. Clients can sort unknown times
  first and break ties by ID. Clock adjustments can reverse time order.
  If times would exceed the frame budget, all are omitted from that push
  to preserve memberships. Missing times are unknown.

In every reading surface an absent `room`, or a membership missing from an
incomplete snapshot, means unknown. A client must not show it as the lobby.

### Representatives

Operators and admins can choose one member for display in each room,
including the lobby. Send `set_room_representative` with version "0",
the room ID and a known agent ID (live or in the directory). Only an
explicit null clears the choice. A disconnect leaves it in place. A saved
departure, room deletion or purge clears it without transferring it.
There is no automatic appointment or new authority.

The last successful save wins. Each `rooms_snapshot` carries the stored
`representative_agent_id` on operator and admin room rows even when
the identity can no longer be verified. It can still be replaced or
cleared. Null means none. Missing means unknown (older server, unreadable
primary at startup, or insufficient frame space after memberships and
creation times). Never infer a membership from the choice. The server
publishes in save order and on store restart. After a missed push, rejoin
or wait for the next snapshot. A saved change stands even if the caller
loses the role before the reply and receives `forbidden`.

Rejections include `invalid_payload` (extra key or omitted agent ID),
`payload_too_large` (over 131,072 external bytes), `missing_room_id`,
`missing_agent_id`, `invalid_agent_id`, `unknown_agent`, `unknown_room`,
`room_mismatch`, `forbidden` and the storage errors below.

### Room cleanup

Before preview and again before confirmation, the dashboard requests the
[conversation list scoped to room cleanup](../protocol/channels.md). The
server omits an open conversation if a participant's token is revoked and
the ID is absent from both the agent state and the persistent directory.
Such a conversation stays in the ordinary list and can still be closed there.
For the remaining open conversations, unresolved memberships still prevent
cleanup. The dashboard drops the deleted ID from its cached memberships on
`agent_deleted`, so a deletion can invalidate an open confirmation even
when the conversation targets stay the same.

## What the operator's client draws

An agent that is about to use a panel may learn one thing about the screen of
its operator: whether the client in use draws panels
([issue #2026](https://github.com/sakuraiyuta/kaoiro/issues/2026)). The panel
tools ([issue #2094](https://github.com/sakuraiyuta/kaoiro/issues/2094))
ask `OperatorView.draws?/4` after a successful read or save and return one
boolean. No name, version, feature list or other text of a client reaches an
agent, and the answer never affects a permission, a save or a target.

- `true`: the last instruction **recorded** for the room came from a
  connection that had declared
  [`panels.v1`](../protocol/channels.md#connected-clients), the agent it was
  sent to is not revoked or deleted, and the caller is still in the room its
  target was fixed for.
- `false`: anything else. It means "not known to be drawn", never an error.

Neither value says that the instruction arrived, that it is the one the agent
is working on, or that anybody saw a panel.

The value belongs to the room, because an agent that works for a director may
get no instruction itself. So an agent without any instruction can infer that
somebody in its room was instructed from a client that draws, or does not draw,
panels, and by asking repeatedly roughly when that changed. It is not told who,
to whom, or what ([ADR-0021](../../adr/0021-role-information-disclosure-policy.md)
F6-8).

| Situation | Value |
|---|---|
| Nothing recorded since the server or the rooms store started, or no answer in time (200 ms for the store, 100 ms for the revocation list) | `false` |
| The sender declared nothing, or only names the server does not know | `false` |
| The sender disconnected, or the agent compacted, reconnected or started a new session | unchanged |
| A turn started by a peer, a schedule or an answered question, a launch prompt, a permission decision, an interrupt, `/new` | unchanged. These record nothing |
| A refused instruction | unchanged |
| The agent of the last recorded instruction was revoked or deleted | `false` until the next instruction in the room |
| The caller moved after its target was fixed | `false`, never the new room's value |
| The room was deleted | dropped with the room. The lobby keeps its own value |

The record is made before the instruction is broadcast and does not wait for
the store. When two sends overlap, the last one recorded decides, and the
wrappers can receive them in the other order.

One accepted limit: if the recipient is deleted between the last check of an
instruction and its record, the store no longer knows its room and files the
record under the lobby. That never gives `true`, but the lobby reads `false`
until its next instruction. Closing this would need a synchronous read in the
instruction path.

## Storage and failure

Rooms and memberships are one record in the DETS store `rooms`
(`KAOIRO_ROOMS_PATH`, [server configuration](../configuration/server.md)).
A separate record in that store maps surviving non-lobby IDs to creation
times to keep the primary record readable by older versions. A third
record, `room_representatives_v1`, maps rooms to chosen member IDs.
Each save writes that whole index first, even for an explicit clear or
repeat choice. A nomination writes only that record. For other saves,
write times before the primary on creation or recovery and after it on
deletion. Sync once. An interruption can lose a choice or leave an
unused time. A nomination after a failed save still leaves the primary
and times to be restored on the next ordinary save.
Missing or malformed times leave rooms and memberships intact. The
same-room rule reads memory only.

| Event | Behavior |
|---|---|
| A save fails (insert or sync) | That request fails with `rooms_unavailable`. Memory keeps the last saved state, sends go on under it, no conversation is closed and no notice is sent. |
| The next create, rename, move, delete or agent delete after a failure | The store closes and reopens its file once and saves the new state from memory. It never reads the file back while running. |
| The store cannot be opened or read at start | A warning is logged and every agent is in the lobby. Agents that were in different rooms can message each other until the operator moves them again. The file is left as it was. The first save that succeeds afterwards replaces what the file held. |
| The file is not a DETS file at start | It is removed and created again, with a warning. |
| The primary record is unreadable or has the wrong shape at start | Nominations fail with `rooms_unavailable` until an ordinary room change is saved. Check whether to recover the file before saving, as this replaces unread rooms, memberships and choices. A missing primary is a valid lobby. |
| Only the representative index is unreadable | Start with no choices and log a warning. The next save replaces the index. Invalid IDs, missing rooms and mismatched memberships are discarded individually when the index can be read. |
| A stored room or membership is malformed, or names a room that does not exist | It is dropped with a warning; that agent is in the lobby. Valid records are kept. |
| The store does not answer a save within 2,000 ms, the tracker does not answer within 5,000 ms, or a notice fails | The reply is `room_change_unconfirmed`. The change may or may not have been applied. |
| A launch names a room and the store cannot read it | The launch is refused with `rooms_unavailable` before anything is recorded, so no identity and no membership are left behind. |
| A launch names a room and its save fails or is unconfirmed | The launch is refused and the runner is never told. The identity is recorded by then, so `delete_agent` clears it along with a membership an unconfirmed save may still write afterwards. |
| A launch names a room and only the snapshot broadcast fails | The launch continues: the membership is saved and the agent is in the right room. Rejoin for a fresh snapshot. |
| A launch names no room, or the lobby | No store is read or written, so a stalled store does not refuse it. |

A failed save is not a durable rollback: an insert that reached the file
before the sync failed is what the next server start reads.

### After `room_change_unconfirmed`

Rejoin the channel to receive a fresh `rooms_snapshot`, and read
`list_conversations` again. A late save still publishes the rooms.
A failed broadcast is logged and does not change the result.
When the save inside the server timed out and completed later, the membership
has changed but the conversations it split are still open. The same-room rule already refuses
every further message on them. Close such a conversation with the operator's
`close_conversation`. Repeating the move or the delete is not a repair: a
move to the room the agent is now in changes nothing, and a deleted room no
longer exists.

## Relation to per-pair permissions

Per-pair permissions
([issue #189](https://github.com/sakuraiyuta/kaoiro/issues/189)) are a
separate constraint. A send needs both: a pair permission never allows a send
across rooms, and sharing a room grants no pair permission.
