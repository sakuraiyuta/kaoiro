import "../../../scripts/test/fixtures/test-isolation.mjs";
import { RecoveryReporter, readRecoveryCheckpoint } from "@kaoiro/wrapper-core";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import {
  PermissionBroker,
  classifyInterAgentError,
  type Envelope,
  type PendingQuestionExt,
  type WrapperConfig,
} from "@kaoiro/agent-common";
import { GrokHost, type GrokHostOptions } from "../src/host.js";
import { readPidMarker } from "../../core/test/pid_marker.js";
import { GrokProcess } from "../src/grok/process.js";
import { AcpSession } from "../src/acp/session.js";
import * as events from "../src/grok/events.js";
import * as usage from "../src/grok/usage.js";
import { SubagentObserver } from "../src/grok/subagent_observer.js";
import type { GrokWireMetadata } from "../src/grok/wire.js";
const executable = fileURLToPath(
  new URL("./fixtures/grok.mjs", import.meta.url),
);
export const config: WrapperConfig = {
  agent_id: "grok-test",
  persona: { id: "default", name: "Default", sprite_set: "default" },
  display_name: "Grok test",
  server_url: "ws://127.0.0.1:1/agent",
};
const hosts: GrokHost[] = [];
const scratch: string[] = [];
// When set, the ACP request handler first waits for it. The SDK may run that
// handler after later text, and one test needs this order every time.
const late = vi.hoisted(() => ({ until: undefined as (() => Promise<unknown>) | undefined }));
vi.mock("../src/acp/connection.js", async (original) => {
  const real = await original<typeof import("../src/acp/connection.js")>();
  const connectAcp: typeof real.connectAcp = (child, handlers, extension) => real.connectAcp(child, {
    ...handlers, permission: (...args) => late.until
      ? late.until().then(() => handlers.permission(...args)) : handlers.permission(...args) }, extension);
  return { ...real, connectAcp };
});
afterEach(async () => {
  vi.useRealTimers();
  late.until = undefined;
  for (const host of hosts.splice(0)) {
    host.close();
    await host.closed;
  }
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
  vi.restoreAllMocks();
});
async function started(options: Partial<GrokHostOptions> = {}) {
  const envelopes: Envelope[] = [];
  const host = new GrokHost({
    config: { ...config },
    cwd: process.cwd(),
    personaPrompt: "PERSONA_AND_FOOTER",
    send: (e) => envelopes.push(e),
    decidePermission: async () => ({ allow: false }),
    executable,
    ...options,
  });
  hosts.push(host);
  const run = host.run();
  void run.catch(() => {});
  await vi.waitFor(() => expect(host.state).toBe("waiting_input"), {
    timeout: 5_000,
  });
  await vi.waitFor(() => expect(host.statusSnapshot()).toHaveProperty("rate_limits.seven_day"));
  return { host, envelopes, run };
}
function assistantLogs(envelopes: Envelope[]) {
  return envelopes.filter(e => e.type === "log" && e.payload.kind === "assistant");
}
const pendingQuestion: PendingQuestionExt = {
  request_id: "question-fixture",
  ts: "2026-10-14T00:00:00Z",
  questions: [{ header: "Continue", question: "Continue?", multiSelect: false, options: [
    { label: "Yes", description: "Continue" },
    { label: "No", description: "Stop" },
  ] }],
};

