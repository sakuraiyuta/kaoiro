import "../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  BEHAVIOUR_ROWS,
  computeBehaviourRelay,
  parseBehaviourBlock,
} from "../src/behaviour-settings.js";
import { ConfigError, parseRunnerConfig } from "../src/config.js";
import type { RunnerConfig } from "../src/config.js";

const base: RunnerConfig = {
  host_id: "lab-pc-1",
  server_url: "ws://localhost:4000/runner",
  cwd_allowlist: ["/work"],
};

const FILE_KEYS = [
  ["yield_claim_timeout_ms", 60_000],
  ["pending_receipt_root_timeout_ms", 60_000],
  ["urgent_overtake_limit", 64],
  ["folds_per_turn", 64],
] as const;

const EVERY_ENGINE = ["claude-code", "codex", "antigravity", "grok", "muse"] as const;

describe("claude_code block in runner.config.json", () => {
  it.each(FILE_KEYS)("%s: literal bounds, JSON numbers only", (key, max) => {
    const parse = (value: unknown) =>
      parseRunnerConfig({ ...base, claude_code: { [key]: value } });
    expect(parse(1).claude_code?.[key]).toBe(1);
    expect(parse(max).claude_code?.[key]).toBe(max);
    for (const bad of [
      0,
      -1,
      max + 1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "3",
      "",
      " ",
      true,
      null,
      [],
      {},
    ]) {
      expect(() => parse(bad), JSON.stringify(bad)).toThrow(
        `claude_code.${key} must be an integer from 1 through ${max}`,
      );
    }
  });

  it("ignores unknown keys inside the block and rejects a non-object block", () => {
    expect(
      parseRunnerConfig({ ...base, claude_code: { whatever: 1 } }).claude_code,
    ).toEqual({});
    for (const bad of [null, 1, "x", [], [5]]) {
      expect(
        () => parseRunnerConfig({ ...base, claude_code: bad }),
        JSON.stringify(bad),
      ).toThrow("claude_code must be an object");
    }
  });

  it.each(["codex", "antigravity"] as const)(
    "rejects a non-object %s block, arrays included",
    (block) => {
      for (const bad of [null, 1, "x", [], [5]]) {
        expect(
          () => parseRunnerConfig({ ...base, [block]: bad }),
          JSON.stringify(bad),
        ).toThrow(`${block} must be an object`);
      }
    },
  );

  it("parseBehaviourBlock keeps only the keys it parsed", () => {
    expect(
      parseBehaviourBlock("claude_code", { folds_per_turn: 4, other: 9 }),
    ).toEqual({ folds_per_turn: 4 });
  });
});

describe("computeBehaviourRelay", () => {
  const withFile: RunnerConfig = {
    ...base,
    claude_code: { folds_per_turn: 5, urgent_overtake_limit: 3 },
  };
  const everyEngine = (fields: Record<string, number>) =>
    Object.fromEntries(EVERY_ENGINE.map((engine) => [engine, fields]));

  it("relays the file value of every key", () => {
    expect(computeBehaviourRelay(withFile)).toEqual({
      "claude-code": { folds_per_turn: 5, urgent_overtake_limit: 3 },
    });
    expect(computeBehaviourRelay({ ...base, permission_timeout_ms: 7000 })).toEqual(
      everyEngine({ permission_timeout_ms: 7000 }),
    );
    expect(computeBehaviourRelay({ ...withFile, permission_timeout_ms: 7000 })).toEqual({
      ...everyEngine({ permission_timeout_ms: 7000 }),
      "claude-code": { folds_per_turn: 5, urgent_overtake_limit: 3, permission_timeout_ms: 7000 },
    });
  });

  it("relays nothing without a file value, at startup", () => {
    expect(computeBehaviourRelay(base)).toEqual({});
  });
});

describe("registry", () => {
  it("lists the documented keys in table order, each tied to its engine", () => {
    expect(BEHAVIOUR_ROWS.map((r) => [r.engine, r.block ?? null, r.key])).toEqual([
      ...FILE_KEYS.map(([key]) => ["claude-code", "claude_code", key]),
      ["grok", "grok", "turn_watchdog_inactivity_ms"],
      ["grok", "grok", "turn_watchdog_abort_grace_ms"],
      ["claude-code", "claude_code", "turn_watchdog_inactivity_ms"],
      ["claude-code", "claude_code", "turn_watchdog_abort_grace_ms"],
      ["codex", "codex", "turn_watchdog_inactivity_ms"],
      ["codex", "codex", "turn_watchdog_model_wait_ms"],
      ["codex", "codex", "turn_watchdog_abort_grace_ms"],
      ["antigravity", "antigravity", "turn_watchdog_inactivity_ms"],
      ["antigravity", "antigravity", "turn_watchdog_abort_grace_ms"],
      ["antigravity", "antigravity", "tool_timeout_ms"],
      ["antigravity", "antigravity", "epoch_idle_ms"],
      ["all", null, "permission_timeout_ms"],
      ["codex", "codex", "approval_axis"],
      ["runner", null, "server_url"],
      ["runner", null, "log_phoenix_heartbeats"],
    ]);
  });
});
