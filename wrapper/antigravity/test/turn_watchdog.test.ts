import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TURN_WATCHDOG_ABORT_GRACE_MS,
  DEFAULT_TURN_WATCHDOG_INACTIVITY_MS,
  TurnWatchdog,
  readTurnWatchdogSettings,
  resolveTurnWatchdogSettings,
  type TurnWatchdogInterruptCause,
  type TurnWatchdogSettings,
  type TurnWatchdogWarning,
} from "../src/turn_watchdog.js";

const INACTIVITY_VARIABLE = "KAOIRO_ANTIGRAVITY_TURN_WATCHDOG_INACTIVITY_MS";
const GRACE_VARIABLE = "KAOIRO_ANTIGRAVITY_TURN_WATCHDOG_ABORT_GRACE_MS";
const TOOL_TIMEOUT_VARIABLE = "KAOIRO_ANTIGRAVITY_TOOL_TIMEOUT_MS";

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

  delayNext(ms: number): void {
    this.now += ms;
    const due = [...this.#timers.entries()]
      .sort((left, right) => left[1].at - right[1].at)[0];
    if (due === undefined || due[1].at > this.now) throw new Error("no due timer");
    this.#timers.delete(due[0]);
    due[1].callback();
  }

  advance(ms: number): void {
    const target = this.now + ms;
    while (true) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (due === undefined) break;
      this.#timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = target;
  }
}

