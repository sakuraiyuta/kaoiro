import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { SignalTargetOperation } from "../src/subtree_termination.js";
import {
  parseUsageOutput,
  selectUsage,
  usageFamilyOf,
  UsageReader,
  USAGE_FAILURE_SPACING_MS,
  USAGE_STDOUT_LIMIT_BYTES,
  USAGE_SUCCESS_SPACING_MS,
  USAGE_TABLE_MAX_AGE_MS,
  USAGE_TIMEOUT_MS,
  type UsageChild,
  type UsageFailureReason,
} from "../src/usage_reader.js";

// The shape of `agy usage --json` 1.5.27 (docs/evidence/antigravity/agy-1.5.27-usage-read-2026-12-09.md).
type Raw = Record<string, unknown>;
const bucket = (id: string, window: string, remaining: unknown, resetTime?: unknown): Raw => ({
  id,
  name: window === "5h" ? "Five Hour Limit Remaining" : "Weekly Limit Remaining",
  window,
  remaining_fraction: remaining,
  ...(resetTime === undefined ? {} : { reset_time: resetTime, description: "used" }),
});
const group = (name: string, buckets: unknown[]): Raw => ({ name, description: "", buckets });
const output = (groups: unknown[], overrides: Raw = {}): string =>
  JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    response: "Usage",
    duration_seconds: 0,
    num_turns: 0,
    usage: { input_tokens: 0 },
    command: { name: "usage", data: { description: "", groups } },
    ...overrides,
  });

const FIVE_HOUR_RESET = "2026-12-09T15:00:00Z";
const WEEK_RESET = "2026-12-12T00:00:00Z";
const secondsOf = (iso: string): number => Date.parse(iso) / 1000;
const geminiGroup = (extra: unknown[] = []): Raw =>
  group("Gemini Models", [
    bucket("gemini-weekly", "weekly", 0.25, WEEK_RESET),
    bucket("gemini-5h", "5h", 0.5, FIVE_HOUR_RESET),
    ...extra,
  ]);
const thirdPartyGroup = (extra: unknown[] = []): Raw =>
  group("Claude and GPT models", [
    bucket("3p-weekly", "weekly", 0.8, WEEK_RESET),
    bucket("3p-5h", "5h", 0.9, FIVE_HOUR_RESET),
    ...extra,
  ]);
const BASE = output([geminiGroup(), thirdPartyGroup()]);

const GEMINI_PEER = {
  five_hour: { utilization: 0.5, resets_at: secondsOf(FIVE_HOUR_RESET) },
  seven_day: { utilization: 0.75, resets_at: secondsOf(WEEK_RESET) },
};

function table(text: string) {
  const parsed = parseUsageOutput(text);
  if (parsed === undefined) throw new Error("fixture did not parse");
  return parsed;
}

