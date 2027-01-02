---
title: Inter-agent delivery
status: provisional
last_updated: 2026-12-25
description: Inter-agent delivery contracts and compatibility.
---

# Inter-agent delivery

The structural type `InterAgentDeliveryStatus` is defined in
[@kaoiro/protocol](../../../protocol/src/index.ts).

## Dispatch-confirmation ledger (issue #237)

`ingress_stamp` records server acceptance, not confirmation that the receiving
wrapper read an SDK turn. Per-recipient
`inter_agent_delivery = {issued_seq, acked_seq, pending_since?, lost_count?, last_loss?, uncertain_count?, last_uncertain?}`
observes later dispatch confirmation and negotiated explicit retirement. It
retains no payloads and does not guarantee retransmission or delivery.

- For live/synthetic messages sent under a wrapper's delivery binding, the
  server adds a recipient-local positive `delivery_seq` to the outer
  envelope and advances `issued_seq`.
- A wrapper does not ack queue insertion or `receiveInbound` arrival. It confirms
  a contiguous prefix as `delivery_ack {delivery_seq}` when an actual SDK turn
  starts, or when intentional non-injection (consumed/terminal/stale) is fully
  classified, including terminal reclassification when a queued item reaches
  the peer dispatch or actual engine input boundary. Until then, a gap remains as `issued_seq > acked_seq`;
  `pending_since` is the timestamp of the first divergence.
  Recovery and waiter inputs follow the same
  [tool-result handoff boundary](reply-basis.md#inline-recovery-and-ownership).
- After a join `ok`, `ServerLink` does not issue a `delivery_ack` at or below
  the highest watermark it has issued since that `ok`, so the join-time resends
  of its replay owners collapse into one push. A push buffered by the Phoenix
  client before the join and flushed at `ok` is not counted. A wrapper that
  supplies a delivery identity holds an ACK while it knows it is disconnected
  and resends it once after rejoining under the same identity; the bundled
  Claude Code, Codex, and Antigravity wrappers all do. A wrapper that supplies
  no identity pushes while disconnected, so the buffered flush and the
  join-time resend can duplicate. The guarantee is the server's: a stale or
  duplicate watermark is a no-op.
- A join `ok` whose `inter_agent_delivery_incarnation` differs from the one the
  wrapper's recovery ledger was built under means the server no longer
  recognises that ledger's per-sequence state. `ServerLink` discards the
  ledger (its resend, duplicate filter, and pending gap) and starts a new one.
  This does not imply the sequence restarted from 0. A received input not yet
  dispatched when that happens may then be reported lost. A join that reports
  no incarnation keeps the current ledger. `ServerLink` also drops a
  `delivery_ack` above every sequence the current ledger has received or seen
  issued, so a late completion from the old space cannot poison the new one.
  That covers a wrapper without delivery identity only until the new space
  passes the stale value.
- `whoami`, `list_agents` entries, and the operator dashboard's
  `snapshot.deliveries` / `delivery_status` all read the same server ledger. An
  absent field means the recipient's ledger is **unknown**.

`transition_id` correlates session transitions and cannot identify a process because
a runner crash relaunch may reuse it. `ServerLink` joins with a
random per-process `delivery_generation`. WebSocket reconnects with the same
generation retain gaps. A different generation (reset/crash/explicit restart) is a
boundary that lost the old process memory, so the server atomically abandons old
gaps with `acked_seq := issued_seq`. The sequence remains monotonic; nothing is
resent to the new process.

A skip-v1 bind also mints a server-held binding token, persisted with the
recipient entry and returned only to the binding channel, which presents it
on every acknowledgement, resync, stage report, yield claim and terminate-time
retirement. A restart of the ledger process keeps the entry and the token, so
the bound channel continues without rejoining, while a channel of the same
agent and generation whose bind was superseded holds a token the entry no
longer carries and is rejected. A row written before the token existed, or
written back by an older server, carries no token and is rejected until the
wrapper rejoins. A call that lands while the ledger process is absent still
exits, and the wrapper reconnects.

### Negotiated gap recovery

The server requires the [delivery join fields](../protocol/channels.md)
and echoes `delivery_resync: "skip-v1"` on a successful join. This permits
explicit retirement of missing deliveries on envelope version `"0"`.
On a join reply without the echo, the wrapper records recovery as
unavailable and sends no resync requests.

The wrapper tracks receipt separately from dispatch. At rejoin, missing
sequences at or below the join's `issued_seq` are resynchronized immediately.
For later status updates, a 30-second grace period detects both trailing and
interior holes above the local resolved prefix. The grace cutoff is fixed
when the timer starts: newer sequences receive their own grace period.
Received inputs waiting for an SDK turn are never candidates. Immediately
before a request, candidates are checked again and quarantined; late copies
cannot enter an SDK turn while retirement is unresolved.

`delivery_resync` carries `generation`, `request_id`, `cutoff`, and sorted,
disjoint inclusive `missing_ranges`. Each request covers at most 256 sequence
numbers, all positive and at or below the cutoff. The server validates the
current channel owner, bound generation, negotiated capability, and
`cutoff <= issued_seq` before any mutation. It durably records retirements
and replies with the same `request_id`, `skipped_ranges`, and post-skip
`delivery` status; it also broadcasts the updated status. Repeated requests
are idempotent. A lost reply leaves the same request quarantined for retry,
including across rejoin. A replacement process never replays the old process's
messages, and an old channel cannot acknowledge or retire its replacement's
deliveries.

For negotiated recipients, `acked_seq` denotes a **resolved prefix**, which
can include explicit losses, not proof that every message was dispatched.
`lost_count` and `last_loss {at, first_seq, last_seq, count, reason}` distinguish
those outcomes. The dashboard also displays `uncertain_count` and
`last_uncertain {at, incarnation, generation, delivery_seq, reason}` separately:
the wrapper reported a possibly delivered Codex steer whose final inclusion
could not be proved. `uncertain_count` and `last_uncertain` survive stage-history
expiry and process incarnation replacement for this recipient ledger's lifetime.
`lost_count` and `last_loss` reset when the delivery generation changes. A retirement
behind an earlier received-but-unstarted input
does not move the prefix past that input. The wrapper applies the response's
skip ranges to its completion ledger and rebinds the post-skip prefix so later
completed turns can acknowledge again. A locally confirmed ack lost during a
disconnect is resent on rejoin.

For skip-v1 recipients the ledger durably retains minimal routing descriptors
(sender, conversation, turn, kind, mode and a mark for a validated
`turn_failure`), never message bodies or credentials. A missing legacy
descriptor is recorded as `untraceable`. The server never guesses its sender.
Each loss has a stable identifier derived from recipient,
ledger incarnation, generation and sequence. The incarnation is persisted and
changes after ledger deletion, so a recreated generation cannot reuse an ID.
The durable notification intents are written first, one object each, and the
skip that retires the sequences last. A crash between them leaves an intent
whose retirement never committed; the ledger deletes it on restart. For a
sequence already issued, the retirement's next run (the wrapper's resent
resync, a bind under another generation, or a disarm) writes it again; a
skip-v1 rebind under the same generation retires nothing. An issue-time
retirement (see the retired generation below) writes its intent before the
entry that issues the sequence, so a crash between them leaves a sequence
that was never issued: its intent is deleted and not written again, and the
send gets no success reply, as for any crash during an issue. Notifications
are dispatched outside the ledger process by a dispatcher that polls once a
second. A poll that finds one of the stores it calls (the delivery ledger, agent
states, planned disconnects, conversation states, or the ingress-order
allocator) between a stop and its restart skips that tick and retries on the
next one instead of terminating; a store that stops while a call is in flight,
or any other failure, still terminates the dispatcher, and its supervisor
restarts it. Completion compares the intent's
revision so an older dispatcher attempt cannot delete a newer loss of its
recovery notice. A lost response, a skipped tick or a dispatcher
restart may redeliver a notification with the same loss ID, which receivers
deduplicate against the latest 10,000 distinct loss IDs in FIFO order within
one wrapper process. Duplicate arrivals do not refresh that order. An older,
evicted loss ID is treated as a new notification if it arrives again.

