import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InterAgentTool } from "../src/inter_agent.js";
import { retireToolResult } from "../src/reply_basis.js";
import type { Envelope, WrapperConfig } from "../src/types.js";

// issue #1401: a call whose signal aborted ends its own reply wait, and only
// its own.

const PERSONA = { id: "mio", name: "mio", sprite_set: "mio" };
const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: PERSONA,
  display_name: PERSONA.name,
  server_url: "ws://localhost:4000/wrapper",
};

type Acceptance =
  | { kind: "accepted"; stamp: null }
  | { kind: "rejected"; reason: string }
  | { kind: "unknown"; reason: string };

function makeTool(
  sendInterAgent: () => Promise<Acceptance> = async () => ({ kind: "accepted", stamp: null }),
): InterAgentTool {
  return new InterAgentTool({
    config,
    getState: () => "tool_running",
    getActiveInterAgentTurnToken: () => "test-turn",
    send: () => {},
    sendInterAgent,
    now: () => "2026-12-06T00:00:00Z",
  });
}

function startWait(tool: InterAgentTool, conversationId: string, signal?: AbortSignal) {
  return tool.invoke({
    to: "peer.agent",
    body: "please reply",
    kind: "request",
    conversation_id: conversationId,
    wait_for_response: true,
    timeout_ms: 300_000,
  }, signal ? { signal } : undefined);
}

function reply(conversationId: string, turn = 2): Envelope {
  return {
    version: "0",
    agent_id: "peer.agent",
    persona: PERSONA,
    display_name: PERSONA.name,
    ts: "2026-12-06T00:00:01Z",
    type: "inter_agent_message",
    state: "tool_running",
    payload: {
      to: "self.agent",
      conversation_id: conversationId,
      turn_number: turn,
      kind: "response",
      body: "peer reply body",
      meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" },
    },
    ext: {},
  };
}

type Result = Awaited<ReturnType<InterAgentTool["invoke"]>>;
const textOf = (result: Result) => result.content[0]!.text;
const PENDING = Symbol("pending");

/** The result if the call has returned by now, else `PENDING`. */
async function settled(call: Promise<Result>): Promise<Result | typeof PENDING> {
  await vi.advanceTimersByTimeAsync(0);
  return Promise.race([call, Promise.resolve(PENDING)]);
}