describe("subagent notifications", () => {
  it("keeps the child after the parent ends and closes it on its own finish", async () => {
    const { host, envelopes } = await started();
    await host.send("subagent-start");
    let tasks = envelopes.filter(e => e.type === "task");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.payload).toMatchObject({ kind: "started", status: "running",
      task_type: "local_agent", agent_id: config.agent_id });
    expect(envelopes.filter(e => e.type === "result").at(-1)?.payload.is_error).toBe(false);
    await host.send("subagent-finish");
    tasks = envelopes.filter(e => e.type === "task");
    expect(tasks).toHaveLength(2);
    expect(tasks[1]!.payload).toMatchObject({ kind: "completed", status: "completed",
      task_id: tasks[0]!.payload.task_id });
  });

  it("contains observer exceptions and keeps the parent turn working", async () => {
    const observe = SubagentObserver.prototype.observe;
    const spy = vi.spyOn(SubagentObserver.prototype, "observe").mockImplementation(function (
      this: SubagentObserver, note, parent, send,
    ) {
      const update = note.update as { sessionUpdate?: string } | undefined;
      if (["subagent_spawned", "turn_completed", "response_completed", "model_changed"]
        .includes(update?.sessionUpdate ?? "")) throw new Error("observer failure");
      return observe.call(this, note, parent, send);
    });
    const selection = vi.spyOn(usage, "reportedSelection");
    const { host, envelopes } = await started();
    await host.send("subagent-start");
    expect(envelopes.filter(e => e.type === "result").at(-1)?.payload)
      .toMatchObject({ text: "subagent-start", is_error: false });
    expect(host.statusExtSnapshot()).toHaveProperty("context.used_tokens", 1110);
    await host.send("rogue-model-changed");
    expect(selection.mock.calls.some(([note]) =>
      (note.update as { sessionUpdate?: string } | undefined)?.sessionUpdate === "model_changed"))
      .toBe(true);
    await host.send("after-failure");
    expect(spy).toHaveBeenCalled();
    expect(envelopes.filter(e => e.type === "result").at(-1)?.payload)
      .toMatchObject({ text: "after-failure", is_error: false });
  });

  it("keeps the parent working when observation and its diagnostic both throw", async () => {
    const { host, envelopes } = await started();
    const observe = SubagentObserver.prototype.observe;
    vi.spyOn(SubagentObserver.prototype, "observe").mockImplementation(function (
      this: SubagentObserver, note, parent, send,
    ) {
      if ((note.update as { sessionUpdate?: string } | undefined)?.sessionUpdate ===
          "subagent_spawned") throw new Error("observer failure");
      return observe.call(this, note, parent, send);
    });
    const write = process.stderr.write.bind(process.stderr);
    let failures = 0;
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      if (String(chunk).includes("grok subagent observation failed")) {
        failures += 1;
        throw new Error("diagnostic failure");
      }
      return write(chunk);
    }) as typeof process.stderr.write);
    await host.send("subagent-start");
    expect(failures).toBe(1);
    expect(envelopes.filter(e => e.type === "result").at(-1)?.payload)
      .toMatchObject({ text: "subagent-start", is_error: false });
    await host.send("after-failure");
    expect(envelopes.filter(e => e.type === "result").at(-1)?.payload)
      .toMatchObject({ text: "after-failure", is_error: false });
  });

  it("does not end a child merely because its parent was interrupted", async () => {
    const { host, envelopes } = await started();
    const turn = host.send("subagent-hold");
    await vi.waitFor(() => expect(host.state).toBe("tool_running"));
    expect(envelopes.filter(e => e.type === "task")).toHaveLength(1);
    await host.interrupt();
    await turn;
    expect(envelopes.filter(e => e.type === "task")).toHaveLength(1);
    await host.send("subagent-finish");
    expect(envelopes.filter(e => e.type === "task").map(e => e.payload.kind))
      .toEqual(["started", "completed"]);
  });

  it("does not infer a child from the observed failed spawn call", async () => {
    const { host, envelopes } = await started();
    await host.send("subagent-disabled");
    expect(envelopes.some(e => e.type === "task")).toBe(false);
    expect(envelopes.filter(e => e.type === "result").at(-1)?.payload.is_error).toBe(false);
  });

  it("keeps a child through a self-started turn and does not end it on close", async () => {
    const { host, envelopes } = await started();
    await host.send("subagent-start");
    await host.send("arm-foreign");
    await vi.waitFor(() => expect(envelopes.some(e => e.type === "log" &&
      e.payload.text === "Grok's own turn ended")).toBe(true), { timeout: 10_000 });
    expect(envelopes.filter(e => e.type === "task").map(e => e.payload.kind))
      .toEqual(["started"]);
    host.close();
    await host.closed;
    expect(envelopes.filter(e => e.type === "task").map(e => e.payload.kind))
      .toEqual(["started"]);
  });
});
async function waitForHeldChunks(received: { mock: { calls: [SessionNotification][] } }) {
  await vi.waitFor(() => expect(received.mock.calls.filter(([notification]) =>
    notification.update.sessionUpdate === "agent_message_chunk")).toHaveLength(3));
}
describe("permission denial result", () => {
  it("clears the denial flag before a later permission timeout", async () => {
    let calls = 0;
    const { host, envelopes } = await started({
      decidePermission: async () => ({ allow: false,
        cause: ++calls === 1 ? "operator" : "timeout" }),
    });
    await host.send("permission");
    expect(envelopes.filter(e => e.type === "result").at(-1)?.ext)
      .toMatchObject({ grok_permission_rejected: true });
    await expect(host.send("permission-next")).rejects.toThrow("permission rejected");
    const result = envelopes.filter(e => e.type === "result").at(-1)!;
    expect(result.payload).toMatchObject({ is_error: true,
      error_code: "permission_rejected" });
    expect(result.ext?.grok_permission_rejected).toBeUndefined();
  });

  it.each([undefined, "timeout", "aborted", "closed"] as const)(
    "keeps rejection as an error when cause is %s",
    async (cause) => {
      const { host, envelopes } = await started({
        decidePermission: async () => ({ allow: false,
          ...(cause === undefined ? {} : { cause }) }),
      });
      await expect(host.send("permission")).rejects.toThrow("permission rejected");
      const result = envelopes.find((e) => e.type === "result")!;
      expect(result.payload).toMatchObject({
        is_error: true, error_code: "permission_rejected",
      });
      expect(result.ext?.grok_permission_rejected).toBeUndefined();
    },
  );

  it("keeps a non-rejection cancellation interrupted after a denial", async () => {
    const { host, envelopes } = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_DENY_ABORT: "1" },
      decidePermission: async () => ({ allow: false, cause: "operator" }),
    });
    await host.send("permission");
    const result = envelopes.find((e) => e.type === "result")!;
    expect(result.payload.is_error).toBe(false);
    expect(result.ext).toMatchObject({ interrupted: true });
    expect(result.ext?.grok_permission_rejected).toBeUndefined();
  });

  it("does not attribute a denial when reject_once is unavailable", async () => {
    const { host, envelopes } = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_NO_REJECT: "1" },
      decidePermission: async () => ({ allow: false, cause: "operator" }),
    });
    await expect(host.send("permission")).rejects.toThrow("permission rejected");
    const result = envelopes.find(e => e.type === "result")!;
    expect(result.payload.error_code).toBe("permission_rejected");
    expect(result.ext?.grok_permission_rejected).toBeUndefined();
  });

  it.each(["exit", "error"])("keeps a terminal %s after denial", async mode => {
    const { host, envelopes } = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_DENY_FAILURE: mode },
      decidePermission: async () => ({ allow: false, cause: "operator" }),
    });
    await expect(host.send("permission")).rejects.toThrow();
    const result = envelopes.find(e => e.type === "result")!;
    expect(result.payload).toMatchObject({ is_error: true,
      error_code: "grok_turn_failed" });
    expect(result.ext?.grok_permission_rejected).toBeUndefined();
  });

  it("keeps watchdog shutdown as an error after denial", async () => {
    const decide = vi.fn(async () => ({ allow: false, cause: "operator" as const }));
    const { host, envelopes } = await started({
      config: { ...config, turn_watchdog_inactivity_ms: 500 },
      env: { ...process.env, KAOIRO_TEST_GROK_DENY_HOLD: "1" },
      decidePermission: decide,
    });
    const close = vi.spyOn(host, "close");
    await expect(host.send("permission")).rejects.toThrow();
    expect(decide).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalled();
    expect(decide.mock.invocationCallOrder[0]!)
      .toBeLessThan(close.mock.invocationCallOrder[0]!);
    const result = envelopes.find(e => e.type === "result")!;
    expect(result.payload.is_error).toBe(true);
    expect(result.ext?.grok_permission_rejected).toBeUndefined();
  });

  it.each([false, true])("keeps the tool row with failed update %s", async failed => {
    const { host, envelopes } = await started({
      env: { ...process.env, ...(failed ? { KAOIRO_TEST_GROK_DENY_FAILED_TOOL: "1" } : {}) },
      decidePermission: async () => ({ allow: false, cause: "operator" }),
    });
    await host.send("permission");
    expect(envelopes.filter(e => e.type === "log" && e.payload.kind === "tool_use")
      .map(e => e.payload.tool_name)).toEqual(["write fixture"]);
    expect(envelopes.find(e => e.type === "result")?.ext)
      .toMatchObject({ grok_permission_rejected: true });
  });

  it("accepts one denial among multiple permission requests", async () => {
    let calls = 0;
    const { host, envelopes } = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_MULTI_PERMISSION: "1" },
      decidePermission: async () => ({ allow: ++calls === 1, cause: "operator" }),
    });
    await host.send("permission");
    expect(calls).toBe(2);
    expect(envelopes.find(e => e.type === "result")).toMatchObject({
      payload: { is_error: false }, ext: { grok_permission_rejected: true },
    });
  });

  it("keeps a rejection as an error if close precedes classification", async () => {
    const { host, envelopes } = await started({
      decidePermission: async () => ({ allow: false, cause: "operator" }),
    });
    const prompt = AcpSession.prototype.prompt;
    vi.spyOn(AcpSession.prototype, "prompt").mockImplementation(async function (
      this: AcpSession, ...args
    ) {
      const response = await prompt.apply(this, args);
      host.close();
      return response;
    });
    await expect(host.send("permission")).rejects.toThrow("permission rejected");
    const result = envelopes.find((e) => e.type === "result")!;
    expect(result.payload.error_code).toBe("permission_rejected");
    expect(result.ext?.grok_permission_rejected).toBeUndefined();
  });

  it("keeps the rejection error when stop races the operator denial", async () => {
    let decide!: (decision: { allow: false; cause: "operator" }) => void;
    const ends: { error?: { reason?: string; detail?: string } }[] = [];
    const { host, envelopes } = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_CANCEL_ANSWER: "rejected" },
      decidePermission: () => new Promise(resolve => { decide = resolve; }),
      onTurnEnd: end => ends.push(end),
    });
    const turn = host.send("permission");
    void turn.catch(() => {});
    await vi.waitFor(() => expect(decide).toBeDefined());
    decide({ allow: false, cause: "operator" });
    void host.interrupt();
    await expect(turn).rejects.toThrow("permission rejected");
    const result = envelopes.find(e => e.type === "result")!;
    expect(result.payload).toMatchObject({ is_error: true,
      error_code: "permission_rejected" });
    expect(result.ext?.grok_permission_rejected).toBeUndefined();
    expect(ends[0]?.error?.detail).toBe("grok turn failed");
    expect(classifyInterAgentError(ends[0]!.error!).code).toBe("api_error");
  });

  it("does not carry a late operator decision into the next turn", async () => {
    const decisions: ((value: { allow: false; cause?: "operator" }) => void)[] = [];
    const { host, envelopes } = await started({
      decidePermission: () => new Promise(resolve => decisions.push(resolve)),
    });
    const first = host.send("permission");
    await vi.waitFor(() => expect(decisions).toHaveLength(1));
    await host.interrupt();
    await first;
    const second = host.send("permission-next");
    void second.catch(() => {});
    await vi.waitFor(() => expect(decisions).toHaveLength(2));
    decisions[0]!({ allow: false, cause: "operator" });
    decisions[1]!({ allow: false });
    await expect(second).rejects.toThrow("permission rejected");
    const result = envelopes.filter(e => e.type === "result").at(-1)!;
    expect(result.payload.error_code).toBe("permission_rejected");
    expect(result.ext?.grok_permission_rejected).toBeUndefined();
  });
});
describe("assistant log projection", () => {
  it.each(["chunks", "fail-chunks"])(
    "flushes %s once before the result event with the thinking stamp",
    async input => {
      const { host, envelopes } = await started();
      if (input === "fail-chunks") await expect(host.send(input)).rejects.toThrow();
      else await host.send(input);
      const logs = assistantLogs(envelopes);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        state: "thinking", payload: { kind: "assistant", text: "Hello world" },
      });
      const result = envelopes.find(e => e.type === "result")!;
      expect(envelopes.indexOf(logs[0]!)).toBeLessThan(envelopes.indexOf(result));
      expect(result.payload).toMatchObject(input === "chunks"
        ? { text: "Hello world", is_error: false }
        : { text: "", is_error: true });
      expect(envelopes.filter(e => e.type === "log" && e.payload.kind === "user")
        .map(e => e.payload.text)).toEqual([input]);
    },
  );
  it("keeps live-shaped thought and tool updates inside their text group", async () => {
    const { host, envelopes } = await started();
    await host.send("ordered-chunks");
    expect(envelopes.filter(e => e.type === "log" && e.payload.kind !== "user")
      .map(e => e.payload)).toEqual([
        { kind: "assistant", text: "Before tool" },
        { kind: "tool_use", tool_name: "probe" },
        { kind: "assistant", text: "After tool" },
      ]);
    expect(envelopes.find(e => e.type === "result")?.payload.text)
      .toBe("Before toolAfter tool");
  });
  it("clips a joined 20 KiB log and the result to 16 KiB", async () => {
    const { host, envelopes } = await started();
    await host.send("large-chunks");
    expect(assistantLogs(envelopes).map(e => e.payload)).toEqual([
      { kind: "assistant", text: "x".repeat(16 * 1024), truncated: true },
    ]);
    expect(envelopes.find(e => e.type === "result")?.payload.text)
      .toBe("x".repeat(16 * 1024));
  });
  it("keeps a 70,000-byte reply's result envelope under the server limit", async () => {
    const { host, envelopes } = await started();
    await host.send("reply-70000");
    const result = envelopes.find(e => e.type === "result")!;
    expect(result.payload.text).toBe("x".repeat(16 * 1024));
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(65_536);
    expect(assistantLogs(envelopes).map(e => e.payload)).toEqual([
      { kind: "assistant", text: "x".repeat(16 * 1024), truncated: true },
    ]);
    expect(host.state).toBe("waiting_input");
  });
  it.each([
    { size: 16_384, clipped: false },
    { size: 16_385, clipped: true },
  ])("clips a $size-byte result only above 16,384 bytes", async ({ size, clipped }) => {
    const { host, envelopes } = await started();
    await host.send(`reply-${size}`);
    expect(envelopes.find(e => e.type === "result")?.payload.text)
      .toBe("x".repeat(16 * 1024));
    expect(assistantLogs(envelopes).map(e => e.payload.truncated === true))
      .toEqual([clipped]);
  });
  it("emits no assistant log for non-text chunks or thoughts", async () => {
    const { host, envelopes } = await started();
    await host.send("non-text-chunks");
    expect(assistantLogs(envelopes)).toHaveLength(0);
    expect(envelopes.find(e => e.type === "result")?.payload.text).toBe("");
  });
  it("flushes before entering a question wait without duplicating on cancel", async () => {
    const { host, envelopes } = await started();
    const received = vi.spyOn(events, "updateEvents");
    const turn = host.send("hold-chunks");
    await waitForHeldChunks(received);
    expect(assistantLogs(envelopes)).toHaveLength(0);
    host.setPendingQuestion(pendingQuestion);
    const logs = assistantLogs(envelopes);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ state: "thinking", payload: { text: "Hello world" } });
    expect(envelopes.indexOf(logs[0]!)).toBeLessThan(
      envelopes.findIndex(e => e.type === "state_change" && e.state === "waiting_question"));
    host.setPendingQuestion(null);
    await host.interrupt();
    await turn;
    expect(assistantLogs(envelopes)).toHaveLength(1);
  });
  it("clears buffered text before sending a reentrant log", async () => {
    let host!: GrokHost;
    const envelopes: Envelope[] = [];
    let reentered = false;
    const setup = await started({ send: envelope => {
      envelopes.push(envelope);
      if (envelope.type === "log" && envelope.payload.kind === "assistant" && !reentered) {
        reentered = true;
        host.setPendingQuestion(pendingQuestion);
      }
    } });
    host = setup.host;
    await host.send("chunks");
    expect(assistantLogs(envelopes).map(e => e.payload.text)).toEqual(["Hello world"]);
    host.setPendingQuestion(null);
  });
  it.each(["cancel", "close", "inactivity"])("flushes buffered text exactly once on %s", async mode => {
    const { host, envelopes } = await started();
    const received = vi.spyOn(events, "updateEvents");
    if (mode === "inactivity") vi.useFakeTimers();
    const turn = host.send("hold-chunks");
    void turn.catch(() => {});
    await waitForHeldChunks(received);
    expect(assistantLogs(envelopes)).toHaveLength(0);
    if (mode === "cancel") {
      await host.interrupt();
      await turn;
    } else {
      if (mode === "close") host.close();
      else await vi.advanceTimersByTimeAsync(30 * 60_000 + 1);
      vi.useRealTimers();
      await expect(turn).rejects.toThrow();
      await host.closed;
    }
    const logs = assistantLogs(envelopes);
    expect(logs.map(e => e.payload.text)).toEqual(["Hello world"]);
    const results = envelopes.filter(e => e.type === "result");
    expect(results).toHaveLength(1);
    expect(envelopes.indexOf(logs[0]!)).toBeLessThan(envelopes.indexOf(results[0]!));
    if (mode === "cancel") expect(results[0]?.ext).toMatchObject({ interrupted: true });
  });
  it("puts a queued operator bubble after the running turn's assistant text", async () => {
    const { host, envelopes } = await started();
    const received = vi.spyOn(events, "updateEvents");
    const first = host.send("hold-chunks");
    await waitForHeldChunks(received);
    const next = host.send("NEXT_OPERATOR");
    expect(envelopes.filter(e => e.type === "log" && e.payload.kind === "user")
      .map(e => e.payload.text)).toEqual(["hold-chunks"]);
    await host.interrupt();
    await first;
    await next;
    expect(envelopes.filter(e => e.type === "log").map(e => e.payload)).toEqual([
      { kind: "user", text: "hold-chunks" },
      { kind: "assistant", text: "Hello world" },
      { kind: "user", text: "NEXT_OPERATOR" },
      { kind: "assistant", text: "NEXT_OPERATOR" },
    ]);
  });
});
describe("state_change publication", () => {
  const states = (envelopes: Envelope[], from = 0) =>
    envelopes.slice(from).filter(e => e.type === "state_change").map(e => e.state);
  it("publishes the first waiting_input at startup", async () => {
    const { envelopes } = await started();
    expect(states(envelopes)[0]).toBe("waiting_input");
  });
  it("publishes one thinking for a run of chunks", async () => {
    const { host, envelopes } = await started();
    const start = envelopes.length;
    await host.send("chunks");
    expect(states(envelopes, start)).toEqual(["sending", "thinking", "done", "waiting_input"]);
  });
  it.each([
    ["peer", "chunks"], ["question", "wire:call:q ask:q await:q"],
    ["unknown receipt", "no-prompt-id"], ["interrupt", "hold-chunks"],
  ] as const)(
    "keeps one completion for %s and does not copy its origin", async (mode, input) => {
      let activeHost: GrokHost;
      const decidePermission = vi.fn(async () => {
        activeHost.setPendingQuestion(pendingQuestion);
        activeHost.setPendingQuestion(null);
        return { allow: true };
      });
      const { host, envelopes } = await started({ decidePermission });
      activeHost = host;
      const received = vi.spyOn(events, "updateEvents");
      const start = envelopes.length;
      const turn = host.send(input, undefined, ["cid"]);
      if (mode === "interrupt") {
        await waitForHeldChunks(received);
        await host.interrupt();
      }
      await turn;
      if (mode === "question") expect(decidePermission).toHaveBeenCalledOnce();
      if (mode === "interrupt") {
        expect(envelopes.find(e => e.type === "result")?.ext.interrupted).toBe(true);
      }
      const waits = (from: number) => envelopes.slice(from)
        .filter(e => e.type === "state_change" && e.state === "waiting_input")
        .map(e => e.ext.turn_origin);
      expect(waits(start)).toEqual([mode === "peer" ? "peer" : undefined]);
      const rename = envelopes.length;
      host.renameDisplayName("Renamed", 1);
      expect(waits(rename)).toEqual([undefined]);
      const next = envelopes.length;
      await host.send("next");
      expect(waits(next)).toEqual([undefined]);
    },
  );
  it("still publishes a rename, which changes only the envelope header", async () => {
    const { host, envelopes } = await started();
    const start = envelopes.length;
    host.renameDisplayName("Renamed", 1);
    const published = envelopes.slice(start).filter(e => e.type === "state_change");
    expect(published.map(e => e.display_name)).toEqual(["Renamed"]);
  });
  it("publishes waiting_question once while the same question stays pending", async () => {
    const { host, envelopes } = await started();
    const received = vi.spyOn(events, "updateEvents");
    const turn = host.send("hold-chunks");
    await waitForHeldChunks(received);
    const start = envelopes.length;
    host.setPendingQuestion(pendingQuestion);
    host.setPendingQuestion(pendingQuestion);
    expect(states(envelopes, start).filter(s => s === "waiting_question")).toHaveLength(1);
    host.setPendingQuestion(null);
    await host.interrupt();
    await turn;
  });
});
describe("resident ACP host", () => {
  it("fails when stdout ends without exiting", async () => {
    const path = mkdtempSync(join(tmpdir(), "kaoiro-grok-eof-"));
    scratch.push(path);
    const pidFile = join(path, "pid");
    const { host, run } = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_PID_FILE: pidFile },
    });
    const pid = host.processId!;
    const turn = host.send("close-output");
    await expect(turn).rejects.toThrow();
    await vi.waitFor(() => expect(host.state).toBe("error"), {
      timeout: 4500,
    });
    await expect(run).rejects.toThrow("connection closed unexpectedly");
    expect(Number(readFileSync(pidFile, "utf8"))).toBe(pid);
    await expect(host.send("next turn")).rejects.toThrow("closed");
    expect(() => process.kill(pid, 0)).toThrow();
  });
  it("keeps large tool updates on the real SDK session", async () => {
    let receivedBytes = 0;
    const original = events.updateEvents;
    vi.spyOn(events, "updateEvents").mockImplementation((notification) => {
      const update = notification.update;
      if (update.sessionUpdate === "tool_call_update") {
        for (const entry of update.content ?? []) {
          if (entry.type === "content" && entry.content.type === "text") {
            if (entry.content.text.startsWith("LARGE_TOOL_BODY_MARKER"))
              receivedBytes = Buffer.byteLength(entry.content.text);
          }
        }
      }
      return original(notification);
    });
    const metadata: unknown[] = [];
    const { host, envelopes } = await started({
      onMetadata: (m) => metadata.push(m),
    });
    await host.send("large-tool");
    expect(receivedBytes).toBeGreaterThan(5 * 1024 * 1024);
    expect(metadata).toContainEqual({ direction: "in", oversized_lines: 1 });
    expect(JSON.stringify(metadata)).not.toContain("LARGE_TOOL_BODY_MARKER");
    await host.send("next turn");
    expect(envelopes.filter((e) => e.type === "result").at(-1)?.payload.text)
      .toBe("next turn");
    expect(host.state).toBe("waiting_input");
  });
  it.each([["danger-full-access", false], ["read-only", true]] as const)(
    "advertises the raw network of a restored %s launch as its ceiling", (sandbox, raw) => {
      const host = new GrokHost({ config: { ...config, sandbox, network_access: raw },
        cwd: process.cwd(), personaPrompt: "", platform: "linux", permissionSyncSupported: true,
        send: () => {}, decidePermission: async () => ({ allow: false }) });
      expect(host.statusExtSnapshot()).toMatchObject({ session_capabilities: {
        permission_switch_axes: { sandbox: { max: sandbox }, network_access: { max: raw } } } });
    });
  it("sends only trusted static launch rejection messages", async () => {
    const envelopes: Envelope[] = [];
    const host = new GrokHost({
      config: { ...config, network_access: false },
      cwd: process.cwd(), personaPrompt: "", executable,
      send: (e) => envelopes.push(e),
      decidePermission: async () => ({ allow: false }),
    });
    hosts.push(host);
    await expect(host.run()).rejects.toThrow("sandbox/network");
    expect(envelopes.filter((e) => e.type === "log").map((e) => e.payload))
      .toEqual([{ kind: "system", text:
        "unsupported grok sandbox/network pair" }]);
    const ordinaryLogs: Envelope[] = [];
    const ordinary = new GrokHost({
      config, cwd: process.cwd(), personaPrompt: "",
      executable,
      env: { ...process.env, KAOIRO_TEST_GROK_INITIALIZE_FAIL: "1" },
      send: (e) => ordinaryLogs.push(e),
      decidePermission: async () => ({ allow: false }),
    });
    hosts.push(ordinary);
    await expect(ordinary.run()).rejects.toThrow();
    expect(ordinaryLogs.filter((e) => e.type === "log")).toEqual([]);
    expect(JSON.stringify(ordinaryLogs)).not.toContain("LAUNCH_ERROR_BODY");

  });

  it("aborts startup inspect on close", async () => {
    const path = mkdtempSync(join(tmpdir(), "kaoiro-grok-inspect-"));
    scratch.push(path);
    const pidFile = join(path, "pid");
    const host = new GrokHost({
      config,
      cwd: process.cwd(),
      personaPrompt: "",
      send: () => {},
      decidePermission: async () => ({ allow: false }),
      executable,
      env: {
        ...process.env,
        KAOIRO_TEST_GROK_INSPECT_HANG: "1",
        KAOIRO_TEST_GROK_PID_FILE: pidFile,
      },
    });
    hosts.push(host);
    const run = host.run();
    void run.catch(() => {});
    const pid = await readPidMarker(pidFile, 5000);
    const start = Date.now();
    host.close();
    await host.closed;
    await run;
    expect(Date.now() - start).toBeLessThan(4500);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  });
  it("keeps one session and native rules", async () => {
    const { host, envelopes } = await started();
    await host.send("remember retained");
    await host.send("recall");
    expect(
      envelopes.filter((e) => e.type === "result").at(-1)?.payload.text,
    ).toBe("retained");
    await host.send("rules");
    expect(
      envelopes.filter((e) => e.type === "result").at(-1)?.payload.text,
    ).toBe("PERSONA_AND_FOOTER");
    expect(host.state).toBe("waiting_input");
    expect(
      envelopes.filter((e) => e.type === "result").at(-1)?.ext
        ?.completion_source,
    ).toBe("vendor");
    expect(host.statusExtSnapshot()).toMatchObject({
      engine: "grok",
      permission: {
        sandbox: "workspace-write",
        approval: "on-request",
        enforcement: "os",
      },
      permission_policy: {
        inspect: "ok",
        claude_hooks: { enabled: true, source: "config" },
      },
      delivery_modes: { early: "none", yield: "none" },
    });
    expect(envelopes.some((e) => e.state === "thinking")).toBe(true);
  });
  it("round-trips a tool through the HTTP MCP server", async () => {
    const calls: unknown[] = [];
    const { host, envelopes } = await started({
      toolDescriptors: [
        {
          name: "probe",
          description: "Return a probe value",
          inputSchema: { type: "object" },
          handler: async (input) => {
            calls.push(input);
            return { content: [{ type: "text", text: "TOOL_RESULT_MARKER" }] };
          },
        },
      ],
    });
    await host.send("tool");
    expect(calls).toEqual([{ value: 7 }]);
    expect(
      envelopes.filter((e) => e.type === "result").at(-1)?.payload.text,
    ).toContain("TOOL_RESULT_MARKER");
    expect(envelopes.some((e) => e.state === "tool_running")).toBe(true);
  });
  it("omits OS enforcement for the off profile", async () => {
    const { host } = await started({
      config: {
        ...config,
        sandbox: "danger-full-access",
        network_access: true,
      },
    });
    expect(host.statusExtSnapshot().permission).toEqual({
      sandbox: "danger-full-access",
      approval: "on-request",
    });
    expect(host.statusExtSnapshot().permission_policy).toMatchObject({
      grok_sandbox_env: "off",
    });
  });
  it("delivers tool errors to the agent", async () => {
    const { host, envelopes } = await started({
      toolDescriptors: [
        {
          name: "probe",
          description: "Return an error",
          inputSchema: { type: "object" },
          handler: async () => ({
            isError: true,
            content: [{ type: "text", text: "tool failed" }],
          }),
        },
      ],
    });
    await host.send("error-tool");
    expect(
      envelopes.filter((e) => e.type === "result").at(-1)?.payload.text,
    ).toContain('"isError":true');
  });
  it("does not treat pending_interaction alone as a broker wait", async () => {
    const { host, envelopes } = await started();
    await host.send("pending-only");
    expect(envelopes.some((e) => e.state === "waiting_permission")).toBe(false);
  });
  it("keeps running until every parallel tool call has completed", async () => {
    const { host, envelopes } = await started();
    const start = envelopes.length;
    await host.send("parallel");
    expect(envelopes.slice(start).filter(e => e.type === "state_change")
      .map(e => e.state)).toEqual([
        "sending", "tool_running", "thinking", "done", "waiting_input",
      ]);
    expect(envelopes.filter(e => e.type === "log" && e.payload.kind === "assistant")
      .map(e => ({ state: e.state, payload: e.payload }))).toEqual([
        { state: "thinking", payload: { kind: "assistant", text: "B_STILL_PENDINGfinished" } },
      ]);
    expect(envelopes.find(e => e.type === "result")?.payload.text)
      .toBe("B_STILL_PENDINGfinished");
    expect(host.state).toBe("waiting_input");
  });
  it("stays tool_running while a second parallel tool call is pending", async () => {
    const { host } = await started();
    const received = vi.spyOn(events, "updateEvents");
    const turn = host.send("parallel-hold");
    await vi.waitFor(() => expect(received.mock.calls.some(([notification]) =>
      notification.update.sessionUpdate === "agent_message_chunk")).toBe(true));
    expect(host.state).toBe("tool_running");
    await host.interrupt();
    await turn;
  });
  it.each([
    { scene: "permission", beforeWaitTexts: [], toolNames: ["write fixture"] },
    {
      scene: "permission-after-text",
      beforeWaitTexts: ["Before permission"],
      toolNames: ["write fixture"],
    },
  ])("waits for the broker and reports rejection ($scene)", async ({
    scene, beforeWaitTexts, toolNames,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-grok-broker-"));
    scratch.push(dir);
    const readyFile = join(dir, "ready");
    let host!: GrokHost;
    const envelopes: Envelope[] = [];
    const settled: boolean[] = [];
    const broker = new PermissionBroker({
      config,
      send: (e) => envelopes.push(e),
      onPendingChange: (pending) => host.setPendingPermission(pending),
    });
    const startedHost = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_BROKER_READY_FILE: readyFile },
      send: (e) => envelopes.push(e),
      decidePermission: (...args) => broker.decide(...args),
      onTurnEnd: end => {
        if (end.settled) settled.push(end.settled.authoritative);
      },
    });
    host = startedHost.host;
    const received = vi.spyOn(events, "updateEvents");
    vi.useFakeTimers();
    const turn = host.send(scene);
    void turn.catch(() => {});
    await vi.waitFor(() => expect(host.state).toBe("waiting_permission"));
    const request = envelopes.find((e) => e.type === "permission_request")!;
    // Elapsed time after the ACP request does not acknowledge the broker wait.
    writeFileSync(readyFile, "ready");
    await vi.waitFor(() => expect(received.mock.calls.some(([notification]) =>
      notification.update.sessionUpdate === "agent_message_chunk" &&
      notification.update.content.type === "text" &&
      notification.update.content.text === "BROKER_WAIT_PROGRESS")).toBe(true));
    expect(envelopes.filter(e => e.type === "state_change" && e.state === "waiting_permission"))
      .toHaveLength(1);
    const beforeWait = assistantLogs(envelopes);
    expect(beforeWait.map(e => e.payload.text)).toEqual(beforeWaitTexts);
    for (const log of beforeWait) {
      expect(log.state).toBe("thinking");
      expect(envelopes.indexOf(log)).toBeLessThan(
        envelopes.findIndex(e => e.type === "state_change" && e.state === "waiting_permission"));
    }
    expect(envelopes.filter(e => e.type === "log" && e.payload.kind === "tool_use")
      .map(e => e.payload.tool_name)).toEqual(toolNames);
    try {
      await vi.advanceTimersByTimeAsync(30 * 60_000 + 1);
      expect(host.state).toBe("waiting_permission");
    } finally {
      vi.useRealTimers();
    }
    broker.resolve({
      request_id: String(request.payload.request_id),
      allow: false,
    });
    await expect(turn).resolves.toBeUndefined();
    expect(settled).toEqual([false]);
    expect(envelopes.filter(e => e.type === "log" && e.payload.kind === "assistant")
      .map(e => e.payload.text)).toEqual([...beforeWaitTexts, "BROKER_WAIT_PROGRESS"]);
    expect(envelopes.findIndex(e => e.type === "log" &&
      e.payload.text === "BROKER_WAIT_PROGRESS")).toBeLessThan(
      envelopes.findIndex(e => e.type === "result"));
    expect(envelopes.filter((e) => e.type === "result")).toHaveLength(1);
    expect(envelopes.find((e) => e.type === "result")).toMatchObject({
      payload: { is_error: false }, ext: { grok_permission_rejected: true },
    });
    const result = envelopes.find(e => e.type === "result")!;
    expect(result.ext?.interrupted).toBeUndefined();
    expect(result.payload.text).toContain("BROKER_WAIT_PROGRESS");
    expect(host.state).toBe("waiting_input");
    await host.send("AFTER_REJECT_TEXT");
    expect(
      envelopes.find(
        (e) =>
          e.type === "log" &&
          e.payload.text === "AFTER_REJECT_TEXT" &&
          e.payload.kind === "assistant",
      )?.state,
    ).toBe("thinking");
    broker.close();
  });
  it("drops unknown bodies and keeps diagnostics content-free", async () => {
    const diagnostics: unknown[] = [];
    const errors = vi.spyOn(console, "error").mockImplementation((...args) => {
      diagnostics.push(args);
    });
    const { host, envelopes } = await started({
      onMetadata: (metadata) => diagnostics.push(metadata),
      toolDescriptors: [
        {
          name: "probe",
          description: "Probe",
          inputSchema: { type: "object" },
          handler: async () => ({
            content: [{ type: "text", text: "NORMAL_TOOL_MARKER" }],
          }),
        },
      ],
    });
    await host.send("unknown");
    await host.send("NORMAL_PROMPT_MARKER");
    await host.send("tool");
    expect(JSON.stringify(diagnostics)).not.toContain("UNKNOWN_BODY_MARKER");
    expect(JSON.stringify(envelopes)).not.toContain("UNKNOWN_BODY_MARKER");
    expect(JSON.stringify(diagnostics)).not.toContain("NORMAL_PROMPT_MARKER");
    expect(JSON.stringify(diagnostics)).not.toContain("NORMAL_TOOL_MARKER");
    expect(JSON.stringify(diagnostics)).toContain("future_variant");
    expect(JSON.stringify(diagnostics)).toContain("sdk_diagnostic");
    expect(errors).not.toHaveBeenCalled();
  });
  it("rejects unsupported controls and attachments", async () => {
    const { host } = await started();
    await expect(
      host.setPermission({
        revision: 1,
        requested: { sandbox: "read-only", network_access: false },
      }),
    ).rejects.toThrow("fixed");
    await expect(host.setPermissionMode("default")).rejects.toThrow(
      "unsupported",
    );
    await expect(host.send("image", ["attachment"])).rejects.toThrow(
      "must be staged",
    );
    expect(host.state).toBe("waiting_input");
  });
  it("fails clearly when the executable is absent", async () => {
    const host = new GrokHost({
      config,
      cwd: process.cwd(),
      personaPrompt: "",
      send: () => {},
      decidePermission: async () => ({ allow: false }),
      executable: "/nonexistent/kaoiro-grok-fixture",
    });
    hosts.push(host);
    await expect(host.run()).rejects.toThrow("grok");
    expect(host.state).toBe("error");
  });
  it("fails a turn and leaves running when the child exits", async () => {
    const { host, run } = await started();
    await expect(host.send("exit")).rejects.toThrow();
    await expect(run).rejects.toThrow(
      /(?:exited|connection closed) unexpectedly/,
    );
    expect(["thinking", "tool_running"]).not.toContain(host.state);
  });
  it("cancels and closes the owned tool subtree", async () => {
    const path = mkdtempSync(join(tmpdir(), "kaoiro-grok-child-"));
    scratch.push(path);
    const pidFile = join(path, "pid");
    const { host } = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_PID_FILE: pidFile },
    });
    const turn = host.send("sleep");
    const pid = await readPidMarker(pidFile, 1_000);
    await host.interrupt();
    await turn;
    host.close();
    await host.closed;
    expect(() => process.kill(pid, 0)).toThrow();
  });
  it("bounds shutdown of the owned stubborn group", async () => {
    const path = mkdtempSync(join(tmpdir(), "kaoiro-grok-stubborn-"));
    scratch.push(path);
    const pidFile = join(path, "pid");
    const outside = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { detached: true, stdio: "ignore" },
    );
    try {
      const processHost = new GrokProcess(executable, process.cwd(), {
        ...process.env,
        KAOIRO_TEST_GROK_IGNORE_TERM: "1",
        KAOIRO_TEST_GROK_PID_FILE: pidFile,
      });
      const pid = processHost.child.pid!;
      const child = await readPidMarker(pidFile, 5_000);
      const start = Date.now();
      await processHost.close();
      expect(Date.now() - start).toBeLessThan(4_500);
      await vi.waitFor(() => expect(() => process.kill(-pid, 0)).toThrow());
      await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow());
      expect(() => process.kill(outside.pid!, 0)).not.toThrow();
    } finally {
      const exited = new Promise((resolve) => outside.once("exit", resolve));
      outside.kill("SIGTERM");
      await exited;
    }
  });
  it("bounds an unanswered tool call", async () => {
    const { host } = await started({
      toolDescriptors: [
        {
          name: "probe",
          description: "Never answer",
          inputSchema: { type: "object" },
          handler: async () => new Promise(() => {}),
        },
      ],
    });
    vi.useFakeTimers();
    try {
      const turn = host.send("hang-tool");
      void turn.catch(() => {});
      await vi.advanceTimersByTimeAsync(30 * 60_000 + 1);
      await expect(turn).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
    await host.closed;
  });
});