describe("parseUsageOutput and selectUsage", () => {
  it("maps each family's own buckets onto five_hour and seven_day", () => {
    const parsed = table(BASE);
    expect(selectUsage(parsed, "gemini-4-neon-high")).toEqual(GEMINI_PEER);
    const thirdParty = selectUsage(parsed, "claude-opus-5-5-high");
    expect(thirdParty?.five_hour?.utilization).toBeCloseTo(0.1, 10);
    expect(thirdParty?.seven_day?.utilization).toBeCloseTo(0.2, 10);
    expect(thirdParty?.five_hour?.resets_at).toBe(secondsOf(FIVE_HOUR_RESET));
  });

  it("reports no reset for an unused bucket, however it is written", () => {
    const unused = table(output([
      group("Gemini Models", [bucket("gemini-weekly", "weekly", 1), bucket("gemini-5h", "5h", 1, FIVE_HOUR_RESET)]),
    ]));
    expect(selectUsage(unused, "gemini-4-neon")).toEqual({
      five_hour: { utilization: 0 },
      seven_day: { utilization: 0 },
    });
    const usedWithoutReset = table(output([group("Gemini Models", [bucket("gemini-5h", "5h", 0.4)])]));
    expect(selectUsage(usedWithoutReset, "gemini-4-neon")).toEqual({ five_hour: { utilization: 0.6 } });
  });

  it("gives a window on its own when the other is missing, and nothing when both are", () => {
    const fiveOnly = table(output([group("Gemini Models", [bucket("gemini-5h", "5h", 0.5, FIVE_HOUR_RESET)])]));
    expect(selectUsage(fiveOnly, "gemini-4-neon")).toEqual({
      five_hour: { utilization: 0.5, resets_at: secondsOf(FIVE_HOUR_RESET) },
    });
    expect(selectUsage(table(output([])), "gemini-4-neon")).toBeUndefined();
    expect(selectUsage(undefined, "gemini-4-neon")).toBeUndefined();
  });

  it("ignores keys it does not read", () => {
    const text = output(
      [{ ...geminiGroup(), extra: 1, buckets: (geminiGroup()["buckets"] as Raw[]).map((b) => ({ ...b, more: [] })) }],
      { surprise: true },
    );
    expect(selectUsage(table(text), "gemini-4-neon")).toEqual(GEMINI_PEER);
  });

  const SHAPE_VIOLATIONS: Array<[string, string]> = [
    ["not JSON", "usage: agy"],
    ["an array", "[]"],
    ["status is not SUCCESS", output([geminiGroup()], { status: "ERROR" })],
    ["num_turns is not 0", output([geminiGroup()], { num_turns: 1 })],
    ["num_turns is missing", output([geminiGroup()], { num_turns: undefined })],
    ["another command", output([geminiGroup()], { command: { name: "hooks", data: { groups: [geminiGroup()] } } })],
    ["no command data", output([geminiGroup()], { command: { name: "usage" } })],
    ["groups is not an array", output([geminiGroup()], { command: { name: "usage", data: { groups: {} } } })],
    ["a group is not an object", output([geminiGroup(), "Gemini"])],
    ["a group has no buckets array", output([geminiGroup(), { name: "Other", buckets: {} }])],
  ];
  it.each(SHAPE_VIOLATIONS)("drops the whole table when %s", (_name, text) => {
    expect(parseUsageOutput(text)).toBeUndefined();
  });

  const BUCKET_VIOLATIONS: Array<[string, unknown]> = [
    ["a window that does not match its id", bucket("gemini-5h", "weekly", 0.5, FIVE_HOUR_RESET)],
    ["a fraction that is a string", bucket("gemini-5h", "5h", "0.5", FIVE_HOUR_RESET)],
    ["a fraction below 0", bucket("gemini-5h", "5h", -0.1, FIVE_HOUR_RESET)],
    ["a fraction above 1", bucket("gemini-5h", "5h", 1.1, FIVE_HOUR_RESET)],
    ["a null fraction", bucket("gemini-5h", "5h", null, FIVE_HOUR_RESET)],
    ["a reset time that is not a time", bucket("gemini-5h", "5h", 0.5, "tomorrow")],
    ["a reset time with an offset", bucket("gemini-5h", "5h", 0.5, "2026-12-09T15:00:00+09:00")],
    ["a reset time that is a number", bucket("gemini-5h", "5h", 0.5, 1_800_000_000)],
    ["a reset time on a day that does not exist", bucket("gemini-5h", "5h", 0.5, "2026-13-45T25:00:00Z")],
    ["a non-object bucket", "gemini-5h"],
  ];
  it.each(BUCKET_VIOLATIONS)("drops only the bucket with %s", (_name, broken) => {
    const parsed = table(output([group("Gemini Models", [bucket("gemini-weekly", "weekly", 0.25, WEEK_RESET), broken])]));
    expect(selectUsage(parsed, "gemini-4-neon")).toEqual({
      seven_day: { utilization: 0.75, resets_at: secondsOf(WEEK_RESET) },
    });
  });

  it("drops both buckets that share an id and keeps the others", () => {
    const sameGroup = table(output([
      group("Gemini Models", [bucket("gemini-5h", "5h", 0.5), bucket("gemini-5h", "5h", 0.1), bucket("gemini-weekly", "weekly", 0.25)]),
    ]));
    expect(selectUsage(sameGroup, "gemini-4-neon")).toEqual({ seven_day: { utilization: 0.75 } });
    const acrossGroups = table(output([
      group("Gemini Models", [bucket("gemini-5h", "5h", 0.5)]),
      group("Claude and GPT models", [bucket("gemini-5h", "5h", 0.5), bucket("3p-5h", "5h", 0.9)]),
    ]));
    expect(selectUsage(acrossGroups, "gemini-4-neon")).toBeUndefined();
    expect(selectUsage(acrossGroups, "claude-opus-5-5")?.five_hour?.utilization).toBeCloseTo(0.1, 10);
  });

  it("clamps the utilization into 0..1", () => {
    const parsed = table(output([group("Gemini Models", [bucket("gemini-5h", "5h", 0)])]));
    expect(selectUsage(parsed, "gemini-4-neon")?.five_hour?.utilization).toBe(1);
  });
});

