import { resolveStandardTurnWatchdogSettings } from "@kaoiro/wrapper-core";

export interface WatchdogSettings {
  inactivityMs: number;
  abortGraceMs: number;
}

export interface MuseSettings {
  watchdog: WatchdogSettings;
  /** Whether the ACP child is launched with `--trust-workspace`. Muse
   *  starts no MCP server, kaoiro's included, in an untrusted folder. False
   *  withholds only this flag: Muse's own saved trust still applies. */
  trustWorkspace: boolean;
}

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);

/** Only an unset variable takes the default. An unknown value, the empty
 *  string included, never trusts. */
function resolveTrustWorkspace(
  raw: string | undefined, warn: (message: string) => void,
): boolean {
  if (raw === undefined) return true;
  const value = raw.trim().toLowerCase();
  if (TRUTHY.has(value)) return true;
  if (!FALSY.has(value)) {
    warn("[kaoiro] KAOIRO_MUSE_TRUST_WORKSPACE has an unknown value and " +
      "counts as off; use 1/true/yes/on or 0/false/no/off\n");
  }
  return false;
}

export function resolveTurnWatchdogSettings(
  env: Readonly<Record<string, string | undefined>>,
  warn: (message: string) => void,
  config?: {
    turn_watchdog_inactivity_ms?: number;
    turn_watchdog_abort_grace_ms?: number;
  },
) {
  return resolveStandardTurnWatchdogSettings(env, warn, {
    inactivity: "KAOIRO_MUSE_TURN_WATCHDOG_INACTIVITY_MS",
    abortGrace: "KAOIRO_MUSE_TURN_WATCHDOG_ABORT_GRACE_MS",
  }, config);
}

export function readTurnWatchdogSettings(
  env: Readonly<Record<string, string | undefined>>,
  warn: (message: string) => void,
  config?: {
    turn_watchdog_inactivity_ms?: number;
    turn_watchdog_abort_grace_ms?: number;
  },
): WatchdogSettings {
  return resolveTurnWatchdogSettings(env, warn, config).settings;
}

/** The operator's Muse settings from the environment. */
export function resolveMuseSettings(
  env: Readonly<Record<string, string | undefined>>,
  warn: (message: string) => void,
  config?: {
    turn_watchdog_inactivity_ms?: number;
    turn_watchdog_abort_grace_ms?: number;
  },
): { settings: MuseSettings; watchdog: ReturnType<typeof resolveTurnWatchdogSettings> } {
  const watchdog = resolveTurnWatchdogSettings(env, warn, config);
  return {
    watchdog,
    settings: {
      watchdog: watchdog.settings,
      trustWorkspace: resolveTrustWorkspace(env.KAOIRO_MUSE_TRUST_WORKSPACE, warn),
    },
  };
}