describe("metadata of a loading generation (issue #633)", () => {
  const isStart = (m: GrokWireMetadata) => m.hook_event === "session_start";
  it("publishes the start-up session_start at promotion, before any prompt", async () => {
    const metadata: GrokWireMetadata[] = [];
    const { host } = await started({ onMetadata: (m) => metadata.push(m) });
    expect(metadata.filter(isStart)).toHaveLength(1);
    await host.send("hello");
    expect(metadata.filter(isStart)).toHaveLength(1);
    const prompt = metadata.findIndex(
      (m) => m.direction === "out" && m.method === "session/prompt",
    );
    expect(prompt).toBeGreaterThan(metadata.findIndex(isStart));
  });
  it("bounds what a loading generation holds and reports the rest", async () => {
    const metadata: GrokWireMetadata[] = [];
    await started({
      onMetadata: (m) => metadata.push(m),
      env: { ...process.env, KAOIRO_TEST_GROK_LOADING_FLOOD: "300" },
    });
    const marker = metadata.findIndex((m) => m.loading_lines_dropped !== undefined);
    expect(marker).toBe(256);
    const held = metadata.slice(0, marker);
    const flood = held.filter((m) => m.vendor_kind === "loading_flood").length;
    expect(flood + metadata[marker]!.loading_lines_dropped!).toBe(300);
    expect(held.some(isStart)).toBe(true);
  });
  it("neither fails the promotion nor repeats records when the observer throws", async () => {
    const seen: GrokWireMetadata[] = [];
    let thrown = false;
    const { host } = await started({
      onMetadata: (m) => {
        seen.push(m);
        if (!thrown && isStart(m)) {
          thrown = true;
          throw new Error("observer failure");
        }
      },
    });
    expect(thrown).toBe(true);
    expect(seen.filter(isStart)).toHaveLength(1);
    expect(new Set(seen).size).toBe(seen.length);
    await host.send("after");
    expect(host.state).toBe("waiting_input");
  });
});

