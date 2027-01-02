/** With no root live, how long the next input waits for the next hook. The
 *  hook came at most 185 ms after the old result on a loaded machine. */
const ARRIVAL_MS = 1_000;
/** The whole wait with no root live, however many hooks arrive meanwhile. */
const TOTAL_MS = 12_000;

/** Holds the next input back until the notification turns that the CLI is
 *  about to open have started (issue #2294). It only waits: it grants no reply
 *  right and decides nothing about a result. */
export class NotificationWait {
  /** Completed background tasks whose notification has not started: task to run. */
  readonly #pending = new Map<string, string>();
  /** Arrived hooks that still read the transcript, each with what it names. */
  readonly #reading = new Set<Map<string, string>>();
  #arrival: ReturnType<typeof setTimeout> | undefined;
  #total: ReturnType<typeof setTimeout> | undefined;
  constructor(readonly rootLive: () => boolean, readonly release: () => void) {}

  get waiting(): boolean { return this.#pending.size > 0; }

  completed(taskId: string, runId: string): void {
    this.#pending.set(taskId, runId);
    clearTimeout(this.#arrival); this.#arrival = undefined;
    this.sync();
  }

  /** Call the result once the root is admitted, never for an aborted hook. It
   *  drops only the runs that were pending when the hook arrived. */
  arrived(prompt: string, signal: AbortSignal): () => void {
    const named = new Map([...this.#pending].filter(([id]) => prompt.includes(`<task-id>${id}</task-id>`)));
    if (named.size === 0 || signal.aborted) return () => {};
    const abort = (): void => { this.#reading.delete(named); this.sync(); };
    signal.addEventListener("abort", abort, { once: true });
    this.#reading.add(named);
    this.sync();
    return () => {
      signal.removeEventListener("abort", abort);
      this.#reading.delete(named);
      for (const [id, run] of named) if (this.#pending.get(id) === run) this.#pending.delete(id);
      this.sync();
      this.release();
    };
  }

  clear(): void {
    this.#pending.clear(); this.#reading.clear();
    this.sync();
    this.release();
  }

  /** The only place that starts or stops the two clocks. */
  sync(): void {
    const open = this.waiting && !this.rootLive();
    if (!open) { clearTimeout(this.#total); this.#total = undefined; }
    else this.#total ??= setTimeout(() => this.clear(), TOTAL_MS);
    if (!open || this.#reading.size > 0) { clearTimeout(this.#arrival); this.#arrival = undefined; }
    else this.#arrival ??= setTimeout(() => this.clear(), ARRIVAL_MS);
  }
}
