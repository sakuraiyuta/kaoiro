---
title: Where CLI 2.1.327 reports the Fable weekly meter
status: measured
last_updated: 2026-12-12
description: The dated record behind the per-model weekly windows (issue 1090) — which rate-limit event and which usage-reply fields Claude Code CLI 2.1.327 produces on a Fable and a non-Fable turn, measured on a live subscription account, with the limits.
---

# Where CLI 2.1.327 reports the Fable weekly meter

This record covers [issue #1090](https://github.com/sakuraiyuta/kaoiro/issues/1090).
The contract that follows from it is in
[Claude events](../../../reference/engines/claude-events.md#rate-limit-windows-and-per-model-weekly-meters).
Re-measure when the SDK or CLI version changes: the usage request is marked
experimental by the SDK.

## Conditions

- Date: 2026-12-11. Target: develop
  `9a5f888cd10b9b6192955d12f34f9df200b5430b`, Claude Agent SDK 0.3.327, CLI
  2.1.327.
- A live subscription account with Fable access. One streaming-input Query
  ran on the pinned SDK with a throwaway cwd, `settingSources: []`,
  `persistSession: false`, `tools: []` and `maxTurns: 2`.
- The script recorded rate-limit fields only: no account identifiers,
  session IDs, amounts or text. Utilization values are given here only as
  differences.
- In total: 2 model turns (one non-Fable, one Fable), 6 `/usage` commands (no
  model call) and 14 usage requests. Four further pre-turn usage requests
  compared `skipBehaviors`.

## Observations

| # | Observation |
|---|---|
| 1 | On the non-Fable turn and on the Fable turn, the one `rate_limit_event` had top-level `rateLimitType: "seven_day"`, `status: "allowed"` and no top-level `utilization` |
| 2 | That event carries an undeclared field `unifiedWindows`. On the non-Fable turn it held `seven_day`; on the Fable turn it also held `seven_day_overage_included` |
| 3 | No top-level `seven_day_overage_included` event was observed |
| 4 | Before the first turn, the usage request returned `seven_day` (`five_hour` null) and `model_scoped: [{display_name: "Fable", ...}]`. Its `limits[]` rows `weekly_all` and `weekly_scoped` (scope "Fable") carried the same two values. The reply had 31 further keys |
| 5 | After the non-Fable turn, the usage request in the same process returned `seven_day` only, with `model_scoped` absent. After the Fable turn it returned `seven_day` and the Fable row. These replies took 3–22 ms |
| 6 | The pre-turn reply and the post-turn replies about 2 s later differed by one utilization point on both meters. They were sequential reads; the CLI's choice of usage backend was not instrumented |
| 7 | A pre-turn `/usage` command gave a `<synthetic>` assistant message whose `usage_report` rows equal observation 4. After model turns in the same process, `/usage` carried no rows |
| 8 | Pre-turn only, 4 trials: without `skipBehaviors` 2,631 and 2,663 ms (with `behaviors`); with it 732 and 780 ms (without `behaviors`). Both returned the same values |

## Limits

Not measured: a top-level `seven_day_overage_included` event, other plans,
the Opus and Sonnet weekly windows (null on this account), file I/O during
the behaviors scan, any post-turn request without `skipBehaviors`, and how
the CLI chooses its usage backend. Observation 6 is one data point, not a
bound.
