---
title: Task message content evidence
description: Measured SDK task messages and tool calls that decide what a task envelope may carry.
status: recorded
last_updated: 2026-12-26
related: [protocol, claude-events, subagent-tasks]
---

# Task message content evidence

Measured for [issue #805](https://github.com/sakuraiyuta/kaoiro/issues/805) with Claude Agent SDK 0.3.354 and its bundled CLI
2.1.354, on Linux, against a local fake API with scripted responses. Every
system message of each run was recorded.

- A `Bash` call without a description yields a `task_started` whose
  `description` is the command line. The terminal `summary` repeats it.
- A subagent's `description` changes on `task_progress` to "Running ..."; a
  child command without a description appears there in full.
- The tool call arrives before `task_started`, and its result after: 11 of 12
  starts, and every command start. The other start was a resumed subagent.
  Stopping or interrupting still delivers the result of an open call.
- A foreground command gets `task_started` only after about 3 seconds.
- A command inside a workflow child has no visible tool call.
- 26 `task_progress` messages: 12 for subagents, 14 for workflows, none for
  commands.
- `skip_transcript` and `ambient` did not occur.
- No terminal message was lost while the CLI was alive. A force-killed CLI
  sends none and can leave its command running.

Not measured: the `paused` status, an `ambient` example, a compaction in
between, macOS, and later SDK versions. The order and the `tool_use_id` match
are pinned by the native test in
`wrapper/claude-code/test/admission_fail_stop_abort_native.test.ts`.
