import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  formatInboundMessage,
  MAX_COALESCED_BYTES,
  type Envelope,
} from "@kaoiro/agent-common";
import {
  GrokInterAgentTurnCoordinator,
  type DispatchedGrokInterAgentBatch,
} from "../src/inter_agent_turn_coordinator.js";

function inbound(sender: string, cid: string, body = cid): Envelope {
  return {
    version: "0",
    agent_id: sender,
    persona: { id: sender, name: sender, sprite_set: sender },
    display_name: sender,
    ts: "T",
    type: "inter_agent_message",
    state: "idle",
    payload: {
      to: "test.grok",
      conversation_id: cid,
      turn_number: 1,
      kind: "inform",
      body,
      meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" },
    },
    ext: {},
  } as unknown as Envelope;
}

function harness() {
  const dispatched: DispatchedGrokInterAgentBatch[] = [];
  const terminal: string[] = [];
  const closed = new Set<string>();
  let next = 0;
  const coordinator = new GrokInterAgentTurnCoordinator({
    createToken: () => `t${++next}`,
    onDispatch: (batch) => dispatched.push(batch),
    reclassifyQueued: (item) =>
      closed.has(String(item.envelope.payload.conversation_id))
        ? "terminal"
        : item.mode,
    onTerminalQueued: (item) => terminal.push(String(item.envelope.payload.body)),
  });
  const receive = (sender: string, cid: string, body?: string) =>
    coordinator.receive(inbound(sender, cid, body), "reply-owed");
  const bodies = (batch: { items: readonly { envelope: Envelope }[] }) =>
    batch.items.map((item) => String(item.envelope.payload.body));
  return { coordinator, dispatched, terminal, closed, receive, bodies };
}

const sizeOf = (envelope: Envelope) =>
  Buffer.byteLength(formatInboundMessage(envelope, { mode: "reply-owed" }), "utf8");

