// A short-lived `codex app-server` that reads the account's model catalog
// with `model/list` for the launch dialog (issue #1560, ADR-0083). It runs on
// the runner's CODEX_HOME, the home every Codex wrapper on the host shares,
// and calls nothing but `initialize` and `model/list`: no account read, no
// thread, no turn. The app-server answers a failed fetch with its bundled
// catalog, so projectCodexModelList decides whether the rows are live.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineCatalogFailReason } from "@kaoiro/protocol";
import type { ProbeOutcome } from "@kaoiro/claude-code/probe-client";
import { projectCodexModelList, resolveAppServerBinary } from "@kaoiro/codex";
import { trackAcpProbe } from "./acp_probe.js";
import { killProbeGroup, probeGroupAlive } from "./grok_acp_probe.js";
import { storedEngineExecutable } from "./engines.js";

/** Whole probe, from spawn until the process group is gone. */
export const CODEX_PROBE_WALL_MS = 20_000;
/** `initialize` through the last `model/list` page. An offline app-server
 *  with a stale cache spends about 5 s per call on its own refresh. */
export const CODEX_PROBE_RPC_MS = 15_000;
/** How long the app-server may take to exit after stdin closes. One
 *  measured offline run did not exit within 5 s and ignored SIGTERM, so the
 *  group is then sent SIGKILL directly. */
export const CODEX_PROBE_EXIT_WAIT_MS = 2_000;
/** `limit: 100` returns the whole catalog in one page today. */
export const CODEX_PROBE_PAGE_CAP = 10;
const PAGE_LIMIT = 100;
const GROUP_POLL_MS = 25;

export interface CodexModelListProbeOptions {
  executable?: string;
  env?: NodeJS.ProcessEnv;
  rpcDeadlineMs?: number;
  wallMs?: number;
  exitWaitMs?: number;
}

