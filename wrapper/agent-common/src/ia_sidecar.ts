// IA sidecar — the wrapper-host record of structured inter-agent messages
// (ADR-0051 D3-2 / D3-5, docs/reference/storage/inter-agent-sidecar.md).
// The server keeps only a volatile projection of these; the file
// written here is what a restarted server is rebuilt from, so it has to
// survive the wrapper process, not the session.
//
// Layout:
//   - bound:   <engine transcript dir>/<session-id>.ia.jsonl
//   - pending: ${KAOIRO_IA_PENDING_DIR:-~/.kaoiro/ia-pending}/
//              <agent_id>__<generation>.ia.jsonl
//
// The pending journal exists because a fresh wrapper has no session_id until
// its first turn while IA can already arrive. It does NOT live beside the
// transcript: codex's rollout directory is date-nested and cannot be resolved
// before the session exists. `{agent_id, generation}` namespaces it so two
// wrappers in the same cwd — or a relaunch after a rollback — cannot write
// into each other's journal. Bind renames to a fresh target, falling
// back to the existing append path only when rename crosses mounts.
// A partial copy can also corrupt the first append after the failure.
//
// Durability is deliberately best-effort (D7 (e)): no fsync, a truncated
// tail line is skipped with a warning rather than failing the replay, and a
// lost send-side ack simply means that message is not restorable. The
// alternative — blocking a turn on disk — costs more than the loss.

