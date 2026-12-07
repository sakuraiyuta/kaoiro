import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AntigravityPreToolUseGuard } from "@kaoiro/protocol";
import { OWNER_FILE } from "./customization.js";

export type { AntigravityPreToolUseGuard };

/** What one guard said. `empty` is zero bytes on stdout with exit 0. */
export type GuardResult =
  | { kind: "empty" }
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "failed"; failure: GuardFailure };

export type GuardFailure = "spawn_error" | "exit" | "malformed" | "timeout" | "aborted";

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
}

const MAX_STDOUT_BYTES = 64 * 1024;
const MAX_REASON_LENGTH = 512;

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

function killGroup(pid: number | undefined): void {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* The group is already gone. */ }
}

/** Runs one guard in its own process group with `payload` on stdin. Logs
 *  nothing: a guard can be looking at the secret it blocks. */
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
    let pid: number | undefined;
    const finish = (result: GuardResult, kill: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (kill) killGroup(pid);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: "failed", failure: "aborted" }, true);
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    let child;
    try {
      child = spawn(guard.command, [], {
        cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: true,
      });
    } catch {
      finish({ kind: "failed", failure: "spawn_error" }, false);
      return;
    }
    pid = child.pid;
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish({ kind: "failed", failure: "timeout" }, true), guard.timeout_seconds * 1000);
    child.once("error", () => finish({ kind: "failed", failure: "spawn_error" }, true));
    child.stdin.on("error", () => {});
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk, "utf8");
      if (bytes > MAX_STDOUT_BYTES) finish({ kind: "failed", failure: "malformed" }, true);
      else stdout += chunk;
    });
    child.once("close", (code) => finish(classifyGuardOutput(code, stdout), false));
    child.stdin.end(JSON.stringify(payload));
  });
}

/** agy's payload without the `workspacePaths` entries that hold a kaoiro
 *  owner file, so the guard evaluates instead of deferring to kaoiro. Every
 *  such entry goes, so a file the agent forged cannot silence it. */
export function guardPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const paths = payload.workspacePaths;
  if (!Array.isArray(paths)) return payload;
  return {
    ...payload,
    workspacePaths: paths.filter((path) => typeof path !== "string" || !existsSync(join(path, OWNER_FILE))),
  };
}

function bounded(text: string): string {
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH)}…` : text;
}

/** Runs the guards in order until one denies. `allow` and empty output are
 *  no opinion; every failure denies. */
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
      return { guard: guard.hook_name, reason: bounded(`guard ${guard.hook_name}: ${result.reason || "denied"}`) };
    }
    if (result.kind === "failed") {
      return { guard: guard.hook_name, reason: `guard ${guard.hook_name} failed: ${result.failure}`, failure: result.failure };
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

/** The launch self-test: (a) without the signal the guard denies with its
 *  own reason; (b) with this launch's customization directory it returns
 *  zero bytes. Returns the refusal reason, or null when every guard passed. */
export async function selfTestGuards(
  guards: readonly AntigravityPreToolUseGuard[],
  customizationDir: string,
  options: GuardSpawnOptions,
): Promise<string | null> {
  for (const guard of guards) {
    const a = await runGuard(guard, selfTestEnvelope(guard, options.cwd, [options.cwd]), options);
    if (a.kind !== "deny" || !a.reason.startsWith(guard.self_test_reason_prefix)) {
      return `guard_self_test_failed:${guard.hook_name}:a`;
    }
    const b = await runGuard(guard, selfTestEnvelope(guard, options.cwd, [options.cwd, customizationDir]), options);
    if (b.kind !== "empty") return `guard_self_test_failed:${guard.hook_name}:b`;
  }
  return null;
}
