import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import type { Envelope, InboundReplyMode } from "@kaoiro/agent-common";
import {
  CodexInterAgentTurnCoordinator,
  type CodexInterAgentBatchItem,
  type DispatchedCodexInterAgentBatch,
} from "../src/inter_agent_turn_coordinator.js";

function inbound(peer: string, cid: string, turn: number, extra: Record<string, unknown> = {}): Envelope {
  return {
    version: "0", agent_id: peer, persona: { id: peer, name: peer, sprite_set: peer }, display_name: peer,
    ts: "2026-12-12T00:00:00Z", type: "inter_agent_message", state: "idle",
    payload: { to: "self", conversation_id: cid, turn_number: turn, kind: "inform", body: `${peer}:${cid}:${turn}`,
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" }, ...extra },
    ext: {},
  } as Envelope;
}

function coordinator(options: {
  terminal?: (item: CodexInterAgentBatchItem) => boolean;
  dropped?: CodexInterAgentBatchItem[];
  retired?: Envelope[];
  dispatched?: DispatchedCodexInterAgentBatch[];
} = {}) {
  let next = 0;
  return new CodexInterAgentTurnCoordinator({
    createTurnToken: () => `T${++next}`,
    // A fallback root stays dispatched only when the host accepts it.
    onDispatch: batch => { options.dispatched?.push(batch); return batch.fallbackId !== undefined; },
    reclassifyQueued: item => options.terminal?.(item) ? "terminal" : item.mode,
    onTerminalQueued: item => options.dropped?.push(item),
    createPlaceholder: () => true,
    retireDiscarded: envelopes => options.retired?.push(...envelopes),
  });
}

const all = () => true;
const bodies = (items: readonly CodexInterAgentBatchItem[]) => items.map(item => item.envelope.payload.body);

describe("Codex claimHeld (issue #971)", () => {
  it("takes every peer's held input in arrival order, including a server notice, with its source batch", () => {
    const c = coordinator();
    c.receive(inbound("a", "x", 1), "reply-owed");          // T1, the live turn
    c.receive(inbound("b", "y", 1), "reply-owed");          // T2, host-queued for b
    c.receive(inbound("server", "x", 0), "status" as InboundReplyMode); // T3
    c.receive(inbound("a", "z", 1), "reply-owed");          // pending behind T1
    const claim = c.claimHeld("T1", all);
    expect(bodies(claim.items)).toEqual(["b:y:1", "server:x:0", "a:z:1"]);
    expect(claim.items.map(item => item.sourceToken)).toEqual(["T2", "T3", null]);
    expect(claim.oversized).toEqual([]);
    expect(claim.notClaimable).toEqual({});
    claim.commit();
    expect(c.unreadCount("T1")).toBe(0);
    expect(c.prepareInput("T2")?.batch).toBeNull();
  });

  it("does not take a conversation whose earlier item an engine already holds", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.receive(inbound("b", "x", 1), "reply-owed");          // T2
    c.receive(inbound("b", "x", 2), "reply-owed");          // pending
    c.prepareInput("T2");                                   // T2 started
    const claim = c.claimHeld("T1", all);
    expect(claim.items).toEqual([]);
    expect(claim.oversized).toEqual([]);
    expect(claim.notClaimable).toEqual({ already_handed_to_engine: 1 });
  });

  it("still takes a peer's other conversations behind its started batch or steer fallback", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");     // T1
    c.receive(inbound("b", "x", 1), "reply-owed");          // T2
    c.receive(inbound("b", "y", 1), "reply-owed");          // pending behind T2
    c.prepareInput("T2");                                   // T2 started
    expect(bodies(c.claimHeld("T1", all).items)).toEqual(["b:y:1"]);
    const f = coordinator();
    f.receive(inbound("a", "active", 1), "reply-owed");
    f.reserveSteer("s1", inbound("b", "x", 1), "reply-owed", 1);
    f.settleSteerReservation("s1", true);                   // fallback root for b
    f.receive(inbound("b", "y", 1), "reply-owed");          // pending behind the fallback
    expect(bodies(f.claimHeld("T1", all).items)).toEqual(["b:y:1"]);
  });

  it("leaves a steer reservation, its fallback and every queued item of their conversation", () => {
    const dispatched: DispatchedCodexInterAgentBatch[] = [];
    const c = coordinator({ dispatched });
    c.receive(inbound("a", "active", 1), "reply-owed");     // T1
    expect(c.reserveSteer("s1", inbound("b", "y", 1), "reply-owed", 1)).toBe(true);
    c.receive(inbound("b", "y", 2), "reply-owed");          // pending behind the steer
    const steering = c.claimHeld("T1", all);
    expect(steering.items).toEqual([]);
    expect(steering.oversized).toEqual([]);
    expect(steering.notClaimable).toEqual({});
    c.settleSteerReservation("s1", true);                   // becomes a fallback root
    expect(dispatched.at(-1)?.fallbackId).toBe("s1");
    const fallback = c.claimHeld("T1", all);
    expect(fallback.items).toEqual([]);
    expect(fallback.notClaimable).toEqual({});
  });

  it("takes a conversation whole or not at all", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.receive(inbound("a", "x", 1), "reply-owed");
    c.receive(inbound("a", "y", 1), "reply-owed");
    c.receive(inbound("a", "x", 2), "reply-owed");
    const two = c.claimHeld("T1", envelopes => envelopes.length <= 2);
    expect(two.items).toEqual([]);
    expect(two.oversized.map(envelope => envelope.payload.body)).toEqual(["a:x:1"]);
    const three = c.claimHeld("T1", envelopes => envelopes.length <= 3);
    expect(bodies(three.items)).toEqual(["a:x:1", "a:y:1", "a:x:2"]);
  });

  it("stops a peer at its oldest oversized item and still takes other peers", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.receive(inbound("b", "big", 1, { body: "x".repeat(100) }), "reply-owed");
    c.receive(inbound("b", "small", 1), "reply-owed");
    c.receive(inbound("d", "small", 1), "reply-owed");
    const fit = (envelopes: readonly Envelope[]) => envelopes.every(envelope => String(envelope.payload.body).length < 50);
    const claim = c.claimHeld("T1", fit);
    expect(bodies(claim.items)).toEqual(["d:small:1"]);
    expect(claim.oversized.map(envelope => envelope.payload.body)).toEqual(["x".repeat(100)]);
  });

  it("drops input that became terminal at commit and keeps it queued on rollback", () => {
    const dropped: CodexInterAgentBatchItem[] = [];
    let closed = false;
    const c = coordinator({ terminal: item => closed && item.envelope.payload.conversation_id === "closed", dropped });
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.receive(inbound("a", "closed", 1), "reply-owed");
    c.receive(inbound("a", "open", 1), "reply-owed");
    closed = true;
    const rolled = c.claimHeld("T1", all);
    expect(bodies(rolled.items)).toEqual(["a:open:1"]);
    expect(rolled.terminalDropped).toBe(1);
    rolled.rollback();
    expect(dropped).toEqual([]);
    expect(c.unreadCount("T1")).toBe(2);
    const claim = c.claimHeld("T1", all);
    claim.commit();
    expect(dropped.map(item => item.envelope.payload.body)).toEqual(["a:closed:1"]);
    expect(c.unreadCount("T1")).toBe(0);
  });

  it("restores a cancelled take across peers in arrival order", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.receive(inbound("b", "y", 1), "reply-owed");          // T2
    c.receive(inbound("a", "x", 1), "reply-owed");          // pending
    c.receive(inbound("b", "y", 2), "reply-owed");          // pending
    const claim = c.claimHeld("T1", all);
    expect(claim.items).toHaveLength(3);
    claim.rollback(); claim.rollback();
    expect(c.unreadCount("T1")).toBe(3);
    expect(c.prepareInput("T2")?.batch?.items.map(item => item.envelope.payload.body)).toEqual(["b:y:1"]);
  });

  it("retires a cancelled take once the coordinator has closed", () => {
    const retired: Envelope[] = [];
    const c = coordinator({ retired });
    c.receive(inbound("a", "active", 1), "reply-owed");
    const held = inbound("b", "y", 1);
    c.receive(held, "reply-owed");
    const claim = c.claimHeld("T1", all);
    c.freezeForWatchdogFailStop("T1");
    claim.rollback();
    expect(retired).toContain(held);
  });

  it("counts input another handoff holds", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.receive(inbound("a", "x", 1), "reply-owed");
    c.receive(inbound("b", "y", 1), "reply-owed");
    const other = c.claimRecovery("x", "a", "T1", all)!;
    expect(other.envelopes).toHaveLength(1);
    const claim = c.claimHeld("T1", all);
    expect(bodies(claim.items)).toEqual(["b:y:1"]);
    expect(claim.notClaimable).toEqual({ held_by_other_handoff: 1 });
  });

  it("reports the source batch of a recovery taken from the host queue", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.receive(inbound("b", "y", 1), "reply-owed");          // T2
    const lease = c.claimRecovery("y", "b", "T1", all)!;
    expect(lease.sourceTokens?.get(lease.envelopes[0]!)).toBe("T2");
  });

  it("finds nothing to recover in a steer fallback root", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.reserveSteer("s1", inbound("b", "x", 1), "reply-owed", 1);
    c.settleSteerReservation("s1", true);                   // fallback root for b
    expect(c.claimRecovery("x", "b", "T1", all)).toBeUndefined();
  });

  it("does not recover a conversation a steer reservation holds", () => {
    const c = coordinator();
    c.receive(inbound("a", "active", 1), "reply-owed");
    c.reserveSteer("s1", inbound("b", "y", 1), "reply-owed", 1);
    c.receive(inbound("b", "y", 2), "reply-owed");
    expect(c.claimRecovery("y", "b", "T1", all)).toMatchObject({ envelopes: [], oversizedPending: true });
  });
});
