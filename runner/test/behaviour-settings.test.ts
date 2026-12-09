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
const CODEX_INACTIVITY = "KAOIRO_CODEX_TURN_WATCHDOG_INACTIVITY_MS";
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
    expect(readSetVariables(enabled, { [PERMISSION]: "" })).toEqual([]);
  });

  it("returns set variables in table order, parsed by the wrapper's legacy grammar", () => {
    const set = readSetVariables(enabled, {
      [HEARTBEATS]: "1",
      [PERMISSION]: " 1e3 ",
    });
    expect(set.map((s) => [s.row.env, s.value])).toEqual([
      [PERMISSION, 1000],
      [HEARTBEATS, true],
    ]);
  });

  it("stops the runner on an invalid variable, naming it", () => {
    for (const bad of [" ", "0", "abc", "1.5", "-1"]) {
      expect(
        () => readSetVariables(enabled, { [PERMISSION]: bad }),
        JSON.stringify(bad),
      ).toThrow(PERMISSION);
    }
  });

  it.each(RETIRED_SCHEDULER_VARIABLES)(
    "%s is no longer read: no value and no refusal, even when invalid",
    (name) => {
      for (const value of ["5", " ", "0", "abc"]) {
        expect(readSetVariables(enabled, { [name]: value }), value).toEqual([]);
      }
    },
  );

  it("does not read or validate the variable of a disabled engine", () => {
    const claudeOnly: RunnerConfig = { ...base, capabilities: ["claude-code"] };
    expect(
      readSetVariables(claudeOnly, { [CODEX_INACTIVITY]: "abc" }),
    ).toEqual([]);
    const codex: RunnerConfig = { ...base, capabilities: ["codex"] };
    expect(() =>
      readSetVariables(codex, { [CODEX_INACTIVITY]: "abc" }),
    ).toThrow(ConfigError);
  });
});

describe("computeBehaviourRelay", () => {
  const withFile: RunnerConfig = {
    ...base,
    claude_code: { folds_per_turn: 5, urgent_overtake_limit: 3 },
    permission_timeout_ms: 7000,
  };
  const everyEngine = (fields: Record<string, number>) =>
    Object.fromEntries(EVERY_ENGINE.map((engine) => [engine, fields]));

  it("relays the file value of every key whose variable is not set", () => {
    const expected = {
      ...everyEngine({ permission_timeout_ms: 7000 }),
      "claude-code": { folds_per_turn: 5, urgent_overtake_limit: 3, permission_timeout_ms: 7000 },
    };
    expect(computeBehaviourRelay(withFile, {})).toEqual(expected);
    expect(computeBehaviourRelay(withFile, { [PERMISSION]: "" })).toEqual(expected);
  });

  it("relays nothing for a key whose variable is set, so the wrapper reads the variable", () => {
    const expected = {
      "claude-code": { folds_per_turn: 5, urgent_overtake_limit: 3 },
    };
    expect(computeBehaviourRelay(withFile, { [PERMISSION]: "9000" })).toEqual(expected);
    // Whitespace counts as set: the runner never treats it as absent while
    // the wrapper later reads the inherited copy.
    expect(computeBehaviourRelay(withFile, { [PERMISSION]: " " })).toEqual(expected);
  });

  it("relays the file value of a scheduler key even when its retired variable is set", () => {
    const fileOnly: RunnerConfig = { ...base, claude_code: { folds_per_turn: 4 } };
    expect(
      computeBehaviourRelay(fileOnly, { KAOIRO_CLAUDE_FOLDS_PER_TURN: "5" }),
    ).toEqual({ "claude-code": { folds_per_turn: 4 } });
  });

  it("relays nothing without a file value, at startup", () => {
    expect(computeBehaviourRelay(base, {})).toEqual({});
  });
});

describe("behaviourWarnings", () => {
  const fileA: RunnerConfig = { ...base, permission_timeout_ms: 5000 };
  const variables = { [PERMISSION]: "9000" };

  it("warns once per variable about deprecation", () => {
    const set = readSetVariables(base, variables);
    const first = behaviourWarnings(base, set);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain(
      `${PERMISSION} is deprecated; set "permission_timeout_ms"`,
    );
  });

  it("warns that a file value is shadowed, at startup", () => {
    const startup = behaviourWarnings(
      fileA,
      readSetVariables(fileA, variables),
    );
    expect(startup).toHaveLength(2);
    expect(startup[1]).toContain(
      `"permission_timeout_ms" in runner.config.json is shadowed by ${PERMISSION}`,
    );
  });

  it("does not warn about shadowing when the file equals the variable, or when unset", () => {
    const equal: RunnerConfig = { ...base, permission_timeout_ms: 9000 };
    expect(
      behaviourWarnings(equal, readSetVariables(equal, variables)).filter(line => line.includes("shadowed")),
    ).toEqual([]);
    expect(
      behaviourWarnings(fileA, readSetVariables(fileA, {})),
    ).toEqual([]);
  });
});

describe("registry", () => {
  it("lists the documented keys in table order, each tied to its engine and any variable still read", () => {
    expect(BEHAVIOUR_ROWS.map((r) => [r.env ?? null, r.engine, r.block ?? null, r.key])).toEqual([
      ...FILE_KEYS.map(([key]) => [null, "claude-code", "claude_code", key]),
      ["KAOIRO_GROK_TURN_WATCHDOG_INACTIVITY_MS", "grok", "grok", "turn_watchdog_inactivity_ms"],
      ["KAOIRO_GROK_TURN_WATCHDOG_ABORT_GRACE_MS", "grok", "grok", "turn_watchdog_abort_grace_ms"],
      ["KAOIRO_CLAUDE_TURN_WATCHDOG_INACTIVITY_MS", "claude-code", "claude_code", "turn_watchdog_inactivity_ms"],
      ["KAOIRO_CLAUDE_TURN_WATCHDOG_ABORT_GRACE_MS", "claude-code", "claude_code", "turn_watchdog_abort_grace_ms"],
      ["KAOIRO_CODEX_TURN_WATCHDOG_INACTIVITY_MS", "codex", "codex", "turn_watchdog_inactivity_ms"],
      ["KAOIRO_CODEX_TURN_WATCHDOG_ABORT_GRACE_MS", "codex", "codex", "turn_watchdog_abort_grace_ms"],
      ["KAOIRO_ANTIGRAVITY_TURN_WATCHDOG_INACTIVITY_MS", "antigravity", "antigravity", "turn_watchdog_inactivity_ms"],
      ["KAOIRO_ANTIGRAVITY_TURN_WATCHDOG_ABORT_GRACE_MS", "antigravity", "antigravity", "turn_watchdog_abort_grace_ms"],
      ["KAOIRO_ANTIGRAVITY_TOOL_TIMEOUT_MS", "antigravity", "antigravity", "tool_timeout_ms"],
      ["KAOIRO_ANTIGRAVITY_EPOCH_IDLE_MS", "antigravity", "antigravity", "epoch_idle_ms"],
      ["KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS", "all", null, "permission_timeout_ms"],
      ["KAOIRO_CODEX_APPROVAL_AXIS", "codex", "codex", "approval_axis"],
      ["KAOIRO_RUNNER_SERVER_URL", "runner", null, "server_url"],
      ["KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS", "runner", null, "log_phoenix_heartbeats"],
    ]);
  });
});
