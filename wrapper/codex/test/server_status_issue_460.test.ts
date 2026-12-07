import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { runCodexCli } from "../src/cli.js";

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "momo", name: "Momo", sprite_set: "momo" },
  display_name: "Momo",
  server_url: "ws://localhost:4000/wrapper",
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

function inbound(deliverySeq: number, agentId: string, cid: string, turn: number, body: string): Envelope {
  return {
    version: "0", agent_id: agentId,
    persona: { id: agentId, name: agentId, sprite_set: agentId },
    display_name: agentId, ts: "2026-09-30T00:00:00Z", type: "inter_agent_message", state: "tool_running",
    payload: { to: config.agent_id, conversation_id: cid, turn_number: turn, kind: "inform", body,
      ...(agentId === "server" ? { meta: { done: false, propose_next: "" } } : {}) },
    delivery_seq: deliverySeq,
  } as unknown as Envelope;
}

function launchCodex(onInput: (turn: { text: string; cids: readonly string[]; token: string }, harness: Harness) => Promise<void>) {
  const started = deferred();
  const finished = deferred();
  const acknowledgements: number[] = [];
  const outbound: Envelope[] = [];
  const attempts: Envelope[] = [];
  const inputs: Array<{ text: string; cids: readonly string[]; token: string }> = [];
  let linkOptions!: Record<string, any>;
  let hostOptions!: Record<string, any>;
  let activeToken: string | null = null;
  const start = async (turn: { text: string; cids: readonly string[]; token: string }) => {
    activeToken = turn.token;
    hostOptions.prepareInput(turn.token);
    hostOptions.onTurnStart({ turnToken: turn.token, conversationIds: turn.cids });
    await onInput(turn, harness);
  };
  const harness: Harness = {
    acknowledgements, outbound, attempts, inputs, holdStart: false, start,
    get linkOptions() { return linkOptions; },
    get hostOptions() { return hostOptions; },
    endTurn(turn, error) {
      activeToken = null;
      hostOptions.onTurnEnd({ turnToken: turn.token, conversationIds: turn.cids, ...(error === undefined ? {} : { error }) });
      hostOptions.onTurnBoundary?.({ turnToken: turn.token });
      hostOptions.onTurnFinalized?.({ turnToken: turn.token });
    },
    finish: () => finished.resolve(),
  };
  const running = runCodexCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ ...config }),
    createServerLink: (_url, _agentId, options) => {
      linkOptions = options as unknown as Record<string, any>;
      queueMicrotask(() => { options.onReplyBasisMode!("v1"); options.onPersonaPrompt!("system prompt"); });
      return {
        deliveryModes: () => ({ early: "none", yield: "none", stage_reports: true }),
        sendInterAgent: async (envelope: Envelope) => {
          attempts.push(envelope);
          if (envelope.payload.body === "stale body") return { kind: "rejected" as const, reason: "stale_reply_basis" as const, details: { expected_peer_turn: 2 } };
          outbound.push(envelope);
          return { kind: "accepted" as const, stamp: null };
        },
        acknowledgeInterAgentDelivery: (seq: number) => acknowledgements.push(seq),
        retireInterAgentDeliveries: () => true, flushInterAgentRetirements: async () => {},
        send: () => {}, close: () => {}, currentSessionId: () => null, setSessionId: () => {},
        reportDisconnectIntent: async () => true,
      } as never;
    },
    createHost: (_cfg, options) => {
      hostOptions = options as unknown as Record<string, any>;
      return {
        state: "idle", statusExtSnapshot: () => ({}), statusSnapshot: () => ({}),
        activeInterAgentTurnToken: () => activeToken,
        run: async () => { started.resolve(); await finished.promise; },
        send: async (text: string, _attachments: unknown, cids: readonly string[], token: string) => {
          const turn = { text, cids, token };
          inputs.push(turn);
          if (harness.holdStart) return;
          await start(turn);
        },
        close: () => {},
      } as never;
    },
    prepareStartup: async () => {},
  });
  return { harness, running, ready: started.promise };
}

interface Harness {
  acknowledgements: number[];
  outbound: Envelope[];
  attempts: Envelope[];
  inputs: Array<{ text: string; cids: readonly string[]; token: string }>;
  holdStart: boolean;
  start(turn: { text: string; cids: readonly string[]; token: string }): Promise<void>;
  readonly linkOptions: Record<string, any>;
  readonly hostOptions: Record<string, any>;
  endTurn(turn: { text: string; cids: readonly string[]; token: string }, error?: { reason: string }): void;
  finish(): void;
}