describe("a reply wait whose call aborted", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("returns reply_pending at the abort and clears its timer", async () => {
    const tool = makeTool();
    const baseline = vi.getTimerCount();
    const turn = new AbortController();
    const call = startWait(tool, "cid-abort", turn.signal);
    expect(await settled(call)).toBe(PENDING);
    expect(vi.getTimerCount()).toBe(baseline + 1);

    turn.abort();

    const result = await settled(call);
    expect(result).not.toBe(PENDING);
    expect((result as Result).isError).toBeFalsy();
    expect(textOf(result as Result)).toContain("reply_pending=true (timeout_ms=300000)");
    expect(vi.getTimerCount()).toBe(baseline);
    tool.close();
  });

  it("accepts the next wait on the same conversation", async () => {
    const tool = makeTool();
    const turn = new AbortController();
    const first = startWait(tool, "cid-next", turn.signal);
    expect(await settled(first)).toBe(PENDING);
    turn.abort();
    await settled(first);

    const second = startWait(tool, "cid-next", new AbortController().signal);
    expect(await settled(second)).toBe(PENDING);
    const inbound = reply("cid-next", 3);
    expect((await tool.receiveInbound(inbound)).consumed).toBe(true);

    expect(JSON.parse(textOf(await second))).toMatchObject({ reply: inbound });
    tool.close();
  });

  it("leaves a reply that arrives after the abort for ordinary injection", async () => {
    const tool = makeTool();
    const turn = new AbortController();
    const call = startWait(tool, "cid-late", turn.signal);
    expect(await settled(call)).toBe(PENDING);
    turn.abort();
    await settled(call);

    const late = await tool.receiveInbound(reply("cid-late"));

    expect(late.consumed).toBe(false);
    expect(late.inject).toBe(true);
    tool.close();
  });

  it("does not wait when the signal aborted before the wait began", async () => {
    const tool = makeTool();
    const turn = new AbortController();
    turn.abort();

    const result = await settled(startWait(tool, "cid-early", turn.signal));

    expect(result).not.toBe(PENDING);
    expect(textOf(result as Result)).toContain("reply_pending=true");
    const late = await tool.receiveInbound(reply("cid-early"));
    expect(late.consumed).toBe(false);
    tool.close();
  });

  it("ends when the input it answers ends, with the receipt bound", async () => {
    const tool = new InterAgentTool({
      config,
      getState: () => "tool_running",
      send: () => {},
      replyBasisMode: () => "v1",
      sendInterAgent: async () => ({ kind: "accepted", stamp: null }),
      now: () => "2026-12-06T00:00:00Z",
    });
    tool.beginReplyInput("T");
    const call = tool.invoke({
      to: "peer.agent", body: "please reply", kind: "request", conversation_id: "cid-basis",
      wait_for_response: true, timeout_ms: 300_000,
    }, { origin: { token: "T" } });
    expect(await settled(call)).toBe(PENDING);

    tool.endReplyInput("T");

    const result = await settled(call);
    expect(result).not.toBe(PENDING);
    expect(textOf(result as Result)).toContain("reply_pending=true");
    const receipt = retireToolResult(result as Result);
    expect(JSON.parse(receipt!.content[0]!.text)).toMatchObject({ reply_withheld: true });
    expect((await tool.receiveInbound(reply("cid-basis"))).consumed).toBe(false);
    tool.close();
  });

  it("keeps a later call's wait when the earlier call's signal aborts afterwards", async () => {
    const tool = makeTool();
    const earlier = new AbortController();
    const first = startWait(tool, "cid-own", earlier.signal);
    expect(await settled(first)).toBe(PENDING);
    const firstReply = reply("cid-own", 2);
    await tool.receiveInbound(firstReply);
    expect(JSON.parse(textOf(await first))).toMatchObject({ reply: firstReply });

    const second = startWait(tool, "cid-own", new AbortController().signal);
    expect(await settled(second)).toBe(PENDING);
    earlier.abort();

    expect(await settled(second)).toBe(PENDING);
    const secondReply = reply("cid-own", 4);
    expect((await tool.receiveInbound(secondReply)).consumed).toBe(true);
    expect(JSON.parse(textOf(await second))).toMatchObject({ reply: secondReply });
    tool.close();
  });

  for (const refusal of [
    { kind: "rejected", reason: "delivery_backlog" },
    { kind: "unknown", reason: "ack_timeout" },
  ] as const) {
    it(`keeps a wait when a later send on the conversation is ${refusal.kind}`, async () => {
      const acks: Acceptance[] = [{ kind: "accepted", stamp: null }, refusal];
      const tool = makeTool(async () => acks.shift()!);
      const waiting = startWait(tool, "cid-sibling");
      expect(await settled(waiting)).toBe(PENDING);

      const other = await tool.invoke({
        to: "peer.agent", body: "one more", kind: "inform", conversation_id: "cid-sibling",
      });

      expect(textOf(other)).toContain(refusal.reason);
      expect(await settled(waiting)).toBe(PENDING);
      const inbound = reply("cid-sibling", 3);
      expect((await tool.receiveInbound(inbound)).consumed).toBe(true);
      expect(JSON.parse(textOf(await waiting))).toMatchObject({ reply: inbound });
      tool.close();
    });
  }

  it("keeps a queued call's wait when the earlier call's acknowledgement is unknown", async () => {
    const acks: Array<(value: Acceptance) => void> = [];
    const tool = makeTool(() => new Promise<Acceptance>((done) => { acks.push(done); }));
    const first = startWait(tool, "cid-ack");
    await vi.advanceTimersByTimeAsync(0);
    const firstReply = reply("cid-ack", 2);
    expect((await tool.receiveInbound(firstReply)).consumed).toBe(true);
    const second = startWait(tool, "cid-ack");
    await vi.advanceTimersByTimeAsync(0);

    acks[0]!({ kind: "unknown", reason: "ack_timeout" });
    await vi.advanceTimersByTimeAsync(0);
    acks[1]!({ kind: "accepted", stamp: null });

    const firstResult = await first;
    expect(await settled(second)).toBe(PENDING);
    expect(JSON.parse(textOf(firstResult))).toMatchObject({ reply: firstReply });
    const secondReply = reply("cid-ack", 4);
    expect((await tool.receiveInbound(secondReply)).consumed).toBe(true);
    expect(JSON.parse(textOf(await second))).toMatchObject({ reply: secondReply });
    tool.close();
  });
});
