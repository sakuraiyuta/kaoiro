import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { readTurnWatchdogSettings,
  resolveTurnWatchdogSettings } from "../src/settings.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("retains the sources of effective watchdog settings", () => {
  const warn = vi.fn();
  expect(resolveTurnWatchdogSettings(warn, {
    turn_watchdog_inactivity_ms: 120_000,
    turn_watchdog_abort_grace_ms: 2_000,
  })).toEqual({
    settings: { inactivityMs: 120_000, abortGraceMs: 2_000 },
    sources: { inactivityMs: "config", abortGraceMs: "config" },
  });
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(
    "[kaoiro] turn_watchdog_inactivity_ms=120000ms is below " +
    "the 30-minute default; choose the shorter inactivity value deliberately.\n",
  );
  warn.mockClear();
  expect(resolveTurnWatchdogSettings(warn, {
    turn_watchdog_inactivity_ms: 1_800_000,
  })).toEqual({
    settings: { inactivityMs: 1_800_000, abortGraceMs: 3_000 },
    sources: { inactivityMs: "config", abortGraceMs: "default" },
  });
  expect(warn).not.toHaveBeenCalled();
  expect(resolveTurnWatchdogSettings(warn, {
    turn_watchdog_abort_grace_ms: 7,
  })).toEqual({
    settings: { inactivityMs: 1_800_000, abortGraceMs: 7 },
    sources: { inactivityMs: "default", abortGraceMs: "config" },
  });
  expect(resolveTurnWatchdogSettings(warn).sources)
    .toEqual({ inactivityMs: "default", abortGraceMs: "default" });
  expect(readTurnWatchdogSettings(warn, { turn_watchdog_inactivity_ms: 120_000 }).inactivityMs)
    .toBe(120_000);
  expect(warn).toHaveBeenCalledOnce();
});

it("does not read the retired Grok variables or Muse's, even when they are set or invalid", () => {
  const names = (engine: string) => [
    `KAOIRO_${engine}_TURN_WATCHDOG_INACTIVITY_MS`,
    `KAOIRO_${engine}_TURN_WATCHDOG_ABORT_GRACE_MS`,
  ];
  // Each row sets one namespace's pair and removes the other's, so a value
  // inherited from the parent process cannot fill the omitted pair.
  for (const [set, cleared, values] of [
    ["GROK", "MUSE", ["120000", "2000"]],
    ["GROK", "MUSE", [" ", "1e3"]],
    ["MUSE", "GROK", ["60000", "1"]],
  ] as const) {
    for (const name of names(cleared)) vi.stubEnv(name, undefined);
    names(set).forEach((name, index) => vi.stubEnv(name, values[index]));
    expect(resolveTurnWatchdogSettings(vi.fn()), `${set} ${values.join(",")}`).toEqual({
      settings: { inactivityMs: 1_800_000, abortGraceMs: 3_000 },
      sources: { inactivityMs: "default", abortGraceMs: "default" },
    });
  }
});