describe("kaoiro MCP over HTTP (issue #604)", () => {
  const descriptors = [
    {
      name: "probe",
      description: "Return a probe value",
      inputSchema: { type: "object" },
      handler: async () => ({
        content: [{ type: "text" as const, text: "TOOL_RESULT_MARKER" }],
      }),
    },
  ];
  function build(mode: string, extra: Partial<GrokHostOptions> = {}) {
    const envelopes: Envelope[] = [];
    const host = new GrokHost({
      config: { ...config },
      cwd: process.cwd(),
      personaPrompt: "PERSONA_AND_FOOTER",
      send: (e) => envelopes.push(e),
      decidePermission: async () => ({ allow: false }),
      executable,
      toolDescriptors: descriptors,
      env: { ...process.env, KAOIRO_TEST_GROK_MCP_MODE: mode },
      mcpReadyTimeoutMs: 400,
      ...extra,
    });
    hosts.push(host);
    return { host, envelopes };
  }

  it("reaches waiting_input only after an authenticated tools/list", async () => {
    const listsAtWaiting: (number | undefined)[] = [];
    let host!: GrokHost;
    const built = build("ok", {
      send: (e) => {
        if (e.type === "state_change" && e.state === "waiting_input") {
          listsAtWaiting.push(host.toolHostStats()?.authenticatedLists);
        }
      },
      mcpReadyTimeoutMs: 5_000,
    });
    host = built.host;
    void host.run().catch(() => {});
    await vi.waitFor(() => expect(host.state).toBe("waiting_input"), {
      timeout: 5_000,
    });
    expect(listsAtWaiting[0]).toBeGreaterThanOrEqual(1);
  });

  it.each(["never-connect", "drop-headers", "wrong-token"])(
    "fails startup with its reason when Grok never lists the tools: %s",
    async (mode) => {
      const { host, envelopes } = build(mode);
      await expect(host.run()).rejects.toThrow(
        "kaoiro MCP server did not connect",
      );
      expect(host.state).toBe("error");
      expect(
        envelopes.filter((e) => e.type === "log").map((e) => e.payload),
      ).toContainEqual({
        kind: "system",
        text: "kaoiro MCP server did not connect",
      });
    },
  );

  it("fails startup when Grok does not support HTTP MCP servers", async () => {
    const { host, envelopes } = build("no-http");
    await expect(host.run()).rejects.toThrow(
      "grok does not support HTTP MCP servers",
    );
    expect(host.state).toBe("error");
    expect(
      envelopes.filter((e) => e.type === "log").map((e) => e.payload),
    ).toContainEqual({
      kind: "system",
      text: "grok does not support HTTP MCP servers",
    });
  });

  it("keeps the token out of every surface the wrapper writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-grok-token-"));
    scratch.push(dir);
    const tokenFile = join(dir, "token");
    const scanFile = join(dir, "scan.json");
    // A value with no secret in it, planted through each surface's real path.
    const canary = "CANARY_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
    const stderrChunks: Buffer[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      stderrChunks.push(Buffer.from(chunk));
      return true;
    }) as never);
    const envelopes: Envelope[] = [];
    const statuses: string[] = [];
    const metadata: unknown[] = [];
    let host!: GrokHost;
    const built = build("ok", {
      mcpReadyTimeoutMs: 5_000,
      send: (e) => {
        envelopes.push(e);
        if (e.type === "state_change") {
          statuses.push(JSON.stringify(host.statusExtSnapshot()));
        }
      },
      onMetadata: (m) => metadata.push(m),
      env: {
        ...process.env,
        KAOIRO_TEST_GROK_TOKEN_FILE: tokenFile,
        KAOIRO_TEST_GROK_SCAN_FILE: scanFile,
        KAOIRO_TEST_GROK_CANARY: canary,
      },
    });
    host = built.host;
    void host.run().catch(() => {});
    await vi.waitFor(() => expect(host.state).toBe("waiting_input"), {
      timeout: 5_000,
    });
    await host.send("tool");
    // The controls: a canary through stderr in two chunks split inside it,
    // through the assistant text and a notification's prompt_id, and through a
    // pending question in the status.
    process.stderr.write(canary.slice(0, 20));
    process.stderr.write(canary.slice(20));
    await host.send("canary");
    host.setPendingQuestion({
      request_id: "q-1",
      ts: "2026-10-14T00:00:00Z",
      questions: [
        { question: canary, header: "h", multiSelect: false, options: [] },
      ],
    });
    statuses.push(JSON.stringify(host.statusExtSnapshot()));
    host.setPendingQuestion(null);

    const token = readFileSync(tokenFile, "utf8");
    expect(token.length).toBeGreaterThanOrEqual(43);
    const surfaces = {
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
      envelopes: JSON.stringify(envelopes),
      status: statuses.join("\n"),
      metadata: JSON.stringify(metadata),
    };
    const occurrences = (text: string, needle: string) =>
      text.split(needle).length - 1;
    for (const [name, text] of Object.entries(surfaces)) {
      expect(occurrences(text, canary), `${name} carries the canary`)
        .toBeGreaterThanOrEqual(1);
      expect(occurrences(text, token), `${name} carries the token`).toBe(0);
    }
    // And not the places a process can be read from.
    expect(JSON.parse(readFileSync(scanFile, "utf8"))).toMatchObject({
      type: "http",
      tokenInArgv: false,
      tokenInEnv: false,
      tokenInUrl: false,
    });
  });
});

