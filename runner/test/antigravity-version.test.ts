import "../../scripts/test/fixtures/test-isolation.mjs";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { requirePositiveSafePid } from "@kaoiro/wrapper-core";
import { resolveAgyVersion } from "../src/antigravity-version.js";
import { readPidMarker } from "./pid_marker.js";

type SignalBackend = (pid: number, signal: 0) => unknown;

function isAlive(rawPid: unknown, signal: SignalBackend = (pid, value) => process.kill(pid, value)): boolean {
  const pid = requirePositiveSafePid(rawPid);
  try {
    signal(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function shellPidMarkerFixture(pidFile: string): string {
  const shellQuotedPidFile = `'${pidFile.replaceAll("'", "'\\''")}'`;
  return [
    "#!/bin/sh",
    "set -eu",
    "trap '' TERM",
    `pid_file=${shellQuotedPidFile}`,
    'temporary_file="${pid_file}.tmp-$$"',
    'printf \'%s\\n\' "$$" > "$temporary_file"',
    'mv "$temporary_file" "$pid_file"',
    "exec sleep 60",
    "",
  ].join("\n");
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
}

describe("resolveAgyVersion (issue #387)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    const all = dirs.splice(0);
    const failed: string[] = [];
    const problems: Error[] = [];
    for (const dir of all) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        failed.push(dir);
        problems.push(new Error(`rmSync failed for ${dir}: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
    for (const dir of failed) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* The first failure is already recorded; the remains check below reports a dir that is still there. */
      }
    }
    const remaining = all.filter((dir) => existsSync(dir));
    for (const dir of remaining) problems.push(new Error(`temporary directory remains: ${dir}`));
    if (problems.length > 0) {
      throw new AggregateError(problems, `temporary directory cleanup: ${problems.length} problem(s): ${problems.map((p) => p.message).join("; ")}`);
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-agy-version-"));
    dirs.push(dir);
    return dir;
  }

  it("registers every temporary directory for cleanup", () => {
    const first = makeTempDir();
    const second = makeTempDir();

    expect(dirs).toEqual([first, second]);
  });

  it("uses a shell fixture that atomically publishes its PID before waiting", () => {
    expect(shellPidMarkerFixture("/tmp/fixture/pid")).toBe(
      [
        "#!/bin/sh",
        "set -eu",
        "trap '' TERM",
        "pid_file='/tmp/fixture/pid'",
        'temporary_file="${pid_file}.tmp-$$"',
        'printf \'%s\\n\' "$$" > "$temporary_file"',
        'mv "$temporary_file" "$pid_file"',
        "exec sleep 60",
        "",
      ].join("\n"),
    );
  });

  it("成功時は stdout を trim して返す", async () => {
    const dir = makeTempDir();
    const script = join(dir, "agy");
    writeFileSync(script, "#!/bin/sh\nprintf 'agy-cli 1.2.3\\n'\n");
    chmodSync(script, 0o755);

    const version = await resolveAgyVersion({ ok: true, path: script }, 5_000);
    expect(version).toBe("agy-cli 1.2.3");
  });

  it("forwards an explicit environment to the version probe", async () => {
    const dir = makeTempDir();
    const script = join(dir, "agy");
    writeFileSync(script, "#!/bin/sh\nprintf 'agy-%s\\n' \"${AGY_ADC_AUTH:-absent}\"\n");
    chmodSync(script, 0o755);

    const version = await resolveAgyVersion(
      { ok: true, path: script },
      5_000,
      undefined,
      { ...process.env, AGY_ADC_AUTH: "true" },
    );
    expect(version).toBe("agy-true");
  });

  it("issue #387 review should2: 非ゼロ終了なら null を返す", async () => {
    const dir = makeTempDir();
    const script = join(dir, "agy");
    writeFileSync(script, "#!/bin/sh\nexit 1\n");
    chmodSync(script, 0o755);

    const version = await resolveAgyVersion({ ok: true, path: script }, 5_000);
    expect(version).toBeNull();
  });

  it(
    "issue #387 review should2: watchdog が期限切れで SIGTERM を無視する子を SIGKILL で止める",
    async () => {
      const dir = makeTempDir();
      const script = join(dir, "agy");
      const pidFile = join(dir, "pid");
      writeFileSync(script, shellPidMarkerFixture(pidFile));
      chmodSync(script, 0o755);

      const t0 = performance.now();
      const version = await resolveAgyVersion({ ok: true, path: script }, 300);
      const elapsedMs = performance.now() - t0;

      // The caller must be released near the deadline, and the child that
      // ignores SIGTERM must still be killed instead of lingering.
      expect(version).toBeNull();
      expect(elapsedMs).toBeLessThan(2_000);

      const pid = await readPidMarker(pidFile, 2_000);
      await waitFor(() => !isAlive(pid), 3_000);
    },
    10_000,
  );
});

describe("Antigravity PID liveness helper", () => {
  it("rejects invalid observed PIDs before the signal-0 backend is called", () => {
    const calls: Array<[number, 0]> = [];
    const fakeSignal: SignalBackend = (pid, signal) => { calls.push([pid, signal]); };
    for (const invalid of ["", "  ", "0", "-1", "1.5", "NaN", "Infinity", "1e3", "9007199254740992", 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => isAlive(invalid, fakeSignal)).toThrow(RangeError);
      expect(calls).toEqual([]);
    }
    expect(isAlive("42", fakeSignal)).toBe(true);
    expect(calls).toEqual([[42, 0]]);
  });
});
