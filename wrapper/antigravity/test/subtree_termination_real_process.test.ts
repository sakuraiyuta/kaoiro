import "../../../scripts/test/fixtures/test-isolation.mjs";
// @vitest-environment node
// issue #379: real-OS-process pins. Everything else in this package is
// unit-tested against fake children/timers; these specifically exercise
// `#defaultSpawn`'s `detached: true` + `signalSubtree`'s `process.kill(-pid,
// signal)` against REAL processes, because that boundary cannot be faked --
// a fake child has no real process group to prove a signal reached.
//
// Shared-host safety: every pid this test creates is tracked and force-
// killed by EXACT pid in `finally` (never a pattern-based kill). Linux-only:
// `process.kill(-pid, signal)` process-group semantics are a POSIX/Linux
// guarantee here (issue #379); skip elsewhere with the reason in the
// describe name.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PermissionBroker, type WrapperConfig } from "@kaoiro/agent-common";
import { requirePositiveSafePid } from "@kaoiro/wrapper-core";
import { readPidMarker } from "../../core/test/pid_marker.js";
import { AntigravityHost, type AntigravityHostOptions } from "../src/host.js";
import { signalTarget } from "../src/subtree_termination.js";
import { writeFakeAgy } from "./fake_agy_executable.js";

const isLinux = process.platform === "linux";

function config(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return {
    agent_id: "a1",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    server_url: "ws://localhost:4000",
    sandbox: "workspace-write",
    network_access: false,
    ...overrides,
  };
}

type Signal = 0 | NodeJS.Signals;
type SignalBackend = (pid: number, signal: Signal) => unknown;

