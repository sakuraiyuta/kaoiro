import { writeRedactedStderr } from "./redact.js";

/** A link without a join for this long is reported again. */
export const STILL_DISCONNECTED_MS = 60_000;
/** Interval of every later report. */
export const STILL_DISCONNECTED_REPEAT_MS = 600_000;

/** Writes when a link loses the server, stays without it, and joins again.
 *
 *  Phoenix retries silently, so a link that has stopped trying looks like an
 *  idle one. The count of finished attempts tells them apart: it keeps
 *  growing while Phoenix retries. */
export class ConnectionLog {
  #since: number | undefined;
  #code: number | undefined;
  #attempts = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ended = false;

  /** The socket closed: the end of a connection or of a failed attempt. */
  closed(code: number | undefined): void {
    if (this.#ended) return;
    this.#code = code;
    if (this.#since !== undefined) {
      this.#attempts += 1;
      return;
    }
    this.#since = performance.now();
    this.#attempts = 0;
    this.#write(`not connected to the server (close code ${this.#codeText()}); retrying`);
    this.#schedule(STILL_DISCONNECTED_MS);
  }

  /** The channel joined. An open socket alone cannot carry any traffic. */
  joined(): void {
    if (this.#since === undefined) return;
    this.#write(`joined the server after ${this.#seconds()} s without a connection`);
    this.#clear();
  }

  /** The link is over on purpose; nothing is reported after this. */
  end(reason?: string): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#clear();
    if (reason !== undefined) this.#write(reason);
  }

  #schedule(ms: number): void {
    this.#timer = setTimeout(() => {
      this.#write(
        `still not connected to the server after ${this.#seconds()} s ` +
          `(last close code ${this.#codeText()}, ${this.#attempts} finished attempts since)`,
      );
      this.#schedule(STILL_DISCONNECTED_REPEAT_MS);
    }, ms);
    this.#timer.unref?.();
  }

  #clear(): void {
    clearTimeout(this.#timer);
    this.#since = undefined;
  }

  #codeText(): string {
    return this.#code === undefined ? "unknown" : String(this.#code);
  }

  #seconds(): number {
    return Math.round((performance.now() - (this.#since ?? 0)) / 1_000);
  }

  #write(text: string): void {
    writeRedactedStderr(`[kaoiro] ${text}\n`);
  }
}
