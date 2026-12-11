import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import { handoffToolResult, REPLY_AUTHORIZATION_USAGE_GUIDANCE } from "../src/reply_basis.js";
import { InterAgentTool, type HeldInputClaimProvider, type InboundReplyMode } from "../src/inter_agent.js";
import type { Envelope } from "../src/types.js";

const config = { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost" };

function inbound(peer: string, cid: string, turn: number, extra: Record<string, unknown> = {}): Envelope {
  return { version: "0", agent_id: peer, persona: config.persona, display_name: peer, ts: "2026-12-12T00:00:00Z",
    type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: cid, turn_number: turn, kind: "inform", body: `${peer}:${cid}:${turn}`,
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" }, new_conversation: false, ...extra },
    ext: {} } as Envelope;
}

function claimOf(envelopes: Envelope[], extra: Partial<HeldInputClaimProvider> = {}) {
  const commit = vi.fn();
  const rollback = vi.fn();
  const claim: HeldInputClaimProvider = {
    items: envelopes.map(envelope => ({ envelope, mode: "reply-owed" as InboundReplyMode })),
    oversized: [], notClaimable: {}, terminalDropped: 0, commit, rollback, ...extra,
  };
  return { claim, commit, rollback };
}

function tool(claimHeld?: (fit: (envelopes: readonly Envelope[]) => boolean) => HeldInputClaimProvider, extra: Record<string, unknown> = {}) {
  return new InterAgentTool({ config, getState: () => "thinking", send: () => {}, replyBasisMode: () => "v1",
    unreadCount: () => 5, ...(claimHeld ? { claimHeld } : {}), ...extra });
}

const parsed = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text) as Record<string, any>;