it("records a native newSession candidate before first prompt and confirms successful turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-grok-recovery-")); scratch.push(root); const path = join(root, "checkpoint");
  const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, undefined, () => {});
  const { host } = await started({ recovery });
  expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: "unbound", candidate_id: expect.any(String) } });
  await host.send("hello");
  expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: "live" } });
});

it.each([false, true])("classifies Grok startup resume refusal only at its RPC response (candidate=%s)", async candidate => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-grok-recovery-")); scratch.push(root); const path = join(root, "checkpoint");
  const failures: number[] = [];
  const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path,
    ...(candidate ? { recovery_resume_kind: "candidate" as const } : {}) }, "unknown", f => failures.push(f.exitCode));
  const host = new GrokHost({ config, cwd: process.cwd(), personaPrompt: "fixture", executable,
    send: () => {}, decidePermission: async () => ({ allow: false }), resumeSessionId: "unknown", recovery }); hosts.push(host);
  await expect(host.run()).rejects.toThrow("could not resume"); expect(failures).toEqual([1]);
  expect(readRecoveryCheckpoint(path)).toMatchObject({ ok: true, record: { state: candidate ? "unbound" : "blocked" } });
});

it("confirms a successful Grok resume response without inventing a returned id", async () => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-grok-recovery-")); scratch.push(root); const path = join(root, "checkpoint");
  const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path, recovery_resume_kind: "candidate" }, "fixture-session", () => {});
  await started({ recovery, resumeSessionId: "fixture-session" });
  expect(readRecoveryCheckpoint(path)).toEqual({ ok: true, record: { version: 1, state: "live", session_id: "fixture-session" } });
});

