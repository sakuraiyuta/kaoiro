import "../../../scripts/test/fixtures/test-isolation.mjs";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InterAgentTool } from "../src/inter_agent.js";
import { handoffToolResult, retireToolResult } from "../src/reply_basis.js";
import { ToolHost } from "../src/toolhost.js";
import type { Envelope, WrapperConfig } from "../src/types.js";

// issue #1398: a send the server accepted is never answered as a call that
// did not send, whatever happened to its turn afterwards.

const CONFIG: WrapperConfig = {
  agent_id: "self",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost",
};

function inbound(turn: number): Envelope {
  return {
    version: "0", agent_id: "peer", persona: CONFIG.persona, display_name: "P",
    ts: "2026-12-06T00:00:00Z", type: "inter_agent_message", state: "thinking",
    payload: {
      to: "self", conversation_id: "c", turn_number: turn, kind: "response",
      body: `input ${turn}`, meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" }, new_conversation: false,
    },
    ext: {},
  };
}

type Acceptance =
  | { kind: "accepted"; stamp: null }
  | { kind: "rejected"; reason: string }
  | { kind: "unknown"; reason: string };

/** A sink whose acknowledgement the test resolves. */
function heldSink() {
  let settle!: (value: Acceptance) => void;
  const sink = vi.fn(() => new Promise<Acceptance>((done) => { settle = done; }));
  return { sink, settle: (value: Acceptance) => settle(value) };
}

const hosts: ToolHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.close();
});

interface Answer {
  result?: { isError?: boolean; content: { text: string }[] };
  error?: { message: string };
}

/** One `send_to_agent` call on the real HTTP path. */
function callSend(host: ToolHost, extra: Record<string, unknown> = {}): Promise<Answer> {
  const entry = host.mcpServer();
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: {
      name: "send_to_agent",
      arguments: { to: "peer", conversation_id: "c", kind: "query", body: "hello", ...extra },
    },
  });
  return new Promise((resolve, reject) => {
    const request = http.request(entry.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: entry.headers[0]!.value,
        "Content-Length": Buffer.byteLength(body),
        Connection: "close",
      },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (d) => (text += d));
      response.on("end", () => resolve(JSON.parse(text) as Answer));
    });
    request.on("error", reject);
    request.end(body);
  });
}

/** The receipt: the acknowledgement alone, as an ordinary result. */
function expectReceipt(answer: Answer): void {
  expect(answer.error).toBeUndefined();
  expect(answer.result!.isError).toBeUndefined();
  expect(answer.result!.content).toHaveLength(1);
  const receipt = JSON.parse(answer.result!.content[0]!.text) as Record<string, unknown>;
  expect(receipt).toEqual({
    sent: { to: "peer", conversation_id: "c", turn_number: 1 },
    reply_withheld: true,
    guidance: expect.stringContaining("do not resend it"),
  });
}

describe("without a reply basis", () => {
  async function listen(sink: ReturnType<typeof heldSink>["sink"]) {
    const tool = new InterAgentTool({
      config: CONFIG, getState: () => "tool_running", requireLiveToolSignal: true,
      send: vi.fn(), sendInterAgent: sink,
    });
    const turn = new AbortController();
    const host = await ToolHost.listen(tool.descriptors(), { turnSignal: () => turn.signal });
    hosts.push(host);
    return { host, turn };
  }

  it("answers the receipt when the turn ends after the server accepted", async () => {
    const { sink, settle } = heldSink();
    const { host, turn } = await listen(sink);
    const answer = callSend(host);
    await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce());
    turn.abort();
    settle({ kind: "accepted", stamp: null });
    expectReceipt(await answer);
  });

  it("answers a stale call when the turn ended before the send", async () => {
    const { sink } = heldSink();
    const { host, turn } = await listen(sink);
    turn.abort();
    const answer = await callSend(host);
    expect(answer.error?.message).toBe("stale_tool_call");
    expect(sink).not.toHaveBeenCalled();
  });

  it("answers a stale call when the server rejected the send", async () => {
    const { sink, settle } = heldSink();
    const { host, turn } = await listen(sink);
    const answer = callSend(host);
    await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce());
    turn.abort();
    settle({ kind: "rejected", reason: "unknown_agent" });
    expect((await answer).error?.message).toBe("stale_tool_call");
  });
});