class ProbeFailure extends Error {
  constructor(readonly reason: EngineCatalogFailReason, detail: string) {
    super(detail);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultExecutable(): string {
  return storedEngineExecutable("codex") ?? resolveAppServerBinary();
}

/** Never throws; every failure is a ProbeOutcome with a reason. */
export function runCodexModelListProbe(
  options: CodexModelListProbeOptions = {},
): Promise<ProbeOutcome> {
  const running = probe(options);
  trackAcpProbe(running);
  return running;
}

async function probe(options: CodexModelListProbeOptions): Promise<ProbeOutcome> {
  const started = performance.now();
  const wallMs = options.wallMs ?? CODEX_PROBE_WALL_MS;
  const elapsed = () => Math.round(performance.now() - started);
  let cwd: string | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    cwd = mkdtempSync(join(tmpdir(), "kaoiro-codex-model-list-"));
    child = spawn(options.executable ?? defaultExecutable(), [
      "--config", "analytics.enabled=false", "app-server", "--listen", "stdio://",
    ], { cwd, env: options.env ?? process.env, detached: true, stdio: "pipe" });
  } catch (error) {
    if (cwd !== undefined) rmSync(cwd, { recursive: true, force: true });
    return { ok: false, reason: "spawn_failed", detail: String(error), elapsed_ms: elapsed() };
  }
  const proc = child;
  const exited = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
    proc.once("error", () => resolve());
  });
  let outcome: ProbeOutcome;
  try {
    const rows = await withDeadline(
      readModelList(proc),
      options.rpcDeadlineMs ?? CODEX_PROBE_RPC_MS,
    );
    const projection = projectCodexModelList(rows);
    outcome = projection.ok
      ? { ok: true, models: projection.models, elapsed_ms: elapsed() }
      : { ok: false, reason: projection.reason, elapsed_ms: elapsed() };
  } catch (error) {
    outcome = error instanceof ProbeFailure
      ? { ok: false, reason: error.reason, detail: error.message, elapsed_ms: elapsed() }
      : { ok: false, reason: "cli_error", detail: String(error), elapsed_ms: elapsed() };
  }
  await teardown(proc, exited, started, wallMs, options.exitWaitMs ?? CODEX_PROBE_EXIT_WAIT_MS);
  rmSync(cwd, { recursive: true, force: true });
  if (!outcome.ok) {
    process.stderr.write(`runner: codex model/list probe failed: ${outcome.reason}\n`);
  }
  return outcome;
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeFailure("timeout", `no answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Closes stdin, waits for exit, then SIGKILLs the group, all inside the
 *  wall clock that started at spawn. */
async function teardown(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<void>,
  started: number,
  wallMs: number,
  exitWaitMs: number,
): Promise<void> {
  child.stdin.end();
  const remaining = () => Math.max(0, wallMs - (performance.now() - started));
  await Promise.race([exited, sleep(Math.min(exitWaitMs, remaining()))]);
  const pid = child.pid;
  if (probeGroupAlive(pid)) {
    killProbeGroup(pid, "SIGKILL");
    while (probeGroupAlive(pid) && remaining() > 0) await sleep(GROUP_POLL_MS);
  }
  child.stdout.destroy();
  child.stderr.destroy();
}

/** JSON-RPC over stdio: `initialize`, `initialized`, then `model/list`
 *  pages. Server requests are refused; notifications are ignored. */
function readModelList(child: ChildProcessWithoutNullStreams): Promise<unknown[]> {
  return new Promise<unknown[]>((resolve, reject) => {
    const pending = new Map<number, (message: Record<string, unknown>) => void>();
    let nextId = 0;
    let buffer = "";
    let done = false;
    const fail = (error: ProbeFailure) => {
      if (done) return;
      done = true;
      reject(error);
    };
    child.once("error", (error) => fail(new ProbeFailure("spawn_failed", String(error))));
    child.once("exit", (code, signal) =>
      fail(new ProbeFailure("cli_error", `app-server exited (${code ?? signal})`)));
    child.stdin.on("error", () => {});
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message !== "object" || message === null) continue;
        const m = message as Record<string, unknown>;
        if (typeof m.method === "string") {
          if (m.id !== undefined) {
            write({ id: m.id, error: { code: -32601, message: "not supported" } });
          }
          continue;
        }
        const waiter = typeof m.id === "number" ? pending.get(m.id) : undefined;
        if (waiter === undefined) continue;
        pending.delete(m.id as number);
        waiter(m);
      }
    });
    const write = (message: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const call = (method: string, params: unknown) =>
      new Promise<unknown>((answer, refuse) => {
        const id = ++nextId;
        pending.set(id, (m) => {
          if ("error" in m) refuse(new ProbeFailure("cli_error", `${method} failed`));
          else answer(m.result);
        });
        write({ id, method, params });
      });
    void (async () => {
      await call("initialize", { clientInfo: { name: "kaoiro", version: "1" } });
      write({ method: "initialized" });
      const rows: unknown[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < CODEX_PROBE_PAGE_CAP; page += 1) {
        const result = await call("model/list", {
          includeHidden: true, limit: PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }),
        });
        const r = typeof result === "object" && result !== null
          ? result as Record<string, unknown>
          : null;
        if (r === null || !Array.isArray(r.data)) {
          throw new ProbeFailure("invalid_output", "model/list result has no data");
        }
        rows.push(...r.data);
        if (r.nextCursor === null || r.nextCursor === undefined) return rows;
        if (typeof r.nextCursor !== "string" || r.nextCursor === "" || seen.has(r.nextCursor)) {
          throw new ProbeFailure("invalid_output", "model/list cursor is not a new string");
        }
        seen.add(r.nextCursor);
        cursor = r.nextCursor;
      }
      throw new ProbeFailure("invalid_output", `model/list exceeded ${CODEX_PROBE_PAGE_CAP} pages`);
    })().then(
      (rows) => {
        if (done) return;
        done = true;
        resolve(rows);
      },
      (error: unknown) => fail(error instanceof ProbeFailure
        ? error
        : new ProbeFailure("cli_error", String(error))),
    );
  });
}