describe("Antigravity TurnWatchdog", () => {
  it("treats its cancel as final: progress after an inactivity interrupt keeps the abort grace running (D19)", () => {
    const timers = new FakeTimers();
    const interrupts: string[] = [];
    const failStops: string[] = [];
    const watchdog = new TurnWatchdog({
      settings: { inactivityMs: 1_000, abortGraceMs: 60, toolTimeoutMs: 10_000 },
      onWarning: () => {},
      requestInterrupt: (token) => {
        interrupts.push(token);
        return true;
      },
      failStop: (token) => {
        failStops.push(token);
        return true;
      },
      failStopUnattributed: () => {
        throw new Error("unexpected unattributed fail-stop");
      },
      nowMs: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    });
    watchdog.start("turn-a");
    timers.advance(1_000);
    expect(interrupts).toEqual(["turn-a"]);
    timers.advance(30);
    watchdog.progress("turn-a");
    watchdog.toolStart("turn-a", 1, "run_command");
    timers.advance(29);
    expect(failStops).toEqual([]);
    timers.advance(1);
    expect(failStops).toEqual(["turn-a"]);
    expect(interrupts).toEqual(["turn-a"]);
  });

  it("resets on agy stream progress, then requests interrupt and exact fail-stop", () => {
    const timers = new FakeTimers();
    const warnings: TurnWatchdogWarning[] = [];
    const interrupts: string[] = [];
    const failStops: string[] = [];
    const watchdog = new TurnWatchdog({
      settings: { inactivityMs: 1_000, abortGraceMs: 60, toolTimeoutMs: 10_000 },
      onWarning: (warning) => warnings.push(warning),
      requestInterrupt: (token) => {
        interrupts.push(token);
        return true;
      },
      failStop: (token) => {
        failStops.push(token);
        return true;
      },
      failStopUnattributed: () => {
        throw new Error("unexpected unattributed fail-stop");
      },
      nowMs: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    });

    watchdog.start("turn-a");
    timers.advance(999);
    watchdog.progress("turn-a");
    timers.advance(1_000);
    expect(interrupts).toEqual(["turn-a"]);
    timers.advance(60);

    expect(failStops).toEqual(["turn-a"]);
    expect(warnings).toContainEqual({
      kind: "inactivity_timeout",
      turnToken: "turn-a",
      idleMs: 1_000,
      inactivityMs: 1_000,
    });
    expect(warnings).toContainEqual({
      kind: "abort_grace_expired",
      turnToken: "turn-a",
      abortGraceMs: 60,
    });
  });

  it("uses Antigravity-local settings and validates a short operational override", () => {
    const warnings: string[] = [];
    expect(readTurnWatchdogSettings((message) => warnings.push(message))).toEqual({
      inactivityMs: DEFAULT_TURN_WATCHDOG_INACTIVITY_MS,
      abortGraceMs: DEFAULT_TURN_WATCHDOG_ABORT_GRACE_MS,
      toolTimeoutMs: null,
    });
    expect(readTurnWatchdogSettings((message) => warnings.push(message), {
      turn_watchdog_inactivity_ms: 60_000,
      turn_watchdog_abort_grace_ms: 1,
      antigravity_tool_timeout_ms: 1_000,
    })).toEqual({
      inactivityMs: 60_000,
      abortGraceMs: 1,
      toolTimeoutMs: 1_000,
    });
    expect(warnings).toHaveLength(1);
  });

  function toolHarness(settings: TurnWatchdogSettings = { inactivityMs: 1_000, abortGraceMs: 60, toolTimeoutMs: 10_000 }) {
    const timers = new FakeTimers();
    const warnings: TurnWatchdogWarning[] = [];
    const interrupts: Array<{ token: string; cause: TurnWatchdogInterruptCause }> = [];
    const failStops: string[] = [];
    const watchdog = new TurnWatchdog({
      settings,
      onWarning: (warning) => warnings.push(warning),
      requestInterrupt: (token, cause) => {
        interrupts.push({ token, cause });
        return true;
      },
      failStop: (token) => {
        failStops.push(token);
        return true;
      },
      failStopUnattributed: () => {
        throw new Error("unexpected unattributed fail-stop");
      },
      nowMs: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    });
    return { timers, warnings, interrupts, failStops, watchdog };
  }

  it("bounds an ACTIVE tool by an absolute deadline that stream progress does not extend (issue #350)", () => {
    const { timers, warnings, interrupts, failStops, watchdog } = toolHarness();
    watchdog.start("turn-a");
    timers.advance(500);
    watchdog.toolStart("turn-a", 3, "run_command");
    // Output keeps arriving well inside the inactivity window the whole time.
    for (let elapsed = 0; elapsed < 9_600; elapsed += 400) {
      timers.advance(400);
      watchdog.progress("turn-a");
      expect(interrupts).toEqual([]);
    }
    timers.advance(400);
    expect(interrupts).toEqual([{
      token: "turn-a",
      cause: { kind: "tool_timeout", stepIndex: 3, toolName: "run_command", elapsedMs: 10_000, toolTimeoutMs: 10_000 },
    }]);
    expect(warnings).toContainEqual({
      kind: "tool_timeout", turnToken: "turn-a", stepIndex: 3, toolName: "run_command", elapsedMs: 10_000, toolTimeoutMs: 10_000,
    });
    // agy printing after its SIGTERM does not reopen monitoring.
    timers.advance(30);
    watchdog.progress("turn-a");
    timers.advance(30);
    expect(failStops).toEqual(["turn-a"]);
    expect(interrupts).toHaveLength(1);
  });

  it.each([1_800_000, 600_000])("uses the configured deadline %s", (deadline) => {
    const settings = resolveTurnWatchdogSettings(() => {}, { antigravity_tool_timeout_ms: deadline }).settings;
    const { timers, interrupts, watchdog } = toolHarness(settings);
    watchdog.start("turn-a");
    watchdog.toolStart("turn-a", 1, "run_command");
    timers.advance(deadline - 1);
    watchdog.progress("turn-a");
    expect(interrupts).toEqual([]);
    timers.advance(1);
    expect(interrupts).toEqual([{ token: "turn-a", cause: {
      kind: "tool_timeout", stepIndex: 1, toolName: "run_command",
      elapsedMs: deadline, toolTimeoutMs: deadline,
    } }]);
  });

  it("applies no deadline to a tool by default while progress arrives, and keeps the inactivity bound", () => {
    const { timers, interrupts, watchdog } = toolHarness(resolveTurnWatchdogSettings(() => {}).settings);
    watchdog.start("turn-a");
    watchdog.toolStart("turn-a", 1, "run_command");
    for (let step = 0; step < 4; step += 1) {
      timers.advance(1_799_999);
      watchdog.progress("turn-a");
    }
    timers.advance(1_799_999);
    expect(interrupts).toEqual([]);
    timers.advance(1);
    expect(interrupts).toEqual([{ token: "turn-a", cause: { kind: "inactivity", idleMs: 1_800_000 } }]);
  });

  it("keeps the abort grace running without a tool deadline, whatever arrives after the cancel", () => {
    const { timers, interrupts, failStops, watchdog } = toolHarness({
      inactivityMs: 1_000, abortGraceMs: 60, toolTimeoutMs: null,
    });
    watchdog.start("turn-a");
    watchdog.toolStart("turn-a", 1, "run_command");
    timers.advance(1_000);
    expect(interrupts).toHaveLength(1);
    timers.advance(30);
    watchdog.progress("turn-a");
    watchdog.toolStart("turn-a", 2, "view_file");
    watchdog.toolEnd("turn-a", 1);
    timers.advance(29);
    expect(failStops).toEqual([]);
    timers.advance(1);
    expect(failStops).toEqual(["turn-a"]);
    timers.advance(10_000);
    expect(failStops).toEqual(["turn-a"]);
    expect(interrupts).toHaveLength(1);
  });

  it("selects inactivity when progress precedes a silent tool start", () => {
    const settings = resolveTurnWatchdogSettings(() => {}).settings;
    const { timers, interrupts, watchdog } = toolHarness(settings);
    watchdog.start("turn-a");
    watchdog.progress("turn-a");
    timers.advance(1);
    watchdog.toolStart("turn-a", 1, "run_command");
    timers.advance(1_799_998);
    expect(interrupts).toEqual([]);
    timers.advance(1);
    expect(interrupts).toEqual([{ token: "turn-a", cause: {
      kind: "inactivity", idleMs: 1_800_000,
    } }]);
  });

  it("selects the tool deadline when both deadlines have elapsed", () => {
    const settings = resolveTurnWatchdogSettings(() => {}, { antigravity_tool_timeout_ms: 1_800_000 }).settings;
    const { timers, interrupts, watchdog } = toolHarness(settings);
    watchdog.start("turn-a");
    watchdog.progress("turn-a");
    timers.advance(1);
    watchdog.toolStart("turn-a", 1, "run_command");
    timers.delayNext(1_800_000);
    expect(interrupts[0]?.cause.kind).toBe("tool_timeout");
  });

  it("releases a tool on DONE before its deadline and keeps the inactivity bound", () => {
    const { timers, interrupts, watchdog } = toolHarness({ inactivityMs: 100_000, abortGraceMs: 60, toolTimeoutMs: 10_000 });
    watchdog.start("turn-a");
    watchdog.toolStart("turn-a", 3, "run_command");
    // A repeated ACTIVE keeps the original start.
    timers.advance(4_000);
    watchdog.toolStart("turn-a", 3, "run_command");
    timers.advance(5_000);
    watchdog.progress("turn-a");
    watchdog.toolEnd("turn-a", 3);
    timers.advance(2_000);
    expect(interrupts).toEqual([]);
    timers.advance(100_000);
    expect(interrupts).toEqual([{ token: "turn-a", cause: { kind: "inactivity", idleMs: 100_000 } }]);
  });

  it("keys the deadline on the oldest ACTIVE step and clears tracking at turn end", () => {
    const { timers, interrupts, watchdog } = toolHarness({ inactivityMs: 100_000, abortGraceMs: 60, toolTimeoutMs: 10_000 });
    watchdog.start("turn-a");
    watchdog.toolStart("turn-a", 3, "run_command");
    timers.advance(500);
    watchdog.toolStart("turn-a", 4, "view_file");
    watchdog.progress("turn-a");
    watchdog.toolEnd("turn-a", 4);
    watchdog.end("turn-a");
    timers.advance(20_000);
    expect(interrupts).toEqual([]);
    watchdog.start("turn-b");
    watchdog.toolStart("turn-b", 1, "run_command");
    timers.advance(500);
    watchdog.toolStart("turn-b", 2, "view_file");
    timers.advance(9_500);
    expect(interrupts.map((entry) => [entry.token, entry.cause.kind, (entry.cause as { stepIndex?: number }).stepIndex]))
      .toEqual([["turn-b", "tool_timeout", 1]]);
  });
});

