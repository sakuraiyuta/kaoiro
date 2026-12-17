import "../../scripts/test/fixtures/test-isolation.mjs";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { requirePositiveSafePid } from "@kaoiro/wrapper-core";
import { CODEX_AUTH_MODE_UNSET_WARNING } from "../src/codex-auth.js";

// Default-composition gates keep the real factories, launcher and consumers.
// The runner starts in a closed environment; a test-owned endpoint speaks enough
// Phoenix v2 to accept the runner join and push to it, and the runner launches
// built wrappers through the real launcher.
//
// - Issue #469 (design: docs/plans/issue-469-runner-config-migration.md,
//   section 3): the runner reads a config file with no KAOIRO_* variables in
//   its environment. The assertion is on what each wrapper's own startup line
//   reports it will use.
// - Issue #1169: the runner starts with its credential in the environment.
//   The assertion is on what each child it starts records about its own
//   environment.

const runnerRoot = fileURLToPath(new URL("../", import.meta.url));
// The runner hands its own node options to every child it starts, and a child
// runs in the agent's directory, where a bare `tsx` would not resolve.
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeText(text: string): Buffer {
  const payload = Buffer.from(text);
  const length = payload.length;
  const header =
    length < 126
      ? Buffer.from([0x81, length])
      : length < 65536
        ? Buffer.from([0x81, 126, length >> 8, length & 0xff])
        : (() => {
            const h = Buffer.alloc(10);
            h[0] = 0x81;
            h[1] = 127;
            h.writeBigUInt64BE(BigInt(length), 2);
            return h;
          })();
  return Buffer.concat([header, payload]);
}

/** Pops complete client frames (always masked) off `buffer`. */
function takeFrames(state: { buffer: Buffer }): Array<{ opcode: number; text: string }> {
  const frames: Array<{ opcode: number; text: string }> = [];
  for (;;) {
    const b = state.buffer;
    if (b.length < 2) break;
    const opcode = b[0]! & 0x0f;
    let length = b[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (b.length < 4) break;
      length = b.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (b.length < 10) break;
      length = Number(b.readBigUInt64BE(2));
      offset = 10;
    }
    if (b.length < offset + 4 + length) break;
    const mask = b.subarray(offset, offset + 4);
    const payload = Buffer.from(b.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i += 1) payload[i]! ^= mask[i % 4]!;
    frames.push({ opcode, text: payload.toString("utf8") });
    state.buffer = b.subarray(offset + 4 + length);
  }
  return frames;
}

interface Endpoint {
  server: Server;
  port: number;
  sockets: Set<Duplex>;
  /** Join params of every wrapper channel, by topic. */
  wrapperJoins: Map<string, Record<string, unknown>>;
  /** Every upgrade on the runner's path, in order. */
  runnerUpgrades: Array<{ url: string; socket: Duplex }>;
  /** Every register payload pushed by the runner, in order. */
  runnerRegisters: Array<Record<string, unknown>>;
}

/** Serves both sockets: the runner's (`/runner`, joined on `runner:*`) and the
 *  wrappers' (any other path, joined on `wrapper:*`). A wrapper join is
 *  answered with the `persona_prompt` push the real server sends after join,
 *  which is what lets each wrapper construct its host and watchdog. */
