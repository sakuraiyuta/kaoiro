---
title: "Codex app-server transport"
status: implemented
last_updated: 2026-12-29
---

# Codex app-server transport

Current implementation contracts, extracted from the package README. The
[backend architecture](../../architecture/codex-backends.md) links the neighboring contracts;
[ADR-0058](../../adr/0058-codex-app-server-turn-steer.md) retains the decisions and staged authorization.
Measured coverage and limits are in the [evidence record](../../evidence/codex-app-server/stage1-compatibility.md).

`AppServerRpc` runs the configured `engineExecutable` when one is given (the
runner's `engine_executable`, used by both the session and the startup
rate-limit probe); otherwise it resolves the native executable from the
installed, pinned Codex package. One continuous JSONL reader routes responses and notifications,
retaining split UTF-8 and a final unterminated frame. Child exit does not end
routing before stdout drains. Events arriving before a start response are
retained until its turn id is known; unrelated thread/turn notifications do
not enter that turn's stream. A completed stream drains its buffered terminal
before ending, even if the process subsequently exits.

EOF and request timeout fail pending operations and close the child. A submitted
request that loses its response has an unknown outcome; the transport does not
retry or replace the process automatically. Graceful shutdown (`shutdownTimeoutMs`)
defaults to five seconds before killing only the owned child; `CodexHost` overrides
this to 2000ms (issue #391) so the child's own SIGKILL escalation stays below the
runner's reset grace — see
[adapter-contract.md](adapter-contract.md#sigterm-handling-and-process-termination-timing).
RPC waits default to 25 seconds.
Stopping iteration detaches the consumer, not the running turn: admission stays
closed until its terminal event. The internal Host backend wires token-fenced
interrupt and immediate shutdown; the CLI composition is exercised below.

The reviewer is pinned to `user` and `experimentalApi` is false.
Thread start and resume, and every `turn/start` of a persona without
the approval opt-in, carry approval policy `never`; see
[Approval requests](#approval-requests-adr-0064). A server request that is
not routed receives JSON-RPC error `-32601` and an optional diagnostic without
its payload. The `stderrTail` accessor retains up to 16,384 characters for
diagnostics; callers must redact it before logging.

The wrapper sends `shell_environment_policy.set.CODEX_HOME` with a private
tool home on both `thread/start` and `thread/resume`. The app-server process
retains the state home for auth and sessions. Whether the final pinned native
binary applies the per-thread policy to a resumed thread remains a release
gate; a successful RPC alone does not establish the tool environment.

## Usage statistics

The wrapper and the runner model catalog probe leave `analytics.enabled`
to Codex. For the pinned Codex 0.180.0:

- When unset, the usage-event client may send to OpenAI with supported
  authentication. ChatGPT sign-in allows the full set of eligible events.
  API-key authentication allows only eligible plugin-related events.
- Built-in metrics stay off when unset on these app-server invocations.
- Setting `[analytics] enabled = true` enables built-in metrics as well.
  Statsig is the default metrics exporter, so this needs no `[otel]`
  setting and can send without an account signed in.
- Setting `[analytics] enabled = false` disables both usage events and
  built-in metrics. Custom OTLP collectors follow their own configuration.

Feature settings are separate. Codex 0.180.0 enables `statsig_gates` by
default. In builds with the client key, a signed-in app-server requests
settings at startup. With ChatGPT sign-in the initial request goes through
the OpenAI backend. With an API key the SDK contacts `ab.chatgpt.com`
directly. This path waits for sign-in if there is no account. The runner
also starts an app-server to list models, so even that short probe may
start a lookup.

Initialization uses the installation ID, app version, locale and OS name
and version.
With ChatGPT sign-in, the initial request also carries the sign-in
credentials and account ID, and the upstream source says the backend adds
account and user fields. With an API key, the source passes an anonymous ID
based on the installation ID, not the key.

After successful initialization the SDK normally refreshes settings every
ten minutes while running. One setting can change how the
Linux sandbox helper starts. To stop the lookup, set `statsig_gates = false`
under `[features]` in Codex's `config.toml`. Turning off analytics alone
leaves the lookup enabled. kaoiro leaves this choice to Codex.

These details come from the 0.180.0 source. Network traffic was unmeasured.
See the [event client](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/analytics/src/client.rs#L1148-L1159),
[metrics selection](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/otel_init.rs#L164-L175),
[feature initialization](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/statsig.rs#L47-L145),
[request headers](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/backend-client/src/client.rs#L381-L394),
[backend request](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/backend-client/src/client/statsig.rs#L15-L48)
and [lookup paths](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/statsig/src/evaluations.rs#L164-L372).

## Stored images and older versions

Codex 0.180.0 can store images outside the rollout when
`[features] rollout_image_blobs = true` (off by default).
With it enabled, 0.177.4 sent a different image on resume in the
[adoption checks](../../evidence/codex-app-server/pin-0.180.0-adoption-gates-2026-12-29.md).
Disabling the feature did not repair existing references. Review any such
history with the operator before
[crossing a native change](../../operations/runner-update-and-rollback.md#codex-native-changes).

## Answers to operator questions

A supporting initial join enables the three
[question tools](../inter-agent/operator-questions.md#shared-wrapper-tools)
on the Codex bridge. A waiting notice wakes the host to claim one answer
before its next input. History replay, resumes, earlier operator instructions,
wrapper notices, unsettled steers, placeholders, permission blocks or sync,
and a reserved reset take priority. After one answer a waiting peer goes
before another claim. A temporary block is checked again after 30 seconds.
Once the runtime closes or a foreign turn stops new turns, the host leaves
answers on the server.

The host reserves the next turn for ten seconds. Early instructions during
that wait queue behind the reservation. Once the wait ends the host can
continue. A late answer from the same connection joins the tail once.
The request expires after 60 seconds. Closing ends the wait immediately.

Each answer appears as a user log and starts a normal operator turn via
`turn/start`. Once it starts, normal steering rules apply to both operator
and inter-agent input. The wrapper reports `accepted` only after a valid
start response and retries unconfirmed reports by ID on rejoin. A
counter-question takes the same path, with its revision in the report. An
interrupt after the host picks the answer but before the write can leave
it at `handed_over`.
Check `my_questions` before acting on an answer with uncertain delivery.

Before a release, run the pinned Codex binary in a test session. Call
`leave_question`, end the turn and answer from the dashboard. Check the
app-server trace for one `turn/start` with the question ID and no
`turn/steer` carrying the answer. Check for one user log and confirm
`accepted` with `my_questions` after the start response.

## Operator steering (ADR-0058 Stage 2)

A Codex persona delivers an operator
instruction into the running turn with `turn/steer` instead of queueing it
when its stored policy is on (no opt-in: [wrapper configuration](../configuration/wrapper.md#codex-operator-steer-controls);
capability: [`operator_input_modes`](../protocol/channels.md#adr-0063-capability-and-event-contract)).
Only operator text whose delivered intent is `early` is eligible. Work notices,
session-reset notices and inputs with attachments queue. Inter-agent early
input has a separate [lease and admission path](#inter-agent-early-steering-adr-0063-phase-3).

`AppServerTransport.steer` takes the active-turn snapshot, calls the host's
`admit(turnId)` and writes `turn/steer {threadId, expectedTurnId, input,
clientUserMessageId}` in one synchronous section. `admit` is the only place
the admission guards decide: the current join's echo, an
older operator entry or placeholder in the queue, pending model, effort or
permission settings (including an unresolved permission sync after a join),
an abandoned turn, a session reset in progress or a queued reset notice, and
a cap of 8 steers per turn. A closed or stopped host never reaches `admit`:
closing the runtime is synchronous with every stop, and the runtime or
transport then refuses the steer as `closed`. A declined input queues with a `system` log line
naming the reason. While the start response of a turn is pending the input
waits for it once and returns to `admit`.

Each steer is one record with two independent sides: the response (accepted,
turn ID mismatch, precondition rejection, other error, or lost connection) and
the terminal (`turn/completed`, or a stream that ended without one). Each side
keeps only its first final event, and the record settles exactly once when
both are final. An input item carrying the steer's `clientId` counts only if it
arrives before the terminal. Outcomes: accepted and observed is `included`;
accepted but not observed is `unknown`; a precondition rejection is `requeued`
to the next `turn/start`; any other error is `refused` (also reported as
`instruction_rejected`); a turn ID mismatch or a contradiction is `unknown`.
Nothing is re-sent after an `unknown` outcome.

A precondition rejection creates an operator-order placeholder in the queue
in the rejection's own synchronous section; settlement only resolves it into
the requeued input or removes it. A later operator input therefore queues
behind the rejected one instead of being steered ahead of it.

Precondition rejections are classified from `error.data.codexErrorInfo.activeTurnNotSteerable`
and from the two measured `-32600` messages for an expected-turn mismatch and
no active turn; see the [Stage 2 probes](../../evidence/codex-app-server/stage2-steer-probes-2026-09-30.md).

## Skill mentions in a message

Codex reads a dollar sign followed by the name of an installed skill as a
request for that skill, anywhere in the prompt text. The text of a message from
another agent is part of the prompt. So a message that names a skill this way
adds that skill's instructions to the receiving agent's turn, even when the
sender only wrote about the skill.

kaoiro passes the text unchanged, because naming a skill is also how one agent
asks another to use it. Only skills installed for the receiving agent are
found. To write about a skill without this, leave out the dollar sign.

This was measured on `codex` 0.177.4 against a fake API: once each at the start
of the prompt, at the start of a line and in the middle of a line.

## Inter-agent early steering (ADR-0063 phase 3)

An app-server wrapper advertises `early: "steer", yield: "none"` at join. It
steers only a server-granted early peer input after both delivery-mode and
`notice_attribution: "v1"` echoes.
This path has a distinct per-sequence lease, reply ticket, write-state guard,
and three-write IA quota within the common eight-steer turn cap. An early
input can correct its sender's running batch and overtake that sender's
queued ordinary input, including in the same conversation. Its sender's
root waiting behind another token, an earlier early fallback, a same-CID
root owned by another token, or a legacy root without sequenced coverage
still blocks it. While host-queue peer roots wait, at most two IA writes can overtake
them per running token. This count is per write, is not refunded for
uncertain outcomes, and does not charge writes made before a host-queue root waited.
The host queue's FIFO order and per-token caps preserve progress; the tuning
value two limits steer count and gives no bound on turn duration.
Operator and synthetic entries and placeholders still block IA; operator
steering retains its guard against all queued input. A rejected steer keeps
its queue position through a placeholder owned by the IA coordinator. Each
rejected fallback becomes one ordinary-format root, regardless of the
coalescing cap, before later same-peer input. Terminal reclassification removes
the slot; failed replacement retires the unstarted delivery and emits a
diagnostic. Operator placeholders have separate ownership. An operator steer cannot bypass
the common pending-settings, approval, reset, foreign-turn, and watchdog
guards.

### When an early input is queued

A server-granted early peer input that is not steered writes one wrapper stderr
line, `[kaoiro] inter-agent early input queued: <reason> seq=<n> from=<sender>`.
An input granted as normal writes none, and a failing sink never changes the
delivery. The reason is one of:

| Reason | Meaning |
|---|---|
| `local_policy_disabled` | The local delivery policy does not allow early delivery. |
| `steer_not_negotiated` | Early steering is not enabled for this wrapper, or the join lacks the `early: "steer"` echo or `notice_attribution: "v1"`. |
| `invalid_delivery_identity` | The delivery has no conversation id or no valid delivery sequence. |
| `behind_queued_root_same_sender` | The sender's dispatched root waits behind another running token, or a dispatched root from any sender, including a batch of `server` notices, holds the same conversation. |
| `behind_earlier_early_same_sender` | An earlier early input awaits its fallback root. |
| `behind_open_root_same_conversation` | A root for the same conversation belongs to another token, including an owner awaiting reconciliation. |
| `behind_legacy_root_same_conversation` | The running root lacks delivery-sequence coverage. |
| `overtake_budget` | Two IA writes have already overtaken waiting host-queue peer roots in this token. |
| `too_large` | The formatted message exceeds 16,384 bytes. |
| `no_active_turn` | The recipient is idle; the input starts a turn. |
| `conversation_terminal` | The conversation has closed. |
| `delivery_identity_unavailable` | The wrapper has no delivery incarnation and generation yet. |
| `reply_authorization_unavailable` | The wrapper could not prepare a reply ticket. |
| `idle`, `turn_starting`, `behind_earlier_input`, `pending_settings`, `turn_ending`, `reset_pending`, `steer_cap`, `inter_agent_steer_cap`, `inter_agent_steer_unavailable`, `stale_delivery_generation` | The host's admission refused the steer; `behind_earlier_input` includes queued operator or synthetic input, a placeholder, or a pending precondition fallback. |

A steer request's valid response and a completed `userMessage` with matching
`clientId` and exact text are independent facts. Both must arrive before turn
terminal to activate its reply ticket. `submitted` can be reported from either
fact. A possibly written request without corroboration reports `unknown` and
is never automatically replayed; an unwritten request queues. A late response
may settle delivery evidence after terminal, but cannot activate a ticket.
The wrapper retains only activated bodies for bounded stale-basis recovery.
Sequence-scoped failure notices identify which peer turns were affected.
See [delivery status](../inter-agent/delivery.md#codex-app-server-early-handoff).

On the pinned binary the write and response order is based on the
app-server RPC and projected item stream
([native steer test](../../../wrapper/codex/test/app_server_steer.integration.test.ts)).

The transport records its bound thread and up to 256 turn IDs it started;
past that, the oldest ID is forgotten, so a late item of a turn started more
than 256 turns earlier in the same session would read as foreign. A
turn on that thread which this host did not start is foreign, whether it
appears with no active turn, before a start response names the host's turn,
or while another turn is active. Only `turn/started` and `item/*`
notifications are evidence of a running turn: after `thread/resume`, the
app-server sends thread-level notifications such as `thread/tokenUsage/updated`
carrying past turn IDs, and those are never treated as foreign. Every persona
records a `codex_foreign_turn` diagnostic line; an opted-in persona also stops
steering and refuses the next `turn/start`.

That refusal stops the host through the same path as a lost app-server
connection: the current turn finishes, the host enters `error`, and every
queued entry is discarded without being sent. A queued inter-agent batch,
including one that was about to start, settles once through the turn-end and
finalization callbacks with the stop as its error. An unanswered ordinary peer
input can produce a failure notice to its sender. Incoming error notices follow
the [error notice contract](../inter-agent/errors.md#sources-four-paths).
Queued operator input is dropped. Recovery is an operator session reset or
wrapper restart.

## Approval requests (ADR-0064)

An opted-in Codex persona exposes approval as a
mutable axis ([ADR-0064](../../adr/0064-codex-app-server-approval-requests.md);
opt-in: [wrapper configuration](../configuration/wrapper.md#codex-approval-axis-controls)).
Each `turn/start` carries the approval the runtime captured for that
execution (`untrusted`, `on-request` or `never`); the policy written is kept
on the turn's reservation and is the only policy the gate reads, so a
selection changed mid-turn cannot open it. A non-opted-in persona writes
`never`.

In the standalone trial (`KAOIRO_STANDALONE=true` in the wrapper's
environment) the axis is on without the opt-in, starts at `untrusted` and is
the only one advertised. The start line then reads
`approval=untrusted(initial,switchable)`, the initial value for a new agent. A
restored agent uses its saved choice, if any. Opening a thread carries `never`
there too. See
[ADR-0064 D6](../../adr/0064-codex-app-server-approval-requests.md#d6--the-standalone-trial-2026-12-17).

The separate bridge-tool gate for `request_session_reset` reads the same
normalized dispatched policy, bound to the host turn token, plus the latest
operator selection. Both must be `never` and permission state must be unblocked
to omit the operator dialog. Thus tightening applies to the next bridge call,
while loosening waits for the next turn. Calls without a live turn cancel;
missing policy on a live turn asks. This does not change command/file approval
routing below or the reset reservation's turn-boundary timing.

### Routing and admission

`AppServerRpc` hands every server request with a fresh typed id (`n:1` and
`s:1` differ) to the transport synchronously in wire order. A reused id, or
the request past 65,536 ids on one connection, fails the connection with
kind `protocol` and no answer, because any answer would carry an ambiguous
id. Nothing is evicted below the bound.

Each request becomes one record. Admission is this list, checked top to
bottom at receipt and again when the reservation's start is set:

| Rule | Condition | Result |
|---|---|---|
| 1 | method is not `item/commandExecution/requestApproval` or `item/fileChange/requestApproval`, or params are invalid | rejected (`-32601` if writable) |
| 2 | the connection has failed | dropped |
| 3 | `threadId` is neither the bound thread nor a direct child launched in the current parent turn | rejected |
| 4 | no turn reservation at receipt | rejected |
| 5 | the reservation was aborted by the host | parent dropped; child rejected |
| 6 | the reservation's own turn completed | parent dropped; child rejected |
| 7 | the `turn/start` response has not arrived | held |
| 8 | the start failed, or a parent request names another turn | rejected |
| 9 | gate closed: no opt-in, or the turn's policy is `never` | rejected |
| 10 | otherwise | pending: shown to the operator |

A direct child is identified only by the current parent turn's native spawn
notification. Requests from grandchildren, children launched in earlier parent
turns, or requests received before identification or after the parent ends are
rejected. Child dialogs use `codex:subagent:command_execution` or
`codex:subagent:file_change`, and omit the inactivity estimate. Child change
snapshots have a separate allowance from the parent's snapshots.

The reservation's facts only accumulate: `aborted` is set by the host before
it aborts the turn (operator interrupt, watchdog interrupt or fail-stop,
close); `terminal` is set when the reservation's named turn completes, on the
wire or while the buffered window is replayed; `start` is set once. A
`turn/completed` for another turn or on another thread sets nothing.

### Record states and events

Events: `R` receipt, `Kn` / `Ku` the start named a turn / ended without one,
`S` `serverRequest/resolved` for the id, `T` the reservation's terminal, `F`
connection failure (a duplicate id is `F`), `A` host abort, `D` operator
decision, `X` deadline. The first event that leaves a live state wins.

| State \ Event | R | Kn / Ku | S | T | F | A | D | X |
|---|---|---|---|---|---|---|---|---|
| absent | admission | fact only | ignored | fact only | fact only | fact only | cannot happen | cannot happen |
| held | cannot happen | admission | dropped | cannot happen: a named start re-admits held records first | dropped | dropped | cannot happen | cannot happen |
| pending | cannot happen | cannot happen: the start is set once | dropped | parent dropped; child replied (`decline`) | dropped | parent dropped; child replied (`decline`) | replied (`accept` / `decline`) | replied (`decline`) |
| replied, dropped, rejected | cannot happen | ignored | ignored | ignored | ignored | ignored | ignored | ignored |

A write happens on `D`, `X`, a rejection, or `T` / `A` for a pending child. A pending record that is
dropped aborts its broker request, which clears the dialog. The measured
0.156.1 order after an interrupt is the terminal, then `serverRequest/resolved`
([Stage 3 evidence](../../evidence/codex-app-server/stage3-approval-probes-2026-09-30.md)),
so the record ends on `T` and `S` is ignored.

### The reservation window

`#endReservation` is the only exit of the window between reserving a turn
and learning its id. It runs once, synchronously, before the error of a
failed start is rethrown and before another start can reserve (the
`AppServerPermissionSuperseded` retry included):

- It judges every deferred turn evidence item (`turn/started`, `item/*`
  notifications and `item/*` server requests) with the issue #366 predicate.
  An unnamed ending names no own turn, so evidence for any unknown turn is
  foreign.
- For a named start it sets `terminal` if the buffer holds that turn's
  `turn/completed`, sets `start`, re-admits held records, and only then is the
  buffer replayed. The active turn stays until its terminal is delivered.
- An unnamed start (JSON-RPC error, or a failure before `turn/start` is
  written) rejects held records; a connection failure drops them. Both
  release the active turn.

Notifications buffered before the `turn/start` response are bounded at
4,096; the next one fails the connection (`protocol`) instead of evicting,
because the buffer is the source of the terminal fact.

### Operator path

The shared `PermissionBroker` shows a pending record in the single
`pending_permission` slot ([ADR-0022](../../adr/0022-pending-permission-authoritative-source.md))
with `tool_name` `codex:command_execution` or `codex:file_change`, or
`codex:subagent:command_execution` or `codex:subagent:file_change` for a
direct child. The input is `{command, cwd, kind, reason?, command_actions?, network?, approval_id?}`
or `{item_id, reason?, grant_root?, changes? | changes_unavailable}`. Parent
requests may also include `inactivity_limit_ms`. `changes` comes from the latest
`fileChange` item snapshot keyed by `(threadId, turnId, itemId)` of the request itself: an item
id is not assumed unique across turns, so a late item of another turn, before
or after the start response, never supplies or overwrites it. The named parent
turn's items have a limit of 256; direct children share a separate limit of 256
per parent turn. Parent items received in the reservation window are taken from the bounded window buffer when the start
response names the turn, and later items at wire receipt. Other parent turns
never take that budget. Without a matching snapshot the input says
`changes_unavailable`.
Over 16 KB, the reason, the approval ID and the command or changes are all
dropped, and the request is
[truncated](../protocol/permission-requests.md#truncated-requests).

The broker's settle runs the record's callback before the slot changes and
reports the cause: an operator allow writes `accept`, a deny `decline`, a
deadline `decline`; a broker abort or close writes nothing. On parent interrupt
or completion, the router writes `decline` for each pending child request.
`decline` carries no message. The experimental API capture on 0.180.0
includes `availableDecisions` without `decline`. Codex honored the
`decline` response. The wrapper uses the stable API.
There is no deadline unless `permission_timeout_ms` is configured. The
turn watchdog stays active, so an unanswered request ends with its turn at the
configured general inactivity limit. The parent request dialog states that
limit when supplied.
See [watchdog progress and protected work](codex-app-server-events.md#watchdog-progress-and-protected-work).

Not offered: `acceptForSession`, policy amendments, `cancel`,
`item/permissions/requestApproval` (always `-32601`), and elicitations. The
bridge tools raise no server request under `on-request` or `untrusted`
(probes P4a/P4b), so they keep their own operator gate.

### When a command needs a second decision

In the [Linux checks](../../evidence/codex-app-server/pin-0.180.0-adoption-gates-2026-12-29.md)
on 0.177.4 and 0.180.0, a parent command tried to write outside the workspace
under `workspace-write` without asking for escalation. The sandbox refused it.

- With `never` (default) or `on-request`, neither version asked for approval.
  In 0.180.0 the failed command also appears as an item. With `on-request`,
  expand the shell result to see the exit code. The turn can still succeed.
- With `untrusted` and the first request allowed, either version can fail
  without retrying. If Codex retries outside the sandbox, 0.177.4 can use
  the first approval. In 0.180.0 it asks again before that retry. The new
  request has the same command and item ID, a different request ID and an
  `approval_id` in the input.
  Read each request before you answer it. The dashboard does not let a
  repeated press allow the retry. A new press does, one second after the retry
  appeared and one second after the last press on Allow.

An explicit escalation request or an outside patch could write outside
after one approval under either `on-request` or `untrusted` in both versions.
Deny the first request if the input is too large to inspect. Codex then gets
`decline` for that command.

If you allowed the first request and Codex asks again to retry outside the
sandbox, an input over the limit hides the reason and the `approval_id` of the
retry too. Both requests then show the same text, so you cannot tell from it
that this one runs outside the sandbox.

A session without the Codex sandbox, including the trial, cannot rely on a second
prompt after a sandbox refusal.

## Live delivery policy acceptance

`CodexHost.#admitSteer` reads the CLI's shared controller before reserving peer
reply obligations or spending steer counters. It rechecks after turn/start
readiness, so a policy applied while waiting prevents the RPC. A local denial
uses `local_policy_disabled` and preserves one normal root. Started RPCs keep
their existing response/item reconciliation, definite precondition fallback
and possibly written unknown outcome. Policy changes do not reset limits or
relax queue, ownership, reset, settings or foreign-turn guards. See
[policy negotiation](../protocol/channels.md#per-agent-delivery-policy).

Codex reports an interrupted terminal caused by the turn watchdog as
`watchdog_interrupted` to peers and in the operator result. An operator or
unattributed interrupt retains `interrupted`. A watchdog fail-stop does not
invent an interrupted terminal.

The `watchdog_interrupted` peer notice requires a server that accepts the same
code and fixed message. Deploy the server before the new wrapper using the
[coordinated update procedure](../../operations/runner-update-and-rollback.md#coordinated-server-and-wrapper-updates).
An old server rejects the new notice; peers receive no notice. Roll back the
server and runner as a matched pair before restoring wrappers.
