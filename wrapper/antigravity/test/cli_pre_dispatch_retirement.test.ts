import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { runAntigravityCli } from "../src/cli.js";

// Issue #1469: the CLI's settlement of an input that ended before its prompt
// write began. The host is a stand-in that only records its inputs, so each
// test decides when an input ends; the link is a stand-in whose retirement and
// delivery identity the test controls. These tests cover which envelopes are
// selected for retirement and who tells the sender, not the server.

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

type Identity = { incarnation: string; generation: string } | null;
const FIRST: Identity = { incarnation: "i1", generation: "g" };
const SECOND: Identity = { incarnation: "i2", generation: "g" };

function inbound(peer: string, deliverySeq: number): Envelope {
  return {
    version: "0",
    agent_id: peer,
    persona: { id: peer, name: peer, sprite_set: peer },
    display_name: peer,
    ts: "2026-12-12T00:00:00Z",
    type: "inter_agent_message",
    state: "thinking",
    payload: {
      to: config.agent_id,
      conversation_id: `c-${peer}-${deliverySeq}`,
      turn_number: 1,
      kind: "request",
      body: "hello",
      meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" },
    },
    ext: {},
    delivery_seq: deliverySeq,
  } as unknown as Envelope;
}

const seqOf = (envelope: Envelope): number => (envelope as unknown as { delivery_seq: number }).delivery_seq;

async function harness(retire: (items: Envelope[]) => boolean, initial: { identity: Identity } = { identity: FIRST }) {
  let linkOptions!: Record<string, any>;
  let hostOptions!: Record<string, any>;
  let identity: Identity = initial.identity;
  let ledgerReady = true;
  let connected = true;
  let mode: "pending" | "v1" = "pending";
  let generation = 0;
  let releaseMode: ((mode: "v1" | "pending" | "closed") => void) | undefined;
  const sent: { turnToken: string; conversationIds: readonly string[] }[] = [];
  const notices: Envelope[] = [];
  const acks: number[] = [];
  const retirements: number[][] = [];
  let finish!: () => void;
  let ready!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const link = {
    close: () => {},
    send: (envelope: Envelope) => { if (envelope.type === "inter_agent_message") notices.push(envelope); },
    noticeAttributionMode: () => "v1",
    replyBasisGeneration: () => generation,
    waitForReplyBasisMode: () => new Promise<"v1" | "pending" | "closed">(resolve => {
      releaseMode = resolve;
    }),
    sendInterAgent: async (envelope: Envelope, current: number) => {
      if (!connected || mode !== "v1" || current !== generation) {
        return { kind: "rejected", reason: "reply_basis_connection_changed" };
      }
      notices.push(envelope);
      return { kind: "accepted", stamp: null };
    },
    deliveryIncarnation: () => identity?.incarnation ?? null,
    deliveryGeneration: () => "g",
    deliveryRetirementReady: () => ledgerReady,
    acknowledgeInterAgentDelivery: (seq: number) => { acks.push(seq); },
    retireInterAgentDeliveries: (items: Envelope[]) => {
      retirements.push(items.map(seqOf));
      return retire(items);
    },
  };
  // A host that accepts an input and never starts its turn: the start is held.
  const host = {
    state: "waiting_input",
    statusExtSnapshot: () => ({}),
    activeInterAgentTurnToken: () => null,
    run: async () => { ready(); await finished; },
    send: async (_text: string, _attachments: unknown, conversationIds: readonly string[], turnToken: string) => {
      sent.push({ turnToken, conversationIds });
    },
  };
  const signals = process.listeners("SIGINT");
  const running = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ ...config }),
    createServerLink: (_url, _id, options) => {
      linkOptions = options as unknown as Record<string, any>;
      queueMicrotask(() => {
        options.onPersonaPrompt?.("persona");
        options.onInterAgentDeliveryStatus?.({ issued_seq: 0, acked_seq: 0 });
      });
      return link as never;
    },
    createHost: (_config, options) => {
      hostOptions = options as unknown as Record<string, any>;
      return host as never;
    },
  });
  await started;
  return {
    sent, notices, acks, retirements,
    negotiate: () => {
      mode = "v1";
      generation++;
      linkOptions.onReplyBasisMode("v1");
      releaseMode?.("v1");
      releaseMode = undefined;
    },
    endNegotiation: (result: "pending" | "closed") => {
      releaseMode?.(result);
      releaseMode = undefined;
    },
    /** The link joins under `next` (a rejoin when the identity changes). */
    join: (next: Identity) => {
      identity = next;
      connected = true;
      linkOptions.onInterAgentDeliveryStatus({ issued_seq: 0, acked_seq: 0 });
    },
    disconnect: () => {
      identity = null;
      connected = false;
      mode = "pending";
      generation++;
      linkOptions.onReplyBasisMode("pending");
    },
    confirmSkip: (status: { issued_seq: number; acked_seq: number; skipped_ranges: [number, number][] }) => {
      linkOptions.onInterAgentDeliveryStatus(status);
    },
    /** Whether the ledger would put a retirement on the wire now. */
    setReady: (next: boolean) => { ledgerReady = next; },
    deliver: async (envelope: Envelope, expectedSent: number) => {
      await linkOptions.onInterAgentMessage(envelope);
      await vi.waitFor(() => expect(sent).toHaveLength(expectedSent));
    },
    /** The input at `index` ends before its prompt write began. */
    endUndispatched: (index: number, error: { detail?: string; reason?: string }, refusal = false) => {
      const { turnToken, conversationIds } = sent[index]!;
      hostOptions.onTurnEnd({ turnToken, conversationIds, error, terminal: false, undispatched: true, ...(refusal ? { preDispatchRefusal: true } : {}) });
      hostOptions.onTurnBoundary({ turnToken });
    },
    end: (index: number, error: { detail?: string; reason?: string }) => {
      const { turnToken, conversationIds } = sent[index]!;
      hostOptions.onTurnEnd({ turnToken, conversationIds, error, terminal: false });
      hostOptions.onTurnBoundary({ turnToken });
    },
    start: (index: number) => {
      const { turnToken, conversationIds } = sent[index]!;
      hostOptions.onTurnStart({ turnToken, conversationIds });
    },
    close: async () => {
      finish();
      await running;
      for (const listener of process.listeners("SIGINT")) if (!signals.includes(listener)) process.removeListener("SIGINT", listener);
    },
  };
}