async function startEndpoint(
  onRunnerJoined: (send: (frame: unknown[]) => void, topic: string) => void,
): Promise<Endpoint> {
  const sockets = new Set<Duplex>();
  const wrapperJoins = new Map<string, Record<string, unknown>>();
  const runnerUpgrades: Endpoint["runnerUpgrades"] = [];
  const runnerRegisters: Endpoint["runnerRegisters"] = [];
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const key = String(request.headers["sec-websocket-key"] ?? "");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${createHash("sha1").update(key + WS_GUID).digest("base64")}\r\n\r\n`,
    );
    const path = String(request.url ?? "");
    const isRunner = path.startsWith("/runner");
    if (isRunner) runnerUpgrades.push({ url: path, socket });
    const send = (frame: unknown[]) => socket.write(encodeText(JSON.stringify(frame)));
    const state = { buffer: Buffer.alloc(0) };
    socket.on("data", (chunk: Buffer) => {
      state.buffer = Buffer.concat([state.buffer, chunk]);
      for (const { opcode, text } of takeFrames(state)) {
        if (opcode === 8) {
          socket.end();
          return;
        }
        if (opcode !== 1) continue;
        const [joinRef, ref, topic, event, payload] = JSON.parse(text) as [
          string | null,
          string | null,
          string,
          string,
          Record<string, unknown>,
        ];
        if (ref !== null) {
          send([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]);
        }
        if (event === "phx_join" && isRunner && topic.startsWith("runner:")) {
          onRunnerJoined(send, topic);
        }
        if (event === "register" && isRunner && topic.startsWith("runner:")) {
          runnerRegisters.push(payload);
        }
        if (event === "phx_join" && !isRunner && topic.startsWith("wrapper:")) {
          wrapperJoins.set(topic, payload);
          send([joinRef, null, topic, "persona_prompt", { version: "0", prompt: "gate persona prompt" }]);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { server, port: address.port, sockets, wrapperJoins, runnerUpgrades, runnerRegisters };
}

function waitFor(
  read: () => string,
  pattern: RegExp,
  child: ChildProcess,
  ms: number,
): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = pattern.exec(read());
      if (match !== null) {
        clearInterval(timer);
        resolve(match);
      } else if (child.exitCode !== null || Date.now() - started > ms) {
        clearInterval(timer);
        reject(new Error(`no ${pattern} in runner output:\n${read()}`));
      }
    }, 50);
  });
}

type Signal = 0 | NodeJS.Signals;
type SignalBackend = (pid: number, signal: Signal) => unknown;

function isAlive(rawPid: unknown, signal: SignalBackend = (pid, value) => process.kill(pid, value)): boolean {
  const pid = requirePositiveSafePid(rawPid);
  try {
    signal(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalPid(
  rawPid: unknown,
  signalValue: NodeJS.Signals,
  signal: SignalBackend = (pid, value) => process.kill(pid, value),
): void {
  const pid = requirePositiveSafePid(rawPid);
  try {
    signal(pid, signalValue);
  } catch {
    // The wrapper can exit between the liveness check and cleanup signal.
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const RUNNER_CLOSE_DEADLINE_MS = 15_000;

async function waitUntil(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await sleep(100);
  return done();
}

/** Stops the runner this test started: SIGTERM to the held child, SIGKILL
 *  only once the close deadline has passed. Returns every way the stop fell
 *  short, so a slow or stuck shutdown fails the test instead of passing. */
async function stopRunner(
  runner: ChildProcess,
  closed: Promise<void>,
  hasClosed: () => boolean,
): Promise<string[]> {
  const failures: string[] = [];
  if (hasClosed()) return failures;
  runner.kill("SIGTERM");
  await Promise.race([closed, sleep(RUNNER_CLOSE_DEADLINE_MS)]);
  if (hasClosed()) return failures;
  failures.push(`runner did not close within ${RUNNER_CLOSE_DEADLINE_MS}ms of SIGTERM`);
  runner.kill("SIGKILL");
  await Promise.race([closed, sleep(5_000)]);
  if (!hasClosed()) failures.push("runner did not close after SIGKILL");
  return failures;
}

/** Every wrapper pid the test saw must be gone once the runner has closed.
 *  Survivors are SIGKILLed by pid (they are descendants of the runner this
 *  test started, named by their own startup lines) and awaited. */
async function verifyWrappersGone(pids: Set<number>): Promise<string[]> {
  const failures: string[] = [];
  await waitUntil(() => ![...pids].some((pid) => isAlive(pid)), 10_000);
  const alive = [...pids].filter((pid) => isAlive(pid));
  if (alive.length === 0) return failures;
  failures.push(`wrapper pids outlived the runner: ${alive.join(",")}`);
  for (const pid of alive) {
    signalPid(pid, "SIGKILL");
  }
  if (!(await waitUntil(() => !alive.some((pid) => isAlive(pid)), 5_000))) {
    failures.push(`wrapper pids survived SIGKILL: ${alive.filter((pid) => isAlive(pid)).join(",")}`);
  }
  return failures;
}

/** The runner this test starts leads its own process group (`detached: true`),
 *  so its pgid is its pid and the group holds only its descendants that did not
 *  start a session or group themselves. Subtrees started detached on purpose
 *  (the Antigravity `agy` spawn, the Grok ACP probe) are separate groups that
 *  nothing here waits for or kills; this test starts neither. */
interface RunnerGroup {
  readonly pgid: number;
  /** True once the last probe said the group is empty (or not ours). No signal
   *  of any kind is sent to the pgid after that: the number may be reused. */
  ended: boolean;
  settling?: Promise<GroupOutcome> | undefined;
}
interface GroupOutcome {
  emptyAfterMs: number | null;
  failures: string[];
}
type GroupKill = (target: number, signal: 0 | "SIGKILL") => unknown;
interface SettleOptions {
  waitMs?: number;
  killWaitMs?: number;
  pollMs?: number;
  kill?: GroupKill;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const GROUP_WAIT_MS = 10_000;
const GROUP_KILL_WAIT_MS = 5_000;
const GROUP_POLL_MS = 25;
const defaultGroupKill: GroupKill = (target, signal) => process.kill(target, signal);

function requireGroupPid(raw: unknown): number {
  const pid = requirePositiveSafePid(raw);
  if (pid <= 1) throw new RangeError("a process group id must be greater than 1");
  return pid;
}

function openRunnerGroup(rawPid: unknown): RunnerGroup {
  return { pgid: requireGroupPid(rawPid), ended: false };
}

/** Waits for the runner's process group to empty, then SIGKILLs it at most once
 *  per call if it does not within `waitMs`. A group that still answers after
 *  that SIGKILL is not ended (it was not proven empty), so a later call may send
 *  one more; that is safe because POSIX does not reuse a process ID while a
 *  process group with that ID exists. The only target ever signalled is
 *  `-pgid`, with signal 0 or SIGKILL. ESRCH from a probe or from the SIGKILL
 *  ends it for good;
 *  any other error (EPERM) means a member is not ours, which only happens after
 *  the pgid was reused, so nothing is killed. Accepted residual: the group can
 *  empty and its number be reused between a successful probe and the SIGKILL.
 *  A zombie member answers signal 0; orphans were reaped within about 20 ms
 *  where this was measured. Calls on an ended group make no signal calls, and a
 *  call made while another is running joins it. */
function settleRunnerGroup(group: RunnerGroup, options: SettleOptions = {}): Promise<GroupOutcome> {
  if (group.settling !== undefined) return group.settling;
  const run = runSettle(group, options).finally(() => {
    if (!group.ended) group.settling = undefined;
  });
  group.settling = run;
  return run;
}

async function runSettle(group: RunnerGroup, options: SettleOptions): Promise<GroupOutcome> {
  const pgid = requireGroupPid(group.pgid);
  const kill = options.kill ?? defaultGroupKill;
  const now = options.now ?? Date.now;
  const nap = options.sleep ?? sleep;
  const waitMs = options.waitMs ?? GROUP_WAIT_MS;
  const killWaitMs = options.killWaitMs ?? GROUP_KILL_WAIT_MS;
  const pollMs = options.pollMs ?? GROUP_POLL_MS;
  const started = now();
  const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
  const done = (failures: string[], empty: boolean): GroupOutcome => {
    group.ended = true;
    return { emptyAfterMs: empty ? now() - started : null, failures };
  };
  const notOurs = `runner process group ${pgid} is not owned by this test; nothing was killed`;
  let killedAt: number | undefined;
  for (;;) {
    try {
      kill(-pgid, 0);
    } catch (error) {
      if (codeOf(error) !== "ESRCH") return done([notOurs], false);
      return done(
        killedAt === undefined
          ? []
          : ["runner process group members survived the wait and were SIGKILLed"],
        true,
      );
    }
    if (killedAt !== undefined) {
      if (now() - killedAt >= killWaitMs) {
        return { emptyAfterMs: null, failures: ["runner process group members survived SIGKILL"] };
      }
    } else if (now() - started >= waitMs) {
      killedAt = now();
      try {
        kill(-pgid, "SIGKILL");
      } catch (error) {
        if (codeOf(error) === "ESRCH") return done([], true);
        return done([notOurs], false);
      }
      continue;
    }
    await nap(pollMs);
  }
}

/** Removes the fixture only after the runner's process group is gone, so no
 *  descendant can write into it. `rmSync` retries only its last `rmdir` and never
 *  re-scans, so retrying cannot stand in for the wait. */
async function removeFixtureAfterGroup(
  root: string,
  group: RunnerGroup,
  options: SettleOptions = {},
): Promise<GroupOutcome> {
  const outcome = await settleRunnerGroup(group, options);
  const failures = [...outcome.failures];
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    failures.push(`fixture removal failed: ${String(error)}`);
  }
  return { emptyAfterMs: outcome.emptyAfterMs, failures };
}

// An aborted body (Vitest timeout, an escaping error) never reaches its own
// cleanup. A hard kill of the worker or a SIGINT that skips this hook still
// leaves the runner, wrappers and CLI running; that is an accepted residual for
// local aborts. The checks are outside the helper on purpose.
const liveGroups = new Set<RunnerGroup>();
afterAll(async () => {
  for (const group of liveGroups) {
    if (!group.ended) await settleRunnerGroup(group, { waitMs: 0 });
  }
});

// Retired variables (issue #1483) are set in the runner's environment, which
// every wrapper inherits, with values that differ from the file and from the
// defaults. The file leaves codex.turn_watchdog_inactivity_ms out, so a
// wrapper that still read the inherited variable would report it; the file's
// codex.approval_axis true must win over the old variable's "0".
const RETIRED_VARIABLES = {
  KAOIRO_CLAUDE_TURN_WATCHDOG_INACTIVITY_MS: "150000",
  KAOIRO_CODEX_TURN_WATCHDOG_INACTIVITY_MS: "240000",
  KAOIRO_CODEX_APPROVAL_AXIS: "0",
};

describe("default composition (issue #469)", () => {
  it.each([
    { name: "config only", retired: false },
    { name: "retired variables set", retired: true },
  ])(
    "$name: the runner relays file settings that the real Claude, Codex and Antigravity wrappers' consumers report they received",
    async ({ retired }) => {
      const root = mkdtempSync(join(tmpdir(), "ao-469-gate-"));
      const configPath = join(root, "runner.config.json");
      let output = "";
      let runner: ChildProcess | undefined;
      let runnerGroup: RunnerGroup | undefined;
      let runnerClosed = false;
      let closed: Promise<void> = Promise.resolve();
      let primary: unknown;
      const wrapperPids = new Set<number>();
      const endpoint = await startEndpoint((send, topic) => {
        for (const engine of ["claude-code", "codex", "antigravity"]) {
          send([
            null,
            null,
            topic,
            "spawn",
            {
              version: "0",
              agent_id: `gate.${engine}`,
              persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
              cwd: root,
              engine,
            },
          ]);
        }
      });
      try {
        // A stand-in `agy` so the runner accepts an Antigravity launch.
        const agy = join(root, "agy");
        writeFileSync(agy, "#!/bin/sh\nexit 0\n");
        chmodSync(agy, 0o755);
        writeFileSync(
          configPath,
          JSON.stringify({
            host_id: "gate-host",
            server_url: `ws://127.0.0.1:${endpoint.port}/runner`,
            cwd_allowlist: [root],
            capabilities: ["claude-code", "codex", "antigravity"],
            permission_timeout_ms: 7000,
            claude_code: {
              yield_claim_timeout_ms: 1500,
              pending_receipt_root_timeout_ms: 2500,
              urgent_overtake_limit: 3,
              folds_per_turn: 5,
              turn_watchdog_inactivity_ms: 120_000,
              turn_watchdog_abort_grace_ms: 4000,
              phase2_delivery: true,
            },
            codex: {
              auth_mode: "chatgpt",
              chatgpt_plan: "pro",
              backend: "app-server",
              approval_axis: true,
              ...(retired ? {} : {
                turn_watchdog_inactivity_ms: 90_000,
                turn_watchdog_model_wait_ms: 80_000,
              }),
              turn_watchdog_abort_grace_ms: 3000,
            },
            antigravity: {
              auth: "google-cloud-sign-in",
              cli_path: agy,
              turn_watchdog_inactivity_ms: 80_000,
              turn_watchdog_abort_grace_ms: 5000,
              tool_timeout_ms: 2000,
              epoch_idle_ms: 3000,
            },
          }),
        );
        // No KAOIRO_* overrides in the "config only" case; settings come from
        // the config file. Limit Git transports so CLI plugin discovery cannot outlive shutdown
        // while waiting on external network traffic.
        const started = spawn(
          process.execPath,
          ["--import", tsxLoader, "src/kaoiro.ts", "runner", configPath],
          {
            cwd: runnerRoot,
            env: {
              PATH: process.env.PATH ?? "",
              HOME: root,
              GIT_ALLOW_PROTOCOL: "file",
              ...(retired ? RETIRED_VARIABLES : {}),
            },
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          },
        );
        runner = started;
        if (started.pid !== undefined) {
          runnerGroup = openRunnerGroup(started.pid);
          liveGroups.add(runnerGroup);
        }
        closed = new Promise<void>((resolve) =>
          started.once("close", () => {
            runnerClosed = true;
            resolve();
          }),
        );
        started.stdout?.on("data", (chunk) => (output += String(chunk)));
        started.stderr?.on("data", (chunk) => (output += String(chunk)));

        const lineFor = async (pattern: RegExp): Promise<RegExpExecArray> =>
          waitFor(() => output, pattern, started, 60_000);
        // "consumers" lines are printed by each wrapper after it has completed
        // the join handshake and constructed its host, watchdog and permission
        // broker, from the values those objects hold. "behaviour" lines are the
        // resolver's own output and carry each value's source.
        const claude = await lineFor(/\[kaoiro\] claude consumers: pid=(\d+) ([^\n]*)\n/);
        const codex = await lineFor(/\[kaoiro\] codex consumers: pid=(\d+) ([^\n]*)\n/);
        const antigravity = await lineFor(
          /\[kaoiro\] antigravity consumers: pid=(\d+) ([^\n]*)\n/,
        );
        for (const found of [claude, codex, antigravity]) {
          const pid = requirePositiveSafePid(found[1]);
          if (pid > 1) wrapperPids.add(pid);
        }
        if (!retired) {
          expect(claude[2]).toBe(
            "yield_claim_timeout_ms=1500 pending_receipt_root_timeout_ms=2500 " +
              "urgent_overtake_limit=3 folds_per_turn=5 " +
              "turn_watchdog_inactivity_ms=120000 turn_watchdog_abort_grace_ms=4000 " +
              "permission_broker_timeout_ms=7000",
          );
          expect(codex[2]).toBe(
            "turn_watchdog_inactivity_ms=90000 turn_watchdog_abort_grace_ms=3000 " +
              "permission_broker_timeout_ms=7000 operator_steer=on approval_axis=on " +
              "approval_deadline_ms=7000 approval_inactivity_limit_ms=90000",
          );
          // antigravity.epoch_idle_ms is accepted and ignored: set in the config
          // above, reported on neither Antigravity line.
          expect(antigravity[2]).toBe(
            "turn_watchdog_inactivity_ms=80000 turn_watchdog_abort_grace_ms=5000 " +
              "tool_timeout_ms=2000 host_abort_grace_ms=5000 " +
              "permission_broker_timeout_ms=7000",
          );

          // The flags are consumed by what each wrapper advertises at join: the
          // echo that the real server acts on.
          expect(endpoint.wrapperJoins.get("wrapper:gate.claude-code")?.inter_agent_delivery_modes)
            .toEqual({ version: "v1", early: "fold", yield: "tool_boundary", stage_reports: true });
          expect(endpoint.wrapperJoins.get("wrapper:gate.codex")?.operator_input_modes)
            .toEqual({ version: "v1", early: "steer" });
        } else {
          // W3: the flag the Codex wrapper used to read before the file.
          expect(codex[2]).toContain(" approval_axis=on ");
        }

        const claudeBehaviour = await lineFor(
          /\[kaoiro\] claude behaviour: pid=\d+ ([^\n]*)\n/,
        );
        const codexBehaviour = await lineFor(/\[kaoiro\] codex behaviour: pid=\d+ ([^\n]*)\n/);
        const antigravityBehaviour = await lineFor(
          /\[kaoiro\] antigravity behaviour: pid=\d+ ([^\n]*)\n/,
        );
        expect(claudeBehaviour[1]).toBe(
          "turn_watchdog_inactivity_ms=120000(config) turn_watchdog_abort_grace_ms=4000(config) " +
            "permission_timeout_ms=7000",
        );
        // W1: Claude has the key in the file, so the file value wins over the
        // retired variable. W2: Codex lacks it, so the default applies.
        expect(codexBehaviour[1]).toBe(
          (retired
            ? "turn_watchdog_inactivity_ms=1800000(default) "
            : "turn_watchdog_inactivity_ms=90000(config) ") +
            "turn_watchdog_abort_grace_ms=3000(config) permission_timeout_ms=7000 " +
            (retired ? "turn_watchdog_model_wait_ms=300000(default)"
              : "turn_watchdog_model_wait_ms=80000(config)"),
        );
        expect(antigravityBehaviour[1]).toBe(
          "turn_watchdog_inactivity_ms=80000(config) turn_watchdog_abort_grace_ms=5000(config) " +
            "permission_timeout_ms=7000 tool_timeout_ms=2000(config)",
        );
      } catch (error) {
        primary = error;
      }
      // Cleanup runs on success and on assertion failure alike. Wrapper pids
      // come only from the wrappers' own startup lines.
      const failures: string[] = [];
      if (runner !== undefined) {
        failures.push(...(await stopRunner(runner, closed, () => runnerClosed)));
      }
      for (const match of output.matchAll(
        /\[kaoiro\] (?:claude|codex|antigravity) (?:behaviour|consumers): pid=(\d+) /g,
      )) {
        const pid = requirePositiveSafePid(match[1]);
        if (pid > 1) wrapperPids.add(pid);
      }
      failures.push(...(await verifyWrappersGone(wrapperPids)));
      for (const socket of endpoint.sockets) socket.destroy();
      await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
      let groupNote = "";
      if (runnerGroup !== undefined) {
        const removed = await removeFixtureAfterGroup(root, runnerGroup);
        failures.push(...removed.failures);
        groupNote =
          removed.emptyAfterMs === null
            ? ""
            : `; runner process group empty after ${removed.emptyAfterMs} ms`;
      } else {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch (error) {
          failures.push(`fixture removal failed: ${String(error)}`);
        }
      }
      const report =
        failures.length === 0
          ? `[cleanup] runner closed; wrapper pids [${[...wrapperPids].join(",")}] gone${groupNote}`
          : `[cleanup] ${failures.join("; ")}`;
      if (primary !== undefined) {
        if (primary instanceof Error) primary.message += `\n${report}`;
        throw primary;
      }
      expect(failures, report).toEqual([]);
      console.info(report);
    },
    180_000,
  );
});