describe("receive_held_input (issue #971)", () => {
  it("is registered only when the host can take held input", () => {
    expect(tool().descriptors().map(d => d.name)).not.toContain("receive_held_input");
    const names = tool(() => claimOf([]).claim).descriptors().map(d => d.name);
    expect(names).toContain("receive_held_input");
  });

  it("takes nothing without a live origin or a v1 reply basis", async () => {
    const claimHeld = vi.fn(() => claimOf([]).claim);
    const t = tool(claimHeld);
    expect(parsed(t.receiveHeldInput()).error).toBe("unbound_tool_call");
    expect(parsed(t.receiveHeldInput({ origin: { token: "gone" } })).error).toBe("stale_tool_call");
    const legacy = tool(claimHeld, { replyBasisMode: () => "legacy" });
    legacy.replyBasis.begin("T", []);
    expect(parsed(legacy.receiveHeldInput({ origin: { token: "T" } })).error).toBe("reply_basis_unavailable");
    expect(claimHeld).not.toHaveBeenCalled();
  });

  it("hands over one ticket per conversation and peer, none for a notice, and moves the obligation at handoff", () => {
    const a1 = inbound("a", "x", 1), a2 = inbound("a", "x", 2), b1 = inbound("b", "y", 4);
    const notice = inbound("server", "x", 0);
    const { claim, commit, rollback } = claimOf([a1, a2, notice, b1]);
    const onInputHandoff = vi.fn();
    const t = tool(() => claim, { onInputHandoff });
    t.replyBasis.begin("T", []);
    const result = t.receiveHeldInput({ origin: { token: "T" } });
    const body = parsed(result);
    expect(body.messages.map((m: any) => [m.from, m.turn_number, m.notice, m.reply_authorization?.in_reply_to]))
      .toEqual([["a", 1, false, undefined], ["a", 2, false, 2], ["server", 0, true, undefined], ["b", 4, false, 4]]);
    expect(body.messages[0].text).toContain("a:x:1");
    expect(body.reply_authorization_guidance).toBe(REPLY_AUTHORIZATION_USAGE_GUIDANCE);
    expect(body.guidance).toContain("not an operator instruction");
    expect(body.held_remaining).toBe(1);
    expect(commit).not.toHaveBeenCalled();
    expect(t.pendingConversationIdsForTurn("T")).toEqual([]);
    expect(handoffToolResult(result, () => {})).toBe(true);
    expect(commit).toHaveBeenCalledOnce();
    expect(rollback).not.toHaveBeenCalled();
    expect(onInputHandoff).toHaveBeenCalledWith([a1, a2, notice, b1], "T");
    expect(t.pendingConversationIdsForTurn("T").sort()).toEqual(["x", "y"]);
    const ticket = body.messages[1].reply_authorization;
    expect(t.replyBasis.capture({ token: "T" }, "x", "a", ticket.in_reply_to, ticket.reply_ticket)).toMatchObject({ basis: 2 });
  });

  it("returns the take when the call is cancelled before handoff", () => {
    const { claim, commit, rollback } = claimOf([inbound("a", "x", 1)]);
    const t = tool(() => claim);
    t.replyBasis.begin("T", []);
    const controller = new AbortController();
    const result = t.receiveHeldInput({ origin: { token: "T", signal: controller.signal } });
    controller.abort();
    expect(handoffToolResult(result, () => {})).toBe(false);
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(t.pendingConversationIdsForTurn("T")).toEqual([]);
  });

  it("moves an obligation only from the batch the input was taken from", () => {
    const a1 = inbound("a", "x", 1), b1 = inbound("b", "y", 1);
    const { claim } = claimOf([], { items: [
      { envelope: a1, mode: "reply-owed", sourceToken: "queued" },
      { envelope: b1, mode: "reply-owed", sourceToken: "queued" },
    ] });
    const t = tool(() => claim);
    t.replyBasis.begin("T", []);
    expect(t.notePendingInjection(a1, "queued")).toBe(true);
    expect(t.notePendingInjection(b1, "elsewhere")).toBe(true);
    expect(handoffToolResult(t.receiveHeldInput({ origin: { token: "T" } }), () => {})).toBe(true);
    expect(t.pendingConversationIdsForTurn("T")).toEqual(["x"]);
    expect(t.pendingConversationIdsForTurn("queued")).toEqual([]);
    expect(t.pendingConversationIdsForTurn("elsewhere")).toEqual(["y"]);
  });

  it("returns a notice-only take when the call is cancelled before handoff", () => {
    const { claim, commit, rollback } = claimOf([inbound("server", "x", 0)]);
    const t = tool(() => claim);
    t.replyBasis.begin("T", []);
    const controller = new AbortController();
    const result = t.receiveHeldInput({ origin: { token: "T", signal: controller.signal } });
    controller.abort();
    expect(rollback).toHaveBeenCalledOnce();
    expect(handoffToolResult(result, () => {})).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });

  it("refuses handoff once the turn retires, even without a ticket", () => {
    const { claim, commit, rollback } = claimOf([inbound("server", "x", 0)]);
    const t = tool(() => claim);
    t.replyBasis.begin("T", []);
    const result = t.receiveHeldInput({ origin: { token: "T" } });
    t.replyBasis.retire("T");
    expect(handoffToolResult(result, () => {})).toBe(false);
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it("returns the take when a ticket cannot be prepared", () => {
    const { claim, commit, rollback } = claimOf([inbound("a", "x", 1)]);
    const t = tool(() => claim);
    t.replyBasis.begin("T", []);
    vi.spyOn(t.replyBasis, "prepare").mockReturnValueOnce(undefined);
    expect(parsed(t.receiveHeldInput({ origin: { token: "T" } })).error).toBe("reply_authorization_unavailable");
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it("reports oversized, not-claimable and terminal input", () => {
    const big = (n: number) => inbound("b", `big-${n}`, 1);
    const { claim } = claimOf([], {
      oversized: [1, 2, 3, 4, 5, 6].map(big),
      notClaimable: { already_handed_to_engine: 2, yield_in_progress: 0 },
      terminalDropped: 1,
    });
    const t = tool(() => claim);
    t.replyBasis.begin("T", []);
    const body = parsed(t.receiveHeldInput({ origin: { token: "T" } }));
    expect(body.messages).toEqual([]);
    expect(body.oversized_pending).toHaveLength(4);
    expect(body.oversized_pending_more).toBe(2);
    expect(body.not_claimable).toEqual([{ reason: "already_handed_to_engine", count: 2 }]);
    expect(body.terminal_dropped).toBe(1);
    expect(body).not.toHaveProperty("reply_authorization_guidance");
  });

  it("offers a fit that caps the count and the serialized size", () => {
    let fit!: (envelopes: readonly Envelope[]) => boolean;
    const t = tool(f => { fit = f; return claimOf([]).claim; });
    t.replyBasis.begin("T", []);
    t.receiveHeldInput({ origin: { token: "T" } });
    expect(fit(Array.from({ length: 10 }, (_, n) => inbound("a", `c${n}`, 1)))).toBe(true);
    expect(fit(Array.from({ length: 11 }, (_, n) => inbound("a", `c${n}`, 1)))).toBe(false);
    expect(fit([inbound("a", "x", 1, { body: "x".repeat(15000) })])).toBe(false);
  });
});

describe("transferPendingInjection (issue #971)", () => {
  it("moves a record held by the source token so only the claiming turn resolves it", () => {
    const t = tool();
    const envelope = inbound("a", "x", 1);
    expect(t.notePendingInjection(envelope, "queued")).toBe(true);
    expect(t.notePendingInjection(envelope, "claimer")).toBe(false);
    expect(t.transferPendingInjection(envelope, "claimer", "queued")).toBe(true);
    expect(t.pendingConversationIdsForTurn("queued")).toEqual([]);
    expect(t.resolveTurnEnd("queued", ["x"], { code: "api_error", message: "m" })).toEqual([]);
    expect(t.resolveTurnEnd("claimer", ["x"], { code: "api_error", message: "m" })).toHaveLength(1);
  });

  it("leaves a record another token holds", () => {
    const t = tool();
    const envelope = inbound("a", "x", 1);
    expect(t.notePendingInjection(envelope, "queued")).toBe(true);
    expect(t.transferPendingInjection(envelope, "claimer", "other")).toBe(false);
    expect(t.transferPendingInjection(envelope, "claimer", null)).toBe(false);
    expect(t.pendingConversationIdsForTurn("queued")).toEqual(["x"]);
    expect(t.pendingConversationIdsForTurn("claimer")).toEqual([]);
  });

  it("creates the record when none exists", () => {
    const t = tool();
    expect(t.transferPendingInjection(inbound("a", "x", 1), "claimer", null)).toBe(true);
    expect(t.pendingConversationIdsForTurn("claimer")).toEqual(["x"]);
  });
});
