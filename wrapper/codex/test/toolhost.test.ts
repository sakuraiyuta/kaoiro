import "../../../scripts/test/fixtures/test-isolation.mjs";
import { createConnection, type Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { expectPanelSchema, sheetLink } from "../../agent-common/test/state_sheet_contract.js";
import { operatorApprovalGated, PermissionBroker, requestSessionResetDescriptor, stateSheetTools, type ToolDescriptor } from "@kaoiro/agent-common";
import { ToolHost } from "../src/toolhost.js";

const ECHO: ToolDescriptor = {
  name: "echo",
  description: "echoes input",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  handler: async (input) => ({
    content: [{ type: "text", text: String(input.text ?? "") }],
  }),
};

async function request(
  socketPath: string,
  payload: Record<string, unknown>,
  cancelled?: Promise<unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        socket.end();
        resolve(JSON.parse(buffer.slice(0, newline)));
      }
    });
    socket.on("error", reject);
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(payload)}\n`);
      void cancelled?.then(() => socket.write(`${JSON.stringify({ id: payload.id, method: "cancel" })}\n`));
    });
  });
}
/** Codex gives up on a call when the test says so (issue #2292). */
function cancellation() {
  let cancel!: () => void;
  const cancelled = new Promise<void>(resolve => { cancel = resolve; });
  return { cancel, cancelled };
}

describe("ToolHost", () => {
  it("list_tools がパネルの各ブロックを object として公開する", async () => {
    const host = await ToolHost.listen(stateSheetTools(sheetLink(true)));
    try {
      const response = await request(host.socketPath, { id: 1, method: "list_tools" });
      expectPanelSchema(response.tools as ToolDescriptor[]);
    } finally {
      host.close();
    }
  });

  it("list_tools が descriptor 一覧を返す", async () => {
    const host = await ToolHost.listen([ECHO]);
    try {
      const response = await request(host.socketPath, {
        id: 1,
        method: "list_tools",
      });
      expect(response.id).toBe(1);
      expect(response.tools).toEqual([
        {
          name: "echo",
          description: "echoes input",
          inputSchema: ECHO.inputSchema,
        },
      ]);
    } finally {
      host.close();
    }
  });

  it("call_tool が handler を実行し結果を返す", async () => {
    const host = await ToolHost.listen([ECHO]);
    try {
      const response = await request(host.socketPath, {
        id: 2,
        method: "call_tool",
        name: "echo",
        input: { text: "こんにちは" },
      });
      expect(response.result).toEqual({
        content: [{ type: "text", text: "こんにちは" }],
      });
    } finally {
      host.close();
    }
  });

  it("未知 tool は error を返す", async () => {
    const host = await ToolHost.listen([ECHO]);
    try {
      const response = await request(host.socketPath, {
        id: 3,
        method: "call_tool",
        name: "nope",
      });
      expect(response.error).toMatch(/unknown tool/);
    } finally {
      host.close();
    }
  });
});

/** A handler that parks until its context signal aborts, recording what it
 *  was handed (issue #347 M2). */
function parkingDescriptor(): {
  descriptor: ToolDescriptor;
  signals: AbortSignal[];
  aborted: Promise<string>;
} {
  const signals: AbortSignal[] = [];
  let resolveAborted!: (reason: string) => void;
  const aborted = new Promise<string>((resolve) => {
    resolveAborted = resolve;
  });
  const descriptor: ToolDescriptor = {
    name: "park",
    description: "waits for its signal",
    inputSchema: { type: "object", properties: {} },
    handler: (_input, context) =>
      new Promise((resolve) => {
        const signal = context?.signal;
        if (signal === undefined) {
          resolve({ content: [{ type: "text", text: "no signal" }] });
          return;
        }
        signals.push(signal);
        const done = (): void => {
          resolveAborted("aborted");
          resolve({ content: [{ type: "text", text: "aborted" }], isError: true });
        };
        if (signal.aborted) done();
        else signal.addEventListener("abort", done, { once: true });
      }),
  };
  return { descriptor, signals, aborted };
}

function openCall(
  socketPath: string,
  name: string,
): Promise<{ socket: Socket; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    const closed = new Promise<void>((done) => socket.on("close", () => done()));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 9, method: "call_tool", name })}\n`);
      resolve({ socket, closed });
    });
    socket.once("error", reject);
  });
}