describe("issue #460 Codex status and recovery handoff", () => {
  it("a failing server status turn creates no server reply; the peer failure notice remains", async () => {
    const { harness, running, ready } = launchCodex(async (turn, h) => {
      h.endTurn(turn, { reason: "api_error" });
    });
    try {
      await ready;
      harness.linkOptions.onInterAgentDeliveryStatus({ acked_seq: 0 });
      await harness.linkOptions.onInterAgentMessage(inbound(1, "server", "server-status", 0, "peer reconnected"));
      await vi.waitFor(() => expect(harness.inputs).toHaveLength(1));
      await vi.waitFor(() => expect(harness.acknowledgements).toEqual([1]));
      expect(harness.outbound.filter(envelope => envelope.payload.to === "server")).toHaveLength(0);

      await harness.linkOptions.onInterAgentMessage(inbound(2, "peer.agent", "peer-work", 1, "work"));
      await vi.waitFor(() => expect(harness.inputs).toHaveLength(2));
      await vi.waitFor(() => expect(harness.outbound.filter(envelope => envelope.payload.notice_type === "turn_failure")).toHaveLength(1));
      expect(harness.outbound[0]!.payload).toMatchObject({ to: "peer.agent", conversation_id: "peer-work", notice_type: "turn_failure" });
      expect(harness.outbound.filter(envelope => envelope.payload.to === "server")).toHaveLength(0);
      expect(harness.acknowledgements).toEqual([1, 2]);
    } finally {
      harness.finish();
      await running;
    }
  });

  it("issue #1005: a server batch above 10 drops a closed interior item, keeps order, acks once and counts unread", async () => {
    let firstTurn: { text: string; cids: readonly string[]; token: string } | undefined;
    const { harness, running, ready } = launchCodex(async (turn) => { firstTurn ??= turn; });
    const unread = async (token: string | undefined) => {
      const tool = (harness.hostOptions.toolDescriptors as Array<{ name: string; handler: (input: Record<string, unknown>, context?: unknown) => Promise<any> }>)
        .find(item => item.name === "whoami")!;
      const result = await tool.handler({}, token === undefined ? undefined : { origin: { token } });
      const advisory = result.content.map((part: { text: string }) => part.text).find((text: string) => text.includes("unread_count"));
      return JSON.parse(advisory).unread_count as number;
    };
    try {
      await ready;
      harness.linkOptions.onInterAgentDeliveryStatus({ acked_seq: 0 });
      await harness.linkOptions.onInterAgentMessage(inbound(1, "server", "server-0", 0, "first notice"));
      await vi.waitFor(() => expect(harness.inputs).toHaveLength(1));
      for (let i = 1; i <= 12; i++) {
        const notice = inbound(i + 1, "server", `server-${i}`, 0, `notice ${i}`);
        if (i === 7) (notice.payload as any).error = { code: "delivery_lost", message: "notice 7 lost" };
        await harness.linkOptions.onInterAgentMessage(notice);
      }
      const closure = inbound(14, "server", "server-5", 0, "conversation closed: done");
      closure.payload.kind = "done";
      (closure.payload as any).meta = { done: true, propose_next: "" };
      await harness.linkOptions.onInterAgentMessage(closure);
      expect(harness.inputs).toHaveLength(1);
      expect(Math.max(...harness.acknowledgements)).toBe(1);
      // The closed item still counts until input preparation removes it.
      expect(await unread(firstTurn!.token)).toBe(12);

      harness.holdStart = true;
      harness.endTurn(firstTurn!);
      await vi.waitFor(() => expect(harness.inputs).toHaveLength(2));
      const second = harness.inputs[1]!;
      // Queued in the host but not started: no ack yet, and the survivors count as unread.
      expect(Math.max(...harness.acknowledgements)).toBe(1);
      expect(await unread(undefined)).toBe(11);
      await harness.start(second);
      const order = [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12];
      expect(second.cids).toEqual(order.map(i => `server-${i}`));
      const positions = order.map(i => second.text.indexOf(`conversation_id=server-${i},`));
      expect(positions.every(position => position >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      expect(second.text).not.toContain("conversation_id=server-5,");
      expect(second.text).toContain("notice 7 lost");
      await vi.waitFor(() => expect(Math.max(...harness.acknowledgements)).toBe(14));
      expect(await unread(second.token)).toBe(0);
      harness.endTurn(second, { reason: "api_error" });
      await new Promise(resolve => setImmediate(resolve));
      expect(harness.outbound.filter(envelope => envelope.payload.notice_type === "turn_failure")).toHaveLength(0);
    } finally {
      harness.finish();
      await running;
    }
  });

  it("a matching peer turn arriving after empty recovery follows normal Codex handoff", async () => {
    let firstTurn: { text: string; cids: readonly string[]; token: string } | undefined;
    const { harness, running, ready } = launchCodex(async (turn) => { firstTurn ??= turn; });
    try {
      await ready;
      harness.linkOptions.onInterAgentDeliveryStatus({ acked_seq: 0 });
      await harness.linkOptions.onInterAgentMessage(inbound(1, "peer.agent", "same-cid", 1, "first confirmed input"));
      await vi.waitFor(() => expect(harness.inputs).toHaveLength(1));
      const descriptor = (harness.hostOptions.toolDescriptors as Array<{ name: string; handler: (input: Record<string, unknown>, context?: unknown) => Promise<any> }>)
        .find(item => item.name === "send_to_agent");
      expect(descriptor).toBeDefined();
      const stale = await descriptor!.handler({ to: "peer.agent", conversation_id: "same-cid", kind: "response", body: "stale body" }, { origin: { token: firstTurn!.token } });
      const parsed = JSON.parse(stale.content[0]!.text);
      expect(parsed).toMatchObject({ error: "stale_reply_basis", recovery: [] });
      expect(parsed.guidance).toContain("does not prove delivery was lost");
      expect(parsed).not.toHaveProperty("awaiting_delivery");

      await harness.linkOptions.onInterAgentMessage(inbound(2, "peer.agent", "same-cid", 2, "later confirmed input"));
      harness.endTurn(firstTurn!);
      await vi.waitFor(() => expect(harness.inputs).toHaveLength(2));
      expect(harness.inputs[1]!.cids).toEqual(["same-cid"]);
      expect(harness.inputs[1]!.text).toContain("later confirmed input");
      expect(harness.inputs[1]!.text).toContain("turn_number=2");
      expect(harness.acknowledgements).toEqual([1, 2]);
      harness.endTurn(harness.inputs[1]!);
    } finally {
      harness.finish();
      await running;
    }
  });
});