const CREDENTIAL_NAMES = [
  "KAOIRO_RUNNER_TOKEN",
  "KAOIRO_RUNNER_TOKENS",
  "KAOIRO_LAUNCHER_RUNNER_TOKENS",
];
const ADC_NAMES = ["AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS"];
const UNRELATED_ENV = "KAOIRO_TEST_UNRELATED_ENV";
const PLANTED_TOKEN = "fixture-runner-credential-not-a-secret";
const RECORDS_ENV = "KAOIRO_TEST_CHILD_RECORDS";

// Both recorders write which credential names a process holds, one file per
// process.

// Preloaded into every Node process below the runner. tsx also runs preloads
// in its loader threads, where an exit would stop the runner before it starts.
const NODE_RECORDER = `const { isMainThread } = require("node:worker_threads");
if (isMainThread) {
  const fs = require("node:fs");
  const path = require("node:path");
  // Every process starts the same entry, so the subcommand is the role.
  const role = process.argv.slice(2, 5).join(" ");
  const present = ${JSON.stringify(CREDENTIAL_NAMES)}.filter((name) => Object.hasOwn(process.env, name));
  const adc = ${JSON.stringify(ADC_NAMES)}.filter((name) => Object.hasOwn(process.env, name));
  const unrelated = process.env.${UNRELATED_ENV} === "keep-me";
  const file = path.join(process.env.${RECORDS_ENV}, String(process.pid));
  fs.writeFileSync(file + ".tmp", JSON.stringify({ role, present, adc, unrelated }));
  fs.renameSync(file + ".tmp", file + ".json");
  // The runner keeps running; a wrapper or a probe stops before its own code.
  if (!role.startsWith("runner ")) process.exit(0);
}
`;

