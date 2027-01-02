import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import {
  formatInboundMessage,
  MAX_COALESCED_BYTES,
  type Envelope,
} from "@kaoiro/agent-common";
import {
  GrokInterAgentTurnCoordinator,
  type GrokInterAgentBatchItem,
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

const item = (sender: string, cid: string, body = cid): GrokInterAgentBatchItem =>
  ({ envelope: inbound(sender, cid, body), mode: "reply-owed" });

const sizeOf = (envelope: Envelope) =>
  Buffer.byteLength(formatInboundMessage(envelope, { mode: "reply-owed" }), "utf8");

function harness() {
  const terminal: string[] = [];
  const closed = new Set<string>();
  let next = 0;
  const coordinator = new GrokInterAgentTurnCoordinator({
    createToken: () => `t${++next}`,
    reclassifyQueued: (entry) =>
      closed.has(String(entry.envelope.payload.conversation_id))
        ? "terminal"
        : entry.mode,
    onTerminalQueued: (entry) => terminal.push(String(entry.envelope.payload.body)),
  });
  const bodies = (batch: { items: readonly GrokInterAgentBatchItem[] }) =>
    batch.items.map((entry) => String(entry.envelope.payload.body));
  return { coordinator, terminal, closed, bodies };
}

describe("GrokInterAgentTurnCoordinator", () => {
  it("splits 12 peer messages into [10, 2] in arrival order", () => {
    const h = harness();
    const batches = h.coordinator.formBatches("peer",
      Array.from({ length: 12 }, (_, i) => item("peer", `c${i}`, `p${i}`)));
    expect(batches.map((batch) => batch.items.length)).toEqual([10, 2]);
    expect(batches.flatMap(h.bodies)).toEqual(Array.from({ length: 12 }, (_, i) => `p${i}`));
    expect(new Set(batches.map((batch) => batch.token)).size).toBe(2);
  });

  it("splits 65 short server notices into [64, 1]", () => {
    const h = harness();
    const items = Array.from({ length: 65 }, (_, i) => item("server", `s${i}`));
    expect(items.reduce((sum, entry) => sum + sizeOf(entry.envelope), 0))
      .toBeLessThan(MAX_COALESCED_BYTES);
    expect(h.coordinator.formBatches("server", items).map((batch) => batch.items.length))
      .toEqual([64, 1]);
  });

  it("splits eight joinable 3,500-byte server notices by bytes into [4, 4]", () => {
    const h = harness();
    const notice = (cid: string, body: string) => {
      const entry = item("server", cid, body);
      entry.envelope.payload.turn_number = 0;
      return entry;
    };
    const body = "x".repeat(Math.floor(MAX_COALESCED_BYTES / 4) - sizeOf(notice("s", "").envelope) - 10);
    const items = Array.from({ length: 8 }, (_, i) => notice(`s${i + 1}`, body));
    expect(5 * sizeOf(items[0]!.envelope)).toBeGreaterThan(MAX_COALESCED_BYTES);
    const batches = h.coordinator.formBatches("server", items);
    expect(batches.map((batch) => batch.items.length)).toEqual([4, 4]);
    expect(batches[0]!.text).toContain("conversation_ids: s2, s3, s4]");
    expect(batches.flatMap((batch) => batch.conversationIds)).toEqual(items.map((_, i) => `s${i + 1}`));
  });

  it("shows repeats of one server notice once in the turn text (issue #2304)", () => {
    const h = harness();
    const items = ["s0", "s1", "s2"].map((cid) => {
      const entry = item("server", cid, "same notice");
      entry.envelope.payload.turn_number = 0;
      return entry;
    });
    const [batch] = h.coordinator.formBatches("server", items);
    expect(batch!.items).toHaveLength(3);
    expect(batch!.text).toContain(
      "[the same notice was also sent for these conversation_ids: s1, s2]");
    // The text the engine receives comes from prepareInput, not from formBatches.
    const prepared = h.coordinator.prepareInput(batch!.token);
    expect(prepared?.batch?.text).toContain(
      "[the same notice was also sent for these conversation_ids: s1, s2]");
  });

  it("accepts an oversized first message alone", () => {
    const h = harness();
    const big = item("peer", "big", "x".repeat(MAX_COALESCED_BYTES + 1));
    expect(h.coordinator.formBatches("peer", [big, item("peer", "small")])
      .map((batch) => batch.items.length)).toEqual([1, 1]);
  });

  it("lists each conversation of a batch once", () => {
    const h = harness();
    const [batch] = h.coordinator.formBatches("peer",
      [item("peer", "A", "a1"), item("peer", "B"), item("peer", "A", "a2"), item("peer", "C")]);
    expect(batch!.conversationIds).toEqual(["A", "B", "C"]);
  });

  it("removes terminal items at the input boundary and reports emptied conversations", () => {
    const h = harness();
    const [batch] = h.coordinator.formBatches("peer", [
      item("peer", "A", "a1"), item("peer", "B", "b1"), item("peer", "A", "a2"),
      item("peer", "D", "d1"), item("peer", "D", "d2"),
    ]);
    h.closed.add("A");
    const prepared = h.coordinator.prepareInput(batch!.token)!;
    expect(h.bodies(prepared.batch!)).toEqual(["b1", "d1", "d2"]);
    expect(prepared.batch!.conversationIds).toEqual(["B", "D"]);
    expect(prepared.removedConversationIds).toEqual(["A"]);
    expect(h.terminal).toEqual(["a1", "a2"]);
  });

  it("returns null when no item survives", () => {
    const h = harness();
    const [batch] = h.coordinator.formBatches("peer",
      [item("peer", "A", "a1"), item("peer", "A", "a2")]);
    h.closed.add("A");
    expect(h.coordinator.prepareInput(batch!.token))
      .toEqual({ batch: null, removedConversationIds: ["A"] });
  });

  it("returns undefined for a token it does not own or has settled", () => {
    const h = harness();
    const [batch] = h.coordinator.formBatches("peer", [item("peer", "A")]);
    expect(h.coordinator.prepareInput("operator-turn")).toBeUndefined();
    h.coordinator.settle(batch!.token);
    expect(h.coordinator.prepareInput(batch!.token)).toBeUndefined();
  });
});
