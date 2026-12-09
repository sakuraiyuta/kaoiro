import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_SCHEDULER_SETTINGS,
  claudeSchedulerRangeMessage,
  parseClaudeSchedulerNumber,
} from "../src/claude_scheduler.js";
import { parseConfig } from "../src/persona.js";

// Literal expectations on purpose: they must stay green only if the shared
// bounds are still the documented ones, not whatever the table now says.
const DOCUMENTED = [
  ["yield_claim_timeout_ms", "KAOIRO_CLAUDE_YIELD_CLAIM_TIMEOUT_MS", 60_000],
  [
    "pending_receipt_root_timeout_ms",
    "KAOIRO_CLAUDE_PENDING_RECEIPT_ROOT_TIMEOUT_MS",
    60_000,
  ],
  ["urgent_overtake_limit", "KAOIRO_CLAUDE_URGENT_OVERTAKE_LIMIT", 64],
  ["folds_per_turn", "KAOIRO_CLAUDE_FOLDS_PER_TURN", 64],
] as const;

const base = {
  agent_id: "a.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

describe("Claude scheduler settings", () => {
  it("keeps the documented field and ceiling for each setting", () => {
    expect(
      CLAUDE_SCHEDULER_SETTINGS.map((s) => [s.field, s.max]),
    ).toEqual(DOCUMENTED.map(([field, , max]) => [field, max]));
  });

  describe.each(DOCUMENTED)("%s", (field, env, max) => {
    const setting = CLAUDE_SCHEDULER_SETTINGS.find((s) => s.field === field)!;

    it("accepts 1 and the ceiling, rejects 0 and ceiling + 1", () => {
      expect(parseClaudeSchedulerNumber(1, max)).toBe(1);
      expect(parseClaudeSchedulerNumber(max, max)).toBe(max);
      expect(parseClaudeSchedulerNumber(0, max)).toBeUndefined();
      expect(parseClaudeSchedulerNumber(max + 1, max)).toBeUndefined();
    });

    it("keeps the legacy Number() grammar for non-numbers", () => {
      expect(parseClaudeSchedulerNumber("3", max)).toBe(3);
      expect(parseClaudeSchedulerNumber("1e1", max)).toBe(10);
      expect(parseClaudeSchedulerNumber(true, max)).toBe(1);
      expect(parseClaudeSchedulerNumber(" ", max)).toBeUndefined();
      expect(parseClaudeSchedulerNumber("  7  ", max)).toBe(7);
      expect(parseClaudeSchedulerNumber("", max)).toBeUndefined();
      expect(parseClaudeSchedulerNumber("abc", max)).toBeUndefined();
      expect(parseClaudeSchedulerNumber(1.5, max)).toBeUndefined();
      expect(parseClaudeSchedulerNumber(Number.MAX_SAFE_INTEGER + 1, max)).toBeUndefined();
    });

    it("parseConfig applies the same range and message", () => {
      expect(parseConfig({ ...base, [field]: max })[field]).toBe(max);
      expect(() => parseConfig({ ...base, [field]: max + 1 })).toThrow(
        `${field} must be an integer from 1 through ${max}`,
      );
      expect(claudeSchedulerRangeMessage(setting)).toBe(
        `${field} must be an integer from 1 through ${max}`,
      );
    });

    it("parseConfig no longer reads the retired variable", () => {
      const previous = process.env[env];
      try {
        for (const value of ["5", " ", "abc"]) {
          process.env[env] = value;
          expect(parseConfig({ ...base })[field], value).toBeUndefined();
          expect(parseConfig({ ...base, [field]: 2 })[field], value).toBe(2);
        }
      } finally {
        if (previous === undefined) delete process.env[env];
        else process.env[env] = previous;
      }
    });

    it("parseConfig keeps the launch-file grammar: strings are coerced, empty and null are absent", () => {
      expect(parseConfig({ ...base, [field]: "2" })[field]).toBe(2);
      expect(parseConfig({ ...base, [field]: "" })[field]).toBeUndefined();
      expect(parseConfig({ ...base, [field]: null })[field]).toBeUndefined();
      for (const bad of ["abc", 0, " "]) {
        expect(() => parseConfig({ ...base, [field]: bad }), JSON.stringify(bad)).toThrow(field);
      }
    });
  });
});
