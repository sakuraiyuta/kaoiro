import "../../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InterAgentTool,
  MAX_LOG_BYTES,
  classifyInterAgentError,
  type Envelope,
  type WhoamiSnapshot,
  type WrapperConfig,
} from "@kaoiro/agent-common";
import { ToolHost } from "@kaoiro/agent-common/dist/toolhost.js";
import { contextUsage } from "../src/acp_events.js";
import { nonInteractiveToolEnv } from "../src/tool_child_env.js";
import { createTestHost, fakeHookList, hookGroups, type FakeAgy, type TestHost } from "./acp_fake.js";

function config(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return {
    agent_id: "a1",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    server_url: "ws://localhost:4000",
    sandbox: "workspace-write",
    approval: "on-request",
    network_access: false,
    ...overrides,
  } as WrapperConfig;
}

async function waitFor(predicate: () => boolean, diagnostic: () => unknown = () => "", timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out: ${JSON.stringify(diagnostic())}`);
}

interface Recorded {
  test: TestHost;
  states: Envelope[];
  logs: Envelope[];
  acks: string[];
  ends: { turnToken: string; error?: { reason?: string; detail?: string }; cancellation?: unknown; terminal: boolean; undispatched?: true }[];
  rejected: { turnToken?: string; reason: string }[];
  outOfTurn: { eventKind: string; callId?: string }[];
  progress: string[];
  results(): Record<string, any>[];
}

const hosts: TestHost[] = [];

afterEach(async () => {
  for (const test of hosts.splice(0)) {
    for (const agy of test.agys) agy.exit(0);
    await test.host.close();
  }
});

function setup(overrides: Partial<WrapperConfig> = {}, options: Record<string, unknown> = {}): Recorded {
  const recorded = {
    states: [] as Envelope[],
    logs: [] as Envelope[],
    acks: [] as string[],
    ends: [] as Recorded["ends"],
    rejected: [] as Recorded["rejected"],
    outOfTurn: [] as Recorded["outOfTurn"],
    progress: [] as string[],
  } as Recorded;
  recorded.test = createTestHost(config(overrides), {
    onState: (envelope) => recorded.states.push(envelope),
    onLog: (envelope) => recorded.logs.push(envelope),
    onTurnStart: ({ turnToken }) => recorded.acks.push(turnToken),
    onTurnEnd: (info) => recorded.ends.push(info as never),
    onSendRejected: (info) => recorded.rejected.push(info),
    onOutOfTurnEvent: (info) => recorded.outOfTurn.push(info),
    onTurnProgress: ({ turnToken }) => recorded.progress.push(turnToken),
    abortGraceMs: 200,
    closeGraceMs: 50,
    preAckBoundMs: 2_000,
    ...options,
  });
  recorded.results = () => recorded.logs.filter((e) => e.type === "result").map((e) => e.payload as Record<string, any>);
  hosts.push(recorded.test);
  return recorded;
}

/** Waits for the prompt of the latest process and returns that process. */
async function prompted(r: Recorded, count = r.test.agys.length || 1): Promise<FakeAgy> {
  await waitFor(() => r.test.agys.length >= count && r.test.agys[count - 1]!.promptOpen, () => r.test.agys.map((a) => a.requests.map((q) => q.method)));
  return r.test.agys[count - 1]!;
}

it.each(["peer", "operator", "question", "permission", "skipped", "interrupt"])(
  "publishes the completion origin after %s input", async (mode) => {
    const r = setup({}, {
      prepareInput: () => mode === "skipped" ? null : undefined,
    });
    await r.test.host.send("prompt", undefined,
      mode === "operator" ? undefined : ["cid"], "turn", mode === "operator");
    if (mode !== "skipped") {
      const agy = await prompted(r);
      if (mode === "question") {
        r.test.host.setPendingQuestion({ request_id: "q", questions: [], ts: "now" });
        r.test.host.setPendingQuestion(null);
      } else if (mode === "permission") {
        r.test.host.setPendingPermission({ request_id: "p", tool_name: "tool", ts: "now" });
        r.test.host.setPendingPermission(null);
      } else if (mode === "interrupt") {
        agy.hold.add("session/cancel");
        await r.test.host.interrupt();
        await waitFor(() => agy.count("session/cancel") === 1);
      }
      agy.respond("end_turn");
    }
    await waitFor(() => r.states.some(e => e.state === "waiting_input"));
    const expected = ["peer", "permission"].includes(mode) ? "peer" : undefined;
    expect(r.states.find(e => e.state === "waiting_input")?.ext.turn_origin).toBe(expected);
    r.test.host.renameDisplayName("Renamed", 1);
    expect(r.states.at(-1)?.ext.turn_origin).toBeUndefined();
  },
);

describe("AntigravityHost over ACP: start", () => {
  it("does not bind a tool origin before the prompt write is confirmed", async () => {
    let options: Parameters<typeof ToolHost.listen>[1];
    const r = setup({}, {
      toolHostListen: async (...args: Parameters<typeof ToolHost.listen>) => {
        options = args[1];
        return ToolHost.listen(...args);
      },
    });
    r.test.onSpawn = agy => { agy.holdPromptWrite = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r);
    await waitFor(() => agy.writeHeld);
    expect(await options?.resolveOrigin?.(undefined)).toBeUndefined();
    agy.releasePromptWrite();
    await waitFor(() => r.acks.includes("t1"));
    expect((await options?.resolveOrigin?.(undefined))?.token).toBe("t1");
  });

  it("binds the tool origin to the confirmed input and retires it", async () => {
    const origins: NonNullable<Parameters<typeof ToolHost.listen>[1]>[] = [];
    const r = setup({}, {
      toolHostListen: async (...args: Parameters<typeof ToolHost.listen>) => {
        origins.push(args[1]!);
        expect(await args[1]!.resolveOrigin?.(undefined)).toBeUndefined();
        return ToolHost.listen(...args);
      },
    });
    await r.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(r, 1);
    await waitFor(() => r.acks.includes("t1"));
    const origin = await origins[0]!.resolveOrigin?.(undefined);
    expect(origin?.token).toBe("t1");
    expect(origin?.signal?.aborted).toBe(false);
    first.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(origin?.signal?.aborted).toBe(true);
    await r.test.host.send("two", undefined, undefined, "t2");
    await prompted(r, 2);
    await waitFor(() => r.acks.includes("t2"));
    expect(await origins[0]!.resolveOrigin?.(undefined)).toBeUndefined();
    expect((await origins[1]!.resolveOrigin?.(undefined))?.token).toBe("t2");
  });

  it("launches agy acp with its own tree and the mapped flags, and sets the mode before the prompt", async () => {
    const r = setup();
    await r.test.host.send("hi", undefined, undefined, "t1");
    const agy = await prompted(r);
    const custom = agy.args[agy.args.indexOf("--add-dir") + 1]!;
    expect(agy.args).toEqual(["acp", "--add-dir", custom, "--sandbox"]);
    expect(r.test.hookLists[0]).toEqual(["-p", "/hooks", "--add-dir", process.cwd(), "--add-dir", custom, "--output-format", "json"]);
    expect(JSON.parse(readFileSync(join(custom, ".agents", "hooks.json"), "utf8"))).toEqual({
      hooks: { Stop: [{ type: "command", command: "/usr/bin/node '/fake/kaoiro.js' wrapper antigravity hook", timeout: 30 }] },
    });
    expect(agy.count("initialize")).toBe(1);
    const created = agy.requests.find((q) => q.method === "session/new")!;
    expect(created.params._meta).toEqual({ antigravity: { systemPrompt: { append: "persona" } } });
    const methods = agy.requests.map((q) => q.method);
    expect(agy.modes).toEqual(["auto"]);
    expect(methods.indexOf("session/set_mode")).toBeLessThan(methods.indexOf("session/prompt"));
    expect(agy.requests.find((q) => q.method === "session/set_mode")!.params).toEqual({ sessionId: "session-1", modeId: "auto" });
    expect(agy.env.KAOIRO_GATE_SOCKET).toBeTruthy();
    expect(agy.env.CODEX_HOME).toBeUndefined();
    for (const [key, value] of Object.entries(nonInteractiveToolEnv(process.env).additions)) expect(agy.env[key]).toBe(value);
  });

  it.each([
    ["danger-full-access", "never", ["--dangerously-skip-permissions"], []],
    ["danger-full-access", "on-request", [], ["default"]],
    ["danger-full-access", "untrusted", [], ["default"]],
    ["workspace-write", "on-request", ["--sandbox"], ["auto"]],
    ["workspace-write", "never", ["--sandbox"], ["auto"]],
    ["workspace-write", "untrusted", ["--sandbox"], ["accept-edits"]],
    ["read-only", "on-request", ["--sandbox"], ["default"]],
    ["read-only", "untrusted", ["--sandbox"], ["default"]],
  ] as const)("launches %s + %s with the mapped flags and mode", async (sandbox, approval, flags, modes) => {
    const r = setup({ sandbox, approval });
    await r.test.host.send("hi");
    const agy = await prompted(r);
    expect(agy.args.slice(3)).toEqual(flags);
    expect(agy.modes).toEqual(modes);
  });

  it("sets the mode on every generation, after resume too", async () => {
    const r = setup({ approval: "untrusted" });
    await r.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(r, 1);
    first.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await r.test.host.send("two", undefined, undefined, "t2");
    const second = await prompted(r, 2);
    expect(second.count("session/resume")).toBe(1);
    expect(second.modes).toEqual(["accept-edits"]);
    const methods = second.requests.map((q) => q.method);
    expect(methods.indexOf("session/resume")).toBeLessThan(methods.indexOf("session/set_mode"));
    expect(methods.indexOf("session/set_mode")).toBeLessThan(methods.indexOf("session/prompt"));
  });

  it("a refused mode fails the start before any prompt; the selection is failed, never applied", async () => {
    const r = setup({}, { permissionSyncSupported: true, waitForPermissionSync: async () => {} });
    r.test.host.applyPermissionSync({ version: "0", control: null, next: null } as never);
    r.test.onSpawn = (agy) => agy.failRequest.set("session/set_mode", { code: -32602, message: "Invalid params" });
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(r.test.agys[0]!.count("session/prompt")).toBe(0);
    expect(r.ends[0]!.error).toMatchObject({ detail: "antigravity_mode_unavailable" });
    expect(r.ends[0]).toMatchObject({ undispatched: true, preDispatchRefusal: true });
    const control = (r.states.at(-1)!.ext as Record<string, any>).permission_control;
    expect(control).toMatchObject({ revision: 0, status: "failed", reason: "restart_failed" });
  });

  it("a refused mode with a changed tree shows the tamper, and the input still counts as undispatched", async () => {
    const r = setup({}, { permissionSyncSupported: true, waitForPermissionSync: async () => {} });
    r.test.host.applyPermissionSync({ version: "0", control: null, next: null } as never);
    r.test.onSpawn = (agy) => {
      agy.failRequest.set("session/set_mode", { code: -32602, message: "Invalid params" });
      writeFileSync(join(agy.args[agy.args.indexOf("--add-dir") + 1]!, ".agents", "hooks.json"), "{}\n");
    };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(r.test.agys[0]!.count("session/prompt")).toBe(0);
    expect(r.ends[0]).toMatchObject({ error: { detail: "antigravity_customization_tampered" }, undispatched: true, preDispatchRefusal: true });
  });

  it("runs one prompt per process and resumes the session on the next process (L4, P10)", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(r, 1);
    first.message("reply one");
    first.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await r.test.host.send("two", undefined, undefined, "t2");
    const second = await prompted(r, 2);
    expect(first.exitCode !== null || first.signalCode !== null).toBe(true);
    expect(second.count("session/new")).toBe(0);
    expect(second.requests.find((q) => q.method === "session/resume")?.params.sessionId).toBe("session-1");
    second.respond("end_turn");
    await waitFor(() => r.ends.length === 2);
    expect(r.results().map((result) => result.text)).toEqual(["reply one", ""]);
    expect(r.ends.map((end) => end.terminal)).toEqual([true, true]);
  });

  it("spawns the next process only after the previous one exited (L4)", async () => {
    const { r, clock, killed } = clocked();
    await r.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(r, 1);
    first.survivesTerm = true;
    await r.test.host.send("two", undefined, undefined, "t2");
    first.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(killed(first)).toEqual(["SIGTERM"]);
    expect(r.test.agys).toHaveLength(1);
    await clock.advance(2_000);
    expect(killed(first)).toEqual(["SIGTERM", "SIGKILL"]);
    await prompted(r, 2);
  });
});

describe("AntigravityHost over ACP: one prompt at a time (L1)", () => {
  it("writes the next prompt only after the previous one settled", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(r, 1);
    await r.test.host.send("two", undefined, undefined, "t2");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(r.test.agys.reduce((n, agy) => n + agy.count("session/prompt"), 0)).toBe(1);
    first.respond("end_turn");
    const second = await prompted(r, 2);
    expect(second.count("session/prompt")).toBe(1);
  });
});

describe("AntigravityHost over ACP: settlement and terminal states (L2)", () => {
  it("close settles the active input as stale and every queued input as closed; no process starts afterwards", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    await prompted(r, 1);
    await r.test.host.send("two", undefined, ["c2"], "t2");
    await r.test.host.close();
    expect(r.rejected).toEqual([{ turnToken: "t2", conversationIds: ["c2"], reason: "closed" }]);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", terminal: false });
    expect(r.ends[0]!.error).toBeUndefined();
    expect(r.results()).toEqual([]);
    await r.test.host.send("three", undefined, undefined, "t3");
    expect(r.rejected.at(-1)).toMatchObject({ turnToken: "t3", reason: "closed" });
    expect(r.test.agys).toHaveLength(1);
  });

  it("watchdog fail-stop kills the process group, settles queued input once and stops admission", async () => {
    const fails: unknown[] = [];
    const r = setup({}, { onWatchdogFailStop: (info: unknown) => fails.push(info) });
    await r.test.host.send("one", undefined, ["c1"], "t1");
    const agy = await prompted(r, 1);
    await r.test.host.send("two", undefined, ["c2"], "t2");
    expect(r.test.host.failStopTurnForWatchdog("t1")).toBe(true);
    expect(r.test.signals).toContainEqual({ pid: agy.pid, destination: "process_group", signal: "SIGKILL" });
    expect(r.ends).toEqual([expect.objectContaining({ turnToken: "t2", cancellation: { kind: "watchdog_fail_stop", started: false }, terminal: false })]);
    expect(fails).toEqual([{ turnToken: "t1", conversationIds: ["c1"], attribution: "exact" }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.ends).toHaveLength(1);
    await r.test.host.send("three", undefined, undefined, "t3");
    expect(r.rejected.at(-1)).toMatchObject({ turnToken: "t3", reason: "watchdog_fail_stopped" });
  });

  it("an interrupt keeps queued input; the next input runs on a new process", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(r, 1);
    await r.test.host.send("two", undefined, undefined, "t2");
    await r.test.host.interrupt();
    await waitFor(() => first.count("session/cancel") === 1);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", error: { reason: "interrupted" }, cancellation: { kind: "interrupt", reason: "interrupted" } });
    const second = await prompted(r, 2);
    second.respond("end_turn");
    await waitFor(() => r.ends.length === 2);
    expect(r.ends[1]).toMatchObject({ turnToken: "t2", terminal: true });
  });

  it("an interrupt during a held hook list writes no prompt and no ACK, settles once, and the queue continues", async () => {
    const r = setup();
    r.test.holdHookList = true;
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.hookLists.length === 1);
    await r.test.host.send("two", undefined, undefined, "t2");
    r.test.holdHookList = false;
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", error: { reason: "interrupted" } });
    expect(r.acks).not.toContain("t1");
    const agy = await prompted(r, 1);
    expect(agy.count("session/prompt")).toBe(1);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 2);
    expect(r.ends.map((end) => end.turnToken)).toEqual(["t1", "t2"]);
  });

  it("an interrupt during a held attach sends no cancel, ends the child on the abort grace and settles once", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.hold.add("session/new"); agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.requests.some((q) => q.method === "session/new") === true);
    const agy = r.test.agys[0]!;
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", error: { reason: "interrupted" } });
    expect(r.acks).toEqual([]);
    expect(agy.count("session/prompt")).toBe(0);
    expect(agy.count("session/cancel")).toBe(0);
    expect(r.test.signals.filter((s) => s.pid === agy.pid).map((s) => s.signal)).toEqual(["SIGTERM"]);
    // No prompt was handed, so the process's input stays open.
    expect(agy.stdin.destroyed).toBe(false);
    await waitFor(() => r.test.signals.some((s) => s.pid === agy.pid && s.signal === "SIGKILL"));
  });
});

describe("AntigravityHost over ACP: the window (L5)", () => {
  it("inside the window projects activity; after settlement it records kind and call ID only, and the closed gate fails the Stop hook closed", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.survivesTerm = true;
    agy.toolCall("c1", "read_file", { Path: "a.txt" });
    agy.toolDone("c1", "read_file", { Path: "a.txt" });
    agy.message("done");
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    const projected = r.logs.filter((e) => e.type === "log").map((e) => (e.payload as { kind: string }).kind);
    expect(projected).toEqual(expect.arrayContaining(["tool_use", "tool_result", "assistant"]));
    const logsBefore = r.logs.length;
    agy.toolCall("c9", "run_command", { CommandLine: "ls" });
    await waitFor(() => r.outOfTurn.length === 1);
    expect(r.outOfTurn).toEqual([{ eventKind: "tool_call", callId: "c9" }]);
    await expect(agy.stop(false)).rejects.toThrow();
    expect(r.logs.length).toBe(logsBefore);
  });

  it("shows resource-link titles in tool results through the log cap", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    const complete = (id: string, fields: Record<string, unknown>) => {
      agy.toolCall(id, "mcp_tool", {});
      agy.update({
        sessionUpdate: "tool_call_update", toolCallId: id, name: "mcp_tool",
        status: "completed", ...fields,
      });
    };
    complete("c1", {
      rawOutput: { output: "fallback" }, content: [
        { type: "content", content: { type: "text", text: "before" } },
        { type: "content", content: {
          type: "resource_link", name: "output",
          title: "Output stored at a file", uri: "file:///fixture/output",
        } },
        { type: "content", content: { type: "text", text: "after" } },
      ],
    });
    complete("c2", { rawOutput: { output: "raw output" } });
    complete("c3", { content: [{ type: "content", content: {
      type: "resource_link", name: "output",
      title: `Output stored at ${"x".repeat(MAX_LOG_BYTES)}`,
      uri: "file:///fixture/large-output",
    } }] });
    complete("c4", {
      rawOutput: { output: "raw output with a link" },
      content: [{ type: "content", content: {
        type: "resource_link", name: "output",
        title: "Output stored at a file",
        uri: "file:///fixture/output-with-raw-text",
      } }],
    });
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    const results = r.logs
      .filter(e => e.type === "log" &&
        (e.payload as { kind?: string }).kind === "tool_result")
      .map(e => e.payload as { output: string; truncated?: boolean });
    expect(results).toHaveLength(4);
    expect(results[0]?.output).toBe("before\nOutput stored at a file\nafter");
    expect(results[1]?.output).toBe("raw output");
    expect(results[2]).toMatchObject({ truncated: true });
    expect(results[2]?.output).toHaveLength(MAX_LOG_BYTES);
    expect(results[3]?.output).toBe("raw output with a link");
  });

  it("before the prompt is written, an ask is cancelled without the broker and a Stop is answered stop (L5, review r13)", async () => {
    const decide: unknown[] = [];
    const r = setup({}, {
      permissionBroker: { decide: async (...args: unknown[]) => { decide.push(args); return { allow: true }; }, close: () => {} },
    });
    r.test.onSpawn = (agy) => agy.hold.add("session/new");
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.requests.some((q) => q.method === "session/new") === true);
    const agy = r.test.agys[0]!;
    expect(await agy.ask("c1", "read_file")).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
    await expect(agy.stop(false)).resolves.toEqual({ decision: "stop" });
    expect(r.outOfTurn).toEqual([{ eventKind: "session/request_permission", callId: "c1" }]);
    expect(decide).toEqual([]);
    agy.release("session/new");
    await prompted(r, 1);
  });

  it("records another session's updates without projecting them", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "elsewhere" } }, "session-other");
    await waitFor(() => r.outOfTurn.length === 1);
    expect(r.outOfTurn[0]).toEqual({ eventKind: "other:agent_message_chunk" });
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.results()[0]?.text).toBe("");
  });

  it("records an agent request of another class by method only, inside and after the window; the SDK answers it with an error (L5)", async () => {
    const { r } = clocked();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.survivesTerm = true;
    agy.request("r1", "fs/read_text_file", { sessionId: agy.sessionId, path: "a.txt" });
    await waitFor(() => agy.responses.some((m) => m.id === "r1"));
    expect(agy.responses.find((m) => m.id === "r1")).toMatchObject({ error: { code: -32601 } });
    expect(r.outOfTurn).toEqual([{ eventKind: "other:fs/read_text_file" }]);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    agy.request("r2", "terminal/create", { sessionId: agy.sessionId, command: "ls" });
    await waitFor(() => r.outOfTurn.length === 2);
    expect(r.outOfTurn[1]).toEqual({ eventKind: "other:terminal/create" });
    expect(r.ends[0]!.error).toBeUndefined();
    expect(r.results()[0]?.text).toBe("");
  });
});

describe("AntigravityHost over ACP: the Stop answer (L10)", () => {
  it("continues while the turn's own loop reports background work, up to ten times", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    for (let i = 0; i < 10; i += 1) await expect(agy.stop(false)).resolves.toMatchObject({ decision: "continue" });
    await expect(agy.stop(false)).resolves.toEqual({ decision: "stop" });
  });

  it("answers stop for idle work, another reason, a subagent (not counted), and after a stop latched", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await expect(agy.stop(true)).resolves.toEqual({ decision: "stop" });
    await expect(agy.stop(false, agy.sessionId, "MAX_TURNS")).resolves.toEqual({ decision: "stop" });
    for (let i = 0; i < 12; i += 1) await expect(agy.stop(false, "session-sub")).resolves.toEqual({ decision: "stop" });
    for (let i = 0; i < 10; i += 1) await expect(agy.stop(false)).resolves.toMatchObject({ decision: "continue" });
    await expect(agy.stop(false)).resolves.toEqual({ decision: "stop" });
    const r2 = setup();
    await r2.test.host.send("one", undefined, undefined, "t1");
    const agy2 = await prompted(r2, 1);
    agy2.hold.add("session/cancel");
    await r2.test.host.interrupt();
    await expect(agy2.stop(false)).resolves.toEqual({ decision: "stop" });
  });

  it("refuses the start when the hook list shows another enabled Stop, naming its file (D18)", async () => {
    const r = setup();
    r.test.extraHookGroups.push({ name: "other", enabled: true, source: "/elsewhere/.agents/hooks.json", actions: [{ event: "Stop", type: "command", command: "x", timeout_seconds: 30 }] });
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error!.detail).toBe("antigravity_hooks_refused:foreign_stop_hook:/elsewhere/.agents/hooks.json");
    // Every input that ends before its prompt write begins is retired, a
    // refused hook list included (issue #1469).
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", undispatched: true });
    expect(r.test.agys).toHaveLength(0);
    r.test.extraHookGroups.length = 0;
    r.test.extraHookGroups.push({ name: "off", enabled: false, source: "/elsewhere/.agents/hooks.json", actions: [{ event: "Stop", type: "command", command: "x", timeout_seconds: 30 }] });
    await r.test.host.send("two", undefined, undefined, "t2");
    await prompted(r, 1);
  });
});

describe("AntigravityHost over ACP: delivery ACK (L7)", () => {
  it("ACKs once when the response arrives before a held write callback, and a later write failure does not withdraw it", async () => {
    for (const outcome of ["ok", "failed"] as const) {
      const r = setup();
      r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
      await r.test.host.send("one", undefined, undefined, "t1");
      const agy = await prompted(r, 1);
      expect(r.acks).toEqual([]);
      agy.respond("end_turn");
      await waitFor(() => r.ends.length === 1);
      expect(r.acks).toEqual(["t1"]);
      agy.releasePromptWrite(outcome === "failed" ? new Error("EPIPE") : undefined);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(r.acks).toEqual(["t1"]);
      expect(r.ends[0]!.error).toBeUndefined();
    }
  });

  it("ACKs once on first-seen activity while the write callback is held; later confirmations add nothing", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.message("hi");
    await waitFor(() => r.acks.length === 1);
    agy.update({ sessionUpdate: "usage_update", used: 1, size: 2 });
    agy.message("more");
    agy.releasePromptWrite();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(r.acks).toEqual(["t1"]);
  });

  it("reports a tool's intermediate update and a control update as turn progress", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.toolCall("c1", "run_command", {});
    await waitFor(() => r.progress.length === 1);
    agy.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", name: "run_command", status: "in_progress" });
    await waitFor(() => r.progress.length === 2);
    agy.update({ sessionUpdate: "usage_update", used: 1, size: 2 });
    await waitFor(() => r.progress.length === 3);
    expect(r.progress).toEqual(["t1", "t1", "t1"]);
  });

  it("an error response confirms delivery: one ACK, and the turn fails with the API error", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.fail(-32603, "boom");
    await waitFor(() => r.ends.length === 1);
    expect(r.acks).toEqual(["t1"]);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_api_error: boom", reason: "api_error" });
  });

  it("an error response that mentions 429 stays an API error (design 4.7)", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    (await prompted(r, 1)).fail(-32603, "upstream returned 429 Too Many Requests");
    await waitFor(() => r.ends.length === 1);
    const error = r.ends[0]!.error!;
    expect(error).toEqual({ detail: "antigravity_api_error: upstream returned 429 Too Many Requests", reason: "api_error" });
    expect(classifyInterAgentError(error).code).toBe("api_error");
    // Without the reason, the shared classifier reads the text as a rate limit.
    expect(classifyInterAgentError({ detail: error.detail! }).code).toBe("rate_limit");
  });

  it("a callback that returns after the pre-ACK bound settled the input changes nothing", async () => {
    const r = setup({}, { preAckBoundMs: 60, closeGraceMs: 500 });
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await waitFor(() => r.ends.length === 1);
    agy.releasePromptWrite();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.acks).toEqual([]);
    expect(r.ends).toHaveLength(1);
  });

  it("a prompt the closed connection never wrote settles as unacknowledged and unread", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.listOnAttach = false; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.count("session/new") === 1);
    const agy = r.test.agys[0]!;
    await new Promise((resolve) => setTimeout(resolve, 10));
    agy.exit(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await agy.listTools();
    await waitFor(() => r.ends.length === 1);
    expect(agy.count("session/prompt")).toBe(0);
    expect(r.acks).toEqual([]);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_delivery_unconfirmed" });
    expect(r.ends[0]).toMatchObject({ undispatched: true });
  });

  it("a control update is not a confirmation; a callback that never returns hits the pre-ACK bound", async () => {
    const r = setup({}, { preAckBoundMs: 60 });
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.update({ sessionUpdate: "session_info_update", title: "x" });
    await waitFor(() => r.ends.length === 1);
    expect(r.acks).toEqual([]);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_delivery_unconfirmed", reason: "receipt_unknown" });
    expect(r.ends[0]).not.toHaveProperty("undispatched");
    expect(r.test.signals.some((s) => s.pid === agy.pid && s.signal === "SIGTERM")).toBe(true);
  });

  it("a failed write before any confirmation settles as unacknowledged and ambiguous; it is not resent", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.releasePromptWrite(new Error("EPIPE"));
    await waitFor(() => r.ends.length === 1);
    expect(r.acks).toEqual([]);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_delivery_unconfirmed", reason: "receipt_unknown" });
    expect(r.ends[0]).not.toHaveProperty("undispatched");
    expect(agy.count("session/prompt")).toBe(1);
  });

  it("an oversized prompt whose write fails settles as ambiguous: the attempt does not depend on the metadata limit", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
    await r.test.host.send("x".repeat(4 * 1024 * 1024 + 16), undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.releasePromptWrite(new Error("EPIPE"));
    await waitFor(() => r.ends.length === 1);
    expect(r.acks).toEqual([]);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_delivery_unconfirmed", reason: "receipt_unknown" });
    expect(r.ends[0]).not.toHaveProperty("undispatched");
  });

  it("close with the callback pending settles once without an ACK; a late callback changes nothing", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await r.test.host.close();
    await waitFor(() => r.ends.length === 1);
    agy.releasePromptWrite();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(r.acks).toEqual([]);
    expect(r.ends).toHaveLength(1);
  });
});

function switching(overrides: Partial<WrapperConfig> = {}, options: Record<string, unknown> = {}) {
  const lifecycle: Record<string, any>[] = [];
  const r = setup({ max_sandbox: "danger-full-access", max_approval: "never", max_network_access: true, ...overrides } as Partial<WrapperConfig>, {
    permissionSyncSupported: true,
    onPermissionLifecycle: (event: Record<string, any>) => lifecycle.push(event),
    ...options,
  });
  const control = () => (r.states.at(-1)!.ext as Record<string, any>).permission_control as Record<string, any>;
  return { r, lifecycle, control };
}

describe("AntigravityHost over ACP: permission evidence (L8)", () => {
  it("waits for a narrower selection before the first restored prompt", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const sync = vi.fn(() => held);
    const { r } = switching({ sandbox: "danger-full-access", approval: "never", max_network_access: false },
      { waitForPermissionSync: sync });
    await r.test.host.send("first", undefined, undefined, "t1");
    await waitFor(() => sync.mock.calls.length > 0 || r.test.agys.length > 0);
    expect(r.test.agys).toHaveLength(0);
    const requested = { sandbox: "read-only", approval: "on-request", network_access: false } as const;
    const next = { revision: 1, requested };
    r.test.host.applyPermissionSync({ version: "0", next, control: {
      ...next, status: "pending", constraints: { approval: "never", enforcement: "advisory" },
    } });
    release();
    const agy = await prompted(r);
    expect(agy.args.slice(3)).toEqual(["--sandbox"]);
    expect(agy.modes).toEqual(["default"]);
  });

  it("keeps a prior session's network observation off a fresh restore", () => {
    const { r } = switching();
    const requested = {
      sandbox: "workspace-write", approval: "on-request", network_access: true,
    } as const;
    const submitted = { revision: 1, requested, execution_id: "previous-turn" };
    const effective = {
      ...submitted,
      session_id: "previous-session",
      permission: {
        sandbox: requested.sandbox,
        approval: requested.approval,
        enforcement: "advisory" as const,
      },
      network_access: true,
    };
    r.test.host.applyPermissionSync({
      version: "0",
      next: { revision: 1, requested },
      control: {
        revision: 1, requested, status: "applied", submitted, effective,
        constraints: { approval: "on-request", enforcement: "advisory" },
      },
    });
    const ext = r.states.at(-1)?.ext;
    expect(ext?.permission_control).toMatchObject({ status: "applied", effective });
    expect(ext?.effective).toBeUndefined();
  });

  it("freezes the launch policy for the flags, mode, relay and evidence across a rejoin", async () => {
    const first = { sandbox: "read-only", approval: "on-request", network_access: false } as const;
    const decide = vi.fn(async () => ({ allow: false, cause: "operator" }));
    const next = { sandbox: "danger-full-access", approval: "never", network_access: true } as const;
    let waiting = false;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const { r, control } = switching(first, {
      permissionBroker: { decide, close: () => {} },
      toolHostListen: async (...args: Parameters<typeof ToolHost.listen>) => {
        waiting = true;
        await held;
        return ToolHost.listen(...args);
      },
    });
    r.test.host.applyPermissionSync({ version: "0", control: null, next: null });
    await r.test.host.send("first", undefined, undefined, "first");
    await waitFor(() => waiting);
    r.test.host.applyPermissionSync({
      version: "0", next: { revision: 1, requested: next },
      control: { revision: 1, requested: next, status: "pending",
        constraints: { approval: "never", enforcement: "advisory" } },
    });
    release();
    const agy = await prompted(r);
    expect(agy.args.slice(3)).toEqual(["--sandbox"]);
    expect(agy.modes).toEqual(["default"]);
    // The captured cell relays; `never` would reject without the operator.
    agy.toolCall("c1", "run_command", { CommandLine: "ls" });
    expect(await agy.ask("c1", "run_command")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "deny" } } });
    expect(decide).toHaveBeenCalledTimes(1);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(control()).toMatchObject({
      revision: 1, status: "pending", requested: next,
      last_effective: { revision: 0, requested: first, network_access: false },
    });
  });

  it("retries a matching failed zero start, while unknown and refused zero remain unconfirmed", async () => {
    for (const reason of ["restart_failed", "connection_closed", "exceeds_launch_ceiling"]) {
      const { r, lifecycle, control } = switching({ sandbox: "workspace-write", approval: "on-request" });
      const sandbox = reason === "connection_closed" ? "danger-full-access" : "workspace-write";
      const requested = { sandbox, approval: "on-request", network_access: false } as const;
      const submitted = { revision: 0, requested, execution_id: "old" };
      const record = { ...submitted, constraints: { approval: "on-request", enforcement: "advisory" }, submitted } as const;
      r.test.host.applyPermissionSync({
        version: "0", next: { revision: 0, requested },
        control: reason === "connection_closed"
          ? { ...record, status: "unknown", reason }
          : { ...record, status: "failed", reason },
      });
      await r.test.host.send("retry", undefined, undefined, "new");
      const child = await prompted(r);
      expect(child.sandboxed).toBe(true);
      child.respond("end_turn");
      await waitFor(() => r.ends.length === 1);
      if (reason === "restart_failed") {
        expect(control()).toMatchObject({ status: "applied", effective: { execution_id: "new" } });
      } else {
        expect(control().reason).toBe(reason);
        expect(control().effective).toBeUndefined();
      }
      expect(lifecycle).toEqual([]);
    }
  });

  it("publishes applying with the submission at the start and applied on the response with the observed session", async () => {
    const { r, lifecycle, control } = switching();
    await r.test.host.setPermission({ revision: 3, requested: { sandbox: "danger-full-access", network_access: true, approval: "never" } });
    expect(control()).toMatchObject({ revision: 3, status: "pending" });
    const status = () => r.states.at(-1)?.ext;
    expect(status()?.session_capabilities).toMatchObject({
      supports_session_reset: false,
    });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    expect(agy.sandboxed).toBe(false);
    expect(control()).toMatchObject({ revision: 3, status: "applying", submitted: { revision: 3, execution_id: "t1" } });
    agy.update({ sessionUpdate: "config_option_update", configOptions: [] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(control().status).toBe("applying");
    expect(status()?.effective).toEqual({
      model: "default", model_source: "default",
    });
    expect(status()?.session_capabilities).toMatchObject({
      supports_session_reset: false,
    });
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(control()).toMatchObject({ status: "applied", effective: { session_id: "session-1", execution_id: "t1" } });
    expect(status()?.session_capabilities).toMatchObject({
      supports_session_reset: true, session_reset_modes: ["new", "clear"],
    });
    await r.test.host.setPermission({
      revision: 4, requested: { sandbox: "read-only", network_access: false },
    });
    expect(status()?.session_capabilities).toMatchObject({
      supports_session_reset: true,
    });
    expect(lifecycle.map((event) => event.kind)).toEqual(["permission_applied"]);
  });

  it("a resume that echoes the ID gives applied; one that does not gives unknown and keeps the submission", async () => {
    for (const echo of [true, false]) {
      const { r, control } = switching();
      await r.test.host.send("one", undefined, undefined, "t1");
      const first = await prompted(r, 1);
      first.respond("end_turn");
      await waitFor(() => r.ends.length === 1);
      r.test.onSpawn = (agy) => { agy.echoResume = echo; };
      await r.test.host.setPermission({ revision: 4, requested: { sandbox: "read-only", network_access: false, approval: "on-request" } });
      await r.test.host.send("two", undefined, undefined, "t2");
      const second = await prompted(r, 2);
      second.message("x");
      await waitFor(() => control().status !== "applying");
      expect(control()).toMatchObject(echo
        ? { status: "applied", effective: { session_id: "session-1" } }
        : { status: "unknown", reason: "no_observed_session", submitted: { revision: 4, execution_id: "t2" } });
    }
  });

  it("a failed start gives failed without rolled_back_to; the next turn captures the selection again", async () => {
    const { r, control } = switching();
    await r.test.host.setPermission({ revision: 5, requested: { sandbox: "read-only", network_access: false, approval: "on-request" } });
    r.test.extraHookGroups.push({ name: "x", enabled: true, source: "/x/hooks.json", actions: [{ event: "Stop", command: "x" }] });
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(control()).toMatchObject({ status: "failed", reason: "restart_failed", submitted: { revision: 5 } });
    expect(control().rolled_back_to).toBeUndefined();
    r.test.extraHookGroups.length = 0;
    await r.test.host.send("two", undefined, undefined, "t2");
    await prompted(r, 1);
    expect(control()).toMatchObject({ status: "applying", submitted: { revision: 5, execution_id: "t2" } });
  });

  it("an ambiguous write, a JSON-RPC error or a closed connection gives unknown with the reason", async () => {
    for (const how of ["write", "rpc", "closed"] as const) {
      const { r, control } = switching();
      await r.test.host.setPermission({ revision: 6, requested: { sandbox: "read-only", network_access: false, approval: "on-request" } });
      if (how === "write") r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
      await r.test.host.send("one", undefined, undefined, "t1");
      const agy = await prompted(r, 1);
      if (how === "write") agy.releasePromptWrite(new Error("EPIPE"));
      if (how === "rpc") agy.fail(-32603, "Internal error");
      if (how === "closed") agy.exit(1);
      await waitFor(() => r.ends.length === 1);
      expect(control()).toMatchObject({ status: "unknown", submitted: { revision: 6 }, reason: { write: "delivery_unconfirmed", rpc: "rpc_error", closed: "connection_closed" }[how] });
    }
  });

  it("a response after the pre-ACK bound settled the input publishes no evidence; the report and the selection stay (L7, L8)", async () => {
    const { r, lifecycle, control } = switching({}, { preAckBoundMs: 60, closeGraceMs: 500 });
    await r.test.host.setPermission({ revision: 9, requested: { sandbox: "read-only", network_access: false, approval: "on-request" } });
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await waitFor(() => r.ends.length === 1);
    expect(control()).toMatchObject({ revision: 9, status: "unknown", reason: "delivery_unconfirmed" });
    agy.respond("end_turn");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(agy.exitCode).toBeNull();
    expect(lifecycle).toEqual([]);
    expect(control()).toMatchObject({ revision: 9, status: "unknown", reason: "delivery_unconfirmed" });
    r.test.onSpawn = () => {};
    await r.test.host.send("two", undefined, undefined, "t2");
    await prompted(r, 2);
    expect(control()).toMatchObject({ revision: 9, status: "applying", submitted: { revision: 9, execution_id: "t2" } });
  });

  it("a newer selection while applying stays pending and is captured by the next turn", async () => {
    const { r, control } = switching();
    await r.test.host.setPermission({ revision: 7, requested: { sandbox: "read-only", network_access: false, approval: "on-request" } });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await r.test.host.setPermission({ revision: 8, requested: { sandbox: "danger-full-access", network_access: true, approval: "never" } });
    expect(control()).toMatchObject({ revision: 8, status: "pending" });
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(control()).toMatchObject({ revision: 8, status: "pending", last_effective: { revision: 7 } });
    await r.test.host.send("two", undefined, undefined, "t2");
    const second = await prompted(r, 2);
    expect(second.sandboxed).toBe(false);
    expect(control()).toMatchObject({ revision: 8, status: "applying" });
  });
});

/** A clock a test advances by hand; only the host's own timers use it. */
class ManualClock {
  now = 0;
  #timers = new Map<number, { at: number; callback: () => void }>();
  #next = 1;
  set = (callback: () => void, delayMs: number): unknown => {
    const id = this.#next++;
    this.#timers.set(id, { at: this.now + delayMs, callback });
    return id;
  };
  clear = (timer: unknown): void => { this.#timers.delete(timer as number); };
  nowMs = (): number => this.now;
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      const due = [...this.#timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      this.#timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    this.now = until;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function clocked(overrides: Partial<WrapperConfig> = {}, options: Record<string, unknown> = {}) {
  const clock = new ManualClock();
  const r = setup(overrides, { setTimer: clock.set, clearTimer: clock.clear, nowMs: clock.nowMs, abortGraceMs: 60_000, closeGraceMs: 2_000, preAckBoundMs: 1_800_000, ...options });
  const killed = (agy: FakeAgy) => r.test.signals.filter((s) => s.pid === agy.pid).map((s) => s.signal);
  return { r, clock, killed };
}

describe("AntigravityHost over ACP: stop deadlines (L3)", () => {
  it("an interrupt cancels and arms the abort grace; with no response the group is killed at the deadline", async () => {
    const { r, clock, killed } = clocked();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    agy.survivesTerm = true;
    await r.test.host.interrupt();
    await clock.advance(30_000);
    agy.message("still going");
    await clock.advance(29_990);
    expect(killed(agy)).toEqual([]);
    await clock.advance(10);
    expect(killed(agy)).toEqual(["SIGKILL"]);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ reason: "interrupted" });
  });

  it("a cancelled response 20 ms before the deadline keeps the outcome; the child gets at most those 20 ms", async () => {
    const { r, clock, killed } = clocked();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    agy.survivesTerm = true;
    await r.test.host.interrupt();
    await clock.advance(59_980);
    agy.respond("cancelled");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ reason: "interrupted" });
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(19);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(1);
    expect(killed(agy)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("ordinary retirement sends SIGTERM, then SIGKILL after the close grace", async () => {
    const { r, clock, killed } = clocked();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.survivesTerm = true;
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(2_000);
    expect(killed(agy)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("ordinary retirement keeps the close grace when the abort grace is shorter", async () => {
    const { r, clock, killed } = clocked({}, { abortGraceMs: 1_000 });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.survivesTerm = true;
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await clock.advance(1_999);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(1);
    expect(killed(agy)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("close during a pending abort grace shortens it to the close grace and never lengthens it", async () => {
    const { r, clock, killed } = clocked();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    agy.survivesTerm = true;
    await r.test.host.interrupt();
    await clock.advance(1_000);
    void r.test.host.close();
    await waitFor(() => r.ends.length === 1);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(2_000);
    expect(killed(agy)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("the watchdog interrupt cancels and arms no grace of its own", async () => {
    const { r, clock, killed } = clocked();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    agy.message("x");
    await waitFor(() => r.acks.length === 1);
    expect(r.test.host.requestInterruptForTurn("t1", { kind: "inactivity", idleMs: 1 })).toBe(true);
    await waitFor(() => agy.requests.some((q) => q.method === "session/cancel"));
    await clock.advance(600_000);
    expect(killed(agy)).toEqual([]);
    expect(r.ends).toHaveLength(0);
    expect(r.test.host.failStopTurnForWatchdog("t1")).toBe(true);
    expect(killed(agy)).toEqual(["SIGKILL"]);
  });

  it("before the prompt is written, an interrupt ends the child on the abort grace and close on the close grace, without a cancel", async () => {
    for (const route of ["interrupt", "close"] as const) {
      const { r, clock, killed } = clocked();
      r.test.onSpawn = (agy) => { agy.hold.add("session/new"); agy.survivesTerm = true; };
      await r.test.host.send("one", undefined, undefined, "t1");
      await waitFor(() => r.test.agys[0]?.requests.some((q) => q.method === "session/new") === true);
      const agy = r.test.agys[0]!;
      if (route === "interrupt") await r.test.host.interrupt();
      else void r.test.host.close();
      await waitFor(() => r.ends.length === 1);
      expect(agy.count("session/cancel")).toBe(0);
      const grace = route === "interrupt" ? 60_000 : 2_000;
      await clock.advance(grace - 1);
      expect(killed(agy)).toEqual(["SIGTERM"]);
      await clock.advance(1);
      expect(killed(agy)).toEqual(["SIGTERM", "SIGKILL"]);
    }
  });

  it("a later route sends no second cancel and keeps the first deadline (D19)", async () => {
    const { r, clock, killed } = clocked();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    agy.survivesTerm = true;
    await r.test.host.interrupt();
    await clock.advance(30_000);
    expect(r.test.host.requestInterruptForTurn("t1")).toBe(false);
    expect(agy.count("session/cancel")).toBe(1);
    await clock.advance(29_999);
    expect(killed(agy)).toEqual([]);
    await clock.advance(1);
    expect(killed(agy)).toEqual(["SIGKILL"]);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ reason: "interrupted" });
  });

  it("before the prompt is written, close right after an interrupt shortens the child's grace to the close grace", async () => {
    const { r, clock, killed } = clocked();
    r.test.onSpawn = (agy) => { agy.hold.add("session/new"); agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.requests.some((q) => q.method === "session/new") === true);
    const agy = r.test.agys[0]!;
    void r.test.host.interrupt();
    void r.test.host.close();
    await waitFor(() => r.ends.length === 1);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(1_999);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(1);
    expect(killed(agy)).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

describe("AntigravityHost over ACP: kaoiro tools (L9, D13)", () => {
  function signalTool(seen: { aborted: boolean; closedLater: boolean }[]) {
    return {
      name: "probe_signal",
      description: "records its signal",
      inputSchema: { type: "object", properties: {} },
      handler: async (_input: Record<string, unknown>, context: { signal?: AbortSignal }) => {
        const record = { aborted: context.signal?.aborted ?? false, closedLater: false };
        seen.push(record);
        if (!record.aborted) {
          await new Promise<void>((resolve) => {
            context.signal?.addEventListener("abort", () => { record.closedLater = true; resolve(); }, { once: true });
            setTimeout(resolve, 200);
          });
        }
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
  }

  it("a handler gets the open window's signal, which aborts when the window closes", async () => {
    const seen: { aborted: boolean; closedLater: boolean }[] = [];
    const r = setup({}, { toolDescriptors: [signalTool(seen)] });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    const call = agy.callTool("probe_signal", {}).catch(() => undefined);
    await waitFor(() => seen.length === 1);
    agy.respond("end_turn");
    await call;
    expect(seen).toEqual([{ aborted: false, closedLater: true }]);
  });

  it("a call before the window opens gets an already aborted signal", async () => {
    const seen: { aborted: boolean; closedLater: boolean }[] = [];
    const r = setup({ model: "gemini-4-neon" }, { toolDescriptors: [signalTool(seen)] });
    r.test.onSpawn = (agy) => agy.hold.add("session/set_config_option");
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.mcp !== undefined && r.test.agys[0]!.requests.some((q) => q.method === "session/set_config_option"));
    await r.test.agys[0]!.callTool("probe_signal", {});
    expect(seen).toEqual([{ aborted: true, closedLater: false }]);
  });

  it("refuses the previous process's bearer after retirement; a bad bearer changes nothing in a healthy turn", async () => {
    const seen: { aborted: boolean; closedLater: boolean }[] = [];
    const r = setup({}, { toolDescriptors: [signalTool(seen)] });
    await r.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(r, 1);
    const old = first.mcp!;
    first.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await expect(first.callTool("probe_signal", {}, { mcp: old })).rejects.toThrow();
    await r.test.host.send("two", undefined, undefined, "t2");
    const second = await prompted(r, 2);
    const bad = await second.callTool("probe_signal", {}, { headers: { Authorization: "Bearer nope" } });
    expect(bad.status).toBe(401);
    await expect(second.callTool("probe_signal", {}, { mcp: old })).rejects.toThrow();
    second.respond("end_turn");
    await waitFor(() => r.ends.length === 2);
    expect(r.ends[1]!.error).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it("counts the readiness bound from the attach response, across a held model step (4.4)", async () => {
    for (const listed of ["late", "early"] as const) {
      const r = setup({ model: "gemini-4-neon" }, { mcpReadyTimeoutMs: 40 });
      r.test.onSpawn = (agy) => { agy.listOnAttach = listed === "early"; agy.hold.add("session/set_config_option"); };
      await r.test.host.send("one", undefined, undefined, "t1");
      await waitFor(() => r.test.agys[0]?.count("session/set_config_option") === 1);
      const agy = r.test.agys[0]!;
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (listed === "late") {
        // The bound ended the start while the model step was still held.
        expect(r.ends.map((end) => end.error)).toEqual([{ detail: "kaoiro MCP server did not connect" }]);
        expect(await agy.listTools()).not.toBe(200);
      }
      agy.hold.delete("session/set_config_option");
      agy.release("session/set_config_option");
      if (listed === "late") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(r.ends).toHaveLength(1);
        expect(agy.count("session/prompt")).toBe(0);
      } else {
        expect((await prompted(r, 1)).count("session/prompt")).toBe(1);
      }
    }
  });

  it("fails the start when agy does not list the kaoiro tools in time", async () => {
    const r = setup({}, { mcpReadyTimeoutMs: 50 });
    r.test.onSpawn = (agy) => { agy.listOnAttach = false; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "kaoiro MCP server did not connect" });
    expect(r.test.agys[0]!.count("session/prompt")).toBe(0);
  });

  it("closes a held question when agy cuts its call, and at the latest when the turn settles (D13)", async () => {
    const { QuestionBroker, askUserQuestionDescriptor } = await import("@kaoiro/agent-common");
    for (const end of ["cut", "settle"] as const) {
      const pendings: unknown[] = [];
      const broker = new QuestionBroker({ config: config(), send: () => {}, onPendingChange: (pending: unknown) => pendings.push(pending) });
      const r = setup({}, { toolDescriptors: [askUserQuestionDescriptor((questions, signal) => broker.decide(questions, signal))] });
      await r.test.host.send("one", undefined, undefined, "t1");
      const agy = await prompted(r, 1);
      const cut = new AbortController();
      const call = agy.callTool("ask_user_question", { questions: [{ question: "Go?", header: "Go", options: [{ label: "Yes", description: "y" }, { label: "No", description: "n" }], multiSelect: false }] }, { signal: cut.signal }).catch(() => undefined);
      await waitFor(() => pendings.length === 1 && pendings[0] !== null, () => pendings);
      if (end === "cut") cut.abort();
      else agy.respond("end_turn");
      await waitFor(() => pendings.at(-1) === null, () => pendings);
      await call;
    }
  });
});

describe("AntigravityHost over ACP: model and level (4.8)", () => {
  function modelSetup(model: string | undefined, pending?: string) {
    const r = setup(model === undefined ? {} : { model });
    const ext = () => r.states.at(-1)!.ext as Record<string, any>;
    if (pending !== undefined) void r.test.host.setModel(pending);
    return { r, ext };
  }

  it("applies a listed slug, and a <model>-<level> slug as two verified steps", async () => {
    const { r } = modelSetup(undefined, "gemini-4-neon-high");
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    expect(agy.requests.filter((q) => q.method === "session/set_config_option").map((q) => [q.params.configId, q.params.value]))
      .toEqual([["model", "gemini-4-neon"], ["thought_level", "high"]]);
    expect((r.states.at(-1)!.ext as Record<string, any>).model).toBe("gemini-4-neon-high");
  });

  it.each([undefined, "", "not-a-model"] as const)(
    "confirms the account default (%s)", async (choice) => {
      const { r, ext } = modelSetup(undefined, choice);
      expect(r.test.host.statusExtSnapshot().model_source).toBeUndefined();
      await r.test.host.send("one", undefined, undefined, "t1");
      const agy = await prompted(r, 1);
      expect(agy.count("session/set_config_option")).toBe(choice ? 1 : 0);
      expect(ext()).toMatchObject({ model: "", model_source: "default" });
      expect(ext().pending_model).toBeUndefined();
      if (choice === "not-a-model") {
        expect(r.states.some(e => e.ext?.switch_error !== undefined)).toBe(true);
      }
    },
  );

  it("re-applies the committed slug at every start, also after resume", async () => {
    const r = setup({ model: "gemini-4-neon", model_source: "launch" });
    expect(r.test.host.statusExtSnapshot().effective).toBeUndefined();
    for (const n of [1, 2]) {
      await r.test.host.send(`turn ${n}`, undefined, undefined, `t${n}`);
      const agy = await prompted(r, n);
      expect(agy.requests.filter((q) => q.method === "session/set_config_option").map((q) => q.params.value)).toEqual(["gemini-4-neon"]);
      expect(r.test.host.statusExtSnapshot().effective).toEqual({
        model: "gemini-4-neon", model_source: "launch",
      });
      agy.respond("end_turn");
      await waitFor(() => r.ends.length === n);
    }
  });

  it("an extra value the option list lacks is sent as a model value; a refused first step applies nothing (control_rejected)", async () => {
    const { r, ext } = modelSetup(undefined, "gemini-4-argon");
    r.test.onSpawn = (agy) => { agy.models.push("gemini-4-argon"); };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    expect(agy.config.get("model")).toBe("gemini-4-argon");
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await r.test.host.setModel("not-a-model");
    await r.test.host.send("two", undefined, undefined, "t2");
    const second = await prompted(r, 2);
    expect(second.config.get("model")).toBe("gemini-4-argon");
    const states = r.states.map((s) => (s.ext as Record<string, any>).switch_error).filter(Boolean);
    expect(states.at(-1)).toEqual({ kind: "model", requested: "not-a-model", reason: "control_rejected" });
    expect(ext().model).toBe("gemini-4-argon");
  });

  it("a level that is not offered rolls back to the previous pair and reports it", async () => {
    const { r } = modelSetup("gemini-4-neon", "gemini-4-carbon-ultra");
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    expect(agy.config.get("model")).toBe("gemini-4-neon");
    const errors = r.states.map((s) => (s.ext as Record<string, any>).switch_error).filter(Boolean);
    expect(errors.at(-1)).toEqual({ kind: "model", requested: "gemini-4-carbon-ultra", reason: "level not offered", rolled_back_to: "gemini-4-neon" });
  });

  it("an account-default selection from a saved slug sends nothing and commits the default (4.8 item 5)", async () => {
    const { r, ext } = modelSetup("gemini-4-neon", "");
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    expect(agy.count("session/set_config_option")).toBe(0);
    expect(ext()).toMatchObject({ model: "", model_source: "default" });
    expect(ext().pending_model).toBeUndefined();
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await r.test.host.send("two", undefined, undefined, "t2");
    expect((await prompted(r, 2)).count("session/set_config_option")).toBe(0);
  });

  it("an account default staged while the saved slug is applied sends nothing more and waits for the next start", async () => {
    const { r, ext } = modelSetup("gemini-4-neon");
    r.test.onSpawn = (agy) => { agy.hold.add("session/set_config_option"); };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.count("session/set_config_option") === 1);
    const agy = r.test.agys[0]!;
    await r.test.host.setModel("");
    agy.hold.delete("session/set_config_option");
    agy.release("session/set_config_option");
    await prompted(r, 1);
    expect(agy.count("session/set_config_option")).toBe(1);
    expect(ext()).toMatchObject({
      model: "gemini-4-neon", pending_model: "",
      effective: { model: "gemini-4-neon", model_source: "config" },
    });
    expect(r.states.some((s) => (s.ext as Record<string, any>).switch_error !== undefined)).toBe(false);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    r.test.onSpawn = () => {};
    await r.test.host.send("two", undefined, undefined, "t2");
    expect((await prompted(r, 2)).count("session/set_config_option")).toBe(0);
    expect(ext().model).toBe("");
    expect(ext().pending_model).toBeUndefined();
  });

  it("a selection staged while a switch is in flight stays pending, after a completion and after a refusal", async () => {
    for (const first of ["gemini-4-neon", "not-a-model"] as const) {
      const { r, ext } = modelSetup(undefined, first);
      r.test.onSpawn = (agy) => { agy.hold.add("session/set_config_option"); };
      await r.test.host.send("one", undefined, undefined, "t1");
      await waitFor(() => r.test.agys[0]?.count("session/set_config_option") === 1);
      const agy = r.test.agys[0]!;
      await r.test.host.setModel("gemini-3.8-flash");
      agy.hold.delete("session/set_config_option");
      agy.release("session/set_config_option");
      await prompted(r, 1);
      expect(ext().pending_model).toBe("gemini-3.8-flash");
      expect(ext().model).toBe(first === "gemini-4-neon" ? "gemini-4-neon" : "");
      expect(ext().effective).toEqual(first === "gemini-4-neon"
        ? { model: first, model_source: "config" }
        : { model: "default", model_source: "default" });
      expect(r.states.some((s) => (s.ext as Record<string, any>).switch_error !== undefined)).toBe(false);
      agy.respond("end_turn");
      await waitFor(() => r.ends.length === 1);
      r.test.onSpawn = () => {};
      await r.test.host.send("two", undefined, undefined, "t2");
      const second = await prompted(r, 2);
      expect(second.config.get("model")).toBe("gemini-3.8-flash");
      expect(ext().model).toBe("gemini-3.8-flash");
      expect(ext().pending_model).toBeUndefined();
    }
  });

  it("fails the start when the committed slug can no longer be applied", async () => {
    const { r } = modelSetup("gone-model");
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_model_not_applied:gone-model", reason: "api_error" });
  });
});

describe("AntigravityHost over ACP: start failures", () => {
  it("a resume refused with -32603 fails the start visibly and tells the recovery checkpoint", async () => {
    const refused: string[] = [];
    const r = setup({}, {
      resumeSessionId: "stored",
      recovery: { accept: () => true, confirm: () => true, observe: () => true, refuseLaunch: () => refused.push("refused"), failure: undefined },
    });
    r.test.onSpawn = (agy) => { agy.rejectResume = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_resume_failed", reason: "api_error" });
    expect(refused).toEqual(["refused"]);
  });

  it("classifies the captured Authentication required error, and only that exact form", async () => {
    for (const [message, detail] of [["Authentication required", "antigravity_auth_required"], ["Authentication required.", undefined]] as const) {
      const r = setup();
      await r.test.host.send("one", undefined, undefined, "t1");
      const agy = await prompted(r, 1);
      agy.fail(-32000, message);
      await waitFor(() => r.ends.length === 1);
      expect(r.ends[0]!.error!.detail).toBe(detail ?? "antigravity_api_error: Authentication required.");
    }
  });

  it("a JSON-RPC error during the start stays an API error even when it mentions 429; the auth form keeps its detail (4.7)", async () => {
    const text = "upstream returned 429 Too Many Requests";
    for (const [message, expected] of [
      [text, { detail: `antigravity_api_error: ${text}`, reason: "api_error" }],
      ["Authentication required", { detail: "antigravity_auth_required" }],
    ] as const) {
      const r = setup();
      r.test.onSpawn = (agy) => { agy.failRequest.set("initialize", { code: -32000, message }); };
      await r.test.host.send("one", undefined, undefined, "t1");
      await waitFor(() => r.ends.length === 1);
      expect(r.ends[0]!.error).toEqual(expected);
      expect(r.test.agys[0]!.count("session/prompt")).toBe(0);
    }
    expect(classifyInterAgentError({ detail: `antigravity_api_error: ${text}`, reason: "api_error" }).code).toBe("api_error");
    // Without the reason, the shared classifier reads the text as a rate limit.
    expect(classifyInterAgentError({ detail: `antigravity_api_error: ${text}` }).code).toBe("rate_limit");
  });

  it("a spawn that fails without a process settles its input with the process error; the queue and close go on (L2, L4)", async () => {
    const ended: { reason: string; code: number | null }[] = [];
    const r = setup({}, { onGenerationEnded: (info: { reason: string; code: number | null }) => ended.push({ reason: info.reason, code: info.code }) });
    r.test.onSpawn = (agy) => {
      if (r.test.agys.length !== 1) return;
      // Node 22 (measured): a failed spawn has no PID and emits error, then close, never exit.
      Object.defineProperty(agy, "pid", { value: undefined });
      process.nextTick(() => {
        agy.exitCode = -2;
        agy.emit("error", Object.assign(new Error("spawn /fake/agy ENOENT"), { code: "ENOENT" }));
        agy.stdout.end();
        agy.stderr.end();
        agy.emit("close", -2, null);
      });
    };
    await r.test.host.send("one", undefined, undefined, "t1");
    await r.test.host.send("two", undefined, undefined, "t2");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", error: { detail: "antigravity_cli_process_error: spawn /fake/agy ENOENT" } });
    expect(ended[0]).toEqual({ reason: "start_failed", code: null });
    const second = await prompted(r, 2);
    second.respond("end_turn");
    await waitFor(() => r.ends.length === 2);
    expect(r.ends[1]).toMatchObject({ turnToken: "t2", terminal: true });
    await r.test.host.close();
  });

  it.each(["tool host", "gate socket"] as const)("a %s listener that resolves after an interrupt gave up the start is closed (L2, L4)", async (site) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let listening = false;
    let closed = 0;
    const late = { close: () => { closed += 1; }, socketPath: "/nonexistent", nonce: "n" };
    const listen = async () => {
      listening = true;
      await held;
      return late;
    };
    const r = setup({}, site === "tool host" ? { toolHostListen: listen } : { gateServerListen: listen });
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => listening);
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", error: { reason: "interrupted" } });
    expect(closed).toBe(0);
    release();
    await waitFor(() => closed === 1);
    expect(r.test.agys).toHaveLength(0);
  });

  it("a prepareInput that returns null skips the input without a prompt", async () => {
    const r = setup({}, { prepareInput: () => null });
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => {
      const agy = r.test.agys[0];
      return agy !== undefined && (agy.exitCode !== null || agy.signalCode !== null);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.test.agys[0]!.count("session/prompt")).toBe(0);
    expect(r.ends).toEqual([]);
  });
});

function tamper(agy: FakeAgy): void {
  const custom = agy.args[agy.args.indexOf("--add-dir") + 1]!;
  writeFileSync(join(custom, ".agents", "hooks.json"), "{}\n");
}

describe("AntigravityHost over ACP: outcome precedence (L2 rows)", () => {
  it("reports an inactivity cancellation without a tool timeout", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    agy.message("x");
    await waitFor(() => r.acks.length === 1);
    expect(r.test.host.requestInterruptForTurn("t1", {
      kind: "inactivity", idleMs: 1_800_000,
    })).toBe(true);
    agy.respond("cancelled");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_stop_reason:cancelled" });
  });

  it("(1) over (2): close outranks tampering; no result is fabricated", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    tamper(agy);
    await r.test.host.close();
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toBeUndefined();
    expect(r.results()).toEqual([]);
  });

  it("(2) over (3): tampering outranks an interrupt", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    tamper(agy);
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_customization_tampered" });
  });

  it("(3) over (4): an interrupt before the ACK settles as interrupted", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; agy.hold.add("session/cancel"); };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await r.test.host.interrupt();
    agy.release("session/cancel");
    await waitFor(() => r.ends.length === 1);
    expect(r.acks).toEqual([]);
    expect(r.ends[0]!.error).toEqual({ reason: "interrupted" });
  });

  it("(4) over (5): an unconfirmed delivery outranks the tool deadline", async () => {
    const r = setup({}, { preAckBoundMs: 80 });
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; agy.hold.add("session/cancel"); };
    await r.test.host.send("one", undefined, undefined, "t1");
    await prompted(r, 1);
    r.test.host.requestInterruptForTurn("t1", { kind: "tool_timeout", stepIndex: 1, toolName: "run_command", elapsedMs: 1, toolTimeoutMs: 1 });
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_delivery_unconfirmed", reason: "receipt_unknown" });
    expect(r.ends[0]).not.toHaveProperty("undispatched");
  });

  it("(5) over (6): the tool deadline outranks a process error", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    agy.message("x");
    await waitFor(() => r.acks.length === 1);
    r.test.host.requestInterruptForTurn("t1", { kind: "tool_timeout", stepIndex: 1, toolName: "run_command", elapsedMs: 1, toolTimeoutMs: 1 });
    agy.emit("error", new Error("write EPIPE"));
    agy.exit(1);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ reason: "timeout" });
  });

  it("(6) over (7): a process error outranks the closed connection it causes", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.emit("error", new Error("write EPIPE"));
    agy.exit(1);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_cli_process_error: write EPIPE" });
  });

  it("(7): a closed connection without a response; (8): the response decides; another stop reason is an error", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    (await prompted(r, 1)).exit(1);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "agy_exit_without_result" });
    await r.test.host.send("two", undefined, undefined, "t2");
    (await prompted(r, 2)).respond("max_tokens");
    await waitFor(() => r.ends.length === 2);
    expect(r.ends[1]).toMatchObject({ error: { detail: "antigravity_stop_reason:max_tokens" }, terminal: true });
  });

  it("an interrupt after the outcome was decided changes nothing", async () => {
    const settled: unknown[] = [];
    const r = setup({}, { onInterruptSettled: (info: unknown) => settled.push(info) });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.survivesTerm = true;
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await r.test.host.interrupt();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(r.ends).toHaveLength(1);
    expect(r.ends[0]!.error).toBeUndefined();
    expect(settled).toEqual([]);
  });
});

describe("AntigravityHost over ACP: failures that are not terminal (L2)", () => {
  it("a failed start, a closed connection and an expired pre-ACK bound fail only their input; the queue continues", async () => {
    for (const failure of ["start", "closed", "pre_ack"] as const) {
      const r = setup({}, { preAckBoundMs: 60, mcpReadyTimeoutMs: 50 });
      if (failure === "start") r.test.onSpawn = (agy) => { agy.listOnAttach = r.test.agys.length !== 1; };
      if (failure === "pre_ack") r.test.onSpawn = (agy) => { agy.holdPromptWrite = r.test.agys.length === 1; };
      await r.test.host.send("one", undefined, undefined, "t1");
      await r.test.host.send("two", undefined, undefined, "t2");
      if (failure === "closed") (await prompted(r, 1)).exit(1);
      await waitFor(() => r.ends.length === 1);
      expect(r.ends[0]!.error).toBeDefined();
      // The prompt's own write began in the "closed" and "pre_ack" cases.
      if (failure === "start") expect(r.ends[0]).toMatchObject({ undispatched: true });
      else expect(r.ends[0]).not.toHaveProperty("undispatched");
      const next = await prompted(r, 2);
      next.respond("end_turn");
      await waitFor(() => r.ends.length === 2);
      expect(r.ends[1]).toMatchObject({ turnToken: "t2", terminal: true });
      expect(r.ends[1]!.error).toBeUndefined();
    }
  });

  it("close during the start settles the active input and every queued input as closed", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => agy.hold.add("session/new");
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.requests.some((q) => q.method === "session/new") === true);
    await r.test.host.send("two", undefined, undefined, "t2");
    void r.test.host.close();
    await waitFor(() => r.ends.length === 1);
    expect(r.rejected).toEqual([{ turnToken: "t2", reason: "closed" }]);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", terminal: false });
    expect(r.ends[0]).not.toHaveProperty("undispatched");
    expect(r.test.agys[0]!.count("session/prompt")).toBe(0);
  });
});

describe("AntigravityHost over ACP: termination ownership", () => {
  it("an earlier process's deadline never signals the next process (pin 6)", async () => {
    const r = setup({}, { abortGraceMs: 80 });
    await r.test.host.send("one", undefined, undefined, "t1");
    const first = await prompted(r, 1);
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1);
    await r.test.host.send("two", undefined, undefined, "t2");
    const second = await prompted(r, 2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(r.test.signals.filter((s) => s.pid === second.pid)).toEqual([]);
    expect(first.exitCode !== null || first.signalCode !== null).toBe(true);
  });

  it("the hook list and model probes are not started detached (they stay out of the group kill)", async () => {
    const probeOptions: unknown[] = [];
    const r = setup({}, {
      probeSpawn: (_command: string, args: string[], options: unknown) => {
        probeOptions.push(options);
        return fakeHookList(hookGroups(args));
      },
    });
    await r.test.host.send("one", undefined, undefined, "t1");
    await prompted(r, 1);
    expect(probeOptions).toHaveLength(1);
    for (const options of probeOptions) expect(options).not.toHaveProperty("detached");
  });
});

describe("AntigravityHost over ACP: single confirmations and late input", () => {
  it("ACKs on the write callback alone, before any activity or response (L7)", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    await prompted(r, 1);
    await waitFor(() => r.acks.length === 1);
    expect(r.acks).toEqual(["t1"]);
    expect(r.ends).toEqual([]);
  });

  it("cancels an ask that arrives after a stop latched, while the prompt is still open, without the broker", async () => {
    const decide = vi.fn(async () => ({ allow: true, cause: "operator" }));
    const r = setup({}, { permissionBroker: { decide, close: () => {} } });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    agy.toolCall("c1", "read_file", { Path: "a" });
    await r.test.host.interrupt();
    expect(await agy.ask("c1", "read_file")).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
    expect(decide).not.toHaveBeenCalled();
  });

  it("records a permission request outside the window without cancelling anything", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => agy.hold.add("session/new");
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.requests.some((q) => q.method === "session/new") === true);
    const agy = r.test.agys[0]!;
    expect(await agy.ask("x", "read_file")).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
    expect(r.outOfTurn).toEqual([{ eventKind: "session/request_permission", callId: "x" }]);
    agy.release("session/new");
    const opened = await prompted(r, 1);
    opened.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toBeUndefined();
    expect(opened.count("session/cancel")).toBe(0);
  });
});

const UNCONFIRMED = "antigravity_delivery_unconfirmed";
const REVISION_3 = { revision: 3, requested: { sandbox: "danger-full-access", network_access: true, approval: "never" } } as const;
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const ext = (r: Recorded) => r.states.at(-1)!.ext as Record<string, any>;

/** The prompt of the first process queues behind its held `session/set_mode`
 *  write, the last one before the prompt. `handed` records each preparation,
 *  done right before the handoff. */
function heldNew(overrides: Partial<WrapperConfig> = {}, options: Record<string, unknown> = {}) {
  const handed: string[] = [];
  const atEnd: { destroyed: boolean; alive: boolean }[] = [];
  const held = {} as { r: Recorded };
  held.r = setup(overrides, {
    prepareInput: (token: string) => { handed.push(token); return undefined; },
    onTurnEnd: (info: Recorded["ends"][number]) => {
      held.r.ends.push(info);
      const agy = held.r.test.agys[0];
      if (agy !== undefined) atEnd.push({ destroyed: agy.stdin.destroyed, alive: agy.exitCode === null && agy.signalCode === null });
    },
    ...options,
  });
  held.r.test.onSpawn = (agy) => {
    if (held.r.test.agys.length !== 1) return;
    agy.holdWrite = "session/set_mode";
    agy.survivesTerm = true;
  };
  return { r: held.r, handed, atEnd };
}

/** Waits until the prompt was handed and returns the process and the count of
 *  chunks it was written so far. */
async function queued(r: Recorded, handed: string[]): Promise<{ agy: FakeAgy; skip: number }> {
  await waitFor(() => handed.length === 1);
  await tick(10);
  const agy = r.test.agys[0]!;
  return { agy, skip: agy.written.length };
}

describe("AntigravityHost over ACP: the window opens at the prompt write (C1)", () => {
  it("a prompt queued behind an earlier write is written once on release, and its first activity ACKs", async () => {
    const { r, handed } = heldNew();
    await r.test.host.send("queued text", undefined, undefined, "t1");
    const { agy, skip } = await queued(r, handed);
    agy.holdPromptWrite = true;
    agy.releaseWrite();
    await prompted(r, 1);
    const lines = agy.writtenAfter(skip).split("\n").filter((line) => line.includes('"session/prompt"'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("queued text");
    expect(r.acks).toEqual([]);
    agy.message("first");
    await waitFor(() => r.acks.length === 1);
    agy.releasePromptWrite();
    await tick(10);
    expect(r.acks).toEqual(["t1"]);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toBeUndefined();
    expect(r.ends[0]).not.toHaveProperty("undispatched");
  });

  it("activity before the prompt write begins is out of turn: no ACK and no projection; an ask is cancelled and a Stop answered stop", async () => {
    const { r, handed } = heldNew();
    await r.test.host.send("one", undefined, undefined, "t1");
    const { agy } = await queued(r, handed);
    const logs = r.logs.length;
    agy.message("early");
    await waitFor(() => r.outOfTurn.length === 1, () => r.outOfTurn, 2_000);
    expect(r.outOfTurn).toEqual([{ eventKind: "agent_message_chunk" }]);
    agy.toolCall("c1", "read_file", { Path: "a" });
    // The answer queues behind the held write, like the prompt.
    const asked = agy.ask("c1", "read_file");
    await waitFor(() => r.outOfTurn.length === 3, () => r.outOfTurn, 2_000);
    expect(r.outOfTurn.slice(1)).toEqual([
      { eventKind: "tool_call", callId: "c1" },
      { eventKind: "session/request_permission", callId: "c1" },
    ]);
    await expect(agy.stop(false)).resolves.toEqual({ decision: "stop" });
    expect(r.acks).toEqual([]);
    expect(r.logs.length).toBe(logs);
    agy.releaseWrite();
    expect(await asked).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
    await prompted(r, 1);
  });

  it("an interrupt while the prompt is queued closes the output first: no byte of it reaches agy, no ACK, no cancel; the next input runs", async () => {
    const { r, handed, atEnd } = heldNew();
    await r.test.host.send("queued text", undefined, undefined, "t1");
    const { agy, skip } = await queued(r, handed);
    await r.test.host.send("two", undefined, undefined, "t2");
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1, () => r.ends, 2_000);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", error: { reason: "interrupted" }, undispatched: true });
    expect(atEnd[0]).toEqual({ destroyed: true, alive: true });
    agy.releaseWrite();
    await tick();
    expect(agy.writtenAfter(skip)).not.toContain("session/prompt");
    expect(agy.writtenAfter(skip)).not.toContain("queued text");
    expect(r.acks).toEqual([]);
    expect(agy.count("session/cancel")).toBe(0);
    const second = await prompted(r, 2);
    second.respond("end_turn");
    await waitFor(() => r.ends.length === 2);
    expect(r.ends[1]).toMatchObject({ turnToken: "t2", terminal: true });
  });

  it("close while the prompt is queued closes the output before the input settles once; no byte of it reaches agy and no process follows", async () => {
    const { r, handed, atEnd } = heldNew();
    await r.test.host.send("queued text", undefined, undefined, "t1");
    const { agy, skip } = await queued(r, handed);
    await r.test.host.send("two", undefined, undefined, "t2");
    void r.test.host.close();
    await waitFor(() => r.ends.length === 1);
    expect(atEnd).toEqual([{ destroyed: true, alive: true }]);
    agy.releaseWrite();
    await tick();
    expect(agy.writtenAfter(skip)).not.toContain("session/prompt");
    expect(r.rejected).toEqual([{ turnToken: "t2", reason: "closed" }]);
    expect(r.test.agys).toHaveLength(1);
  });

  it("a watchdog fail-stop while the prompt is queued closes the output before the input settles", async () => {
    const destroyed: boolean[] = [];
    const held = {} as { r: Recorded };
    const made = heldNew({}, { onWatchdogFailStop: () => destroyed.push(held.r.test.agys[0]!.stdin.destroyed) });
    held.r = made.r;
    await made.r.test.host.send("queued text", undefined, undefined, "t1");
    const { agy, skip } = await queued(made.r, made.handed);
    expect(made.r.test.host.failStopTurnForWatchdog("t1")).toBe(true);
    expect(destroyed).toEqual([true]);
    agy.releaseWrite();
    await tick();
    expect(agy.writtenAfter(skip)).not.toContain("session/prompt");
  });

  it("an interrupt after the prompt write began cancels and leaves the output open", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await r.test.host.interrupt();
    expect(agy.stdin.destroyed).toBe(false);
    agy.releasePromptWrite();
    await waitFor(() => r.ends.length === 1);
    expect(agy.count("session/cancel")).toBe(1);
    expect(agy.stdin.destroyed).toBe(false);
    expect(r.ends[0]!.error).toEqual({ reason: "interrupted" });
  });

  it("a watchdog fail-stop after the prompt write began leaves the output open", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    expect(r.test.host.failStopTurnForWatchdog("t1")).toBe(true);
    expect(agy.stdin.destroyed).toBe(false);
  });
});

/** A permission-switching host on the manual clock. */
function clockedSwitching(options: Record<string, unknown> = {}) {
  const clock = new ManualClock();
  const made = switching({}, { setTimer: clock.set, clearTimer: clock.clear, nowMs: clock.nowMs, abortGraceMs: 60_000, closeGraceMs: 2_000, preAckBoundMs: 1_800_000, ...options });
  const killed = (agy: FakeAgy) => made.r.test.signals.filter((s) => s.pid === agy.pid).map((s) => s.signal);
  return { ...made, clock, killed };
}

describe("AntigravityHost over ACP: the pre-ACK bound by write state (ruling of turn 15)", () => {
  it("a queued prompt: SIGTERM, SIGKILL at the close grace, unacknowledged and unread, permission failed, and no byte of it later", async () => {
    const handed: string[] = [];
    const { r, control, clock, killed } = clockedSwitching({ prepareInput: (token: string) => { handed.push(token); return undefined; } });
    r.test.onSpawn = (agy) => { agy.holdWrite = "session/new"; agy.survivesTerm = true; };
    await r.test.host.setPermission(REVISION_3);
    await r.test.host.send("queued text", undefined, undefined, "t1");
    const { agy, skip } = await queued(r, handed);
    await clock.advance(1_800_000);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: UNCONFIRMED });
    expect(r.ends[0]).toMatchObject({ undispatched: true });
    expect(r.acks).toEqual([]);
    expect(control()).toMatchObject({ revision: 3, status: "failed", reason: "restart_failed" });
    expect(agy.stdin.destroyed).toBe(true);
    agy.releaseWrite();
    await tick();
    expect(agy.writtenAfter(skip)).not.toContain("session/prompt");
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(1_999);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(1);
    expect(killed(agy)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("a prompt whose write began: SIGKILL at the close grace, receipt unknown, permission unknown, output left open", async () => {
    const { r, control, clock, killed } = clockedSwitching();
    r.test.onSpawn = (agy) => { agy.holdPromptWrite = true; agy.survivesTerm = true; };
    await r.test.host.setPermission(REVISION_3);
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await clock.advance(1_800_000);
    await waitFor(() => r.ends.length === 1);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    expect(agy.stdin.destroyed).toBe(false);
    expect(r.ends[0]!.error).toEqual({ detail: UNCONFIRMED, reason: "receipt_unknown" });
    expect(control()).toMatchObject({ revision: 3, status: "unknown", reason: "delivery_unconfirmed" });
    await clock.advance(1_999);
    expect(killed(agy)).toEqual(["SIGTERM"]);
    await clock.advance(1);
    expect(killed(agy)).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

describe("AntigravityHost over ACP: start ownership (C2, C3)", () => {
  /** Counts, for revision 3 and input t1, the capture, the stop, tool host
   *  listen calls (at invocation) and spawns, in order. */
  async function permissionStep(placement: "after the host's handler" | "none" | "before the resolution" | "inside the callback") {
    const events: string[] = [];
    const captures = new Set<unknown>();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let called = false;
    const box = {} as { r: Recorded };
    const made = switching({}, {
      onState: (envelope: Envelope) => {
        box.r?.states.push(envelope);
        // Each capture publishes a new control object; later state snapshots
        // repeat that same object.
        const control = (envelope.ext as Record<string, any>).permission_control;
        if (control?.status === "applying" && control.revision === 3 && control.submitted?.execution_id === "t1" && !captures.has(control)) {
          captures.add(control);
          events.push("capture");
        }
      },
      waitForPermissionSync: () => {
        called = true;
        if (placement === "inside the callback") {
          // The callback ends ownership before it returns its pending promise.
          events.push("stop");
          void box.r.test.host.interrupt();
        }
        if (placement === "after the host's handler") {
          // Registered a turn after this call, so after the host's handler.
          void Promise.resolve().then(() => held.then(() => {
            events.push("stop");
            void box.r.test.host.interrupt();
          }));
        }
        return held;
      },
      toolHostListen: (descriptors: never, options: never) => {
        events.push("listen");
        return ToolHost.listen(descriptors, options);
      },
    });
    box.r = made.r;
    const r = made.r;
    r.test.onSpawn = () => events.push("spawn");
    await r.test.host.setPermission(REVISION_3);
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => called);
    if (placement === "before the resolution") {
      events.push("stop");
      await r.test.host.interrupt();
    }
    if (placement !== "inside the callback") release();
    return { r, events, release };
  }

  it("1a. a stop after the host's handler on the permission-sync step: the capture once before it, then nothing", async () => {
    const { r, events } = await permissionStep("after the host's handler");
    await waitFor(() => r.ends.length === 1);
    await tick(30);
    expect(events).toEqual(["capture", "stop"]);
    expect(r.test.agys.reduce((n, agy) => n + agy.count("session/prompt"), 0)).toBe(0);
    expect(r.acks).toEqual([]);
    expect(r.ends).toEqual([expect.objectContaining({ turnToken: "t1", error: { reason: "interrupted" } })]);
  });

  it("1b. control: the same staged input without a stop captures once, listens once and spawns once", async () => {
    const { r, events } = await permissionStep("none");
    const agy = await prompted(r, 1);
    expect(events).toEqual(["capture", "listen", "spawn"]);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
  });

  it("1c. a stop before the step resolves: no capture, listen or spawn", async () => {
    const { r, events } = await permissionStep("before the resolution");
    await waitFor(() => r.ends.length === 1);
    await tick(30);
    expect(events).toEqual(["stop"]);
    expect(r.ends).toEqual([expect.objectContaining({ turnToken: "t1", error: { reason: "interrupted" } })]);
  });

  it("1d. a stop inside the step's callback: settles while the promise is held; its late resolution publishes nothing", async () => {
    const { r, events, release } = await permissionStep("inside the callback");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends).toEqual([expect.objectContaining({ turnToken: "t1", error: { reason: "interrupted" } })]);
    release();
    await tick(30);
    expect(events).toEqual(["stop"]);
    expect(r.test.agys).toHaveLength(0);
    expect(r.acks).toEqual([]);
  });

  it.each(["applied", "refused"] as const)("2. a model step held across an interrupt publishes nothing when it is %s later", async (how) => {
    const { r } = clocked();
    await r.test.host.setModel("gemini-4-neon");
    r.test.onSpawn = (agy) => {
      agy.hold.add("session/set_config_option");
      agy.survivesTerm = true;
      if (how === "refused") agy.rejectValue = "gemini-4-neon";
    };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.count("session/set_config_option") === 1);
    const agy = r.test.agys[0]!;
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1);
    agy.hold.delete("session/set_config_option");
    agy.release("session/set_config_option");
    await tick(30);
    expect(agy.exitCode).toBeNull();
    expect(ext(r)).toMatchObject({ model: "", pending_model: "gemini-4-neon" });
    expect(r.states.some((s) => (s.ext as Record<string, any>).switch_error !== undefined)).toBe(false);
  });

  it("3. a <model>-<level> slug held on its model step sends no level after an interrupt", async () => {
    const { r } = clocked();
    await r.test.host.setModel("gemini-4-neon-high");
    r.test.onSpawn = (agy) => { agy.hold.add("session/set_config_option"); agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.count("session/set_config_option") === 1);
    const agy = r.test.agys[0]!;
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1);
    agy.hold.delete("session/set_config_option");
    agy.release("session/set_config_option");
    await tick(30);
    expect(agy.requests.filter((q) => q.method === "session/set_config_option").map((q) => q.params.configId)).toEqual(["model"]);
  });

  // A plain slug would publish on release; a <model>-<level> slug would send
  // its level.
  it.each(["gemini-4-neon", "gemini-4-neon-high"])("4. the readiness bound settles the input while the model step for %s is held; the step sends and publishes nothing after its release (C3)", async (slug) => {
    const { r } = clocked({}, { mcpReadyTimeoutMs: 25 });
    await r.test.host.setModel(slug);
    r.test.onSpawn = (agy) => { agy.listOnAttach = false; agy.hold.add("session/set_config_option"); agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.count("session/set_config_option") === 1);
    const agy = r.test.agys[0]!;
    await waitFor(() => r.ends.length === 1, () => r.ends, 1_000);
    expect(r.ends[0]!.error).toEqual({ detail: "kaoiro MCP server did not connect" });
    agy.hold.delete("session/set_config_option");
    agy.release("session/set_config_option");
    await tick(30);
    expect(agy.exitCode).toBeNull();
    expect(agy.count("session/set_config_option")).toBe(1);
    expect(ext(r)).toMatchObject({ model: "", pending_model: slug });
    expect(r.states.some((s) => (s.ext as Record<string, any>).switch_error !== undefined)).toBe(false);
  });

  it.each([
    ["6. a fresh attach", "session/new", {}],
    ["7. a resume attach", "session/resume", { resumeSessionId: "stored" }],
  ] as const)("%s sends nothing more after an interrupt while initialize is held", async (_label, method, options) => {
    const { r } = clocked({}, options);
    r.test.onSpawn = (agy) => { agy.hold.add("initialize"); agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.count("initialize") === 1);
    const agy = r.test.agys[0]!;
    await r.test.host.interrupt();
    await waitFor(() => r.ends.length === 1);
    agy.hold.delete("initialize");
    agy.release("initialize");
    await tick(30);
    expect(agy.exitCode).toBeNull();
    expect(agy.count(method)).toBe(0);
    expect(r.ends).toEqual([expect.objectContaining({ turnToken: "t1", error: { reason: "interrupted" } })]);
  });

  it.each([true, false])("8. a resume refusal released after an interrupt=%s refuses the launch only while owned", async (interrupted) => {
    const refused: string[] = [];
    const { r } = clocked({}, {
      resumeSessionId: "stored",
      recovery: { accept: () => true, confirm: () => true, observe: () => true, refuseLaunch: () => refused.push("refused"), failure: undefined },
    });
    r.test.onSpawn = (agy) => { agy.rejectResume = true; agy.hold.add("session/resume"); agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.count("session/resume") === 1);
    const agy = r.test.agys[0]!;
    if (interrupted) {
      await r.test.host.interrupt();
      await waitFor(() => r.ends.length === 1);
    }
    agy.hold.delete("session/resume");
    agy.release("session/resume");
    await waitFor(() => r.ends.length === 1);
    await tick(30);
    expect(r.ends).toHaveLength(1);
    if (interrupted) {
      expect(refused).toEqual([]);
      expect(r.ends[0]!.error).toEqual({ reason: "interrupted" });
    } else {
      expect(refused).toEqual(["refused"]);
      expect(r.ends[0]!.error).toEqual({ detail: "antigravity_resume_failed", reason: "api_error" });
    }
  });

  it("9. readiness to hand-off: preparation never runs after a stop, and when it ran the prompt was handed in the same turn", async () => {
    const outcomes: { k: number; prepared: boolean; handed: boolean }[] = [];
    for (let k = 0; k <= 12; k += 1) {
      const events: string[] = [];
      let ready!: () => void;
      const readiness = new Promise<void>((resolve) => { ready = resolve; });
      const { r } = clocked({ model: "gemini-4-neon" }, {
        toolHostListen: async (descriptors: never, options: never) => {
          const host = await ToolHost.listen(descriptors, options);
          host.listed = () => readiness;
          return host;
        },
        prepareInput: () => { events.push("prepare"); return undefined; },
      });
      r.test.onSpawn = (agy) => { agy.hold.add("session/set_config_option"); agy.survivesTerm = true; };
      await r.test.host.send("one", undefined, undefined, "t1");
      await waitFor(() => r.test.agys[0]?.count("session/set_config_option") === 1);
      const agy = r.test.agys[0]!;
      agy.hold.delete("session/set_config_option");
      agy.release("session/set_config_option");
      // The model step completes; the host then waits on readiness alone.
      await tick();
      ready();
      await new Promise<void>((done) => {
        let left = k;
        const step = (): void => {
          if (left > 0) {
            left -= 1;
            queueMicrotask(step);
            return;
          }
          events.push("stop");
          void r.test.host.interrupt();
          done();
        };
        step();
      });
      await waitFor(() => r.ends.length === 1, () => ({ k, events }), 2_000);
      await tick();
      const prepared = events.includes("prepare");
      const handed = agy.stdin.destroyed || agy.count("session/prompt") > 0;
      outcomes.push({ k, prepared, handed });
      if (prepared) expect(events.indexOf("prepare"), `k=${k}`).toBeLessThan(events.indexOf("stop"));
      if (prepared) expect(handed, `k=${k}`).toBe(true);
      expect(r.ends[0]!.error, `k=${k}`).toEqual({ reason: "interrupted" });
    }
    expect(outcomes.some((o) => o.prepared)).toBe(true);
    expect(outcomes.some((o) => !o.prepared)).toBe(true);
  });

  it.each([
    ["10a. text", { text: "prepared", conversationIds: [] }],
    ["10b. null", null],
  ] as const)("%s: a stop inside preparation settles the input as interrupted and writes nothing", async (_label, value) => {
    const box = {} as { r: Recorded };
    const { r } = clocked({}, { prepareInput: () => { void box.r.test.host.interrupt(); return value; } });
    box.r = r;
    r.test.onSpawn = (agy) => { agy.survivesTerm = true; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1, () => r.ends, 2_000);
    await tick(30);
    const agy = r.test.agys[0]!;
    expect(r.ends).toEqual([expect.objectContaining({ turnToken: "t1", error: { reason: "interrupted" } })]);
    expect(agy.count("session/prompt")).toBe(0);
    expect(r.acks).toEqual([]);
    expect(agy.exitCode).toBeNull();
    expect(agy.signalCode).toBeNull();
  });

  it("10. control: an owned preparation's text is written once and ACKed once", async () => {
    const r = setup({}, { prepareInput: () => ({ text: "prepared", conversationIds: ["c1"] }) });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    expect(agy.count("session/prompt")).toBe(1);
    expect(JSON.stringify(agy.requests.find((q) => q.method === "session/prompt")!.params)).toContain("prepared");
    agy.message("x");
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]).not.toHaveProperty("undispatched");
    expect(r.acks).toEqual(["t1"]);
  });
});

describe("AntigravityHost over ACP: causes through the start (C4)", () => {
  const rpc = { code: -32603, message: "restore refused" };
  const auth = { code: -32000, message: "Authentication required" };

  async function started(model: string | undefined, pending: string | undefined, script: FakeAgy["configScript"]): Promise<Recorded> {
    const r = setup(model === undefined ? {} : { model });
    if (pending !== undefined) await r.test.host.setModel(pending);
    r.test.onSpawn = (agy) => { agy.configScript.push(...script); };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1 || r.test.agys[0]?.promptOpen === true);
    return r;
  }

  it.each([
    ["1. a pending step fails with an RPC error mentioning 429, its restore refused", undefined, "gemini-4-neon",
      [{ code: -32000, message: "upstream returned 429" }, rpc], { detail: "antigravity_model_restore_failed: upstream returned 429", reason: "api_error" }],
    ["2. a pending step fails with the auth error, its restore refused with another RPC error", undefined, "gemini-4-neon",
      [auth, rpc], { detail: "antigravity_auth_required" }],
    ["3. a pending step acknowledged without applying, its restore refused", undefined, "gemini-4-neon",
      ["ack", rpc], { detail: "antigravity_model_restore_failed: model not verified", reason: "api_error" }],
    ["4. the committed step refused with an RPC error", "gemini-4-neon", undefined,
      [rpc], { detail: "antigravity_model_not_applied:gemini-4-neon", reason: "api_error" }],
    ["5. the committed step refused with the auth error", "gemini-4-neon", undefined,
      [auth], { detail: "antigravity_auth_required" }],
    ["7b. control: a plain mismatch whose restore is acknowledged without applying", undefined, "gemini-4-neon-ultra",
      ["apply", "ack"], { detail: "antigravity_model_restore_failed: level not offered" }],
  ] as const)("%s", async (_label, model, pending, script, expected) => {
    const r = await started(model, pending, [...script]);
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual(expected);
    expect(r.test.agys[0]!.count("session/prompt")).toBe(0);
  });

  it("1. the text alone would read as a rate limit; the reason keeps it an API error", () => {
    const detail = "antigravity_model_restore_failed: upstream returned 429";
    expect(classifyInterAgentError({ detail }).code).toBe("rate_limit");
    expect(classifyInterAgentError({ detail, reason: "api_error" }).code).toBe("api_error");
  });

  it("redacts credential-shaped switch errors before publishing", async () => {
    const r = await started(undefined, "gemini-4-neon", [
      { code: -32000, message: "api_key=abcdef123456" },
    ]);
    const agy = await prompted(r, 1);
    const errors = r.states.map((s) =>
      (s.ext as Record<string, any>).switch_error).filter(Boolean);
    expect(errors.at(-1)).toEqual({
      kind: "model",
      requested: "gemini-4-neon",
      reason: "api_key=********3456",
      rolled_back_to: "",
    });
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toBeUndefined();
  });

  it("7a. control: a plain mismatch whose restore succeeds reports switch_error and the input runs", async () => {
    const r = await started(undefined, "gemini-4-neon", ["ack"]);
    const agy = await prompted(r, 1);
    const errors = r.states.map((s) => (s.ext as Record<string, any>).switch_error).filter(Boolean);
    expect(errors.at(-1)).toEqual({ kind: "model", requested: "gemini-4-neon", reason: "model not verified", rolled_back_to: "" });
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toBeUndefined();
  });
});

describe("AntigravityHost over ACP: inbound lines by form (C5)", () => {
  it("served forms and replies add no record; crossed names, an oversized line and a malformed line are recorded once each", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.survivesTerm = true;
    agy.message("served");
    agy.request("q1", "session/update", { sessionId: agy.sessionId });
    agy.line(JSON.stringify({ jsonrpc: "2.0", method: "session/request_permission", params: {} }));
    agy.request("q2", "x/big", { pad: "x".repeat(4 * 1024 * 1024) });
    agy.line("not json");
    await waitFor(() => agy.responses.some((m) => m.id === "q1") && agy.responses.some((m) => m.id === "q2"));
    await tick();
    expect(agy.responses.find((m) => m.id === "q1")).toMatchObject({ error: { code: -32601 } });
    expect(agy.responses.find((m) => m.id === "q2")).toMatchObject({ error: { code: -32601 } });
    expect(r.outOfTurn).toEqual([
      { eventKind: "other:session/update" },
      { eventKind: "other:session/request_permission" },
      { eventKind: "unknown:oversized" },
      { eventKind: "unknown:malformed" },
    ]);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]).toMatchObject({ terminal: true });
    expect(r.ends[0]!.error).toBeUndefined();
    void agy.ask("x", "read_file");
    await waitFor(() => r.outOfTurn.length === 5);
    expect(r.outOfTurn[4]).toEqual({ eventKind: "session/request_permission", callId: "x" });
  });

  it("a batch is recorded once and closes the connection; the input settles by the closed-connection route", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.message("hi");
    await waitFor(() => r.acks.length === 1);
    agy.line(JSON.stringify([
      { jsonrpc: "2.0", method: "session/update", params: { sessionId: agy.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b" } } } },
      { jsonrpc: "2.0", id: "b1", method: "x/other", params: {} },
    ]));
    await waitFor(() => r.ends.length === 1);
    expect(r.outOfTurn).toEqual([{ eventKind: "unknown:batch" }]);
    expect(r.ends[0]!.error).toEqual({ detail: "agy_exit_without_result" });
  });
});

// Issue #222 F3, inventory row A1: whoami shows only the observation applied
// to the current session, never the declared values.
describe("AntigravityHost self view through whoami (issue #222 A1)", () => {
  async function whoamiOf(r: Recorded): Promise<Record<string, any>> {
    const tool = new InterAgentTool({
      config: config(),
      getState: () => "idle",
      send: () => {},
      getWhoami: () => ({ agent_id: "a1", persona: { id: "p", name: "P", sprite_set: "p" }, state: "idle",
        ...r.test.host.statusSnapshot() }) as WhoamiSnapshot,
    });
    return JSON.parse((await tool.whoami()).content[0]!.text) as Record<string, any>;
  }

  async function appliedToCurrentSession() {
    const switched = switching();
    const { r, control } = switched;
    const requested = { sandbox: "danger-full-access", network_access: true, approval: "never" } as const;
    await r.test.host.setPermission({ revision: 3, requested });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(control()).toMatchObject({ status: "applied", effective: { session_id: "session-1" } });
    return { ...switched, requested };
  }

  it("shows the observation applied to the current session", async () => {
    const { r, control } = await appliedToCurrentSession();
    const self = await whoamiOf(r);
    expect(self.session_id).toBe("session-1");
    expect(self.permission).toEqual(control().effective.permission);
    expect(self.network_access).toBe(control().effective.network_access);
  });

  it("omits both for an applied observation of another session", async () => {
    const { r, requested, control } = await appliedToCurrentSession();
    const effective = { ...control().effective, revision: 4, session_id: "other-session" };
    r.test.host.applyPermissionSync({
      version: "0", next: { revision: 4, requested },
      control: { ...control(), revision: 4, status: "applied", effective },
    } as never);
    const self = await whoamiOf(r);
    expect(self.session_id).toBe("session-1");
    expect(self).not.toHaveProperty("permission");
    expect(self).not.toHaveProperty("network_access");
  });

  for (const status of ["pending", "failed"] as const) {
    it(`omits both for a ${status} control carrying an observation of the current session`, async () => {
      const { r, requested, control } = await appliedToCurrentSession();
      const effective = { ...control().effective, revision: 4 };
      const { effective: _applied, ...rest } = control();
      r.test.host.applyPermissionSync({
        version: "0", next: { revision: 4, requested },
        control: { ...rest, revision: 4, status, effective, ...(status === "failed" ? { reason: "restart_failed" } : {}) },
      } as never);
      expect(control()).toMatchObject({ status, effective: { session_id: "session-1" } });
      const self = await whoamiOf(r);
      expect(self.session_id).toBe("session-1");
      expect(self).not.toHaveProperty("permission");
      expect(self).not.toHaveProperty("network_access");
    });
  }

  it("omits both without an observation, although the ext declares them", async () => {
    const { r } = switching();
    expect(r.test.host.statusExtSnapshot()).toMatchObject({ permission: { enforcement: "advisory" } });
    const self = await whoamiOf(r);
    expect(self).not.toHaveProperty("permission");
    expect(self).not.toHaveProperty("network_access");
    expect(self).not.toHaveProperty("session_capabilities");
    expect(self).not.toHaveProperty("models");
  });
});

describe("AntigravityHost over ACP: an input that ends before its prompt write begins is undispatched (issue #1469)", () => {
  const authRequired = { code: -32000, message: "Authentication required" };
  const recovery = { accept: () => true, confirm: () => true, observe: () => true, refuseLaunch: () => {}, failure: undefined };

  /** Each older start failure, one injection per row of the design's table. */
  const older: [string, () => Recorded, string][] = [
    ["row 11: authentication required", () => {
      const r = setup();
      r.test.onSpawn = (agy) => { agy.failRequest.set("initialize", authRequired); };
      return r;
    }, "antigravity_auth_required"],
    ["row 12: another JSON-RPC error", () => {
      const r = setup();
      r.test.onSpawn = (agy) => { agy.failRequest.set("initialize", { code: -32000, message: "upstream failed" }); };
      return r;
    }, "antigravity_api_error: upstream failed"],
    ["row 13: resume refused", () => {
      const r = setup({}, { resumeSessionId: "stored", recovery });
      r.test.onSpawn = (agy) => { agy.rejectResume = true; };
      return r;
    }, "antigravity_resume_failed"],
    ["row 13: resume echoed another session", () => {
      const r = setup({}, { resumeSessionId: "stored", recovery });
      r.test.onSpawn = (agy) => { agy.resumeEcho = "another"; };
      return r;
    }, "antigravity_resume_echoed_another_session"],
    ["row 14: model not applied", () => setup({ model: "gone-model" }), "antigravity_model_not_applied:gone-model"],
    ["row 15: MCP server not listed", () => {
      const r = setup({}, { mcpReadyTimeoutMs: 50 });
      r.test.onSpawn = (agy) => { agy.listOnAttach = false; };
      return r;
    }, "kaoiro MCP server did not connect"],
    ["row 9: spawn throws", () => setup({}, { spawn: () => { throw new Error("no exec"); } }), "antigravity_cli_spawn_failure: no exec"],
    ["row 10: child process error", () => {
      const r = setup();
      r.test.onSpawn = (agy) => {
        Object.defineProperty(agy, "pid", { value: undefined });
        process.nextTick(() => {
          agy.exitCode = -2;
          agy.emit("error", Object.assign(new Error("spawn /fake/agy ENOENT"), { code: "ENOENT" }));
          agy.stdout.end();
          agy.stderr.end();
          agy.emit("close", -2, null);
        });
      };
      return r;
    }, "antigravity_cli_process_error: spawn /fake/agy ENOENT"],
    ["row 7: tool host listener throws", () => setup({}, { toolHostListen: async () => { throw new Error("tool host unavailable"); } }), "tool host unavailable"],
    ["row 7: gate listener throws", () => setup({}, { gateServerListen: async () => { throw new Error("gate unavailable"); } }), "gate unavailable"],
    ["row 16: prepareInput throws", () => setup({}, { prepareInput: () => { throw new Error("prepare failed"); } }), "prepare failed"],
    ["row 16: waitForPermissionSync rejects", () => setup({}, { waitForPermissionSync: async () => { throw new Error("sync failed"); } }), "sync failed"],
  ];

  it.each(older)("%s ends undispatched: no prompt is written, nothing is acknowledged, the detail is unchanged", async (_label, make, detail) => {
    const r = make();
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1, () => r.ends, 2_000);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", undispatched: true, error: { detail } });
    // Only the refusals of issue 1461 keep their earlier retirement.
    expect(r.ends[0]).not.toHaveProperty("preDispatchRefusal");
    for (const agy of r.test.agys) expect(agy.count("session/prompt")).toBe(0);
    expect(r.acks).toEqual([]);
  });

  it("row 6: an unusable agy executable fails the input before any process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-agy-1469-"));
    try {
      const r = setup({ antigravity_cli_path: join(dir, "missing-agy") }, { agyPath: undefined });
      await r.test.host.send("one", undefined, undefined, "t1");
      await waitFor(() => r.ends.length === 1, () => r.ends, 2_000);
      expect(r.ends[0]).toMatchObject({ turnToken: "t1", undispatched: true, error: { detail: "antigravity_cli_unavailable:executable_missing" } });
      expect(r.test.agys).toHaveLength(0);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("a start failure that is not an RPC error keeps its detail and still retires the next input's turn independently", async () => {
    const r = setup({}, { mcpReadyTimeoutMs: 50 });
    r.test.onSpawn = (agy) => { agy.listOnAttach = r.test.agys.length !== 1; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await r.test.host.send("two", undefined, undefined, "t2");
    await waitFor(() => r.ends.length === 1, () => r.ends, 2_000);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", undispatched: true });
    const next = await prompted(r, 2);
    next.respond("end_turn");
    await waitFor(() => r.ends.length === 2);
    expect(r.ends[1]).toMatchObject({ turnToken: "t2", terminal: true });
    expect(r.ends[1]).not.toHaveProperty("undispatched");
    expect(r.acks).toEqual(["t2"]);
  });

  it.each([
    ["released", undefined],
    ["released with a failed write", new Error("EPIPE")],
  ] as const)("a prompt settled by its response before its write began is never written (earlier write %s)", async (_label, releaseError) => {
    const { r, handed } = heldNew();
    await r.test.host.send("queued text", undefined, undefined, "t1");
    const { agy, skip } = await queued(r, handed);
    // The prompt's request id is the one after the last request agy received.
    const last = agy.requests.filter((q) => q.id !== undefined).at(-1)!.id;
    agy.line(JSON.stringify({ jsonrpc: "2.0", id: Number(last) + 1, result: { stopReason: "end_turn" } }));
    await waitFor(() => r.ends.length === 1, () => r.ends, 2_000);
    expect(r.ends[0]).toMatchObject({ turnToken: "t1", error: { detail: UNCONFIRMED }, undispatched: true });
    // The output is closed before the input is reported.
    expect(agy.stdin.destroyed).toBe(true);
    agy.releaseWrite(releaseError);
    await tick();
    expect(agy.writtenAfter(skip)).not.toContain("session/prompt");
    expect(agy.count("session/prompt")).toBe(0);
    expect(r.acks).toEqual([]);
  });
});

describe("AntigravityHost gemini-api-key authentication (issue #1333)", () => {
  it("passes fixed dummy env and --settings to probes, starts agy acp without GEMINI_API_KEY, authenticates with _meta.apiKey before session/new and session/resume, and never logs the secret", async () => {
    const fs = await import("node:fs");
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-host-gk-"));
    const keyFile = join(dir, "gemini.key");
    const secret = "fixture-secret-key-alpha-1";
    writeFileSync(keyFile, `${secret}\n`);
    fs.chmodSync(keyFile, 0o600);

    const hookProbeCalls: { args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const modelProbeCalls: { args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const usageSpawn = vi.fn();
    const stderrSpy = vi.spyOn(process.stderr, "write");

    try {
      const r = setup(
        { antigravity_api_key_file: keyFile },
        {
          probeModels: undefined,
          usageSpawn,
          probeSpawn: (_command: string, args: string[], opts?: { cwd: string; env?: NodeJS.ProcessEnv }) => {
            hookProbeCalls.push({ args, env: opts?.env });
            return fakeHookList(hookGroups(args));
          },
          modelsProbeSpawn: (_command: string, args: string[], opts?: { cwd: string; env?: NodeJS.ProcessEnv }) => {
            modelProbeCalls.push({ args, env: opts?.env });
            const child = Object.assign(new EventEmitter(), {
              stdout: new PassThrough(),
              stderr: new PassThrough(),
            });
            queueMicrotask(() => {
              child.stdout.end("gemini-3.6-flash-high\tGemini 3.6 Flash High\n");
              child.emit("close", 0);
            });
            return child;
          },
        },
      );

      await waitFor(() => modelProbeCalls.length === 1);
      expect(modelProbeCalls[0]!.args).toEqual(["--settings", '{"modelProvider":"gemini"}', "models"]);
      expect(modelProbeCalls[0]!.env?.GEMINI_API_KEY).toBe("kaoiro-probe-dummy");
      expect(modelProbeCalls[0]!.env?.GEMINI_API_KEY).not.toBe(secret);

      await r.test.host.send("turn 1", undefined, undefined, "t1");
      await waitFor(() => r.test.agys.length === 1 && r.test.agy().promptOpen);
      const agy1 = r.test.agy();
      expect(hookProbeCalls).toHaveLength(1);
      expect(hookProbeCalls[0]!.args.slice(0, 3)).toEqual([
        "--settings",
        '{"modelProvider":"gemini"}',
        "-p",
      ]);
      expect(hookProbeCalls[0]!.env?.GEMINI_API_KEY).toBe("kaoiro-probe-dummy");
      expect(hookProbeCalls[0]!.env?.GEMINI_API_KEY).not.toBe(secret);
      expect(Object.hasOwn(agy1.env, "GEMINI_API_KEY")).toBe(false);
      expect(agy1.requests.map((req) => req.method).slice(0, 3)).toEqual([
        "initialize",
        "authenticate",
        "session/new",
      ]);
      expect(agy1.requests[1]!.params).toEqual({
        methodId: "gemini-api-key",
        _meta: { apiKey: secret },
      });
      agy1.respond("end_turn");
      await waitFor(() => r.ends.length === 1);

      // Key rotation between turns takes effect on the next generation/resume.
      const rotatedSecret = "fixture-secret-key-beta-2";
      writeFileSync(keyFile, `${rotatedSecret}\n`);
      fs.chmodSync(keyFile, 0o600);
      await r.test.host.send("turn 2", undefined, undefined, "t2");
      await waitFor(() => r.test.agys.length === 2 && r.test.agy().promptOpen);
      const agy2 = r.test.agy();
      expect(Object.hasOwn(agy2.env, "GEMINI_API_KEY")).toBe(false);
      expect(agy2.requests.map((req) => req.method).slice(0, 3)).toEqual([
        "initialize",
        "authenticate",
        "session/resume",
      ]);
      expect(agy2.requests[1]!.params).toEqual({
        methodId: "gemini-api-key",
        _meta: { apiKey: rotatedSecret },
      });
      agy2.respond("end_turn");
      await waitFor(() => r.ends.length === 2);

      expect(usageSpawn).not.toHaveBeenCalled();
      for (const capture of [r.logs, r.states, r.outOfTurn, stderrSpy.mock.calls]) {
        const text = JSON.stringify(capture);
        expect(text).not.toContain(secret);
        expect(text).not.toContain(rotatedSecret);
      }

      // Breaking the key file between turns fails closed before spawning agy acp or leaking contents.
      const brokenSecret = "fixture-secret-broken-line1";
      writeFileSync(keyFile, `${brokenSecret}\nsecond-line\n`);
      await r.test.host.send("turn 3", undefined, undefined, "t3");
      await waitFor(() => r.ends.length === 3);
      expect(r.test.agys).toHaveLength(2);
      expect(r.ends[2]).toMatchObject({
        turnToken: "t3",
        error: { detail: "antigravity_auth_required" },
        terminal: false,
      });
      for (const capture of [r.logs, r.states, r.ends, stderrSpy.mock.calls]) {
        expect(JSON.stringify(capture)).not.toContain(brokenSecret);
      }
    } finally {
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops before session/new with start_failed when authenticate fails and omits authenticate when antigravity_api_key_file is unset", async () => {
    const fs = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-host-gk-fail-"));
    const keyFile = join(dir, "gemini.key");
    writeFileSync(keyFile, "fixture-key-for-auth-fail\n");
    fs.chmodSync(keyFile, 0o600);

    try {
      const rFail = setup({ antigravity_api_key_file: keyFile });
      rFail.test.onSpawn = (agy: FakeAgy) => {
        agy.failRequest.set("authenticate", { code: -32602, message: "Invalid params" });
      };
      await rFail.test.host.send("turn 1", undefined, undefined, "t-auth-fail");
      await waitFor(() => rFail.ends.length === 1);
      expect(rFail.test.agy().count("authenticate")).toBe(1);
      expect(rFail.test.agy().count("session/new")).toBe(0);
      expect(rFail.ends[0]).toMatchObject({ turnToken: "t-auth-fail", terminal: false });

      const probeCalls: string[][] = [];
      const rUnset = setup(
        {},
        {
          probeSpawn: (_command: string, args: string[]) => {
            probeCalls.push(args);
            return fakeHookList(hookGroups(args));
          },
        },
      );
      await rUnset.test.host.send("turn normal", undefined, undefined, "t-normal");
      await waitFor(() => rUnset.test.agys.length === 1 && rUnset.test.agy().promptOpen);
      expect(rUnset.test.agy().count("authenticate")).toBe(0);
      expect(probeCalls[0]).not.toContain("--settings");
      rUnset.test.agy().respond("end_turn");
      await waitFor(() => rUnset.ends.length === 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 10 characters of the key would survive the 16 KiB clip if it were
  // masked only after that.
  const clipped = "x".repeat(16_384 - "antigravity_api_error: ".length - 10);
  it.each<[string, (agy: FakeAgy, text: string) => void, string?, Record<string, unknown>?]>([
    ["an initialize error", (agy, message) => { agy.failRequest.set("initialize", { code: -32000, message }); }],
    ["an authenticate error", (agy, message) => { agy.failRequest.set("authenticate", { code: -32602, message }); }],
    ["an error longer than the clip", (agy, message) => { agy.failRequest.set("authenticate", { code: -32602, message }); }, clipped],
    ["a session/new error", (agy, message) => { agy.failRequest.set("session/new", { code: -32000, message }); }],
    ["a session/resume error", (agy, message) => { agy.failRequest.set("session/resume", { code: -32000, message }); }, "", { resumeSessionId: "stored" }],
    ["a model switch that rolls back", (agy, message) => {
      agy.configScript.push({ code: -32603, message });
      agy.once("prompt", () => agy.respond("end_turn"));
    }],
    ["a model switch that cannot be restored", (agy, message) => {
      agy.configScript.push({ code: -32603, message }, { code: -32603, message });
    }],
    ["a session/prompt error", (agy, message) => { agy.once("prompt", () => agy.fail(-32000, message)); }],
    ["a stop reason", (agy, reason) => { agy.once("prompt", () => agy.respond(reason)); }],
  ])("masks the key that agy repeats in %s", async (_label, repeat, before = "", options = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-host-gk-echo-"));
    const keyFile = join(dir, "gemini.key");
    const secret = "AIzaFAKE-1333-repeated-by-agy";
    // Padded in the file, unpadded in what agy repeats.
    writeFileSync(keyFile, `${secret} \n`, { mode: 0o600 });
    try {
      const r = setup({ antigravity_api_key_file: keyFile }, options);
      r.test.onSpawn = (agy: FakeAgy) => repeat(agy, `${before}${secret}`);
      await r.test.host.setModel("gemini-4-neon");
      await r.test.host.send("one", undefined, undefined, "t1");
      await waitFor(() => r.ends.length === 1);
      const published = JSON.stringify([r.states, r.logs, r.ends]);
      expect(published).toContain("<REDACTED>");
      expect(published).not.toContain(secret.slice(0, 8));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AntigravityHost over ACP: a loop that stopped with an error (issue #1854)", () => {
  const QUOTED = "\n⚠ agent executor error: generating and executing: Error 503\n";
  const ERROR = (agy: FakeAgy, error: unknown = "boom", session?: string) => agy.stop(true, session, "ERROR", error);

  it.each<[string, boolean, (agy: FakeAgy) => Promise<unknown>]>([
    ["ERROR", true, (agy) => ERROR(agy)],
    ["a normal stop, with a reply that quotes the error", false, async (agy) => { await agy.stop(true); agy.message(QUOTED); }],
    ["MAX_TURNS with an error text", false, (agy) => agy.stop(true, undefined, "MAX_TURNS", "boom")],
    ["USER_CANCELED with an error text", false, (agy) => agy.stop(true, undefined, "USER_CANCELED", "boom")],
    ["a subagent's ERROR", false, (agy) => ERROR(agy, "boom", "session-sub")],
    ["ERROR, then a normal stop", false, async (agy) => { await ERROR(agy); await agy.stop(true); }],
    ["a continued stop, then ERROR", true, async (agy) => { await agy.stop(false); await ERROR(agy); }],
  ])("after %s, end_turn failed: %s", async (_label, failed, stops) => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    await stops(agy);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.terminal).toBe(true);
    expect(r.ends[0]!.error).toEqual(failed ? { detail: "antigravity_turn_failed: boom", reason: "api_error" } : undefined);
    expect(r.results()[0]!.is_error === true).toBe(failed);
    expect(r.states.some((e) => e.state === "error")).toBe(failed);
    expect(r.states.some((e) => e.state === "done")).toBe(!failed);
  });

  it("ignores an ERROR before the prompt, and one of the turn before", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { if (r.test.agys.length < 2) agy.hold.add("session/set_mode"); };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.requests.some((q) => q.method === "session/set_mode") === true);
    await ERROR(r.test.agys[0]!);
    r.test.agys[0]!.release("session/set_mode");
    (await prompted(r, 1)).respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    await r.test.host.send("two", undefined, undefined, "t2");
    const failing = await prompted(r, 2);
    await ERROR(failing);
    failing.respond("end_turn");
    await waitFor(() => r.ends.length === 2);
    await r.test.host.send("three", undefined, undefined, "t3");
    (await prompted(r, 3)).respond("end_turn");
    await waitFor(() => r.ends.length === 3);
    expect(r.ends.map((end) => end.error?.detail)).toEqual([undefined, "antigravity_turn_failed: boom", undefined]);
  });

  it.each<[string, (r: Recorded, agy: FakeAgy) => void, Record<string, unknown>]>([
    ["an interrupt", (r) => { void r.test.host.interrupt(); }, { reason: "interrupted" }],
    ["the tool deadline", (r) => {
      r.test.host.requestInterruptForTurn("t1", { kind: "tool_timeout", stepIndex: 1, toolName: "x", elapsedMs: 1, toolTimeoutMs: 1 });
    }, { reason: "timeout" }],
    ["a process error", (_r, agy) => { agy.emit("error", new Error("EPIPE")); }, { detail: "antigravity_cli_process_error: EPIPE" }],
  ])("%s outranks the ERROR", async (_label, cause, error) => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    await ERROR(agy);
    cause(r, agy);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual(error);
  });

  it("still fails when the ERROR arrives after the watchdog asked for a stop", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r, 1);
    agy.hold.add("session/cancel");
    expect(r.test.host.requestInterruptForTurn("t1", { kind: "inactivity", idleMs: 1 })).toBe(true);
    await ERROR(agy);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toEqual({ detail: "antigravity_turn_failed: boom", reason: "api_error" });
  });

  // Longer than the prefix, so that a key cut by the clip of the text would
  // still show in the published detail.
  const key = Array.from({ length: 50 }, (_, i) => `K${String(i).padStart(3, "0")}`).join("");
  it.each<[string, unknown, string]>([
    ["null", null, ""], ["a number", 123, ""], ["an object", {}, ""], ["blanks", " \n", ""], ["nothing", undefined, ""],
    ["a rate limit", "Error 429, rate limit", ": Error 429, rate limit"],
    ["a token limit", "exceeded the output token limit", ": exceeded the output token limit"],
    ["the API key", `bad ${key}`, ": bad <REDACTED>"],
    ["the API key across the clip", `${"x".repeat(16_384 - 150)}${key}`, `: ${"x".repeat(16_384 - 150)}<REDACTED>`],
  ])("shows %s and gives a peer api_error", async (_label, error, shown) => {
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-host-loop-error-"));
    try {
      writeFileSync(join(dir, "gemini.key"), `${key}\n`, { mode: 0o600 });
      const r = setup({ antigravity_api_key_file: join(dir, "gemini.key") });
      await r.test.host.send("one", undefined, undefined, "t1");
      const agy = await prompted(r, 1);
      await agy.stop(true, undefined, "ERROR", error);
      agy.respond("end_turn");
      await waitFor(() => r.ends.length === 1);
      expect(classifyInterAgentError(r.ends[0]!.error!).code).toBe("api_error");
      const detail = r.results()[0]!.error_detail as string;
      expect(detail).toBe(`antigravity_turn_failed${shown}`);
      const published = JSON.stringify([r.states, r.logs, r.ends]);
      for (let i = 0; i + 8 <= key.length; i += 1) expect(published).not.toContain(key.slice(i, i + 8));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AntigravityHost in the standalone trial (issue #1753)", () => {
  const DN = { sandbox: "danger-full-access", approval: "on-request", network_access: true } as const;
  const DN_MAX = { max_sandbox: "danger-full-access", max_approval: "on-request", max_network_access: true };
  const trialHost = () => switching({ ...DN, ...DN_MAX } as Partial<WrapperConfig>, { standalone: true });
  const capabilities = (r: Recorded) => (r.states.at(-1)!.ext as Record<string, any>).session_capabilities;
  const NOT_DN = [
    { sandbox: "read-only", network_access: false, approval: "on-request" },
    { sandbox: "workspace-write", network_access: false, approval: "on-request" },
    { sandbox: "danger-full-access", network_access: true, approval: "untrusted" },
    { sandbox: "danger-full-access", network_access: false, approval: "on-request" },
  ] as const;

  it("advertises no switchable axis, where a regular host advertises its ceiling", () => {
    const { r } = trialHost();
    r.test.host.applyPermissionSync({ version: "0", control: null, next: null } as never);
    expect(capabilities(r)).toMatchObject({ supports_permission_switch: true, permission_switch_axes: {} });
    expect(Object.keys(capabilities(r).permission_switch_axes)).toEqual([]);
    const regular = switching({ ...DN, ...DN_MAX } as Partial<WrapperConfig>).r;
    regular.test.host.applyPermissionSync({ version: "0", control: null, next: null } as never);
    expect(capabilities(regular).permission_switch_axes).toEqual({
      sandbox: { max: "danger-full-access" }, approval: { max: "on-request" }, network_access: { max: true },
    });
  });

  it("starts agy without a sandbox or skip flag and asks for default, never auto", async () => {
    const { r } = trialHost();
    await r.test.host.send("hi", undefined, undefined, "t1");
    const agy = await prompted(r);
    expect(agy.args.slice(3)).toEqual([]);
    expect(agy.modes).toEqual(["default"]);
    expect(agy.requests.filter((q) => q.method === "session/set_mode").map((q) => q.params.modeId)).toEqual(["default"]);
  });

  it("ends the start before any prompt when agy refuses default", async () => {
    const { r } = trialHost();
    r.test.onSpawn = (agy) => agy.failRequest.set("session/set_mode", { code: -32602, message: "Invalid params" });
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.ends.length === 1);
    const agy = r.test.agys[0]!;
    expect(agy.count("session/prompt")).toBe(0);
    expect(agy.requests.filter((q) => q.method === "session/set_mode").map((q) => q.params.modeId)).toEqual(["default"]);
    expect(r.ends[0]!.error).toMatchObject({ detail: "antigravity_mode_unavailable" });
  });

  it.each(NOT_DN)("refuses a switch to %o and keeps running Dn", async (requested) => {
    const { r, control, lifecycle } = trialHost();
    await r.test.host.setPermission({ revision: 2, requested });
    expect(control()).toMatchObject({
      revision: 2, status: "failed", reason: "unsupported_permission_pair", rolled_back_to: DN,
    });
    expect(lifecycle.map((event) => [event.kind, event.details.reason])).toEqual([
      ["permission_failed", "unsupported_permission_pair"],
    ]);
    await r.test.host.send("hi", undefined, undefined, "t1");
    const agy = await prompted(r);
    expect(agy.args.slice(3)).toEqual([]);
    expect(agy.modes).toEqual(["default"]);
  });

  it.each(NOT_DN)("refuses a saved next selection of %o", async (requested) => {
    for (const [revision, status] of [[2, "pending"], [0, "unknown"]] as const) {
      const { r, control } = trialHost();
      r.test.host.applyPermissionSync({
        version: "0", next: { revision, requested },
        control: { revision, requested, status, constraints: { approval: requested.approval, enforcement: "advisory" } },
      } as never);
      expect(control()).toMatchObject({ revision, status: "failed", reason: "unsupported_permission_pair", rolled_back_to: DN });
      await r.test.host.send("hi", undefined, undefined, "t1");
      const agy = await prompted(r);
      expect(agy.args.slice(3)).toEqual([]);
      expect(agy.modes).toEqual(["default"]);
    }
  });

  it("accepts Dn itself, and a regular host accepts the narrower cells", async () => {
    const { r, control } = trialHost();
    await r.test.host.setPermission({ revision: 2, requested: DN });
    expect(control()).toMatchObject({ revision: 2, status: "pending" });
    const regular = switching({ ...DN, ...DN_MAX } as Partial<WrapperConfig>);
    await regular.r.test.host.setPermission({ revision: 2, requested: NOT_DN[0] });
    expect(regular.control()).toMatchObject({ revision: 2, status: "pending" });
  });
});

describe("AntigravityHost over ACP: context usage (issue #388)", () => {
  const SIZE = 1_048_576;
  const published = (r: Recorded) => {
    const context = (r.states.at(-1)!.ext as Record<string, any>).context;
    expect(r.test.host.statusSnapshot().context).toEqual(context);
    return context;
  };
  const used = (tokens: number, size = SIZE) => (agy: FakeAgy) =>
    agy.update({ sessionUpdate: "usage_update", used: tokens, size });
  /** One turn whose updates arrive in order; returns what it leaves published. */
  async function turn(r: Recorded, text: string, ...updates: ((agy: FakeAgy) => void)[]) {
    const count = r.ends.length + 1;
    await r.test.host.send(text, undefined, undefined, `t${count}`);
    const agy = await prompted(r, count);
    for (const update of updates) update(agy);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === count && r.states.at(-1)!.state === "waiting_input");
    return published(r);
  }

  it("publishes the last model call's count, not the turn's sum, to peers and to whoami", async () => {
    const r = setup();
    const step = (tokens: number, totalTokens: number) => (agy: FakeAgy) => agy.update({
      sessionUpdate: "usage_update", used: tokens, size: SIZE,
      _meta: { antigravity: { turnUsage: { totalTokens } } },
    });
    expect(await turn(r, "one", used(0), step(9_699, 9_699), step(9_899, 19_598))).toEqual({
      used_tokens: 9_899, max_tokens: SIZE, used_percentage: (100 * 9_899) / SIZE,
    });
    expect(await turn(r, "a turn without a reading")).toMatchObject({ used_tokens: 9_899 });
    expect(await turn(r, "over the window", used(1_200_005))).toMatchObject({ used_tokens: 1_200_005 });
  });

  it("omits an unusable reading and withdraws the one before it", async () => {
    const r = setup();
    expect(await turn(r, "a new session's zero", used(0))).toBeUndefined();
    for (const bad of [used(0), used(5, 0), used(Number.MAX_SAFE_INTEGER, 1)]) {
      expect(await turn(r, "good", used(100))).toMatchObject({ used_tokens: 100 });
      expect(await turn(r, "bad", bad)).toBeUndefined();
    }
  });

  it("ignores another session's reading and one outside the prompt", async () => {
    const r = setup();
    await turn(r, "one", used(100), (agy) =>
      agy.update({ sessionUpdate: "usage_update", used: 777, size: SIZE }, "session-other"));
    expect(published(r)).toMatchObject({ used_tokens: 100 });
    r.test.onSpawn = (agy) => { agy.hold.add("session/set_mode"); };
    await r.test.host.send("two", undefined, undefined, "t2");
    await waitFor(() => r.test.agys[1]?.count("session/set_mode") === 1);
    used(888)(r.test.agys[1]!);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.test.host.statusSnapshot().context).toMatchObject({ used_tokens: 100 });
    r.test.agys[1]!.hold.delete("session/set_mode");
    r.test.agys[1]!.release("session/set_mode");
    (await prompted(r, 2)).respond("end_turn");
    await waitFor(() => r.ends.length === 2);
  });

  it("withdraws the reading when another model is committed, not when the same one is", async () => {
    const r = setup();
    await turn(r, "one", used(100));
    await r.test.host.setModel("gemini-4-neon");
    expect(await turn(r, "switched")).toBeUndefined();
    await turn(r, "three", used(200));
    await r.test.host.setModel("gemini-4-neon");
    expect(await turn(r, "same model")).toMatchObject({ used_tokens: 200 });
  });

  it("withdraws the reading after `/compact` alone, and only when agy reported a call", async () => {
    const r = setup();
    await turn(r, "one", used(30_000));
    expect(await turn(r, "/compact")).toMatchObject({ used_tokens: 30_000 });
    expect(await turn(r, "/compact go on", used(31_000), used(15_000))).toMatchObject({ used_tokens: 15_000 });
    expect(await turn(r, " /compact ", used(0), used(16_000))).toBeUndefined();
    expect(await turn(r, "next", used(14_000))).toMatchObject({ used_tokens: 14_000 });
  });

  it.each([[-1, 10], [1, -10], [NaN, 10], [Infinity, 10], ["5", 10], [5, null], [undefined, 10],
    [2 ** 53, 2 ** 53 - 1], [1, 2 ** 53]])("reads nothing from used %s and size %s", (value, size) => {
    expect(contextUsage({ used: value, size })).toBeUndefined();
  });
});
