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
  holdFromVerdict?: boolean;
  completeWithoutReset?: boolean;
  /** Rows shown live whose input has not started. Each reset repeats them. */
  pendingUsers?: () => Envelope[];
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
    if (verdict === null ? this.#legacyHandled :
        !!verdict.replay_id && verdict.replay_id === this.#lastReplayId) return;
    this.#latest = { verdict, current: this.#options.captureFence() };
    if (this.#options.holdFromVerdict &&
        (verdict === null ? !!this.#options.legacyResumeSessionId :
          verdict.replay_required && !!verdict.replay_id)) this.#holding = true;
    if (this.#ready) this.#schedule(this.#latest);
  }

  markReady(): void {
    if (this.#closed || this.#ready) return;
    this.#ready = true;
    if (this.#latest) this.#schedule(this.#latest);
  }

  sendLiveLog(envelope: Envelope): void {
    // A caller that holds from the verdict routes every live envelope through
    // here, and its host still publishes after replay has stopped.
    if (this.#closed && !this.#options.holdFromVerdict) return;
    if (this.#holding && envelope.type === "log" && envelope.payload.kind === "user") {
      this.#users.push(envelope);
      if (this.#users.length > this.#options.limit) this.#users.shift();
    } else this.#options.sendEnvelope(envelope);
  }

  close(): void {
    if (this.#options.holdFromVerdict) this.#releaseUsers();
    this.#closed = true;
    this.#current = undefined;
    this.#users = [];
  }

  #releaseUsers(after?: number): void {
    this.#holding = false;
    const users = this.#users;this.#users = [];
    for (const envelope of users) {
      if (after !== undefined) {
        after = Math.max(after + 1, Date.parse(envelope.ts) || 0);
        this.#options.sendEnvelope({ ...envelope, ts: new Date(after).toISOString() });
      } else this.#options.sendEnvelope(envelope);
    }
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
      if (this.#closed || this.#current !== request) return;
      if (!request.current()) {
        if (this.#options.holdFromVerdict) this.#releaseUsers();
        return;
      }
      this.#holding = true;
      let lastHistoryTime: number | undefined;
      try {
        const snapshot = await read();
        if (this.#closed || this.#current !== request || !request.current()) return;
        if (snapshot.coverage === "incomplete") {
          if (this.#options.completeWithoutReset && verdict?.replay_id) {
            this.#options.sendHistoryReplayComplete(verdict.replay_id);
          }
          this.#warn(snapshot.reason ?? "invalid_response");return;
        }
        if (this.#options.completeWithoutReset && snapshot.logs.length === 0) {
          if (verdict?.replay_id) this.#options.sendHistoryReplayComplete(verdict.replay_id);
          return;
        }
        // full and tail both finish the bounded display window, not an archive.
        const pending = this.#options.pendingUsers?.() ?? [];
        this.#users = this.#users.filter(user => !pending.includes(user));
        // The server orders history by time, so an added row must not look older.
        let after = Math.max(0, ...snapshot.logs.map(e => Date.parse(e.ts) || 0));
        const rows = [...snapshot.logs, ...pending.map(e => ({ ...e,
          ts: new Date(after = Math.max(after + 1, Date.parse(e.ts) || 0)).toISOString() }))];
        const replay = new HistoryReplayer({ ...this.#options, readTranscript: () => rows,
          // Without a session the replayer would skip the pending rows too.
          ...(pending.length > 0 ? { sessionId: () => "" } : {}) });
        replay.onVerdict(verdict);replay.markReady();
        if (this.#options.holdFromVerdict) {
          lastHistoryTime = Math.max(Date.now(), ...snapshot.logs.map(e => Date.parse(e.ts) || 0));
        }
      } catch (error) {
        if (this.#options.completeWithoutReset && verdict?.replay_id &&
            !this.#closed && this.#current === request && request.current()) {
          this.#options.sendHistoryReplayComplete(verdict.replay_id);
        }
        this.#options.onError(error, reason => this.#warn(reason));
      } finally {
        // A superseding read inherits user rows that its reset would otherwise erase.
        if (!this.#closed && this.#current === request &&
            (request.current() || this.#options.holdFromVerdict)) this.#releaseUsers(lastHistoryTime);
      }
    });
  }

  #warn(reason: string): void {
    const message = `${this.#options.warningPrefix} history_unavailable: ${reason}; retry requires a new hydration verdict`;
    if (this.#options.warn) this.#options.warn(message);
    else writeRedactedStderr(`${message}\n`);
  }
}