describe("GrokInterAgentTurnCoordinator", () => {
  it("splits a peer burst behind a started turn into [1, 10, 2]", () => {
    const h = harness();
    h.receive("peer", "c0", "p0");
    h.coordinator.prepareInput("t1");
    for (let i = 1; i <= 12; i += 1) h.receive("peer", `c${i}`, `p${i}`);
    expect(h.dispatched).toHaveLength(1);
    h.coordinator.settle("t1");
    expect(h.coordinator.prepareInput("t2")?.appended).toEqual([]);
    h.coordinator.settle("t2");
    expect(h.dispatched.map((batch) => batch.items.length)).toEqual([1, 10, 2]);
    expect(h.dispatched.flatMap(h.bodies)).toEqual(
      Array.from({ length: 13 }, (_, i) => `p${i}`),
    );
  });

  it("splits 65 short server notices behind a started turn into [1, 64, 1]", () => {
    const h = harness();
    h.receive("server", "s0", "s0");
    h.coordinator.prepareInput("t1");
    const notices = Array.from({ length: 65 }, (_, i) => inbound("server", `s${i + 1}`));
    expect(notices.reduce((sum, e) => sum + sizeOf(e), 0)).toBeLessThan(MAX_COALESCED_BYTES);
    for (const notice of notices) h.coordinator.receive(notice, "reply-owed");
    h.coordinator.settle("t1");
    h.coordinator.prepareInput("t2");
    h.coordinator.settle("t2");
    expect(h.dispatched.map((batch) => batch.items.length)).toEqual([1, 64, 1]);
  });

  it("splits eight 3,500-byte server notices by bytes into [1, 4, 4]", () => {
    const h = harness();
    h.receive("server", "s0", "s0");
    h.coordinator.prepareInput("t1");
    const notices = Array.from({ length: 8 }, (_, i) =>
      inbound("server", `s${i + 1}`, `${i + 1}`.padEnd(3_500, "x")));
    const one = sizeOf(notices[0]!);
    expect(4 * one).toBeLessThanOrEqual(MAX_COALESCED_BYTES);
    expect(5 * one).toBeGreaterThan(MAX_COALESCED_BYTES);
    for (const notice of notices) h.coordinator.receive(notice, "reply-owed");
    h.coordinator.settle("t1");
    h.coordinator.prepareInput("t2");
    h.coordinator.settle("t2");
    expect(h.dispatched.map((batch) => batch.items.length)).toEqual([1, 4, 4]);
    expect(h.dispatched.slice(1).flatMap(h.bodies).map((body) => body[0]))
      .toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
  });

  it("merges a sender's later arrivals into its unstarted batch at the input boundary", () => {
    const h = harness();
    for (let i = 1; i <= 10; i += 1) h.receive("peer", `c${i}`, `p${i}`);
    expect(h.dispatched.map((batch) => batch.items.length)).toEqual([1]);
    const prepared = h.coordinator.prepareInput("t1")!;
    expect(prepared.appended.map((item) => item.envelope.payload.body))
      .toEqual(["p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10"]);
    expect(h.bodies(prepared.batch!)).toEqual(
      Array.from({ length: 10 }, (_, i) => `p${i + 1}`),
    );
  });

  it("merges up to the peer cap and leaves the rest for the next batch: [10, 2]", () => {
    const h = harness();
    for (let i = 1; i <= 12; i += 1) h.receive("peer", `c${i}`, `p${i}`);
    expect(h.coordinator.prepareInput("t1")!.batch!.items).toHaveLength(10);
    h.coordinator.settle("t1");
    expect(h.dispatched.map((batch) => batch.items.length)).toEqual([1, 2]);
    expect(h.bodies(h.dispatched[1]!)).toEqual(["p11", "p12"]);
  });

  it("merges 12 short server notices into one prompt", () => {
    const h = harness();
    const notices = Array.from({ length: 12 }, (_, i) => inbound("server", `s${i + 1}`));
    expect(notices.reduce((sum, e) => sum + sizeOf(e), 0)).toBeLessThan(MAX_COALESCED_BYTES);
    for (const notice of notices) h.coordinator.receive(notice, "reply-owed");
    expect(h.coordinator.prepareInput("t1")!.batch!.items).toHaveLength(12);
  });

  it("does not merge over another sender's earlier unstarted input: P1, Q1, P2", () => {
    const h = harness();
    h.receive("p", "a", "P1");
    h.receive("q", "b", "Q1");
    h.receive("p", "c", "P2");
    expect(h.coordinator.prepareInput("t1")!.appended).toEqual([]);
    h.coordinator.prepareInput("t2");
    h.coordinator.settle("t1");
    h.coordinator.settle("t2");
    expect(h.dispatched.map(h.bodies)).toEqual([["P1"], ["Q1"], ["P2"]]);
  });

  it("merges past another sender's input once that input has started", () => {
    const h = harness();
    h.receive("p", "a", "P1");
    h.receive("q", "b", "Q1");
    h.coordinator.prepareInput("t2");
    h.receive("p", "c", "P2");
    expect(h.bodies(h.coordinator.prepareInput("t1")!.batch!)).toEqual(["P1", "P2"]);
  });

  it("batches one sender across conversations and lists each conversation once", () => {
    const h = harness();
    h.receive("peer", "Z", "z");
    h.coordinator.prepareInput("t1");
    h.receive("peer", "A", "a1");
    h.receive("peer", "B", "b1");
    h.receive("peer", "A", "a2");
    h.receive("peer", "C", "c1");
    h.coordinator.settle("t1");
    expect(h.dispatched.map((batch) => batch.items.length)).toEqual([1, 4]);
    expect(h.dispatched[1]!.conversationIds).toEqual(["A", "B", "C"]);
  });

  it("never mixes senders and keeps each sender's order", () => {
    const h = harness();
    h.receive("p", "p0", "P0");
    h.coordinator.prepareInput("t1");
    for (const [sender, body] of [["p", "P1"], ["q", "Q1"], ["p", "P2"], ["q", "Q2"], ["p", "P3"], ["q", "Q3"]] as const)
      h.receive(sender, body, body);
    // Q's boundary stops before Q2: P2, unstarted, arrived before it.
    h.coordinator.prepareInput("t2");
    h.coordinator.settle("t1");
    h.coordinator.settle("t2");
    expect(h.dispatched.map(h.bodies)).toEqual(
      [["P0"], ["Q1"], ["P1", "P2", "P3"], ["Q2", "Q3"]],
    );
    for (const batch of h.dispatched)
      expect(new Set(batch.items.map((item) => item.envelope.agent_id)).size).toBe(1);
  });

  it("removes terminal items at the input boundary and reports emptied conversations", () => {
    const h = harness();
    h.receive("peer", "Z", "z");
    h.coordinator.prepareInput("t1");
    for (const [cid, body] of [["A", "a1"], ["B", "b1"], ["A", "a2"], ["D", "d1"], ["D", "d2"]])
      h.receive("peer", cid!, body!);
    h.coordinator.settle("t1");
    h.closed.add("A");
    const prepared = h.coordinator.prepareInput("t2")!;
    expect(h.bodies(prepared.batch!)).toEqual(["b1", "d1", "d2"]);
    expect(prepared.batch!.conversationIds).toEqual(["B", "D"]);
    expect(prepared.removedConversationIds).toEqual(["A"]);
    expect(h.terminal).toEqual(["a1", "a2"]);
  });

  it("returns null when no item survives, and settle then dispatches the next batch", () => {
    const h = harness();
    h.receive("peer", "Z", "z");
    h.coordinator.prepareInput("t1");
    h.receive("peer", "A", "a1");
    h.receive("peer", "A", "a2");
    h.coordinator.settle("t1");
    h.receive("q", "Q", "q1");
    h.closed.add("A");
    const prepared = h.coordinator.prepareInput("t2")!;
    expect(prepared.batch).toBeNull();
    expect(prepared.removedConversationIds).toEqual(["A"]);
    h.receive("peer", "E", "e1");
    expect(h.dispatched.map(h.bodies)).toEqual([["z"], ["a1", "a2"], ["q1"]]);
    h.coordinator.settle("t2");
    expect(h.dispatched.map(h.bodies).at(-1)).toEqual(["e1"]);
  });

  it("acks a terminal queued item at the boundary instead of merging it", () => {
    const h = harness();
    h.receive("peer", "A", "a1");
    h.receive("peer", "X", "x1");
    h.receive("peer", "B", "b1");
    h.closed.add("X");
    const prepared = h.coordinator.prepareInput("t1")!;
    expect(h.bodies(prepared.batch!)).toEqual(["a1", "b1"]);
    expect(h.terminal).toEqual(["x1"]);
  });

  it("returns undefined for a token it does not own", () => {
    expect(harness().coordinator.prepareInput("operator-turn")).toBeUndefined();
  });
});
