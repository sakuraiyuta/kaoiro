import { HistoryReplayer, type HistoryReplayerOptions, type HydrationVerdict } from "./history_replay.js";
import { writeRedactedStderr } from "./redact.js";
import type { Envelope } from "./types.js";

export interface AsyncHistorySnapshot {
  logs: Envelope[];
  coverage: "full" | "tail" | "incomplete";
  reason?: string;
}
export type AsyncHistoryJob<S extends AsyncHistorySnapshot> = (read: () => Promise<S>) => Promise<void>;
export interface AsyncHistoryReplayOptions<S extends AsyncHistorySnapshot> extends Omit<HistoryReplayerOptions, "readTranscript"> {
  schedule: (job: AsyncHistoryJob<S>) => void;
  captureFence: () => () => boolean;
  limit: number;
  warningPrefix: string;
  onError: (error: unknown, warn: (reason: string) => void) => void;
}
type Request = { verdict: HydrationVerdict | null; current: () => boolean };

/** Asynchronous preparation stays outside the shared, synchronous replay cycle. */
export class AsyncHistoryReplay<S extends AsyncHistorySnapshot> {
  readonly #options: AsyncHistoryReplayOptions<S>;
  #ready = false;
  #closed = false;
  #latest: Request | undefined;
  #current: Request | undefined;
  #lastReplayId: string | undefined;
  #legacyHandled = false;
  #holding = false;
  #users: Envelope[] = [];

  constructor(options: AsyncHistoryReplayOptions<S>) {
    this.#options = options;
  }

  onVerdict(verdict: HydrationVerdict | null): void {
    if (this.#closed) return;
    this.#latest = { verdict, current: this.#options.captureFence() };
    if (this.#ready) this.#schedule(this.#latest);
  }

  markReady(): void {
    if (this.#closed || this.#ready) return;
    this.#ready = true;
    if (this.#latest) this.#schedule(this.#latest);
  }

  sendLiveLog(envelope: Envelope): void {
    if (this.#closed) return;
    if (this.#holding && envelope.type === "log" && envelope.payload.kind === "user") {
      this.#users.push(envelope);
      if (this.#users.length > this.#options.limit) this.#users.shift();
    } else this.#options.sendEnvelope(envelope);
  }

  close(): void {
    this.#closed = true;
    this.#current = undefined;
    this.#users = [];
  }

  #releaseUsers(): void {
    this.#holding = false;
    const users = this.#users;this.#users = [];
    for (const envelope of users) this.#options.sendEnvelope(envelope);
  }

  #schedule(request: Request): void {
    const verdict = request.verdict;
    if (verdict === null) {
      if (this.#legacyHandled) return;
      this.#legacyHandled = true;
      if (!this.#options.legacyResumeSessionId) return;
    } else {
      if (!verdict.replay_required) {
        this.#current = undefined;this.#releaseUsers();return;
      }
      if (!verdict.replay_id) { this.#warn("invalid_verdict");return; }
      if (verdict.replay_id === this.#lastReplayId) return;
      this.#lastReplayId = verdict.replay_id;
    }
    this.#current = request;
    this.#options.schedule(async read => {
      if (this.#closed || this.#current !== request || !request.current()) return;
      this.#holding = true;
      try {
        const snapshot = await read();
        if (this.#closed || this.#current !== request || !request.current()) return;
        if (snapshot.coverage === "incomplete") {
          this.#warn(snapshot.reason ?? "invalid_response");return;
        }
        // full and tail both finish the bounded display window, not an archive.
        const replay = new HistoryReplayer({ ...this.#options, readTranscript: () => snapshot.logs });
        replay.onVerdict(verdict);replay.markReady();
      } catch (error) {
        this.#options.onError(error, reason => this.#warn(reason));
      } finally {
        // A superseding read inherits user rows that its reset would otherwise erase.
        if (!this.#closed && this.#current === request && request.current()) this.#releaseUsers();
      }
    });
  }

  #warn(reason: string): void {
    const message = `${this.#options.warningPrefix} history_unavailable: ${reason}; retry requires a new hydration verdict`;
    if (this.#options.warn) this.#options.warn(message);
    else writeRedactedStderr(`${message}\n`);
  }
}
