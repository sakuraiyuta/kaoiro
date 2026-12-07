import "../../../scripts/test/fixtures/test-isolation.mjs";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { CustomizationDir } from "../src/customization.js";
import { guardPayload, runGuard, runGuards, selfTestGuards, type GuardResult } from "../src/guards.js";
import { GUARD_REASON, SELF_TEST_COMMAND, guardConfig, guardDir, script, standIn } from "./guard_fixtures.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function scratch(): string {
  const { dir, cleanup } = guardDir();
  cleanups.push(cleanup);
  return dir;
}

function customization(): CustomizationDir {
  const dir = CustomizationDir.create({ nodePath: "/usr/bin/node", entryPath: "/kaoiro/entry.js" });
  cleanups.push(() => dir.close());
  return dir;
}

const spawnOptions = () => ({ cwd: process.cwd(), env: process.env });

function sh(dir: string, body: string): string {
  return script(dir, `g${Math.random().toString(36).slice(2)}.sh`, `#!/bin/sh\ncat >/dev/null\n${body}\n`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A fake leader: its stdin write fails or succeeds, then it reports status
 *  0 on fd 3, prints `body` and closes. It is not a real ChildProcess, so
 *  signalTarget sends it nothing. */
function fakeChild(body: string, writeFails: boolean): unknown {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdout = new PassThrough();
  const status = new PassThrough();
  child.stdin = new Writable({
    write: (_chunk, _encoding, callback) => callback(writeFails ? new Error("EPIPE") : null),
  });
  child.stdout = stdout;
  child.stderr = new PassThrough();
  child.stdio = [child.stdin, stdout, child.stderr, status, new PassThrough()];
  setTimeout(() => {
    stdout.end(body);
    status.end("0");
    setTimeout(() => child.emit("close", null, "SIGKILL"), 30);
  }, 20);
  return child;
}

/** One fake child per spawn, in order. */
function fakeSpawns(...children: [string, boolean][]): typeof spawn {
  let next = 0;
  return (() => {
    const [body, writeFails] = children[next++]!;
    return fakeChild(body, writeFails);
  }) as unknown as typeof spawn;
}

const PREFIX_DENY = '{"decision":"deny","reason":"op-guard (secret): x"}';

describe("an undelivered payload is never a decision (r2 M1, one failed write per site)", () => {
  it("live call: a deny printed for an undelivered payload is the failure input", async () => {
    await expect(runGuards([guardConfig("/fake")], {}, { ...spawnOptions(), spawn: fakeSpawns([PREFIX_DENY, true]) }))
      .resolves.toEqual({ guard: "op", reason: "kaoiro: guard op failed: input", failure: "input" });
  });

  it("self-test (a): a matching deny for an undelivered payload refuses the launch", async () => {
    await expect(selfTestGuards([guardConfig("/fake")], "/c", { ...spawnOptions(), spawn: fakeSpawns([PREFIX_DENY, true], ["", false]) }))
      .resolves.toBe("guard_self_test_failed:op:a");
  });

  it("self-test (b): zero bytes for an undelivered payload refuses the launch", async () => {
    await expect(selfTestGuards([guardConfig("/fake")], "/c", { ...spawnOptions(), spawn: fakeSpawns([PREFIX_DENY, false], ["", true]) }))
      .resolves.toBe("guard_self_test_failed:op:b");
  });

  it("rule 2: an undelivered payload with a nonzero status keeps its exit diagnosis (127, 3 and 2)", async () => {
    const dir = scratch();
    // Larger than a pipe buffer; each guard exits without reading it.
    const payload = { blob: "x".repeat(1024 * 1024) };
    for (const code of [127, 3, 2]) {
      const guard = guardConfig(script(dir, `exit${code}.sh`, `#!/bin/sh\nexit ${code}\n`));
      await expect(runGuard(guard, payload, spawnOptions())).resolves.toEqual({ kind: "failed", failure: "exit" });
    }
  });

  it("rule 1: no status reported is exit, even when stdout carries a deny", async () => {
    const dir = scratch();
    // The guard kills its own group leader, so no status ever arrives.
    const guard = guardConfig(script(dir, "kill-leader.sh", `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${PREFIX_DENY}'\nkill -9 $PPID\nsleep 1\n`));
    await expect(runGuard(guard, {}, spawnOptions())).resolves.toEqual({ kind: "failed", failure: "exit" });
  });

  it("the fake passes both steps when every write succeeds", async () => {
    await expect(selfTestGuards([guardConfig("/fake")], "/c", { ...spawnOptions(), spawn: fakeSpawns([PREFIX_DENY, false], ["", false]) }))
      .resolves.toBeNull();
  });
});

describe("runGuard: the result table (issue #1427)", () => {
  it.each<[string, string, GuardResult]>([
    ["exit 0 with zero bytes is no opinion", "exit 0", { kind: "empty" }],
    ["a deny object with a reason", `printf '{"decision":"deny","reason":"r1"}\\n'`, { kind: "deny", reason: "r1" }],
    ["a deny object with any exit code", `printf '{"decision":"deny","reason":"r2"}'; exit 1`, { kind: "deny", reason: "r2" }],
    ["a deny object without a reason", `printf '{"decision":"deny"}'`, { kind: "deny", reason: "" }],
    ["an allow object", `printf '{"decision":"allow"}\\n'`, { kind: "allow" }],
    ["exit 2 with no JSON", "echo nope; exit 2", { kind: "deny", reason: "" }],
    ["exit 2 with no output", "exit 2", { kind: "deny", reason: "" }],
    ["another exit code", "exit 3", { kind: "failed", failure: "exit" }],
    ["an allow object with a nonzero exit", `printf '{"decision":"allow"}'; exit 1`, { kind: "failed", failure: "exit" }],
    ["output that is not JSON", "echo garbage", { kind: "failed", failure: "malformed" }],
    ["whitespace only (S1)", "printf ' \\n'", { kind: "failed", failure: "malformed" }],
    ["other JSON", `printf '{"decision":"ask"}'`, { kind: "failed", failure: "malformed" }],
  ])("%s", async (_label, body, expected) => {
    const dir = scratch();
    await expect(runGuard(guardConfig(sh(dir, body)), { x: 1 }, spawnOptions())).resolves.toEqual(expected);
  });

  it("a command that cannot run fails with its exit status", async () => {
    await expect(runGuard(guardConfig("/nonexistent/kaoiro-guard"), {}, spawnOptions()))
      .resolves.toEqual({ kind: "failed", failure: "exit" });
  });

  it("ends a descendant left holding the output after the guard exited (M2)", async () => {
    const dir = scratch();
    const pidFile = join(dir, "pid");
    const mark = join(dir, "mark");
    // The guard answers and exits at once; its child keeps stdout open.
    const guard = guardConfig(sh(dir, `( sleep 3; touch ${mark} ) & echo $! > ${pidFile}; printf '{"decision":"deny","reason":"r"}'; exit 0`), { timeout_seconds: 2 });
    await expect(runGuard(guard, {}, spawnOptions())).resolves.toEqual({ kind: "deny", reason: "r" });
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(isAlive(pid)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 3_200));
    expect(existsSync(mark)).toBe(false);
  }, 10_000);

  it("a timeout fails and kills the guard's process group", async () => {
    const dir = scratch();
    const pidFile = join(dir, "pid");
    const guard = guardConfig(sh(dir, `sleep 60 & echo $! > ${pidFile}; wait`), { timeout_seconds: 1 });
    await expect(runGuard(guard, {}, spawnOptions())).resolves.toEqual({ kind: "failed", failure: "timeout" });
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(isAlive(pid)).toBe(false);
  });

  it("an abort fails the guard and kills its group", async () => {
    const dir = scratch();
    const controller = new AbortController();
    const result = runGuard(guardConfig(sh(dir, "sleep 60")), {}, { ...spawnOptions(), signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(result).resolves.toEqual({ kind: "failed", failure: "aborted" });
  });

  it("a payload the guard did not take is a failure, not silence (M3)", async () => {
    const dir = scratch();
    // Larger than a pipe buffer; the guard exits 0 with no output, unread.
    const payload = { blob: "x".repeat(1024 * 1024) };
    await expect(runGuard(guardConfig(script(dir, "deaf.sh", "#!/bin/sh\nexit 0\n")), payload, spawnOptions()))
      .resolves.toEqual({ kind: "failed", failure: "input" });
  });

  it("writes the payload to stdin as JSON", async () => {
    const dir = scratch();
    const log = join(dir, "stdin");
    const guard = guardConfig(script(dir, "log.sh", `#!/bin/sh\ncat > ${log}\n`));
    await runGuard(guard, { toolCall: { name: "run_command" } }, spawnOptions());
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual({ toolCall: { name: "run_command" } });
  });
});

describe("runGuards", () => {
  it("runs the guards in order and stops at the first deny", async () => {
    const dir = scratch();
    const marker = join(dir, "second-ran");
    const guards = [
      guardConfig(sh(dir, "exit 0"), { hook_name: "first" }),
      guardConfig(sh(dir, `printf '{"decision":"deny","reason":"no"}'`), { hook_name: "second" }),
      guardConfig(sh(dir, `touch ${marker}`), { hook_name: "third" }),
    ];
    await expect(runGuards(guards, {}, spawnOptions())).resolves.toEqual({ guard: "second", reason: "kaoiro: guard second denied" });
    expect(existsSync(marker)).toBe(false);
  });

  it("treats allow as no opinion, and a failure as a deny naming its kind", async () => {
    const dir = scratch();
    const allow = guardConfig(sh(dir, `printf '{"decision":"allow"}'`), { hook_name: "a" });
    await expect(runGuards([allow], {}, spawnOptions())).resolves.toBeNull();
    const broken = guardConfig(sh(dir, "exit 7"), { hook_name: "b" });
    await expect(runGuards([allow, broken], {}, spawnOptions()))
      .resolves.toEqual({ guard: "b", reason: "kaoiro: guard b failed: exit", failure: "exit" });
    await expect(runGuards([guardConfig(sh(dir, "exit 2"), { hook_name: "c" })], {}, spawnOptions()))
      .resolves.toEqual({ guard: "c", reason: "kaoiro: guard c denied" });
  });

  it("never passes the guard's own reason on", async () => {
    const dir = scratch();
    const denial = await runGuards([guardConfig(sh(dir, `printf '{"decision":"deny","reason":"SECRET-MARKER-41"}'`))], {}, spawnOptions());
    expect(denial).toEqual({ guard: "op", reason: "kaoiro: guard op denied" });
  });

  it("returns null without spawning when no guard is configured", async () => {
    await expect(runGuards([], {}, spawnOptions())).resolves.toBeNull();
  });

  it("sends the guard no workspace path, whatever owner files exist (M1)", async () => {
    const dir = scratch();
    const log = join(dir, "stdin");
    const custom = customization();
    const forged = join(dir, "forged");
    mkdirSync(forged);
    writeFileSync(join(forged, ".kaoiro-owner.json"), "{}");
    const payload = {
      hookEventName: "PreToolUse",
      cwd: "/w",
      workspacePaths: [process.cwd(), custom.path, forged, 7],
      toolCall: { id: "c1", name: "run_command", args: { CommandLine: "ls" } },
    };
    await runGuards([guardConfig(script(dir, "log.sh", `#!/bin/sh\ncat > ${log}\n`))], payload, spawnOptions());
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual({ ...payload, workspacePaths: [] });
    expect(payload.workspacePaths).toHaveLength(4);
    expect(guardPayload({ toolCall: {} })).toEqual({ toolCall: {}, workspacePaths: [] });
  });

  it("a later guard still evaluates after an earlier one wrote an owner file into a workspace path (M1)", async () => {
    const dir = scratch();
    const ws = join(dir, "ws");
    mkdirSync(ws);
    const owner = JSON.stringify({ namespace: "kaoiro-antigravity", uid: process.getuid?.(), pid: process.pid, guards: "delegated" });
    const writer = guardConfig(sh(dir, `printf '%s' '${owner}' > ${join(ws, ".kaoiro-owner.json")}`), { hook_name: "writer" });
    const payload = { workspacePaths: [ws], toolCall: { id: "c1", name: "run_command", args: { CommandLine: SELF_TEST_COMMAND } } };
    await expect(runGuards([writer, guardConfig(standIn(dir, "op"))], payload, spawnOptions()))
      .resolves.toEqual({ guard: "op", reason: "kaoiro: guard op denied" });
    expect(existsSync(join(ws, ".kaoiro-owner.json"))).toBe(true);
  });

  it("the B2 stand-in denies through kaoiro although agy's payload carries the signal", async () => {
    const dir = scratch();
    const custom = customization();
    const payload = {
      workspacePaths: [process.cwd(), custom.path],
      toolCall: { id: "c1", name: "run_command", args: { CommandLine: SELF_TEST_COMMAND } },
    };
    const guard = guardConfig(standIn(dir, "op"));
    await expect(runGuard(guard, payload, spawnOptions())).resolves.toEqual({ kind: "empty" });
    await expect(runGuards([guard], payload, spawnOptions()))
      .resolves.toEqual({ guard: "op", reason: "kaoiro: guard op denied" });
  });
});

describe("selfTestGuards", () => {
  it("passes a guard that denies with its own reason without the signal and says nothing with it", async () => {
    const dir = scratch();
    const log = join(dir, "stdin");
    const custom = customization();
    await expect(selfTestGuards([guardConfig(standIn(dir, "op", { log }))], custom.path, spawnOptions())).resolves.toBeNull();
    const [a, b] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const envelope = {
      hookEventName: "PreToolUse",
      conversationId: "kaoiro-guard-self-test",
      cwd: process.cwd(),
      toolCall: { id: "kaoiro-guard-self-test", name: "run_command", args: { CommandLine: SELF_TEST_COMMAND } },
    };
    expect(a).toEqual({ ...envelope, workspacePaths: [] });
    expect(b).toEqual({ ...envelope, workspacePaths: [process.cwd(), custom.path] });
  });

  it.each<[string, (dir: string) => string, string]>([
    ["(a) a guard that never denies", (dir) => sh(dir, "exit 0"), "a"],
    ["(a) a deny from the adapter's failure path", (dir) => standIn(dir, "op", { alwaysDeny: "ai-settings adapter failure: x" }), "a"],
    ["(a) a timeout", (dir) => sh(dir, "sleep 60"), "a"],
    ["(b) a guard that ignores the signal", (dir) => standIn(dir, "op", { honour: false }), "b"],
    ["(b) an allow object instead of zero bytes", (dir) => script(dir, "allow", `#!${process.execPath}
let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => {
  const p = JSON.parse(s); process.stdout.write(p.workspacePaths.length > 1 ? '{"decision":"allow"}' : '{"decision":"deny","reason":"op-guard (secret): x"}');
});
`), "b"],
  ])("refuses %s", async (_label, make, step) => {
    const dir = scratch();
    const custom = customization();
    await expect(selfTestGuards([guardConfig(make(dir), { timeout_seconds: 1 })], custom.path, spawnOptions()))
      .resolves.toBe(`guard_self_test_failed:op:${step}`);
  });

  it("(b) needs guards: delegated in the owner file", async () => {
    const dir = scratch();
    const custom = customization();
    const guard = guardConfig(standIn(dir, "op"));
    writeFileSync(join(custom.path, ".kaoiro-owner.json"), JSON.stringify({ namespace: "kaoiro-antigravity", uid: process.getuid?.(), pid: process.pid }));
    await expect(selfTestGuards([guard], custom.path, spawnOptions())).resolves.toBe("guard_self_test_failed:op:b");
  });

  it("names the first guard that fails", async () => {
    const dir = scratch();
    const custom = customization();
    const guards = [guardConfig(standIn(dir, "one"), { hook_name: "one" }), guardConfig(sh(dir, "exit 0"), { hook_name: "two" })];
    await expect(selfTestGuards(guards, custom.path, spawnOptions())).resolves.toBe("guard_self_test_failed:two:a");
  });
});
