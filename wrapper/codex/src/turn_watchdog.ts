import {
  resolveConfigMs,
  type SettingSource,
  type TurnWatchdogSettings,
} from "@kaoiro/wrapper-core";

export { TurnWatchdog } from "@kaoiro/wrapper-core";
export type {
  TurnWatchdogOptions,
  TurnWatchdogSettings,
  TurnWatchdogWarning,
} from "@kaoiro/wrapper-core";

export const DEFAULT_TURN_WATCHDOG_INACTIVITY_MS = 30 * 60 * 1_000;
export const DEFAULT_TURN_WATCHDOG_ABORT_GRACE_MS = 60 * 1_000;
export const MIN_TURN_WATCHDOG_INACTIVITY_MS = 60 * 1_000;
export const MAX_TURN_WATCHDOG_DELAY_MS = 2_147_483_647;


/** The runner-relayed values (WrapperConfig fields), when present. */
export interface TurnWatchdogConfigValues {
  turn_watchdog_inactivity_ms?: number;
  turn_watchdog_model_wait_ms?: number;
  turn_watchdog_abort_grace_ms?: number;
}

export interface ResolvedTurnWatchdog {
  settings: TurnWatchdogSettings;
  modelWait: { value: number; source: SettingSource };
  sources: { inactivityMs: SettingSource; abortGraceMs: SettingSource };
}

/** Resolves each value as config field, then the default (issue #469).
 *  Returning the sources with the settings lets the startup line report
 *  exactly what the watchdog is given. */
export function resolveTurnWatchdogSettings(
  warn: (message: string) => void,
  config?: TurnWatchdogConfigValues,
): ResolvedTurnWatchdog {
  const inactivity = resolveConfigMs(
    config?.turn_watchdog_inactivity_ms,
    DEFAULT_TURN_WATCHDOG_INACTIVITY_MS,
  );
  const abortGrace = resolveConfigMs(
    config?.turn_watchdog_abort_grace_ms,
    DEFAULT_TURN_WATCHDOG_ABORT_GRACE_MS,
  );
  if (inactivity.value < DEFAULT_TURN_WATCHDOG_INACTIVITY_MS) {
    warn(
      `[kaoiro] turn_watchdog_inactivity_ms=${inactivity.value}ms is below ` +
        `the 30-minute default; choose the shorter inactivity value deliberately.\n`,
    );
  }
  const modelWait = resolveConfigMs(config?.turn_watchdog_model_wait_ms, 300_000);
  return {
    modelWait: {
      value: Math.min(modelWait.value, inactivity.value),
      source: modelWait.source,
    },
    settings: {
      inactivityMs: inactivity.value,
      abortGraceMs: abortGrace.value,
    },
    sources: {
      inactivityMs: inactivity.source,
      abortGraceMs: abortGrace.source,
    },
  };
}

export function readTurnWatchdogSettings(
  warn: (message: string) => void,
  config?: TurnWatchdogConfigValues,
): TurnWatchdogSettings {
  return resolveTurnWatchdogSettings(warn, config).settings;
}