// Stands in for engine CLIs on PATH: grok is probed; codex traps any unexpected doctor call.
const SHELL_RECORDER = `#!/bin/sh
dir=$${RECORDS_ENV}
present=
for name in ${CREDENTIAL_NAMES.join(" ")}; do
  eval "[ -n \\"\\\${$name+x}\\" ]" && present="$present\\"$name\\","
done
adc=
for name in ${ADC_NAMES.join(" ")}; do
  eval "[ -n \\"\\\${$name+x}\\" ]" && adc="$adc\\"$name\\","
done
unrelated=false
[ "\${${UNRELATED_ENV}:-}" = "keep-me" ] && unrelated=true
printf '{"role":"%s %s","present":[%s],"adc":[%s],"unrelated":%s}' "$(basename "$0")" "$1" "\${present%,}" "\${adc%,}" "$unrelated" > "$dir/$$.tmp"
mv "$dir/$$.tmp" "$dir/$$.json"
if [ "$(basename "$0")" = external ] && [ "$1" = describe ]; then
  printf '%s\n' '{"version":1,"id":"external","models":[],"operations":{"version":1,"spawn":true}}'
fi
exit 0
`;

interface ChildRecord {
  role: string;
  present: string[];
  adc: string[];
  unrelated: boolean;
}

// One child per way the runner builds a child environment.
const RECORDED_CHILDREN: Array<{ name: string; matches: (role: string) => boolean }> = [
  { name: "Claude wrapper", matches: (role) => role === "wrapper claude-code run" },
  { name: "Claude probe", matches: (role) => role === "wrapper claude-code probe" },
  { name: "Grok probe", matches: (role) => role === "grok --no-auto-update" },
];

