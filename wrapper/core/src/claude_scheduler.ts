// The Claude phase-2 input-scheduler settings, shared by the wrapper's config
// reader (persona.ts) and the runner's runner.config.json reader so bounds
// come from one implementation.

export const CLAUDE_SCHEDULER_SETTINGS = [
  { field: "yield_claim_timeout_ms", max: 60_000 },
  { field: "pending_receipt_root_timeout_ms", max: 60_000 },
  { field: "urgent_overtake_limit", max: 64 },
  { field: "folds_per_turn", max: 64 },
] as const;

export type ClaudeSchedulerSetting = (typeof CLAUDE_SCHEDULER_SETTINGS)[number];
export type ClaudeSchedulerField = ClaudeSchedulerSetting["field"];

/** The launch-file grammar: a non-number is coerced with `Number()`, and the
 *  result must be a safe integer from 1 through `max`. Undefined means
 *  invalid. */
export function parseClaudeSchedulerNumber(
  value: unknown,
  max: number,
): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > max) {
    return undefined;
  }
  return parsed;
}

export function claudeSchedulerRangeMessage(
  setting: ClaudeSchedulerSetting,
): string {
  return `${setting.field} must be an integer from 1 through ${setting.max}`;
}
