import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { createTestHost, FakeAgy, type TestHost } from "./acp_fake.js";
import { USAGE_FAILURE_SPACING_MS, USAGE_SUCCESS_SPACING_MS, type UsageChild } from "../src/usage_reader.js";

// The host's use of the usage reader: when it reads, whose buckets it publishes,
// and what stays untouched when the runner did not ask. The reader itself is
// covered in usage_reader.test.ts.

const bucket = (id: string, window: string, remaining: number, resetTime?: string) => ({
  id,
  name: window,
  window,
  remaining_fraction: remaining,
  ...(resetTime === undefined ? {} : { reset_time: resetTime }),
});
const OUTPUT = JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        { name: "Gemini Models", buckets: [bucket("gemini-weekly", "weekly", 0.25, "2026-12-12T00:00:00Z"), bucket("gemini-5h", "5h", 0.5, "2026-12-09T15:00:00Z")] },
        { name: "Claude and GPT models", buckets: [bucket("3p-weekly", "weekly", 0.5, "2026-12-12T00:00:00Z"), bucket("3p-5h", "5h", 1)] },
      ],
    },
  },
});
const GEMINI = {
  five_hour: { utilization: 0.5, resets_at: Date.parse("2026-12-09T15:00:00Z") / 1000 },
  seven_day: { utilization: 0.75, resets_at: Date.parse("2026-12-12T00:00:00Z") / 1000 },
};
const THIRD_PARTY = {
  five_hour: { utilization: 0 },
  seven_day: { utilization: 0.5, resets_at: Date.parse("2026-12-12T00:00:00Z") / 1000 },
};