import {
  closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { boundErrorDetail, writeRedactedStderr } from "./redact.js";
import type { Envelope } from "./types.js";

/** One sidecar line. `ingress_stamp` is the server's ordering-domain value
 *  ([us, seq], protocol.md), stored verbatim: it is the only thing that can
 *  place a restored message against a `ClearWatermarks` cutoff, and a
 *  wrapper-side clock cannot substitute for it. */
export interface SidecarRecord {
  ingress_stamp: [number, number];
  envelope: Envelope;
}

/** Mirrors the server's per-pane projection cap (ADR-0051 D6). Replaying
 *  more could only ever be discarded on arrival. */
const MAX_REPLAY_RECORDS = 200;
const GROWTH_BUDGET_BYTES = 4 * 1024 * 1024;
const COMPACTION_MARKER_TYPE = "kaoiro_ia_sidecar_compaction";
const COMPACTION_MARKER_VERSION = 1;
const COMPACTION_TEMP_INFIX = ".compact-";

/** Same charset the engines allow in a transcript filename. A session_id
 *  reaches us over the wire, so it is validated before it becomes a path
 *  component. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/;

const PENDING_SUFFIX = ".ia.jsonl";

interface CompactionMarker {
  type: typeof COMPACTION_MARKER_TYPE;
  version: typeof COMPACTION_MARKER_VERSION;
  retained_cap: number;
  baseline_bytes: number;
}

interface SourceIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

interface SourceSnapshot {
  text: string;
  identity: SourceIdentity;
  stable: boolean;
}

interface SidecarScan {
  records: SidecarRecord[];
  canonical: SidecarRecord[];
  duplicateCount: number;
  malformedCount: number;
  validMarkers: Array<{ marker: CompactionMarker; lineBytes: number; lineIndex: number }>;
  unknownMarkerCount: number;
}

interface IaSidecarTestFileOperations {
  writeTemp?: (
    path: string,
    content: string,
    writeDefault: () => void,
  ) => void;
  beforeReplace?: (sourcePath: string) => void;
  rename?: (
    from: string,
    to: string,
    renameDefault: () => void,
  ) => void;
}

export function isValidSidecarSessionId(sessionId: string): boolean {
  return SESSION_ID_PATTERN.test(sessionId);
}

/** Keeps an id usable as a single path component. agent_id and
 *  transition_id are server-minted, but neither is worth trusting with a
 *  path separator. */
function sanitizeComponent(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function defaultPendingDir(): string {
  return (
    process.env.KAOIRO_IA_PENDING_DIR ?? join(homedir(), ".kaoiro", "ia-pending")
  );
}

export interface IaSidecarOptions {
  agentId: string;
  /** Namespaces the pending journal against a concurrent / previous
   *  generation of the same agent. The launch-time `transition_id` is the
   *  natural value; callers without one must pass a per-process id. */
  generation: string;
  /** Engine-specific: absolute sidecar path for a bound session, or null
   *  when the transcript directory cannot be resolved yet. */
  resolveSessionPath: (sessionId: string) => string | null;
  pendingDir?: string;
  warn?: (message: string) => void;
  /** Deterministic failure/source-change seam for sidecar tests only. */
  testFileOperations?: IaSidecarTestFileOperations;
}

export class IaSidecar {
  readonly #agentId: string;
  readonly #resolveSessionPath: (sessionId: string) => string | null;
  readonly #pendingDir: string;
  readonly #pendingPath: string;
  readonly #warn: (message: string) => void;
  readonly #testFileOperations: IaSidecarTestFileOperations | undefined;
  #path: string;
  #boundSessionId: string | null = null;
  #growthBytes = 0;

  constructor(options: IaSidecarOptions) {
    this.#agentId = options.agentId;
    this.#resolveSessionPath = options.resolveSessionPath;
    this.#pendingDir = options.pendingDir ?? defaultPendingDir();
    this.#testFileOperations = options.testFileOperations;
    this.#warn = (message): void => {
      if (options.warn !== undefined) {
        options.warn(boundErrorDetail(message));
        return;
      }
      writeRedactedStderr(`${message}\n`);
    };
    this.#pendingPath = join(
      this.#pendingDir,
      `${sanitizeComponent(options.agentId)}__${sanitizeComponent(options.generation)}${PENDING_SUFFIX}`,
    );
    this.#path = this.#pendingPath;
    this.#collectOrphanJournals();
    this.#activatePath();
  }

  /** Where appends currently land — the pending journal until a session is
   *  bound. Exposed for tests and for the stderr breadcrumbs. */
  path(): string {
    return this.#path;
  }

  /** Records one delivered / accepted inter-agent message. Never throws:
   *  a failed append costs one unrestorable bubble, and letting it escape
   *  would take down a turn instead. */
  append(record: SidecarRecord): void {
    let line: string;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch (err) {
      this.#warn(`ia sidecar: unserializable record dropped: ${String(err)}`);
      return;
    }
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      // O_NOFOLLOW: the sidecar path is fixed by the engine's transcript
      // layout, so a symlink there is someone else's doing, not ours.
      const fd = openSync(
        this.#path,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_APPEND |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeSync(fd, line);
      } finally {
        closeSync(fd);
      }
      this.#growthBytes += Buffer.byteLength(line);
      if (this.#growthBytes >= GROWTH_BUDGET_BYTES) {
        this.#compactCurrent("growth budget");
      }
    } catch (err) {
      this.#warn(`ia sidecar: append failed (${this.#path}): ${String(err)}`);
    }
  }

  /** Points the sidecar at `sessionId`'s file and carries anything already
   *  written across (ADR-0051 D3-5 bind). Also covers a mid-session id
   *  change: replay only ever reads the CURRENT session, so leaving the
   *  rows under the old id would silently drop the running conversation. */
  bind(sessionId: string): void {
    if (this.#boundSessionId === sessionId) return;
    if (!isValidSidecarSessionId(sessionId)) {
      this.#warn(`ia sidecar: refusing to bind malformed session_id`);
      return;
    }
    const target = this.#resolveSessionPath(sessionId);
    if (target === null) {
      // The transcript directory is not resolvable yet (codex resolves the
      // rollout lazily). Keep appending to the current file and retry on
      // the next report rather than losing the rows.
      return;
    }
    if (target === this.#path) {
      this.#boundSessionId = sessionId;
      this.#activatePath();
      return;
    }
    const merged = this.#move(this.#path, target);
    this.#path = target;
    this.#boundSessionId = sessionId;
    if (merged) {
      this.#compactCurrent("bind merge");
    } else {
      this.#activatePath();
    }
  }

  /** Reads back what this generation recorded, in INGRESS order and capped.
   *  Malformed / truncated lines are skipped with a warning so one bad tail
   *  cannot stop the rest of the timeline from being restored (D3-2). */
  read(): SidecarRecord[] {
    const snapshot = this.#readSnapshot();
    if (snapshot === null) return [];
    const scan = scanSidecar(snapshot.text);
    this.#warnUnreadable(scan);
    this.#warnIfHistoryIncomplete(scan);
    if (needsCanonicalRewrite(scan, snapshot.identity.size)) {
      this.#rewrite(snapshot, scan, "read backstop");
    }
    return scan.canonical;
  }

  #move(from: string, to: string): boolean {
    try {
      let source: number;
      try {
        source = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
      }
      let content: Buffer;
      try {
        content = readFileSync(source);
      } finally {
        closeSync(source);
      }
      mkdirSync(dirname(to), { recursive: true });
      let exists = true;
      try {
        statSync(to);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        exists = false;
      }
      if (!exists) {
        try {
          renameSync(from, to);
          return false;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
        }
      }

      const target = openSync(
        to,
        constants.O_WRONLY | constants.O_CREAT |
          constants.O_APPEND | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        // Isolate the first incoming row from a truncated target tail.
        if (exists) writeFileSync(target, "\n");
        writeFileSync(target, content);
      } finally {
        closeSync(target);
      }
      rmSync(from, { force: true });
      return exists;
    } catch (err) {
      this.#warn(`ia sidecar: bind ${from} -> ${to} failed: ${String(err)}`);
      return false;
    }
  }

  #activatePath(): void {
    this.#cleanupCompactionTemps();
    const snapshot = this.#readSnapshot();
    if (snapshot === null) {
      this.#growthBytes = 0;
      return;
    }
    const scan = scanSidecar(snapshot.text);
    this.#warnUnreadable(scan);
    this.#warnIfHistoryIncomplete(scan);
    const marker = trustedBaselineMarker(scan, snapshot.identity.size);
    if (marker !== null) {
      this.#growthBytes = Number(
        snapshot.identity.size - BigInt(marker.lineBytes + marker.marker.baseline_bytes),
      );
      if (this.#growthBytes >= GROWTH_BUDGET_BYTES) {
        this.#rewrite(snapshot, scan, "persisted growth budget");
      }
      return;
    }
    this.#growthBytes = Number(snapshot.identity.size);
    if (
      snapshot.identity.size >= BigInt(GROWTH_BUDGET_BYTES) ||
      scan.validMarkers.length > 0 ||
      scan.unknownMarkerCount > 0
    ) {
      this.#rewrite(snapshot, scan, "path activation");
    }
  }

  #compactCurrent(reason: string): void {
    const snapshot = this.#readSnapshot();
    if (snapshot === null) {
      this.#growthBytes = 0;
      return;
    }
    const scan = scanSidecar(snapshot.text);
    this.#rewrite(snapshot, scan, reason);
  }

  #rewrite(snapshot: SourceSnapshot, scan: SidecarScan, reason: string): boolean {
    const retainedCap = scan.validMarkers.reduce(
      (minimum, { marker }) => Math.min(minimum, marker.retained_cap),
      MAX_REPLAY_RECORDS,
    );
    const data = scan.canonical.map((record) => `${JSON.stringify(record)}\n`).join("");
    const marker: CompactionMarker = {
      type: COMPACTION_MARKER_TYPE,
      version: COMPACTION_MARKER_VERSION,
      retained_cap: retainedCap,
      baseline_bytes: Buffer.byteLength(data),
    };
    const content = `${JSON.stringify(marker)}\n${data}`;
    const tempPath = `${this.#path}${COMPACTION_TEMP_INFIX}${process.pid}-${randomUUID()}.tmp`;
    try {
      if (!snapshot.stable) {
        throw new Error("source changed while reading");
      }
      mkdirSync(dirname(this.#path), { recursive: true });
      const writeDefault = (): void => writeCanonicalTemp(tempPath, content);
      if (this.#testFileOperations?.writeTemp !== undefined) {
        this.#testFileOperations.writeTemp(tempPath, content, writeDefault);
      } else {
        writeDefault();
      }
      this.#testFileOperations?.beforeReplace?.(this.#path);
      const current = sourceIdentity(statSync(this.#path, { bigint: true }));
      if (!sameSource(snapshot.identity, current)) {
        throw new Error("source changed before replace");
      }
      const renameDefault = (): void => renameSync(tempPath, this.#path);
      if (this.#testFileOperations?.rename !== undefined) {
        this.#testFileOperations.rename(tempPath, this.#path, renameDefault);
      } else {
        renameDefault();
      }
      this.#growthBytes = 0;
      return true;
    } catch (err) {
      this.#warn(
        `ia sidecar: ${reason} compaction failed (${this.#path}): ${String(err)}`,
      );
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // A failed best-effort cleanup leaves an ignored sibling temp.
      }
      this.#growthBytes = 0;
      return false;
    }
  }

  #readSnapshot(): SourceSnapshot | null {
    try {
      const fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = sourceIdentity(fstatSync(fd, { bigint: true }));
        const text = readFileSync(fd, "utf8");
        const after = sourceIdentity(fstatSync(fd, { bigint: true }));
        return {
          text,
          identity: after,
          stable: sameSource(before, after),
        };
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  #warnIfHistoryIncomplete(scan: SidecarScan): void {
    const retainedCap = scan.validMarkers.reduce<number | null>(
      (minimum, { marker }) =>
        minimum === null ? marker.retained_cap : Math.min(minimum, marker.retained_cap),
      null,
    );
    if (retainedCap !== null && retainedCap < MAX_REPLAY_RECORDS) {
      this.#warn(
        `ia sidecar: history is incomplete; retained_cap=${retainedCap}, replay_cap=${MAX_REPLAY_RECORDS}`,
      );
    }
  }

  #warnUnreadable(scan: SidecarScan): void {
    const skipped = scan.malformedCount + scan.unknownMarkerCount;
    if (skipped > 0) {
      this.#warn(
        `ia sidecar: skipped ${skipped} unreadable line(s) in ${this.#path}`,
      );
    }
  }

  #cleanupCompactionTemps(): void {
    let names: string[];
    try {
      names = readdirSync(dirname(this.#path));
    } catch {
      return;
    }
    const prefix = `${basename(this.#path)}${COMPACTION_TEMP_INFIX}`;
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
      try {
        rmSync(join(dirname(this.#path), name), { force: true });
      } catch (err) {
        this.#warn(`ia sidecar: compaction temp cleanup failed: ${String(err)}`);
      }
    }
  }

  /** Removes this agent's pending journals from previous generations
   *  (ADR-0051 D3-5 GC). A journal that never got bound belongs to a run
   *  that crashed before its session existed; replaying it would attach the
   *  rows to whatever session happens to come next, so it fails closed and
   *  is dropped. Only this agent's own files are touched. */
  #collectOrphanJournals(): void {
    let names: string[];
    try {
      names = readdirSync(this.#pendingDir);
    } catch {
      return;
    }
    const prefix = `${sanitizeComponent(this.#agentId)}__`;
    const keep = this.#pendingPath;
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith(PENDING_SUFFIX)) continue;
      const path = join(this.#pendingDir, name);
      if (path === keep) continue;
      try {
        rmSync(path, { force: true });
      } catch (err) {
        this.#warn(`ia sidecar: orphan journal cleanup failed: ${String(err)}`);
      }
    }
  }
}

function writeCanonicalTemp(path: string, content: string): void {
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

function sourceIdentity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}): SourceIdentity {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
  };
}