describe("with a reply basis", () => {
  async function listen(
    sendInterAgent: (envelope: Envelope) => Promise<Acceptance>,
    wrap?: (turn: AbortController, result: unknown) => void,
  ) {
    const returned = vi.fn();
    const tool = new InterAgentTool({
      config: CONFIG, getState: () => "thinking", send: () => {},
      replyBasisMode: () => "v1", returnInput: returned, sendInterAgent,
    });
    tool.beginReplyInput("T");
    const turn = new AbortController();
    const descriptors = tool.descriptors();
    const send = descriptors.find((d) => d.name === "send_to_agent")!;
    const handler = send.handler;
    send.handler = async (input, context) => {
      const result = await handler(input, context);
      wrap?.(turn, result);
      return result;
    };
    const host = await ToolHost.listen(descriptors, {
      turnSignal: () => turn.signal,
      resolveOrigin: async () => ({ token: "T" }),
    });
    hosts.push(host);
    return { host, turn, tool, returned };
  }

  it("keeps the delivery-unknown text when the turn ends", async () => {
    const { sink, settle } = heldSink();
    const { host, turn } = await listen(sink);
    const answer = callSend(host);
    await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce());
    turn.abort();
    settle({ kind: "unknown", reason: "timeout" });
    const { result, error } = await answer;
    expect(error).toBeUndefined();
    expect(result!.content).toHaveLength(1);
    expect(result!.content[0]!.text).toContain("send_to_agent delivery unknown");
  });

  // issue #1401: the wait does not outlive the turn.
  it("answers the receipt when the turn ends during a reply wait, and leaves a later reply as ordinary input", async () => {
    const sink = vi.fn(async (): Promise<Acceptance> => ({ kind: "accepted", stamp: null }));
    const { host, turn, tool, returned } = await listen(sink);
    const answer = callSend(host, { wait_for_response: true, timeout_ms: 300_000 });
    await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce());
    turn.abort();
    expectReceipt(await answer);
    expect(await tool.receiveInbound(inbound(2))).toMatchObject({ consumed: false, inject: true });
    expect(returned).not.toHaveBeenCalled();
  });

  it("returns a reply handed to a turn that ends at the adapter, and answers the receipt", async () => {
    let tool!: InterAgentTool;
    let handedOver = "";
    const listening = await listen(
      async () => {
        queueMicrotask(() => { void tool.receiveInbound(inbound(2)); });
        return { kind: "accepted", stamp: null };
      },
      (turn, result) => {
        handedOver = (result as { content: { text: string }[] }).content[0]!.text;
        turn.abort();
      },
    );
    tool = listening.tool;
    const answer = await callSend(listening.host, { wait_for_response: true, timeout_ms: 5000 });
    // The handler's own result carried the reply and its authorization.
    expect(JSON.parse(handedOver)).toMatchObject({
      reply: { payload: { turn_number: 2 } },
      reply_authorization: { in_reply_to: 2 },
    });
    expectReceipt(answer);
    expect(listening.returned).toHaveBeenCalledOnce();
  });
});

describe("the handler's own result", () => {
  it("is the receipt when no authorization can be issued for the reply", async () => {
    const returned = vi.fn();
    const sink = vi.fn(async (): Promise<Acceptance> => ({ kind: "accepted", stamp: null }));
    const tool = new InterAgentTool({
      config: CONFIG, getState: () => "thinking", send: () => {},
      replyBasisMode: () => "v1", returnInput: returned, sendInterAgent: sink,
    });
    tool.beginReplyInput("T");
    const pending = tool.invoke(
      { to: "peer", conversation_id: "c", kind: "query", body: "hello", wait_for_response: true, timeout_ms: 5000 },
      { origin: { token: "T" }, signal: new AbortController().signal },
    );
    await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce());
    // The reply settles the wait, then the input ends before the call resumes.
    const consumed = tool.receiveInbound(inbound(2));
    tool.endReplyInput("T");
    expect((await consumed).consumed).toBe(true);
    const result = await pending;
    expectReceipt({ result });
    expect(returned).toHaveBeenCalledOnce();
    // A live adapter hands it over as it is; a retired one answers the same.
    const receipt = retireToolResult(result);
    expect(receipt).toEqual(result);
    expect(handoffToolResult(result, () => {})).toBe(true);
  });

  it("stays an error when a rejected send cannot hand its recovery over", async () => {
    const rollback = vi.fn();
    let tool!: InterAgentTool;
    tool = new InterAgentTool({
      config: CONFIG, getState: () => "thinking", send: () => {},
      replyBasisMode: () => "v1",
      claimRecovery: () => ({ envelopes: [inbound(3)], commit: vi.fn(), rollback }),
      sendInterAgent: async () => {
        tool.endReplyInput("T");
        return { kind: "rejected", reason: "stale_reply_basis" };
      },
    });
    tool.beginReplyInput("T");
    const result = await tool.invoke(
      { to: "peer", conversation_id: "c", kind: "response", body: "reply" },
      { origin: { token: "T" } },
    );
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      error: "reply_authorization_unavailable", send_not_attempted: true,
    });
    expect(rollback).toHaveBeenCalledOnce();
    expect(retireToolResult(result)).toBeUndefined();
  });
});
