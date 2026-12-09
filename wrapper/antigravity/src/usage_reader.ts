import { spawn as nodeSpawn } from "node:child_process";
import {
  signalTarget,
  terminateWithGrace,
  type GraceTerminationHandle,
  type SignalTargetOperation,
  type TerminableProcess,
} from "./subtree_termination.js";

/** Reads `agy usage --json` in the background and maps its quota buckets onto
 *  the `five_hour` / `seven_day` windows of `ext.rate_limits`.
 *
 *  The mapping never borrows a bucket of another model family: a window is
 *  reported only when the model's own bucket is present, and an id the rules do
 *  not know empties its family (design: issue #1340, section 5.3). */

export type UsageWindowName = "five_hour" | "seven_day";
export interface UsageWindowValue {
  utilization: number;
  resets_at?: number;
}
export type UsageSnapshot = Partial<Record<UsageWindowName, UsageWindowValue>>;

type Family = "gemini" | "3p";

interface KnownBucket {
  family: Family;
  window: UsageWindowName;
  wire: string;
}

const KNOWN_BUCKETS: Readonly<Record<string, KnownBucket>> = {
  "gemini-5h": { family: "gemini", window: "five_hour", wire: "5h" },
  "gemini-weekly": { family: "gemini", window: "seven_day", wire: "weekly" },
  "3p-5h": { family: "3p", window: "five_hour", wire: "5h" },
  "3p-weekly": { family: "3p", window: "seven_day", wire: "weekly" },
};

interface Bucket {
  family: Family;
  window: UsageWindowName;
  value: UsageWindowValue;
}

/** Validated buckets by id, and the families an unknown id has emptied. */
export interface UsageTable {
  readonly buckets: ReadonlyMap<string, Bucket>;
  readonly emptied: ReadonlySet<Family>;
}

export const USAGE_TIMEOUT_MS = 20_000;
export const USAGE_SUCCESS_SPACING_MS = 10 * 60_000;
export const USAGE_FAILURE_SPACING_MS = 30 * 60_000;
/** A failed read keeps the last table only this long after the last success. */
export const USAGE_TABLE_MAX_AGE_MS = 60 * 60_000;
export const USAGE_STDOUT_LIMIT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 1_000;
/** Bounds how long a retired reader waits for a killed child to close. */
const CLOSE_WAIT_AFTER_KILL_MS = 2_000;

const RESET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBucket(raw: Record<string, unknown>, known: KnownBucket): Bucket | undefined {
  const { window, remaining_fraction: remaining, reset_time: resetTime } = raw;
  if (window !== known.wire) return undefined;
  if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) {
    return undefined;
  }
  let resetsAt: number | undefined;
  if (resetTime !== undefined) {
    if (typeof resetTime !== "string" || !RESET_TIME.test(resetTime)) return undefined;
    const ms = Date.parse(resetTime);
    if (!Number.isFinite(ms)) return undefined;
    resetsAt = Math.floor(ms / 1000);
  }
  const value: UsageWindowValue = { utilization: Math.min(1, Math.max(0, 1 - remaining)) };
  if (remaining < 1 && resetsAt !== undefined) value.resets_at = resetsAt;
  return { family: known.family, window: known.window, value };
}

/** Returns undefined when the output does not have the shape this reader
 *  understands; the caller then drops its table. */