describe("ToolHost — call lifetime signal (issue #347)", () => {
  it("aborts the handler's signal when the bridge connection closes", async () => {
    const { descriptor, signals, aborted } = parkingDescriptor();
    const host = await ToolHost.listen([descriptor]);
    try {
      const { socket } = await openCall(host.socketPath, "park");
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      expect(signals[0]!.aborted).toBe(false);
      socket.destroy();
      await expect(aborted).resolves.toBe("aborted");
    } finally {
      host.close();
    }
  });

  it("aborts the handler's signal when the active turn's signal aborts, connection still open", async () => {
    const { descriptor, signals, aborted } = parkingDescriptor();
    const turn = new AbortController();
    const host = await ToolHost.listen([descriptor], {
      turnSignal: () => turn.signal,
    });
    try {
      const { socket } = await openCall(host.socketPath, "park");
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      turn.abort();
      await expect(aborted).resolves.toBe("aborted");
      expect(socket.destroyed).toBe(false);
      socket.destroy();
    } finally {
      host.close();
    }
  });

  it("hands an already-aborted signal to a call that arrives with no active turn", async () => {
    const { descriptor, signals, aborted } = parkingDescriptor();
    const host = await ToolHost.listen([descriptor], { turnSignal: () => null });
    try {
      const { socket } = await openCall(host.socketPath, "park");
      await expect(aborted).resolves.toBe("aborted");
      expect(signals[0]!.aborted).toBe(true);
      socket.destroy();
    } finally {
      host.close();
    }
  });

  it("close() aborts live calls and destroys their sockets, not only the listener", async () => {
    const { descriptor, signals, aborted } = parkingDescriptor();
    const host = await ToolHost.listen([descriptor]);
    const { socket, closed } = await openCall(host.socketPath, "park");
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    host.close();
    await expect(aborted).resolves.toBe("aborted");
    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

it.each(["success", "disconnect", "serialize"])("result ownership follows the real socket boundary: %s", async scenario => {
  const { bindToolResultHandoff } = await import("@kaoiro/agent-common");
  const commit = vi.fn(), rollback = vi.fn(); let release!: () => void;
  const gate = new Promise<void>(r => { release = r; }); let entered = false;
  const host = await ToolHost.listen([{ ...ECHO, name: "send_to_agent", handler: async () => {
    entered = true; await gate;
    const result = { content: [{ type: "text" as const, text: "complete recovery body" }] };
    if (scenario === "serialize") Object.assign(result, { cycle: result });
    return bindToolResultHandoff(result, { live: () => true, commit, rollback });
  } }]);
  const socket = createConnection(host.socketPath); let frame = "";
  socket.setEncoding("utf8"); socket.on("data", data => { frame += data; });
  try {
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write(JSON.stringify({ id: 1, method: "call_tool", name: "send_to_agent", input: {} }) + "\n");
    await vi.waitFor(() => expect(entered).toBe(true));
    if (scenario === "disconnect") { socket.destroy(); await new Promise<void>(r => socket.once("close", r)); }
    release();
    if (scenario === "success") {
      await vi.waitFor(() => expect(frame).toContain("\n"));
      expect(JSON.parse(frame).result.content[0].text).toBe("complete recovery body"); expect(commit).toHaveBeenCalledOnce(); expect(rollback).not.toHaveBeenCalled();
    } else { await vi.waitFor(() => expect(rollback).toHaveBeenCalledOnce()); expect(commit).not.toHaveBeenCalled(); }
  } finally { release(); socket.destroy(); host.close(); }
});

// issue #1398: a result that cannot be handed off is answered with the receipt
// of an accepted send, and as a stale call only when there is none.
const RECEIPT = { content: [{ type: "text" as const, text: "accepted send receipt" }] };

it.each([
  ["turn", true], ["handoff", true], ["turn", false], ["handoff", false],
] as const)("a send_to_agent result that cannot be handed off (%s ended, accepted: %s)", async (stage, accepted) => {
  const { bindToolResultHandoff, bindAcceptedSend } = await import("@kaoiro/agent-common");
  const commit = vi.fn(), rollback = vi.fn();
  const turn = new AbortController();
  const host = await ToolHost.listen([{ ...ECHO, name: "send_to_agent", handler: async () => {
    const result = bindToolResultHandoff({ content: [{ type: "text" as const, text: "complete recovery body" }] }, { live: () => stage !== "handoff", commit, rollback });
    if (stage === "turn") turn.abort();
    return accepted ? bindAcceptedSend(result, RECEIPT) : result;
  } }], { turnSignal: () => turn.signal });
  try {
    const answer = await request(host.socketPath, { id: 1, method: "call_tool", name: "send_to_agent", input: {} });
    expect(answer).toEqual(accepted ? { id: 1, result: RECEIPT } : { id: 1, error: "stale_tool_call" });
    expect(rollback).toHaveBeenCalledOnce(); expect(commit).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each(["turn", "call"])("answers the receipt of a real accepted send whose %s ended at the socket", async ended => {
  const { InterAgentTool } = await import("@kaoiro/agent-common");
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const returned = vi.fn();
  const turn = new AbortController(), { cancel, cancelled } = cancellation();
  const tool = new InterAgentTool({
    config: { agent_id: "self", persona, display_name: "P", server_url: "ws://localhost" },
    getState: () => "thinking", send: () => {}, replyBasisMode: () => "v1", returnInput: returned,
    sendInterAgent: async () => {
      queueMicrotask(() => { void tool.receiveInbound({
        version: "0", agent_id: "peer", persona, display_name: "P", ts: "2026-12-06T00:00:00Z", type: "inter_agent_message", state: "thinking",
        payload: { to: "self", conversation_id: "c", turn_number: 2, kind: "response", body: "input 2", meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" }, new_conversation: false }, ext: {},
      }); });
      return { kind: "accepted", stamp: null };
    },
  });
  tool.beginReplyInput("T");
  const descriptors = tool.descriptors();
  const send = descriptors.find(d => d.name === "send_to_agent")!;
  const handler = send.handler;
  let handedOver = "";
  send.handler = async (input, context) => {
    const result = await handler(input, context);
    handedOver = result.content[0]!.text;
    if (ended === "turn") turn.abort(); else cancel();
    await vi.waitFor(() => expect(context!.signal!.aborted).toBe(true));
    return result;
  };
  const host = await ToolHost.listen(descriptors, { turnSignal: () => turn.signal, resolveOrigin: async () => ({ token: "T" }) });
  try {
    const answer = await request(host.socketPath, { id: 1, method: "call_tool", name: "send_to_agent",
      input: { to: "peer", conversation_id: "c", kind: "query", body: "hello", wait_for_response: true, timeout_ms: 5000 } }, cancelled);
    expect(JSON.parse(handedOver)).toMatchObject({ reply: { payload: { turn_number: 2 } }, reply_authorization: { in_reply_to: 2 } });
    const { content } = answer.result as { content: { text: string }[] };
    expect(content).toHaveLength(1);
    expect(JSON.parse(content[0]!.text)).toEqual({
      sent: { to: "peer", conversation_id: "c", turn_number: 1 }, reply_withheld: true, guidance: expect.stringContaining("do not resend it"),
    });
    expect(returned).toHaveBeenCalledOnce();
  } finally { host.close(); tool.endReplyInput("T"); }
});

// issue #1401
it.each(["turn", "call"])("answers the receipt at once when the %s ends during a reply wait", async ended => {
  const { InterAgentTool } = await import("@kaoiro/agent-common");
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const sink = vi.fn(async () => ({ kind: "accepted" as const, stamp: null }));
  const turn = new AbortController(), { cancel, cancelled } = cancellation();
  const tool = new InterAgentTool({
    config: { agent_id: "self", persona, display_name: "P", server_url: "ws://localhost" },
    getState: () => "thinking", send: () => {}, replyBasisMode: () => "v1", sendInterAgent: sink,
  });
  tool.beginReplyInput("T");
  const host = await ToolHost.listen(tool.descriptors(), { turnSignal: () => turn.signal, resolveOrigin: async () => ({ token: "T" }) });
  try {
    const answer = request(host.socketPath, { id: 1, method: "call_tool", name: "send_to_agent",
      input: { to: "peer", conversation_id: "c", kind: "query", body: "hello", wait_for_response: true, timeout_ms: 300_000 } }, cancelled);
    await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce());
    if (ended === "turn") turn.abort(); else cancel();
    const { content } = (await answer).result as { content: { text: string }[] };
    expect(content).toHaveLength(1);
    expect(JSON.parse(content[0]!.text)).toEqual({
      sent: { to: "peer", conversation_id: "c", turn_number: 1 }, reply_withheld: true, guidance: expect.stringContaining("do not resend it"),
    });
    // The reply that comes now is an ordinary input.
    await expect(tool.receiveInbound({
      version: "0", agent_id: "peer", persona, display_name: "P", ts: "2026-12-06T00:00:00Z", type: "inter_agent_message", state: "thinking",
      payload: { to: "self", conversation_id: "c", turn_number: 2, kind: "response", body: "late", meta: { done: false, propose_next: "" } }, ext: {},
    })).resolves.toMatchObject({ consumed: false, inject: true });
  } finally { host.close(); tool.endReplyInput("T"); }
});

it("keeps an open question when a call that has ended is cancelled, and when the other bridge goes", async () => {
  const open = new Map<string, { signal: AbortSignal; answer: (text: string) => void }>();
  const host = await ToolHost.listen([{ ...ECHO, name: "ask", handler: (input, context) => new Promise(resolve => {
    open.set(String(input.text), { signal: context!.signal!, answer: text => resolve({ content: [{ type: "text", text }] }) });
  }) }]);
  const [asks, other] = [createConnection(host.socketPath), createConnection(host.socketPath)];
  let frames = ""; asks.setEncoding("utf8"); asks.on("data", chunk => { frames += chunk; });
  const send = (socket: Socket, payload: object) => socket.write(`${JSON.stringify(payload)}\n`);
  const ask = async (socket: Socket, id: number, text: string) => {
    send(socket, { id, method: "call_tool", name: "ask", input: { text } });
    await vi.waitFor(() => expect(open.has(text)).toBe(true));
  };
  const stopped = () => [...open].filter(([, call]) => call.signal.aborted).map(([text]) => text);
  try {
    await ask(asks, 1, "ended");
    open.get("ended")!.answer("first answer");
    await vi.waitFor(() => expect(frames).toContain("first answer"));
    await ask(asks, 2, "question");
    await ask(other, 1, "the other bridge");
    send(asks, { id: 1, method: "cancel" });
    send(asks, { id: 3, method: "list_tools" });
    await vi.waitFor(() => expect(frames).toContain('"id":3'));
    expect(stopped()).toEqual([]);
    other.destroy();
    await vi.waitFor(() => expect(stopped()).toContain("the other bridge"));
    expect(stopped()).toEqual(["the other bridge"]);
    open.get("question")!.answer("late answer");
    await vi.waitFor(() => expect(frames).toContain("late answer"));
  } finally { asks.destroy(); other.destroy(); host.close(); }
});

it("reserves no session reset when the allow comes after Codex gave up on the call, in a turn that goes on", async () => {
  const reserve = vi.fn(), send = vi.fn(), turn = new AbortController(), { cancel, cancelled } = cancellation();
  const broker = new PermissionBroker({ send, config: {
    agent_id: "a", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost",
  } });
  const host = await ToolHost.listen([operatorApprovalGated(requestSessionResetDescriptor({ reserve }), {
    decide: (name, input, signal) => broker.decide(name, input, signal),
  })], { turnSignal: () => turn.signal });
  const reset = (mode: string, end?: Promise<void>) => request(host.socketPath, { id: 1, method: "call_tool", name: "request_session_reset", input: { mode } }, end);
  const allow = (n: number) => broker.resolve({ request_id: send.mock.calls[n]![0].payload.request_id, allow: true });
  try {
    const given = reset("new", cancelled);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    cancel();
    expect(JSON.stringify(await given)).toContain("not approved");
    allow(0);
    const next = reset("clear");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    allow(1);
    await next;
    expect(reserve.mock.calls).toEqual([["clear", undefined]]);
  } finally { host.close(); broker.close(); }
});