function isAlive(rawPid: unknown, signal: SignalBackend = (pid, value) => process.kill(pid, value)): boolean {
  const pid = requirePositiveSafePid(rawPid);
  try {
    signal(pid, 0);
    // The namespace init may not reap an orphaned grandchild immediately;
    // kill(pid, 0) still succeeds for that zombie even though it has exited.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const stateStart = stat.lastIndexOf(") ") + 2;
    return stateStart >= 2 && stat[stateStart] !== "Z" && stat[stateStart] !== "X";
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
}

async function waitForFile(path: string): Promise<void> {
  await waitFor(() => existsSync(path), 2_000);
}

function readPidFile(path: string, timeoutMs = 2_000): Promise<number> {
  return readPidMarker(path, timeoutMs);
}

function forceKill(rawPid: unknown, signal: SignalBackend = (pid, value) => process.kill(pid, value)): void {
  if (rawPid === undefined) return;
  const pid = requirePositiveSafePid(rawPid);
  try {
    signal(pid, "SIGKILL");
  } catch {
    // Already gone -- fine.
  }
}

/** A real "agy" (fixtures/fake-agy-acp.mjs) whose SUBTREE prompt starts a
 *  real grandchild that ignores SIGTERM, publishes both pids, shows a
 *  run_command that never ends, and leaves session/cancel unanswered, so the
 *  abort deadline decides. `ignoreOwnSigterm` makes the leader ignore
 *  SIGTERM too. */
function writeFixture(
  root: string,
  options: { ignoreOwnSigterm: boolean; ignoreCancel?: boolean },
): { executable: string; selfPidFile: string; grandchildPidFile: string; grandchildReadyFile: string } {
  const selfPidFile = join(root, "self.pid");
  const grandchildPidFile = join(root, "grandchild.pid");
  const grandchildReadyFile = join(root, "grandchild.ready");
  // The grandchild writes its ready marker right after registering its
  // SIGTERM handler, so no signal races a not-yet-registered handler.
  const grandchildScript = join(root, "grandchild.mjs");
  writeFileSync(grandchildScript, `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(grandchildReadyFile)}, "");
setInterval(() => {}, 1_000);
`);
  const executable = writeFakeAgy(root, {
    env: {
      FAKE_AGY_PID_FILE: selfPidFile,
      FAKE_AGY_GRANDCHILD: grandchildScript,
      FAKE_AGY_GRANDCHILD_PID_FILE: grandchildPidFile,
      FAKE_AGY_IGNORE_TERM: options.ignoreOwnSigterm ? "1" : "0",
      FAKE_AGY_IGNORE_CANCEL: options.ignoreCancel === false ? "0" : "1",
    },
  });
  return { executable, selfPidFile, grandchildPidFile, grandchildReadyFile };
}

// Every test awaits `host.close()` in its `finally`: a host that is still
// retiring can send a late SIGKILL, which the next test's process-wide
// `process.kill` spy would record as its own.
function hostHarness(
  agyPath: string,
  options: {
    abortGraceMs?: number;
    spawn?: AntigravityHostOptions["spawn"];
    signalTarget?: AntigravityHostOptions["signalTarget"];
  } = {},
) {
  const cfg = config();
  const host = new AntigravityHost(cfg, {
    cwd: process.cwd(),
    appendSystemPrompt: "persona",
    permissionBroker: new PermissionBroker({ config: cfg, send: () => {} }),
    onState: () => {},
    agyPath,
    probeModels: async () => null,
    ...(options.abortGraceMs === undefined ? {} : { abortGraceMs: options.abortGraceMs }),
    ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    ...(options.signalTarget === undefined ? {} : { signalTarget: options.signalTarget }),
  } satisfies AntigravityHostOptions);
  return { host };
}

describe.skipIf(!isLinux)("Antigravity subtree termination against real processes (issue #379, Linux-only)", () => {
  it("interrupt() cancels; when agy does not answer, the abort deadline kills a real parent + grandchild that both ignore SIGTERM, as a group (pins 1 + 5)", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-signal-test-subtree-"));
    const { executable, selfPidFile, grandchildPidFile, grandchildReadyFile } =
      writeFixture(root, { ignoreOwnSigterm: true });
    const { host } = hostHarness(executable, { abortGraceMs: 300 });
    let selfPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      void host.send("SUBTREE");
      await waitForFile(grandchildReadyFile);
      selfPid = await readPidFile(selfPidFile);
      grandchildPid = await readPidFile(grandchildPidFile);
      expect(isAlive(selfPid)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      await host.interrupt();
      // Only a cancel was sent; nothing dies before the grace elapses.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(isAlive(selfPid)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);
      // After the grace, the group SIGKILL must reach both.
      await waitFor(() => !isAlive(selfPid!) && !isAlive(grandchildPid!), 2_000);
    } finally {
      forceKill(selfPid);
      forceKill(grandchildPid);
      await host.close();
      rmSync(root, { force: true, recursive: true });
    }
  }, 10_000);

  it("negative control: WITHOUT a detached spawn, the grandchild survives the leader's death (proves the assertion depends on the process group)", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-signal-test-subtree-negctl-"));
    const { executable, selfPidFile, grandchildPidFile, grandchildReadyFile } =
      writeFixture(root, { ignoreOwnSigterm: false });
    // Direct PID delivery models the single-process path. Without detached
    // spawn, the grandchild is outside that target and must survive.
    const { host } = hostHarness(executable, {
      abortGraceMs: 300,
      spawn: (command, args, opts) =>
        spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] }) as never,
      signalTarget: (target, _destination, signal) => signalTarget(target, "pid", signal),
    });
    let selfPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      void host.send("SUBTREE");
      await waitForFile(grandchildReadyFile);
      selfPid = await readPidFile(selfPidFile);
      grandchildPid = await readPidFile(grandchildPidFile);

      await host.interrupt();
      // The deadline's SIGKILL goes to the leader's pid only.
      await waitFor(() => !isAlive(selfPid!), 2_000);
      // The grandchild was never in a group `signalSubtree` could target
      // (no detached spawn) and was never itself signalled -- it survives.
      expect(isAlive(grandchildPid)).toBe(true);
    } finally {
      forceKill(selfPid);
      forceKill(grandchildPid);
      await host.close();
      rmSync(root, { force: true, recursive: true });
    }
  }, 10_000);

  it("a child that answers the cancel and exits on the retirement SIGTERM never receives a SIGKILL (pin 2)", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-signal-test-subtree-clean-"));
    const selfPidFile = join(root, "self.pid");
    const executable = writeFakeAgy(root, { env: { FAKE_AGY_PID_FILE: selfPidFile } });
    const { host } = hostHarness(executable, { abortGraceMs: 300 });
    // SIGKILL is uncatchable, so the fixture cannot self-report receiving
    // one; a passthrough spy on the real `process.kill` is the only vantage
    // point that sees whether the escalation stayed silent for a real exit.
    const killSpy = vi.spyOn(process, "kill");
    try {
      const sent = host.send("BLOCK");
      const selfPid = await readPidFile(selfPidFile, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await host.interrupt();
      await sent;
      await waitFor(() => !isAlive(selfPid), 2_000);
      // Well past the 300 ms grace: the escalation must not have fired.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const sigkillCalls = killSpy.mock.calls.filter((call) => call[1] === "SIGKILL");
      expect(sigkillCalls).toEqual([]);
    } finally {
      killSpy.mockRestore();
      await host.close();
      rmSync(root, { force: true, recursive: true });
    }
  }, 10_000);
});

describe("PID signal helpers", () => {
  it("rejects invalid observed PIDs before either signal backend is called", () => {
    const calls: Array<[number, Signal]> = [];
    const fakeSignal: SignalBackend = (pid, signal) => {
      calls.push([pid, signal]);
      if (signal === 0) throw Object.assign(new Error("missing"), { code: "ESRCH" });
    };
    for (const invalid of ["", "  ", "0", "-1", "1.5", "NaN", "Infinity", "1e3", "9007199254740992", 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => isAlive(invalid, fakeSignal)).toThrow(RangeError);
      expect(() => forceKill(invalid, fakeSignal)).toThrow(RangeError);
      expect(calls).toEqual([]);
    }
    expect(isAlive(42, fakeSignal)).toBe(false);
    forceKill(42, fakeSignal);
    expect(calls).toEqual([[42, 0], [42, "SIGKILL"]]);
    expect(() => forceKill(undefined, fakeSignal)).not.toThrow();
    expect(calls).toHaveLength(2);
  });
});
