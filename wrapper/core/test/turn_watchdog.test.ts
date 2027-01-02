import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { TurnWatchdog } from "../src/turn_watchdog.js";

afterEach(() => vi.useRealTimers());

function watchdogFixture(hasOpenWait?: (token: string) => boolean) {
  vi.useFakeTimers({ now: 0 });
  const interrupt = vi.fn((_token: string) => true);
  const failStop = vi.fn((_token: string) => true);
  const watchdog = new TurnWatchdog({
    settings: { inactivityMs: 100, abortGraceMs: 20 },
    nowMs: () => Date.now(),
    onWarning: () => {},
    requestInterrupt: interrupt,
    failStop,
    failStopUnattributed: () => {},
    ...(hasOpenWait === undefined ? {} : { hasOpenWait }),
  });
  watchdog.start("active");
  return { watchdog, interrupt, failStop };
}

it("retains the general inactivity and grace without a per-turn limit", () => {
  const { watchdog, interrupt, failStop } = watchdogFixture();
  vi.advanceTimersByTime(90);
  watchdog.progress("active");
  vi.advanceTimersByTime(99);
  expect(interrupt).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(interrupt.mock.calls).toEqual([["active"]]);
  vi.advanceTimersByTime(19);
  expect(failStop).not.toHaveBeenCalled();
  watchdog.end("active");
  vi.advanceTimersByTime(1);
  expect(failStop).not.toHaveBeenCalled();
});

it("widens from the last progress and leaves an issued interrupt's grace", () => {
  const { watchdog, interrupt, failStop } = watchdogFixture();
  watchdog.setInactivityLimit("active", 50, true);
  vi.advanceTimersByTime(40);
  watchdog.setInactivityLimit("active", 100, false);
  watchdog.setInactivityLimit("retired", 50, false);
  vi.advanceTimersByTime(59);
  expect(interrupt).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(interrupt.mock.calls).toEqual([["active"]]);
  watchdog.setInactivityLimit("active", 50, true);
  vi.advanceTimersByTime(20);
  expect(failStop.mock.calls).toEqual([["active"]]);
});

it("asks about an open wait at the limit and counts anew after its end", () => {
  let open = true;
  const asked = vi.fn((_token: string) => open);
  const { watchdog, interrupt } = watchdogFixture(asked);
  vi.advanceTimersByTime(99);
  expect(asked).not.toHaveBeenCalled();
  vi.advanceTimersByTime(951);
  expect(asked.mock.calls).toEqual(Array(10).fill(["active"]));
  open = false;
  watchdog.waitEnded("active");
  vi.advanceTimersByTime(50);
  watchdog.waitEnded("retired");
  vi.advanceTimersByTime(49);
  expect(interrupt).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(interrupt.mock.calls).toEqual([["active"]]);
});

it("does not let a wait, open or ended, touch the grace", () => {
  let open = false;
  const { watchdog, interrupt, failStop } = watchdogFixture(() => open);
  vi.advanceTimersByTime(100);
  expect(interrupt).toHaveBeenCalledTimes(1);
  open = true;
  vi.advanceTimersByTime(19);
  watchdog.waitEnded("active");
  expect(failStop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(failStop.mock.calls).toEqual([["active"]]);
  watchdog.waitEnded("active");
  expect(vi.getTimerCount()).toBe(0);
});
