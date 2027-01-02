---
title: "Codex app-server events and telemetry"
status: implemented
last_updated: 2026-12-25
---

# Codex app-server events and telemetry

Current implementation contracts, extracted from the package README. The
[backend architecture](../../architecture/codex-backends.md) links the neighboring contracts;
[ADR-0058](../../adr/0058-codex-app-server-turn-steer.md) retains the decisions and staged authorization.
Measured coverage and limits are in the [projection evidence](../../evidence/codex-app-server/projection-and-history.md)
and [rate-limit refresh evidence](../../evidence/codex-app-server/rate-limit-refresh-2026-10-02.md).

The advisory [compaction marker](../protocol/envelope.md#advisory-compaction-marker)
uses raw item start/completion for the current owned native turn; item
completion clears it immediately, independently of the delayed successful
projection below. Pre-handoff observations are adopted only after their
thread and turn identity match the accepted handoff.

## Direct child tasks

With internal subagents enabled, the bound parent thread's launch creates
one `local_agent` task per directly spawned child. Its ID is the child
thread ID. Only the child's first assignment ends the task. Completed,
failed and interrupted map to completed, failed and stopped. Parent
completion and interruption leave children visible. Nested launches,
follow-up assignments, progress and historical tasks are outside this mapping.

The observer admits at most 5,000 active children and 5,000 distinct
launches per parent turn. At capacity it drops additional starts and keeps
tracking admitted children. Socket rejoin uses the ordinary bounded task
replay cache. Wrapper disconnect clears outstanding tasks.
See the [measurement and ordering limits](../../evidence/codex-app-server/direct-child-tasks.md).

## Parent turn events

`startProjectedTurn` returns the same independent identities and one projection
iterator owning the raw notification stream. Known items reuse the SDK-item
adapter (`adapter.ts`) for progress and bounded log payloads; file-change
starts and textual function outputs have explicit app-server mappings. Unknown item kinds are ignored.
Started/completed item ids are deduplicated
within a turn; unrelated thread/turn notifications cannot affect its projection.
Deltas affect progress only, while completed assistant messages each yield a
transcript row. Two final answers therefore remain two rows, including when the
terminal contains only a summary of the last one.

A `userMessage` item start that carries a `clientId` (a steered input) yields a
content-free `input_item` projection, which the runtime routes to the host's
steer records rather than to progress or the transcript.

Only `turn/completed` produces a terminal result. Its status retains the
completed/failed/interrupted distinction; retry notifications alone do not end
a turn, and EOF without a terminal throws. Result text uses the last
`final_answer`, falling back to the last unphased message only when no final
answer exists. Text and error details use the existing shared bounds;
Host relay goes through `makeResult`.

The internal Host backend consumes this projection.

Turn projection retains native `last` and `total` token counts plus the nullable
model context window. Usage notifications yield detached snapshots, and the
projected turn's `usage` getter retains the latest valid snapshot after terminal
completion. Unsupported/malformed usage does not replace that internal getter.

Peer-facing context has a separate Host-owned publication rule: a valid native
`last.totalTokens` and positive `modelContextWindow` become `used_tokens` and
`max_tokens`, with `used_percentage = 100 * (used_tokens / max_tokens)`. A native
value above the reported window is retained without wire clamping. Publication
requires a completed response item after the last compaction boundary, a named
owned turn, positive input breakdown, and successful settings commit. Replays,
estimates and unrelated/late events cannot publish. Missing/invalid windows and
malformed current-owned readings retract context; windows are never inferred or
reused from an earlier event. Compaction start, accepted model changes and
session close invalidate immediately. Unknown omits `ext.context` while retaining
`supports_context_usage: true`. The complete contract
is in [ADR-0040](../../adr/0040-context-usage-capability.md#addendum-2026-10-03--app-server-context-snapshots).

`AppServerTransport` receives `account/rateLimits/updated` independently of any
active turn. `AppServerSession` reads account limits once after opening or
resuming a thread. The host treats that read as native: if it arrives before
the separate startup probe finishes, the probe cannot replace it. If it
arrives later, the native read replaces the startup snapshot.
RPC errors, including unauthenticated reads, yield `readStatus=unavailable`
without erasing notification evidence. Connection failures remain errors.
Read responses cannot overwrite notifications received during that read or a
newer read's result. Snapshots distinguish each `limitId`, including an anonymous
null id, and each supported window; the keyed multi-bucket read is authoritative
when present. Credits, plan, account identity, and opaque backend data are not
retained. Numeric window conversion is shared with the rollout reader
(`rollout.ts`).

At idle startup, the Host announces any windows read from the resumed rollout.
If the initial idle has no windows (fresh session, empty or unreadable rollout),
the wrapper starts a short-lived app-server for one account read. A populated
rollout skips the probe even if its reset time has passed. An initial prompt
also skips it. The probe opens no thread. The Host aborts and awaits it before
creating the app-server session for a turn, so two app-server children never
initialize one `CODEX_HOME` together. An aborted or unavailable probe leaves
`rate_limits` absent until a native read supplies them.

Accepted `account/rateLimits/updated` notifications also forward the detached
telemetry snapshot from `AppServerTransport` through `AppServerSession` and
`AppServerHostRuntime` to `CodexHost`, independently of an active turn. The
host projects only the `limitId=codex` bucket and suppresses unchanged values.
Each accepted notification replaces its complete bucket; supported windows are
not merged with older values. The runtime drops notification callbacks after
close.

Rate limits are the last values reported by the app-server. No idle refresh is
scheduled, so an expired window can remain visible until a later notification,
thread open, or resume supplies a newer snapshot.

Compaction projection emits `started` for a `contextCompaction` item and
`completed` only after the matching item completion and successful turn terminal.
Failed/interrupted turns and incomplete pairs do not report compaction success.
Duplicate item notifications are suppressed. `thread/compacted` is treated as
a redundant companion, not a requirement or a substitute for missing item
evidence.

`turn/plan/updated` supplies content-free watchdog progress for the owned
thread and turn. Each entry must have a string `step` and a status of
`pending`, `inProgress` or `completed`. Valid empty and repeated updates
also report progress. The wrapper emits no task, log or state change for
this notification. Native planning continues
([ADR-0079](../../adr/0079-retire-agent-checklist-projection.md)).

Every `state_change`, from the first idle announcement on, carries
`ext.session_capabilities` built from the catalog and the permission state at
that moment; the Host does not wait for a thread before advertising them
([ADR-0034](../../adr/0034-session-capabilities-advertisement.md)).

## Watchdog progress and protected work

After the owned `turn/start` acknowledgement, model waits use the
[Codex model-wait limit](../configuration/runner.md). An open protected item,
an owned synchronous hook, or an open question keeps the general inactivity
limit in effect. When the last protected wait ends, a full model-wait interval
starts.

While an approval of the turn is open, no limit interrupts the turn. When the
last one ends, the limit that then applies starts anew. The response to
`turn/start` alone does not start the same limit anew. Where it switches to a
shorter model-wait limit, that one counts from there. An interrupt closes the
open approvals, so an app-server that hangs is noticed after it. The grace after
an interrupt request never pauses. An open question holds nothing off: Codex
cuts off the tool call that asks it, and the question then stays open with
nobody waiting
([issue #2292](https://github.com/sakuraiyuta/kaoiro/issues/2292)).

Native items are matched by thread, turn, and item ID. The watchdog
protects unknown types along with executing items. User and agent messages,
reasoning, plans, hook prompts, function call output, child activity
telemetry, and review-mode markers consume the model-wait budget.
Context compaction is protected through its raw item completion.
An item without a closing event keeps the general inactivity limit in
effect for the rest of the turn. The wrapper accepts owned token-usage
projections as progress. Unscoped account notifications do not reset the
timer. In the measured quiet-command turn, token usage continued to reset
the watchdog during execution. [Measurement record][model-wait-evidence]

[model-wait-evidence]: https://github.com/sakuraiyuta/kaoiro/issues/1555#issuecomment-7687805466

## State publication

`CodexHost` sends a `state_change` envelope when it differs from the last
published one in anything other than `ts` (state, `ext`, or header fields),
when a one-shot notice (`ext.effort_reset` or `ext.switch_error`) is present,
or when at least 30 s (`STATE_CHANGE_REFRESH_MS`) have elapsed since the
previous publish. Repeated reasoning, message, and command-output deltas within
the 30 s window keep updating the machine state and watchdog progress
(`onTurnProgress`), but collapse into a single `state_change` envelope. Once
30 s have elapsed, the next delta re-publishes `state_change`, keeping the
server's `last_activity_at` fresh during long streaming stretches while silence
with no incoming events still produces no envelopes
([issue #632](https://github.com/sakuraiyuta/kaoiro/issues/632)). The server
keeps the latest `state_change` per agent and `WrapperLink` re-sends its last
pushed one on reconnect/rejoin, so latest state is unchanged.
