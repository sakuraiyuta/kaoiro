import "../../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WrapperConfig } from "@kaoiro/agent-common";
import { askGate } from "../src/hook_client.js";
import { createTestHost, type FakeAgy, type TestHost } from "./acp_fake.js";
import { GUARD_REASON, SELF_TEST_COMMAND, guardConfig, guardDir, script, standIn } from "./guard_fixtures.js";

const hosts: TestHost[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const test of hosts.splice(0)) {
    for (const agy of test.agys) agy.exit(0);
    await test.host.close();
  }
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Recorded {
  test: TestHost;
  ends: { error?: { detail?: string } }[];
  faults: unknown[];
  denied: Record<string, unknown>[];
  logs: unknown[];
}

function setup(guards: NonNullable<WrapperConfig["antigravity_pre_tool_use_guards"]>): Recorded {
  const recorded = { ends: [], faults: [], denied: [], logs: [] } as unknown as Recorded;
  recorded.test = createTestHost({
    agent_id: "a1",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    server_url: "ws://localhost:4000",
    sandbox: "workspace-write",
    approval: "on-request",
    network_access: false,
    antigravity_pre_tool_use_guards: guards,
  } as WrapperConfig, {
    onState: () => {},
    onLog: (envelope) => recorded.logs.push(envelope),
    onTurnEnd: (info) => recorded.ends.push(info as never),
    onGateFault: (info) => recorded.faults.push(info),
    onGuardDenied: (info) => recorded.denied.push(info),
    abortGraceMs: 200,
    closeGraceMs: 50,
    preAckBoundMs: 2_000,
  });
  hosts.push(recorded.test);
  return recorded;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

async function prompted(r: Recorded): Promise<FakeAgy> {
  await waitFor(() => r.test.agys.length >= 1 && r.test.agys[0]!.promptOpen);
  return r.test.agys[0]!;
}

function scratch(): string {
  const { dir, cleanup } = guardDir();
  cleanups.push(cleanup);
  return dir;
}

/** A hook call shaped as agy sends it, with the launch's workspace paths. */
function hook(agy: FakeAgy, callId: string, name: string, args: Record<string, unknown>) {
  const custom = agy.args[agy.args.indexOf("--add-dir") + 1]!;
  return askGate(agy.env.KAOIRO_GATE_SOCKET!, agy.env.KAOIRO_GATE_NONCE!, {
    hookEventName: "PreToolUse", conversationId: agy.sessionId, stepIdx: 1, cwd: process.cwd(),
    workspacePaths: [process.cwd(), custom], toolCall: { id: callId, name, args },
  }, 10_000);
}

describe("AntigravityHost: operator guards run by kaoiro's hook (issue #1427)", () => {
  it("a guard deny is kaoiro's recorded deny for that call, so no gate fault follows", async () => {
    const dir = scratch();
    const r = setup([guardConfig(standIn(dir, "op"))]);
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r);
    const args = { CommandLine: SELF_TEST_COMMAND };
    agy.toolCall("c1", "run_command", args);
    const answer = await hook(agy, "c1", "run_command", args);
    expect(answer).toEqual({ decision: "deny", reason: "kaoiro: guard op denied" });
    // agy copies the hook's reason into the failed call's text (measured),
    // which kaoiro logs as the tool result: the guard's reason never gets there.
    agy.update({
      sessionUpdate: "tool_call_update", toolCallId: "c1", name: "run_command", status: "failed", rawInput: args,
      content: [{ type: "content", content: { type: "text", text: `tool call denied by pre-tool hook: ${"reason" in answer ? answer.reason : ""}` } }],
    });
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.faults).toEqual([]);
    expect(r.ends[0]!.error).toBeUndefined();
    expect(r.denied).toEqual([{ guard: "op" }]);
    const logged = JSON.stringify([r.logs, r.denied, r.ends]);
    expect(logged).toContain("tool call denied by pre-tool hook: kaoiro: guard op denied");
    expect(logged).not.toContain(GUARD_REASON);
    expect(logged).not.toContain("op-guard");
  });

  it("a guard with no opinion still leaves kaoiro's own deny in force", async () => {
    const dir = scratch();
    const log = join(dir, "stdin");
    const r = setup([guardConfig(standIn(dir, "op", { log }))]);
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r);
    await expect(hook(agy, "c1", "swarm", { Task: "x" })).resolves.toMatchObject({ decision: "deny" });
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ toolCall: { name: "swarm" }, workspacePaths: [process.cwd()] });
    expect(r.denied).toEqual([]);
  });

  it("records a failed guard with its failure kind", async () => {
    const dir = scratch();
    const flag = join(dir, "self-tested");
    // Passes the self-test, then fails every later call with exit 3.
    const guard = script(dir, "flaky", `#!/bin/sh
input=$(cat)
if [ -e ${flag}.b ]; then exit 3; fi
case "$input" in *kaoiro-guard-self-test*) ;; *) exit 3;; esac
if [ -e ${flag} ]; then touch ${flag}.b; exit 0; fi
touch ${flag}; printf '{"decision":"deny","reason":"op-guard (secret): x"}'
`);
    const r = setup([guardConfig(guard)]);
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r);
    await expect(hook(agy, "c1", "read_file", { Path: "a" })).resolves.toEqual({ decision: "deny", reason: "kaoiro: guard op failed: exit" });
    expect(r.denied).toEqual([{ guard: "op", failure: "exit" }]);
  });

  it("refuses the start when the self-test fails, before agy is spawned", async () => {
    const dir = scratch();
    const r = setup([guardConfig(script(dir, "silent", "#!/bin/sh\ncat >/dev/null\n"))]);
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error!.detail).toBe("antigravity_hooks_refused:guard_self_test_failed:op:a");
    expect(r.test.agys).toHaveLength(0);
  });

  it("admits a foreign PreToolUse that is a configured guard and refuses one that is not", async () => {
    const dir = scratch();
    const command = standIn(dir, "op");
    const r = setup([guardConfig(command)]);
    const operator = (cmd: string) => ({
      name: "operator", source: "/h/hooks.json",
      actions: [{ event: "SessionStart", type: "command" }, { event: "PreToolUse", matcher: "run_command", type: "command", command: cmd, timeout_seconds: 10 }],
    });
    r.test.extraHookGroups.push(operator(`${command} `));
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error!.detail).toBe("antigravity_hooks_refused:foreign_pre_tool_use:/h/hooks.json");
    r.test.extraHookGroups.length = 0;
    r.test.extraHookGroups.push(operator(command));
    await r.test.host.send("two", undefined, undefined, "t2");
    await prompted(r);
  });
});