it.each([false,true])("preserves Grok completion for blocked recovery but stops write failure (fatal=%s)",async fatal=>{
 const root=mkdtempSync(join(tmpdir(),"kaoiro-grok-confirm-"));scratch.push(root);const path=join(root,"checkpoint");
 const recovery=new RecoveryReporter({...config,recovery_checkpoint_path:path},undefined,()=>{});const {host,envelopes}=await started({recovery});
 if(fatal)mkdirSync(path+".tmp");else recovery.block("watchdog");const pending=host.send("hello");void pending.catch(()=>{});
 if(fatal)await vi.waitFor(()=>expect(recovery.failure?.exitCode).toBe(79));else await pending;
 await new Promise<void>(resolve=>setImmediate(resolve));
 expect(envelopes.filter(e=>e.type==="result"&&!e.payload.is_error)).toHaveLength(fatal?0:1);
 expect(readRecoveryCheckpoint(path)).toMatchObject({ok:true,record:{state:fatal?"unbound":"blocked"}});
});

it.each(["failure", "interrupt"])("keeps a fresh Grok candidate unbound after %s", async outcome => {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-grok-terminal-"));
  scratch.push(root);
  const path = join(root, "checkpoint");
  const recovery = new RecoveryReporter({ ...config, recovery_checkpoint_path: path }, undefined, () => {});
  const { host, envelopes } = await started({ recovery });
  const candidate = readRecoveryCheckpoint(path);
  expect(candidate).toMatchObject({ ok: true, record: { state: "unbound", candidate_id: expect.any(String) } });
  if (outcome === "failure") {
    await expect(host.send("fail-chunks")).rejects.toThrow("fixture turn failure");
    expect(envelopes.filter(e => e.type === "result")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ is_error: true }) }),
    ]);
  } else {
    const received = vi.spyOn(events, "updateEvents");
    const turn = host.send("hold-chunks");
    void turn.catch(() => {});
    await waitForHeldChunks(received);
    await host.interrupt();
    await turn;
    expect(envelopes.filter(e => e.type === "result")).toEqual([
      expect.objectContaining({ ext: expect.objectContaining({ interrupted: true }) }),
    ]);
  }
  expect(readRecoveryCheckpoint(path)).toEqual(candidate);
  expect(recovery.failure).toBeUndefined();
});

