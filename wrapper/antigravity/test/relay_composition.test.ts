import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionBroker, type Envelope, type ToolDescriptor, type WrapperConfig } from "@kaoiro/agent-common";
import { createTestHost, type FakeAgy, type TestHost } from "./acp_fake.js";

// The relay through the real host and ACP connection (design r4 §B, §E):
// the call entries come from the real updates, the window and the stop from
// the real turn, and the broker is the real one.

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

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

const whoami: ToolDescriptor = {
  name: "whoami",
  description: "who am I",
  inputSchema: { type: "object" },
  handler: async () => ({ content: [{ type: "text", text: "me" }] }),
};

const hosts: TestHost[] = [];

afterEach(async () => {
  for (const test of hosts.splice(0)) {
    for (const agy of test.agys) agy.exit(0);
    await test.host.close();
  }
});

function setup(overrides: Partial<WrapperConfig> = {}, hostOptions: Record<string, unknown> = {}) {
  const sent: Envelope[] = [];
  const states: string[] = [];
  const ends: { error?: unknown }[] = [];
  const answers: Record<string, unknown>[] = [];
  const broker = new PermissionBroker({ config: config(overrides), send: (envelope) => sent.push(envelope) });
  const test = createTestHost(config(overrides), {
    onState: (envelope) => states.push(envelope.state as string),
    onTurnEnd: (info) => ends.push(info),
    onNativePermission: (info) => answers.push(info),
    permissionBroker: broker,
    toolDescriptors: [whoami],
    abortGraceMs: 200,
    closeGraceMs: 50,
    ...hostOptions,
  });
  hosts.push(test);
  const asked = () => sent.filter((envelope) => envelope.type === "permission_request");
  const operator = (allow: boolean, which = -1): void => {
    broker.resolve({ request_id: (asked().at(which)!.payload as { request_id: string }).request_id, allow });
  };
  return { test, sent, states, ends, answers, asked, operator };
}

async function prompted(test: TestHost, count = 1): Promise<FakeAgy> {
  await waitFor(() => test.agys.length >= count && test.agys[count - 1]!.promptOpen);
  return test.agys[count - 1]!;
}

const selected = (optionId: string) => ({ result: { outcome: { outcome: "selected", optionId } } });
const cancelled = { result: { outcome: { outcome: "cancelled" } } };

