---
title: Claude events
description: Actual message/callback specification of the TypeScript Claude Agent SDK and its verified derivation mapping to kaoiro state.
status: accepted
last_updated: 2027-01-02
related: [protocol, plugin-model, architecture, subagent-tasks]
---
<!-- markdownlint-disable MD033 -->

# Claude events

The live compaction notice sets the advisory
[compaction marker](../protocol/envelope.md#advisory-compaction-marker).
Boundary, failed compaction or reset clears it; success status alone waits for
its boundary. Transcript replay never sets it.

## Purpose

Establishes the **actual message/callback specification** of the TypeScript
Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) used by the Claude Code
adapter ([adapter contract](adapter-contract.md)), and defines its derivation to
kaoiro state ([protocol](../protocol/state-machine.md)). Verified against the official
documentation (code.claude.com / platform.claude.com; 2026-06).

## Definition

### Message sequence (query() / Query)

`query()` returns a `Query` (= `AsyncGenerator<SDKMessage, void>`) and yields
the following sequentially.

```typescript
type SDKMessage =
  | SDKAssistantMessage         // type: 'assistant'
  | SDKUserMessage              // type: 'user'(tool_result を含む)
  | SDKUserMessageReplay
  | SDKResultMessage            // type: 'result'
  | SDKSystemMessage            // type: 'system', subtype: 'init'
  | SDKPartialAssistantMessage  // type: 'stream_event'(部分更新)
  | SDKCompactBoundaryMessage;
```

| Variant | type / subtype | Main fields |
|---|---|---|
| SDKSystemMessage | system / init | session_id, model, tools[], cwd, permissionMode, mcp_servers, slash_commands |
| SDKCommandsChangedMessage | system / commands_changed | commands (SlashCommand[]) |
| SDKAssistantMessage | assistant | message(APIAssistantMessage: content contains text/thinking/tool_use), parent_tool_use_id, error? |
| SDKUserMessage | user | message(APIUserMessage: includes tool_result), parent_tool_use_id |
| SDKPartialAssistantMessage | stream_event | event(RawMessageStreamEvent) — only with `includePartialMessages: true` |
| SDKResultMessage | result | subtype, is_error, num_turns, total_cost_usd, usage, duration_ms, result(success)/ errors(failure) |

`SDKResultMessage.subtype`: `success` | `error_max_turns` |
`error_during_execution` | `error_max_budget_usd` |
`error_max_structured_output_retries`.

Tool results are returned not as separate messages but as **`SDKUserMessage`
(a tool_result block in content)**.

#### Progress updates in thinking blocks