describe("GrokHost prepareInput", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  async function withEvents(
    prepareInput: NonNullable<GrokHostOptions["prepareInput"]>,
  ) {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-grok-prepare-"));
    scratch.push(root);
    const file = join(root, "events.jsonl");
    const starts: string[] = [];
    const ends: { turnToken: string; conversationIds: string[] }[] = [];
    const { host } = await started({
      env: { ...process.env, KAOIRO_TEST_GROK_EVENTS: file },
      prepareInput,
      onTurnStart: ({ turnToken }) => starts.push(turnToken),
      onTurnEnd: ({ turnToken, conversationIds }) => ends.push({ turnToken, conversationIds }),
    });
    const prompts = () => (existsSync(file) ? readFileSync(file, "utf8") : "")
      .split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
        event: string; blocks?: { textSha?: string }[] })
      .filter((record) => record.event === "prompt_blocks");
    return { host, starts, ends, prompts };
  }

  it("replaces the text and conversations of the turn it owns", async () => {
    const h = await withEvents((token) =>
      token === "owned" ? { text: "REPLACED", conversationIds: ["c2"] } : undefined);
    await h.host.send("ORIGINAL", undefined, ["c1"], "owned");
    expect(h.prompts().map((p) => p.blocks?.[0]?.textSha)).toEqual([sha("REPLACED")]);
    expect(h.ends).toEqual([{ turnToken: "owned", conversationIds: ["c2"] }]);
  });

  it("skips the prompt and resolves send() when it returns null", async () => {
    const h = await withEvents(() => null);
    await expect(h.host.send("SKIPPED", undefined, ["c1"], "owned")).resolves.toBeUndefined();
    await h.host.send("NEXT", undefined, ["c3"], "other");
    expect(h.prompts()).toEqual([]);
    expect(h.starts).toEqual([]);
    expect(h.host.state).toBe("waiting_input");
  });

  it("runs a turn unchanged when it returns undefined", async () => {
    const h = await withEvents(() => undefined);
    await h.host.send("OPERATOR", undefined, [], "operator");
    expect(h.prompts().map((p) => p.blocks?.[0]?.textSha)).toEqual([sha("OPERATOR")]);
    expect(h.starts).toEqual(["operator"]);
  });
});