function sameSource(left: SourceIdentity, right: SourceIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

function scanSidecar(text: string): SidecarScan {
  const records: SidecarRecord[] = [];
  const validMarkers: SidecarScan["validMarkers"] = [];
  let malformedCount = 0;
  let unknownMarkerCount = 0;
  const lines = text.split("\n");
  for (const [lineIndex, raw] of lines.entries()) {
    if (raw.trim() === "") continue;
    const marker = parseCompactionMarker(raw);
    if (marker === "unknown") {
      unknownMarkerCount += 1;
      continue;
    }
    if (marker !== null) {
      validMarkers.push({
        marker,
        lineBytes: Buffer.byteLength(
          lineIndex < lines.length - 1 ? `${raw}\n` : raw,
        ),
        lineIndex,
      });
      continue;
    }
    const record = parseSidecarLine(raw);
    if (record === null) {
      malformedCount += 1;
    } else {
      records.push(record);
    }
  }
  const canonical = capNewestByStamp(records, MAX_REPLAY_RECORDS);
  return {
    records,
    canonical,
    duplicateCount: records.length - new Set(
      records.map(({ ingress_stamp: stamp }) => `${stamp[0]}|${stamp[1]}`),
    ).size,
    malformedCount,
    validMarkers,
    unknownMarkerCount,
  };
}

function parseCompactionMarker(raw: string): CompactionMarker | "unknown" | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as Partial<CompactionMarker>;
  if (candidate.type !== COMPACTION_MARKER_TYPE) return null;
  if (
    candidate.version !== COMPACTION_MARKER_VERSION ||
    !Number.isSafeInteger(candidate.retained_cap) ||
    candidate.retained_cap! <= 0 ||
    !Number.isSafeInteger(candidate.baseline_bytes) ||
    candidate.baseline_bytes! < 0
  ) {
    return "unknown";
  }
  return candidate as CompactionMarker;
}

