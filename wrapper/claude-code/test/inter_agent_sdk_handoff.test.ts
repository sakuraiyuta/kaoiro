import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { InterAgentTool, bindAcceptedSend, bindToolResultHandoff, ToolOrigins } from "@kaoiro/agent-common";
import type { Envelope } from "@kaoiro/agent-common";
import { buildKaoiroMcpServer } from "../src/inter_agent_sdk.js";

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

it.each(["return", "cancel", "retire", "serialization"] as const)("real SDK MCP %s boundary commits or returns result ownership once", async mode => {
  const origins = new ToolOrigins(); origins.begin("T"); origins.observe("tool_T");
  const interAgent = new InterAgentTool({ config: { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost" }, getState: () => "thinking", send: () => {} });
  const entered = deferred(), release = deferred();
  const commit = vi.fn(), rollback = vi.fn();
  const descriptors = interAgent.descriptors();
  const send = descriptors.find(d => d.name === "send_to_agent")!;
  send.handler = async (_args, context) => {
    expect(context?.origin?.token).toBe("T");
    const result = bindToolResultHandoff({ content: [{ type: "text", text: "recovery body" }] }, {
      live: () => !context?.origin?.signal?.aborted,
      commit, rollback,
    });
    if (mode === "serialization") Object.defineProperty(result, "toJSON", { value: () => { throw Error("serialization failure"); } });
    entered.resolve(); await release.promise; return result;
  };
  vi.spyOn(interAgent, "descriptors").mockReturnValue(descriptors);
  const sdk = buildKaoiroMcpServer(interAgent, [], id => origins.resolve(id));
  type Transport = Parameters<typeof sdk.instance.connect>[0];
  const responses: unknown[] = [];
  const transport: Transport = { start: async () => {}, close: async () => {}, send: async message => { responses.push(message); } };
  await sdk.instance.connect(transport);
  try {
    transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "send_to_agent", arguments: { to: "peer", conversation_id: "cid", kind: "response", body: "reply" },
      _meta: { "claudecode/toolUseId": "tool_T" },
    } });
    await entered.promise; expect(commit).not.toHaveBeenCalled(); expect(rollback).not.toHaveBeenCalled();
    if (mode === "cancel") transport.onmessage!({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, reason: "test" } });
    if (mode === "retire") origins.retire();
    release.resolve();
    if (mode === "return") {
      await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
      expect(rollback).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(JSON.stringify(responses)).toContain("recovery body"));
    } else {
      await vi.waitFor(() => expect(rollback).toHaveBeenCalledTimes(1));
      expect(commit).not.toHaveBeenCalled();
      expect(JSON.stringify(responses)).not.toContain("recovery body");
    }
  } finally { release.resolve(); await sdk.instance.close(); vi.restoreAllMocks(); }
});