describe("the model rules", () => {
  // `agy models` 1.5.27, and the base values the ACP `model` option reports.
  const SLUGS: Array<[string, "gemini" | "3p" | undefined]> = [
    ...["high", "xhigh", "medium", "low"].map((level): [string, "gemini"] => [`gemini-4-neon-${level}`, "gemini"]),
    ...["medium", "high", "low"].map((level): [string, "gemini"] => [`gemini-4-carbon-${level}`, "gemini"]),
    ...["high", "xhigh", "medium", "low"].map((level): [string, "gemini"] => [`gemini-4-hydrogen-${level}`, "gemini"]),
    ["gemini-pro-orchestrator-neon", "gemini"],
    ["gemini-pro-orchestrator", "gemini"],
    ["gemini-pro-orchestrator-argon", undefined],
    ...["low", "medium", "high"].map((level): [string, "3p"] => [`claude-opus-5-5-${level}`, "3p"]),
    ...["low", "medium", "high"].map((level): [string, "3p"] => [`claude-sonnet-5-5-${level}`, "3p"]),
    ["gemini-4-neon", "gemini"],
    ["gemini-4-carbon", "gemini"],
    ["gemini-4-hydrogen", "gemini"],
    ["claude-opus-5-5", "3p"],
    ["claude-sonnet-5-5", "3p"],
    ["gpt-6", "3p"],
    ["", undefined],
    ["default", undefined],
    ["qwen-4", undefined],
    ["Gemini-4-neon", undefined],
  ];
  it.each(SLUGS)("%s draws from the %s family", (model, family) => {
    expect(usageFamilyOf(model)).toBe(family);
    const snapshot = selectUsage(table(BASE), model);
    if (family === "gemini") expect(snapshot).toEqual(GEMINI_PEER);
    else if (family === "3p") expect(snapshot?.five_hour?.utilization).toBeCloseTo(0.1, 10);
    else expect(snapshot).toBeUndefined();
  });

  it("gives an account-default peer nothing", () => {
    expect(selectUsage(table(BASE), undefined)).toBeUndefined();
  });

  it("never borrows the other family's bucket", () => {
    const thirdPartyOnly = table(output([thirdPartyGroup()]));
    expect(selectUsage(thirdPartyOnly, "gemini-4-neon")).toBeUndefined();
    expect(selectUsage(thirdPartyOnly, "gemini-pro-orchestrator")).toBeUndefined();
    const geminiOnly = table(output([geminiGroup()]));
    expect(selectUsage(geminiOnly, "claude-sonnet-5-5-low")).toBeUndefined();
    expect(selectUsage(geminiOnly, "gpt-6")).toBeUndefined();
  });

  it("does not give an Argon model the Gemini buckets, even when its dedicated bucket is absent", () => {
    expect(selectUsage(table(BASE), "gemini-pro-orchestrator-argon")).toBeUndefined();
  });
});

