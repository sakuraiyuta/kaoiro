import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

interface Weekly {
  utilization: number;
  resets_at: number;
}

function parseWeekly(bytes: Buffer): Weekly | "shape" | "none" {
  try {
    const json = JSON.parse(bytes.toString("utf8"));
    const week = json?.allowance?.weekly;
    if (json?.schemaVersion !== 1) return "shape";
    if (json.allowance === null || week === null) return "none";
    if (!week) return "shape";
    const { usedPercent, resetsAtMs } = week;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
        !Number.isSafeInteger(resetsAtMs) || resetsAtMs < 0) return "shape";
    return {
      utilization: usedPercent / 100,
      resets_at: Math.floor(resetsAtMs / 1000),
    };
  } catch {
    return "shape";
  }
}

export function signalGroup(pid: number | undefined, signal: NodeJS.Signals | 0) {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(process.platform === "win32" ? pid : -pid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class MuseRateLimitReader {
  #weekly: Weekly | undefined;
  #active: { stop: () => void; done: Promise<void> } | undefined;
  #unclearedGroup: number | undefined;
  #nextRead = 0;
  #retired = false;
  readonly #reported = new Set<string>();

  constructor(
    private readonly executable: string,
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly changed: () => void,
    private readonly deadlineMs = 20_000,
    private readonly diagnostic?: (line: string) => void,
  ) {}

  /** One line per outcome and process: the reader also runs after each turn. */
  #report(outcome: string) {
    if (this.#retired || this.#reported.has(outcome)) return;
    this.#reported.add(outcome);
    try { this.diagnostic?.(`muse: usage read ${outcome}`); } catch { /* Diagnostics only. */ }
  }

  get snapshot() {
    return this.#weekly && { seven_day: this.#weekly };
  }

  #publish(week: Weekly | undefined) {
    if (this.#retired ||
        (this.#weekly?.utilization === week?.utilization &&
         this.#weekly?.resets_at === week?.resets_at)) return;
    this.#weekly = week;
    this.changed();
  }

  read(): Promise<void> | undefined {
    if (this.#active) return this.#active.done;
    if (this.#retired) return;
    if (this.#unclearedGroup !== undefined) {
      if (signalGroup(this.#unclearedGroup, 0)) return;
      this.#unclearedGroup = undefined;
      this.#nextRead = Date.now() + 300_000;
    }
    if (Date.now() < this.#nextRead) return;
    const controller = new AbortController();
    const done = this.#probe(controller).then((success) => {
      this.#nextRead = Date.now() + (success ? 60_000 : 300_000);
    }).catch(() => {
      this.#nextRead = Date.now() + 300_000;
    }).finally(() => { this.#active = undefined; });
    this.#active = { stop: () => controller.abort(), done };
    return done;
  }

  async #probe(controller: AbortController): Promise<boolean> {
    const child = spawn(this.executable, ["usage", "--json"], {
      cwd: this.cwd,
      env: { ...this.env, MUSE_NO_AUTO_UPDATE: "1" },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const { signal } = controller;
    let why = "exit";
    const deadline = setTimeout(() => { why = "timeout"; controller.abort(); }, this.deadlineMs);
    let escalation: NodeJS.Timeout | undefined;
    let cleanupUntil = 0;
    const killGroup = () => {
      cleanupUntil = performance.now() + 2_000;
      signalGroup(child.pid, "SIGTERM");
      child.stdout.destroy();
      child.unref();
      escalation = setTimeout(() => signalGroup(child.pid, "SIGKILL"), 1_000);
    };
    signal.addEventListener("abort", killGroup, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (signal.aborted) return;
      size += chunk.length;
      if (size > 64 * 1024) {
        why = "oversize";
        controller.abort();
        this.#publish(undefined);
      } else {
        chunks.push(chunk);
      }
    });
    child.stdout.on("error", () => controller.abort());
    child.on("error", () => controller.abort());
    try {
      const code = await new Promise<number | null>((resolve) => {
        child.once("close", resolve);
      });
      if (signal.aborted) {
        while (signalGroup(child.pid, 0)) {
          if (performance.now() >= cleanupUntil) {
            this.#unclearedGroup = child.pid;
            break;
          }
          await delay(25, undefined, { ref: false });
        }
      }
      if (signal.aborted || code !== 0) {
        this.#report(`failed (${why})`);
        return false;
      }
      const parsed = parseWeekly(Buffer.concat(chunks));
      const week = typeof parsed === "string" ? undefined : parsed;
      this.#publish(week);
      if (parsed === "none") this.#report("returned no allowance");
      if (parsed === "shape") this.#report("failed (shape)");
      return week !== undefined;
    } finally {
      clearTimeout(deadline);
      clearTimeout(escalation);
      signal.removeEventListener("abort", killGroup);
    }
  }

  retire(): Promise<void> | undefined {
    this.#retired = true;
    this.#active?.stop();
    return this.#active?.done;
  }
}
