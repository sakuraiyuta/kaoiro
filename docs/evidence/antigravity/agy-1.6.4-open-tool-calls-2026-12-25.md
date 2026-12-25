---
title: Antigravity 1.6.4 — open tool calls and the turn watchdog (2026-12-25)
description: Which updates arrive while a command runs, and what ends a turn without a per-tool deadline.
status: accepted
last_updated: 2026-12-25
related: [antigravity-tools-permissions, antigravity-events]
---

# Antigravity 1.6.4: open tool calls and the turn watchdog

For [issue #1706](https://github.com/sakuraiyuta/kaoiro/issues/1706). `agy`
1.6.4 (SHA-256 `043f28fe…2c9b9`, Linux x64) under kaoiro's CLI entry, host and
Stop hook, with a fake Gemini API, a fake key and no network. Inactivity was
60 seconds. One run each, with a design-stage prototype build (not the landed
one) that applied no deadline unless stated.
Each command ran through `run_command` and moved to the background after 10
seconds. Seconds count from the probe's start; each call opened at about 2.

| Command | Deadline | Ended at | By |
|---|---|---|---|
| Reads a line from its terminal; the model replies | None | 74 | Inactivity |
| The same; the model's second reply never comes | None | 62 | Inactivity |
| Silent for 95 s | None | 62 | Inactivity |
| **Prints every 5 s for 95 s** | None | 62 | Inactivity |
| 88 s; the model replies once on the way | None | 90 | Completion |
| The same | 60 s | 62 | `tool_timeout` |
| Prints every 5 s | 20 s | 22 | `tool_timeout` |
| **Reads a line; the model calls a tool every 20 s** | None | Not by 110 | — |

- No update arrived for the printed output until the call ended.
- Commands that inactivity or the deadline stopped were gone when the result
  was published, and `agy` within 3 seconds.
- No request that asks a model whether a command waits for input was seen.

Not measured: real Google models and their answer to that question, tools that
do not move to the background, other versions, and the 30-minute default.
