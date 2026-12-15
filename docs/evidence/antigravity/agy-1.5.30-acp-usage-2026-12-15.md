---
title: Antigravity 1.5.30 ACP usage and context measurements
description: Compare step counts, turn totals and session usage notifications.
status: accepted
last_updated: 2026-12-15
related: [antigravity-adapter]
---

# Antigravity 1.5.30 ACP usage and context measurements

The final `usage_update.used` matched the last model step in the two-step
sample. The `session/prompt` response counted both steps. Using the response
total as context occupancy would give 19,598 instead of 9,899.

These observations inform
[issue #388](https://github.com/sakuraiyuta/kaoiro/issues/388) and
[issue #486](https://github.com/sakuraiyuta/kaoiro/issues/486).
They describe direct ACP calls. No kaoiro wrapper or runner was involved.

## Setup

- Run `agy acp` 1.5.30 with a fresh home and configuration directory,
  without API keys or MCP servers. The binary SHA-256 was
  `54665b3dac7445b08a0c2807e6db12de03ff5872e3d3adb59f8a0a8b1ead9c78`.
- Call `initialize` and `session/new`. The selected model was
  `gemini-4-neon` with high thinking effort.
- In one session send `Reply with OK only.` and then
  `Reply with OK again.` In a separate session request two file reads in
  one prompt. Both read calls completed.
- Match each notification by session ID. Compare the ACP results with
  `PLANNER_RESPONSE` records in the session's `transcript_full.jsonl`.

## Measurements

All three prompts returned `end_turn`. Each final notification's
`_meta.antigravity.turnUsage` matched the response's `usage`.
The table uses the ACP token fields. Cached writes were zero.

| Prompt | Input | Cache read | Output | Thought | Total | Final used |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First short reply | 9384 | 0 | 21 | 19 | 9405 | 9405 |
| Second short reply | 2293 | 7188 | 20 | 18 | 9501 | 9501 |
| Two reads | 11988 | 7202 | 408 | 217 | 19598 | 9899 |

The transcript confirmed input, cache read and output for each short
reply. Each had one model step. The two-read prompt had two model steps.

| Step | Input | Cache read | Output | ACP used | ACP turn total |
| --- | ---: | ---: | ---: | ---: | ---: |
| First | 9428 | 0 | 271 | 9699 | 9699 |
| Second | 2560 | 7202 | 137 | 9899 | 19598 |

Input, cache read and output each summed across steps to the response
value. For each prompt, adding cache read and output to input produced
the total. Adding thought tokens again would overcount. The observations
do not establish exactly how the provider accounts for thinking.

## Limits for a context display

- Both new sessions initially reported `used: 0` without turn usage.
  All observed notifications reported `size: 1048576`. The second short
  reply's `used` did not accumulate the first reply's total.
- After the two reads, a new ACP process resumed the same session.
  No usage notification arrived through the successful `session/resume`
  response. The probe stopped there. It did not test later notifications.
- The samples cover one model and no compaction. They do not establish
  that `size` is a usable context limit or that `used` is the actual
  context retained across a generation change. Recheck those properties
  before publishing a percentage. The earlier estimate of about 5,700
  system-prompt tokens in issue #486 was not remeasured here.