describe("an id the rules do not know empties its family", () => {
  const ARGON = bucket("gemini-argon-wtu-weekly", "weekly", 0.3, WEEK_RESET);

  it("empties the Gemini family when the unknown id sits in the Gemini group, and leaves the others", () => {
    const parsed = table(output([geminiGroup([ARGON]), thirdPartyGroup()]));
    expect(selectUsage(parsed, "gemini-4-neon")).toBeUndefined();
    expect(selectUsage(parsed, "gemini-pro-orchestrator")).toBeUndefined();
    expect(selectUsage(parsed, "claude-opus-5-5")?.seven_day?.utilization).toBeCloseTo(0.2, 10);
  });

  it("empties the third-party family when the unknown id sits in its group", () => {
    const parsed = table(output([geminiGroup(), thirdPartyGroup([bucket("3p-monthly", "monthly", 0.5)])]));
    expect(selectUsage(parsed, "claude-opus-5-5")).toBeUndefined();
    expect(selectUsage(parsed, "gemini-4-neon")).toEqual(GEMINI_PEER);
  });

  it("empties both families when the group has only unknown ids", () => {
    const parsed = table(output([geminiGroup(), thirdPartyGroup(), group("Credits", [bucket("credits-monthly", "monthly", 0.5)])]));
    expect(selectUsage(parsed, "gemini-4-neon")).toBeUndefined();
    expect(selectUsage(parsed, "claude-opus-5-5")).toBeUndefined();
  });

  it("empties both families when the group mixes known ids of the two families", () => {
    const parsed = table(output([group("Mixed", [bucket("gemini-5h", "5h", 0.5), bucket("3p-5h", "5h", 0.5), bucket("new-id", "5h", 0.5)])]));
    expect(selectUsage(parsed, "gemini-4-neon")).toBeUndefined();
    expect(selectUsage(parsed, "claude-opus-5-5")).toBeUndefined();
  });

  it("decides again on every read", () => {
    expect(selectUsage(table(output([geminiGroup([ARGON])])), "gemini-4-neon")).toBeUndefined();
    expect(selectUsage(table(output([geminiGroup()])), "gemini-4-neon")).toEqual(GEMINI_PEER);
  });

  it("counts an unknown id even when its other fields are broken", () => {
    const parsed = table(output([geminiGroup([{ id: "gemini-new", window: 5, remaining_fraction: "x" }])]));
    expect(selectUsage(parsed, "gemini-4-neon")).toBeUndefined();
  });

  it("does not treat the names of Object.prototype as known ids", () => {
    const parsed = table(output([geminiGroup([bucket("constructor", "5h", 0.5), bucket("__proto__", "5h", 0.5)])]));
    expect(selectUsage(parsed, "gemini-4-neon")).toBeUndefined();
  });
});

// --- the reader --------------------------------------------------------------

class FakeChild extends EventEmitter implements UsageChild {
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new PassThrough();

  async print(text: string): Promise<void> {
    this.stdout.write(text);
    await flush();
  }

