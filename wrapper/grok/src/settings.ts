import { resolveStandardTurnWatchdogSettings } from "@kaoiro/wrapper-core";

export interface WatchdogSettings {
  inactivityMs: number;
  abortGraceMs: number;
}
/** The config field, else the default; Grok reads no variable. */
export function resolveTurnWatchdogSettings(
  warn: (message: string) => void,
  config?: {
    turn_watchdog_inactivity_ms?: number;
    turn_watchdog_abort_grace_ms?: number;
  },
) {
  return resolveStandardTurnWatchdogSettings({}, warn, null, config);
}
export function readTurnWatchdogSettings(
  warn: (message: string) => void,
  config?: {
    turn_watchdog_inactivity_ms?: number;
    turn_watchdog_abort_grace_ms?: number;
  },
): WatchdogSettings {
  return resolveTurnWatchdogSettings(warn, config).settings;
}
