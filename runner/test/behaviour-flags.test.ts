import "../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import { computeBehaviourRelay } from "../src/behaviour-settings.js";
import { parseRunnerConfig } from "../src/config.js";
import type { RunnerConfig } from "../src/config.js";

const base: RunnerConfig = {
  host_id: "lab-pc-1",
  server_url: "ws://localhost:4000/runner",
  cwd_allowlist: ["/work"],
};

const FLAGS = [
  ["codex", "codex", "approval_axis"],
] as const;

describe.each(FLAGS)("%s.%s", (block, engine, key) => {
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


  it("relay: only config true, only to this engine", () => {
    expect(computeBehaviourRelay(withFile(true))).toEqual({ [engine]: { [key]: true } });
    expect(computeBehaviourRelay(withFile(false))).toEqual({});
  });
});

describe.each([
  ["codex", "operator_steer"],
  ["claude_code", "phase2_delivery"],
] as const)("removed %s.%s input", (block, key) => {
  it.each([undefined, true, false, "invalid", null, []])("ignores obsolete file value %j", value => {
    const file = parseRunnerConfig({ ...base, [block]: { [key]: value } });
    expect(file[block]).not.toHaveProperty(key);
    expect(computeBehaviourRelay(file)).toEqual({});
  });
});