export function parseUsageOutput(text: string): UsageTable | undefined {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(root) || root["status"] !== "SUCCESS" || root["num_turns"] !== 0) return undefined;
  const command = root["command"];
  if (!isRecord(command) || command["name"] !== "usage" || !isRecord(command["data"])) return undefined;
  const groups = command["data"]["groups"];
  if (!Array.isArray(groups)) return undefined;

  const counts = new Map<string, number>();
  const parsed = new Map<string, Bucket>();
  const emptied = new Set<Family>();
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group["buckets"])) return undefined;
    const families = new Set<Family>();
    let unknownId = false;
    for (const raw of group["buckets"] as unknown[]) {
      if (!isRecord(raw) || typeof raw["id"] !== "string") continue;
      const id = raw["id"];
      const known = Object.hasOwn(KNOWN_BUCKETS, id) ? KNOWN_BUCKETS[id] : undefined;
      if (known === undefined) {
        unknownId = true;
        continue;
      }
      families.add(known.family);
      counts.set(id, (counts.get(id) ?? 0) + 1);
      const bucket = parseBucket(raw, known);
      if (bucket !== undefined) parsed.set(id, bucket);
    }
    if (!unknownId) continue;
    // A group whose known ids all belong to one family empties that family; a
    // group with no known id, or with both, cannot be attributed, so it empties both.
    if (families.size === 1) for (const family of families) emptied.add(family);
    else {
      emptied.add("gemini");
      emptied.add("3p");
    }
  }
  for (const [id, count] of counts) if (count > 1) parsed.delete(id);
  return { buckets: parsed, emptied };
}

/** The family whose buckets a model draws from; undefined when the rules do
 *  not say (an Argon model, an account-default peer, an unknown prefix). */
export function usageFamilyOf(model: string | undefined): Family | undefined {
  if (model === undefined) return undefined;
  if (model.startsWith("claude-") || model.startsWith("gpt-")) return "3p";
  if (model.startsWith("gemini-") && !model.includes("argon")) return "gemini";
  return undefined;
}

export function selectUsage(table: UsageTable | undefined, model: string | undefined): UsageSnapshot | undefined {
  const family = usageFamilyOf(model);
  if (table === undefined || family === undefined || table.emptied.has(family)) return undefined;
  const snapshot: UsageSnapshot = {};
  for (const bucket of table.buckets.values()) {
    if (bucket.family === family) snapshot[bucket.window] = bucket.value;
  }
  return Object.keys(snapshot).length === 0 ? undefined : snapshot;
}

function tableKey(table: UsageTable | undefined): string {
  if (table === undefined) return "";
  return JSON.stringify([
    [...table.buckets].sort(([a], [b]) => (a < b ? -1 : 1)),
    [...table.emptied].sort(),
  ]);
}

export type UsageFailureReason = "timeout" | "exit" | "size" | "shape";

export interface UsageChild extends TerminableProcess {
  stdout: (NodeJS.ReadableStream & { destroy?: () => void }) | null;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
}

export type UsageSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => UsageChild;