describe("runner credential (issue #1169)", () => {
  it(
    "starts a wrapper and the engine probes without the runner's credential, and keeps sending it to the server",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "kaoiro-1169-gate-"));
      const records = join(root, "records");
      const bin = join(root, "bin");
      const scratchTmp = join(root, "tmp");
      for (const dir of [records, bin, scratchTmp]) mkdirSync(dir);
      const preload = join(root, "recorder.cjs");
      writeFileSync(preload, NODE_RECORDER);
      for (const name of ["codex", "grok", "muse", "agy", "external"]) {
        writeFileSync(join(bin, name), SHELL_RECORDER);
        chmodSync(join(bin, name), 0o755);
      }
      const configPath = join(root, "runner.config.json");
      const keyPath = join(root, "adc-fixture");
      writeFileSync(keyPath, "fixture");
      const readRecords = (): ChildRecord[] =>
        readdirSync(records)
          .filter((name) => name.endsWith(".json"))
          .map((name) => JSON.parse(readFileSync(join(records, name), "utf8")) as ChildRecord);
      const tokenOf = (upgrade: number): string | null => {
        const url = endpoint.runnerUpgrades[upgrade]?.url;
        return url === undefined ? null : new URL(url, "ws://endpoint").searchParams.get("token");
      };

      let joins = 0;
      let output = "";
      let stderrOutput = "";
      let runner: ChildProcess | undefined;
      let runnerGroup: RunnerGroup | undefined;
      let runnerClosed = false;
      let closed: Promise<void> = Promise.resolve();
      let primary: unknown;
      const problems: string[] = [];
      const endpoint = await startEndpoint((send, topic) => {
        joins += 1;
        // Only the first join starts children, so the run has one shape.
        if (joins > 1) return;
        send([null, null, topic, "spawn", {
          version: "0",
          agent_id: "gate.claude-code",
          persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
          cwd: root,
          engine: "claude-code",
        }]);
        for (const engine of ["antigravity", "external"]) {
          send([null, null, topic, "spawn", {
            version: "0", agent_id: `gate.${engine}`,
            persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", cwd: root, engine,
          }]);
        }
        send([null, null, topic, "spawn", {
          version: "0", agent_id: "gate.antigravity-restore",
          persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", cwd: root,
          engine: "antigravity", apply_resume_snapshot: true,
        }]);
        send([null, null, topic, "refresh_engine_catalog", {
          engine: "claude-code",
          request_id: "gate-1169",
          force: true,
        }]);
      });
      try {
        const baseConfig = {
          host_id: "fixture-host",
          server_url: `ws://127.0.0.1:${endpoint.port}/runner`,
          cwd_allowlist: [root],
          capabilities: ["claude-code", "codex", "grok", "muse", "antigravity", "external"],
          antigravity: { auth: "google-cloud-adc", cli_path: join(bin, "agy") },
          external_engines: [{ id: "external", command: [join(bin, "external")] }],
        };
        const codexModelsOf = (register: Record<string, unknown>): unknown[] | undefined => {
          const engines = register.engines as Array<{ id: string; models: unknown[] }> | undefined;
          return engines?.find((engine) => engine.id === "codex")?.models;
        };
        const codexRecords = () =>
          readRecords().filter((record) => record.role.startsWith("codex "));
        const warningCount = () =>
          stderrOutput.split(CODEX_AUTH_MODE_UNSET_WARNING).length - 1;
        // No `codex.auth_mode`: startup resolves "unknown" with guidance and never starts `codex doctor`.
        writeFileSync(configPath, JSON.stringify(baseConfig));
        const started = spawn(
          process.execPath,
          ["--import", tsxLoader, "src/kaoiro.ts", "runner", configPath],
          {
            cwd: runnerRoot,
            env: {
              PATH: `${bin}:${process.env.PATH ?? ""}`,
              HOME: root,
              TMPDIR: scratchTmp,
              NODE_OPTIONS: `--require=${preload}`,
              [RECORDS_ENV]: records,
              [UNRELATED_ENV]: "keep-me",
              AGY_ADC_AUTH: "true",
              GOOGLE_APPLICATION_CREDENTIALS: keyPath,
              KAOIRO_RUNNER_TOKEN: PLANTED_TOKEN,
              KAOIRO_RUNNER_TOKENS: `fixture-host:${PLANTED_TOKEN}`,
              KAOIRO_LAUNCHER_RUNNER_TOKENS: `fixture-host:${PLANTED_TOKEN}`,
            },
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          },
        );
        runner = started;
        started.stdout?.on("data", (chunk) => (output += String(chunk)));
        started.stderr?.on("data", (chunk) => {
          const text = String(chunk);
          output += text;
          stderrOutput += text;
        });
        if (started.pid !== undefined) {
          runnerGroup = openRunnerGroup(started.pid);
          liveGroups.add(runnerGroup);
        }
        closed = new Promise<void>((resolve) =>
          started.once("close", () => {
            runnerClosed = true;
            resolve();
          }),
        );

        if (!(await waitUntil(() => joins >= 1 || runnerClosed, 60_000)) || joins < 1) {
          throw new Error(`the runner never joined the endpoint:\n${output}`);
        }
        if (tokenOf(0) !== PLANTED_TOKEN) problems.push("first connection: the token is not in the connect URL");

        // Positive control: the recorder sees the names where they are.
        const own = readRecords().filter((record) => record.role.startsWith("runner "));
        if (
          own.length !== 1 ||
          own[0]!.present.join() !== CREDENTIAL_NAMES.join() ||
          own[0]!.adc.join() !== ADC_NAMES.join() ||
          !own[0]!.unrelated
        ) {
          problems.push(`runner: expected one record with every name, got ${JSON.stringify(own)}`);
        }

        const adcRoles: Array<{ role: string; expected: string[]; minCount?: number }> = [
          { role: "wrapper claude-code run", expected: [] },
          { role: "wrapper claude-code probe", expected: [] },
          { role: "grok --no-auto-update", expected: [] },
          { role: "muse serve", expected: [] },
          { role: "external describe", expected: [] },
          { role: "external run", expected: [] },
          { role: "wrapper antigravity run", expected: ADC_NAMES, minCount: 2 },
          { role: "agy models", expected: ADC_NAMES },
          { role: "agy --version", expected: ADC_NAMES },
        ];
        await waitUntil(() => adcRoles.every(({ role, minCount = 1 }) =>
          readRecords().filter((record) => record.role === role).length >= minCount), 60_000);
        for (const { role, expected, minCount = 1 } of adcRoles) {
          const found = readRecords().filter((record) => record.role === role);
          if (found.length < minCount) {
            problems.push(`${role}: expected >= ${minCount} ADC record(s), got ${found.length}`);
          }
          for (const record of found) {
            if (record.adc.join() !== expected.join()) {
              problems.push(`${role}: unexpected ADC names ${record.adc.join()}`);
            }
            if (record.present.length > 0) {
              problems.push(`${role}: holds runner credential [${record.present.join()}]`);
            }
            if (!record.unrelated) {
              problems.push(`${role}: missing unrelated env marker`);
            }
          }
        }

        const recordsOf = (child: (typeof RECORDED_CHILDREN)[number]) =>
          readRecords().filter((record) => child.matches(record.role));
        if (!(await waitUntil(() => endpoint.runnerRegisters.length >= 1, 30_000))) {
          problems.push("startup: no register received");
        } else {
          const initialModels = codexModelsOf(endpoint.runnerRegisters[0]!);
          if (!Array.isArray(initialModels) || initialModels.length !== 0) {
            problems.push(`startup: expected empty codex models, got ${JSON.stringify(initialModels)}`);
          }
        }
        if (!(await waitUntil(() => warningCount() >= 1, 30_000))) {
          problems.push("startup: missing unset codex.auth_mode guidance warning");
        } else if (warningCount() !== 1) {
          problems.push(`startup: expected 1 guidance warning, got ${warningCount()}`);
        }
        if (codexRecords().length > 0) {
          problems.push(`startup: unexpected codex child ${JSON.stringify(codexRecords())}`);
        }

        await waitUntil(() => RECORDED_CHILDREN.every((child) => recordsOf(child).length > 0), 60_000);
        for (const child of RECORDED_CHILDREN) {
          const found = recordsOf(child);
          if (found.length === 0) problems.push(`${child.name}: no record`);
          for (const record of found) {
            if (record.present.length > 0) problems.push(`${child.name}: holds [${record.present.join()}]`);
          }
        }

        // Saving host settings keeps the credential-bearing connection and startup catalog.
        writeFileSync(configPath, JSON.stringify({
          ...baseConfig, codex: { auth_mode: "apikey" },
        }));
        if (!(await waitUntil(() => output.split("Runner config saves take effect").length >= 3, 10_000))) {
          problems.push("save: missing restart reminder");
        }
        if (endpoint.runnerRegisters.some(r => (codexModelsOf(r)?.length ?? 0) > 0)) {
          problems.push("save: startup Codex catalog changed");
        }
        if (warningCount() !== 1 || codexRecords().length !== 0) {
          problems.push("save: unexpected Codex guidance or process");
        }

        // A dropped socket reconnects the way a server restart does: the same
        // client socket, with the params it was built with.
        endpoint.runnerUpgrades[0]?.socket.destroy();
        if (!(await waitUntil(() => joins >= 2, 30_000))) {
          problems.push("reconnection: the runner did not join again");
        } else if (tokenOf(endpoint.runnerUpgrades.length - 1) !== PLANTED_TOKEN) {
          problems.push("reconnection: the token is not in the connect URL");
        }
        if (codexRecords().length > 0) {
          problems.push(`final: unexpected codex child ${JSON.stringify(codexRecords())}`);
        }
      } catch (error) {
        primary = error;
      }
      const failures: string[] = [];
      if (runner !== undefined) {
        failures.push(...(await stopRunner(runner, closed, () => runnerClosed)));
      }
      for (const socket of endpoint.sockets) socket.destroy();
      await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
      if (runnerGroup !== undefined) {
        failures.push(...(await removeFixtureAfterGroup(root, runnerGroup)).failures);
      } else {
        rmSync(root, { recursive: true, force: true });
      }
      const report = failures.length === 0 ? "[cleanup] runner closed" : `[cleanup] ${failures.join("; ")}`;
      if (primary !== undefined) {
        if (primary instanceof Error) primary.message += `\n${report}`;
        throw primary;
      }
      expect([...problems, ...failures]).toEqual([]);
    },
    180_000,
  );

  it(
    "isolates gemini-api-key secrets from probes, wrapper configs, stderr, and sibling engines across the production runner",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "kaoiro-1333-comp-"));
      const records = join(root, "records");
      const bin = join(root, "bin");
      const scratchTmp = join(root, "tmp");
      for (const dir of [records, bin, scratchTmp]) mkdirSync(dir);
      const secretKey = "fixture-runner-comp-secret-1333";
      const keyFile = join(root, "gemini-api-key");
      writeFileSync(keyFile, `${secretKey}\n`);
      chmodSync(keyFile, 0o600);

      const gkNodeRecorder = `const { isMainThread } = require("node:worker_threads");
if (isMainThread) {
  const fs = require("node:fs");
  const path = require("node:path");
  const role = process.argv.slice(2, 5).join(" ");
  const hasGeminiKey = Object.hasOwn(process.env, "GEMINI_API_KEY");
  const geminiKey = process.env.GEMINI_API_KEY ?? null;
  let launchConfig = null;
  const cfgPath = process.argv.slice(2).find((a) => a.endsWith(".json") && !a.endsWith("runner.config.json"));
  if (cfgPath) {
    try { launchConfig = fs.readFileSync(cfgPath, "utf8"); } catch {}
  }
  const file = path.join(process.env.${RECORDS_ENV}, String(process.pid));
  fs.writeFileSync(file + ".tmp", JSON.stringify({ role, hasGeminiKey, geminiKey, launchConfig }));
  fs.renameSync(file + ".tmp", file + ".json");
  if (!role.startsWith("runner ")) process.exit(0);
}
`;
      const gkShellRecorder = `#!/bin/sh
dir=$${RECORDS_ENV}
has_key=false
[ -n "\${GEMINI_API_KEY+x}" ] && has_key=true
escaped_args=$(printf '%s' "$*" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')
printf '{"role":"%s","args":"%s","hasGeminiKey":%s,"geminiKey":"%s"}' "$(basename "$0")" "$escaped_args" "$has_key" "\${GEMINI_API_KEY:-}" > "$dir/$$.tmp"
mv "$dir/$$.tmp" "$dir/$$.json"
if [ "$(basename "$0")" = agy ] && [ "$3" = "models" ]; then
  printf 'gemini-3.6-flash-high\\tGemini 3.6 Flash High\\n'
fi
if [ "$(basename "$0")" = external ] && [ "$1" = describe ]; then
  printf '%s\\n' '{"version":1,"id":"external","models":[],"operations":{"version":1,"spawn":true}}'
fi
exit 0
`;
      const preload = join(root, "recorder.cjs");
      writeFileSync(preload, gkNodeRecorder);
      for (const name of ["codex", "grok", "muse", "agy", "external"]) {
        writeFileSync(join(bin, name), gkShellRecorder);
        chmodSync(join(bin, name), 0o755);
      }
      const configPath = join(root, "runner.config.json");
      let joins = 0;
      let output = "";
      let stderrOutput = "";
      let runner: ChildProcess | undefined;
      let runnerGroup: RunnerGroup | undefined;
      let runnerClosed = false;
      let closed: Promise<void> = Promise.resolve();
      let primary: unknown;
      const problems: string[] = [];

      interface GkRecord {
        role: string;
        args?: string;
        hasGeminiKey: boolean;
        geminiKey: string | null;
        launchConfig?: string | null;
      }
      const readGkRecords = (): GkRecord[] =>
        readdirSync(records)
          .filter((name) => name.endsWith(".json"))
          .map((name) => JSON.parse(readFileSync(join(records, name), "utf8")) as GkRecord);

      const endpoint = await startEndpoint((send, topic) => {
        joins += 1;
        if (joins > 1) return;
        for (const engine of ["claude-code", "antigravity", "external"]) {
          send([null, null, topic, "spawn", {
            version: "0",
            agent_id: `gk.${engine}`,
            persona: { id: "p", name: "P", sprite_set: "p" },
            display_name: "P",
            cwd: root,
            engine,
          }]);
        }
      });

      try {
        writeFileSync(configPath, JSON.stringify({
          host_id: "fixture-gk-host",
          server_url: `ws://127.0.0.1:${endpoint.port}/runner`,
          cwd_allowlist: [root],
          capabilities: ["claude-code", "codex", "grok", "muse", "antigravity", "external"],
          codex: { auth_mode: "apikey" },
          antigravity: {
            auth: "gemini-api-key",
            api_key_file: keyFile,
            cli_path: join(bin, "agy"),
          },
          external_engines: [{ id: "external", command: [join(bin, "external")] }],
        }));
        const builtEntry = fileURLToPath(new URL("../dist/kaoiro.js", import.meta.url));
        const started = spawn(
          process.execPath,
          [builtEntry, "runner", configPath],
          {
            cwd: runnerRoot,
            env: {
              PATH: `${bin}:${process.env.PATH ?? ""}`,
              HOME: root,
              TMPDIR: scratchTmp,
              NODE_OPTIONS: `--require=${preload}`,
              [RECORDS_ENV]: records,
              KAOIRO_RUNNER_TOKEN: PLANTED_TOKEN,
              KAOIRO_RUNNER_TOKENS: `fixture-gk-host:${PLANTED_TOKEN}`,
              KAOIRO_LAUNCHER_RUNNER_TOKENS: `fixture-gk-host:${PLANTED_TOKEN}`,
            },
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          },
        );
        runner = started;
        started.stdout?.on("data", (chunk) => (output += String(chunk)));
        started.stderr?.on("data", (chunk) => {
          const text = String(chunk);
          output += text;
          stderrOutput += text;
        });
        if (started.pid !== undefined) {
          runnerGroup = openRunnerGroup(started.pid);
          liveGroups.add(runnerGroup);
        }
        closed = new Promise<void>((resolve) =>
          started.once("close", () => {
            runnerClosed = true;
            resolve();
          }),
        );

        const ready = await waitUntil(
          () => {
            const recs = readGkRecords();
            return (
              recs.some((r) => r.role === "wrapper antigravity run") &&
              recs.some((r) => r.role === "wrapper claude-code run") &&
              recs.some((r) => r.role === "external") &&
              recs.some((r) => r.role === "agy" && (r.args ?? "").includes("models")) &&
              recs.some((r) => r.role === "agy" && (r.args ?? "") === "--version")
            );
          },
          60_000,
        );
        if (!ready) {
          problems.push(`timed out waiting for records; got=${JSON.stringify(readGkRecords())} output=${output}`);
        }

        const recs = readGkRecords();
        const modelsRec = recs.find((r) => r.role === "agy" && (r.args ?? "").includes("models"));
        if (
          !modelsRec ||
          modelsRec.args !== '--settings {"modelProvider":"gemini"} models' ||
          !modelsRec.hasGeminiKey ||
          modelsRec.geminiKey !== "kaoiro-probe-dummy"
        ) {
          problems.push(`unexpected agy models probe record: ${JSON.stringify(modelsRec)}`);
        }

        for (const rec of recs) {
          if (rec === modelsRec) continue;
          if (rec.hasGeminiKey) {
            problems.push(`${rec.role} unexpectedly received GEMINI_API_KEY`);
          }
        }
        const agyWrapper = recs.find((r) => r.role === "wrapper antigravity run");
        const parsedAgyCfg = agyWrapper?.launchConfig
          ? (JSON.parse(agyWrapper.launchConfig) as Record<string, unknown>)
          : {};
        if (parsedAgyCfg.antigravity_api_key_file !== keyFile) {
          problems.push(`antigravity launch config missing api_key_file: ${agyWrapper?.launchConfig}`);
        }
        const claudeWrapper = recs.find((r) => r.role === "wrapper claude-code run");
        if (claudeWrapper?.launchConfig?.includes("antigravity_api_key_file")) {
          problems.push("claude launch config unexpectedly received antigravity_api_key_file");
        }
        if (output.includes(secretKey) || stderrOutput.includes(secretKey)) {
          problems.push("secretKey leaked to runner stdout/stderr");
        }
        for (const rec of recs) {
          if (rec.launchConfig?.includes(secretKey)) {
            problems.push(`secretKey leaked into launchConfig for ${rec.role}`);
          }
        }
      } catch (error) {
        primary = error;
      }
      const failures: string[] = [];
      if (runner !== undefined) {
        failures.push(...(await stopRunner(runner, closed, () => runnerClosed)));
      }
      for (const socket of endpoint.sockets) socket.destroy();
      await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
      if (runnerGroup !== undefined) {
        failures.push(...(await removeFixtureAfterGroup(root, runnerGroup)).failures);
      } else {
        rmSync(root, { recursive: true, force: true });
      }
      if (primary !== undefined) throw primary;
      expect([...problems, ...failures]).toEqual([]);
    },
    180_000,
  );
});

