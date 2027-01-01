import { msg } from "./i18n/index.svelte";

const MINUTE = 60;
const HOUR = 60 * 60;
const DAY = 24 * 60 * 60;

/** ISO ts → "N seconds/minutes/hours/days ago" or "just now", worded by the
 *  current locale. Future or missing ts falls back to a stable dash so the
 *  layout does not shift as the clock ticks. */
export function formatRelative(ts: string, now: number): string {
  if (!ts) return "—";
  const parsed = Date.parse(ts);
  if (Number.isNaN(parsed)) return "—";
  const deltaSec = Math.floor((now - parsed) / 1000);
  if (deltaSec < 0) return "—";
  const t = msg().time;
  if (deltaSec < 5) return t.justNow;
  if (deltaSec < MINUTE) return t.secondsAgo({ n: deltaSec });
  if (deltaSec < HOUR) return t.minutesAgo({ n: Math.floor(deltaSec / MINUTE) });
  if (deltaSec < DAY) return t.hoursAgo({ n: Math.floor(deltaSec / HOUR) });
  return t.daysAgo({ n: Math.floor(deltaSec / DAY) });
}
