---
title: Antigravity transcript structure and replay options
description: Compare recorded step shapes with ACP history capabilities.
status: measured
last_updated: 2026-12-16
---

# Antigravity transcript structure and replay options

Before choosing a history source for [issue #385][issue], check ACP replay.
The files below contain peer input in user rows and do not give tool
calls and results an explicit shared key. A positional join could misattribute
a result.

## Sample and method

Three Antigravity wrappers reported kaoiro revision
`65a98ecbaa052203abfb7b600857ba9faadf62a4`. Select one
`transcript_full.jsonl` per session by matching a known peer conversation
ID from each session. Check the file hashes before repeating the counts.
Only the aggregates are published. These are real sessions, not fixtures.
The exact executable that produced each file was not verified.

Decode each line as JSON. Group by `type`, count the elements of
`tool_calls` separately, and compare adjacent step indices and timestamps
within each file. As a negative control, replace line two with a lone
opening brace in memory. All three parses failed at line two. This
checks the measurement, not a replay implementation.

| Sample | Rows | User | Planner | Generic | System | Checkpoint | Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 130 | 3 | 33 | 88 | 6 | 0 | 88 |
| B | 229 | 8 | 63 | 138 | 20 | 0 | 138 |
| C | 520 | 10 | 131 | 355 | 23 | 1 | 355 |
| Total | 879 | 21 | 227 | 581 | 49 | 1 | 581 |

## Implications for a reader

- Integer `step_index` increased strictly within each file. UTC
  `created_at` strings had second precision. A, B and C had only 82, 153
  and 290 distinct timestamps respectively. A timestamp alone is not a key.
- Three `USER_INPUT` records marked `USER_EXPLICIT` contained a known
  peer conversation ID. Do not infer human authorship from that label.
- Of 227 `PLANNER_RESPONSE` records, 21 carried content and 206 had
  calls. Of the latter, 145 had multiple calls, up to eight. All 581
  call objects had exactly `name` and `args` (an object).
- The 581 `GENERIC` rows included 571 `DONE`, seven `RUNNING` and three
  `ERROR` statuses. Only 225 had `exit_code`. The observed keys were
  `content`, `created_at`, `error`, `exit_code`, `source`, `status`,
  `step_index` and `type`. The same key scan detected injected `id`,
  `call_id` and `tool_use_id` fields. Equal counts do not prove pairing.
- Treat raw data as sensitive. Planner rows included 170 `thinking`
  fields. Keep these, `SYSTEM_MESSAGE` and `CHECKPOINT` out of any
  sample intended for display. The largest content was 46,395 UTF-8
  bytes. One argument object reached 30,705 bytes as compact UTF-8 JSON.
  Neither value is a safe limit. No raw arguments or results are included.

## Check ACP before implementing a file reader

At measurement time the local `agy --version` returned 1.5.31. Binary
SHA-256 before and after the probe was
`e7d3e36a732ab4feca4021f6443ed154999314ae6674a250c7fee2c8acb05aec`.
With an empty home and no network, send only `initialize` to `agy acp`
(protocol version 1, empty client capabilities). The reply advertised
`agentCapabilities.loadSession: true` and a `sessionCapabilities.resume`
entry. No session was opened and no model was called by this probe.

An [earlier authenticated run][prior] on 1.5.14 observed replay with
`session/load` after a print-mode turn. Capability advertisement alone
cannot establish current replay fidelity. Compare load and resume on a
fresh, version-pinned session with parallel calls, a failed tool and peer
input before deciding how to map events or redact history.

[issue]: https://github.com/sakuraiyuta/kaoiro/issues/385
[prior]: agy-1.5.14-acp-measurements-2026-11-22-setup-and-sessions.md