describe("PID signal helpers", () => {
  it("rejects invalid observed PIDs before a signal backend is called", () => {
    const calls: Array<[number, Signal]> = [];
    const fakeSignal: SignalBackend = (pid, signal) => { calls.push([pid, signal]); };
    for (const invalid of ["", "  ", "0", "-1", "1.5", "NaN", "Infinity", "1e3", "9007199254740992", 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => isAlive(invalid, fakeSignal)).toThrow(RangeError);
      expect(() => signalPid(invalid, "SIGKILL", fakeSignal)).toThrow(RangeError);
      expect(calls).toEqual([]);
    }
    expect(isAlive("42", fakeSignal)).toBe(true);
    signalPid("42", "SIGKILL", fakeSignal);
    expect(calls).toEqual([[42, 0], [42, "SIGKILL"]]);
  });
});

describe("runner group signal helper (fake backend)", () => {
  const errno = (code: string) => Object.assign(new Error(code), { code });
  const PG = 4242;
  function scripted(behaviour: { afterKill?: "gone" | "alive" | "EPERM"; first?: "alive" | "EPERM"; kill?: "ok" | "ESRCH" | "EPERM" } = {}) {
    const calls: Array<[number, 0 | "SIGKILL"]> = [];
    let killed = false;
    const kill: GroupKill = (target, signal) => {
      calls.push([target, signal]);
      if (signal === "SIGKILL") {
        killed = true;
        if (behaviour.kill === "ESRCH") throw errno("ESRCH");
        if (behaviour.kill === "EPERM") throw errno("EPERM");
        return;
      }
      if (!killed && behaviour.first === "EPERM") throw errno("EPERM");
      if (killed && behaviour.afterKill === "gone") throw errno("ESRCH");
      if (killed && behaviour.afterKill === "EPERM") throw errno("EPERM");
    };
    let clock = 0;
    return { calls, options: { kill, now: () => clock, sleep: async (ms: number) => { clock += ms; }, waitMs: 100, killWaitMs: 100, pollMs: 50 } };
  }
  const sigkills = (calls: Array<[number, 0 | "SIGKILL"]>) => calls.filter(([, signal]) => signal === "SIGKILL").length;

  it("rejects group ids that could reach the caller's own group or init before any signal", async () => {
    for (const bad of [0, 1, -1, Number.NaN, undefined, null, "12abc", "", 1.5, 2 ** 53]) {
      expect(() => openRunnerGroup(bad), String(bad)).toThrow(RangeError);
      const fake = scripted();
      await expect(settleRunnerGroup({ pgid: bad as number, ended: false }, fake.options), String(bad)).rejects.toThrow(RangeError);
      expect(fake.calls).toEqual([]);
    }
    expect(openRunnerGroup(2).pgid).toBe(2);
  });

  it("returns without a kill when the group empties on its own", async () => {
    const fake = scripted({ afterKill: "gone" });
    let probes = 0;
    const kill: GroupKill = (target, signal) => {
      fake.calls.push([target, signal]);
      if (++probes === 3) throw errno("ESRCH");
    };
    const outcome = await settleRunnerGroup(openRunnerGroup(PG), { ...fake.options, kill });
    expect(fake.calls).toEqual([[-PG, 0], [-PG, 0], [-PG, 0]]);
    expect(outcome).toEqual({ emptyAfterMs: 100, failures: [] });
  });

  it("SIGKILLs once at the deadline, then stops at the first ESRCH", async () => {
    const fake = scripted({ afterKill: "gone" });
    const group = openRunnerGroup(PG);
    const outcome = await settleRunnerGroup(group, fake.options);
    expect(fake.calls).toEqual([[-PG, 0], [-PG, 0], [-PG, 0], [-PG, "SIGKILL"], [-PG, 0]]);
    expect(outcome.failures).toEqual(["runner process group members survived the wait and were SIGKILLed"]);
    expect(group.ended).toBe(true);
  });

  it("reports members that survive the SIGKILL and sends it only once per call", async () => {
    const fake = scripted({ afterKill: "alive" });
    const group = openRunnerGroup(PG);
    const outcome = await settleRunnerGroup(group, fake.options);
    expect(sigkills(fake.calls)).toBe(1);
    expect(outcome.failures).toEqual(["runner process group members survived SIGKILL"]);
    expect(group.ended).toBe(false);
  });

  it("treats EPERM as not ours: no kill, one failure", async () => {
    const first = scripted({ first: "EPERM" });
    const a = await settleRunnerGroup(openRunnerGroup(PG), first.options);
    expect(first.calls).toEqual([[-PG, 0]]);
    expect(a.failures).toHaveLength(1);
    expect(a.failures[0]).toMatch(/not owned/);
    const late = scripted({ afterKill: "EPERM" });
    const b = await settleRunnerGroup(openRunnerGroup(PG), late.options);
    expect(sigkills(late.calls)).toBe(1);
    expect(late.calls.at(-1)).toEqual([-PG, 0]);
    expect(b.failures).toHaveLength(1);
    expect(b.failures[0]).toMatch(/not owned/);
    const refused = scripted({ kill: "EPERM" });
    const c = await settleRunnerGroup(openRunnerGroup(PG), refused.options);
    expect(sigkills(refused.calls)).toBe(1);
    expect(refused.calls.at(-1)).toEqual([-PG, "SIGKILL"]);
    expect(c.failures[0]).toMatch(/not owned/);
  });

  it("ends at an ESRCH from the SIGKILL itself with nothing sent after it", async () => {
    const fake = scripted({ kill: "ESRCH" });
    const group = openRunnerGroup(PG);
    const outcome = await settleRunnerGroup(group, fake.options);
    expect(fake.calls.at(-1)).toEqual([-PG, "SIGKILL"]);
    expect(sigkills(fake.calls)).toBe(1);
    expect(outcome.failures).toEqual([]);
    expect(group.ended).toBe(true);
  });

  it("makes no signal call on an ended group and joins a running call", async () => {
    const fake = scripted({ afterKill: "gone" });
    const group = openRunnerGroup(PG);
    const [one, two] = await Promise.all([settleRunnerGroup(group, fake.options), settleRunnerGroup(group, fake.options)]);
    expect(two).toBe(one);
    const before = fake.calls.length;
    expect(await settleRunnerGroup(group, fake.options)).toBe(one);
    expect(fake.calls).toHaveLength(before);
    expect(sigkills(fake.calls)).toBe(1);
  });
});