Some Claude models return the longer notes they write before a tool call as
[progress updates](https://platform.claude.com/docs/en/build-with-claude/thinking/progress-updates/reference)
inside `thinking` blocks, not as `text` blocks. The wrapper logs a `thinking`
block with non-blank text as `kind: "assistant"`, unchanged and in block order.
Empty blocks and `redacted_thinking` blocks are not logged
([issue #202](https://github.com/sakuraiyuta/kaoiro/issues/202)).

- The text is a summary from the provider, not the model's exact words.
- The dashboard treats it as any other assistant line: it counts as a new
  arrival, can be the pane's preview, and uses one of the 200 retained lines.
- Restoring a session applies the same rule to its transcript, so notes that
  an older wrapper hid can appear then.
- With Claude Code's `showThinkingSummaries` setting, reasoning summaries have
  the same shape and are logged too. Turning the setting off later does not
  hide summaries already in a transcript.
- Text and thinking of a subagent are not logged as lines of its parent. The
  wrapper does not set `forwardSubagentText`, but SDK 0.3.358 still delivers
  the last text and thinking of a background subagent, with a
  `parent_tool_use_id`. The wrapper drops them
  ([issue #2269](https://github.com/sakuraiyuta/kaoiro/issues/2269)): the
  result reaches the parent, which answers in its own words. The tool calls and
  tool results of a subagent are still logged.

### Account rate limits before the first turn

The wrapper emits its first idle `state_change` immediately. At idle, including
a resumed session, it
starts the existing isolated catalog probe with `--usage`; the probe's SDK
Query sends no user message and uses a private temporary cwd and minimal
Options. Its separate `/usage` request can return the five-hour, seven-day and
per-model weekly account windows before the production Query is created. A
usage failure or
timeout does not fail catalog collection. The host converts the probe's raw
0–100 utilization and ISO reset times in `#applyUsageRateLimits`, the same
method used after a production Query's `/usage` response, then emits a
follow-up idle state only if a window changed. The production Query remains
deferred until the first input. The runner's catalog probe does not request
usage. A missing account source leaves `rate_limits` absent.
Closing the host cancels an outstanding startup probe and terminates its
subprocess through the probe client's existing signal escalation.

A read that brings no current window (a share of use, 0 included, whose reset
is not over) is repeated 6 minutes after its process ended, and once more 20
minutes after that, each up to 20% later so that agents started together
spread. The waits do not depend on the reason. Nothing is read again after a
current window, `rate_limits_available: false`, the first accepted input, the
end of the host, or a probe that was not seen to end. A later read replaces each
window that it returns as a whole: a field it leaves out is unknown then, not
the value of the earlier read.

Only these startup reads are logged, and only when they failed before the first
accepted input and the end of the host: one line to stderr with `no_data`,
`no_window`, `timeout`, `error` or the reason of the failed probe, or
`not offered` for `rate_limits_available: false`. A read that ends later writes
nothing.

Measured with SDK 0.3.358 and CLI 2.1.358
([#2246](https://github.com/sakuraiyuta/kaoiro/issues/2246)): when the vendor's
usage endpoint answers HTTP 429, the reply is `rate_limits_available: true` with
`rate_limits: null` and no error, and the CLI does not ask again for 300 s. It
answers from its own copy while that is at most 60 minutes old, which the
wrapper cannot tell from a new value. One refusal still stood 8 minutes after
the measuring reads had stopped and was over after 13. Whether asking meanwhile
prolongs it is unknown. Check these again when the SDK changes.

The [live measurement](../../evidence/issue-408/2026-09-26-pre-turn-rate-limits.md)
records the SDK and startup results.

### Rate-limit windows and per-model weekly meters

Sources ([issue #1090](https://github.com/sakuraiyuta/kaoiro/issues/1090)):

- A `rate_limit_event` sets the window its `rateLimitType` names. A
  `seven_day_overage_included` event is ignored: the CLI's own usage screen
  labels it as the Fable meter, so it is not folded into the all-models
  `seven_day`. CLI 2.1.327 was not observed to send it.
- The SDK's experimental usage request
  (`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`) runs at
  `system/init`, after every `rate_limit_event` and after every result, with
  `skipBehaviors: true` (the local transcript scan only feeds the unused
  `behaviors` field). The startup probe makes the same request.
- Both read `five_hour`, `seven_day` and `model_scoped[]`, the per-model
  weekly rows (for example `display_name: "Fable"`).

Each `model_scoped` row becomes the window `seven_day_<name>`:

1. **Key.** Only a `display_name` of one word of ASCII letters and digits, at
   most 22 characters (`^[A-Za-z][A-Za-z0-9]{0,21}$`), is used. The key is
   `seven_day_` plus the lower-cased name, at most 32 bytes. Other names are
   skipped, never rewritten. A key equal to a window a `rate_limit_event` can
   name (such as `seven_day_opus`) is skipped too, so scoped rows never write
   or remove those windows.
2. **Identity.** A key keeps the exact name that published it. A row with
   another spelling of the same key ("Fable" and "FABLE"), from either source,
   or two rows for one key in the same reply, remove the window, and the key
   is not published again for the wrapper lifetime. A changed name shape thus
   hides the window and never shows a wrong value.
3. **Value.** The last observed value per key. A row with a new `resets_at`
   and no usable `utilization` drops the old utilization. A startup probe row
   replaces the whole window. A malformed row is skipped and its siblings are
   applied.
4. **Removal.** Only an explicitly empty native `model_scoped` array (the
   endpoint listed no per-model window) removes the scoped windows. An absent
   array, a reply that lists other models only, or a non-empty array with no
   usable row removes nothing.
5. **Precedence.** A startup probe row applies to a key only if no native
   reply has set that key and no explicitly empty native array has been seen.
   For `five_hour` and `seven_day`, a probe value applies only to a window
   that no native event or reply has set.

**Freshness.** A scoped window is the last observed value: the pre-turn or
probe reading at init, spawn and restore, and the reading after each Fable
turn.
After a turn that did not use the model, the reply can omit `model_scoped`,
which leaves the last value in place. That value is not a lower bound, because
the vendor documents model-specific resets; read it with `resets_at`.
Readings taken seconds apart differed by one utilization point once.

The [measurement](../../evidence/claude/issue-1090/usage-scoped-windows-2026-12-11.md)
records what CLI 2.1.327 sends.

### Task (subagent/workflow) messages

The parent session yields the lifecycle of subagents / local workflows started
by the Task tool as additional `type:"system"` subtypes. kaoiro derives these
into subagent/workflow notifications ([tasks](../protocol/tasks.md),
[ADR-0019](../../adr/0019-subagent-workflow-entity-and-task-envelope.md)).

| subtype | Main fields |
|---|---|
| task_started | task_id, description, subagent_type, task_type, workflow_name, tool_use_id, skip_transcript, ambient, **prompt** (undocumented; unwired) |
| task_progress | description and summary (both not read for the task envelope), subagent_type, usage{total_tokens,tool_uses,duration_ms}, last_tool_name |
| task_notification | status(completed/failed/stopped), summary (read for notification admission only), usage, **output_file** (undocumented; used for origin correlation, not emitted on the task envelope) |
| task_updated | task_id, run_id, patch{status(pending/running/completed/failed/killed/paused — broader than F3's four values), is_backgrounded, …}; read only for notification admission (below), not for the task envelope |

`task_started.prompt` (the complete instruction to the started subagent) and
`task_notification.output_file` (a local file path) are undocumented fields
whose existence was found by SDK observation, but they are not wired to the
`task` envelope (rationale and source: [ADR-0047](../../adr/0047-task-envelope-schema.md)
addendum). `task_updated` is a fourth subtype whose `status` is broader than
the coarse four-value lifecycle of [ADR-0019](../../adr/0019-subagent-workflow-entity-and-task-envelope.md)
F3, and is outside v1 scope for the task envelope (that ADR's addenda). The
host knows this subtype and does not warn about it; any other unknown `task_*`
subtype is logged. Of its `patch`, only `is_backgrounded` is used, for
notification admission; the session, task, run and tool-call IDs of the message
are read to match it to its task.

For what of these reaches the task envelope, including the `Bash` /
`Monitor` call description, see
[content](../protocol/tasks.md#content-of-a-claude-code-task-envelope).

These do **not enter** `KaoiroState` (they do not change the parent state).
They are derived separately into the dedicated `task` envelope
([tasks](../protocol/tasks.md); implemented — stage 1 (wrapper), stage 2
(server), stage 3 (dashboard overhead ring)).

A background Bash, Agent or Workflow completion can resume the SDK without a
new wrapper input. Without native continuations, the host keeps a bounded
record (64) per started `local_bash`, `local_agent` and `local_workflow` task,
tied to its `run_id`, and creates a notification candidate only for a record
that runs in the background, since a foreground Bash also emits
`task_notification` without an autonomous continuation. With native
continuations, the default, it keeps no such record: their
[own registry](#native-continuation-ownership) tracks the tasks.

- Bash and Agent are background when `task_started.is_backgrounded` is true.
  A Bash moved to the background by its timeout starts with `false` and is
  promoted by a `task_updated` with `patch.is_backgrounded: true` for the
  same run (`false` returns it to the foreground). A promoted Agent is not
  admitted.
- A Workflow `task_started` carries no `is_backgrounded`; it is registered
  as background unless the field is `false` or `parent_task_id` is present.
- A start for the same run keeps an earlier promotion, a newer `run_id`
  replaces the record, and an older or one-sided `run_id` is ignored. A
  `task_notification` whose `run_id` differs from the record is ignored and
  leaves the record in place. A frame naming another session clears every
  record first.

The parent host correlates the candidate with the subsequent root
`UserPromptSubmit` and `PreToolUse` hooks before authorizing an inter-agent
call. A prompt ID shared with a confirmed live wrapper turn retains that turn's
reply snapshot and terminal result; a fresh ID with no live owner starts an
independent notification turn from confirmed completed input. An unknown task,
subagent call, retired prompt ID, or unmatched result cannot borrow the newest
wrapper turn. Notification candidates received during a live turn are retained
until its terminal boundary; unmatched candidates release the next-input
barrier after a bounded 10-second wait. With native continuations the
[wait below](#waiting-for-a-notification-turn) takes their place.
For an Agent notification, the hook may strictly omit `<output-file>` or carry
the exact path from its SDK `task_notification` frame. Either form requires the
known one-use background-task candidate, matching session, task and parent tool
IDs, status, and SDK summary in `<result>`. A present but empty, duplicated,
malformed, or mismatched path is rejected; it is never treated as omission.
A Bash notification requires the exact `<output-file>`, the SDK summary in
`<summary>` and no `<result>`. A Workflow notification requires the exact
`<output-file>` and the SDK summary in `<summary>`; its `<result>` (the
script's return value) and `<diagnostics>` are never compared.
The CLI XML-escapes `&`, `<` and `>` (once; `"`, `'` and newlines are kept)
in `<summary>` and in the Agent `<result>`, but not in the IDs, status or
`<output-file>`. The host never decodes the prompt: a compared summary or
result must equal the SDK text or that text escaped once, and the IDs,
status and output file need exact equality
([evidence](../../evidence/claude/background-notification-admission-2026-10-14.md)).
A Bash or Workflow `<summary>` may instead equal the
[shortened form](#shortened-completion-summaries) of the SDK text.
While a turn is active (a wrapper turn or an admitted notification turn), a
hook for a new prompt ID makes that interval ambiguous unless it is uniquely
recognized as the wrapper's input. This applies after the earlier branches: a
prompt ID already attributed to a turn, and any hook during a foreign
occupancy, are handled there instead. A uniquely recognized input matches the
active wrapper input (a notification turn has none), does not also match a
pending notification, does not come from the `system` source, and belongs to
the interval's session. The hook prompt matches a string input when it is
byte-equal to it. It matches array content when it equals one of its text
blocks, or, when there are two or more text blocks, the CLI's rendering of
them: the text blocks in order, joined by a newline, with the whole string
trimmed. With an empty or whitespace-only instruction body, the wrapper adds
the [attachment-only line](attachment-rendering.md#fit-to-sdk). For images
and PDFs alone the hook matches that one text block exactly. With a text or
Office attachment, the hook matches the joined rendering, starting with the
first file's `[file:` line and ending with the instruction line ([measurement](../../evidence/claude/issue-1258/attachment-hook-prompt-2026-11-30.md)).
Once the interval is ambiguous, its next result stops
admission whatever its origin; a `task-notification` origin does not resolve
the ambiguity. The host stops admission
and revokes inter-agent send authority while keeping the wrapper owner until
stream teardown. The wrapper reports `state=error` and stderr contains
`notification result ownership ambiguous` and `notification result fail-stop`.

#### Shortened completion summaries

The pinned CLI (measured on 2.1.321) shows the model a completion summary
longer than 1,000 UTF-16 code units in a shortened form, while the SDK frame
keeps the whole text. The
shortened form is the first 500 and the last 300 code units of the SDK
summary around `\n\n... [N characters truncated] ...\n\n`, where N is the
number of code units dropped. A cut never splits a surrogate pair: the head
or the tail is then one unit shorter and N one higher. The text is escaped
after it is shortened.

A completion `<summary>` is accepted when it is byte-equal to the SDK summary
escaped once or to this shortened form escaped once, and rejected otherwise.
Both forms are derived from the SDK text alone, so a CLI that shortens in any
other way is rejected rather than trusted. This applies to the Bash and
Workflow summary above and to every non-Agent completion in
[native continuation mode](#native-continuation-ownership). An Agent
`<result>` is compared whole.

The rule is measured for successful Bash completions and for Monitor
completions
([evidence](../../evidence/claude/issue-1068/shortened-completion-summary-2026-11-10.md)).
Workflow, failed and stopped completions were not measured; if the CLI
shortens one of them differently, that notification is rejected. A Monitor
event summary is not shortened and is still compared whole.

#### Foreign root intervals

A root interval whose opener the host cannot name (for example a background
`Agent` hand-back turn) is a *foreign root occupancy*. It is established by a
fresh-prompt-ID root `UserPromptSubmit` hook that matches no wrapper input and
no pending notification, or, when no hook was seen, by a busy frame with
`parent_tool_use_id === null`; child frames never establish it. The host grants
no send authority to it: root calls stay `unbound_tool_call`. It holds the
next-input barrier (including a pending pushed receipt, which resolves as
`unknown(foreign_occupancy)`), pauses notification candidate clocks, and
suppresses the turn-backed-state warning. A same-ID notification hook folds
into it without a token.

Any result under a live interval (a wrapper turn, an admitted notification
turn or an occupancy) must carry a `result_index` above every index seen
earlier in the host run; the index is a run-wide sequence, so the boundary
survives a session rebind and a stale result never lowers it.

Each live interval has one session binding: the host's known session when the
interval opens, else the first session a hook or frame in it names. Every later
hook, frame and result, terminal or not, is checked against that binding, and
it is never replaced; the host learns a session only through that check. A
conflict is kept as interval ambiguity (the rebind cleanup does not erase it)
and stops admission at the interval's terminal; an occupancy that sees another
session, and a result without a session ID, stop admission at once. Only a
result preceded by no session evidence at all (a startup error) supplies its
own ID.

The occupancy ends only at a result of the same session that passes those
checks. The result is displayed; no
admitted-turn callback fires, its prompt ID is retired, and candidate clocks
are rearmed in full. `conversation_reset`, compaction boundaries and an
interrupt ACK are not terminals and keep the barrier.

While a wrapper turn, an admitted notification turn or an occupancy is live, a
fresh-ID root hook that is not the uniquely recognized wrapper input marks the
interval identity ambiguous. A uniquely recognized wrapper input is the live
wrapper turn's yielded input, matched by the text rule above, from the same
session, not `system`-sourced and not also a full rendering of a pending
notification. Once ambiguous, no
result settles or releases anything: the next terminal stops admission. An
exact repeat of a retired result (same UUID, complete origin including the
peer sender and hand-back flags, and outcome) is ignored; a reused
`result_index` with any other identity stops admission.

An occupancy failure (ambiguous interval, wrong session, missing or
regressing `result_index`, session rebind frame, stream EOF) stops admission
with no owning token and enters `error`; recovery is the procedure below. A
result without the task-notification origin at an admitted notification turn
stops admission the same way, but with that turn's token. Both fail-stops
abort the SDK, which can stop a running child subagent or background command
(see [recovery](#recovering-a-fail-stopped-claude-wrapper)). A
foreign occupancy has no time bound: the hold lasts as long as the root
computation.

### Live delivery receipts and root ownership

With [Claude phase-2 delivery controls](../configuration/wrapper.md#claude-phase-2-delivery-controls)
enabled and delivery modes v1 negotiated, the host can push an early peer
batch into a live streaming-input `Query` without starting another wrapper
turn. A server-granted yield first needs a successful `yield_claim`; the host
then pushes its message with `priority: "now"`. The running tool finishes
before the current turn's result, and the pushed message starts a root prompt
with a new turn owner. Ordinary input from that peer remains serialized
behind the root until it settles. See [Claude recipient handoff](../inter-agent/delivery.md#claude-recipient-handoff)
for reply tickets, stages, and scheduling bounds.
This receipt path grants a new root owner only for a hook matching the one-use
receipt. Unmatched continuation hooks retain the existing admission guards;
phase 2 does not admit an arbitrary new prompt ID.

Each push has a one-use receipt bound to the current session, host generation,
`Query`, eligible turn, and exact text digest. The trusted
`UserPromptSubmit` hook decides whether it was folded into the live turn,
started a new root, or has an unknown handoff. The root branch voids its
provisional fold tickets. A hook with the `fold_id` but a different digest is
recorded as `unknown(digest_mismatch)` and creates no owner. The original
turn's default reply snapshot does not advance for a fold; only a ticket
spent by an actual call credits that input to completed history.

After the old result, the input iterator holds the next queued root while a
pushed receipt is pending. A live task-notification turn pauses that receipt's
deadline. If the root hook remains absent past
`pending_receipt_root_timeout_ms`, the host records
`unknown(root_hook_timeout)` for the pushed item, cancels queued roots with
`receipt_timeout_fail_stop`, freezes tool origins and admission, and enters
`error`. Queued roots were not handed to the engine and settle with
`failed_before_handoff`. Late results cannot reopen the failed host. Stderr
diagnostics count root-hook timeouts and notification clock pauses; folded
recovery capacity evictions carry a reason and count.

A host that closes while a receipt is pending, by a fail-stop or a stop, stops
holding: a closed host ignores hooks, so the input iterator returns and the
root-hook timeout no longer fires. The receipt then settles as `unknown` from
what the SDK stream still reports (a session change), and at the latest as
`unknown(stream_eof)` when the stream ends.

#### Instructions that the CLI ended without reading

When the stream ends, the host sends one failed `result` if operator instructions may not have reached the model. It counts those in its queue when it first closed, and each push not settled as a fold or root, unless the transcript after the push holds its own row (the prompt as given to the model; the `enqueue` row is not enough): after a close the CLI can still finish a short tool and read the push, without a hook to the host. If the transcript cannot be read, the push counts.

Not reported: a wrapper that died itself, a fail-stop that stops recovery (the link closes before the stream ends), an attachment still being converted, an instruction already handed over as a turn, and a push read before the model answered. An answer to a question is not counted. A log restored from the transcript loses the notice.

The [E1–E4 native measurements](../../evidence/issue-429/2026-09-28-claude-fold-measurements.md)
establish the measured running-tool fold, byte-identical hook text, new root
after a text-only result, and `priority: "now"` cut under isolated settings.
They do not establish the phase-2 wrapper's complete behavior under the
operator's production settings.

### Reserved resume notes after compaction

A nonblank `request_compact.resume_prompt` is queued once at its matching
compact boundary. `resume_fired` means host queue acceptance, not model delivery.
The note retains its supplied bytes behind an explanatory prefix and a unique
`[kaoiro-resume:…]` correlation line. It uses SDK priority `later` so it starts
an ordinary wrapper root instead of folding into a notification's authority.

The SDK pulling the note does not start its token or watchdog. A pending
receipt holds later wrapper inputs and live pushes until the trusted prompt
hook confirms the exact prepared text, session, Query and host generation.
The confirmed root gets the ordinary reply basis, tool origins and start,
admission and end callbacks. A native notification retains its own proof and
result owner; a foreign interval gets no send authority. Notification terminals
cannot settle an unadmitted note. A same-ID fold, conflicting live root,
context/digest mismatch or ownerless terminal fails closed; the note is never
resent or promoted into a notification's permissions.

`later` does not guarantee FIFO with native notifications. A persistent Monitor
can enqueue another notice after the note and still overtake it. `next` avoids
that overtake in a text-only schedule but can fold at a foreground tool boundary,
so it does not preserve ordinary-root authority. Stop persistent Monitors before
compaction when possible. There are two receipt budgets, both starting at yield:

- The idle budget is `max(pending_receipt_root_timeout_ms, 30 seconds)`, so
  30 seconds by default. A live push uses the plain setting, whose default is
  also 30 seconds. The note keeps its floor when the setting is shorter, since
  the CLI can take more than 2 seconds to read a note after compaction
  ([issue #1158](https://github.com/sakuraiyuta/kaoiro/issues/1158),
  [measurements](../../evidence/claude/2026-11-16-compact-resume-latency.md)).
  The setting can lengthen the note's budget but not shorten it below the
  floor; raising it also lengthens live pushes. `resume_pending` records the
  value as `idle_limit_ms`. The budget pauses under tracked native or foreign
  occupancy and resumes afterwards, without restoring spent time.
- The total budget uses the resolved Claude watchdog `inactivityMs` (default
  30 minutes). Unlike the watchdog, it counts occupied time and never renews
  on SDK progress or notification changes. It also counts while that
  notification turn waits for the operator, so an approval left open for the
  whole budget expires the note. A shorter watchdog setting can
  therefore expire a note during one healthy long notification turn. An absent
  or invalid direct Host budget falls back to 30 minutes; it cannot disable
  the limit. The CLI retains its existing invalid-configuration rejection.

A reserved note is selected before peer or operator input queued during compact,
so its receipt establishes the input barrier before those ordinary roots.

Total expiry records `root_hook_timeout` with reason `starved`, freezes admission
and enters sticky `error`. The following `resume_receipt_rejected` record is the
disposition of that same timeout, not a second failure. A late hook cannot acquire a token after the deadline.
This bounds the input barrier; it does not guarantee delivery under an infinite
notification stream or force the background CLI process to exit promptly.

The previous terminal must finish ownership settlement before the next resume
root is admitted. A fresh-ID resume hook may wait for the live interval to retire and its
terminal reduction to finish, with one 5-second ceiling across both waits.
A timeout refuses admission and fail-stops; a same-ID fold is refused immediately.
The SDK can deliver a hook while the previous terminal is still unread by Host. Close, reset,
EOF and receipt expiry cannot revive a waiting admission callback.

Existing system logs expose `resume_pending` and its total limit, followed by
`admitted_root`, a rejection or cancellation, without logging note text. The
stream-derived state is unchanged: an idle-like `waiting_input` after compact
can still have a pending receipt. It is not evidence that the input pipeline
is empty. An intentional session replacement cancels the note without replay;
EOF or an in-place reset after submission fails closed. Reservations discarded
before submission keep the existing reset behavior.

When updating the SDK/CLI dependency pin or lock, run the native compact-resume
tests in **both ownership modes**, including distinct root receipt after a
notification terminal, N2 enqueue after the note, exact multiline digest
admission and the occupied total deadline. A changed fold/order contract must
be resolved before release. See [compact resume measurements](../../evidence/claude/2026-11-06-compact-resume.md).

### Recovering a fail-stopped Claude wrapper

A fail-stopped host never admits input again, so recovery always means a new
wrapper process. (The pushed-root case in the table below freezes only
inter-agent admission and leaves the host open, but it also needs a new
process.) Under a runner, that process usually starts without operator action.

**Automatic path.** `AgentHost#failStopAdmission`
(`wrapper/claude-code/src/host.ts`) closes the host, cancels queued input that
has not reached the SDK, and wakes the input iterator. For every fail-stop
except the turn watchdog's, it then aborts the SDK the same way `host.close()`
does. Closing the CLI's input alone would not end the CLI: it stays until its
background commands end, and the SDK keeps the input open while a background
subagent runs. The abort closes the input, the SDK sends the CLI `SIGTERM`
2 s later, and the wrapper attempts `SIGKILL` 4 s after the abort if the CLI
is still alive, without waiting for it to exit. The running turn, background
commands and subagents can be interrupted; their partial side effects remain,
and after a `SIGKILL` background descendants can survive. On stream teardown,
`#finishHost("stream_eof")` runs. `host.run()` returns normally after EOF or
when it absorbs the SDK's `AbortError` with the host abort signal set. Other
transport errors propagate and `runClaudeCli` reports `crash`. The SDK can
also report a CLI crash after the abort as `AbortError`, hiding the crash and
its stderr tail. If `host.run()` returns normally and the remaining cleanup
completes, `runClaudeCli` (`wrapper/claude-code/src/cli.ts`) reports the
disconnect reason `stop` and exits with code 0. A session-binding failure
takes the same fail-stop and abort but also stops recovery: the host blocks
the checkpoint, and `runClaudeCli` throws the recovery failure instead of
reporting `stop`. After the wrapper exits, the runner's `Supervisor#onExit`
(`runner/src/supervisor.ts`) treats every exit it did not request (no stop,
restart or reset in progress) as a crash, whatever the exit code. It refuses
recovery for exit code 79, an unreadable, invalid or blocked checkpoint, or a
resume session another wrapper owns; otherwise
`#relaunch` starts the wrapper again: up to `MAX_RESTARTS` (5) relaunches per
`RESTART_WINDOW_MS` (60 s) window. Any launch other than an automatic relaunch
(spawn or restore, restart, session switch, session reset, or reset rollback),
or an exit more than 60 s into the window, starts a new window. Recoverable notification/result ownership and root-hook failures may use a
new host with the last candidate/live checkpoint. Watchdog and contradictory
session/native binding block automatic resume; the failed host never reopens.
None of these steps has a guaranteed duration. In the
[measurements](../../evidence/claude/issue-1188/fail-stop-abort-2026-11-20.md#runner-relaunch),
the wrapper exited about 2.3 s after the fail-stop, the relaunched wrapper
connected 2.86–2.91 s after it, and an input sent 1.5 s after the new
wrapper's first state finished 4.81–4.97 s after the fail-stop.

**Session after relaunch.** The runner selects the latest launch-owned
candidate/live checkpoint rather than its original spawn argument. A fresh id
is recorded before its first turn completes. Candidate resume is attempted
before fresh; classified pre-init refusal may fall back fresh, whereas confirmed
live or explicit resume refuses silent replacement. See
[wrapper-exit recovery](../protocol/runner-control.md#wrapper-exit-session-recovery)
for the structural Claude error predicate, restart refusal, cap and limits.
When the relaunch resumes the session the aborted CLI ran, the first model
request of the next input has carried a `<status>stopped</status>`
task-notification for each Bash command and subagent the abort ended; this was
measured for those two and is not guaranteed for every interruption. A fresh
session does not receive it.

**When the operator must act.**

| Case | Why | Action |
| --- | --- | --- |
| Turn watchdog fail-stop | The watchdog stops the host when a turn stays inactive past its limit and does not end within the interrupt grace, or when it cannot interrupt the turn or attribute it. This fail-stop does not abort the SDK. Closing the CLI's input is not expected to end such a turn, so the wrapper may never exit (inferred from the code, not measured), and its blocked recovery checkpoint stops the runner from relaunching it even after it exits. | Use the procedure below. |
| Pushed root ownership unavailable | The coordinator could not adopt a pushed root (`InterAgentTurnCoordinator#adoptPushedRoot` found no lease, or the root token already had a batch). `runClaudeCli` freezes only inter-agent admission and sends; the host is not closed, reports no `error`, keeps accepting operator input, and the wrapper does not exit. | Use the procedure below. |
| Restart cap reached | An unrequested exit after 5 relaunches in the same window logs `exceeded restart cap; …; leaving down`, and the runner stops relaunching. | Remove the cause, then **復帰**. |
| Context lost after a fresh relaunch | See the session paragraph above. | Switch the agent back to its earlier session. |

The procedure: use the dashboard's **終了** action on the affected agent card
to terminate the wrapper: the runner sends the wrapper SIGTERM, and the
wrapper's `host.close()` aborts the SDK, which ends the CLI, escalating from
SIGTERM to SIGKILL if the CLI does not exit. Wait until the card shows
`disconnected`; the server rejects restore
while that wrapper is still live. Then use the card's **復帰** action, which
resumes the session in the server's session pointer (a fresh session when the
pointer holds none). Confirm that the agent
reconnects and reports `idle` or `waiting_input` with a new live wrapper, and
that new input can be accepted.

After an unexpected disconnect, the first live state can also trigger a
[return notice for conversation peers](../inter-agent/errors.md#return-after-an-ordinary-terminal-disconnect).

On either path, the old wrapper's unresolved owner is settled on stream
teardown, once, before the new wrapper starts. A session reset cannot recover
the live `error` state: the reset endpoint accepts only `idle` or
`waiting_input`. The server's reply basis comparison remains in force after a
relaunch or restore, and a new wrapper generation admits input only after its
own join and reply-basis negotiation succeed.

The dated SDK 0.3.220 observation is preserved in
[Claude SDK boundary evidence](../../evidence/claude/sdk-boundaries-2026.md#task-notification-terminal-paths).

### Permission callback (canUseTool)

```typescript
type CanUseTool = (
  toolName: string,
  input: ToolInput,
  options: { signal: AbortSignal; suggestions?: PermissionUpdate[] }
) => Promise<PermissionResult>;

type PermissionResult =
  | { behavior: 'allow'; updatedInput: ToolInput; updatedPermissions?: PermissionUpdate[] }
  | { behavior: 'deny';  message: string; interrupt?: boolean };
```

With `permissionMode: 'default'`, `canUseTool` is called for tools not decided
by a rule/mode. kaoiro leaves the Promise pending, waits for client-UI approval
or denial, and returns `behavior` = the driver for `waiting_permission`.

The wait has no deadline unless `permission_timeout_ms` is set, and the
[turn watchdog](../configuration/runner.md#behaviour-settings) does not count
it. A wait that no turn owns, such as one of a background subagent, holds
nothing off. Neither does a wait that was open when an interrupt was
requested; one that opens later does. If the CLI hangs while it waits,
terminate the agent and restore it.

On a confirmed [session offer](../protocol/permission-requests.md#remembering-a-tool-approval),
the host returns one `updatedPermissions` entry with `type: "addRules"`,
`behavior: "allow"` and `destination: "session"`. An ordinary approval
omits it. The host emits one system line such as
`Permission for the rest of this session was chosen: commands, reading files`
when it returns the update. The engine still decides whether a rule applies.
With SDK
0.3.354 and CLI 2.1.354, a remembered `npm run *` rule stopped applying
in auto mode and applied again on return to default.

`toolName === "AskUserQuestion"` takes a separate path. It carries structured
questions (`AskUserQuestionInput`: `questions[].{question, header, multiSelect,
options[].{label, description, preview?}}`) to a dedicated dashboard dialog
and waits for the operator's selection = the driver for `waiting_question`.
It returns the answer to the SDK as
`{ behavior: "allow", updatedInput: { ...input, answers: { [質問文]: 選択 label } } }`
(deny on cancel / timeout / close), and the model receives it as
`AskUserQuestionOutput`. See [ADR-0027](../../adr/0027-askuserquestion-envelope.md).

Evaluation order: PreToolUse Hook → Deny → Allow → Ask → Permission Mode →
canUseTool → PostToolUse.

> **Verification note (2026-06, SDK 0.3.162, headless live run)**: In the
> initial observation, `canUseTool` did not fire in any configuration tested,
> but **a follow-up experiment (2026-06-11, issue #1) confirmed the ask path
> fires**. Settled behavior:
>
> - When `canUseTool` is specified, the SDK always passes
>   `--permission-prompt-tool stdio` to the CLI (observed in sdk.mjs). The path
>   itself is not broken.
> - Before reaching ask, a tool call can be resolved automatically by preceding
>   gates: `allowedTools` permission, the safe-command classifier, auto-allow
>   for in-sandbox operations (observed: even with `allowedTools: ["Read"]`,
>   Bash `echo` runs without passing through canUseTool), and various auto-deny
>   cases (denial surfaces in a `system`/`permission_denied` message with
>   `decision_reason_type`).
> - **`canUseTool` fires for an operation escalated to ask**. The observed
>   minimal reproduction uses `permissionMode: "default"` + `settingSources: []`
>   and asks Bash to write outside the sandbox (`touch ~/...`); it fires and
>   the denial message is reflected in tool_result.
>
> **Implications**: (1) `allowedTools` is a local list of tools that run without
> asking, not a limit on the others ([threat-model](../../architecture/security-threat-model.md)).
> (2) `waiting_permission` is driven in practice only by dangerous operations
> that cannot be resolved automatically or occur outside the sandbox, so the
> approval UI (Phase 3) operates only where human approval is required — as
> designed. The previous non-firing observation occurred because every tested
> operation was resolved by a preceding gate.

#### Commands for manual verification (canUseTool firing boundary)

The 2026-06 manual probe used `curl --version` under the wrapper defaults.
Its classifier paths and SDK setting boundary are in
[Claude SDK boundary evidence](../../evidence/claude/sdk-boundaries-2026.md#canusetool-firing-boundary).

### Control (gap 1 settled)

- Multi-turn control: in **streaming-input mode**, which passes an
  `AsyncIterable<SDKUserMessage>` as the `query()` prompt, additional messages
  can be sent to the running session.
- Interrupt: `Query.interrupt(): Promise<void>`.
- Mode change: `Query.setPermissionMode(mode)`.
- Process termination on `SIGTERM` (issue #391): the CLI's `SIGTERM` handler
  calls `close()` directly, never `interrupt()`. `close()` aborts an
  `AbortController` wired into `Options.abortController`, which drives the
  SDK's own subprocess escalation. Every fail-stop except the turn watchdog's
  aborts the same controller
  ([recovery](#recovering-a-fail-stopped-claude-wrapper)). The wrapper attempts
  `SIGKILL` on its direct CLI child four seconds after host abort if it is
  still alive; it does not wait for the child's exit. This does not contain
  a tool's `SIGTERM`-ignoring descendants. See
  [adapter-contract.md](adapter-contract.md#sigterm-handling-and-process-termination-timing)
  for the measured timing and the runner-grace interaction.
- Observation (message sequence) and control (input + interrupt + canUseTool)
  **complete in the same Query** (no separate mechanism needed). This settles
  ADR-0001's “details settled during implementation.”

`PermissionMode`: `default` | `acceptEdits` | `bypassPermissions` | `plan`
(and, depending on the environment, `dontAsk` / `auto`).

The dashboard uses mode descriptions based on Claude Code's
[permission modes](https://code.claude.com/docs/en/permission-modes) and
[sandboxing](https://code.claude.com/docs/en/sandboxing) documentation,
reviewed 2026-12-17. Mode is a baseline for approvals, not an OS write limit.

#### Notes on switching model / effort (#54 live verification, 2026-06-25, SDK 0.3.187)

The model / effort of a running session can be switched from the same `Query`
in streaming-input mode. Boundaries settled by a headless live run:

- **Getting options**: `supportedModels(): ModelInfo[]`. Each `ModelInfo` has
  `value` (API alias) / `displayName` / `description` / `supportsEffort` /
  `supportedEffortLevels`. The live return values were `default` / `opus[1m]` /
  `sonnet` / `sonnet[1m]` / `haiku` (only haiku does not support effort).
  The slash-command list is separately available from `supportedCommands()` /
  init's `slash_commands` (#34). During fresh idle before the first turn, the
  startup probe's `initializationResult.commands` seeds `ext.slash_commands`
  with probe source priority, surfacing `/` completions immediately. Live
  `system/init`, `supportedCommands()`, and mid-session `commands_changed`
  messages supersede probe readings with live Query authority (issue #424).
  The probe projects each `SlashCommand` to its colon-qualified alias when it
  has one (`anthropic-skills:built-in-browser`), else to `name`. This rule is
  empirical: the SDK types do not define how init's `slash_commands` is
  spelled. Measured on SDK 0.3.284 (2026-10-01): the projected
  `initializationResult().commands` and live `system/init` `slash_commands`
  were both 145 entries, equal in order, with no difference either way. 33
  rows carried a colon alias, and 9 rows carried only colon-free aliases and
  kept `name`. Re-measured on SDK 0.3.289 (2026-10-04) against a loopback API
  with an isolated config (skills and plugins linked, no account-provided
  skills): 100 entries each, equal in order; no row carried a colon alias, so
  that branch of the projection was not exercised on 0.3.289. Re-measure this
  when the SDK is bumped. The probe runs in an
  isolated temporary cwd with no MCP servers, so project-scoped commands and
  MCP-provided commands are expected to be missing until the first live
  turn. This is inferred, not measured. If the probe fails, the list stays
  empty until the first turn's `system/init`, as before.
  Bare `/model` and `/effort` do not surface as
  SDK control and are only input text, so the dashboard constructs the
  selection UI from these lists.
- **Selection before the first turn (#107)**: Because `supportedModels()` waits
  for Query initialization, it cannot supply the catalog before an idle-wait
  spawn. Runner registration and the wrapper's first idle `ext.models`
  advertise the single-row `default` bootstrap
  ([catalog](claude-model-catalog.md)), so
  LaunchDialog / AgentDetail can choose the first turn's model / effort. After
  SDK initialization, replace it with the account-aware `supportedModels()`
  return and retain no bootstrap-only option. Bootstrap does not guarantee
  entitlement; an SDK
  control rejection is displayed loudly as `switch_error`. The idle-wait
  wrapper delays Query creation itself until first input and buffers
  `set_model` / `set_effort` in startup Options meanwhile. Thus selection does
  not race SDK initialization and applies to the first turn itself.
- **Switching model**: `Query.setModel(value)`. `value` is the alias above. It
  succeeds without an exception.
- **Follow-up observation of canonical IDs (2026-07-31, SDK 0.3.220)**: A
  `Query` with `Options.model = "claude-sonnet-5"`, an isolated temporary
  directory, and a never-yielding prompt produced a successful
  `initializationResult`. However, that result's keys did not include `model`.
  During eight seconds of iterator observation without a first user input,
  only `hook_started` / `hook_response` appeared; `system/init` did not.
  Therefore this observation does not settle the representation (alias /
  canonical) of `model` returned by init. After initialization,
  `await q.setModel("claude-sonnet-5")` completed without an exception.

  kaoiro's preservation of the input representation is not an inference about
  the SDK's init representation; it is a contract at the wrapper boundary.
  Catalog aliases / `resolvedModel` are used only as matching metadata;
  `setModel`, startup `Options.model`, and state `#model` preserve the caller's
  string. Neither alias→canonical nor canonical→alias rewrites it.
- **Switching effort**: There is no dedicated setter;
  `Query.applyFlagSettings({ effortLevel })` is used. The value range is
  `EffortLevel = low|medium|high|xhigh|max` (`maxThinkingTokens` is deprecated).
  The `Settings.effortLevel` type stops at `xhigh`, but the runtime accepts all
  values through `max` without exception (verified by a live run).
- **Application granularity**: Both apply **to subsequent turns** (no session
  restart needed) = per next message. This settles #54's open question,
  “session-wide / per next message.”
- Broker path: the wrapper exposes options in `state_change.ext.models`, and
  receives and applies server → wrapper `set_model` / `set_effort` control
  ([protocol channels](../protocol/channels.md#directional-message-types-v0-settled)).

<a id="hooks-sdk-surface-kaoiro-wires-only-cwdchanged"></a>

### Hooks

State is derived from the message sequence and `canUseTool`. The host
registers `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
`PostToolUseFailure`, `PermissionDenied`, `Stop` and `StopFailure` (prompt and
tool ownership, native continuations) and `CwdChanged`, each merged with
caller-supplied hooks.

The `CwdChanged` hook (#64) is the only path that reflects cwd changes after
init in `state_change.ext.cwd` by piggyback (messages other than `init` do not
carry cwd). The hook emits no envelope; it assigns `#cwd` synchronously and
stamps it on the next `state_change` (the same pattern as `pending_permission`).

### State-derivation mapping

| kaoiro state | Derivation trigger (SDK) |
|---|---|
| `idle` | Receives `SDKSystemMessage` (init) while the state is not already `sending`; a `sending` state is kept ([issue #1564](https://github.com/sakuraiyuta/kaoiro/issues/1564)), and so is a wait state while its request is open |
| `sending` | Outside the SDK: when the wrapper accepts an operator instruction into the input queue (rest state only). A context notice raises it only at its hand-over, because the end of its epoch can still take it back ([issue #2258](https://github.com/sakuraiyuta/kaoiro/issues/2258)). The host raises it again from a rest state, never after the host is closed, in two places ([issue #1564](https://github.com/sakuraiyuta/kaoiro/issues/1564)): when the input queue hands a wrapper root to the SDK, and right after a late `task-notification` result is shown without settling the active wrapper root, provided that root has seen no assistant, tool-result or stream frame, was not interrupted and has no open permission or question wait, and the result is not an error. Not covered: a pushed root (`fold` or `cut`) and a resume-note root admitted at their hook, and a duplicate retired result. When a request that no turn owned ends, [these rules](#requests-of-a-background-subagent) give the state. The first `SDKAssistantMessage` exits it to thinking/tool_running (#32) |
| `thinking` | `SDKAssistantMessage` content is only text/thinking. Finer granularity comes from `stream_event` (`includePartialMessages`) |
| `tool_running` | From tool_use appearing in `SDKAssistantMessage` until corresponding `SDKUserMessage` (tool_result) |
| `waiting_permission` | During a `canUseTool` call (Promise pending). See [requests of a background subagent](#requests-of-a-background-subagent) for a call outside a turn |
| `waiting_question` | During a `canUseTool` call with `toolName === "AskUserQuestion"` (Promise pending), [ADR-0027](../../adr/0027-askuserquestion-envelope.md) |
| `waiting_input` | After `SDKResultMessage`, while streaming input awaits the next message. When a request that no turn owned ends, [these rules](#requests-of-a-background-subagent) give the state. |
| `done` | `SDKResultMessage` subtype `success` (instant → `waiting_input`) |
| `error` | `SDKResultMessage` subtype `error_*` / is_error, or `SDKAssistantMessage.error` |
| `disconnected` | Outside the SDK (wrapper ↔ server disconnect; derived server-side) |

Since CLI 2.1.337 a turn that ran to its end is also an error result when
auto mode could not check an action and that action did not run. The state
stays `error`, and an input that still waits for a reply gets one notice
([issue #1614](https://github.com/sakuraiyuta/kaoiro/issues/1614)). The result
and the notice carry `auto_mode_unchecked` when all of these hold
([issue #2257](https://github.com/sakuraiyuta/kaoiro/issues/2257)): subtype
`success`, `is_error: true`, `terminal_reason: "completed"`, no
`api_error_status`, no error class on an assistant message, and a
`permission_denials` entry whose `auto_mode_unchecked` is `no_verdict` or `no_check_in_session`. Other values,
such as `nobody_to_ask` outside auto mode, keep the general `api_error`. A
turn in which every such call ran when it was repeated, and nothing else
failed, is an ordinary success.

Once `sending` reaches the server, the existing session-reset state check refuses a
reset with `agent_busy` (it accepts only `idle` or `waiting_input`), where a root
waiting for its first model frame used to read `idle` and pass that check. The short
`waiting_input` between a late result and the raise, transport latency and the 2 s
dispatch cooldown remain, so no refusal over the whole interval is claimed
([session tools](../inter-agent/session-tools.md)).

`system/task_*` (subagent/workflow) **does not map** to `KaoiroState` — it does
not change the parent state and derives separately to a dedicated envelope
([tasks](../protocol/tasks.md)). Neither does an assistant, user or stream frame
with a `parent_tool_use_id`: it is a subagent's, so it changes no state, gives
the parent's result no error class and does not count as the parent's first
frame. It still counts as progress for the turn watchdog.

#### Requests of a background subagent

A background subagent can ask for a permission or an answer while the parent is
at rest ([issue #2263](https://github.com/sakuraiyuta/kaoiro/issues/2263)). The
wait state shows the request. When it ends, the host publishes one
`state_change` without it. After the host closed or stopped by a fail-stop, it
publishes none. The first rule that applies gives the state:

1. The parent's own frames already moved the state out of a wait: the state
   stays, also when other requests are open. They remain in `ext`.
2. Other requests are open: the wait state of the newest one.
3. A root that the host cannot name is running: the wait state stays, without a
   request, until a frame or the result of that root moves it.
4. An input is on its way to the model: `sending`. A queued context notice does
   not count, since it can be taken back.
5. Otherwise: `waiting_input`.

A request that is already cancelled, that comes after an admission fail-stop, or
that comes after the host closed and no turn is active, is denied without a
dialog.

### session_capabilities and optimistic stamps (2026-07-11, [ADR-0034](../../adr/0034-session-capabilities-advertisement.md) F1 / phase-15 15-4b)

This establishes the post-startup stamp contract on the Claude side. Without
waiting for `SDKSystemMessage(init)`, stamp all of them from the first
state_change directly after spawn (the idle announce emitted by cli.ts):

- **`ext.session_capabilities`**: Assemble it when constructing the adapter and
  stamp it from the first state_change (symmetric with Codex. Waiting for
  session_init makes a Codex agent display incorrectly by failing closed, so
  both engines use the same contract). Initial Claude values are
  `supports_attachments: true` / `supports_user_input_dialog: true`
  (unconditional). Add a branch once the SDK makes it conditional.
- **`ext.model` / `ext.model_source`**: **Optimistically stamp** the resolved
  startup value from config / launch (`SpawnMessage.model`) / env
  (`KAOIRO_CLAUDE_CODE_DEFAULT_MODEL`). On receiving `SDKSystemMessage(init)`
  or `SDKStatusMessage`, overwrite **only the value** (for example, Claude
  expands an alias to a canonical name), while preserving `model_source` as
  launch/env/config (do not change it to default — it would lie about the
  value's source). If unspecified, there is no stamp directly after startup;
  `model` + `model_source="default"` first appear upon `SDKSystemMessage(init)`.
- **`ext.permission_mode`**: Optimistically stamp startup
  config.permission_mode, and overwrite only its value on receiving
  `SDKStatusMessage` or when the SDK accepts a requested switch. A changed
  value is sent at once as a `state_change` with the present state, also when
  idle. A refused switch keeps the value and sends
  [`ext.switch_error`](../protocol/model-effort.md#extpending_model--extpending_effort--extswitch_error--exteffort_reset-2026-07-13-adr-0035-f1f3-phase-16). Also stamp the two-axis conversion (`ext.permission`)
  at the same time (the mapping table in ADR-0033 F2).
- **`ext.fast_mode`**: Optimistically stamp the value from launch at startup,
  and overwrite it at `SDKSystemMessage(init)` and each `SDKResultMessage`
  (`cooldown` is observed only in result).
- **`ext.effort` / `ext.effort_source`**: **An exception** — stamp only when an
  explicit startup value (`config.effort` / `SpawnMessage.effort`) exists. When
  unspecified, the wrapper does not stamp because it does not know the SDK
  default (the Claude Agent SDK does not put the default effort value in an
  event). Display it immediately only when explicit; otherwise await SDK
  reporting.
- **`ext.cwd`**: The existing CwdChanged-hook pattern (piggyback a cwd change
  after init onto the next state_change through synchronous assignment).

Implemented in phase-15 15-4b by removing the null guard on `#statusExt` in
`wrapper/claude-code/src/host.ts` (`#statusExt`) only when explicitly
specified. Necessary ext values appear in a state_change directly after startup
even before `SDKSystemMessage` (init) arrives.

## Operator answers

After a [question notice](../inter-agent/operator-questions.md#wrapper-channel),
the host can claim one answer before picking an input, even before the SDK
starts. Operator instructions (including attachments still rendering), wrapper
notices, resumes, pending receipts, notification candidates, engine turns and
a reserved reset take priority. The host can pass queued peers once, then
lets a waiting peer through before the next claim.

A reply within ten seconds takes the reserved turn. After that wait the host
continues and appends a late reply once if there is room. The claim expires
at 60 seconds. Closing the host ends the wait immediately. A refusal, timeout
or reset at rest schedules another check after 30 seconds. A notice during a
claim survives an empty reply.

The answer appears once as a user log in the conversation. The console
prints its ID. Only the matching prompt admission triggers `accepted`.
After a reconnect the wrapper resends unconfirmed IDs without their text.
A counter-question takes the same path. Its ID on the console and in the
report also has the revision.
If no acceptance is recorded, consult `my_questions` before acting.

## Constraints

- SHOULD: Use `includePartialMessages: true` when fine-grained `thinking`
  detection is needed.
- MUST: Represent `waiting_permission` with the pending `canUseTool` Promise
  and resolve it through a UI response.

## Open Questions

None. The common-envelope type/payload design is settled in
[ADR-0010](../../adr/0010-protocol-precisification.md).

## See Also

- Related specs: [protocol](../protocol/state-machine.md), [extensions](../../architecture/extensions.md),
  [architecture](../../architecture/system-overview.md), [tasks](../protocol/tasks.md)
- ADRs: [0001](../../adr/0001-agent-sdk-integration.md),
  [0019](../../adr/0019-subagent-workflow-entity-and-task-envelope.md)
- Sources: code.claude.com/docs/en/agent-sdk/typescript and others (verified
  2026-06)

## Input-bound inter-agent replies

See [the reply-basis contract](../inter-agent/reply-basis.md) for negotiated protection, native tool origin binding, inline recovery, and the staged rollout boundary.

## Live delivery policy acceptance

`AgentHost.pushLiveInput` returns pushed or declined, with a policy revision
on a supporting acceptance. It reads the shared controller after text
formatting and before any receipt, active-input, queue or quota mutation.
Operator folds, peer folds and claimed cuts use the same boundary.
`claude_live_input_accepted` records its kind, receipt id and policy revision
without input text or reply tickets. An accepted receipt remains owned by
the existing prompt-hook path across a later off transition, even when its
SDK pull follows the policy ack. See the
[operator-visible boundary](../inter-agent/delivery.md#live-delivery-policy-boundary).

## Waiting for a notification turn

The CLI opens a turn of its own after a background task completes. An input
handed over just before it would leave the owner of the next result unknown,
and the host would stop. With native continuations, the host therefore holds
the next input back from the `task_notification` of a background Bash, Agent or
Workflow until the turn of that notification has ended, or until the
notification has joined the running turn.

The wait always ends, by one of two clocks. When either runs out, the host
hands the next input over as if nothing were pending.

- 1 second for the next prompt hook. It runs while no root turn is live and no
  arrived notification hook is still reading the transcript, and each new
  completion starts it again.
- 12 seconds for one unbroken stretch without a live root turn. Neither a hook
  nor a new completion extends it, and reading the transcript has only what is
  left of it. If the reading takes longer, the host can still stop as described
  above.

After a single completion, if no prompt hook arrives for it and no root turn is
live, for example after `TaskStop` or an interrupt, the next input can therefore
start up to 1 second late.

The wait grants no reply right and does not change how a result finds its
owner. A prompt hook that the CLI has aborted opens no interval when it returns
late, because the CLI has already ended that turn. A resume note after a
compaction keeps its [own rules](#reserved-resume-notes-after-compaction).

In these cases the next input can still go first; the host does not promise to
hold it:

- a task that the [registry](#native-continuation-ownership) cannot classify:
  one started after its history is full, or after native continuations became
  unavailable
- a task that completes again before the notification of its earlier completion
  has started
- an event of a running `Monitor`, which no frame announces

## Native continuation ownership

By default the unified reducer exclusively handles native continuations; the
legacy background-notification matcher above cannot grant a parallel origin.
The mode is captured at startup, and `KAOIRO_CLAUDE_NATIVE_CONTINUATIONS=0`
selects the legacy matcher instead ([values](../configuration/wrapper.md#claude-native-continuation-ownership)).
The design and prerequisite measurements are [recorded separately](../../plans/issue-426-stage2-native-continuations.md).

For recurring checks, see [scheduled patrols in Claude Code](../inter-agent/errors.md#scheduled-patrols-in-claude-code).
A scheduler prompt alone cannot establish notification ownership.

A launch capability binds the confirmed root, detached reply snapshot, tool call,
actual accepted input, native task/run, and wrapper generation. Agent prompts and
eligible inactive `SendMessage.message` values gain a final-report instruction;
Monitor gains only a description suffix. Commands, WebSocket options, permissions
and event payloads are unchanged. Known live/waking targets are not rewritten.
Actual successful outcome and matching task start are both required before the
capability can admit a report. A resume race that queues the instruction instead
of starting a new execution cannot arm that preparation.

Before the first root tool call, the host joins `UserPromptSubmit` to a complete
root user row in the native regular-file transcript. Its session, prompt ID,
occurrence UUID, origin, text and root position must agree. The pinned native hook
omits `source`; its absence is not evidence of a system opener, and only the
transcript can prove that origin. Hook and MCP resolution
share one five-second acquisition deadline. Once resolution succeeds within
that deadline, operator approval time does not expire the binding. Each later
resolution still requires the same origin object and a non-aborted signal;
retirement, reset or rebinding cannot revive a call. A call refused during
acquisition cannot gain a successful resolution from late evidence.
The permission wait retains its independent limits: director yield may retire
the call, a configured `permission_timeout_ms` denies it, and an explicit reply
ticket still expires 300 seconds after handoff. A ticket expiration closes the
approval dialog normally and reports `expired_reply_ticket` in the tool result,
without a dedicated failure banner.
`receive_held_input` shares this resolver but is automatically allowed by the
default tool policy. The legacy native-continuations-off path
does not use this shared acquisition deadline.
The reader pins the file identity and complete committed byte prefix. Every
read hashes that whole prefix again and adds only newly completed rows to its
index. Before it returns an opener, it rereads that row, verifies its hash and
parses it again. Appends are allowed; replacement, deletion, truncation, malformed complete rows or prior
byte changes invalidate the epoch. The actual send awaits this check again,
then checks the live origin synchronously before dispatch.

A failed check is judged by the state when it is detected, not before an
await. While a native turn holds a lease, the host fail-stops with the native
statement (for example `native transcript evidence damaged before dispatch;
restart required`). Otherwise only native continuations close for the rest
of the wrapper lifetime: the epoch is invalidated, prepared capabilities
close, the failed call is refused for good, an unowned root keeps its
occupancy until its terminal drains it, and ordinary operator and peer input
continues. The host writes `[kaoiro] native continuations are unavailable for
the rest of this wrapper lifetime (<reason>): ...` once, the CLI puts the same
line into the operator-visible system log, and a later send from an unowned
root is refused at once: the tool returns `unbound_tool_call` and the host
writes `native continuation refused: native_unavailable`.
Nothing restores native coordination within that lifetime and there is no
fallback to the legacy matcher, so Agent, Monitor, Bash and Workflow
completion reports cannot send until the wrapper is relaunched. Session,
result-index and ownership conflicts keep their own fail-stops.

Agent completion and Monitor event/completion blocks are parsed structurally, before scalar
comparison. Escaped tag-looking payload remains data. Monitor blocks may contain
the exact fixed PushNotification advice only immediately after `event`
and last inside the block, with the existing surrounding whitespace rules;
unknown untagged text remains malformed (see the [measured advice contract](../../evidence/claude/monitor-notification-advice-2026-10-20.md)).
One prompt may contain
1–16 complete independently proved blocks; invalid siblings and incompatible
reply snapshots refuse the whole batch without partial consumption. Workflow
metadata is allowed only for Workflow; ordinary Bash still requires its exact
native output path and its summary, whole or in the
[shortened form](#shortened-completion-summaries), and Workflow retains the root
implicit-background rule. A background Bash that the CLI stopped at its time
limit is accepted in one form only. The block holds exactly `task-id`,
`tool-use-id`, `output-file`, `status` `killed`, `summary` and the CLI's fixed
`note`, in that order. The note must equal the text CLI 2.1.347 writes byte for
byte, the source must be Bash and the SDK frame must say `stopped`
([measurement](../../evidence/claude/issue-1606/sdk-0.3.347-2026-12-15.md)).
The form was first measured on 2.1.327, whose note lacked the last sentence
([record](../../evidence/claude/issue-1258/bash-time-limit-2026-11-30.md)).
Any other note keeps the Agent grammar, and a stop caused by TaskStop, an
interrupt or the wrapper is refused as for any Bash. A Monitor completion's registered description is
checked in the SDK frame's summary, which the block summary was proved
against, because a shortened block no longer holds the whole description. Unknown `local_bash` tasks cannot be inferred to be Bash instead of Monitor.
Agent's note, numeric usage, fixed relayed-Artifact warning and optional worktree
fields have a separate strict grammar. Available native metadata must agree;
paths are inert and never opened to obtain a report. A known completion output
path is required, while omission from an Agent notice is allowed.

Task/run IDs are opaque. A newer observed execution retires old claims even when
no replacement token was issued. TaskStop suspends the exact captured run until
its outcome; a definite failed stop releases only that suspension. Wrapper
`stopTask` closes new claims immediately. Interrupt observes matching captured
runs for at most five seconds, ending one second after acknowledgement; interrupt
alone does not retire every background job. Natural terminal claims drain for
ten idle seconds, paused while an owner is busy. These values are bounded
observation policies, not proofs that later native frames cannot arrive.

A claim already admitted to a root is distinct from the source's remaining
claims: later source stop does not revoke that root's lease. Terminal, host
fail-stop, close and generation replacement still revoke it. A folded report
never rebinds a live owner. Agent peer hand-back and native completion share
one report slot. Completion selects the accepted call/task/run from its native
frame, requires opener producer=session-task and matching origin.runId, and
compares the frame report to result. A prompt carries one origin.runId, so
Agent completions of different runs in one prompt refuse the whole batch
([ADR-0063](../../adr/0063-layered-delivery-authority-and-continuations.md)). Result markers are ignored. A peer marker
or tuple-bound completion observed only as a fold quarantines that same slot
from creating a later root. A quoted marker cannot quarantine another launch. Native fold attachment that cannot be
proved remains denial-only.

The peer opener uses the pinned native descendant preamble and warning around
the exact single hook frame, with native sender escaping and no unwrapped
fallback. Only the two outer frame tags may occur at column zero. Missing or
changed warning, mid-turn wrapping, extra frames or surrounding bytes refuse.
Task-notification bodies still equal the hook bytes directly.

The registry holds at most 64 capabilities, 8,192 source calls and task histories,
and 256 retired run IDs per task. It never evicts live authority to make room;
capacity exhaustion refuses new claims with a diagnostic. Instrumented text is
limited to 65,536 UTF-8 bytes. Same-host agents running as the same OS user are
trusted; accidental evidence damage is detected, deliberate same-user tampering
is outside this boundary. See the [ADR amendment](../../adr/0063-layered-delivery-authority-and-continuations.md)
for bearer-copy, mixed-batch and unmeasured-native limitations.
