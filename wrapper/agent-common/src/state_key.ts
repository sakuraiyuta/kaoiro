import type { Envelope } from "./types.js";

/** Re-publish an otherwise identical state_change once this much time has
 *  elapsed since the previous publish, so server-side last_activity_at stays
 *  fresh during long single-state streaming stretches (issue #632). */
export const STATE_CHANGE_REFRESH_MS = 30_000;

/** JSON with the keys of every object sorted, so values that differ only in
 *  key order give the same string. Keys holding `undefined` are dropped.
 *  The input must be plain JSON data. `toJSON` is not called, so a `Date`,
 *  `Map` or `Set` compares as `{}` (its state is not in enumerable own
 *  fields), and a class instance compares by its enumerable own fields only. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Identity of a state_change envelope: everything but its timestamp. Two
 *  envelopes with the same key tell the server nothing new. */
export function stateChangeKey(envelope: Envelope): string {
  const { ts: _ts, ...rest } = envelope;
  return canonicalJson(rest);
}

/** Suppresses adjacent identical state_change envelopes within a refresh
 *  window while letting forced (one-shot) or stale envelopes through. */
export class StateChangeDedup {
  #lastKey: string | undefined;
  #lastPublishedMs: number | undefined;
  readonly #refreshMs: number;

  constructor(refreshMs = STATE_CHANGE_REFRESH_MS) {
    this.#refreshMs = refreshMs;
  }

  shouldPublish(envelope: Envelope, nowMs: number, force = false): boolean {
    const key = stateChangeKey(envelope);
    const stale =
      this.#lastPublishedMs !== undefined &&
      nowMs - this.#lastPublishedMs >= this.#refreshMs;
    if (!force && !stale && key === this.#lastKey) return false;
    this.#lastKey = key;
    this.#lastPublishedMs = nowMs;
    return true;
  }
}
