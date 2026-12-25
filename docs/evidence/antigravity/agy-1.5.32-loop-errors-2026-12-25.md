---
title: Antigravity 1.5.32 — turns that end with an error (2026-12-25)
description: What agy acp reports when the model API fails, and why only the Stop hook tells it from a reply.
status: accepted
last_updated: 2026-12-25
related: [antigravity-events, antigravity-tools-permissions]
---

# Antigravity 1.5.32: turns that end with an error

For [issue #1854](https://github.com/sakuraiyuta/kaoiro/issues/1854). `agy acp`
from the release archives 1.5.32 (SHA-256 `e27ebe50…b35a5b`), 1.6.2
(`5d27b2b2…0b736a`) and 1.6.4 (`67034c90…417ff0`), Linux x64, with a fake Gemini
API on loopback, a fake key, a disposable home and no network. Every case
answered `end_turn`.

| Fake API | Stop `terminationReason` | `usage` in the response | Last text |
|---|---|---|---|
| Reply; reply after a tool; 503 twice, then a reply | `NO_TOOL_CALL` | Yes | The reply |
| **Reply that quotes the error text** | `NO_TOOL_CALL` | Yes | `⚠ agent executor error: …` |
| Reply without usage data | `NO_TOOL_CALL` | No | The reply |
| 503 or 429 on every request | `ERROR` | No | `⚠ agent executor error: …` |
| The same after a tool step | `ERROR` | Yes | The same |
| 400 | `ERROR` | No | The same |
| Connection dropped; cut inside the reply | `ERROR` | No; yes | `⚠ There was a network issue …` |
| Safety block; output limit | `ERROR` | Yes | `⚠ agent executor error: …` |

- `error` held the message with `ERROR` and was empty with `NO_TOOL_CALL`.
- Over 46 turns, `ERROR` matched the failed turns with no exception. A missing
  `usage` was wrong 16 times and the text prefix 7 times. 1.6.4 ran only the
  short cases.
- A 503 or 429 on every request was tried 9 times, 126 to 148 seconds in all.
  A 429 worded `Individual quota reached` was not retried (1.5.32, once in each
  of three forms) and ended with `ERROR` about 0.3 seconds later.

Through kaoiro's host and its real hook, once each on 1.5.32 (`*` also on 1.6.4):

| Case | Stops of the session |
|---|---|
| Only a subagent failed `*` | `NO_TOOL_CALL`; the `ERROR` carried the subagent's conversation ID |
| Continued for a background command, then a reply | `NO_TOOL_CALL` each time |
| Continued, then a 400 `*` | `ERROR` last |
| Retries used up, then the next turn on the resumed session | `ERROR`, then `NO_TOOL_CALL` |
| `session/cancel` between two attempts | None; settled in 16 ms |

The dashboard's interrupt button, through a real server and wrapper, ended a turn
between two attempts in 67 ms, and `agy` sent no further request for 8 seconds.

In these runs the Stop came before the result of every turn that was not
interrupted.

Not measured: real errors of Google, 1.6.2 through the host, automatic
compaction, and a resume after retries of a 429.