it("issues a recovery ticket only through the real SDK MCP result handoff", async () => {
  const inbound = (turn: number): Envelope => ({
    version: "0", agent_id: "peer", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
    ts: "2026-09-30T00:00:00Z", type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: "cid", turn_number: turn, kind: "response", body: `input ${turn}` }, ext: {},
  });
  const sendInterAgent = vi.fn(async () => ({ kind: "rejected" as const, reason: "stale_reply_basis" as const }));
  const interAgent = new InterAgentTool({
    config: { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost" },
    getState: () => "thinking", send: () => {}, replyBasisMode: () => "v1",
    claimRecovery: () => ({ envelopes: [inbound(3)], commit: vi.fn(), rollback: vi.fn() }),
    sendInterAgent,
  });
  interAgent.prepareReplyInput("T", [inbound(1)]);interAgent.beginReplyInput("T");
  const sdk = buildKaoiroMcpServer(interAgent, [], async () => ({ token: "T" }));
  type Transport = Parameters<typeof sdk.instance.connect>[0];
  const responses: Array<Record<string, any>> = [];
  const transport: Transport = { start: async () => {}, close: async () => {}, send: async message => { responses.push(message as Record<string, any>); } };
  await sdk.instance.connect(transport);
  const call = async (id: number, in_reply_to?: number) => {
    transport.onmessage!({ jsonrpc: "2.0", id, method: "tools/call", params: {
      name: "send_to_agent", arguments: { to: "peer", conversation_id: "cid", kind: "response", body: "reply", ...(in_reply_to === undefined ? {} : { in_reply_to }) },
      _meta: { "claudecode/toolUseId": `tool-${id}` },
    } });
    await vi.waitFor(() => expect(responses).toHaveLength(id));
    return JSON.parse(responses[id - 1]!.result.content[0].text) as Record<string, any>;
  };
  try {
    const recovery = await call(1);
    expect(recovery.reply_authorization.in_reply_to).toBe(3);
    const matching = await call(2, 3);
    expect(matching).toEqual({ error: "reply_ticket_required", send_not_attempted: true,
      guidance: "Copy both fields from the original reply_authorization; an unspent, unexpired ticket can be retried." });
    const different = await call(3, 1);
    expect(different).toEqual({ error: "reply_ticket_required", send_not_attempted: true,
      guidance: "A usable reply_authorization exists for a different in_reply_to. Do not use it or omit both fields. Wait for a new confirmed input or a handed-off reply_authorization matching in_reply_to=1." });
    expect(sendInterAgent).toHaveBeenCalledTimes(1);
  } finally { await sdk.instance.close();interAgent.endReplyInput("T"); }
});

// issue #1398: a result that cannot be handed off is answered with the receipt
// of an accepted send, and as a stale call only when there is none.
const CONFIG = { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost" };

it.each([true, false])("a retired origin answers the receipt of an accepted send, else a stale call (accepted: %s)", async accepted => {
  const origins = new ToolOrigins(); origins.begin("T"); origins.observe("tool_T");
  const interAgent = new InterAgentTool({ config: CONFIG, getState: () => "thinking", send: () => {} });
  const entered = deferred(), release = deferred();
  const commit = vi.fn(), rollback = vi.fn();
  const descriptors = interAgent.descriptors();
  descriptors.find(d => d.name === "send_to_agent")!.handler = async (_args, context) => {
    const result = bindToolResultHandoff({ content: [{ type: "text", text: "recovery body" }] }, {
      live: () => !context?.origin?.signal?.aborted, commit, rollback,
    });
    entered.resolve(); await release.promise;
    return accepted ? bindAcceptedSend(result, { content: [{ type: "text", text: "accepted send receipt" }] }) : result;
  };
  vi.spyOn(interAgent, "descriptors").mockReturnValue(descriptors);
  const sdk = buildKaoiroMcpServer(interAgent, [], id => origins.resolve(id));
  type Transport = Parameters<typeof sdk.instance.connect>[0];
  const responses: unknown[] = [];
  const transport: Transport = { start: async () => {}, close: async () => {}, send: async message => { responses.push(message); } };
  await sdk.instance.connect(transport);
  try {
    transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "send_to_agent", arguments: { to: "peer", conversation_id: "cid", kind: "response", body: "reply" },
      _meta: { "claudecode/toolUseId": "tool_T" },
    } });
    await entered.promise; origins.retire(); release.resolve();
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    const answer = JSON.stringify(responses);
    expect(answer).toContain(accepted ? "accepted send receipt" : "stale_tool_call");
    expect(answer).not.toContain(accepted ? "stale_tool_call" : "accepted send receipt");
    expect(answer).not.toContain("recovery body");
    expect(rollback).toHaveBeenCalledTimes(1); expect(commit).not.toHaveBeenCalled();
  } finally { release.resolve(); await sdk.instance.close(); vi.restoreAllMocks(); }
});