  async close(code: number | null = 0): Promise<void> {
    this.exitCode = code;
    this.stdout.end();
    await flush();
    this.emit("close", code, null);
    await flush();
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class FakeTimers {
  now = 0;
  #next = 0;
  #timers = new Map<number, { at: number; callback: () => void }>();
  set = (callback: () => void, delayMs: number): number => {
    const id = ++this.#next;
    this.#timers.set(id, { at: this.now + delayMs, callback });
    return id;
  };
  clear = (timer: unknown): void => {
    this.#timers.delete(timer as number);
  };
  get pending(): number {
    return this.#timers.size;
  }
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.#timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      this.#timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = target;
  }
}

function harness(options: { onChange?: () => void; onFailure?: (reason: UsageFailureReason) => void; spawn?: () => UsageChild } = {}) {
  const wall = { ms: 1_000_000 };
  const timers = new FakeTimers();
  const children: FakeChild[] = [];
  const spawns: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const signals: Array<{ target: unknown; destination: string; signal: string }> = [];
  const changes: number[] = [];
  const failures: UsageFailureReason[] = [];
  const signalTarget: SignalTargetOperation = (target, destination, signal) => {
    signals.push({ target, destination, signal });
    return true;
  };
  const reader = new UsageReader({
    executable: "/opt/agy",
    cwd: "/work",
    childEnv: () => ({ PATH: "/bin", MARK: "env" }),
    onChange: options.onChange ?? (() => changes.push(wall.ms)),
    onFailure: options.onFailure ?? ((reason) => failures.push(reason)),
    spawn: options.spawn ?? ((command, args, spawnOptions) => {
      spawns.push({ command, args, cwd: spawnOptions.cwd, env: spawnOptions.env });
      const child = new FakeChild();
      children.push(child);
      return child;
    }),
    signalTarget,
    nowMs: () => wall.ms,
    setTimer: timers.set,
    clearTimer: timers.clear,
  });
  const readOnce = async (text: string, code = 0): Promise<void> => {
    const running = reader.read();
    expect(running).toBeDefined();
    const child = children[children.length - 1]!;
    await child.print(text);
    await child.close(code);
    await running;
  };
  return { reader, wall, timers, children, spawns, signals, changes, failures, readOnce };
}

describe("UsageReader", () => {
  it("uses the designed limits", () => {
    expect([USAGE_TIMEOUT_MS, USAGE_SUCCESS_SPACING_MS, USAGE_FAILURE_SPACING_MS, USAGE_TABLE_MAX_AGE_MS, USAGE_STDOUT_LIMIT_BYTES])
      .toEqual([20_000, 600_000, 1_800_000, 3_600_000, 65_536]);
  });

  it("runs `agy usage --json` with the given cwd and environment and publishes the table", async () => {
    const h = harness();
    await h.readOnce(BASE);
    expect(h.spawns).toEqual([{ command: "/opt/agy", args: ["usage", "--json"], cwd: "/work", env: { PATH: "/bin", MARK: "env" } }]);
    expect(h.reader.snapshot("gemini-4-neon")).toEqual(GEMINI_PEER);
    expect(h.reader.snapshot("gemini-pro-orchestrator-argon")).toBeUndefined();
    expect(h.changes).toHaveLength(1);
    expect(h.failures).toEqual([]);
  });

  it("spaces reads 10 minutes after a success and 30 minutes after a failure", async () => {
    const h = harness();
    await h.readOnce(BASE);
    h.wall.ms += USAGE_SUCCESS_SPACING_MS - 1;
    expect(h.reader.read()).toBeUndefined();
    h.wall.ms += 1;
    await h.readOnce(BASE, 1);
    h.wall.ms += USAGE_FAILURE_SPACING_MS - 1;
    expect(h.reader.read()).toBeUndefined();
    h.wall.ms += 1;
    await h.readOnce(BASE);
    expect(h.spawns).toHaveLength(3);
  });

  it("joins a read that is running instead of starting another", async () => {
    const h = harness();
    const first = h.reader.read();
    expect(h.reader.read()).toBe(first);
    expect(h.spawns).toHaveLength(1);
    await h.children[0]!.print(BASE);
    await h.children[0]!.close();
    await first;
  });

  it("publishes only when the table changes", async () => {
    const h = harness();
    await h.readOnce(BASE);
    h.wall.ms += USAGE_SUCCESS_SPACING_MS;
    await h.readOnce(BASE);
    expect(h.changes).toHaveLength(1);
    h.wall.ms += USAGE_SUCCESS_SPACING_MS;
    await h.readOnce(output([geminiGroup(), thirdPartyGroup()]).replace("0.25", "0.2"));
    expect(h.changes).toHaveLength(2);
  });

  describe("a failed read", () => {
    const FAILURES: Array<[string, (h: ReturnType<typeof harness>) => Promise<void>, UsageFailureReason]> = [
      ["exits non-zero", async (h) => { await h.readOnce(BASE, 1); }, "exit"],
      ["is killed by a signal", async (h) => { await h.readOnce("", null as never); }, "exit"],
      ["cannot start", async (h) => {
        const running = h.reader.read();
        h.children[h.children.length - 1]!.emit("error", new Error("ENOENT"));
        await running;
      }, "exit"],
    ];

    it.each(FAILURES)("keeps the table when the child %s", async (_name, fail, reason) => {
      const h = harness();
      await h.readOnce(BASE);
      h.wall.ms += USAGE_SUCCESS_SPACING_MS;
      await fail(h);
      expect(h.reader.snapshot("gemini-4-neon")).toEqual(GEMINI_PEER);
      expect(h.changes).toHaveLength(1);
      expect(h.failures).toEqual([reason]);
    });

    it("keeps the table until 60 minutes after the last success, and drops it after", async () => {
      for (const [extraMs, kept] of [[0, true], [1, false]] as const) {
        const h = harness();
        await h.readOnce(BASE);
        h.wall.ms += USAGE_SUCCESS_SPACING_MS;
        const running = h.reader.read();
        h.wall.ms += USAGE_TABLE_MAX_AGE_MS - USAGE_SUCCESS_SPACING_MS + extraMs;
        await h.children[1]!.close(1);
        await running;
        expect(h.reader.snapshot("gemini-4-neon")).toEqual(kept ? GEMINI_PEER : undefined);
        expect(h.changes).toHaveLength(kept ? 1 : 2);
      }
    });

    it("drops the table at the first failure past the age limit when failures repeat", async () => {
      const h = harness();
      await h.readOnce(BASE);
      for (const minutes of [10, 40]) {
        h.wall.ms = 1_000_000 + minutes * 60_000;
        await h.readOnce("", 1);
        expect(h.reader.snapshot("gemini-4-neon")).toEqual(GEMINI_PEER);
      }
      h.wall.ms = 1_000_000 + 70 * 60_000;
      await h.readOnce("", 1);
      expect(h.reader.snapshot("gemini-4-neon")).toBeUndefined();
    });

    it("drops the table at once when the output has a shape the reader does not understand", async () => {
      const h = harness();
      await h.readOnce(BASE);
      h.wall.ms += USAGE_SUCCESS_SPACING_MS;
      await h.readOnce(output([geminiGroup()], { num_turns: 1 }));
      expect(h.reader.snapshot("gemini-4-neon")).toBeUndefined();
      expect(h.changes).toHaveLength(2);
      expect(h.failures).toEqual(["shape"]);
      h.wall.ms += USAGE_FAILURE_SPACING_MS - 1;
      expect(h.reader.read()).toBeUndefined();
    });

    it("reports a failure once until a read succeeds again", async () => {
      const h = harness();
      await h.readOnce("", 1);
      h.wall.ms += USAGE_FAILURE_SPACING_MS;
      await h.readOnce("", 1);
      expect(h.failures).toEqual(["exit"]);
      h.wall.ms += USAGE_FAILURE_SPACING_MS;
      await h.readOnce(BASE);
      h.wall.ms += USAGE_SUCCESS_SPACING_MS;
      await h.readOnce("", 1);
      expect(h.failures).toEqual(["exit", "exit"]);
    });

    it("never hands what the child printed to the failure callback", async () => {
      const seen: unknown[] = [];
      const h = harness({ onFailure: (...args) => seen.push(args) });
      await h.readOnce("account: someone@example.test", 1);
      expect(JSON.stringify(seen)).not.toContain("someone");
      expect(seen).toEqual([["exit"]]);
    });

    it("starts the next read from a throwing spawn, and a throwing callback does not stop the reader", async () => {
      let calls = 0;
      const h = harness({
        spawn: () => { calls += 1; throw new Error("EACCES"); },
        onChange: () => { throw new Error("host bug"); },
        onFailure: () => { throw new Error("host bug"); },
      });
      await h.reader.read();
      expect(calls).toBe(1);
      h.wall.ms += USAGE_FAILURE_SPACING_MS - 1;
      expect(h.reader.read()).toBeUndefined();
      h.wall.ms += 1;
      await h.reader.read();
      expect(calls).toBe(2);
    });
  });

  it("publishes a table even when the change callback throws", async () => {
    const h = harness({ onChange: () => { throw new Error("host bug"); } });
    await h.readOnce(BASE);
    expect(h.reader.snapshot("gemini-4-neon")).toEqual(GEMINI_PEER);
  });

  describe("limits", () => {
    it("ends a read after 20 seconds, TERMs then KILLs the child's group, and keeps the table", async () => {
      const h = harness();
      await h.readOnce(BASE);
      h.wall.ms += USAGE_SUCCESS_SPACING_MS;
      const running = h.reader.read()!;
      h.timers.advance(USAGE_TIMEOUT_MS - 1);
      expect(h.signals).toEqual([]);
      h.timers.advance(1);
      expect(h.signals).toEqual([{ target: h.children[1], destination: "process_group", signal: "SIGTERM" }]);
      h.timers.advance(1_000);
      expect(h.signals.map((s) => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
      await h.children[1]!.close(null);
      await running;
      expect(h.reader.snapshot("gemini-4-neon")).toEqual(GEMINI_PEER);
      expect(h.failures).toEqual(["timeout"]);
      expect(h.timers.pending).toBe(0);
    });

    it("does not send the KILL once the child has closed after the TERM", async () => {
      const h = harness();
      const running = h.reader.read()!;
      h.timers.advance(USAGE_TIMEOUT_MS);
      await h.children[0]!.close(null);
      await running;
      h.timers.advance(10_000);
      expect(h.signals.map((s) => s.signal)).toEqual(["SIGTERM"]);
    });

    it("gives up on a child that never closes after the KILL", async () => {
      const h = harness();
      const running = h.reader.read()!;
      h.timers.advance(USAGE_TIMEOUT_MS + 1_000 + 2_000);
      await running;
      expect(h.failures).toEqual(["timeout"]);
      h.wall.ms += USAGE_FAILURE_SPACING_MS;
      expect(h.reader.read()).toBeDefined();
    });

    it("accepts output of exactly 64 KiB and ends a read with more", async () => {
      const padded = (bytes: number): string => {
        const base = output([geminiGroup(), thirdPartyGroup()], { response: "" });
        return output([geminiGroup(), thirdPartyGroup()], { response: "x".repeat(bytes - base.length) });
      };
      expect(padded(USAGE_STDOUT_LIMIT_BYTES).length).toBe(USAGE_STDOUT_LIMIT_BYTES);
      const fits = harness();
      await fits.readOnce(padded(USAGE_STDOUT_LIMIT_BYTES));
      expect(fits.reader.snapshot("gemini-4-neon")).toEqual(GEMINI_PEER);

      const over = harness();
      await over.readOnce(BASE);
      over.wall.ms += USAGE_SUCCESS_SPACING_MS;
      const running = over.reader.read()!;
      await over.children[1]!.print(padded(USAGE_STDOUT_LIMIT_BYTES + 1));
      expect(over.signals.map((s) => s.signal)).toEqual(["SIGTERM"]);
      await over.children[1]!.close(null);
      await running;
      expect(over.reader.snapshot("gemini-4-neon")).toEqual(GEMINI_PEER);
      expect(over.failures).toEqual(["size"]);
    });
  });

  describe("retire", () => {
    it("stops a running child, waits for it, and starts nothing afterwards", async () => {
      const h = harness();
      const running = h.reader.read()!;
      const retired = h.reader.retire()!;
      expect(h.signals).toEqual([{ target: h.children[0], destination: "process_group", signal: "SIGTERM" }]);
      let waited = false;
      void retired.then(() => { waited = true; });
      await flush();
      expect(waited).toBe(false);
      await h.children[0]!.close(null);
      await retired;
      await running;
      expect(h.failures).toEqual([]);
      expect(h.changes).toEqual([]);
      h.wall.ms += USAGE_FAILURE_SPACING_MS;
      expect(h.reader.read()).toBeUndefined();
      expect(h.spawns).toHaveLength(1);
    });

    it("has nothing to wait for when no read is running", async () => {
      const h = harness();
      await h.readOnce(BASE);
      expect(h.reader.retire()).toBeUndefined();
      expect(h.reader.read()).toBeUndefined();
    });

    it("does not publish a table that arrives after it", async () => {
      const h = harness();
      const running = h.reader.read()!;
      await h.children[0]!.print(BASE);
      void h.reader.retire();
      await h.children[0]!.close(0);
      await running;
      expect(h.changes).toEqual([]);
      expect(h.reader.snapshot("gemini-4-neon")).toBeUndefined();
    });
  });
});
