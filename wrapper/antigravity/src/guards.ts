import { spawn, type ChildProcess } from "node:child_process";
import type { AntigravityPreToolUseGuard } from "@kaoiro/protocol";
import { signalTarget } from "./subtree_termination.js";

export type { AntigravityPreToolUseGuard };

/** What one guard said. `empty` is zero bytes on stdout with exit 0. */
export type GuardResult =
  | { kind: "empty" }
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "failed"; failure: GuardFailure };

export type GuardFailure = "spawn_error" | "input" | "exit" | "malformed" | "timeout" | "aborted";

/** The first deny of a guard list; `failure` is set when the guard failed. */
export interface GuardDenial {
  guard: string;
  reason: string;
  failure?: GuardFailure;
}

export interface GuardSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Test seam; production uses `child_process.spawn`. */
  spawn?: typeof spawn;
}

const MAX_STDOUT_BYTES = 64 * 1024;

/** The guard's group leader. It runs the guard ("$0", never interpolated)
 *  without fds 3 and 4, reports its exit status on fd 3, then waits on fd 4,
 *  which the wrapper never writes, so the leader stays alive until the
 *  wrapper ends the group, or until the wrapper dies and fd 4 reaches EOF. */
const LEADER_SCRIPT = '"$0" 3>&- 4<&-; s=$?; printf %s "$s" >&3; exec 0<&- 1>&- 2>&- 3>&-; read _ <&4';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Maps a finished guard to the result table of issue #1427. */
export function classifyGuardOutput(code: number | null, stdout: string): GuardResult {
  if (code === 0 && stdout === "") return { kind: "empty" };
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { parsed = undefined; }
  if (isRecord(parsed) && parsed.decision === "deny") {
    return { kind: "deny", reason: typeof parsed.reason === "string" ? parsed.reason : "" };
  }
  if (code === 0 && isRecord(parsed) && parsed.decision === "allow") return { kind: "allow" };
  if (code === 2 && parsed === undefined) return { kind: "deny", reason: "" };
  return { kind: "failed", failure: code === 0 ? "malformed" : "exit" };
}

/** Runs one guard in a process group whose leader stays alive for the whole
 *  call, so the group can always be killed through `signalTarget`, also after
 *  the guard exited while a descendant still holds its output. Logs nothing:
 *  a guard can be looking at the secret it blocks. */
export function runGuard(
  guard: AntigravityPreToolUseGuard,
  payload: unknown,
  options: GuardSpawnOptions,
): Promise<GuardResult> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let bytes = 0;
    let timer: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;
    let delivered = false;
    let status: number | undefined;
    const finish = (result: GuardResult, kill: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (kill && child !== undefined) signalTarget(child, "process_group", "SIGKILL");
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: "failed", failure: "aborted" }, true);
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    let spawned;
    try {
      spawned = (options.spawn ?? spawn)("/bin/sh", ["-c", LEADER_SCRIPT, guard.command], {
        cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], detached: true,
      });
    } catch {
      finish({ kind: "failed", failure: "spawn_error" }, false);
      return;
    }
    child = spawned;
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish({ kind: "failed", failure: "timeout" }, true), guard.timeout_seconds * 1000);
    spawned.once("error", () => finish({ kind: "failed", failure: "spawn_error" }, true));
    // A write error leaves `delivered` false; the result is decided at close.
    spawned.stdin.on("error", () => {});
    spawned.stderr.resume();
    spawned.stdout.setEncoding("utf8");
    spawned.stdout.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk, "utf8");
      if (bytes > MAX_STDOUT_BYTES) finish({ kind: "failed", failure: "malformed" }, true);
      else stdout += chunk;
    });
    // The guard has exited: end its group, leftover descendants included,
    // while the leader is still alive. The pipe then closes.
    let reported = "";
    const statusPipe = spawned.stdio[3] as NodeJS.ReadableStream;
    statusPipe.setEncoding("utf8");
    statusPipe.on("data", (chunk: string) => { reported += chunk; });
    statusPipe.once("end", () => {
      if (/^[0-9]{1,3}$/.test(reported)) status = Number(reported);
      signalTarget(spawned, "process_group", "SIGKILL");
    });
    // Only a guard that received the whole payload has made a decision; any
    // other result is a failure for every caller. A guard that could not run
    // keeps its exit diagnosis.
    spawned.once("close", () => {
      if (status === undefined) finish({ kind: "failed", failure: "exit" }, false);
      else if (!delivered) finish({ kind: "failed", failure: status === 0 ? "input" : "exit" }, false);
      else finish(classifyGuardOutput(status, stdout), false);
    });
    spawned.stdin.end(JSON.stringify(payload), (error?: Error | null) => { if (!error) delivered = true; });
  });
}

/** agy's payload with `workspacePaths: []`. A guard reads kaoiro's signal
 *  only from those paths, so it evaluates whatever the filesystem holds when
 *  it reads; checking the paths here could not bind what it reads later. */
export function guardPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return { ...payload, workspacePaths: [] };
}

/** Runs the guards in order until one denies. `allow` and empty output are
 *  no opinion; every failure denies. The reason is fixed: agy copies the
 *  hook's reason into ACP text, which reaches kaoiro's tool-result log, and a
 *  guard's own reason can quote the input it blocks. */
export async function runGuards(
  guards: readonly AntigravityPreToolUseGuard[],
  payload: Record<string, unknown>,
  options: GuardSpawnOptions,
): Promise<GuardDenial | null> {
  if (guards.length === 0) return null;
  const input = guardPayload(payload);
  for (const guard of guards) {
    const result = await runGuard(guard, input, options);
    if (result.kind === "deny") {
      return { guard: guard.hook_name, reason: `kaoiro: guard ${guard.hook_name} denied` };
    }
    if (result.kind === "failed") {
      return { guard: guard.hook_name, reason: `kaoiro: guard ${guard.hook_name} failed: ${result.failure}`, failure: result.failure };
    }
  }
  return null;
}

function selfTestEnvelope(guard: AntigravityPreToolUseGuard, cwd: string, workspacePaths: string[]): Record<string, unknown> {
  return {
    hookEventName: "PreToolUse",
    conversationId: "kaoiro-guard-self-test",
    cwd,
    workspacePaths,
    toolCall: { id: "kaoiro-guard-self-test", name: "run_command", args: { CommandLine: guard.self_test_command } },
  };
}

/** The launch self-test: (a) with no workspace path, as kaoiro's own guard
 *  calls send, the guard denies with its own reason; (b) with this launch's
 *  customization directory, as agy sends, it returns zero bytes. Returns the
 *  refusal reason, or null when every guard passed. */
export async function selfTestGuards(
  guards: readonly AntigravityPreToolUseGuard[],
  customizationDir: string,
  options: GuardSpawnOptions,
): Promise<string | null> {
  for (const guard of guards) {
    const a = await runGuard(guard, selfTestEnvelope(guard, options.cwd, []), options);
    if (a.kind !== "deny" || !a.reason.startsWith(guard.self_test_reason_prefix)) {
      return `guard_self_test_failed:${guard.hook_name}:a`;
    }
    const b = await runGuard(guard, selfTestEnvelope(guard, options.cwd, [options.cwd, customizationDir]), options);
    if (b.kind !== "empty") return `guard_self_test_failed:${guard.hook_name}:b`;
  }
  return null;
}
