---
title: Antigravity events
description: How the Antigravity host runs agy over ACP with one process per input, and how ACP updates, the prompt response and stop routes map to kaoiro events and turn outcomes.
status: provisional
last_updated: 2026-12-27
related: [protocol, antigravity-adapter]
---

# Antigravity events

The `antigravity` engine hosts `agy acp` (Agent Client Protocol) with one
`agy` process per input. The decision and the measurements behind it are in
[ADR-0078](../../adr/0078-antigravity-over-acp.md) and
[ADR-0080](../../adr/0080-antigravity-native-permissions.md). The cell
mapping, the relay of `agy`'s asks, hooks, kaoiro tools, retirement and known
limitations are in
[Antigravity tools and permissions](antigravity-tools-permissions.md).
Unless another file is named, the code is
`wrapper/antigravity/src/host.ts`.

## Definition

### Main API and process model

```text
agy acp --add-dir <customization tree> [--sandbox | --dangerously-skip-permissions]
```

- The flags and the session mode come from the input's cell
  ([cell mapping](antigravity-tools-permissions.md#cell-mapping)): `--sandbox`
  for `read-only` and `workspace-write`, `--dangerously-skip-permissions`
  only for `danger-full-access` + `never`. `agy` asks through
  `session/request_permission`, and [the relay](antigravity-tools-permissions.md#the-relay)
  answers.
- The child is spawned detached, in its own process group, in the agent's
  cwd. Its environment is the wrapper's with the agent marker, the
  [non-interactive tool variables](antigravity-tools-permissions.md#tool-children-prompts-disabled-absolute-tool-deadline-issue-350),
  and `KAOIRO_GATE_SOCKET`, `KAOIRO_GATE_NONCE` and `KAOIRO_GATE_DEADLINE_MS`
  for the Stop hook; `CODEX_HOME` is removed. Its stderr is drained, not
  forwarded.
- **A generation serves one input.** A generation is one `agy acp` process
  with its ACP connection, gate socket and kaoiro tool host. Every input gets
  a new generation, which is retired once the input settles. The next
  generation is spawned only after the previous process exited, so no
  process, tool host or bearer is shared between inputs.
- **Start sequence**, for every input, in this order:
  1. wait until the previous process exited, then for permission
     synchronization; capture a staged permission switch
     ([evidence](#permission-switch-evidence)); a cell `agy` cannot run ends
     the input here
     ([refused selections](antigravity-tools-permissions.md#selections-agy-cannot-run));
     then read `agy`'s own MCP settings: a server named `kaoiro` there, a
     disabled one included, ends the input with
     `antigravity_mcp_name_taken`, and settings that cannot be read add a
     warning line
     ([another server named kaoiro](antigravity-tools-permissions.md#known-limitations));
  2. make a new customization tree; start the kaoiro tool host and the
     gate socket;
  3. check `agy`'s hook list and refuse the start on a mismatch
     ([hook list](antigravity-tools-permissions.md#hooks-and-the-hook-list));
  4. spawn `agy acp` without `GEMINI_API_KEY` in its environment;
     `initialize`; when `antigravity_api_key_file` is configured, read the `0600`
     key file descriptor (or fail closed as `antigravity_auth_required` before
     probe/spawn without exposing file contents) and call `authenticate` with
     `methodId: "gemini-api-key"` and `_meta: { apiKey }`; then `session/new` with
     the cwd, the kaoiro MCP server and the persona prompt with the wrapper's own
     lines ([system-prompt equivalent](../../architecture/antigravity-adapter.md#system-prompt-equivalent-persona-personality-injection))
     as `_meta.antigravity.systemPrompt.append`, or
     `session/resume` with the session ID, the cwd and the MCP server;
  5. apply the model and level ([models](#models-effort-usage-rate-limits)),
     then the cell's mode with `session/set_mode` (none for
     `danger-full-access` + `never`); a refused mode fails the start with
     `antigravity_mode_unavailable`;
  6. wait for an authenticated `tools/list` from `agy` until 15 s after the
     attach response (one already received counts), else the start fails,
     also while the model step is still pending;
  7. run the inter-agent `prepareInput` check, which may skip the input
     (no prompt, no result);
  8. hand one `session/prompt` with the input text, unchanged, to the ACP
     client; the prompt's window opens when its line's write begins. Unless
     the text is the operator's, a block of one space goes before it: `agy`
     searches only the first text block for its own commands, so a message
     from another agent or a notice does not start one
     ([measured](../../evidence/antigravity/agy-1.6.4-prompt-blocks-2026-12-26.md);
     a later `agy` may search more).
- **One prompt at a time.** Inputs are drained in order; the next prompt is
  written only after the previous input settled. The CLI logs the operator's
  text once to record receipt. It [rejects instructions with
  attachments](attachment-rendering.md) before queuing a prompt.
- **Start ownership.** An input owns its start until its first stop, the
  readiness bound above, or its settlement. Afterwards no further start step
  begins, no further `initialize`, `session/new`, `session/resume` or
  `session/set_config_option` is sent, and a step that completes late writes
  nothing: no permission capture, session ID, recovery record or model
  outcome; a listener it opened is closed. Steps 7 and 8 run in one block:
  ownership is checked before `prepareInput` and again after it returns,
  so a stop during the check settles the input by that stop's route (an
  interrupt gives `interrupted`), even when the check skipped the input.
- **The window** of a prompt runs from the start of its `session/prompt`
  line's write until the input settles. Before it (the start, and a prompt
  still queued behind an earlier write) and after it (retirement), activity
  is not projected onto a turn.

### ACP updates and their classes

`wrapper/antigravity/src/acp_events.ts` classifies each `session/update`:

| Class | Updates | Handling |
|---|---|---|
| activity | `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update` of the generation's session | In the window: projected (below) and counted as watchdog progress. Outside: an `out_of_turn_event` record with the kind and call ID only |
| control | `available_commands_update`, `usage_update`, `config_option_update`, `current_mode_update`, `session_info_update` | In the window, counted as watchdog progress. A `usage_update` there also sets the [context usage](#context-usage); the others are never projected |
| other | any other variant, and any update whose `sessionId` is not the generation's session | An `out_of_turn_event` record `other:<variant>`; never projected |

- Tool updates of the generation's own session also record each call for
  [the relay](antigravity-tools-permissions.md#the-relay), in and outside the
  window.
- `session/request_permission` is answered by the relay
  (`wrapper/antigravity/src/permission_relay.ts`); outside the window it is
  also recorded and answered `cancelled`. Any other request from `agy` has
  no handler, and the ACP SDK
  answers it with a JSON-RPC error. Every other incoming line, in and
  outside the window, leaves one `out_of_turn_event` record by its form
  only, and is never projected: `other:<method>` for a request or
  notification (`other:unnamed` without a usable method name; a request
  named `session/update` or a notification named `session/request_permission`
  is recorded too), `unknown:batch` for any JSON array, after which the
  client closes the connection, `unknown:oversized` for a line over 4 MiB,
  and `unknown:malformed` for anything else. A last line without a newline
  counts as a line.

### State derivation

| Observation (in the window) | kaoiro state and log |
|---|---|
| `send()` accepts input while the agent is at rest | `sending` |
| `agent_message_chunk` with text | `thinking`; the text accumulates into an `assistant` log entry, flushed before the next tool entry and at settlement |
| `agent_thought_chunk` | `thinking`; no text is logged |
| `tool_call` | `tool_running`; a `tool_use` log entry with the call ID, the vendor's `name` (else the ACP `title`) and `rawInput`; the call's per-tool deadline starts when one is configured |
| `tool_call_update` `completed` or `failed` | `tool_result`, back to `thinking` once no call is pending; text and resource-link titles form its output in arrival order; without text parts, a non-empty `rawOutput.output` takes precedence over resource-link titles; linked files are not opened; the call's per-tool deadline, if any, ends |
| A relayed `agy` ask or a kaoiro tool approval waits for the operator | `waiting_permission` with `ext.pending_permission` while at least one wait is open; `tool_running` after the last one ends |
| `ask_user_question` waits for the operator | `waiting_question` with `ext.pending_question` |
| A Stop hook request | answered by [the Stop answer](antigravity-tools-permissions.md#the-stop-hook-answer); no event |
| Outcome success | `done`, then `waiting_input`; a result log entry with the prompt's reply text |
| Outcome error | `error`, then `waiting_input`; a result log entry with `is_error`, `error_subtype: error_during_execution` and `error_detail` |

`AntigravityHost` sends a `state_change` envelope when it differs from the last
published one in anything other than `ts` (state, `ext`, or header fields),
when a one-shot `ext.switch_error` notice is present, or when at least 30 s
(`STATE_CHANGE_REFRESH_MS`) have elapsed since the previous publish. Streamed
`agent_message_chunk` and `agent_thought_chunk` updates within the 30 s window
keep updating the machine state and watchdog progress (`onTurnProgress`), but
collapse into a single `state_change` envelope. Once 30 s have elapsed, the
next chunk re-publishes `state_change`, keeping the server's `last_activity_at`
fresh during long streaming stretches while silence with no incoming events
still produces no envelopes
([issue #632](https://github.com/sakuraiyuta/kaoiro/issues/632)). The server
keeps the latest `state_change` per agent and `WrapperLink` re-sends its last
pushed one on reconnect/rejoin, so latest state is unchanged.

When the attached session ID differs from the last one announced, the host
reports it to the server and the CLI prints one
`[kaoiro] transcript: agent=… engine=antigravity session=… path=…` line on
stdout.

### Delivery acknowledgement

- The ACK (`onTurnStart`) is emitted once per prompt, on the first of: the
  write callback of the `session/prompt` line succeeding; the prompt's
  response, including a JSON-RPC error response; or first-seen activity in
  the window (a message or thought chunk, or a tool update with a call ID
  not seen before). Control updates do not confirm. The ACK acknowledges the
  turn's inter-agent deliveries
  ([delivery](../inter-agent/delivery.md#dispatch-confirmation-ledger-issue-237)),
  writes the `turn_start` lifecycle record and starts the turn watchdog.
- With no confirmation within the pre-ACK bound (the watchdog's inactivity
  timeout), the input is stopped by route `pre_ack`. A write that failed or
  a connection that closed before any confirmation also fails the input.
  These inputs fail as `antigravity_delivery_unconfirmed`, with
  `receipt_unknown` when the prompt line was attempted; nothing is resent.
  A prompt still queued behind an earlier write at the pre-ACK bound was
  never attempted: it settles unread, without `receipt_unknown`, and a
  captured permission switch fails with `restart_failed`.
- An input that ends before its prompt write begins is never acknowledged.
  Whether its deliveries are retired, and whether the sender hears from the
  server or from the wrapper, is decided in one place:
  [undispatched inputs](#undispatched-inputs-retirement-and-notices).
- A confirmation after the input settled has no effect. A write failure
  after the ACK does not withdraw it; the ACK does not promise a result.

### Undispatched inputs: retirement and notices

An input is undispatched when it ends, through an error or an operator
interrupt, before its prompt write begins: a start failure of any kind (the
start-failure details under [turn outcome](#turn-outcome)), an operator
`interrupt`, a connection that closed before the line was written, or a
`pre_ack` expiry for a prompt still queued behind an earlier write. Its
`delivery` is still `pending`. When a prompt had already been handed to the
ACP client, the process's input is closed before the report, so no byte of it
is written afterwards; a start failure never hands one over, and its process,
if one started, is retired after the end is published. The host marks inputs
for the CLI with the turn-end fields `undispatched` and `preDispatchRefusal`;
which input carries which is in the table below.

`preDispatchRefusal` means one of four refusals:
`antigravity_unsupported_permission_cell`, `antigravity_mcp_name_taken` and
`antigravity_customization_unavailable` (all before any process starts), and
`antigravity_mode_unavailable` (refused by `session/set_mode` after the process
attached). All four end before the prompt write.

This table is the one statement of which batch is retired and what the sender
gets; other pages refer to it. An envelope is *admitted* when its delivery
identity was captured on arrival with a known incarnation and is still the one
the ledger serves while the link is joined. The ledger is *ready* when it
supports skip-v1, is joined and idle, and its socket and channel are up
(`ServerLink.deliveryRetirementReady`).

| Input | Retirement call (`cli.ts`; branches of `onTurnEnd` and `retireUndispatched`) | Sender gets | Pinned by (`cli_pre_dispatch_retirement.test.ts` unless noted) |
|---|---|---|---|
| Permission sync expiry (not flagged `undispatched`) | the helper retires the batch's envelopes, if any, with no check, with or without skip-v1 (`onTurnEnd`, first branch) | no wrapper notice | "a permission-sync expiry keeps its own behavior" |
| One of the four refusals, skip-v1 negotiated | called on every envelope with no identity or readiness check, also while the link is down, the ledger is busy or the identity is absent (`retireUndispatched`, the refusal call); the ledger takes it | the server's notice; no wrapper notice | "is retired with no identity or readiness check" |
| One of the four refusals, no skip-v1 (the call returns `false`) | called, refused (`retireUndispatched`, the refusal call) | the wrapper's one classified notice per unanswered conversation; the sequence stays unretired | "without skip-v1, one of the four existing refusals sends the wrapper's one notice" |
| Any other undispatched input, no envelope admitted (null, other or replaced incarnation, link down, never captured) | none (`retireUndispatched`, before the call) | the wrapper's notice; the sequence stays unretired | "a held start that fails after a rejoin", "with the link down at the failure", "an unknown identity is refused at once" |
| Any other undispatched input, an envelope admitted, the ledger not ready | none (`retireUndispatched`, before the call) | the wrapper's notice; the sequence stays unretired | "a ledger that cannot put the request on the wire now is not asked"; the readiness conditions in `core/test/transport.test.ts` ("deliveryRetirementReady") |
| Any other undispatched input, an envelope admitted, the ledger ready | called on the admitted envelopes (`retireUndispatched`, the checked call); the ledger takes it | the server's notice; no wrapper notice | "an envelope admitted under the identity the ledger serves is retired when the ledger is ready"; `cli_delivery_composition.test.ts` "retires the exact sequence of an older start failure" |
| The same with a mixed batch (a coalesced batch that spans a rejoin that changed the incarnation without the server retiring the old generation) | called on the admitted subset | the server's notice for it; none for the other conversations, which are cleared silently | none (the identity predicate is unit-tested in `agent-common`) |
| An empty batch (already resolved elsewhere) | none (`retireUndispatched`, the empty-batch return) | nothing from this path | none |
| Not undispatched (the prompt write began; `close`, `fail_stop` or a rejected `send`) | outside this table | the ordinary error path; those three have their own owners and are not retired by this rule | "an ordinary failure after the write began is untouched" |

The server's notice is described under
[delivery recovery](../inter-agent/delivery.md): its granularity, its timing
and the fact that it promises no immediate arrival. Limits that hold for every
retirement, the earlier ones included: a request already on the wire is resent
by the ledger as the same request after a cut, and a join that omits the
incarnation on one side does not replace the ledger. A failure that leaves the
sequence unretired (the wrapper-notice rows) can keep later ACKs held until the
process restarts.

### Turn outcome

The outcome is decided once, when the input settles, by the first row that
applies. A later interrupt, update, fault or process exit does not change
it.

| Row | Condition | Outcome |
|---|---|---|
| 1 | The host closed (close or watchdog fail-stop) | Stale: no result is published. After close the turn end carries no error; after a fail-stop nothing is published for the active input |
| 2 | The input's customization tree changed (checked at settlement once a process started) | Error `antigravity_customization_tampered` for this input only |
| 3 | An operator interrupt targeted the input | `interrupted` |
| 4 | The start failed | Error with the start-failure detail (below); `permission_sync_timeout` has its own result |
| 5 | Delivery was never confirmed | Error `antigravity_delivery_unconfirmed` |
| 6 | The per-tool deadline expired, when one is configured | Error `tool_timeout` |
| 7 | The child process reported an error | Error `antigravity_cli_process_error: <detail>` |
| 8 | The connection closed, or the input was stopped, with no response | Error `agy_exit_without_result` |
| 9 | A JSON-RPC error answered the prompt | Error `antigravity_auth_required` for the captured `-32000` "Authentication required", else `antigravity_api_error: <message>` |
| 10 | The stop reason is `end_turn`, and the session's last Stop in the prompt's window said `ERROR` | Error `antigravity_turn_failed: <message>`, or without the message when it has no text |
| 11 | The stop reason is `end_turn` | Success |
| 12 | Any other stop reason | Error `antigravity_stop_reason:<reason>` |

A relayed denial or a native rejection ends `agy`'s turn with `end_turn`
(row 11), not with an error.

`agy` also answers `end_turn` when its loop failed: after its own retries of a
503 or 429, on another API or connection error, a safety block or an exceeded
output limit. The error is then in the reply text, and only the Stop hook says
that it is one ([measurements](../../evidence/antigravity/agy-1.5.32-loop-errors-2026-12-25.md)).
A subagent's Stop does not count, nor does a text that quotes an error. If the
hook fails or times out, the turn is shown as completed.

A waiting inter-agent sender gets `interrupted` for row 3, `receipt_unknown`
for row 5 when the line's write began (whatever its size), `timeout` for row
6, and `api_error` for rows 9 and 10 and for a row 4 failure caused by a JSON-RPC
error, whatever the message says. A start failure keeps the errors it wraps
(a model switch keeps its own and its restore's, a refused resume its
response), and those decide: the captured "Authentication required" error
among them gives `antigravity_auth_required`, any other JSON-RPC error keeps
the detail and gives `api_error`. Every other detail goes through the shared
classifier: `api_error`, unless the text names a rate limit or a context
overflow ([peer error codes](../inter-agent/errors.md)).

Those are the wrapper's notices. Which inputs get the server's notice instead
is in the table under
[undispatched inputs](#undispatched-inputs-retirement-and-notices).

| Start-failure detail | Cause |
|---|---|
| `antigravity_cli_unavailable:<reason>` | No usable `agy` executable |
| `antigravity_unsupported_permission_cell` | The captured cell is one `agy` cannot run ([refused selections](antigravity-tools-permissions.md#selections-agy-cannot-run)); nothing was spawned |
| `antigravity_mcp_name_taken` | `agy`'s own MCP settings (`~/.gemini/config/mcp_config.json`) register a server named `kaoiro`, a disabled one included; nothing was spawned, and a system line says to remove or rename it. Settings that cannot be read, or have an unexpected shape, do not fail the start: a system line `antigravity: could not check agy's own MCP settings (…)` warns instead |
| `antigravity_customization_unavailable` | The input's customization tree could not be made |
| `antigravity_hooks_refused:<reason>` | The hook list check failed: `registration_mismatch`, `foreign_stop_hook:<file>`, `timeout`, `stopped`, `nonzero_exit`, `invalid_json` or `spawn_failure:<detail>` |
| `antigravity_mode_unavailable` | `session/set_mode` was refused or failed; no prompt was sent |
| `antigravity_cli_spawn_failure: <detail>` | The spawn threw |
| `antigravity_auth_required` | Attach or a model step was answered with the captured "Authentication required" error |
| `antigravity_api_error: <message>` | Another JSON-RPC error answered `initialize`, `session/new` or `session/resume`; a waiting peer gets `api_error`, also when the message mentions 429 |
| `antigravity_cli_process_error: <detail>` | The child process failed during the start, for example a spawn that found no executable (no process, so the queue goes on at once) |
| `antigravity_resume_failed` | `session/resume` was answered `-32603`; the recovery checkpoint refuses the launch while the input owns its start |
| `antigravity_resume_echoed_another_session` | The resume response echoed another session ID |
| `antigravity_model_not_applied:<slug>` | The committed model could not be applied; `api_error` when a JSON-RPC error refused it |
| `antigravity_model_restore_failed: <reason>` | A model switch failed and the previous pair could not be restored |
| `kaoiro MCP server did not connect` | No authenticated `tools/list` within 15 s of the attach response, whichever start step is then pending |
| `permission_sync_timeout` | Permission synchronization did not settle |

A start failure fails only its own input; the next queued input starts a new
generation.

### Stopping an input

An operator interrupt closes the permission and question brokers, so every
pending wait is cancelled. It then stops the active input only; queued input
is kept and runs on a new generation. With no active input it stops nothing
and writes no record.

| Route | Trigger | With the prompt open | Before the prompt is written |
|---|---|---|---|
| `interrupt` | Operator interrupt | `session/cancel`; SIGKILL to the process group if the prompt has not settled when the abort grace ends | SIGTERM, SIGKILL after the abort grace; no cancel; a handed prompt settles at once |
| `watchdog` | Inactivity timeout or a configured per-tool deadline | `session/cancel`; the watchdog owns the grace and fail-stops when it ends | Not reachable: the watchdog starts at the ACK |
| `close` | Host close, including the wrapper's SIGTERM | SIGTERM, SIGKILL after the close grace; the input settles at once | SIGTERM, SIGKILL after the close grace; a handed prompt settles at once |
| `pre_ack` | The pre-ACK bound | As `close` | As `close`, for a prompt queued behind an earlier write |
| `fail_stop` | The watchdog's abort grace ended | SIGKILL to the process group; the input settles at once | Same |

- A stop by `interrupt` or `pre_ack` before the write began is covered by
  [undispatched inputs](#undispatched-inputs-retirement-and-notices).
- Before its write begins, a prompt already handed to the ACP client never
  reaches `agy` once its input stops, or once its response settles it: the process's stdin is closed before
  the input settles, so a queued line cannot follow an earlier write that
  completes later. A prompt whose write began is not affected.
- Only the first route of an input sends `session/cancel` and arms a
  deadline. A later route sends no second cancel and never restarts or
  lengthens it; neither a late response nor progress clears it. `close` and
  `pre_ack` can still shorten the child's grace.
- After the input settles the generation is retired
  ([retirement](antigravity-tools-permissions.md#retirement-and-command-cleanup)).
  Unless a stop already started ending the child, it gets SIGTERM and, after
  the shorter of a pending cancel deadline's remaining time and the close
  grace, SIGKILL. The `generation_ended` record carries the serial, the end
  reason and the exit code or signal.
- The abort grace is the watchdog's abort grace (default 60 s); the close
  grace is 2 s, below the runner's 5 s reset-relaunch grace. Both watchdog
  settings and the tool deadline are in the
  [runner configuration](../configuration/runner.md).
- The `agy` process is signalled only through its process group, and a
  failed group signal has no PID fallback. The hook-list and `agy models`
  probes are not detached and are signalled by PID. Every signal target must
  be a live child with an integer PID of at least 2 that is not the wrapper
  (`wrapper/antigravity/src/subtree_termination.ts`).

Terminal host states:

- **Close** closes admission, rejects every queued input as `closed`, and
  stops the active input; its customization tree is removed once its process
  exited.
- **Watchdog fail-stop** closes admission and SIGKILLs the active process
  group. Each queued input with a turn token gets one turn end with
  `cancellation: watchdog_fail_stop`; queued input without one is rejected as
  `watchdog_fail_stopped`. The active input is left for operator recovery
  and the recovery checkpoint is blocked.

Lifecycle records go to stderr as `[kaoiro][antigravity-lifecycle]` JSON
lines (`wrapper/antigravity/src/cli.ts`): `turn_start`,
`interrupt_requested` (pending permission, pending question, child PID),
`interrupt_settled` (exit code and signal when the child already exited,
elapsed time), `send_not_started` (with its reason), `tool_timeout`,
`native_permission` (the call ID, the tool name when the call has one, the
answer handed to the write or `cancelled` at retirement, and whether the
permission broker's value was received; see
[the relay](antigravity-tools-permissions.md#the-relay)),
`generation_ended` and
`out_of_turn_event`. They never carry the input text or tool input.

### Permission switch evidence

The permission lifecycle and its statuses are defined in
[permission state](../protocol/permission-state.md#requested-submitted-and-effective-state).
This engine applies a switch by starting the next generation with it:

- At the start of an input, after permission synchronization, the latest
  staged selection or matching pending launch baseline is captured once
  for the launch flags, the mode, the relay and the submission. A cell `agy`
  cannot run is refused here
  ([refused selections](antigravity-tools-permissions.md#selections-agy-cannot-run)). `permission_control`
  becomes `applying` with `submitted` = revision, requested cell and
  `execution_id` = the turn token.
- **Evidence** is the prompt's response (any stop reason) or its first-seen
  activity. Control updates, a JSON-RPC error and the ACK are not evidence.
- With evidence and an engine-observed session ID (the `session/new`
  response, or the ID echoed by the `session/resume` response), the status
  becomes `applied` with `effective`. Only a nonzero switch emits the
  `permission_applied` lifecycle event. With evidence but no observed ID, the status becomes
  `unknown` with reason `no_observed_session`.
- Without evidence when the input settles: nothing reached `agy` (a failed
  start or a prompt never attempted) gives `failed` with reason
  `restart_failed` and no `rolled_back_to`; otherwise `unknown` with reason
  `rpc_error`, `connection_closed` or `delivery_unconfirmed`. Every report
  keeps `submitted`.
- On rejoin a failed launch baseline can be retried on fresh input only for
  `restart_failed` with the same revision-zero submission, next choice,
  launch policy and no rollback. An unknown or mismatched baseline needs an
  explicit selection or a new Launch.
- A staged nonzero selection that did not reach `applied` stays staged and the next input
  captures it again; the failed input itself is not resent. A newer
  selection that arrives while one is `applying` stays `pending` until the
  next input captures it. Nothing blocks dispatch.
- A selection over the launch ceiling is refused at once with `failed`,
  reason `exceeds_launch_ceiling` and `rolled_back_to`, and a
  `permission_failed` lifecycle event.
- A selection whose cell `agy` cannot run stays staged and is reported
  `failed` with reason `unsupported_permission_pair`, its submission and no
  `rolled_back_to` when an input captures it
  ([refused selections](antigravity-tools-permissions.md#selections-agy-cannot-run)).

### Session / conversation resume and enumeration

- The first input of a new agent creates the session with `session/new`.
  Every later input, and the first input of a wrapper launched with a
  resume session ID, attaches with `session/resume`. A resume answered
  `-32603` fails the start and refuses the launch at
  the recovery checkpoint.
- With `agy` 1.5.14, `session/resume` echoes the session ID, keeps the
  persona sent at `session/new`, and resets the model to the account
  default; conversations created by `agy`'s print mode attach the same way
  ([measured](../../evidence/antigravity/agy-1.5.14-acp-measurements-2026-11-22-setup-and-sessions.md#p10-resume-persona-and-print-mode-conversations)).
  With `agy` 1.5.25 it also resets the mode to `default`
  ([measured](../../evidence/antigravity/agy-1.5.25-native-permissions-2026-12-08.md)).
  The host therefore applies the model and the mode at every start, and an
  echo naming another session fails the start.
- When the server requests display history, a separate short-lived `agy`
  process uses `session/load` between turns. The latest 199 display rows follow
  a marker that their original times are unavailable. Missing sessions, empty
  results and load failures leave existing rows intact. File-link results show
  their titles, as on the live path; linked files are not read.
  Past peer messages are not restored; a peer message received just before
  replay can disappear from the display, though its delivery is unchanged.
  After a server-first update, the first wrapper restart can also replace peer
  lines accumulated in the interval. Some vendor-generated user text cannot be
  distinguished from instructions. A command-only instruction followed by an
  instruction beginning with whitespace can be displayed as one line.
- `agy` keeps its conversations in its own data directory under the user's
  home; the wrapper does not enumerate them. The transcript path printed at
  session start is built by `wrapper/antigravity/src/transcript_path.ts`.
  The conversation store also holds the bearer of a generation's tool host
  ([enforcement boundaries](../security/enforcement-boundaries.md#antigravity-engine--agys-own-controls-decide)).

### Models, effort, usage, rate limits

- The model value is the kaoiro slug. At every start the host reads the
  pair `agy` reports right after attach (session config options `model` and
  `thought_level`) and applies the committed slug
  (`wrapper/antigravity/src/model_selection.ts`). The slug splits into the
  whole slug when it is a `model` option value; else `<base>-<level>` with
  the longest `<base>` that is one; else the whole slug as a `model` value
  for `agy` to judge. The host sets `model` and checks the reported value,
  then, when a level is needed and offered, sets `thought_level` and checks
  it. A committed slug that cannot be applied fails the start. The account
  default (`""`) sends nothing.
- `setModel` stages the value, shown as `ext.pending_model`, for the next
  start, where it is applied as one switch:

  | Result | Effect |
  |---|---|
  | Both steps verified | Committed; a new explicit slug has `model_source: "config"` |
  | `-32602` before the model changed | `ext.switch_error` with `reason: control_rejected`; nothing applied |
  | A later step failed | The previous pair is restored and verified; `ext.switch_error` with the reason and `rolled_back_to` (the committed slug) |
  | The restore failed | The start fails |

  A switch to `""` (the account default) sends nothing: the next start
  commits it and keeps the pair `agy` reported right after attach. A value
  staged while a switch is in flight stays pending for the next start; the
  switch in flight neither clears it nor reports a `switch_error` over it.
- The owned model step projects the verified slug (including its level)
  and source in `ext.effective`, separately from the pending choice.
  A verified launch or env override keeps its provenance. The account
  default uses the saved pair `{model: "default", model_source: "default"}`.
  On relaunch that pair takes precedence over
  `KAOIRO_ANTIGRAVITY_DEFAULT_MODEL` when no explicit model was supplied.
- `supports_effort_switch` is false and `setEffort` is refused: the level is
  part of the slug.
- The catalog comes from `agy models`, run once when the host is created
  (one `<slug>` or `<slug><TAB><display name>` per line; any other output
  keeps the fallback snapshot), merged with `antigravity.extra_models`. The
  fallback snapshot lists 15 slugs and the account default
  (`wrapper/antigravity/src/catalog.ts`). The wrapper accepts any value the
  server forwards; `agy` decides.
- `rate_limits` is published only when the runner relays
  `antigravity_usage_read`, which it does for `antigravity.auth:
  personal-sign-in` ([ADR-0081](../../adr/0081-antigravity-usage-read.md),
  [wrapper configuration](../configuration/wrapper.md)); otherwise the host
  publishes none and starts no usage read. The host runs `agy usage --json` in
  a background child and maps the buckets of the model's own family onto
  `five_hour` and `seven_day` ([mapping contract](../../evidence/antigravity/usage-rate-limits.md#mapping-contract)).
  The slug prefix decides the family first, and `argon` empties only a
  `gemini-` slug.
  - When: once when the host is built and after each turn ends; the first
    input never waits for a read. One read runs at a time, at least 10 minutes
    after a success and 30 minutes after a failure. A read ends after 20
    seconds, and its output is capped at 64 KiB. It runs no model turn.
  - First report: a peer launched with a model, or on a host whose environment
    sets `KAOIRO_ANTIGRAVITY_DEFAULT_MODEL`, reports as soon as the first read
    ends. A peer on the account default reports after its first turn starts:
    `agy acp` and `session/new` start per input, so the model is unknown until
    `agy` reports it, and `rate_limits` is absent until then.
  - Failure: a failed read drops the windows only when it ends more than 60
    minutes after the last success, so a window can be up to about 90 minutes
    old (60 minutes plus one 30-minute failure spacing). A peer that is idle
    keeps its last windows until its next turn, because nothing else reads. An
    output shape the reader does not understand drops them at once. That
    includes a group that is not an object or whose `buckets` is not an array,
    so an unrelated new group in that form hides the account's usage. The host
    logs only a reason word (`timeout`,
    `exit`, `size` or `shape`) when reads change from working to failing, never
    what the child printed.
  - Cost per read: one `agy` process for about 4 seconds (about 240 MB), one
    log file of about 14 KB that `agy` does not rotate, and one request to the
    vendor ([measurements](../../evidence/antigravity/agy-1.5.27-usage-read-2026-12-09.md)).

  How `agy` reports
  a real rate limit over ACP is not measured, and no field names one, so nothing
  is classified as one: a JSON-RPC error, during the start or as the prompt's
  answer, and an error that the Stop hook reports reach the
  operator as `error_detail` and a peer as `api_error`, also when its message
  mentions 429.

### Context usage

`ext.context` and `whoami` carry `{ used_tokens, max_tokens, used_percentage }`
from the last `usage_update` of the current prompt's session
([measurements](../../evidence/antigravity/agy-1.6.4-context-usage-2026-12-25.md)).
`used_tokens` is `used`, the whole count of the last model call: about what the
next prompt starts from, not the turn's sum. `max_tokens` is `size`, the
model's window.

- It rides the next `state_change`; an update alone sends none. A turn without
  one keeps the last reading.
- Unknown means absent, never zero: before the first turn, after a restart
  (`session/resume` reports nothing until a model call), after a value that is
  not a positive number the server accepts, and when another model is committed.
  A count above the window is published as it is.
- **Compaction.** An automatic one ends the turn on the new, smaller count.
  `/compact` alone ends on the count from before it, so the host withdraws the
  reading until the next model call. When the reply after a summary fails or is
  interrupted, automatic or `/compact <text>`, the summary call's count stays
  until the next one.
- With an API key and no server settings, `agy` 1.6.4 compacted at about 30% of
  the window (between 310,000 and 320,000 tokens on `gemini-3.8-flash`), so the
  percentage stays low. An account sign-in may differ; that is not measured.
- Token totals are not published. The input `/usage` returns the conversation's
  totals without a model call.

### Authentication and host requirements

- Configure [the runner authentication method](../../operations/runner-install.md#antigravity-authentication).
  The runner checks the declaration before launch; the version probe is
  independent of that check. See the
  [1.5.14 measurements](../../evidence/antigravity/agy-1.5.14-authentication.md)
  and [Gemini API key evidence](../../evidence/antigravity/gemini-api-key.md).
- For `antigravity.auth: "gemini-api-key"`, the runner passes `--settings '{"modelProvider":"gemini"}'`
  and fixed placeholder `GEMINI_API_KEY="kaoiro-probe-dummy"` to `agy models`,
  and the wrapper passes the same inline settings and placeholder to both
  `agy models` and `agy -p /hooks`, so a probe and the MCP servers it starts
  never receive the real API key. This covers the probes only: after
  `authenticate`, `agy` exports the key to the commands, hooks and MCP servers it
  starts
  ([warning](../../operations/runner-install.md#antigravity-authentication)).
- With that method, the wrapper replaces the key with `<REDACTED>` in error text,
  the Stop hook's included,
  from `agy` before it publishes it as `error_detail` or
  `ext.switch_error.reason`. Conversation text and tool output are not masked.
- A start or prompt answered with the captured `-32000` "Authentication
  required" error fails as `antigravity_auth_required`; only that exact form
  is classified so (also raised fail-closed if `antigravity_api_key_file` cannot
  be opened or parsed cleanly before spawning `agy acp`).

## Constraints

- No attachments: `send()` rejects them.
- No effort switch; the level is part of the model slug.
- `approval: on-failure` is refused when the host is created.

## Wrapper-exit recovery

The runner's [launch-owned recovery checkpoint](../protocol/runner-control.md#wrapper-exit-session-recovery)
records native candidates before first-turn completion and distinguishes
confirmed live/explicit attach from candidate fallback. The host reports
each attached session to the checkpoint, closes when the checkpoint rejects
it, and confirms the session when an input succeeds. The engine boundary and
refusal exceptions in that contract apply independently of display history
replay.