const noticeTo = (envelope: Envelope): unknown => (envelope.payload as unknown as { to: string }).to;

describe("Antigravity CLI: retirement is bound to the identity that admitted the envelope (issue #1469)", () => {
  it("a held start that fails after a rejoin retires nothing of the fresh input that reused its number", async () => {
    const h = await harness(() => true);
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      // The ledger is replaced by a new incarnation; the number 1 is reused.
      h.join(SECOND);
      await h.deliver(inbound("peer.b", 1), 2);
      h.endUndispatched(0, { detail: "antigravity_auth_required" });
      expect(h.retirements).toEqual([]);
      // The old input's sender is told by the wrapper, once.
      expect(h.notices).toEqual([]);
      h.negotiate();
      await vi.waitFor(() => expect(h.notices.map(noticeTo)).toEqual(["peer.a"]));
      h.start(1);
      expect(h.acks).toEqual([1]);
      expect(h.retirements).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("the same holds when the link is down at the failure, once the ledger was replaced", async () => {
    const h = await harness(() => true);
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      h.join(SECOND);
      await h.deliver(inbound("peer.b", 1), 2);
      h.disconnect();
      h.endUndispatched(0, { detail: "antigravity_auth_required" });
      expect(h.retirements).toEqual([]);
      expect(h.notices).toEqual([]);
      h.join(SECOND);
      h.negotiate();
      await vi.waitFor(() => expect(h.notices.map(noticeTo)).toEqual(["peer.a"]));
    } finally {
      await h.close();
    }
  });

  it("an envelope admitted under the identity the ledger serves is retired when the ledger is ready", async () => {
    const h = await harness(() => true);
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      h.endUndispatched(0, { detail: "antigravity_auth_required" });
      expect(h.retirements).toEqual([[1]]);
      expect(h.notices).toEqual([]);
      expect(h.acks).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("with the link down at the failure nothing is retired or queued: one wrapper notice, none more after a rejoin", async () => {
    const h = await harness(() => true);
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      h.disconnect();
      h.endUndispatched(0, { detail: "antigravity_auth_required" });
      expect(h.retirements).toEqual([]);
      expect(h.notices).toEqual([]);
      // A rejoin under the same identity and one that reports no incarnation.
      h.join(FIRST);
      h.negotiate();
      await vi.waitFor(() => expect(h.notices.map(noticeTo)).toEqual(["peer.a"]));
      h.join(null);
      await Promise.resolve();
      expect(h.retirements).toEqual([]);
      expect(h.notices).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("an unknown identity is refused at once: null at capture, and an incarnation reported later", async () => {
    const h = await harness(() => true, { identity: null });
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      h.endUndispatched(0, { detail: "antigravity_auth_required" });
      expect(h.retirements).toEqual([]);
      expect(h.notices).toEqual([]);
      h.negotiate();
      await vi.waitFor(() => expect(h.notices.map(noticeTo)).toEqual(["peer.a"]));
      h.join(FIRST);
      await Promise.resolve();
      expect(h.retirements).toEqual([]);
      expect(h.notices).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("a ledger that cannot put the request on the wire now is not asked: one wrapper notice, no retire call", async () => {
    const h = await harness(() => true);
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      h.setReady(false);
      h.endUndispatched(0, { detail: "antigravity_auth_required" });
      expect(h.retirements).toEqual([]);
      expect(h.notices).toEqual([]);
      h.negotiate();
      await vi.waitFor(() => expect(h.notices.map(noticeTo)).toEqual(["peer.a"]));
    } finally {
      await h.close();
    }
  });
});

describe("Antigravity CLI: one owner settles an undispatched input (issue #1469)", () => {
  it.each(["pending", "closed"] as const)(
    "does not retry a notice when negotiation ends %s",
    async result => {
      const h = await harness(() => false);
      try {
        await h.deliver(inbound("peer.a", 1), 1);
        h.endUndispatched(0, { detail: "antigravity_auth_required" });
        expect(h.notices).toEqual([]);
        h.endNegotiation(result);
        await Promise.resolve();
        h.negotiate();
        await Promise.resolve();
        expect(h.notices).toEqual([]);
        expect(h.retirements).toEqual([[1]]);
      } finally {
        await h.close();
      }
    },
  );

  it("a retirement taken by the recovery ledger sends no wrapper notice and lets the peer's next batch run", async () => {
    const h = await harness(() => true);
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      await h.deliver(inbound("peer.a", 2), 1);
      h.endUndispatched(0, { detail: "antigravity_hooks_refused:timeout" });
      expect(h.retirements).toEqual([[1]]);
      expect(h.notices).toEqual([]);
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      // The ledger, not the wrapper, owns a reply that is late or lost.
      expect(h.retirements).toEqual([[1]]);
      expect(h.notices).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it.each([
    ["an older start failure", "antigravity_auth_required"],
    ["one of the four existing refusals", "antigravity_mode_unavailable"],
  ] as const)("without skip-v1, %s sends the wrapper's one notice", async (label, detail) => {
    const h = await harness(() => false);
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      await h.deliver(inbound("peer.a", 2), 1);
      h.endUndispatched(0, { detail }, label.startsWith("one of the four"));
      expect(h.retirements).toEqual([[1]]);
      expect(h.notices).toEqual([]);
      h.negotiate();
      await vi.waitFor(() => expect(h.notices.map(noticeTo)).toEqual(["peer.a"]));
      expect((h.notices[0]!.payload as unknown as { conversation_id: string }).conversation_id).toBe("c-peer.a-1");
      expect((h.notices[0]!.payload as unknown as { error: { code: string } }).error.code).toBe("api_error");
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      expect(h.notices).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("a permission-sync expiry keeps its own behavior: no wrapper notice with or without skip-v1", async () => {
    for (const retire of [() => true, () => false]) {
      const h = await harness(retire);
      try {
        await h.deliver(inbound("peer.a", 1), 1);
        h.end(0, { reason: "permission_sync_timeout" });
        expect(h.retirements).toEqual([[1]]);
        expect(h.notices).toEqual([]);
      } finally {
        await h.close();
      }
    }
  });

  it("an ordinary failure after the write began is untouched: its notice, no retirement", async () => {
    const h = await harness(() => true);
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      h.start(0);
      h.end(0, { detail: "agy_exit_without_result" });
      expect(h.retirements).toEqual([]);
      expect(h.notices).toEqual([]);
      h.negotiate();
      await vi.waitFor(() => expect(h.notices.map(noticeTo)).toEqual(["peer.a"]));
      expect(h.acks).toEqual([1]);
    } finally {
      await h.close();
    }
  });
});

describe("Antigravity CLI: the 1461 refusals keep their earlier retirement (issue #1469)", () => {
  it("is retired with no identity or readiness check: absent identity and a busy ledger change nothing", async () => {
    const h = await harness(() => true, { identity: null });
    try {
      h.setReady(false);
      await h.deliver(inbound("peer.a", 1), 1);
      await h.deliver(inbound("peer.a", 2), 1);
      h.endUndispatched(0, { detail: "antigravity_mode_unavailable" }, true);
      expect(h.retirements).toEqual([[1]]);
      expect(h.notices).toEqual([]);
      // The server confirms the skip, and the next healthy input's ACK goes out.
      h.confirmSkip({ issued_seq: 2, acked_seq: 0, skipped_ranges: [[1, 1]] });
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      h.start(1);
      // The skip completes 1; the healthy input's turn start completes 2.
      expect(h.acks).toEqual([1, 2]);
    } finally {
      await h.close();
    }
  });

  it("the same failure without the flag, under the same absent identity, takes the wrapper notice and retires nothing", async () => {
    const h = await harness(() => true, { identity: null });
    try {
      await h.deliver(inbound("peer.a", 1), 1);
      h.endUndispatched(0, { detail: "antigravity_mode_unavailable" });
      expect(h.retirements).toEqual([]);
      expect(h.notices).toEqual([]);
      h.negotiate();
      await vi.waitFor(() => expect(h.notices.map(noticeTo)).toEqual(["peer.a"]));
    } finally {
      await h.close();
    }
  });
});
