import "../../../scripts/test/fixtures/test-isolation.mjs";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { ServerLink } from "@kaoiro/wrapper-core";
import { InterAgentTool, type Envelope } from "@kaoiro/agent-common";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { CodexInterAgentTurnCoordinator } from "../src/inter_agent_turn_coordinator.js";

// The real ServerLink, Phoenix client and Codex coordinator around the shared tool.
type PhoenixSocket = ReturnType<NonNullable<ConstructorParameters<typeof ServerLink>[3]>>;
const { Socket } = createRequire(new URL("../../core/package.json", import.meta.url))("phoenix") as {
  Socket: new (url: string, options: unknown) => PhoenixSocket;
};
const config = { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost" };
const failed = { code: "interrupted" as const, message: "the peer's turn was interrupted" };
const input = (seq: number): Envelope => ({ version: "0", agent_id: "peer", persona: config.persona, display_name: "Q",
  ts: "2026-12-25T00:00:00Z", type: "inter_agent_message", state: "idle", ext: {}, delivery_seq: seq,
  payload: { to: "self", conversation_id: "X", turn_number: seq, kind: "request", body: "q", notice_attribution: "v1",
    meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" } } }) as Envelope;

async function fixture(basis: boolean, timeout = 30_000) {
  let answer!: (outcome: "ok" | "error") => void;
  const held = new Promise<"ok" | "error">(resolve => { answer = resolve; });
  const isReply = (event: string, payload: Record<string, unknown>) => event === "envelope" &&
    payload.type === "inter_agent_message" && (payload.payload as { error?: unknown }).error === undefined;
  const joined = { inter_agent_reply_basis: "v1", notice_attribution: "v1" };
  let refuse = false;
  const wire = await phoenixLoopback(() => basis ? joined : { notice_attribution: "v1" },
    async (event, payload) => { if (isReply(event, payload)) await held; return {}; },
    (event, payload) => refuse && isReply(event, payload)
      ? held.then(() => ({ reason: "refused" })) as unknown as Record<string, unknown> : undefined);
  let mode: "v1" | "legacy" | "pending" = "pending";
  const link: ServerLink = new ServerLink(wire.url, "self", { personaId: "p", noticeAttribution: "v1",
    ...(basis ? { interAgentReplyBasis: "v1" as const } : {}), onReplyBasisMode: next => { mode = next; } },
  (url, options) => new Socket(url, { ...options, timeout, rejoinAfterMs: () => 20, reconnectAfterMs: () => 20 }));
  const tool = new InterAgentTool({ config, getState: () => "thinking", send: envelope => link.send(envelope),
    noticeAttributionMode: () => link.noticeAttributionMode(),
    sendInterAgent: (envelope, generation) => link.sendInterAgent(envelope, generation),
    ...(basis ? { replyBasisMode: () => mode, replyBasisGeneration: () => link.replyBasisGeneration(),
      waitReplyBasisMode: (signal?: AbortSignal) => link.waitForReplyBasisMode(signal) }
      : { getActiveInterAgentTurnToken: () => "T" }) });
  await vi.waitFor(() => expect(mode).not.toBe("pending"));
  const sent = () => wire.received.filter(entry => entry.event === "envelope" && entry.payload.type === "inter_agent_message")
    .map(entry => entry.payload.payload as { turn_number: number; error?: { code: string } });
  const start = async (seq = 1, token = "T") => {
    tool.observeInbound("X", seq); tool.prepareReplyInput(token, [input(seq)]); tool.beginReplyInput(token);
    if (token === "T") expect(tool.notePendingInjection(input(seq), token, { incarnation: "i", generation: "g", batchId: token })).toBe(true);
    const call = tool.invoke({ to: "peer", conversation_id: "X", kind: "response", body: "reply" }, { origin: { token } });
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    return { call };
  };
  const deliver = (notices: Envelope[]) => { for (const notice of notices) tool.sendInternalNotice(notice); };
  return { wire, link, tool, sent, start, deliver, refuse: () => { refuse = true; }, answer: (outcome: "ok" | "error") => answer(outcome),
    async close() { answer("ok"); link.close(); await wire.close(); } };
}

it.each([[true, "accepted"], [true, "rejected"], [false, "accepted"], [false, "rejected"]] as const)(
  "reply basis %s: a late %s acknowledgement decides the failure notice", async (basis, outcome) => {
    const f = await fixture(basis);
    try {
      if (outcome === "rejected") f.refuse();
      const { call } = await f.start();
      f.tool.endReplyInput("T"); f.deliver(f.tool.resolveTurnEnd("T", ["X"], failed));
      expect(f.tool.heldFailureCount).toBe(1);
      f.answer(outcome === "accepted" ? "ok" : "error"); await call;
      expect(f.tool.heldFailureCount).toBe(0);
      if (outcome === "rejected") await vi.waitFor(() => expect(f.sent()).toHaveLength(2));
      // A later push on the same ordered channel proves no notice was queued before it.
      f.link.sendHistoryReset("marker");
      await vi.waitFor(() => expect(f.wire.received.some(entry => entry.event === "history_reset")).toBe(true));
      expect(f.sent().map(payload => [payload.turn_number, payload.error?.code])).toEqual(
        outcome === "accepted" ? [[2, undefined]] : [[2, undefined], [2, "interrupted"]]);
    } finally { await f.close(); }
  });

it("a reply whose socket drops still settles, and releases the held notice", async () => {
  const f = await fixture(true, 1_000);
  try {
    const { call } = await f.start();
    f.tool.endReplyInput("T"); f.deliver(f.tool.resolveTurnEnd("T", ["X"], failed));
    f.wire.drop();
    await vi.waitFor(() => expect(f.wire.joins).toBe(2));
    expect(JSON.stringify(await call)).toContain("delivery unknown");
    expect(f.tool.heldFailureCount).toBe(0); expect(f.sent()).toHaveLength(1);
  } finally { await f.close(); }
});

it("the Codex coordinator dispatches the peer's next turn while the acknowledgement is held", async () => {
  const f = await fixture(true); const dispatched: string[] = [];
  const identity = { incarnation: "i", generation: "g" };
  const turns = new CodexInterAgentTurnCoordinator({ createTurnToken: () => dispatched.length === 0 ? "T" : "next",
    canDispatchPeer: peer => !f.tool.hasPendingSteerPeer(peer) && !f.tool.hasUnreconciledRootPeer(peer),
    onDispatch: batch => { dispatched.push(batch.turnToken); } });
  try {
    turns.receive(input(1), "reply-owed");
    const { call } = await f.start();
    expect(f.tool.noteSteerAttempt(input(2), "T", "steer", identity)).toBe(true);
    turns.receive(input(3), "reply-owed");
    f.tool.endReplyInput("T"); f.deliver(f.tool.endSteeredTurn("T", ["X"], failed)); turns.settle("T");
    turns.dispatchNextForPeer("peer"); expect(dispatched).toEqual(["T"]);
    f.deliver(f.tool.settleSteerInjection("T", 2, "corroborated", identity));
    turns.dispatchNextForPeer("peer"); expect(dispatched).toEqual(["T", "next"]);
    expect(f.tool.notePendingInjection(input(3), "next")).toBe(true);
    expect(f.sent()).toHaveLength(1); expect(f.tool.heldFailureCount).toBe(1);
    f.answer("ok"); await call; expect(f.tool.heldFailureCount).toBe(0);
    expect(f.tool.hasPendingRootConversation("X")).toBe(true);
  } finally { await f.close(); }
});