function trustedBaselineMarker(
  scan: SidecarScan,
  sourceSize: bigint,
): SidecarScan["validMarkers"][number] | null {
  if (
    scan.validMarkers.length !== 1 ||
    scan.validMarkers[0]!.lineIndex !== 0 ||
    scan.unknownMarkerCount > 0
  ) {
    return null;
  }
  const marker = scan.validMarkers[0]!;
  return BigInt(marker.lineBytes + marker.marker.baseline_bytes) <= sourceSize
    ? marker
    : null;
}

function needsCanonicalRewrite(scan: SidecarScan, sourceSize: bigint): boolean {
  return (
    scan.records.length !== scan.canonical.length ||
    scan.duplicateCount > 0 ||
    scan.malformedCount > 0 ||
    scan.unknownMarkerCount > 0 ||
    (scan.validMarkers.length > 0 && trustedBaselineMarker(scan, sourceSize) === null)
  );
}

/** Newest `max` records in the server's ORDERING domain, not in file order.
 *
 * ふじ 30-10 must-fix M3: append order is not ingress order. A quota
 * overshoot makes the server synthesize an escalate notice and push it to
 * the recipient immediately, while the message that triggered it is only
 * appended on the sender side once its acceptance ack comes back — so the
 * higher stamp can already be on disk when the lower one lands. Cutting the
 * file's tail then drops the OLDER message and keeps the newer one, which is
 * the reverse of what the cap means. Sorting by `ingress_stamp` first makes
 * the cut agree with the projection the rows are replayed into (D6).
 *
 * Identical stamps collapse: a `bind` onto a session that already has a
 * sidecar appends rather than clobbers, so the same row can appear twice,
 * and the stamp is exactly the identity the server's projection upserts on.
 */
