// The standalone trial runs Antigravity in one fixed setting, Dn (issue
// #1753): danger-full-access, on-request and network on, which maps to agy's
// `default` mode without `--sandbox`. agy's inner sandbox cannot start in the
// trial container, so a narrower setting would name a protection that does
// not exist there. An explicit value other than Dn is refused, never
// rewritten; an omitted axis takes Dn only after the user accepted it in
// setup.
// Grok runs with the same values for the same reason (issue #1791). It has no
// separate acceptance to check: the trial's start stops when the setup record
// lacks a selected engine.
import { isStandaloneTrial } from "@kaoiro/agent-common";
import type { AntigravityCeiling } from "./permission_ceiling.js";

export const TRIAL_DN = {
  sandbox: "danger-full-access",
  approval: "on-request",
  networkAccess: true,
} as const;

/** The trial ceiling is Dn itself: a permissive `antigravity.max_*` does not
 *  widen it, and `local` is never offered. */
export const TRIAL_DN_CEILING: AntigravityCeiling = {
  max_sandbox: TRIAL_DN.sandbox,
  max_approval: TRIAL_DN.approval,
  max_network_access: TRIAL_DN.networkAccess,
};

/** The trial's start sets this to "1" only after its setup check found the
 *  user's versioned acceptance of Dn. The runner holds the trial lock for its
 *  whole life, so setup cannot change that record meanwhile. */
export const DN_CONSENT_ENV = "KAOIRO_TRIAL_ANTIGRAVITY_DN";

interface Axes {
  sandbox?: string | undefined;
  approval?: string | undefined;
  networkAccess?: boolean | undefined;
}

type SentAxes = { [K in keyof Axes]?: unknown };

export function trialDnApplies(engine: string, env = process.env): boolean {
  return engine === "antigravity" && isStandaloneTrial(env);
}

/** The axes a resume snapshot names as it arrived, or null when a snapshot
 *  is not an object. The sanitizer drops a value it does not know, which
 *  would then read as omitted and take Dn, so the trial checks the snapshot
 *  before that and refuses one it cannot read. */
export function snapshotAxes(snapshot: unknown): SentAxes | null {
  if (snapshot === undefined) return {};
  if (typeof snapshot !== "object" || snapshot === null ||
    Array.isArray(snapshot)) return null;
  const sent = snapshot as Record<string, unknown>;
  return {
    sandbox: sent.sandbox,
    approval: sent.approval,
    networkAccess: sent.network_access,
  };
}

/** Why Dn cannot be used, checked before any value is filled in: no recorded
 *  consent, an unreadable snapshot, or an explicit axis that is not Dn. */
export function trialDnRefusal(
  sources: Array<SentAxes | null>, env = process.env,
): string | null {
  if (env[DN_CONSENT_ENV] !== "1") {
    return "the trial's Antigravity setting was not accepted in setup; " +
      "repeat setup and accept it";
  }
  return axesRefusal("Antigravity", sources);
}

/** Whether the trial runs this engine only with the values of Dn. */
export function trialFixed(engine: string, env = process.env): boolean {
  return trialDnApplies(engine, env) ||
    (engine === "grok" && isStandaloneTrial(env));
}

/** Why the trial cannot start `engine` from these sources, or null. */
export function trialRefusal(
  engine: string, sources: Array<SentAxes | null>, env = process.env,
): string | null {
  if (!trialFixed(engine, env)) return null;
  return engine === "grok"
    ? axesRefusal("Grok", sources) : trialDnRefusal(sources, env);
}

function axesRefusal(
  name: string, sources: Array<SentAxes | null>,
): string | null {
  for (const source of sources) {
    if (source === null) return "the session's saved setting cannot be read";
    const { sandbox, approval, networkAccess } = source;
    for (const [axis, value, fixed] of [
      ["sandbox", sandbox, TRIAL_DN.sandbox],
      ["approval", approval, TRIAL_DN.approval],
      ["network_access", networkAccess, TRIAL_DN.networkAccess],
    ] as const) {
      if (value === undefined || value === fixed) continue;
      // A saved record can hold any JSON here, and converting an object to a
      // string can throw.
      const shown = typeof value === "object" && value !== null
        ? "(not a single value)" : String(value);
      return `${axis}=${shown} is not supported: the trial runs ` +
        `${name} only with sandbox=danger-full-access, ` +
        "approval=on-request and network access on; start it again " +
        "without this value";
    }
  }
  return null;
}

export function withTrialDn<T extends Axes>(parsed: T): T {
  return { ...parsed, ...TRIAL_DN };
}