class FakeUsageChild extends EventEmitter implements UsageChild {
  pid = 7000;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new PassThrough();
  async finish(code: number | null, text = ""): Promise<void> {
    if (text !== "") this.stdout.write(text);
    this.exitCode = code;
    this.stdout.end();
    await new Promise((resolve) => setImmediate(resolve));
    this.emit("close", code, null);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function config(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return {
    agent_id: "a1",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    server_url: "ws://localhost:4000",
    sandbox: "workspace-write",
    approval: "on-request",
    network_access: false,
    antigravity_usage_read: true,
    ...overrides,
  } as WrapperConfig;
}

async function waitFor(predicate: () => boolean, diagnostic: () => unknown = () => "", timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out: ${JSON.stringify(diagnostic())}`);
}

interface Setup {
  test: TestHost;
  states: Envelope[];
  ends: unknown[];
  warns: string[];
  children: FakeUsageChild[];
  spawns: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>;
  usageSignals: Array<{ destination: string; signal: string }>;
  /** While true, a signal to a usage child does not end it. */
  holdUsageExit: boolean;
  clock: { ms: number };
  rateLimits(): unknown;
}

const hosts: TestHost[] = [];
afterEach(async () => {
  for (const test of hosts.splice(0)) {
    for (const agy of test.agys) agy.exit(0);
    await test.host.close();
  }
});

type Behavior = "ok" | "hold" | number;

interface HostSetup {
  /** The host cannot resolve an agy executable. */
  leaveAgyUnresolved?: boolean;
  cwd?: string;
}

/** What the nth `agy usage` child does: print the usage and exit 0, exit with
 *  a code, or stay running until the test ends it. */
function setup(overrides: Partial<WrapperConfig> = {}, behavior: (index: number) => Behavior = () => "ok", hostSetup: HostSetup = {}): Setup {
  const s = { states: [], ends: [], warns: [], children: [], spawns: [], usageSignals: [], holdUsageExit: false, clock: { ms: 1_000 } } as unknown as Setup;
  s.test = createTestHost(config(overrides), {
    onState: (envelope) => s.states.push(envelope),
    onTurnEnd: (info) => s.ends.push(info),
    warn: (message) => s.warns.push(message),
    ...(hostSetup.leaveAgyUnresolved === true ? { agyPath: undefined as never } : {}),
    ...(hostSetup.cwd === undefined ? {} : { cwd: hostSetup.cwd }),
    abortGraceMs: 200,
    closeGraceMs: 50,
    preAckBoundMs: 2_000,
    nowMs: () => s.clock.ms,
    usageSpawn: (command, args, options) => {
      s.spawns.push({ command, args, cwd: options.cwd, env: options.env });
      const child = new FakeUsageChild();
      const what = behavior(s.children.length);
      s.children.push(child);
      if (what !== "hold") {
        void Promise.resolve().then(() => child.finish(what === "ok" ? 0 : what, what === "ok" ? OUTPUT : "private output"));
      }
      return child;
    },
    signalTarget: (target, destination, signal) => {
      if (target instanceof FakeAgy) {
        if (signal === "SIGKILL" || signal === "SIGTERM") queueMicrotask(() => target.exit(null, signal));
        return true;
      }
      s.usageSignals.push({ destination, signal });
      if (!s.holdUsageExit) queueMicrotask(() => void (target as FakeUsageChild).finish(null));
      return true;
    },
  });
  s.rateLimits = () => (s.states.at(-1)?.ext as Record<string, unknown> | undefined)?.["rate_limits"];
  hosts.push(s.test);
  return s;
}

async function prompted(s: Setup, count = s.test.agys.length || 1): Promise<FakeAgy> {
  await waitFor(() => s.test.agys.length >= count && s.test.agys[count - 1]!.promptOpen, () => s.test.agys.map((a) => a.requests.map((q) => q.method)));
  return s.test.agys[count - 1]!;
}

describe("AntigravityHost usage read", () => {
  it("starts no child and publishes no rate_limits unless the runner asked", async () => {
    const s = setup({ antigravity_usage_read: undefined as never, model: "gemini-4-neon" });
    await s.test.host.send("hi", undefined, undefined, "t1");
    const agy = await prompted(s);
    agy.respond("end_turn");
    await waitFor(() => s.ends.length === 1);
    expect(s.spawns).toEqual([]);
    expect(s.states.every((state) => (state.ext as Record<string, unknown>)["rate_limits"] === undefined)).toBe(true);
    expect(s.test.host.statusSnapshot()).not.toHaveProperty("rate_limits");
  });

  it("reads once when the host is built, with the safe environment and cwd, and publishes the model's own windows", async () => {
    const previous = process.env["CODEX_HOME"];
    process.env["CODEX_HOME"] = "/tmp/codex-home-for-test";
    try {
      const cwd = fileURLToPath(new URL("./fixtures", import.meta.url));
      const s = setup({ model: "gemini-4-neon-high" }, () => "ok", { cwd });
      await waitFor(() => s.rateLimits() !== undefined, () => s.states.length);
      expect(s.spawns).toHaveLength(1);
      expect(s.spawns[0]).toMatchObject({ args: ["usage", "--json"], cwd });
      expect(s.spawns[0]!.env["CODEX_HOME"]).toBeUndefined();
      expect(s.spawns[0]!.env["PATH"]).toBe(process.env["PATH"]);
      expect(s.rateLimits()).toEqual(GEMINI);
      expect(s.test.host.statusSnapshot().rate_limits).toEqual(GEMINI);
      expect(s.test.host.statusExtSnapshot().rate_limits).toEqual(GEMINI);
    } finally {
      if (previous === undefined) delete process.env["CODEX_HOME"];
      else process.env["CODEX_HOME"] = previous;
    }
  });

  it("gives a third-party model the third-party windows", async () => {
    const s = setup({ model: "claude-sonnet-5-5-low" });
    await waitFor(() => s.rateLimits() !== undefined);
    expect(s.rateLimits()).toEqual(THIRD_PARTY);
  });

  it.each(["gemini-pro-orchestrator-argon", "something-else"])("publishes nothing for %s", async (model) => {
    const s = setup({ model });
    await waitFor(() => s.children.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(s.rateLimits()).toBeUndefined();
    expect(s.test.host.statusSnapshot()).not.toHaveProperty("rate_limits");
  });

  it("starts no read when the agy executable cannot be resolved", async () => {
    const s = setup({ model: "gemini-4-neon", antigravity_cli_path: "/nonexistent/kaoiro-usage-test/agy" }, () => "ok", { leaveAgyUnresolved: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(s.spawns).toEqual([]);
    expect(s.test.host.statusSnapshot()).not.toHaveProperty("rate_limits");
  });

  it("does not hold the first input back while the read is still running", async () => {
    const s = setup({ model: "gemini-4-neon" }, () => "hold");
    await s.test.host.send("hi", undefined, undefined, "t1");
    const agy = await prompted(s);
    expect(agy.promptOpen).toBe(true);
    expect(s.children).toHaveLength(1);
    expect(s.rateLimits()).toBeUndefined();
    await s.children[0]!.finish(0, OUTPUT);
    await waitFor(() => s.rateLimits() !== undefined);
    expect(s.rateLimits()).toEqual(GEMINI);
  });

  it("shows an account-default peer nothing until agy reports its model at the first start", async () => {
    const s = setup();
    await waitFor(() => s.children.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(s.rateLimits()).toBeUndefined();
    await s.test.host.send("hi", undefined, undefined, "t1");
    await prompted(s);
    await waitFor(() => s.rateLimits() !== undefined, () => s.states.map((state) => Object.keys(state.ext as object)));
    expect(s.test.agy().config.get("model")).toBe("gemini-4-carbon");
    expect(s.rateLimits()).toEqual(GEMINI);
  });

  it("selects again from the table, without reading, when the model changes", async () => {
    const s = setup({ model: "gemini-4-neon" });
    s.test.onSpawn = (agy) => { agy.models.push("claude-sonnet-5-5"); };
    await waitFor(() => s.rateLimits() !== undefined);
    expect(s.rateLimits()).toEqual(GEMINI);
    await s.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(s, 1);
    first.respond("end_turn");
    await waitFor(() => s.ends.length === 1);
    await s.test.host.setModel("claude-sonnet-5-5-low");
    await s.test.host.send("two", undefined, undefined, "t2");
    await prompted(s, 2);
    await waitFor(() => isDeepStrictEqual(s.rateLimits(), THIRD_PARTY), () => s.rateLimits());
    expect(s.spawns).toHaveLength(1);
  });

  it("takes the model agy reports when the operator switches back to the account default", async () => {
    const s = setup({ model: "gemini-4-neon" });
    s.test.onSpawn = (agy) => {
      agy.models.push("claude-sonnet-5-5");
      agy.config.set("model", "claude-sonnet-5-5");
    };
    await waitFor(() => s.rateLimits() !== undefined);
    expect(s.rateLimits()).toEqual(GEMINI);
    await s.test.host.setModel("");
    await s.test.host.send("one", undefined, undefined, "t1");
    await prompted(s);
    await waitFor(() => isDeepStrictEqual(s.rateLimits(), THIRD_PARTY), () => s.rateLimits());
  });

  it("reads again after a turn only once the spacing has passed", async () => {
    const s = setup({ model: "gemini-4-neon" });
    await waitFor(() => s.rateLimits() !== undefined);
    for (const [turn, advanceMs, expectedReads] of [[1, 1_000, 1], [2, USAGE_SUCCESS_SPACING_MS, 2]] as const) {
      s.clock.ms += advanceMs;
      await s.test.host.send(`turn ${turn}`, undefined, undefined, `t${turn}`);
      const agy = await prompted(s, turn);
      agy.respond("end_turn");
      await waitFor(() => s.ends.length === turn);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(s.spawns).toHaveLength(expectedReads);
    }
  });

  it("also reads after a turn that failed", async () => {
    const s = setup({ model: "gemini-4-neon" });
    await waitFor(() => s.rateLimits() !== undefined);
    s.clock.ms += USAGE_SUCCESS_SPACING_MS;
    await s.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(s);
    agy.fail(-32603, "boom");
    await waitFor(() => s.ends.length === 1);
    expect(s.ends[0]).toMatchObject({ error: { reason: "api_error" } });
    await waitFor(() => s.spawns.length === 2);
  });

  it("keeps the last windows and warns once with a reason word when a later read fails", async () => {
    const s = setup({ model: "gemini-4-neon" }, (index) => (index === 0 ? "ok" : "hold"));
    await waitFor(() => s.rateLimits() !== undefined);
    s.clock.ms += USAGE_SUCCESS_SPACING_MS;
    await s.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(s);
    agy.respond("end_turn");
    await waitFor(() => s.spawns.length === 2);
    await s.children[1]!.finish(1, "account: someone@example.test");
    await waitFor(() => s.warns.length === 1);
    expect(s.warns).toEqual(["antigravity: usage read failed (exit)"]);
    expect(s.test.host.statusExtSnapshot().rate_limits).toEqual(GEMINI);
    expect(s.warns.join("\n")).not.toContain("someone");
  });

  it("close stops a read that is still running and waits for it; no read starts afterwards", async () => {
    const s = setup({ model: "gemini-4-neon" }, () => "hold");
    await waitFor(() => s.children.length === 1);
    await s.test.host.close();
    expect(s.usageSignals).toEqual([{ destination: "process_group", signal: "SIGTERM" }]);
    s.clock.ms += USAGE_FAILURE_SPACING_MS;
    await s.test.host.send("late", undefined, undefined, "t1");
    expect(s.spawns).toHaveLength(1);
  });

  it("close does not settle before a read it stopped has ended", async () => {
    const s = setup({ model: "gemini-4-neon" }, () => "hold");
    s.holdUsageExit = true;
    await waitFor(() => s.children.length === 1);
    let closed = false;
    const closing = s.test.host.close().then(() => { closed = true; });
    await waitFor(() => s.usageSignals.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(closed).toBe(false);
    await s.children[0]!.finish(null);
    await closing;
    expect(closed).toBe(true);
  });
});
