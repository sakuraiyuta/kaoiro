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
  // Grok's own pair, Muse's pair and each variable alone, the other unset;
  // then everything at once.
  const pairs = (engine: string, inactivity: string, grace: string) => [
    { [`KAOIRO_${engine}_TURN_WATCHDOG_INACTIVITY_MS`]: inactivity,
      [`KAOIRO_${engine}_TURN_WATCHDOG_ABORT_GRACE_MS`]: grace },
    { [`KAOIRO_${engine}_TURN_WATCHDOG_INACTIVITY_MS`]: inactivity },
    { [`KAOIRO_${engine}_TURN_WATCHDOG_ABORT_GRACE_MS`]: grace },
  ];
  const cases = [
    ...pairs("GROK", "120000", "2000"), ...pairs("GROK", " ", "1e3"),
    ...pairs("MUSE", "120000", "2000"), ...pairs("MUSE", " ", "1e3"),
    { ...pairs("GROK", "120000", "2000")[0], ...pairs("MUSE", "60000", "1")[0] },
  ];
  for (const vars of cases) {
    vi.unstubAllEnvs();
    for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
    expect(resolveTurnWatchdogSettings(vi.fn()), JSON.stringify(vars)).toEqual({
      settings: { inactivityMs: 1_800_000, abortGraceMs: 3_000 },
      sources: { inactivityMs: "default", abortGraceMs: "default" },
    });
  }
});