describe("log order around permission requests (issue 899)", () => {
  const summary = ({ payload }: Envelope) => {
    if (payload.kind === "tool_use") return "tool";
    const text = String(payload.text);
    if (payload.kind === "system") return text.startsWith("Refused") ? "refused" : "system";
    return [...new Set(text.match(/[a-z](?=\d)/g))].map((n) => n + (text.split(n).length - 1)).join("+");
  };
  // A wait for one chunk; call it before the turn that sends the chunk.
  const arrival = (chunk: string) => {
    const received = vi.spyOn(events, "updateEvents");
    return () => vi.waitFor(() => expect(received.mock.calls.some(([{ update }]) =>
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text" && update.content.text === chunk)).toBe(true));
  };
  async function wired(decide?: GrokHostOptions["decidePermission"]) {
    const envelopes: Envelope[] = [];
    let host!: GrokHost;
    const broker = new PermissionBroker({ config, send: (e) => envelopes.push(e),
      onPendingChange: (pending) => host.setPendingPermission(pending) });
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-grok-order-"));
    scratch.push(dir);
    const ready = join(dir, "ready");
    ({ host } = await started({ send: (e) => envelopes.push(e),
      env: { ...process.env, KAOIRO_TEST_GROK_BROKER_READY_FILE: ready },
      decidePermission: decide ?? ((...args) => broker.decide(...args)) }));
    const answer = async (count: number) => {
      const requests = () => envelopes.filter((e) => e.type === "permission_request");
      await vi.waitFor(() => expect(requests()).toHaveLength(count));
      for (const { payload } of requests())
        broker.resolve({ request_id: String(payload.request_id), allow: true });
    };
    const lines = () => envelopes.filter((e) => e.type === "log" &&
      ["assistant", "system", "tool_use"].includes(String(e.payload.kind))).map(summary);
    // A wait raised over MCP reaches the host through this callback alone.
    const cutsAtNextWait = async (scene: string) => {
      const arrived = arrival("c19,");
      const turn = host.send(scene);
      await arrived();
      expect(lines()).not.toContain("c20");
      host.setPendingPermission({ request_id: "mcp", tool_name: "reset", ts: "2026-10-14T00:00:00Z" });
      expect(lines()).toContain("c20");
      host.setPendingPermission(null);
      writeFileSync(ready, "ready");
      await turn;
    };
    return { host, answer, lines, cutsAtNextWait };
  }

  it.each([
    ["call:t1 ask:t1 b", ["tool", "b20"]],
    ["call:t1 a ask:t1 b", ["tool", "a20", "b20"]],
    ["call:t1 | a | ask:t1 | b", ["tool", "a20", "b20"]],
    ["a call:t1 ask:t1 b", ["a20", "tool", "b20"]],
  ])("cuts where the request arrived: %s", async (scene, expected) => {
    const { host, answer, lines } = await wired();
    const turn = host.send(`wire:${scene}`);
    await answer(1);
    await turn;
    expect(lines()).toEqual(expected);
  });

  it("does not cut again while a second request waits", async () => {
    const { host, answer, lines } = await wired();
    const turn = host.send("wire:call:t1 a ask:t1 call:t2 ask:t2 b await:t1 c");
    await answer(2);
    await turn;
    expect(lines()).toEqual(["tool", "a20", "tool", "b20+c20"]);
  });

  it("keeps the text whole when the request handler runs after it", async () => {
    const { host, answer, lines } = await wired();
    late.until = arrival("b19,");
    const turn = host.send("wire:call:t1 a ask:t1 b await:t1 b");
    await answer(1);
    await turn;
    expect(lines()).toEqual(["tool", "a20", "b40"]);
  });

  it("writes a self-started turn's refusal where the request arrived", async () => {
    const { host, lines } = await wired();
    await host.send("wire:foreign call:f1 x ask:f1 y call:f2 ask:t9");
    expect(lines()).toEqual(["system", "tool", "x20", "refused", "y20", "tool", "refused", "system"]);
  });

  it.each<[string, GrokHostOptions["decidePermission"]]>([
    ["a throw", () => { throw new Error("decide failed"); }],
    ["an allow", async () => ({ allow: true })], ["a denial", async () => ({ allow: false })],
  ])("still cuts at the next wait outside ACP after %s", async (_name, decide) => {
    const { cutsAtNextWait } = await wired(decide);
    await cutsAtNextWait("wire:call:t1 ask:t1 await:t1 c hold");
  });

  it("still cuts at the next wait in the turn after an interrupt", async () => {
    const { host, cutsAtNextWait } = await wired();
    const turn = host.send("wire:call:t1 ask:t1 await:t1");
    await vi.waitFor(() => expect(host.state).toBe("waiting_permission"));
    await host.interrupt();
    await turn;
    await cutsAtNextWait("wire:c hold");
  });
});
