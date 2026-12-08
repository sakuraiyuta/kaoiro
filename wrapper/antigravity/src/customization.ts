import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravitySubcommandPrefix } from "./subcommand.js";

export const GATE_DEADLINE_MS = 55 * 60 * 1000;
/** The vendor's default; a Stop hook that times out ends the loop. */
export const STOP_HOOK_TIMEOUT_SECONDS = 30;
export const CUSTOMIZATION_OWNER_NAMESPACE = "kaoiro-antigravity";
export const OWNER_FILE = ".kaoiro-owner.json";

export interface CustomizationOptions {
  nodePath: string;
  nodeArgs?: readonly string[] | undefined;
  entryPath: string;
}

function digest(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function writeVerified(path: string, content: string): string {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  const actual = digest(readFileSync(path));
  if (actual !== digest(content)) throw new Error(`antigravity customization verification failed: ${path}`);
  return actual;
}

/** The hook registration `agy -p /hooks` must list for this directory. */
export interface ExpectedHooks {
  source: string;
  command: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks the structured hook list of the launch's own arguments: exactly the
 *  managed Stop registration, and no other enabled Stop action, since `agy`
 *  follows another Stop's continue over ours. */
export function checkHookList(value: unknown, expected: ExpectedHooks): { ok: true } | { ok: false; reason: string } {
  const groups: Record<string, unknown>[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node)) return;
    if (typeof node.source === "string" && Array.isArray(node.actions)) groups.push(node);
    for (const child of Object.values(node)) visit(child);
  };
  visit(value);
  const managed = groups.filter((group) => group.source === expected.source);
  if (managed.length !== 1 || managed[0]!.enabled === false) return { ok: false, reason: "registration_mismatch" };
  const actions = (managed[0]!.actions as unknown[]).filter(isRecord);
  const stop = actions[0];
  if (
    actions.length !== 1 ||
    stop === undefined ||
    stop.event !== "Stop" ||
    // Measured on 1.5.14: the JSON list gives a Stop row no matcher field.
    "matcher" in stop ||
    stop.command !== expected.command ||
    stop.timeout_seconds !== STOP_HOOK_TIMEOUT_SECONDS
  ) {
    return { ok: false, reason: "registration_mismatch" };
  }
  for (const group of groups) {
    if (group === managed[0] || group.enabled === false) continue;
    if ((group.actions as unknown[]).some((action) => isRecord(action) && action.event === "Stop")) {
      return { ok: false, reason: `foreign_stop_hook:${String(group.source)}` };
    }
  }
  return { ok: true };
}

/** One generation's tree, made after the previous generation exited and
 *  never written again. */
export class CustomizationDir {
  readonly path: string;
  /** The hook command the tree registers. */
  readonly command: string;
  readonly #identity: { dev: number; ino: number; uid: number };
  readonly #hooksDigest: string;

  private constructor(path: string, command: string, identity: { dev: number; ino: number; uid: number }, hooksDigest: string) {
    this.path = path;
    this.command = command;
    this.#identity = identity;
    this.#hooksDigest = hooksDigest;
  }

  get hooksPath(): string {
    return join(this.path, ".agents", "hooks.json");
  }

  static create(options: CustomizationOptions, baseDir = tmpdir()): CustomizationDir {
    const path = mkdtempSync(join(baseDir, "kaoiro-agy-"));
    const root = lstatSync(path);
    const identity = { dev: root.dev, ino: root.ino, uid: root.uid };
    try {
      chmodSync(path, 0o700);
      writeFileSync(join(path, OWNER_FILE), JSON.stringify({
        namespace: CUSTOMIZATION_OWNER_NAMESPACE,
        uid: process.getuid?.(),
        pid: process.pid,
      }), { encoding: "utf8", mode: 0o600 });
      mkdirSync(join(path, ".agents"), { mode: 0o700 });
      const command = antigravitySubcommandPrefix({
        nodePath: options.nodePath,
        ...(options.nodeArgs === undefined ? {} : { nodeArgs: options.nodeArgs }),
        entryPath: options.entryPath,
        subcommand: "hook",
      });
      const hooks = `${JSON.stringify({
        hooks: { Stop: [{ type: "command", command, timeout: STOP_HOOK_TIMEOUT_SECONDS }] },
      }, null, 2)}\n`;
      const hooksDigest = writeVerified(join(path, ".agents", "hooks.json"), hooks);
      return new CustomizationDir(path, command, identity, hooksDigest);
    } catch (error) {
      removeIfSameRoot(path, identity);
      throw error;
    }
  }

  /** The root is still the directory this tree created. */
  sameRoot(): boolean {
    return sameRoot(this.path, this.#identity);
  }

  /** Reads the tree without following a link anywhere in it. */
  verify(): boolean {
    try {
      if (!this.sameRoot()) return false;
      const agents = lstatSync(join(this.path, ".agents"));
      if (!agents.isDirectory() || agents.uid !== this.#identity.uid) return false;
      const hooks = lstatSync(this.hooksPath);
      if (!hooks.isFile() || hooks.uid !== this.#identity.uid) return false;
      const fd = openSync(this.hooksPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        return digest(readFileSync(fd)) === this.#hooksDigest;
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  /** Removes the tree when its root is still the created one. A root that
   *  changed is left in place; a removal that fails is reported, not thrown. */
  close(): TreeRemoval {
    return removeIfSameRoot(this.path, this.#identity);
  }
}

export type TreeRemoval =
  | { removed: true }
  | { removed: false; reason: "root_changed" }
  | { removed: false; reason: "remove_failed"; error: unknown };

function sameRoot(path: string, identity: { dev: number; ino: number; uid: number }): boolean {
  try {
    const root = lstatSync(path);
    return root.isDirectory() && root.dev === identity.dev && root.ino === identity.ino && root.uid === identity.uid;
  } catch {
    return false;
  }
}

/** `rmSync` unlinks links inside the tree without following them. */
function removeIfSameRoot(path: string, identity: { dev: number; ino: number; uid: number }): TreeRemoval {
  if (!sameRoot(path, identity)) return { removed: false, reason: "root_changed" };
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    return { removed: false, reason: "remove_failed", error };
  }
  return { removed: true };
}

export interface StaleSweepOptions {
  baseDir?: string;
  uid?: number;
  isProcessAlive?: (pid: number) => boolean;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function sweepStaleCustomizationDirs(options: StaleSweepOptions = {}): void {
  const baseDir = options.baseDir ?? tmpdir();
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("kaoiro-agy-")) continue;
    const path = join(baseDir, entry.name);
    try {
      const marker = JSON.parse(readFileSync(join(path, OWNER_FILE), "utf8")) as Record<string, unknown>;
      const pid = typeof marker.pid === "number" && Number.isSafeInteger(marker.pid) && marker.pid > 0 ? marker.pid : null;
      if (marker.namespace !== CUSTOMIZATION_OWNER_NAMESPACE || marker.uid !== uid || pid === null) continue;
      if ((options.isProcessAlive ?? processIsAlive)(pid)) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {
      // A foreign, unreadable, or concurrently removed directory has no deletion permit.
    }
  }
}