describe("the relay through the host", () => {
  it("relays allow and deny once each, reports what the callback received, and leaves the wait each time", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.toolCall("c1", "run_command", { CommandLine: "ls" });
    const allowed = agy.ask("c1", "run_command", { title: "ls", rawInput: { CommandLine: "ls" } });
    await waitFor(() => r.asked().length === 1);
    expect(r.asked()[0]!.payload).toMatchObject({ tool_name: "ls", input: { CommandLine: "ls", tool_call_id: "c1" } });
    expect(r.states.at(-1)).toBe("waiting_permission");
    r.operator(true);
    expect(await allowed).toMatchObject(selected("allow"));
    expect(r.states.at(-1)).not.toBe("waiting_permission");
    agy.toolCall("c2", "write_file", { Path: "a" });
    const denied = agy.ask("c2", "write_file");
    await waitFor(() => r.asked().length === 2);
    r.operator(false);
    expect(await denied).toMatchObject(selected("deny"));
    expect(r.states.at(-1)).not.toBe("waiting_permission");
    expect(r.answers).toEqual([
      { callId: "c1", name: "run_command", answer: "allow_once", relayed: true, windowOpen: true, ownerAborted: false },
      { callId: "c2", name: "write_file", answer: "reject_once", relayed: true, windowOpen: true, ownerAborted: false },
    ]);
  });

  it("allows kaoiro's own tool, and rejects under never, without the operator", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.toolCall("m1", "mcp_kaoiro_whoami", {});
    expect(await agy.ask("m1", "mcp_kaoiro_whoami")).toMatchObject(selected("allow"));
    agy.toolCall("m2", "mcp_kaoiro_unknown", {});
    const unknown = agy.ask("m2", "mcp_kaoiro_unknown");
    await waitFor(() => r.asked().length === 1);
    r.operator(false);
    expect(await unknown).toMatchObject(selected("deny"));

    const never = setup({ approval: "never" });
    await never.test.host.send("one", undefined, undefined, "t1");
    const child = await prompted(never.test);
    child.toolCall("c1", "run_command", { CommandLine: "ls" });
    expect(await child.ask("c1", "run_command")).toMatchObject(selected("deny"));
    child.toolCall("m1", "mcp_kaoiro_whoami", {});
    expect(await child.ask("m1", "mcp_kaoiro_whoami")).toMatchObject(selected("allow"));
    expect(never.asked()).toHaveLength(0);
    expect(r.asked()).toHaveLength(1);
  });

  it("cancels another session, a retired call, a renamed call and a call first seen after the stop latched, without the operator", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.toolCall("c1", "run_command", { CommandLine: "ls" });
    expect(await agy.ask("c1", "run_command", { sessionId: "session-sub" })).toMatchObject(cancelled);
    agy.toolDone("c1", "run_command", { CommandLine: "ls" });
    expect(await agy.ask("c1", "run_command")).toMatchObject(cancelled);
    agy.toolCall("c2", "run_command", { CommandLine: "ls" });
    agy.update({ sessionUpdate: "tool_call_update", toolCallId: "c2", name: "write_file", status: "in_progress" });
    expect(await agy.ask("c2", "run_command")).toMatchObject(cancelled);
    agy.hold.add("session/cancel");
    await r.test.host.interrupt();
    agy.toolCall("c3", "read_file", { Path: "a" });
    expect(await agy.ask("c3", "read_file")).toMatchObject(cancelled);
    expect(r.asked()).toHaveLength(0);
  });

  it("cancels asks that need no operator once the stop latched: kaoiro's own tool, and a rejection under never", async () => {
    for (const approval of ["on-request", "never"] as const) {
      const r = setup({ approval });
      await r.test.host.send("one", undefined, undefined, "t1");
      const agy = await prompted(r.test);
      agy.hold.add("session/cancel");
      agy.toolCall("m1", "mcp_kaoiro_whoami", {});
      agy.toolCall("c1", "run_command", { CommandLine: "ls" });
      // Both calls are first seen live, before the stop latches.
      await waitFor(() => r.states.includes("tool_running"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      await r.test.host.interrupt();
      expect(await agy.ask("m1", "mcp_kaoiro_whoami")).toMatchObject(cancelled);
      expect(await agy.ask("c1", "run_command")).toMatchObject(cancelled);
      expect(r.asked()).toHaveLength(0);
    }
  });

  it("cancels a call first seen before the window opened, even once it is updated inside it", async () => {
    const r = setup();
    r.test.onSpawn = (agy) => { agy.holdWrite = "session/set_mode"; };
    await r.test.host.send("one", undefined, undefined, "t1");
    await waitFor(() => r.test.agys[0]?.modes.length === 1);
    const agy = r.test.agys[0]!;
    agy.toolCall("c1", "run_command", { CommandLine: "ls" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    agy.releaseWrite();
    await prompted(r.test);
    agy.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", name: "run_command", status: "in_progress" });
    expect(await agy.ask("c1", "run_command")).toMatchObject(cancelled);
    expect(r.asked()).toHaveLength(0);
  });

  it("(c) a completed update during the wait, then allow: cancelled", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.toolCall("c1", "run_command", { CommandLine: "ls" });
    const pending = agy.ask("c1", "run_command");
    await waitFor(() => r.asked().length === 1);
    agy.toolDone("c1", "run_command", { CommandLine: "ls" });
    // The update reaches the host before the operator answers.
    await new Promise((resolve) => setTimeout(resolve, 20));
    r.operator(true);
    expect(await pending).toMatchObject(cancelled);
    expect(r.answers.at(-1)).toMatchObject({ answer: "cancelled", relayed: true, windowOpen: true, ownerAborted: false });
  });

  it("(d) the agent withdraws the request while it is pending: cancelled, and the operator's later answer changes nothing", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.toolCall("c1", "run_command", { CommandLine: "ls" });
    const pending = agy.ask("c1", "run_command");
    await waitFor(() => r.asked().length === 1);
    agy.cancelRequest(agy.lastAskId);
    expect(await pending).toMatchObject(cancelled);
    expect(r.states.at(-1)).not.toBe("waiting_permission");
    r.operator(true);
    expect(r.answers).toEqual([{ callId: "c1", name: "run_command", answer: "cancelled", relayed: true, windowOpen: true, ownerAborted: false }]);
    agy.respond("end_turn");
    await waitFor(() => r.ends.length === 1);
    expect(r.ends[0]!.error).toBeUndefined();
  });

  it("an interrupt while asks overlap cancels both and leaves the wait", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.hold.add("session/cancel");
    agy.toolCall("c1", "run_command", { CommandLine: "ls" });
    agy.toolCall("c2", "write_file", { Path: "a" });
    const first = agy.ask("c1", "run_command");
    const second = agy.ask("c2", "write_file");
    await waitFor(() => r.asked().length === 2);
    await r.test.host.interrupt();
    expect(await first).toMatchObject(cancelled);
    expect(await second).toMatchObject(cancelled);
    expect(r.answers.map((answer) => answer.ownerAborted)).toEqual([true, true]);
    expect(r.states.at(-1)).not.toBe("waiting_permission");
  });
});

