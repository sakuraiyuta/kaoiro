import "../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  behaviourWarnings,
  computeBehaviourRelay,
  readSetVariables,
} from "../src/behaviour-settings.js";
import { parseRunnerConfig } from "../src/config.js";
import type { RunnerConfig } from "../src/config.js";

const base: RunnerConfig = {
  host_id: "lab-pc-1",
  server_url: "ws://localhost:4000/runner",
  cwd_allowlist: ["/work"],
};

const FLAGS = [
  ["codex", "codex", "approval_axis", "KAOIRO_CODEX_APPROVAL_AXIS"],
] as const;

describe.each(FLAGS)("%s.%s", (block, engine, key, variable) => {
  const withFile = (value: boolean): RunnerConfig => ({ ...base, [block]: { [key]: value } });

  it("file: a JSON boolean only", () => {
    const parse = (value: unknown) =>
      (parseRunnerConfig({ ...base, [block]: { [key]: value } })[block] as Record<string, unknown>)[key];
    expect(parse(true)).toBe(true);
    expect(parse(false)).toBe(false);
    for (const bad of [1, 0, "true", "1", null, []]) {
      expect(() => parse(bad), JSON.stringify(bad)).toThrow(`${block}.${key} must be a boolean`);
    }
  });

  it("the retired variable is not read, warned about or validated", () => {
    for (const value of ["1", "0", "true", " "]) {
      expect(readSetVariables(withFile(true), { [variable]: value }), value).toEqual([]);
      expect(
        behaviourWarnings(withFile(true), readSetVariables(withFile(true), { [variable]: value })),
        value,
      ).toEqual([]);
    }
  });

  it("relay: only config true, only to this engine, whatever the retired variable says", () => {
    expect(computeBehaviourRelay(withFile(true), {})).toEqual({ [engine]: { [key]: true } });
    expect(computeBehaviourRelay(withFile(false), {})).toEqual({});
    expect(computeBehaviourRelay(withFile(true), { [variable]: "0" })).toEqual({ [engine]: { [key]: true } });
    expect(computeBehaviourRelay(withFile(false), { [variable]: "1" })).toEqual({});
  });
});

describe.each([
  ["codex", "operator_steer", "KAOIRO_CODEX_OPERATOR_STEER"],
  ["claude_code", "phase2_delivery", "KAOIRO_CLAUDE_PHASE2_DELIVERY"],
] as const)("removed %s.%s input", (block, key, variable) => {
  it.each([undefined, true, false, "invalid", null, []])("ignores obsolete file value %j and variables", value => {
    const file = parseRunnerConfig({ ...base, [block]: { [key]: value } });
    expect(file[block]).not.toHaveProperty(key);
    const env = { [variable]: "0", [`${variable}_PERSONAS`]: "other" };
    expect(readSetVariables(file, env)).toEqual([]);
    expect(computeBehaviourRelay(file, env)).toEqual({});
    expect(behaviourWarnings(file, readSetVariables(file, env))).toEqual([]);
  });
});
