import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";

export type NativeRow = Record<string, unknown>;
export interface NativeAnchor {
  readonly uuid: string;
  readonly promptId: string;
  readonly digest: string;
  readonly row: NativeRow;
}
export class NativeEvidenceError extends Error {}
const digest = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");
const CHUNK = 1 << 20;

/** Where an opener row lies in the committed bytes. */
interface Opener { uuid: string; digest: string; offset: number; length: number; count: number }

/** Reads exactly `size` bytes. One read may return fewer without being at the end. */
async function readFully(handle: FileHandle, position: number, size: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(size);
  for (let filled = 0; filled < size;) {
    const { bytesRead } = await handle.read(bytes, filled, size - filled, position + filled);
    if (bytesRead === 0) throw Error("truncated");
    filled += bytesRead;
  }
  return bytes;
}

/** One live file epoch. A failed epoch is never repaired by later good bytes.
 *  Every read hashes the whole committed prefix again and adds only newly
 *  completed rows to the index: an unchanged prefix gives the same rows.
 *  Before it returns an opener, capture rereads that row, verifies its hash
 *  and parses it again. */
export class NativeTranscriptReader {
  readonly path: string;
  readonly sessionId: string;
  #identity?: string;
  #length = 0;
  #hash = digest("");
  #failed = false;
  #serial: Promise<unknown> = Promise.resolve();
  readonly #openers = new Map<string, Opener>();
  readonly #uuids = new Set<string>();
  readonly #repeated = new Set<string>();
  constructor(path: string, sessionId: string) { this.path = path; this.sessionId = sessionId; }
  get failed(): boolean { return this.#failed; }
  invalidate(): void { this.#failed = true; }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.#serial.then(operation);
    this.#serial = pending.catch(() => {});
    return pending;
  }

  #index(line: Buffer, offset: number): void {
    const row: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line));
    if (!row || typeof row !== "object" || Array.isArray(row)) throw Error("invalid row");
    const { type, uuid, promptId, sessionId, isSidechain, turnPosition } = row as NativeRow;
    if (typeof uuid === "string") (this.#uuids.has(uuid) ? this.#repeated : this.#uuids).add(uuid);
    if (type !== "user" || sessionId !== this.sessionId || typeof promptId !== "string" || isSidechain !== false ||
        (turnPosition as { promptIndex?: unknown } | undefined)?.promptIndex !== 0) return;
    const known = this.#openers.get(promptId);
    if (known) known.count++;
    else this.#openers.set(promptId, { uuid: typeof uuid === "string" ? uuid : "", digest: digest(line), offset, length: line.length, count: 1 });
  }

  /** Checks the epoch, takes in the complete new rows, then runs `use` on the same open file. */
  async #read<T>(use: (handle: FileHandle) => Promise<T> | T): Promise<T | undefined> {
    if (this.#failed) throw new NativeEvidenceError("native transcript epoch invalid");
    try {
      const handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await handle.stat();
        if (!before.isFile()) throw Error("not regular");
        const identity = `${before.dev}:${before.ino}`;
        if (this.#identity !== undefined && this.#identity !== identity) throw Error("replaced");
        const hash = createHash("sha256"), committed = this.#length;
        let position = 0, length = committed, rest: Buffer[] = [];
        const next = async (end: number): Promise<Buffer> => {
          const bytes = await readFully(handle, position, Math.min(CHUNK, end - position));
          position += bytes.length;
          return bytes;
        };
        while (position < committed) hash.update(await next(committed));
        if (hash.copy().digest("hex") !== this.#hash) throw Error("committed prefix changed");
        while (position < before.size) {
          const bytes = await next(before.size);
          let start = 0;
          for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
            rest.push(bytes.subarray(start, end));
            const line = rest.length === 1 ? rest[0]! : Buffer.concat(rest);
            rest = []; start = end + 1;
            this.#index(line, length);
            hash.update(line).update("\n");
            length += line.length + 1;
          }
          if (start < bytes.length) rest.push(bytes.subarray(start));
        }
        const result = await use(handle);
        const after = await stat(this.path);
        if (!after.isFile() || `${after.dev}:${after.ino}` !== identity) throw Error("path changed");
        this.#identity = identity;
        this.#length = length;
        this.#hash = hash.digest("hex");
        return result;
      } finally { await handle.close(); }
    } catch (error) {
      if (this.#identity === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") {
        // Nothing is committed yet, so the rows of a file that went away again do not count.
        this.#openers.clear(); this.#uuids.clear(); this.#repeated.clear();
        return undefined;
      }
      this.#failed = true;
      if (error instanceof NativeEvidenceError) throw error;
      throw new NativeEvidenceError("native transcript identity or committed evidence changed");
    }
  }

  capture(promptId: string): Promise<NativeAnchor | undefined> {
    return this.#enqueue(() => this.#read(async handle => {
      const opener = this.#openers.get(promptId);
      if (!opener) return undefined;
      if (opener.count > 1) throw new NativeEvidenceError("conflicting native opener");
      if (!opener.uuid) throw new NativeEvidenceError("native opener identity missing");
      const line = await readFully(handle, opener.offset, opener.length);
      if (digest(line) !== opener.digest) throw Error("opener changed");
      return Object.freeze({ uuid: opener.uuid, promptId, digest: opener.digest,
        row: JSON.parse(new TextDecoder().decode(line)) as NativeRow });
    }));
  }
  validate(anchor: NativeAnchor): Promise<void> {
    return this.#enqueue(async () => {
      let found = false;
      await this.#read(() => {
        const opener = this.#openers.get(anchor.promptId);
        found = opener?.uuid === anchor.uuid && opener.digest === anchor.digest && !this.#repeated.has(anchor.uuid);
      });
      if (!found) { this.invalidate(); throw new NativeEvidenceError("native opener anchor lost"); }
    });
  }
}
