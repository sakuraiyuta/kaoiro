import "../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  BEHAVIOUR_ROWS,
  behaviourWarnings,
  computeBehaviourRelay,
  parseBehaviourBlock,
  readSetVariables,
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

// Variables the runner and the wrapper no longer read (issue #1483).
const RETIRED_SCHEDULER_VARIABLES = [
  "KAOIRO_CLAUDE_YIELD_CLAIM_TIMEOUT_MS",
  "KAOIRO_CLAUDE_PENDING_RECEIPT_ROOT_TIMEOUT_MS",
  "KAOIRO_CLAUDE_URGENT_OVERTAKE_LIMIT",
  "KAOIRO_CLAUDE_FOLDS_PER_TURN",
] as const;

const PERMISSION = "KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS";
const HEARTBEATS = "KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS";
const SERVER_URL = "KAOIRO_RUNNER_SERVER_URL";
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

describe("readSetVariables", () => {
  const enabled = base;

  it("treats an undefined or exactly empty variable as unset", () => {
    expect(readSetVariables(enabled, {})).toEqual([]);
    expect(readSetVariables(enabled, { [HEARTBEATS]: "" })).toEqual([]);
  });

  it("returns set variables in table order, parsed by the runner's grammar", () => {
    const set = readSetVariables(enabled, {
      [HEARTBEATS]: "1",
      [SERVER_URL]: "wss://kaoiro.example/runner",
    });
    expect(set.map((s) => [s.row.env, s.value])).toEqual([
      [SERVER_URL, "wss://kaoiro.example/runner"],
      [HEARTBEATS, true],
    ]);
  });

  it("stops the runner on an invalid variable, naming it", () => {
    for (const bad of [" ", "http://x", "abc"]) {
      expect(
        () => readSetVariables(enabled, { [SERVER_URL]: bad }),
        JSON.stringify(bad),
      ).toThrow(SERVER_URL);
    }
  });

  it.each([...RETIRED_SCHEDULER_VARIABLES, PERMISSION])(
    "%s is no longer read: no value and no refusal, even when invalid",
    (name) => {
      for (const value of ["5", " ", "0", "abc"]) {
        expect(readSetVariables(enabled, { [name]: value }), value).toEqual([]);
      }
    },
  );
});

describe("computeBehaviourRelay", () => {
  const withFile: RunnerConfig = {
    ...base,
    claude_code: { folds_per_turn: 5, urgent_overtake_limit: 3 },
    permission_timeout_ms: 7000,
  };
  const everyEngine = (fields: Record<string, number>) =>
    Object.fromEntries(EVERY_ENGINE.map((engine) => [engine, fields]));

  it("relays the file value of every key", () => {
    expect(computeBehaviourRelay(withFile)).toEqual({
      ...everyEngine({ permission_timeout_ms: 7000 }),
      "claude-code": { folds_per_turn: 5, urgent_overtake_limit: 3, permission_timeout_ms: 7000 },
    });
  });

  it("relays nothing without a file value, at startup", () => {
    expect(computeBehaviourRelay(base)).toEqual({});
  });
});

describe("behaviourWarnings", () => {
  const fileOn: RunnerConfig = { ...base, log_phoenix_heartbeats: true };
  const variables = { [HEARTBEATS]: "0" };

  it("warns once per variable about deprecation", () => {
    const first = behaviourWarnings(base, readSetVariables(base, variables));
    expect(first).toHaveLength(1);
    expect(first[0]).toContain(
      `${HEARTBEATS} is deprecated; set "log_phoenix_heartbeats"`,
    );
  });

  it("warns that a file value is shadowed, at startup", () => {
    const startup = behaviourWarnings(fileOn, readSetVariables(fileOn, variables));
    expect(startup).toHaveLength(2);
    expect(startup[1]).toContain(
      `"log_phoenix_heartbeats" in runner.config.json is shadowed by ${HEARTBEATS}`,
    );
  });

  it("does not warn about shadowing when the file equals the variable, or when unset", () => {
    expect(
      behaviourWarnings(fileOn, readSetVariables(fileOn, { [HEARTBEATS]: "1" }))
        .filter(line => line.includes("shadowed")),
    ).toEqual([]);
    expect(behaviourWarnings(fileOn, readSetVariables(fileOn, {}))).toEqual([]);
  });
});

describe("registry", () => {
  it("lists the documented keys in table order, each tied to its engine and any variable still read", () => {
    expect(BEHAVIOUR_ROWS.map((r) => [r.env ?? null, r.engine, r.block ?? null, r.key])).toEqual([
      ...FILE_KEYS.map(([key]) => [null, "claude-code", "claude_code", key]),
      [null, "grok", "grok", "turn_watchdog_inactivity_ms"],
      [null, "grok", "grok", "turn_watchdog_abort_grace_ms"],
      [null, "claude-code", "claude_code", "turn_watchdog_inactivity_ms"],
      [null, "claude-code", "claude_code", "turn_watchdog_abort_grace_ms"],
      [null, "codex", "codex", "turn_watchdog_inactivity_ms"],
      [null, "codex", "codex", "turn_watchdog_abort_grace_ms"],
      [null, "antigravity", "antigravity", "turn_watchdog_inactivity_ms"],
      [null, "antigravity", "antigravity", "turn_watchdog_abort_grace_ms"],
      [null, "antigravity", "antigravity", "tool_timeout_ms"],
      [null, "antigravity", "antigravity", "epoch_idle_ms"],
      [null, "all", null, "permission_timeout_ms"],
      [null, "codex", "codex", "approval_axis"],
      ["KAOIRO_RUNNER_SERVER_URL", "runner", null, "server_url"],
      ["KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS", "runner", null, "log_phoenix_heartbeats"],
    ]);
  });
});