export function capNewestByStamp(
  records: readonly SidecarRecord[],
  max: number = MAX_REPLAY_RECORDS,
): SidecarRecord[] {
  const byStamp = new Map<string, SidecarRecord>();
  for (const record of records) {
    byStamp.set(`${record.ingress_stamp[0]}|${record.ingress_stamp[1]}`, record);
  }
  const sorted = [...byStamp.values()].sort(
    (a, b) =>
      a.ingress_stamp[0] - b.ingress_stamp[0] ||
      a.ingress_stamp[1] - b.ingress_stamp[1],
  );
  return sorted.length > max ? sorted.slice(-max) : sorted;
}

/** Structural narrow of one persisted line. Anything that does not carry a
 *  well-formed `[us, seq]` stamp is unusable — the server drops stampless
 *  rows fail-closed (D3-4), so sending them would only waste a round trip. */
export function parseSidecarLine(raw: string): SidecarRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { ingress_stamp: stamp, envelope } = parsed as {
    ingress_stamp?: unknown;
    envelope?: unknown;
  };
  if (!isIngressStamp(stamp)) return null;
  if (typeof envelope !== "object" || envelope === null) return null;
  if ((envelope as { type?: unknown }).type !== "inter_agent_message") {
    return null;
  }
  return { ingress_stamp: stamp, envelope: envelope as Envelope };
}

/** The wire form of the server's ordering tuple: exactly two integers. */
export function isIngressStamp(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    Number.isSafeInteger(value[0]) &&
    Number.isSafeInteger(value[1])
  );
}
