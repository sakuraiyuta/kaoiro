---
title: What CLI 2.1.327 writes for a background Bash stopped at its time limit
status: measured
last_updated: 2026-11-30
description: The dated record behind the time-limit form of the native continuation proof (issue 1258) — the notification block and the SDK frame that Claude Code CLI 2.1.327 produces when it stops a background Bash at its timeout, measured without real-model turns, with the controls and the limits.
---

# What CLI 2.1.327 writes for a background Bash stopped at its time limit

This record covers [issue #1258](https://github.com/sakuraiyuta/kaoiro/issues/1258).
The contract that follows from it is in
[Claude events](../../../reference/engines/claude-events.md#native-continuation-ownership).

The measurements ran on 2026-11-30 against develop
`5a343a4c3635dcdd83ad11e96ba0986d9755df3d` (SDK 0.3.327 / CLI 2.1.327). A
scripted provider ran on loopback with no network, so no request reached a
real model. Two probes were used. A send probe ran the wrapper and tried a
send from the notification turn (runs K1, K2, C1 and C2 below). A frame probe
ran one stopped command alone and compared the SDK frames with the block the
CLI wrote. Every stopped run used a background Bash running `sleep 25` with
`timeout: 2000`.

## The notification

The CLI stops the command after the timeout and gives the model one block.
The fields are, in this order, and there is nothing else:

| Field | Value |
|---|---|
| `task-id`, `tool-use-id`, `output-file` | the task's own values, equal to the SDK frame's |
| `status` | `killed` |
| `summary` | `Background command "<description>" was stopped after reaching its background time limit` |
| `note` | the fixed text below |

```text
If the work in progress still needs it, start it again with `run_in_background` and a longer `timeout`. If it already had the longest `timeout` allowed, do not restart it. Either way, report that it was stopped.
```

The block has no `result`. The block captured in run K1, with only the task,
call and output file values replaced, was the fixture
`claude-cli-2.1.327-bash-time-limit.json` until the SDK 0.3.347 bump replaced it
with a 2.1.347 capture, whose note adds one sentence
([record](../issue-1606/sdk-0.3.347-2026-12-15.md)).

## The SDK frames

These frames come from the frame probe's one run, whose block had the same
summary and note. For that task the SDK reported `task_started`, then
`task_updated` with `patch.status` `killed`, then `task_notification` with
`status` `stopped`. The
`task_notification` frame's `summary`, `output_file`, `tool_use_id` and
`task_id` equal the block's. Its keys were `output_file`, `run_id`,
`session_id`, `status`, `subtype`, `summary`, `task_id`, `tool_use_id`, `type`
and `uuid`. The block and the frame therefore disagree on the status: `killed`
against `stopped`.

## Effect before the fix

| Run | Condition | Send from the notification turn | Host line |
|---|---|---|---|
| K1, K2 | background `sleep 25` with `timeout: 2000`, stopped at the time limit | refused (`unbound_tool_call`), 0 messages sent | `native continuation refused: native_notification_malformed` |
| C1, C2 (control) | background `sleep 2` with no `timeout`, completed normally | accepted, 1 message sent | none |

The parser read the `note` as Agent metadata and refused the block for lacking
a `result`. Had it returned the block, the proof would still have refused it,
because it required the block's status to equal the frame's.

## Recheck on every run

The `bash-time-limit` mode of
`wrapper/claude-code/test/monitor_notification_advice_native.test.ts` runs the
bundled CLI the same way. It checks that the block says `killed`, that its
note equals the production constant, and that the send is accepted. A CLI that
changes the text fails that test, and the proof refuses the new text.

## Limits

- Only CLI 2.1.327 was measured.
- Only the time-limit kill of a background Bash was measured. Other causes of
  `killed` and the time limits of Monitor and Workflow remain unmeasured and
  are not accepted by this form.
