import "../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  computeBehaviourRelay,
  resolveHeartbeatLogging,
} from "../src/behaviour-settings.js";
import { parseRunnerConfig } from "../src/config.js";
import type { RunnerConfig } from "../src/config.js";
import { PhoenixHeartbeatLogFilter } from "../src/transport.js";

const base: RunnerConfig = {
  host_id: "lab-pc-1",
  server_url: "ws://localhost:4000/runner",
  cwd_allowlist: ["/work"],
};

describe.each([
  ["tool_timeout_ms", "antigravity_tool_timeout_ms"],
  ["epoch_idle_ms", "antigravity_epoch_idle_ms"],
] as const)("antigravity.%s", (key, wrapperField) => {
  const parse = (value: unknown) =>
    parseRunnerConfig({ ...base, antigravity: { [key]: value } }).antigravity?.[key];

  it("file: literal bounds, JSON numbers only", () => {
    expect(parse(1000)).toBe(1000);
    expect(parse(2_147_483_647)).toBe(2_147_483_647);
    for (const bad of [999, 2_147_483_648, 1.5, "5000", true, null, NaN]) {
      expect(() => parse(bad), String(bad)).toThrow(
        `antigravity.${key} must be an integer from 1000 through 2147483647`,
      );
    }
  });


  it("relay: the file value reaches Antigravity wrappers only", () => {
    const withFile: RunnerConfig = { ...base, antigravity: { [key]: 7000 } };
    expect(computeBehaviourRelay(withFile)).toEqual({
      antigravity: { [wrapperField]: 7000 },
    });
  });
});

describe("log_phoenix_heartbeats", () => {
  const parse = (value: unknown) =>
    parseRunnerConfig({ ...base, log_phoenix_heartbeats: value }).log_phoenix_heartbeats;

  it("file: a JSON boolean only", () => {
    expect(parse(true)).toBe(true);
    expect(parse(false)).toBe(false);
    for (const bad of [1, 0, "true", "1", null, []]) {
      expect(() => parse(bad), JSON.stringify(bad)).toThrow(
        "log_phoenix_heartbeats must be a boolean",
      );
    }
    expect(parseRunnerConfig({ ...base }).log_phoenix_heartbeats).toBeUndefined();
  });


  it("resolves the file value, else off, and relays nothing", () => {
    const on: RunnerConfig = { ...base, log_phoenix_heartbeats: true };
    expect(resolveHeartbeatLogging(base)).toBe(false);
    expect(resolveHeartbeatLogging(on)).toBe(true);
    expect(computeBehaviourRelay(on)).toEqual({});
  });

  it("the filter asks for the setting on every line", () => {
    let on = false;
    const filter = new PhoenixHeartbeatLogFilter("runner:h", () => on);
    const heartbeat = "runner:h heartbeat (3, 102)";
    expect(filter.shouldWrite("push", heartbeat, {})).toBe(false);
    on = true;
    expect(filter.shouldWrite("push", heartbeat, {})).toBe(true);
    on = false;
    expect(filter.shouldWrite("push", heartbeat, {})).toBe(false);
  });

});

describe("server_url", () => {
  it("is never relayed to a wrapper", () => {
    expect(computeBehaviourRelay(base)).toEqual({});
  });
});
