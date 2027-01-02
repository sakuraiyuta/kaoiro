---
title: Inter-agent error notices
description: Error notices, their sources, stale-turn resynchronization, and server-synthesized reachability rules.
status: provisional
last_updated: 2027-01-02
related: [protocol, inter-agent-messaging]
---

# Inter-agent error notices

## Unresponsive notices (`payload.error`)

When a peer cannot answer because of a usage limit, context overflow, or lost
connection, return that fact to the **originating agent itself**
([issue #127](https://github.com/sakuraiyuta/kaoiro/issues/127)). The origin
must be able to decide whether retrying is futile, whether to wait, or whether
to escalate to an operator, and must distinguish this from a silent timeout
(`reply_pending`). No new envelope type or kind enum member is added; presence
of `payload.error` is the discriminator.

```json
{
  "to": "lab-pc-1.claude-a",
  "conversation_id": "cnv-7f3a1c",
  "turn_number": 0,
  "kind": "inform",
  "body": "peer lab-pc-1.claude-b is unreachable: rate limit reached",
  "error": {
    "code": "rate_limit",
    "message": "peer lab-pc-1.claude-b is unreachable: rate limit reached"
  },
  "meta": { "done": false, "propose_next": "" },
  "owner": { "kind": "user", "id": "system" }
}
```

- `kind` reuses `"inform"` (the nine-member enum is unchanged). Older
  receivers that do not know `error` display it as a normal inform.
- Repeat the same human-readable reason in `body` for old-client display
  compatibility.
- `meta.done` is always false in Phase 1; the originating agent decides whether
  to end the conversation.
- Never put secrets such as tokens in `error.message`; the emitting wrapper
  masks and truncates it.

Digest notices ([issue #1725](https://github.com/sakuraiyuta/kaoiro/issues/1725)) are
`inform` envelopes without `payload.error`; their items are in `body`. See
[the digest section](conversations.md#digest-of-lost-reachability-notices-issue-1725).
The `delivery_lost` code below is the individual path only. A separate
[turn failure warning](delivery.md#negotiated-gap-recovery) says that the
peer's notice may not have reached you. It carries no `payload.error`.

### Error codes (initial set)

`code` is an open string rather than an enum so engine-specific values can be
added later. An unrecognized classifier input falls back to `api_error`;
a received unknown code retains its value and receives generic guidance.

| code | meaning | recommended action for origin |
|---|---|---|
| `delivery_lost` | server explicitly retired an undelivered message or unrecoverable synthetic notice | Confirm current peer/conversation state before retrying; duplicate loss IDs do not require another action. |
| `rate_limit` | usage or quota exceeded | Immediate retry is futile; wait or escalate. |
| `context_overflow` | context length exceeded | Retry with the same content is futile; summarize/split or escalate. |
| `api_error` | engine/API error or classification fallback | May be temporary, not proof of a broken session. Do not resend the failed input: work may already have run. Check `list_agents`. If the peer is `waiting_input`, ask briefly what was completed. If that inquiry fails, tell the operator. Do not request a reset based on this notice alone. |
| `auto_mode_unchecked` | Claude Code only: the turn ran to its end, but auto mode could not check some tool calls, so those did not run ([issue #2257](https://github.com/sakuraiyuta/kaoiro/issues/2257)) | Do not resend the input. Ask what completed and what did not run. Do not reset the session based on this notice. |
| `receipt_unknown` | the input was written and the peer may already have read it | Do not send this input again. |
| `timeout` | peer processing timed out (Antigravity: a tool step past the `antigravity.tool_timeout_ms` deadline, when configured, ended the turn with `error_detail: tool_timeout`, [antigravity tools and permissions](../engines/antigravity-tools-permissions.md#tool-children-prompts-disabled-absolute-tool-deadline-issue-350)) | Wait, then retry. |
| `permission_gate_blocked` | peer reached the permission dispatch deadline before an execution started | Ask the operator to reapply the same permission values (allocating a new revision), then resend. Never retry automatically. |
| `interrupted` | peer turn was interrupted or a queued message was retired before dispatch | It may be operator-driven; check state before retrying. |
| `watchdog_interrupted` | Codex watchdog interrupted the peer turn | Check peer state and investigate before retrying. |
| `reconnecting` | server announced a wrapper restart | Do not escalate; wait for `reconnected`, then retry the same `conversation_id`. |
| `disconnected` | peer wrapper disconnected; optional `origin` / `reason` identifies the terminal cause | Retry is futile until it returns; escalate. |
| `stale_turn` | receiver discarded a message whose turn_number was at or below its known maximum (AC9) | Send using a new conversation_id. |

No notice reports a peer that is connected and waits for its operator. Its
turn can stay open until the operator answers
([limits of the turn watchdog](../configuration/runner.md#behaviour-settings)). The web client
lists the open requests. The state in `list_agents` is no proof: a Codex peer
can read `tool_running` while it waits
([issue #2283](https://github.com/sakuraiyuta/kaoiro/issues/2283)).

`receipt_unknown` is separate from `api_error`; neither has a sub-code.
`ERROR_CODE_GUIDANCE_SUMMARY` is interpolated into
`TOOL_DESCRIPTION`, so every engine's `send_to_agent` description gains
the guidance line.

### Sources (four paths)

| source | trigger | path |
|---|---|---|
| peer wrapper | A turn with unanswered ordinary peer input fails or is discarded before execution | Send through ServerLink to the conversation origin as a normal `inter_agent_message`, without invoking the model or broker. |
| server | wrapper channel terminated | Synthesize `code=reconnecting` for a planned cycle or `code=disconnected` otherwise. A terminal notice repeats the validated `origin` / `reason` when available and goes to the bounded set described below. |
| server (preflight) | `envelope` send addressed to a `to` that is known but unexpectedly disconnected, with no active planned intent | Reject the `envelope` push itself with `reason=disconnected` and optional `disconnect {origin, reason}` before `ConversationStates.record_message` (issue #257) — without this, the disconnect that would ever trigger the notice above already fired (or never will while `to` stays down), so no notice follows and the send would silently drop. The sending wrapper maps the synchronous reject to the same structured `peer_error.code=disconnected` as the async notice. |
| receiver wrapper | AC9 discarded a stale/duplicate turn (issue #212 defect 3) | Send directly through ServerLink to the discarded envelope's sender, except when that envelope is itself an error notice or the conversation is already closed (next section). |

An incoming envelope with a non-null `payload.error` is a notice. A matching
waiter can consume it, or it can reach the model through normal delivery.
Processing or discarding that notice creates no wrapper failure obligation.
Ordinary inputs in the same turn can still produce their own failure notices.

### A reply in flight when the turn ends

A turn-failure notice is built only when all three conditions hold, whether the
turn succeeded or failed
([issue #1588](https://github.com/sakuraiyuta/kaoiro/issues/1588)):

1. the turn has ended;
2. every early-steered input of the turn has a result;
3. no `send_to_agent` call of that turn is undecided in that conversation. A
   call counts from its entry, including its wait for an earlier send.

The outcome of each send then decides which inputs still owe a notice:

| Send outcome | Effect on the inputs it answers |
|---|---|
| Accepted | No notice. |
| Unknown: no acknowledgement, or the send threw | No notice. The wrapper logs `internal_notice_dropped` with `reply_outcome_unknown`. |
| Rejected, or never sent | The notice is still owed: the turn's error, or `timeout` for a steer whose delivery is uncertain. |

A send answers the turn's ordinary input in that conversation, and a send with
a reply ticket also answers the steer the ticket names. Each remaining input is
covered by at most one notice. Holding a notice does not delay the peer's next
turn. A held notice is dropped, with a logged reason, when the conversation has
closed or is no longer tracked by then.

A notice can also be lost while the wrapper is disconnected
([limits](reply-basis.md#negotiation-and-comparison)).

After an unknown outcome the reply may not have arrived. A synchronous wait
then ends at its own timeout with `reply_pending=true`; an asynchronous sender
must check the state itself. A `disconnected` notice is possible but not
guaranteed.

### `stale_turn` notice structure (issue #212 defect 3)

The receiving wrapper allocates the notice's transport `turn_number` from its
local conversation track. The sender observes that number, but its tool
guidance directs a new `conversation_id`: a transport counter update does not
establish a valid ordinary peer reply basis. Under negotiated v1, this notice
has `notice_type: "stale_delivery"` and does not advance ordinary peer history;
see [reply basis](reply-basis.md#internal-notice-exception).

Send the notice when AC9 rejects a stale turn, but not unconditionally:

- **If the target envelope already has `payload.error`** (it is itself a
  notice), exclude it from automatic notice generation for both stale discard
  and turn failure. This prevents a wrapper-generated notice from bouncing.
- **If the target conversation is already `closed`**. A late message for a
  closed conversation differs from a stale turn in a live conversation; the
  sender has already (or will on its next send) receive `conversation_closed`
  and the AC10 local rejection. Retrying adds no value and there is no target to
  reply to. Still log the discard so this exception does not create a new
  silent path.

Engine differences are absorbed in the shared classifier (engine-agnostic,
[ADR-0032](../../adr/0032-codex-adapter.md) F5); unclassifiable events fall back
to `api_error`. Claude normalizes its observed `blocking_limit` context reason
before classification; Antigravity retains its quota meaning. Claude also
classifies the observed `api_error`/assistant `rate_limit` success-subtype
failure as `rate_limit` without inventing a reset time. A different cause with
the same fields is indistinguishable; `rapid_refill_breaker` and SDK 0.3.284
remain unmeasured, and the reset-bearing control applies to Antigravity, not
Claude. A Claude turn that completed with unchecked actions is classified as
`auto_mode_unchecked` ([how it is recognized](../engines/claude-events.md#state-derivation-mapping)).
Engine reason/detail strings are used **only for internal
classification**. Always use a fixed code-specific template for
`error.message` and `body`, never exposing raw exception text to a peer LLM;
the template also guarantees the required secret masking.

### Server-synthesized (`reconnecting` / `reconnected` / `disconnected`) rules

- A synthesized envelope uses `agent_id: "server"`, `turn_number: 0`, and
  `owner: {kind: "user", id: "system"}`, matching hard-limit envelopes; set
  `payload.to` per recipient.
- Candidate destinations are the other participants in open conversations.
  Ordinary disconnects exclude [ended work waits](work.md#ending-waits-on-earlier-conversations)
  before applying the cap. These conversations generate no corresponding
  return notice either. Existing losses, previously queued returns, planned
  targets and bounced senders are unaffected. As with a new conversation,
  a disconnect claimed between a send's connectivity check and its admission
  can precede renewed eligibility.
  Planned cycles apply the target-pair cap below (Phase 1 has
  `max_concurrent_agents = 2`, so this is effectively one recipient per
  conversation).
- Push to both `wrapper:<recipient>` and `agents:lobby`, the same observation
  path as synthesized escalation.
- Do **not** add synthesized notices to turn or token counters: they are
  server metadata, not dialogue turns.
- Keep the conversation entry. A returning wrapper can continue with the same
  `conversation_id`; existing wall-clock GC reclaims abandoned entries.
- Planned cycles are limited to `session_reset` (operator or agent-self), a
  live agent `resume_session` (`switch_session`), and operator `restart`.
  Before sending to the runner, reserve one intent per agent and carry the
  server-issued `request_id` through runner to wrapper `transition_id`.
  Direct kills, SIGKILL, autonomous runner/service restarts, and operator
  `stop` do not start a planned cycle. If `stop` races an active intent,
  cancel the intent instead of returning `agent_busy`, and close already-notified
  targets with terminal `disconnected`.
- On a planned disconnect, take a read-only snapshot of peers in open
  conversations and send `reconnecting`. The notification source of truth is
  the deduplicated union of that snapshot and `{conversation_id, sender}` pairs
  bounced with `peer_reconnecting` during the planned window. Cap the union at
  50 `{conversation_id, peer}` pairs, preferring tracked bounces and filling
  remaining slots from the snapshot; warn with count and targets for omitted
  pairs. Do not consume the ordinary-unreachable mark: a peer that already got a
  terminal notice may still need `reconnected`, and can receive `disconnected`
  again after recovery without exchanging IA.
- In either `announced` or `disconnected` phase, close the intent and send a
  normal `kind=inform` with no `payload.error` (protocol outcome `reconnected`)
  only when a later join presents the same non-empty `transition_id`. Fixed
  wording says the peer is reachable and may be retried with the same
  conversation_id without asserting physical reconnection. Mismatched, empty,
  or missing tokens do not close the intent.
- On planned-intent timeout or terminal failure, if authoritative `AgentStates`
  is still `disconnected`, or has no row because the agent was removed, send
  terminal `disconnected` to the target union regardless of ordinary
  `notified_unreachable` marks. Only when an old or rollback wrapper is live,
  send `reconnected` to the same union rather than leaving bounced senders
  waiting, then close the window. For reset,
  `spawn_failed` means rollback startup succeeded, so retain the intent until a
  matching join or timeout; `rollback_failed` closes it as terminal failure
  (issue #248).
- Do not synthesize for a stale terminate after reconnection; emit only when the
  server actually adopts `disconnected` state.
- An ordinary unexpected `disconnected` is sent once per conversation and is
  suppressed until that agent speaks again. A terminal planned-cycle
  `disconnected` that closes the target union bypasses this mark. Entries remain
  and counters do not change on disconnect; without suppression a crash-looping
  wrapper would consume peer turns repeatedly.
- Cap ordinary notifications by conversation count and planned cycles by target
  pairs (both default to 50). Each notice produces two broadcasts
  (`wrapper:<peer>` and `agents:lobby`), so the cap prevents fan-out
  amplification. Log overflow rather than silently dropping it.
  `PlannedDisconnects.max_unreachable_notices/0` is the shared source for
  ordinary claims and planned snapshots. Retain a bounced target that already
  received `peer_reconnecting` so its close notice is guaranteed. Planned
  terminal handling marks and delivers only this bounded union and claims no
  additional ordinary target.

New IA to a destination with an active planned intent is rejected during server
preflight as `peer_reconnecting`. The reject updates no `ConversationStates`,
pane, or recipient delivery ledger. The active check and union insertion are
atomic in one `PlannedDisconnects.track_bounce` call. If closure wins first and
returns `:noop`, continue normal preflight and do not return
`peer_reconnecting` for a message that was not recorded. After 50 slots, an
unregistered pair is rejected as `peer_reconnecting_capacity` and is not added
to state. Its sender receives no `reconnecting` and has no contract to wait for
a later close notice; old wrappers treat the unknown reason as their generic
`isError=true` reject (only the new wrapper's fixed retry guidance is missing).
The wrapper normalizes the tool result to
`{peer_error: {code: "reconnecting", message, from}}` and neither retries nor
escalates until `reconnected`. Momentary delivery gaps outside the planned
window are issue #257.

Every planned state-machine exit (matching join, failure, timeout, operator stop,
disconnected-agent purge, or setup failure before runner relay) passes the same
target union to either `reconnected` or terminal `disconnected`. The existing
ordinary-claim rule—do not notify the same conversation again until it speaks—
remains; delivery gaps outside the planned window are out of scope.

### Return after an ordinary terminal disconnect

For an owner-checked terminal disconnect attributed to `agent_self/stop`,
`agent_self/crash`, or `unplanned/socket_lost`, the server can follow up with
one error-free `inform` per eligible recipient. It considers only the first
50 conversation/peer pairs that it notified with `disconnected` for that
outage, and checks that the original conversation is still open with both
participants. The terminal notice still carries the existing escalation
guidance. A send rejected while the peer is down adds no follow-up target.

A replacement wrapper must report its first accepted live state less than
60 seconds after the server adopted the disconnect. The server sends the
time it observed that state in the follow-up. Treat this as a past event
and check current peer state before retrying a send known to be rejected.
The existing planned join path still matches the lifecycle token. An
ordinary return needs no transition token.

Follow-ups are best effort. A server restart clears pending follow-ups.
Stops, deletion, or revocation before the relevant check can suppress them.
Delivery can race a later stop or conversation close. The ordinary
disconnect mark remains until the returning peer speaks in that
conversation. If it drops again before speaking, its return can be the last
notice the sender sees.

### Receiver handling

- For `api_error` and `auto_mode_unchecked`, the receiving wrapper adds the
  fixed advice above as local `peer_error.guidance` in synchronous results and uses the same advice
  in asynchronous text, including unattributed failures. Wire message/body
  and the unattributed warning stay unchanged. This is receiver advice,
  not an additional envelope field.
- When a `wait_for_response: true` waiter receives an envelope with `error`,
  return it as the reply in the same tool result. The sender distinguishes it
  from `reply_pending` by the presence of `error.code`.
- For asynchronous next-turn injection, include `error.code` in the injected
  text (SHOULD), preferably as `error=<code>` on the existing metadata line.
  The originating agent must be able to choose an action from the code.

## Input-bound reply contract

`stale_reply_basis` means the body was not admitted. Local origin/ticket errors report `send_not_attempted: true`; correction does not send a peer message. See [Input-bound inter-agent replies](reply-basis.md) for the exact contract.

When `stale_reply_basis` returns an empty `recovery`, no matching input is
available for inline recovery now. If an unused, unexpired authorization for
this exact origin/CID/peer and expected turn was already handed off in this SDK
turn, guidance tells the caller to copy `in_reply_to` and `reply_ticket` from
that earlier result for an intentional send. This includes an
[accepted-reply follow-up](reply-basis.md#accepted-reply-follow-ups).
No new ticket is issued or lifetime renewed, and no pending unread input is
inferred. Without a matching authorization, the empty result does not establish
delivery loss or rule out later confirmed input. Do not retry the failed send with its stale
basis on that conversation. Wait for a later confirmed input if peer input is
needed, or omit `conversation_id` and restate the available context in a new
conversation if it is enough to proceed. Oversized queued input and retained
folded input have distinct guidance; an oversized queued input can be answered
as a normal root reply with both `in_reply_to` and `reply_ticket` omitted, or
as a fold reply by copying both fields from the fold's `reply_authorization`.
The same route rule applies when a later confirmed input arrives after an empty
recovery: use the normal root form in the existing conversation, or copy both
fields if that input is handed off in a Claude fold.

`unbound_tool_call` identifies a call with no confirmed live wrapper input or
validated Claude SDK notification owner; `stale_tool_call`
identifies a call whose input has ended or been cancelled. Neither is a spent
ticket. The tool result says no message was sent and directs a new
confirmed input. A send the server accepted before its input ended is answered
with a [receipt](send-and-wait.md#a-send-accepted-before-its-turn-ended)
instead. Retrying that same call, changing its conversation ID, or
adding a ticket cannot repair an unbound origin. A Claude notification with
unknown task metadata is rejected rather than assigned the latest turn.

### Scheduled patrols in Claude Code

A Claude Code `/loop` wakeup on its own cannot authorize `send_to_agent`.
The scheduler injects a prompt inside the CLI. The wrapper receives no
confirmed input or validated task notification for it. Registering the
schedule in this session or repeating its exact text does not change that.

For a periodic check that needs to contact a peer:

1. Start from a confirmed operator instruction or incoming peer message.
2. In that turn, start a bounded Monitor that checks at the desired interval
   and emits an event when it finds something to report. For a single
   delayed check, a background Bash task can report on completion.
3. Send the finding only in an admitted turn. A validated Monitor event can
   start a new `inform` conversation. If the event joins a running turn,
   follow that turn's reply rules. A notification does not transfer the
   original conversation's reply rights to a different live turn.

This pattern relies on [native continuation ownership](../engines/claude-events.md#native-continuation-ownership).
It does not guarantee delivery on a timer. A task can time out or disappear
when its process exits. If ownership is ambiguous, the wrapper can
[stop](../engines/claude-events.md#recovering-a-fail-stopped-claude-wrapper).
After a refusal, wait for fresh confirmed input before reporting. Check
whether the task is still running before starting another patrol.

## Conversation tool errors

- `not_participant` covers unknown and non-member IDs alike.
- `conversation_closed` identifies a caller's retained tombstone. A repeat
  produces no additional notice.
- `conversation_active` means peer-done eligibility is absent. Use the
  normal done exchange or existing expiry. The shared close tool can return
  it from a complete list before shared approval; the server checks again
  after approval when the list is inconclusive or indicates peer done.
- `conversation_delivery_unconfirmed` means the evidence check could not
  establish handoff of every admitted ordinary input. For a supported
  recipient with pending input, wait for the handoff and check its outcome.
  If evidence was lost or the recipient cannot report it, use the normal
  done exchange or expiry. See [supported recipients](conversations.md#agent-conversation-tools-issue-382).
- `conversation_changed` means the open conversation changed after
  capture. List again and reassess before trying again.
- `stale_channel` means the caller no longer has an authorized channel.
  Rejoin with the current wrapper before trying again.
- `invalid_payload` means the request had invalid fields or unexpected keys.
  Check the tool schema before sending another request.
- `not_connected` means the wrapper has no joined channel. Wait for it to
  reconnect.
- `conversation_tools_unsupported` means the joined server did not advertise
  support. Use the normal done exchange until the server supports the tools.
- `stale_tool_call` means the close call lost its turn or its abort signal
  fired before send. Start a new tool call in a live turn if still needed.
- `conversation_list_unavailable` means the list reply could not be read or
  timed out. Retry the read to establish what is visible.
- `conversation_close_unconfirmed` means the request was sent and its
  outcome is unknown. Check retained rows with `include_closed` or use
  the operator view before retrying. Incomplete lists cannot prove absence.

## Native continuation proof errors

In the [Claude native continuation mode](../engines/claude-events.md#native-continuation-ownership),
`missing_native_proof_validator`, `native_proof_invalid`,
`native_evidence_damaged` and `stale_native_lease` are local refusals with
`send_not_attempted: true`. No message was sent. Retrying in that continuation,
changing conversation ID or supplying a ticket cannot create the missing native
proof. `native_evidence_damaged` stops the host only while a native turn holds
a lease; otherwise native continuations close for the rest of the wrapper
lifetime, ordinary input continues, and a send from an unowned root returns
`unbound_tool_call` at once. Wait for a new confirmed input; when admission
has fail-stopped, or to restore native continuations, relaunch or restore the
wrapper. A mixed snapshot batch is diagnosed as
`batch-basis-conflict` and grants no owner or partial claim consumption.
