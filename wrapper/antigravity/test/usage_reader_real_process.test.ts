import "../../../scripts/test/fixtures/test-isolation.mjs";
// @vitest-environment node
// Real-process pins for the usage reader's default spawn: the child's stdin is
// closed, its stdout is read, and a timed-out read ends the child's whole
// process group, including a grandchild that ignores SIGTERM. A fake child has
// no process group to prove that against.
//
// Shared-host safety: every pid this test creates is force-killed by exact pid
// in `finally`. Linux-only: the process-group semantics are a Linux guarantee here.
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { requirePositiveSafePid } from "@kaoiro/wrapper-core";
import { readPidMarker } from "../../core/test/pid_marker.js";
import { UsageReader, USAGE_TIMEOUT_MS } from "../src/usage_reader.js";

const OUTPUT = JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-09T15:00:00Z" },
          ],
        },
      ],
    },
  },
});

function isAlive(rawPid: unknown): boolean {
  const pid = requirePositiveSafePid(rawPid);
  try {
    process.kill(pid, 0);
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

function forceKill(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(requirePositiveSafePid(pid), "SIGKILL");
  } catch {
    // Already gone.
  }
}

function writeScript(path: string, body: string): void {
  writeFileSync(path, `#!${process.execPath}\n${body}\n`);
  chmodSync(path, 0o755);
}

class FakeTimers {
  now = 0;
  #next = 0;
  #timers = new Map<number, { at: number; callback: () => void }>();
  set = (callback: () => void, delayMs: number): number => {
    const id = ++this.#next;
    this.#timers.set(id, { at: this.now + delayMs, callback });
    return id;
  };
  clear = (timer: unknown): void => {
    this.#timers.delete(timer as number);
  };
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.#timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      this.#timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = target;
  }
}

describe.skipIf(process.platform !== "linux")("UsageReader against real processes (Linux)", () => {
  it("runs the executable with `usage --json`, the given cwd and environment, and a closed stdin", async () => {
    const root = mkdtempSync(join(tmpdir(), "ao1340-usage-"));
    try {
      const record = join(root, "record.json");
      const executable = join(root, "agy");
      writeScript(
        executable,
        `const fs = require("node:fs");
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch (error) { stdin = "unreadable:" + error.code; }
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin, mark: process.env.USAGE_TEST_MARK ?? null, home: process.env.HOME ?? null }));
process.stdout.write(${JSON.stringify(OUTPUT)});`,
      );
      let changes = 0;
      const reader = new UsageReader({
        executable,
        cwd: root,
        childEnv: () => ({ PATH: process.env["PATH"] ?? "", USAGE_TEST_MARK: "kept" }),
        onChange: () => { changes += 1; },
      });
      const running = reader.read()!;
      // A child that waits for stdin would never end; stop it so it cannot outlive the test.
      const outcome = await Promise.race([
        running.then(() => "done"),
        new Promise<string>((resolve) => setTimeout(() => resolve("stuck"), 5_000)),
      ]);
      if (outcome === "stuck") await reader.retire();
      expect(outcome).toBe("done");
      expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
        argv: ["usage", "--json"],
        cwd: realpathSync(root),
        stdin: "",
        mark: "kept",
        home: null,
      });
      expect(reader.snapshot("gemini-4-neon")).toEqual({
        five_hour: { utilization: 0.5, resets_at: Date.parse("2026-12-09T15:00:00Z") / 1000 },
      });
      expect(changes).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends the whole process group of a read that timed out, including a child that ignores SIGTERM", async () => {
    const root = mkdtempSync(join(tmpdir(), "ao1340-usage-"));
    let selfPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      const selfPidFile = join(root, "self.pid");
      const grandchildPidFile = join(root, "grandchild.pid");
      const readyFile = join(root, "grandchild.ready");
      const grandchild = `const fs = require("node:fs");
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(readyFile)}, "");
setInterval(() => {}, 1000);`;
      const executable = join(root, "agy");
      writeScript(
        executable,
        `const fs = require("node:fs");
const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {});
const publish = (path, pid) => { fs.writeFileSync(path + ".tmp", String(pid)); fs.renameSync(path + ".tmp", path); };
const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });
publish(${JSON.stringify(selfPidFile)}, process.pid);
publish(${JSON.stringify(grandchildPidFile)}, grandchild.pid);
setInterval(() => {}, 1000);`,
      );
      const timers = new FakeTimers();
      const reader = new UsageReader({
        executable,
        cwd: root,
        childEnv: () => ({ PATH: process.env["PATH"] ?? "" }),
        onChange: () => {},
        setTimer: timers.set,
        clearTimer: timers.clear,
      });
      const running = reader.read()!;
      selfPid = await readPidMarker(selfPidFile, 5_000);
      grandchildPid = await readPidMarker(grandchildPidFile, 5_000);
      await waitFor(() => existsSync(readyFile), 5_000);

      timers.advance(USAGE_TIMEOUT_MS);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(isAlive(selfPid)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      timers.advance(1_000);
      await waitFor(() => !isAlive(selfPid) && !isAlive(grandchildPid), 5_000);
      await running;
    } finally {
      forceKill(grandchildPid);
      forceKill(selfPid);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
