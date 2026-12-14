---
title: Codex model-wait watchdog
status: proposed
last_updated: 2026-12-14
---

# Codex model-wait watchdog

The baseline is develop at `1c2bd183580e218e243dfa2366362e0d1099a643`.
Operator decision Q265 authorizes real-model measurement and a design
for independent review. The default is pending a separate
operator decision. [Issue #1555 and Q265][q265]

## Problem and evidence

Part A already exposes `watchdog_interrupted` for a settled watchdog
interruption. The incident that prompted Part B had two waits of 30 minutes
after the model began a function call but before a tool ran. Whether the
app-server emitted a protected `item/started` before either stall is
unknown from the issue record. This change shortens pre-item stalls after
the turn acknowledgement, and later waits with no protected item open.
A stall after a protected item starts keeps the existing limit until
that protection ends. [Issue #1309][part-a]

On this baseline, the Codex wrapper arms one inactivity limit at dispatch,
resets it on accepted projections of the owned turn, and disarms at the
terminal boundary. An owned, valid `thread/tokenUsage/updated` yields a
usage projection and resets the watchdog. Account updates, unrelated
frames, and nonprojected notifications do not reset it. The interrupt
grace and attribution are independent of the inactivity limit.

### Observed

The native binary is Codex CLI `0.177.3` with SHA-256
`09896056e5ecc23fa753f5bc300cdde6bf0226f5d09aa2fe9f3e7271bfc72d5e`.
Node was 24.22.2. The credential-free run opened a thread and discovered
the MCP bridge's marker tool. The authenticated run used the default
`runCodexCli` factories, a loopback Phoenix peer, and the real ChatGPT
provider. The authenticated run was local because it required an external
model API and an isolated signed-in home. The observer forwarded native
bytes and watchdog calls unchanged.
It timestamped and saved every decoded stdout frame as metadata, including
messages without a thread or turn ID. It did not retain raw payloads in the
trace. The native turn contexts of this run confirmed the requested model
and effort. The local Node path and authorized home-use window are in the
handoff record.

**Model waits.** One thread, one account, and GPT-6.2-Sol. Four requests at
each effort covered a short reply, a TypeScript task, a race diagnosis, and
a counting problem. All 12 completed without using a tool. Below each
entry is minimum / median / maximum across per-turn measurements in
seconds, rounded to millisecond precision.

| Effort | N | Acknowledgement to first model item or delta | Largest gap between turn-scoped native frames | Largest gap between current watchdog progress marks |
| --- | ---: | --- | --- | --- |
| medium | 4 | 1.243 / 1.712 / 1.901 | 1.151 / 1.692 / 2.361 | 1.210 / 1.702 / 2.363 |
| high | 4 | 1.231 / 1.654 / 1.813 | 1.211 / 1.630 / 1.777 | 1.220 / 1.642 / 1.799 |
| xhigh | 4 | 1.280 / 1.383 / 1.474 | 1.247 / 1.359 / 1.441 | 1.265 / 1.371 / 1.458 |

The frame gap uses notifications for the named turn with the acknowledgement
and terminal as boundary marks. The watchdog gap uses its actual progress
calls with its start and end as boundary marks. Total time from submit to
native terminal ranged from 1.349 to 11.325 seconds. These are observed
sample ranges, with four observations per effort. The sample did not
cover long-context `xhigh` turns or difficult `xhigh` turns with a late
first token, resumed or compacting turns, provider stream retry,
reconnect or backoff, throttling or network impairment, other models or
pins, or rare healthy tail delays.

**Command.** One medium-effort turn launched `sleep 330`. The same
`commandExecution` item was open for 329.888 seconds from the received
`item/started` with `inProgress` to `item/completed` with exit status 0.
The interval contained 16 app-server frames, all notifications. Six were
`thread/tokenUsage/updated`, six were `account/rateLimits/updated`, and
four were `item/commandExecution/terminalInteraction` for the same item.
There was no `item/commandExecution/outputDelta` for the item and the
completion carried no aggregate output. Within the item lifetime, the
longest gap between native frames was 62.270 seconds and the longest gap
between watchdog progress marks, including the item boundaries, was
62.281 seconds. The owned token-usage notifications reset the watchdog
through the usage projection. The command and turn both completed.

The all-frame observer counted an injected unscoped notification when the
recorded interval was evaluated as a positive control. Removing the recorded
completion made the interval check fail. The credentialed driver exited 0.
The main native child closed via the wrapper's two-second shutdown fallback
after the completed turn. Only the shell-command lifetime was sampled.
MCP tools, hooks, approvals and a tool that sends no progress after its
start are outside the live sample.

### Inference

Even without item protection, a five-minute watchdog would have allowed
the measured quiet command to complete because token usage kept resetting it.
The live run supplies the command's lifecycle shape. Verification that a
tool survives five minutes without accepted progress relies on the fixture.
Use owned item lifetimes for protection and accepted turn progress for
the clock. Unscoped traffic does not extend the budget.

Without observed protected work, the limit is a recovery decision based
on silence. Five minutes is a judgment under uncertainty. A healthy
turn that exceeds the limit can be interrupted and reported as
`watchdog_interrupted`. The measurements do not bound the healthy
production tail. The model-wait setting lets an operator allow longer
silence for workloads that need it.

## Proposed behavior

Use one watchdog and select its active inactivity limit from the state of the
owned Codex turn. Keep the existing wider limit for protected waits. Start
the shorter limit only after the validated `turn/start` acknowledgement,
when the wrapper can correlate the stream to that exact turn. Before the
acknowledgement, retain the existing dispatch/RPC deadlines. Once armed in
model wait, accepted progress resets the deadline according to the current
limit. A continuous interval of model-wait silence requests interruption
at that limit, subject to event-loop scheduling. The existing interrupt
grace bounds subsequent recovery if the native turn never settles.

| State | Inactivity limit and transition |
| --- | --- |
| Validated acknowledgement, with protected work absent | Start the model-wait interval at the acknowledgement. Including pre-acknowledgement input and transport work would make its diagnostic ambiguous. |
| One or more protected items owned by the turn | Use the existing `turn_watchdog_inactivity_ms` while at least one qualifying item is open. An accepted start or completion is progress. After the last close, grant a full model-wait interval from that boundary. |
| Foreground hook or context compaction owned by the turn | Keep the existing limit while the corresponding operation is open. Pair an owned synchronous `hook/started` with `hook/completed` by run ID, and pair compaction by its native item ID at raw item completion. Compaction's later success publication has a separate purpose. |
| An admitted permission or question dialog | Keep the existing limit while a dialog is pending for the active token, including an approval request received before an execution item appears. Opening a dialog widens the budget from the last progress anchor. Closing the last dialog starts a fresh model-wait interval if no other protected work remains. |
| Completed, interrupted, failed, disconnected, or reset | Retire the state with the active token. The existing grace, exact-token interrupt and fail-stop paths handle an interruption already in flight. A mode transition alone cannot start or revive monitoring after interruption. |

Count native item lifetimes by ID after exact thread and turn matching and
existing item deduplication. Every validated `item/started` opens protection
until the matching `item/completed`, except for the known non-executing
types on 0.177.3. Those are `userMessage`, `hookPrompt`, `agentMessage`,
`functionCallOutput`, `plan`, `reasoning`, `subAgentActivity`,
`enteredReviewMode`, and `exitedReviewMode`. Track `contextCompaction`
through the owned compaction pair described above. Unknown item types
receive protection by default when their start has a valid item ID and
type. If a protected item's completion is missing, the existing longer
inactivity limit bounds its silence until the turn ends. Qualification of
a new pin checks changes to the non-executing list and item boundaries.

Use the already scoped projection iterator for item and hook boundaries
before any outward adaptation of the same event. Count accepted boundaries
as progress and report a change in protection when the set goes from empty
to nonempty or back.
The host combines it with its existing pending dialog state, and the CLI
supplies the current limit to the shared watchdog. Use the effective
per-token limit to check elapsed time and to schedule the next timer.
Activation, scope changes and teardown use the existing exact-token
ownership. Apply changes synchronously with the corresponding owned
evidence. A duplicate, missing-start completion, wrong-turn item or late
completion must not change the active limit or transition the turn into
model wait. Otherwise valid projected progress keeps its current meaning.
A pending operator decision is derived from the existing broker
slots. The pinned approval-decline fixture has an approval request and a
declined completion without an intervening command start. Preserve the
approval dialog's published bound and its existing deadline.

Add one optional launch setting, `codex.turn_watchdog_model_wait_ms`, relayed
only to the Codex wrapper as `turn_watchdog_model_wait_ms`. Reuse the current
integer range of 60,000 through 2,147,483,647 ms, and use the smaller of the
resolved model-wait value and existing inactivity limit. This preserves
an explicit shorter inactivity limit and gives an operator a simple way
to use the same value for both. Omission follows the operator's default
decision. Under choice A, an operator who explicitly set a longer
`turn_watchdog_inactivity_ms`, such as two hours, still gets five minutes
of model-wait silence unless they set `turn_watchdog_model_wait_ms`. Add
the effective model-wait value and source to the existing Codex startup
settings line. The launch JSON is local to runner and wrapper.

### Other options

- Lower the one existing limit. The same setting is used for a silent
  command, an MCP call, and admitted operator waits. A uniform reduction
  changes those operators' budgets as well.
- Add a second timer or use the outward `tool_running` state. The existing
  watchdog already owns scheduling and interrupt attribution. The
  projected UI state has fewer lifecycle facts than the owned native
  stream and cannot account for every overlapping item or broker wait.
- Read native per-tool deadlines and rely on the provider's stream timeout.
  Those deadlines have different scopes. The command result and watchdog
  have no universal per-item timeout field. The provider's handling of
  the historical stalled function call has not been measured here.
  Retaining the existing long inactivity limit also bounds a tool stream
  whose closing frame never arrives.

## Scope and estimate

Classification **L**. The default changes when an operator sees a settled
interruption. Two areas in the six-area check also require L independently.
They are the local launch configuration schema and the shared Codex
package test fixture. Server and peer wire protocol, permissions and
authentication, release/deploy paths, and dependency lock are outside
the change. This is a high-risk turn-lifecycle change because a
misattributed deadline can stop a healthy turn on default wiring.
Existing approval handling is a compatibility obligation. The timing of
native events and timer ownership are the external and concurrent premises.

| Work | Source or need | Existing approach and scope | Estimate |
| --- | --- | --- | --- |
| Active Codex wait and watchdog limit | Issue acceptance and measured native boundaries | Reuse owned projection, broker slots and shared single timer. Extend their narrow interfaces for the effective timeout. | +85–145, -12–30 |
| Runner and direct launch settings | Operator decision and existing watchdog configuration | Reuse the behavior registry, launch validation, and consumer settings output. | +25–45, -0–5 |
| Coverage and fixture | Two acceptance cases plus preservation of attribution, wait and ownership contracts | Extend the existing fake clock/stdio fixtures and local provider case. No additional harness or committed external capture. | +125–230, -0–10 |
| Dated evidence and reference updates | Native premise needs rechecking on future pins | Keep the sanitized result here during review, then move a short summary to the issue and cite it in the engine event reference. Keep scratch outside committed artifacts. | +35–55, -5–15 |
| **Total implementation estimate** | Whole change, excluding this temporary plan | | **+270–475, -17–60** |

Other engines, provider/SSE timeouts, tool cancellation policy, approvals,
peer reason codes, telemetry, native pin changes, and deployment are outside
this change.

## Verification plan

Use the current fake clock and production callback route in
`wrapper/codex/test/fixtures/cli_app_server.ts`. Drive the external frames
and monotonic time explicitly. The assertions observe the response and peer
notice emitted through the CLI, Host, AppServerSession, and RPC path.

1. **Stalled model stream.** Start and acknowledge a turn, emit ordinary
   reasoning start/progress and then silence. Assert no interrupt just
   before the short deadline, exactly one native `turn/interrupt` at it,
   and `watchdog_interrupted` in both the settled result and peer notice
   after the native interrupted terminal. For the negative control, force
   the inactivity selection to the old wider value. The same assertion at the
   short deadline must fail. Keep the existing operator-interrupt and
   no-terminal/grace tests as controls for attribution and fail-stop.
2. **Silent tool.** Use the measured command lifecycle. Withhold all
   intervening progress, including token usage, advance past the short
   deadline and complete the command before the long inactivity
   bound. Assert no interrupt in the open window and a completed normal
   turn with a timely model reply. In a separate case, withhold model
   output after the final owned close. Assert its new short deadline is
   measured from that close. Also test an open item that exceeds the long
   bound. Run two negative controls by suppressing the command start (false
   cancellation) and suppressing the last close (late cancellation).
   Each change must fail its corresponding assertion on this route.
3. **Protected waits and ownership.** Exercise two overlapping tool IDs,
   duplicate notifications, completion with no start, a late or foreign
   frame and the next turn. Assert that one completion does not end
   another item's protection and that unrelated frames neither widen the
   short limit nor postpone it. Cover matched hook and compaction
   boundaries, and both dialog kinds, including the native approval before
   item start and dialog close while another tool remains open. Include
   an unknown item type with no progress between its start and completion,
   and a protected item with a missing completion. Keep foreign-turn
   detection itself on its existing policy. Use a late frame of a previous
   owned turn where a foreign frame would stop the transport before the
   watchdog path. Apply these mutations individually and require the
   corresponding assertion to fail.

   - Require an execution allowlist and observe the unknown item lose
     its protection.
   - Ignore hook run identity and observe the wrong hook completion
     release protection.
   - Delay closing the compaction item until the turn terminal and
     observe the short timer fail to arm after its item completion.
   - Disregard the remaining open tool when a dialog closes and observe
     the short timer arm too early.
   - Ignore the last dialog close with no other protected work and observe
     the short timer fail to arm.
   - Bypass duplicate-start suppression and observe a repeated start
     move the deadline without new work.
   - Bypass the item's turn-ownership check and observe an unrelated
     start widen the active turn's limit.
4. **Default composition.** Verify omitted configuration at the real
   runner-to-wrapper launch path and verify an explicit override, invalid
   boundary inputs, per-engine relay, and the inactivity cap. Use the
   current native CLI/loopback provider fixture for a command lifecycle and
   a held stream through the default Codex factories. Cross the selected
   deadline with the existing fake clock seam. Assert the exact pin and
   actual lifecycle shape before asserting outcomes. Include a
   default-clock turn that completes through production composition.
   Run two named negative controls.

   - Arm the model-wait limit at dispatch. Observe the incorrect
     pre-acknowledgement arm in the fake clock's recorded timeout. Keep
     the separate existing RPC timeout assertion, since it can fire
     before a valid short inactivity limit.
   - Remove the cap against the general inactivity limit. Set the general
     limit below the model-wait value and observe the short-limit
     assertion fail at the configured general limit.
5. **Shared watchdog control.** With no override, assert the core timer
   arms at the existing inactivity duration, re-arms after progress,
   requests the interrupt at the deadline, and preserves grace and
   terminal behavior. Run the existing Claude Code and Antigravity
   watchdog suites unchanged. The OpenCode caller also omits the override.

Implementation verification is tier (b). Typecheck the affected packages,
run the relevant Codex suite in the sandboxed test lane, and verify runner
tests and the exact candidate's required CI jobs per the repository
procedure. Independent implementation review follows the separate design
review and operator decision. The high-risk release procedure remains a
later step.

Update [runner configuration](../reference/configuration/runner.md) for
the resolved limits and startup settings. Document that choice A applies
five minutes to model wait even when an operator explicitly set a longer
general limit, unless they set the new field. Document the existing
defaults for other engines. Update
[wrapper configuration](../reference/configuration/wrapper.md) for the
Codex-only local field, and the
[Codex wire event reference](../reference/engines/codex-app-server-events.md)
for ownership and timing. The
[Codex app-server reference](../reference/engines/codex-app-server.md) can
link to the timing contract from its approval/watchdog explanation. Search for
`turn_watchdog_inactivity_ms`, `onTurnProgress`,
`watchdog_interrupted`, and `inactivity limit`. Remove this temporary
plan when the change lands after preserving the evidence summary in the issue.

## Operator decision for design approval

The answer is needed before approving the design.

**Question (choose one).** What model-wait inactivity limit should be used
when `codex.turn_watchdog_model_wait_ms` is omitted?

| Choice | Behavior |
| --- | --- |
| A. 5 minutes (recommended) | Default to 300,000 ms, capped by the configured general inactivity limit. |
| B. 10 minutes | Default to 600,000 ms, capped by the configured general inactivity limit. |
| C. Opt-in | Inherit the configured general inactivity limit until a shorter model-wait value is supplied. |

The current default is 30 minutes. The live command kept resetting the
watchdog through token-usage notifications, so the fixture will verify
survival through a tool wait with no progress. Twelve sampled model turns
do not characterize the production tail, particularly for long-context
`xhigh` or provider retry and backoff. A healthy turn beyond the selected
limit can be interrupted with `watchdog_interrupted`.

Choice A is a judgment favoring earlier recovery. It applies five minutes
even if an operator explicitly set the general inactivity limit to two
hours. That longer value continues to protect qualified work and operator
dialogs. Operators can set the new field to a longer duration for model
wait, up to the general limit. B gives slow healthy turns more time and
delays detection of a stall relative to A. C lets operators opt in by
setting the new field and preserves existing behavior on omission.

Choosing B or C requires one short update before implementation to the
default-resolution rule, its documentation, and the default-composition
expectations. The same event handling and explicit-configuration tests
cover either choice.

[q265]: https://github.com/sakuraiyuta/kaoiro/issues/1555#issuecomment-7685544783
[part-a]: https://github.com/sakuraiyuta/kaoiro/issues/1309
