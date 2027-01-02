---
title: Send and wait
status: provisional
last_updated: 2027-01-02
description: Send and wait contracts and compatibility.
---

# Send and wait

The structural type `InterAgentMessagePayload` is defined in
[@kaoiro/protocol](../../../protocol/src/index.ts).

### Sending a normal reply

For a normal reply to confirmed wrapper-delivered input, omit both
`in_reply_to` and `reply_ticket`; the wrapper uses that input turn's frozen
default basis. Same-turn waiter and recovery results are different: copy both
fields from their handed-off `reply_authorization`. Supplying only one field,
or supplying a basis without its matching ticket, is rejected locally with
`send_not_attempted: true`. The wrapper's guidance distinguishes a matching
usable authorization, a different-basis or exhausted ticket, a frozen-basis
mismatch, and unknown issuance history; see the [reply-basis guidance
table](reply-basis.md#explicit-replies-and-tickets).

### Sending a same-turn follow-up after an accepted ticket reply

An eligible accepted v1 ticket reply to newer input can hand off a fresh
`reply_authorization` with `reply_authorization_source: "accepted_reply"` in an
additional JSON text content part. Copy both `in_reply_to` and `reply_ticket`
from that new value for a distinct follow-up to the same peer/CID in the same
SDK turn. Keep the accepted body sent. The original ticket is spent and the
turn's omitted-field default remains frozen.

An omitted-field follow-up may therefore still be stale. Empty recovery points
to an already handed-off, usable matching authorization when one exists;
otherwise the conservative later-input guidance applies. It does not mint or
renew a ticket or establish unread input. See
[accepted-reply follow-ups](reply-basis.md#accepted-reply-follow-ups).

### Receiver-side behavior (wrapper-B)

For an inbound `envelope` (type `inter_agent_message`, `agent_id` not self)
selected for next-turn SDK injection, the following is the body/meta excerpt
for an ordinary message, not the complete injected text. The formatter prepends
a conversation marker with reply or close-proposal guidance. Error notices use
a dedicated `peer-error(...)` line; a multi-message batch also has a preamble
and separators between the individual formatted messages:

```text
[from <agent_id>] <kind>: <body>

(meta: done=<done>, propose_next=<propose_next>, conversation_id=<conversation_id>, turn_number=<turn_number>)
```

A server room-change notice (`notice_type: "room_changed"`,
[rooms](rooms.md#notices)) is injected with its own marker line, which says it
is a server status notice and that no reply is needed. It creates no
conversation track and no reply basis.

When the payload carries a server `work` stamp, one more line follows the meta
line, with `op` only when `work_control_result` is present:

```text
(work: work_id=<work_id>, state=<state>, revision=<revision>, authority_epoch=<authority_epoch>, op=<op>)
```

For `op=assign` with `state=nominated`, a further line tells the assignee to
call `send_to_agent` with `work_control {op: "accept_assignment", work_id}` (or
`decline`) and to omit `operation_id`. A terminal (closed) render keeps the
work line but omits that call to action. The wrapper renders a stamp only when
`work_id` matches `[A-Za-z0-9_-]{1,128}`, `revision` and `authority_epoch` are
non-negative safe integers, and `state` and `op` are known values; otherwise it
renders no work line, and a message without `work` is unchanged
([issue #690](https://github.com/sakuraiyuta/kaoiro/issues/690)).

A completion proposal explains [which waits end](work.md#ending-waits-on-earlier-conversations).
The sender sees `sent.work_done_guidance` in the acknowledgement. A raw
waiter reply or stale-basis recovery with reply authorization carries
`work_done_guidance` alongside it. Guidance cannot reach a caller whose
result was lost.

An agent replies with `send_to_agent` when it chooses to respond. Otherwise a
normal `result` envelope is sufficient; it need not send `done`. The
conversation remains open until both sides send `done=true`, a hard limit is
exceeded, or `open_conversation_ttl_ms` elapses (default 24 hours, issue #211).
The former server `max_wallclock` hard limit automatically attached `done` on
timeout; issue #211 removed it. `open_conversation_ttl_ms` is now
memory reclamation rather than a hard-limit escalation or evidence of mutual
agreement. GC closes the server entry and sends a synthetic `kind: "done"`,
`meta.done: true` notice; a receiving wrapper learns that closure without
injecting the terminal notice into an SDK turn (see
[conversation lifecycle](conversations.md#conversation-lifecycle-and-post-close-handling-issue-167)).

#### Coalescing pending messages (issue #211 phase 3)

The Claude Code, Codex, Antigravity and Grok Build wrappers coalesce. Muse
and OpenCode inject each message separately, so the caps below do not apply
to them. Grok Build batches a sender's consecutive messages that wait in
its instruction order; see
[Grok Build ACP engine](../engines/grok-acp.md#inter-agent-messages).

- **The trigger is busy state, not a time debounce.** An idle wrapper injects a
  lone message immediately with no added delay. Only messages from the same
  peer that arrive while an injection is pending join the next flush batch.
- **Preserve receive order.** Each message keeps its own
  `[from <agent_id>] <kind>: <body>` block (including its conversation_id) and
  blocks are concatenated in arrival order, except repeated server notices
  (next item). The model can select the matching conversation from each block.
- **Repeated server notices are shown once.** Server notices (`agent_id`
  `server`, `turn_number` 0) that share a `ts` and whose blocks differ only in
  the conversation_id form one group, even when other notices lie between
  them. The group stands where its first notice stood. That notice keeps its
  block, and one line after it names the other conversation_ids of the group
  ([issue #2304](https://github.com/sakuraiyuta/kaoiro/issues/2304)). A group
  never holds the same conversation_id twice; a repeat for one conversation
  keeps its own block. The cap below still counts each notice's own block, so
  the limits do not move.
- **Cap count and total size.** A batch from a peer has at most
  **10 messages** (the same order as `MAX_ATTACHMENTS_PER_INSTRUCTION`). A
  batch from `server` (status and recovery notices) has at most **64 messages**
  ([issue #1005](https://github.com/sakuraiyuta/kaoiro/issues/1005)), so a
  restore's burst of notices costs fewer turns. Both are also capped at
  **16,384 bytes** (the wrapper's `MAX_INPUT_BYTES` and `MAX_LOG_BYTES`),
  counted as the sum of each message's own formatted block when it is queued.
  The text handed to the model adds a preamble and separators, so it can be
  slightly larger. With reconnect notices of about 316 bytes, the byte cap
  stops a `server` batch at about 51 notices, before the count cap. Overflow
  is **not dropped**; defer it to the next batch/turn. A single oversized
  message still delivers by itself; the first item is always included
  regardless of the cap.

**Trade-off: a turn failure can affect multiple conversations in the batch.**
After sending a turn to the SDK the wrapper cannot identify which message
caused a failure. If a coalesced turn fails with `context_overflow`,
`api_error`, `watchdog_interrupted`, or similar, send a `payload.error` notice
(see [“Unresponsive
  notices”](errors.md#unresponsive-notices-payloaderror)) **separately for each still-pending conversation_id owned by that
turn's token**, addressed to its recorded sender. Ordinary inputs create these
obligations. Incoming error notices, resolved entries and entries owned by
another turn are skipped. Because a batch contains only one
peer's messages, the same peer can receive notices for multiple conversations;
messages from other peers are not part of that batch. This is an intentional cost of reducing
turn count (Chloe ruling, 2026-08-11); the total-size cap also limits how often
large batches trigger context overflow.

Replies consumed by a `send_to_agent.wait_for_response` waiter are not
coalesced: the waiter consumes the inbound envelope immediately, so no SDK
turn injection occurs (below).

#### Synchronous reply wait (`send_to_agent.wait_for_response`)

Normal reception injects the next SDK turn as above. When the current SDK turn
needs the peer's answer, the sender may set `wait_for_response: true`. After
sending, the wrapper waits for the next inbound envelope for the same
`conversation_id` and returns the complete envelope (including `body` and
`meta`) in the **same tool result**.

An ordinary peer envelope is returned as `reply`. A server-authored status
envelope (`agent_id=server`, `turn_number=0`) is returned as `status_notice`;
when it also carries an error, the result keeps `peer_error` alongside
`status_notice`. A status notice has no peer reply authorization and does not
need a response. An eligible accepted ticket reply can separately return an
`accepted_reply` authorization for a follow-up based on its previous ordinary
input; this grants no authority to answer the notice.

An envelope that a wait took is acknowledged when its tool result is handed
over (at once when Claude Code, Codex or Antigravity meets a server without the
reply basis). When the result is dropped, or the server rejects the send, the wrapper
queues the envelope once as ordinary input; one that is
[terminal](conversations.md#conversation-lifecycle-and-post-close-handling-issue-167)
by then is only acknowledged. This holds while the wrapper process runs: after a
stop or a session reset the envelope is a
[lost delivery](delivery.md#negotiated-gap-recovery). A cut that the wrapper
cannot see yet when it writes the answer, and a caller that gives up without
closing or cancelling its request, still lose the reply.

A [warning about a lost turn failure](delivery.md#negotiated-gap-recovery)
uses a separate status conversation ID. It cannot resolve a newer wait
on the original conversation or be suppressed by its closed state.

For a negotiated `turn_failure` notice with `error.affected_deliveries`, a
waiter consumes the notice only when its own sent peer turn appears in that
list. A notice for an earlier steer sharing the CID is delivered separately
to the model, with its covered turns and sequences visible. A matching
uncertain steer notice tells the sender to wait and inspect delivery status;
it never grants an automatic retry. Legacy unscoped failure notices preserve
this conservative guidance. For `api_error`, check `list_agents` first. If
the peer is `waiting_input`, a short new inquiry about completed work is
permitted even before the failed input is identified. Do not resend inputs
from the failed turn. `auto_mode_unchecked` also keeps its own advice when
the input is not identified. See [API error advice](errors.md#receiver-handling).

- Default is `false`; existing fire-and-forget and next-turn injection are
  unchanged.
- `timeout_ms` defaults to 300,000 ms, must be a positive integer, and is
  capped at 300,000 ms. On timeout return the send ack and `reply_pending=true`;
  do not cancel the send.
- Do not inject an envelope consumed by the waiter into the next SDK turn.
  A wait that has ended (timeout or the end of the call, below) consumes
  nothing. An envelope arriving afterwards follows the ordinary reception
  rules of the
  [conversation lifecycle](conversations.md#conversation-lifecycle-and-post-close-handling-issue-167)
  as they stand at that moment. For example, another wait registered on the
  conversation by then may consume it, and a stale, duplicate or terminal
  envelope is not injected.
- Allow one waiter per `conversation_id`; reject duplicate synchronous waits
  before sending.
- End the wait when the call can no longer deliver a reply: its signal
  aborted, or the input it answers ended. Do not cancel the send. When the
  server accepted the send, the result is the send ack and
  `reply_pending=true`; what the caller then receives is described under
  [A send accepted before its turn ended](#a-send-accepted-before-its-turn-ended).
  On Antigravity, Grok, Muse and OpenCode a valid MCP `notifications/cancelled`
  also ends the wait, but only when its id names exactly one call in flight: ids repeat
  between clients. It never stops a send. A late one can name another client's
  call, whose reply then arrives as ordinary input.
  An ended wait no longer makes a later synchronous wait on the same
  `conversation_id` a duplicate. Sends on one conversation stay serialized
  ([conversation lifecycle](conversations.md#conversation-lifecycle-and-post-close-handling-issue-167)):
  a later call still queues behind a send whose acceptance is undecided.
- A call ends only the waiter it registered. Another call on the same
  `conversation_id`, whether it waits or not, never ends that waiter.
- If the server rejects the send (`unknown_agent`, etc.) or no acceptance ack
  arrives, **release that call's waiter immediately** and return a reject or
  delivery-unknown result (Fujino 30-10 M5, 2026-08-08). Do not wait the full
  timeout for a peer that cannot answer.
- When the wrapper stops, release every waiter pending at that moment the
  same way as a timeout (send ack and `reply_pending=true`; `timeout_ms` is
  the configured value, not elapsed time). This neither cancels the send nor
  ends the conversation. The waiter's timer never keeps the process alive.

## Send acceptance and rejection

Errors for unknown `to`, self-routing, participant mismatch, invalid
`turn_number`, stale turns, closed conversations, or explicitly unknown
conversation IDs (`unknown_agent`, `self_routing`, `participants_mismatch`,
`invalid value: payload.turn_number`, `stale_turn`, `conversation_closed`
 (the latter three from issue #167), `unknown_conversation_id` (issue #252),
`delivery_backlog`, `peer_reconnecting`, `peer_reconnecting_capacity` (issue #256),
`disconnected` (issue #257, when `to` is known but not currently connected
and no planned intent covers it), and `room_mismatch` / `rooms_unavailable`
([rooms](rooms.md#the-same-room-rule))) are returned in the `envelope` reply.
`room_mismatch` is decided right after `unknown_agent`, before the
reachability checks, so it registers no later notice; the tool tells the
caller to ask the operator for a move instead of retrying.
`peer_reconnecting` and `disconnected` are normalized by the wrapper to a
structured `peer_error` (`code=reconnecting` / `code=disconnected`
respectively). A disconnected rejection also carries optional
`disconnect {origin, reason}` and maps it to the peer error's `origin` /
`reason`, distinct from a generic tool error; either reject happens
before `ConversationStates.record_message`, so it never mutates the delivery
ledger or either pane. `peer_reconnecting_capacity` is a terminal tool error:
the message was not accepted and no close notice was scheduled; fixed
wording asks the sender to retry later with the same conversation_id.

Negotiated v1 also rejects `stale_reply_basis` before delivery and can return
an inline recovery envelope. Ordinary sends use their live origin's bound
input snapshot as the default basis. An explicit same-turn override must supply
both `in_reply_to` and `reply_ticket`; a missing, expired, or mismatched ticket
then fails locally. Unbound or retired tool origins also fail locally with
`send_not_attempted: true`.
Definite temporary refusal can issue a fresh ticket; an unknown send outcome
cannot. The [reply-basis contract](reply-basis.md#explicit-replies-and-tickets)
defines the correction path.

### A send accepted before its turn ended

Once a send has been pushed, the server's decision stands whatever happens to
the input that made the call. When that input ends or is cancelled before the
tool result can be handed over, the wrapper withholds the reply and its
`reply_authorization` from the ended turn and returns the reply to the queue.
The tool result is then a receipt, not an error:

```json
{
  "sent": { "to": "peer", "conversation_id": "…", "turn_number": 1 },
  "reply_withheld": true,
  "guidance": "The server accepted this message; do not resend it. …"
}
```

`sent` is the ordinary send acknowledgement. The receipt is also the result
when a reply arrived but no authorization could be issued for it. When the
acknowledgement itself timed out, the result is the ordinary delivery-unknown
text. `stale_tool_call` is returned only when the message was not delivered:
no send was attempted, or the server rejected it.

When the server accepted the send and its synchronous reply wait ended with
the call, without a reply, the answer does not wait for the reply timeout.
What is answered depends on what ended:

- The turn's signal aborted (on Claude Code, the signal of the MCP call), or the
  caller cancelled the call and left its request open: the receipt above.
- Only the input ended while the call's signal is still live, as at the end of
  a Claude Code turn: the ordinary send ack with `reply_pending=true`.
- The request or connection was cut: nothing, because no caller is left to
  answer.

The ended wait does not consume a reply that arrives afterwards; the
ordinary reception rules apply to it
([Synchronous reply wait](#synchronous-reply-wait-send_to_agentwait_for_response)).

- MUST: Reject self-routing where `payload.to == agent_id`.

## Related topics

- [Message fields](messages.md).
- [Conversation lifecycle](conversations.md).
- [Dispatch and coalescing](../../architecture/inter-agent-messaging.md#dispatch-and-coalescing).
- [Approval flow](../security/inter-agent-tool-authorization.md#approval-flow-permission_broker-integration).
- [Companion tools](directory.md#companion-tools-wrapper-sdk-mcp).
- [Delivery confirmation and recovery](delivery.md).

## Input-bound reply contract

See [explicit replies and tickets](reply-basis.md#explicit-replies-and-tickets).