export interface UsageReaderOptions {
  executable: string;
  cwd: string;
  childEnv: () => NodeJS.ProcessEnv;
  /** The table changed; the host re-publishes its status. */
  onChange: () => void;
  /** Once per change from not-failing to failing. Carries a reason word only,
   *  never anything the child printed. */
  onFailure?: (reason: UsageFailureReason) => void;
  /** Test-only seams. */
  spawn?: UsageSpawn;
  signalTarget?: SignalTargetOperation;
  nowMs?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

function defaultSpawn(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): UsageChild {
  return nodeSpawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    // Its own process group, so a group signal reaches anything it starts.
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export class UsageReader {
  readonly #options: UsageReaderOptions;
  #table: UsageTable | undefined;
  #readAtMs = 0;
  #nextAllowedMs = 0;
  #failing = false;
  #retired = false;
  #active: { stop: () => void; done: Promise<void> } | undefined;

  constructor(options: UsageReaderOptions) {
    this.#options = options;
  }

  #nowMs(): number {
    return (this.#options.nowMs ?? Date.now)();
  }

  /** The windows the model's own buckets give, from the last validated table. */
  snapshot(model: string | undefined): UsageSnapshot | undefined {
    return selectUsage(this.#table, model);
  }

  /** Starts a read unless one is running or the spacing has not passed. A read
   *  already running is joined. Never throws. */
  read(): Promise<void> | undefined {
    if (this.#active !== undefined) return this.#active.done;
    if (this.#retired || this.#nowMs() < this.#nextAllowedMs) return undefined;
    const stop = { run: () => {} };
    const done = this.#probe(stop).catch(() => {}).finally(() => {
      this.#active = undefined;
    });
    this.#active = { stop: () => stop.run(), done };
    return done;
  }

  /** Stops a running child and waits for it. No read starts afterwards. */
  retire(): Promise<void> | undefined {
    this.#retired = true;
    this.#active?.stop();
    return this.#active?.done;
  }

  async #probe(stop: { run: () => void }): Promise<void> {
    const { executable, cwd } = this.#options;
    const setTimer = this.#options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    const clearTimer = this.#options.clearTimer ?? ((timer) => clearTimeout(timer as never));
    let child: UsageChild;
    try {
      child = (this.#options.spawn ?? defaultSpawn)(executable, ["usage", "--json"], {
        cwd,
        env: this.#options.childEnv(),
      });
    } catch {
      this.#settleFailure("exit");
      return;
    }
    await new Promise<void>((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      let reason: UsageFailureReason | undefined;
      let grace: GraceTerminationHandle | undefined;
      let timers: unknown[] = [];

      const finish = () => {
        if (settled) return;
        settled = true;
        for (const timer of timers) clearTimer(timer);
        timers = [];
        // The child is gone (or given up on): never signal its pid again.
        grace?.cancel();
        child.stdout?.destroy?.();
        resolve();
      };
      const kill = (why: UsageFailureReason) => {
        if (reason !== undefined || settled) return;
        reason = why;
        grace = terminateWithGrace(child, {
          graceMs: KILL_GRACE_MS,
          setTimer,
          clearTimer,
          signalTarget: this.#options.signalTarget ?? signalTarget,
        });
        // A child that never closes after SIGKILL must not hold the host.
        timers.push(setTimer(() => {
          this.#settleFailure(why);
          finish();
        }, KILL_GRACE_MS + CLOSE_WAIT_AFTER_KILL_MS));
      };
      stop.run = () => kill("exit");
      timers.push(setTimer(() => kill("timeout"), USAGE_TIMEOUT_MS));

      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (reason !== undefined) return;
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        size += bytes.length;
        if (size > USAGE_STDOUT_LIMIT_BYTES) kill("size");
        else chunks.push(bytes);
      });
      child.stdout?.on("error", () => kill("exit"));
      child.once("error", () => {
        if (settled) return;
        this.#settleFailure(reason ?? "exit");
        finish();
      });
      child.once("close", (code) => {
        if (settled) return;
        if (reason !== undefined || code !== 0) this.#settleFailure(reason ?? "exit");
        else this.#settleOutput(Buffer.concat(chunks).toString("utf8"));
        finish();
      });
    });
  }

  #settleOutput(text: string): void {
    const table = parseUsageOutput(text);
    const now = this.#nowMs();
    this.#nextAllowedMs = now + (table === undefined ? USAGE_FAILURE_SPACING_MS : USAGE_SUCCESS_SPACING_MS);
    if (table === undefined) {
      this.#noteFailure("shape");
      this.#replaceTable(undefined);
      return;
    }
    this.#failing = false;
    this.#readAtMs = now;
    this.#replaceTable(table);
  }

  /** A failed read keeps the last table until it is too old. */
  #settleFailure(reason: UsageFailureReason): void {
    if (this.#retired) return;
    const now = this.#nowMs();
    this.#nextAllowedMs = now + USAGE_FAILURE_SPACING_MS;
    this.#noteFailure(reason);
    if (this.#table !== undefined && now - this.#readAtMs > USAGE_TABLE_MAX_AGE_MS) this.#replaceTable(undefined);
  }

  #noteFailure(reason: UsageFailureReason): void {
    if (this.#failing) return;
    this.#failing = true;
    try {
      this.#options.onFailure?.(reason);
    } catch {
      // A diagnostic must not change the read's outcome.
    }
  }

  #replaceTable(table: UsageTable | undefined): void {
    const changed = tableKey(this.#table) !== tableKey(table);
    this.#table = table;
    if (!changed) return;
    try {
      this.#options.onChange();
    } catch {
      // Publishing is the host's concern; the table is already replaced.
    }
  }
}