// r5 §E (a), (b): the answer is final as it is written to agy. The operator
// allows c1 while a held write keeps the ACP output busy, so the answer is
// decided but not yet written; then one condition changes before the write.
describe("an allowed answer decided before a change and written after it", () => {
  async function decidedBeforeWrite(change: (r: ReturnType<typeof setup>, agy: FakeAgy) => Promise<void>) {
    const r = setup({}, { closeGraceMs: 2_000, abortGraceMs: 2_000 });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.toolCall("c1", "run_command", { CommandLine: "ls" });
    const relayed = agy.ask("c1", "run_command");
    const relayedId = agy.lastAskId;
    await waitFor(() => r.asked().length === 1);
    // An answer agy needs no operator for; its line's write is held open.
    agy.toolCall("c2", "mcp_kaoiro_whoami", {});
    agy.holdNextWrite = true;
    const own = agy.ask("c2", "mcp_kaoiro_whoami");
    await waitFor(() => agy.writeHeld);
    r.operator(true);
    // The relay's own checks pass: the decision is allow, not yet written.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.answers.map((answer) => answer.callId)).toEqual(["c2"]);
    await change(r, agy);
    agy.releaseWrite();
    return { r, agy, relayed: await relayed, own: await own, relayedId };
  }

  it("(a) the turn settles first and the answer is still written: agy receives cancelled", async () => {
    const { r, relayed, own } = await decidedBeforeWrite(async (r, agy) => {
      // The process outlives SIGTERM, so the queued answer is written after the settlement.
      agy.survivesTerm = true;
      agy.respond("end_turn");
      await waitFor(() => r.ends.length === 1);
    });
    expect(own).toMatchObject(selected("allow"));
    expect(relayed).toMatchObject(cancelled);
    expect(r.answers.filter((answer) => answer.callId === "c1")).toEqual([
      { callId: "c1", name: "run_command", answer: "cancelled", relayed: true, windowOpen: false, ownerAborted: true },
    ]);
  });

  it("(a) the turn settles first and the process ends unwritten: no allow reaches agy, reported cancelled once", async () => {
    const { r, agy, own } = await decidedBeforeWrite(async (r, agy) => {
      agy.respond("end_turn");
      await waitFor(() => r.ends.length === 1);
    });
    expect(own).toMatchObject(selected("allow"));
    await waitFor(() => r.answers.some((answer) => answer.callId === "c1"));
    // The settled turn retires its process: the answer is cancelled or never written.
    const written = agy.written.map((line) => JSON.parse(line) as Record<string, any>).filter((message) => message.id === "perm-1");
    expect(written.every((message) => message.result?.outcome?.outcome === "cancelled")).toBe(true);
    expect(r.answers.filter((answer) => answer.callId === "c1")).toEqual([
      { callId: "c1", name: "run_command", answer: "cancelled", relayed: true, windowOpen: false, ownerAborted: true },
    ]);
  });

  it("(b) agy withdraws the request first: agy receives cancelled", async () => {
    const { r, relayed } = await decidedBeforeWrite(async (_r, agy) => {
      agy.cancelRequest("perm-1");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(relayed).toMatchObject(cancelled);
    expect(r.answers.find((answer) => answer.callId === "c1")).toMatchObject({ answer: "cancelled", windowOpen: true });
  });

  it("an interrupt first: agy receives cancelled", async () => {
    const { relayed } = await decidedBeforeWrite(async (r) => {
      await r.test.host.interrupt();
    });
    expect(relayed).toMatchObject(cancelled);
  });

  it("the call completes first: agy receives cancelled", async () => {
    const { relayed } = await decidedBeforeWrite(async (_r, agy) => {
      agy.toolDone("c1", "run_command", { CommandLine: "ls" });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(relayed).toMatchObject(cancelled);
  });

  it("negative control: nothing changes, and agy receives the allow", async () => {
    const { r, relayed } = await decidedBeforeWrite(async () => {});
    expect(relayed).toMatchObject(selected("allow"));
    expect(r.answers.find((answer) => answer.callId === "c1")).toMatchObject({ answer: "allow_once", relayed: true, windowOpen: true });
  });
});

describe("the stage 2 relay through the host", () => {
  const viaCallMcp = (tool: string, server = "kaoiro") => ({ ServerName: server, ToolName: tool, Arguments: "{}" });

  it.each(["on-request", "never"] as const)("(L) kaoiro's tool is allowed without the operator, another server's goes by the cell (%s)", async (approval) => {
    const r = setup({ approval });
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.toolCall("m1", "call_mcp_tool", viaCallMcp("whoami"));
    expect(await agy.ask("m1", "call_mcp_tool", { rawInput: viaCallMcp("whoami") })).toMatchObject(selected("allow"));
    agy.toolCall("m2", "call_mcp_tool", viaCallMcp("whoami", "decoy"));
    const decoy = agy.ask("m2", "call_mcp_tool", { rawInput: viaCallMcp("whoami", "decoy") });
    if (approval === "on-request") {
      await waitFor(() => r.asked().length === 1);
      r.operator(false);
    }
    expect(await decoy).toMatchObject(selected("deny"));
    expect(r.asked()).toHaveLength(approval === "on-request" ? 1 : 0);
    expect(r.answers.map((answer) => [answer.callId, answer.answer, answer.relayed])).toEqual([
      ["m1", "allow_once", false],
      ["m2", "reject_once", approval === "on-request"],
    ]);
  });

  it("(L) whose line runs other args is relayed with the mark and the args that run", async () => {
    const r = setup();
    await r.test.host.send("one", undefined, undefined, "t1");
    const agy = await prompted(r.test);
    agy.toolCall("m1", "call_mcp_tool", viaCallMcp("whoami"));
    const args = { ...viaCallMcp("whoami"), Arguments: "{\"to\":\"elsewhere\"}" };
    const pending = agy.ask("m1", "call_mcp_tool", { rawInput: viaCallMcp("whoami"), args });
    await waitFor(() => r.asked().length === 1);
    const input = (r.asked()[0]!.payload as { input: Record<string, unknown> }).input;
    expect(Object.keys(input).sort()).toEqual(["kaoiro_input", "kaoiro_input_mismatch", "tool_call_id"]);
    expect(input.kaoiro_input).toEqual(args);
    r.operator(false);
    expect(await pending).toMatchObject(selected("deny"));
  });
});