describe("runner group cleanup with real processes", () => {
  // The leader leads its own group (detached) and exits at once; the grandchild it
  // leaves behind stays in the group as an orphan, like the Claude CLI does.
  const LEADER = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", process.argv[1], process.argv[2]], { stdio: "ignore" });
    process.stdout.write(String(child.pid) + "\\n");
    child.unref();
    process.exit(0);
  `;
  const LATE_WRITER = `
    const { mkdirSync, writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const root = process.argv[1];
    const end = Date.now() + 1500;
    let n = 0;
    const timer = setInterval(() => {
      if (Date.now() > end) return clearInterval(timer);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "late-" + n++), "x");
    }, 10);
  `;
  const NEVER_EXITS = "setInterval(() => {}, 1000);";

  async function orphanedGroup(grandchildSource: string, root: string): Promise<{ group: RunnerGroup; grandchild: number }> {
    const leader = spawn(process.execPath, ["-e", LEADER, grandchildSource, root], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    leader.stdout?.on("data", (chunk) => (out += String(chunk)));
    await new Promise<void>((resolve) => leader.once("close", () => resolve()));
    return { group: openRunnerGroup(leader.pid), grandchild: requirePositiveSafePid(out.trim()) };
  }

  it("waits out an orphaned late writer before removing the fixture, and nothing recreates it", async () => {
    const root = mkdtempSync(join(tmpdir(), "ao-752-late-"));
    try {
      const { group } = await orphanedGroup(LATE_WRITER, root);
      const removed = await removeFixtureAfterGroup(root, group);
      expect(removed.failures).toEqual([]);
      expect(removed.emptyAfterMs).not.toBeNull();
      expect(existsSync(root)).toBe(false);
      await sleep(500);
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("SIGKILLs the group at the deadline and reports exactly one failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "ao-752-stuck-"));
    let group: RunnerGroup | undefined;
    try {
      const orphan = await orphanedGroup(NEVER_EXITS, root);
      group = orphan.group;
      const removed = await removeFixtureAfterGroup(root, group, { waitMs: 300 });
      expect(removed.failures).toEqual(["runner process group members survived the wait and were SIGKILLed"]);
      expect(group.ended).toBe(true);
      expect(isAlive(orphan.grandchild)).toBe(false);
    } finally {
      if (group !== undefined && !group.ended) await settleRunnerGroup(group, { waitMs: 0 });
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