The lost delivery determines who receives the report.

| Lost delivery | Who receives the report |
| --- | --- |
| Ordinary message, untyped error or `stale_delivery` | Sender |
| Marked `turn_failure` or its recovery warning | Original recipient |
| Server notice, including a digest | Original recipient |

An ordinary loss reports `delivery_lost` for a gap or `interrupted` for
retirement. Older wrapper descriptors without the mark retain sender routing.
The server cannot distinguish an old failure notice from an ordinary
`inform` by its kind.

If B reports a turn failure to A, the server warns A that B's notice may
not have reached A. It names B and the original conversation in the body.
The request outcome is unknown. Check the conversation before acting.
Do not resend automatically or reply to this warning. It is a separate
server `inform` with turn 0, no error and a status-only conversation ID
`server-turn-loss-<loss_id>`. The diagnostic stage row uses the original
conversation ID. The warning opens no conversation.

With `dispatch-v1` and `skip-v1` active at each delivery, A gets one logical
warning per lost notice. If A restarts again before acknowledging it,
the server sends the warning again with the same loss ID and a new
sequence. The replay limits above apply. A legacy binding without resync
stores no routing metadata, so it cannot guarantee this recovery.

Eligible connection changes and lost pages follow the
[reachability digest rules](conversations.md#digest-of-lost-reachability-notices-issue-1725).
Turn failures never enter that digest. The server can regenerate a closure
from a current tombstone. The generic fallback for other synthetic losses
carries `delivery_lost`, `synthetic: true`, the kind and the original loss ID.
Individual recovery notices retain that ID on further loss.

Server-generated notices, including `delivery_lost` and `work_notice`, bypass
intent admission, carry no `delivery_authority`, and consume no early quota.
They cannot grant yield. A wrapper-origin internal notice carrying
`delivery_intent` is rejected with `invalid_internal_notice`.

Normal sends reserve one of 1,000 unresolved metadata slots before conversation
accounting. A reservation is released when conversation preflight rejects or
its owning channel dies, and becomes routing metadata when the sequence is
issued. Full recipients reject with `delivery_backlog`: wait for recipient
drain and do not retry automatically. Rejection changes neither conversation
accounting, panes nor delivery sequence. Synthetic notices bypass this cap,
so 1,000 is not a strict bound on all metadata. Legacy recipients neither store
metadata nor enforce the cap. Active metadata is reclaimed on ack prefix,
explicit skip, retirement, generation change, disarm and deletion; notification intents
survive separately until dispatched. Generation changes explicitly retire
remaining descriptors as interrupted before reclaiming the old ledger.

A wrapper may explicitly retire received but permanently discarded, unstarted
inputs using `delivery_resync` with `reason: "interrupted"`. This is distinct
from missing-sequence detection: watchdog fail-stop preserves the active turn,
while retiring discarded queued batches and a frozen steer later proven to
have failed its precondition without an observed item. Possibly written steers
report an unknown outcome after settlement instead. Shutdown attempts retirement before
closing transport, bounded to five seconds; it cannot promise acceptance after
a broken connection. A subsequent generation bind retires surviving metadata.

Which Antigravity inputs are retired is in
[undispatched inputs](../engines/antigravity-events.md#undispatched-inputs-retirement-and-notices).
A retirement matches a bare sequence number on the current ledger, and the
ledger sends a request it only holds on the next join without a new check. A
request already sent can still be resent after a cut, and a join that omits
the incarnation on one side does not replace the ledger.

The server's notice for a retired ordinary peer delivery goes to that
delivery's sender: one `inform` with turn number 0 and error code
`interrupted` per newly retired delivery that still has a retained descriptor,
sent by a one-second flush while the sender is connected. It makes no promise
of immediate arrival. A retired synthetic server notice produces a recovery
notice for its own recipient under the rules above.

A terminal intentional disconnect (`operator`, `runner`, or `agent_self`) also
retires every unresolved sequence of the channel's exact owner and generation.
The owner/generation fence makes a stale terminate a no-op. The retirement and
its durable loss intents complete before the delivery-status broadcast, which
precedes the disconnected state, peer notice, and lifecycle entry. An
`unplanned/socket_lost` disconnect and a planned restart preserve the ledger so
skip-v1 reconnect recovery remains possible.

The retirement also marks the generation as retired in the persisted ledger
entry ([issue #1748](https://github.com/sakuraiyuta/kaoiro/issues/1748)).
Until a bind for that recipient under any generation, including the same one,
a disarm or a deletion clears the mark, each later delivery to it whose loss
reports to the sender is retired in the same ledger write as its issue. The
send is still accepted and recorded, the delivery is not pushed to the
recipient's wrapper, and a sender-addressed `interrupted` notice is queued
under the same rules as for a delivery retired at the disconnect. Its arrival
is not ordered with the send's acceptance reply. This is per delivery: the
disconnect notice is per conversation and keeps its own conditions, so a
sender can receive both for one conversation. Deliveries whose loss reports
to the original recipient (a marked `turn_failure`, server notices and
digests) are not retired at issue. A reconnect under the same generation
keeps them for resync, and a bind under another generation, a disarm or a
deletion retires them. The mark survives a restart of the ledger process.

The server writes recipient/sequence loss diagnostics without message contents. Recipient and sender panes can still contain the original accepted
envelope even though it was retired before dispatch; a later resend is a
separate displayed message. Loss counts reset at a new process generation.

The Claude wrapper emits `claude-code-lifecycle` diagnostic records for
`dispatch_queued`, `turn_start`, and `delivery_ack`, correlated by `agent_id`,
turn token and delivery sequence where available. `dispatch_queued` does not
prove SDK dispatch: an input arriving mid-turn waits for the current turn's
boundary. `turn_start` is emitted at the host's input-yield callback;
`delivery_ack` with `phase: "send_attempt"` records an attempted watermark
send, not server acceptance. The acknowledgement and turn-start records come
from the same callback, with the acknowledgement logged first. Server ledger
status remains the confirmation source. These records omit message bodies,
and diagnostic write failures do not change turn or acknowledgement control.

## Delivery intent and staged delivery (ADR-0063)

A wrapper that joins with `inter_agent_delivery_modes` and receives the `"v1"`
echo declares its early and yield mechanisms and reports per-sequence stages.
The server stamps the granted intent into the relayed payload and send result.
Stages are `accepted`, `queued`, `submitted` (with mode and the named handoff
event), optional `included` (evidence `ticket_used` in v1), `settled`,
`unknown`, `lost`, and, on query, `expired`; a yield also has a set-once
`yield_disposition`. Stage history is bounded and query-only, keyed by
`(recipient, incarnation, generation, delivery_seq)` and indexed by
`(conversation_id, turn_number)` for the sender. It remains separate from
`delivery_ack`: an out-of-order submitted sequence joins the resolved set, is
not retired or reported lost, and the prefix crosses it when earlier gaps close.
Stage changes are never injected into model input.

The wrapper reports stages only when the join
reply supplies the server-issued `inter_agent_delivery_incarnation`; it never
fabricates one.

For a Codex app-server turn, `turn_start_accepted` means the `turn/start`
response was received and validated (it carries a turn id). The wrapper
reports it once, after that response and before any turn notification is
consumed, so `submitted` precedes `settled` even when the terminal notification
arrived first. It does not claim the model saw the input, and it is reported
even after a watchdog fail-stop because the acceptance already happened. A
rejected or invalid `turn/start`, and an input skipped before dispatch, report
no `submitted`.

A `turn/start` that was possibly delivered but got no valid reply is reported
as `unknown`, not as a failure before handoff. The boundary is the request's
stdin write, read after the app-server child has closed: `writing` (called, no
callback yet) and `written` count as possibly delivered, while `unwritten` and
`failed` do not (a write error means the newline-terminated line was not fully
accepted, so the app-server cannot have run it; inferred from the framing, not
measured). Failing before the write, a
write error, and a JSON-RPC error reply to `turn/start` settle with
`failed_before_handoff`. A timeout, a lost connection or a malformed reply after
a possibly-delivered write ends on `unknown` and is never followed by `settled`,
because the server keeps one last-written `reason`. The wrapper does not find out
later whether the turn ran. The reason string is a free string; the current
values are `turn_start_timeout`, `turn_start_disconnected` and
`turn_start_invalid_response`, decided from the failure's typed cause. Only the
turn that was being started carries it: inputs still queued behind it were never
written and settle with `failed_before_handoff`. The asynchronous peer notice for
an unknown outcome carries the `timeout` code ("the peer may still be mid-turn,
wait before retrying"). This identifies uncertain handoff, rather than an
engine failure. It does not establish that the input was unprocessed;
`api_error` likewise does not authorize resending a failed turn's input
([API error advice](errors.md#receiver-handling)).

The server rejects an unknown `handoff` value with `invalid_delivery_stage`, and
the wrapper keeps a rejected report pending until the delivery identity changes.
Pending `queued` reports are coalesced by delivery identity, sequence and their
mode, reason and yield-disposition outcome/reason. Timestamp-only retries retain
the first report; a changed local queued decision is sent separately within
the same 4,096-report pending limit. Other stages retain their stage-only pending
key. The server retains the first queued timestamp and updates supplied mode
and reason on the same delivery record. A captured yield disposition is retried
unchanged; a conflicting later disposition is rejected. Queued reports do not
advance delivery acknowledgement or release early ownership.
Deploy the server before the runner, and if the server is rolled back to a
version that predates `turn_start_accepted`, roll the runner back with it.

If a work operation applies but yield-token issuance fails, the operation
receipt remains applied and early is only a fallback delivery mode. Recipient
capability and early-quota checks still apply, so the final send result can
grant early or normal with a downgrade such as `yield_token_unavailable`,
`recipient_legacy`, `unsupported_by_recipient`, or `early_quota`. The reply's
`delivery_authority.granted` and `delivery_authority.downgrade` give the final
result; the receipt does not store that downgrade. See [work authority and
operations](work.md#work-authority-and-operations).

### Close handoff evidence

Agent tool close checks each accepted ordinary message in both directions
using the stage record for its issued recipient, incarnation, generation
and sequence, then matches the sender, recipient, conversation and turn.
The read applies current stage retention. A missing, expired, lost,
uncertain or skipped record fails the check. Claude prompt/fold receipt,
Codex app-server root acceptance or observed steer item, and explicit
ticket-use inclusion can qualify. A response-first steer qualifies with
`handoff: "turn_steer_accepted"` after a `settled` report with reason
`turn_end`. The Codex wrapper emits that settlement only for a valid
response and a matching observed item without a conflict. The wire
record carries the wrapper's settlement rather than a separate item
proof. See the [steer probe observations](../../evidence/codex-app-server/stage2-steer-probes-2026-09-30.md#observations).
Bare steer acceptance, exec write and tool-result submission alone do
not qualify. The check establishes that close cannot discard a queued
input. It does not determine the outcome of the input's execution.

### Codex app-server early handoff

The app-server path writes a bounded peer input through `turn/steer` while its
current turn runs. The wrapper validates the current turn, ledger identity,
server grant, negotiated capabilities, permission and reset state, root
ownership, earlier early fallbacks, and per-turn steer limits before writing.
It can steer into its sender's running batch and overtake queued ordinary
peer roots, including in the same conversation. While host-queue peer roots wait,
two IA writes may overtake per token, within the three-IA/eight-total caps.
Progress follows the host queue's FIFO order and the per-token caps; two is
a tuning value that limits steer count, not the duration of a running turn.
Operator, synthetic and placeholder input still block IA, and operator
steering retains its queue guard. A declined or
unwritten input enters the root queue. An accepted response reports
`submitted` with `turn_steer_accepted`; a matching completed user-message item
can report `submitted` with `turn_steer_item_observed`. The item must carry the
request's `clientId` and exact text. Only both facts activate a reply ticket.
The IA coordinator keeps an admitted fallback at its original host arrival
position. It delivers that envelope as a single ordinary-format root, before
later same-peer batches and outside the coalescing cap. A terminal fallback
loses its slot without starting a root. If exact slot replacement fails, the
wrapper diagnoses and retires the unstarted delivery; skip-v1 recovery then
reports the loss to the sender. A reserved fallback is unavailable to inline
recovery and is always excluded from the unread advisory. Ordinary queued
input is counted independently.

The wrapper keeps one delivery obligation per token, incarnation, generation
and sequence even when several
steers share a conversation. At terminal, a corroborated input reports
`settled`; a possibly written input without both facts reports `unknown` and
is never resent automatically. A completed item before the RPC response is
retained until that response or a bounded timeout. A valid response after
terminal can reconcile delivery, but cannot activate a ticket. The wrapper
retains ordinary root failure obligations until every steer response or bounded
timeout is reconciled, then resolves the remaining obligations together. A
conversation with an [undecided send](errors.md#a-reply-in-flight-when-the-turn-ends)
of that turn resolves when the send is decided.
An incoming error notice can still run as a root and contributes no failure
obligation. Failure notices
from a negotiated sender identify the affected delivery sequences and peer
turns; a legacy notice is conservative and does not claim that a particular
sequence failed. Each notice class is split by incarnation/generation and
then into at most 16 strictly ascending sequences; a defensive duplicate
sequence starts another notice. Root-only tokens keep their unscoped
notices. A reply clears its owning CID root and only the steer named by
its exact ticket, with the existing possibly-delivered `unknown` behavior.
An overtaken ordinary root's plain reply may be stale if the later early
ticket was not used. A retained, corroborated steer supplies its body and a
fresh authorization inline in that rejection; retry with both fields from
that authorization. Wait for confirmed input only when no retained body is
returned. The server records a separate lifetime `uncertain_count` and
`last_uncertain` summary when an eligible unknown resolves a delivery gap. It
cannot independently verify the wrapper's write observation. Per-message
stage history expires after its retention window; the summary survives for
the recipient ledger's lifetime and resets when that ledger is deleted.

`yield` is downgraded to early steering when eligible; Codex has no measured
tool-boundary cut. Codex runs on `app-server` only
([Codex backend retirement](../../operations/codex-backend-switch.md)). Live per-agent policy
toggles need a revisioned server acknowledgement and are outside this phase.

### Claude native continuation ownership

The default [native continuation mode](../engines/claude-events.md#native-continuation-ownership)
changes how an independent native report obtains a root send origin. It does not
change server delivery modes, receipt acknowledgements, sender wait behavior,
early/fold selection or their budgets. Ordinary peer roots retain their existing
ownership. A native report folded into a live root cannot replace that root's
reply snapshot or create a second owner; an unproved fold grants no authority.

### Claude recipient handoff

The Claude wrapper advertises `early: "fold"` and `yield: "tool_boundary"` when
its launch ceiling permits, without the retired flag, list or file-key opt-ins.
It uses the mechanisms only after delivery modes v1 negotiation and the
per-agent policy fence. See [Claude delivery controls](../configuration/wrapper.md#claude-phase-2-delivery-controls).
A stored off row blocks new folds/cuts, but does not remove the declaration.
With an old server, the same process retains its last off fence across rejoin;
a fresh wrapper has no such memory. An unknown dashboard policy display on
that server is not proof that negotiated delivery cannot happen.
Old runners and wrappers can disagree between launch projection and live
capability during a mixed install; use the actual wrapper declaration and
server policy state for live delivery.
A Codex app-server wrapper advertises `early: "steer", yield: "none"`. An Antigravity wrapper declares no
delivery modes at join: the server sends no `inter_agent_delivery_modes` echo,
the wrapper treats the link as `legacy`, and messages queue (phase 4 is tracked by
[issue 567](https://github.com/sakuraiyuta/kaoiro/issues/567)). The Codex app-server
uses early peer steering only after the server echoes both delivery modes v1
and `notice_attribution: "v1"`, and only for a server-granted early input.
See [Codex app-server transport](../engines/codex-app-server.md#inter-agent-early-steering-adr-0063-phase-3).
Operator steering can delay injection of a queued peer batch by at most one
steer response time, because both share the wrapper's instruction chain. A granted early peer delivery can
bypass the same peer's ordinary turn queue to enter its live Claude `Query`;
Codex follows the same overtaking policy through `turn/steer`. Their caps
count different boundaries: Claude permits two urgent root overtakes;
Codex permits two IA writes in a running token while host-queue peer roots wait.
Ordinary peer batches remain serial. An operator early instruction without
attachments can also fold, without a peer reply ticket. Synthetic notices
never request early or yield. With a false ceiling or without the matching server
echo, root input retains its arrival order and phase-2 overtaking is disabled.
With negotiated mechanisms, old false/excluding inputs are ignored; stored
off fences in-flight acceptance while preserving operator-priority root order.

For a fold, the wrapper reserves a fold slot for the live turn,
then pushes text containing a correlation `fold_id`, a peer-input preamble,
provisional `reply_authorization` tickets for the latest ordinary turn from
each conversation and peer, and, when at least one ticket is present, one
reply-authorization guidance sentence immediately before the ticket lines. A
trusted `UserPromptSubmit` hook activates the one-use receipt only when its
session, host generation, `Query`, entire text digest, and still-live eligible
owner all match. That hook reports
`submitted` with `handoff: "fold_hook"`; the push itself does not. A matching
hook that instead starts a new root creates that root's input snapshot and
reports `handoff: "prompt_hook"`. Other combinations become `unknown` and
grant no send authority. The root owns its peer batch until it settles, so a
later ordinary batch from that peer cannot replace its reply obligation.
An unmatched hook containing a task-notification still passes through the
existing foreign-notification guard; knowing a `fold_id` does not preserve
send authority after a rejected notification.

`receive_held_input` can take an early lease that has not been pushed as a
fold. The fold re-reads its batch with `prepareInput` just before the push and
removes an emptied batch from the host queue without pushing, so the input is
not delivered twice and no fold slot or overtake is used. A pushed lease and a
yield candidate stay with the fold or cut
([taking held input](reply-basis.md#taking-held-input)).

A fold leaves the live turn's default reply snapshot unchanged. Its ticket is
bound to that turn, is single-use, and retires with the turn. Spending it
reports optional `included` with `evidence: "ticket_used"` and credits the
folded input to the completed-input ledger. A default-basis send after the
fold can receive `stale_reply_basis`; recovery re-hands the folded envelope
with `folded_earlier: true` and a fresh ticket at the tool-result boundary.
The wrapper retains at most 256 folded recovery bodies until ticket use, a
newer confirmed turn from the same peer and conversation, or a session-ledger
reset retires them. Capacity eviction drops the oldest body and records
`fold_recovery_capacity` with a count.

If a retained folded body is too large for inline recovery, `oversized_pending`
does not show that it is visible in the current SDK turn or that a fresh ticket
exists. Follow the source-specific guidance and wait for confirmed input when
the body is needed; do not infer visibility from a fold having happened before.

A granted yield is usable only when the live turn has input linked to that
work, no input linked to another work, and no operator instruction. The
wrapper reserves an urgent root boundary, asks the server for `yield_claim`,
and waits at most `yield_claim_timeout_ms` (default 2,000 ms). A refusal or
timeout leaves the message as early input and records a downgraded
`yield_disposition`; the recipient does not cut. After a grant, the wrapper
rechecks the same live owner, work eligibility, and overtake budget before
pushing `priority: "now"`. The running tool completes before the current turn
ends; the yielded message starts the next root. A transfer after a granted
claim does not revoke that cut.

For wrapper-fed Claude roots, an admitted MCP call keeps the cut waiting
until its SDK user tool result is received. A handler returning or a
PostToolUse hook alone does not release it. Permission-dialog waits are not
execution: a cut may abort an unstarted permission request with a definite
permission-aborted result, and a late allow cannot start that retired call.
This MCP fence covers root calls, including external stdio MCP; it makes no
additional promise about MCP inside subagents or SDK notification roots.

A granted cut reserves the push slot while it waits, without delaying its
claim or reporting a cut before an actual push. New peer early inputs stay
queued and may fold into a later eligible root. Operator early input that
cannot fold becomes an operator root; it is not retried as a fold. This is
the same distinction as an actual pending cut receipt. Operator interrupt
remains available. A stale reservation cannot block a different owner,
session, query, or host generation. The owning cut exchanges its reservation
for the actual receipt atomically.

MCP execution waiting does not consume the pending-receipt deadline. An
actual receipt already in flight during the claim still uses the original
single deadline and may cause receipt_wait_timeout; the reservation prevents
new folds from introducing a later competing receipt. Existing send timeout
and turn inactivity-watchdog limits still apply; there is no new total MCP
wait limit. If the old owner reaches its terminal before this reserved cut
is pushed, its queued urgent root records downgraded:no_work_input once.
Close or fail-stop retains existing cancellation behavior and does not
promise a successor root. A local policy change does not itself wake an MCP
wait: the reserved slot and claim may remain until MCP completion or owner
termination, even if policy is re-enabled before that next scheduler wake.

At most `urgent_overtake_limit` consecutive
urgent peer root boundaries (default 2) may pass an older ordinary one, and
at most `folds_per_turn` fold batches (default 3) may enter one turn. A fold
whose pushed receipt becomes void or unknown still consumes its reserved
slot; operator roots do not reset the peer overtake count.
If another fold receipt is pending after a claim grant, the scheduler waits
within one `pending_receipt_root_timeout_ms` deadline for successive receipt
decisions, then rechecks the owner and all folded work input before cutting.
The deadline is not extended by another fold, and the wait ends as soon as the
receipts are decided. A sender that waits for a response can set a shorter
limit of its own. Expiry reports `yield_disposition` as
`downgraded: receipt_wait_timeout`; the claim and its interval remain
consumed. A changed owner or eligibility downgrades the yield. One pushed text
is limited to ten peer messages and 16,384 UTF-8 bytes, counting its full SDK
user-message text, including the preamble, `fold_id`, any reply-authorization
guidance sentence,
and ticket lines. The sentence and its two-byte separator add 200 UTF-8 bytes
when at least one ticket is present; a fold with fewer than 200 bytes of
headroom can therefore exceed the limit. Oversized text stays in the root
queue; the attempted fold does not consume a turn slot or activate its tickets.
The final cut text is checked before `yield_claim`; when it is oversized, the
wrapper leaves the urgent item at its arrival position in the root queue, makes
no claim or early fallback, and reports
`yield_disposition: {outcome: "downgraded", reason: "oversized_input"}`.
`queued`, `submitted`, `included`, `settled`, and `unknown` are
separate stage reports. `delivery_ack` advances the recipient's delivery
ledger; it does not assert a Claude hook or completed model input.

After the old result, a pushed fold or cut receipt holds the next queued root
until its hook decides the receipt. A task-notification turn pauses the
`pending_receipt_root_timeout_ms` clock (default 30,000 ms); the pause count is
diagnostic. The limit counts only the time the clock runs, so with a pause the
whole wait can be longer. It is an upper bound: a hook normally decides well
within a second. If no hook arrives by the deadline, the receipt becomes
`unknown(root_hook_timeout)`, admission and tool-origin authority freeze,
the wrapper enters `error`, and queued root input is cancelled without
reaching the old `Query`. The pushed item F is `unknown` because its handoff
is uncertain. The queued item R is `settled(failed_before_handoff)` because
it was never handed to the engine; its cancellation kind is
`receipt_timeout_fail_stop`, and its sender receives a best-effort failure
notice. The timeout is counted in diagnostics.
Recovery needs a new wrapper process; a session reset inside the failed host
does not restore admission. The fail-stop aborts the CLI, so the wrapper can
exit and the runner can relaunch it; see [Claude fail-stop recovery](../engines/claude-events.md#recovering-a-fail-stopped-claude-wrapper)
for the steps and their conditions,
and [wrapper delivery controls](../configuration/wrapper.md#claude-phase-2-delivery-controls).

## Live delivery policy boundary

Off blocks new in-flight acceptances once its local fence is installed,
before the acknowledgement; input accepted before that boundary may still
reach the SDK after the acknowledgement.

Claude reads the shared controller in `AgentHost.pushLiveInput`, after text
formatting and size checks and before accepting a receipt or spending a fold.
Codex reads it in `CodexHost.#admitSteer`, before peer reservation and the
synchronous RPC start. An already accepted Claude receipt or started Codex
RPC keeps its existing outcome; policy changes never create another copy.

A local refusal preserves one queued root, reports `local_policy_disabled`
once under its original delivery identity, and reports subsequent root
handoff as normal. It does not acknowledge handoff at queue insertion, refund
a claimed yield token, change reply authority, or promote that refused item
when policy later turns on. Policy on does not bypass the applicable engine
ordering guards or reset per-turn limits.

See [policy negotiation and revision safety](../protocol/channels.md#per-agent-delivery-policy).

## Related topics

- [Message fields](messages.md).
- [Conversation lifecycle](conversations.md).
- [Dispatch and coalescing](../../architecture/inter-agent-messaging.md#dispatch-and-coalescing).
- [Approval flow](../security/inter-agent-tool-authorization.md#approval-flow-permission_broker-integration).
- [Companion tools](directory.md#companion-tools-wrapper-sdk-mcp).
- [Send and wait](send-and-wait.md).

## Input-bound reply contract

See [inline recovery and ownership](reply-basis.md#inline-recovery-and-ownership).

## Host launch ceiling

The [runner host ceiling](../configuration/runner.md#host-delivery-ceilings-and-defaults)
is resolved with the backend (and, for Claude, its legacy opt-ins) before wrapper join.
A false ceiling declares no in-flight mechanism on Claude/Codex; Antigravity
continues to omit its declaration. The register's launch metadata and the next
wrapper use the same applied snapshot. Live policy can narrow this declaration
but cannot widen it. Restart the host runner to apply changes to its ceiling.

### Permission synchronization expiry before dispatch

A negotiating wrapper retires the exact unstarted delivery batch when its
permission-sync wait expires. It does not acknowledge SDK dispatch or generate
a second wrapper-owned peer error. Existing `skip-v1` recovery preserves the
retirement across disconnect, reconciles skipped ranges and allows later ACKs
to advance. The server delivers the existing `interrupted` non-dispatch notice;
no new peer error code or server-first release is required with a server that
already supports permission sync and `skip-v1`. A server with permission sync
but without `skip-v1` cannot provide that reliability guarantee.

A server `turn_number=0` status/failure notice needs no reply to the server
and does not authorize immediate retry. If the original task still needs
delivery, confirm the original peer's state with `list_agents` and act under
the applicable operator/director instruction. The status notice itself is not
a new reply authorization; current footer and tool rules remain authoritative.
