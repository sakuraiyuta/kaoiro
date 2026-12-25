---
title: Antigravity 1.6.4 — context usage over ACP (2026-12-25)
description: What usage_update counts across turns, compaction, resume and model changes.
status: accepted
last_updated: 2026-12-25
related: [antigravity-events]
---

# Antigravity 1.6.4: context usage over ACP

For [issue #388](https://github.com/sakuraiyuta/kaoiro/issues/388) and
[issue #486](https://github.com/sakuraiyuta/kaoiro/issues/486). `agy` 1.6.4
(SHA-256 `043f28fe…2c9b9`, Linux x64) with a fake Gemini API, a fake key and no
network; one run each. The fake API reported a quarter of each request's bytes
as its prompt tokens, so a reading can be matched to the request behind it. It
shows which count `agy` publishes, not how Google counts tokens. Rows marked
"host" ran under kaoiro's CLI entry, host and hook; the others called `agy acp`
directly.

| Case | `used` |
|---|---|
| Consecutive calls | The last call's total: prompt with cache, output and thought. The prompt response sums the turn (75,063 against 37,589) |
| Next prompt | The previous `used` plus the new input: 17,342, then a prompt of 17,525. The real API agreed in [1.5.30](agy-1.5.30-acp-usage-2026-12-15.md): 9,405, then 9,481 |
| Automatic compaction | The summary call (37,418), then the smaller context (14,976), in one turn |
| `/compact` (host) | 33,387, the size before it; 15,854 after the next turn. `/usage` showed the same old value |
| `/compact <text>` | 31,534, then 14,992 in the same turn |
| `/compact` answered with HTTP 400 | No update; the context was unchanged |
| New session (host) | 0, inside the first prompt's window |
| `session/resume` | Nothing until a model call. `session/load` reports it, after replaying the history |
| No usage in the reply, all zero, cancelled | No update |
| A reported count above the window | 1,200,005 as it is |
| Title request, sub-agent | Never in the parent's reading |

- `size` was 1,048,576 for all eight models an API key offers. A model or level
  change sent no update, and `AGY_CLI_AUTO_COMPACT_OVERRIDE=40K` did not change it.
- Without that override, `gemini-3.8-flash` compacted before the next call once
  `used` was 320,000 and not at 310,000. `gemini-4-neon`, `gemini-4-hydrogen` and
  `gemini-3.1-pro` did so at 400,000 and not at 300,000.
- `/usage` (host) returned the context and the conversation's token totals and
  made no model request.

Not measured: an account sign-in, whose server settings may move the compaction
point, other vendors' models, macOS, and image input.