it("answers the receipt of a real accepted send whose origin retired at the SDK boundary", async () => {
  const origins = new ToolOrigins(); origins.begin("T"); origins.observe("tool_T");
  const returned = vi.fn();
  const reply: Envelope = {
    version: "0", agent_id: "peer", persona: CONFIG.persona, display_name: "P",
    ts: "2026-12-06T00:00:00Z", type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: "cid", turn_number: 2, kind: "response", body: "input 2" }, ext: {},
  };
  const interAgent: InterAgentTool = new InterAgentTool({
    config: CONFIG, getState: () => "thinking", send: () => {}, replyBasisMode: () => "v1", returnInput: returned,
    sendInterAgent: async () => { queueMicrotask(() => { void interAgent.receiveInbound(reply); }); return { kind: "accepted" as const, stamp: null }; },
  });
  interAgent.beginReplyInput("T");
  const descriptors = interAgent.descriptors();
  const send = descriptors.find(d => d.name === "send_to_agent")!;
  const handler = send.handler;
  let handedOver = "";
  send.handler = async (args, context) => {
    const result = await handler(args, context);
    handedOver = result.content[0]!.text;
    origins.retire();
    return result;
  };
  vi.spyOn(interAgent, "descriptors").mockReturnValue(descriptors);
  const sdk = buildKaoiroMcpServer(interAgent, [], id => origins.resolve(id));
  type Transport = Parameters<typeof sdk.instance.connect>[0];
  const responses: Array<Record<string, any>> = [];
  const transport: Transport = { start: async () => {}, close: async () => {}, send: async message => { responses.push(message as Record<string, any>); } };
  await sdk.instance.connect(transport);
  try {
    transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "send_to_agent", arguments: { to: "peer", conversation_id: "cid", kind: "query", body: "question", wait_for_response: true, timeout_ms: 5000 },
      _meta: { "claudecode/toolUseId": "tool_T" },
    } });
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    expect(JSON.parse(handedOver)).toMatchObject({ reply: { payload: { turn_number: 2 } }, reply_authorization: { in_reply_to: 2 } });
    const { content } = responses[0]!.result as { content: { text: string }[] };
    expect(content).toHaveLength(1);
    expect(JSON.parse(content[0]!.text)).toEqual({
      sent: { to: "peer", conversation_id: "cid", turn_number: 1 }, reply_withheld: true, guidance: expect.stringContaining("do not resend it"),
    });
    expect(returned).toHaveBeenCalledOnce();
  } finally { await sdk.instance.close(); interAgent.endReplyInput("T"); vi.restoreAllMocks(); }
});

// issue #1401: the call signal is still live, so the result is handed over.
it("returns reply_pending at once when the input ends during a reply wait", async () => {
  const origins = new ToolOrigins(); origins.begin("T"); origins.observe("tool_T");
  const sink = vi.fn(async () => ({ kind: "accepted" as const, stamp: null }));
  const interAgent = new InterAgentTool({
    config: CONFIG, getState: () => "thinking", send: () => {}, replyBasisMode: () => "v1", sendInterAgent: sink,
  });
  interAgent.beginReplyInput("T");
  const sdk = buildKaoiroMcpServer(interAgent, [], id => origins.resolve(id));
  type Transport = Parameters<typeof sdk.instance.connect>[0];
  const responses: Array<Record<string, any>> = [];
  const transport: Transport = { start: async () => {}, close: async () => {}, send: async message => { responses.push(message as Record<string, any>); } };
  await sdk.instance.connect(transport);
  try {
    transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "send_to_agent", arguments: { to: "peer", conversation_id: "cid", kind: "query", body: "question", wait_for_response: true, timeout_ms: 300_000 },
      _meta: { "claudecode/toolUseId": "tool_T" },
    } });
    await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce());
    await new Promise(resolve => setImmediate(resolve));
    expect(responses).toHaveLength(0);
    interAgent.endReplyInput("T");
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    const { content } = responses[0]!.result as { content: { text: string }[] };
    expect(content[0]!.text).toContain("reply_pending=true (timeout_ms=300000)");
    expect(JSON.stringify(content)).not.toContain("reply_withheld");
  } finally { await sdk.instance.close(); vi.restoreAllMocks(); }
});