describe("resolveTurnWatchdogSettings (issue #469, #1483)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("selects the config field, then the default, with sources", () => {
    const quiet = () => {};
    expect(resolveTurnWatchdogSettings(quiet)).toMatchObject({
      settings: { inactivityMs: 1_800_000, abortGraceMs: 60_000 },
      sources: { inactivityMs: "default", abortGraceMs: "default" },
    });
    expect(resolveTurnWatchdogSettings(quiet, { turn_watchdog_inactivity_ms: 7_200_000 })).toMatchObject({
      settings: { inactivityMs: 7_200_000, abortGraceMs: 60_000 },
      sources: { inactivityMs: "config", abortGraceMs: "default" },
    });
  });

  it("names the config key when a config value is below the default", () => {
    const warnings: string[] = [];
    resolveTurnWatchdogSettings((m) => warnings.push(m), {
      turn_watchdog_inactivity_ms: 90_000,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("turn_watchdog_inactivity_ms=90000ms is below");
    expect(warnings[0]).not.toContain("KAOIRO_");
  });

  it("readTurnWatchdogSettings keeps its settings-only result", () => {
    expect(
      readTurnWatchdogSettings(() => {}, { turn_watchdog_abort_grace_ms: 9000 }),
    ).toMatchObject({ inactivityMs: 1_800_000, abortGraceMs: 9000 });
  });

  it("does not read the retired variables, even when they are set or invalid", () => {
    for (const [inactivity, grace, tool] of [["3600000", "5000", "5000"], [" ", "1e3", "999"]]) {
      vi.stubEnv(INACTIVITY_VARIABLE, inactivity);
      vi.stubEnv(GRACE_VARIABLE, grace);
      vi.stubEnv(TOOL_TIMEOUT_VARIABLE, tool);
      expect(resolveTurnWatchdogSettings(() => {})).toMatchObject({
        settings: {
          inactivityMs: 1_800_000,
          abortGraceMs: 60_000,
          toolTimeoutMs: null,
        },
        sources: { inactivityMs: "default", abortGraceMs: "default", toolTimeoutMs: "default" },
      });
    }
  });
});
