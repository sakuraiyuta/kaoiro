import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import type { ServerLink, ServerLinkOptions } from "@kaoiro/wrapper-core";
import { handoffToolResult } from "@kaoiro/agent-common";
import type { Envelope, ToolDescriptor, WrapperConfig } from "@kaoiro/agent-common";
import type { GrokHostOptions } from "../src/host.js";
import { runGrokCli } from "../src/cli.js";

const config: WrapperConfig = {
  agent_id: "test.grok",
  server_url: "ws://127.0.0.1:1/agent",
  persona: { id: "default", name: "Default", sprite_set: "default" },
  display_name: "Default",
};
const buildInfo = {
  revision: "unknown", dirty: false, built_at: "unknown", version: "unknown", channel: "dev" as const,
};

function message(
  sender: string, seq: number, cid: string, body: string, turn = 1,
): Envelope {
  return {
    version: "0",
    agent_id: sender,
    persona: { id: sender, name: sender, sprite_set: sender },
    display_name: sender,
    ts: "2026-12-07T00:00:00Z",
    type: "inter_agent_message",
    state: "idle",
    delivery_seq: seq,
    payload: {
      to: config.agent_id,
      conversation_id: cid,
      turn_number: sender === "server" ? 0 : turn,
      kind: "request",
      body,
      meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" },
    },
    ext: {},
  } as unknown as Envelope;
}

interface Queued {
  token: string;
  text: string;
  cids: string[];
  resolve: () => void;
  reject: (error: Error) => void;
}

/** A host that queues turns and runs them only when the test says so. */
function scripted() {
  let options!: GrokHostOptions;
  let link!: ServerLinkOptions;
  const queue: Queued[] = [];
  const prompts: { token: string; text: string; cids: string[] }[] = [];
  const notices: { cid: string; afterClose: boolean }[] = [];
  const acks: number[] = [];
  const events: string[] = [];
  const outbound: Envelope[] = [];
  let active: Queued | null = null;
  let operatorTurns = 0;
  let closing = false;
  let linkClosed = false;
  let hold: ((token: string) => Promise<never> | undefined) | undefined;
  let acceptance: Promise<unknown> = Promise.resolve({ kind: "accepted", stamp: null });
  let startHost!: () => void;
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => { startHost = resolve; });
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const host = {
    state: "waiting_input",
    statusExtSnapshot: () => ({}),
    statusSnapshot: () => ({}),
    activeInterAgentTurnToken: () => active?.token ?? null,
    renameDisplayName: () => {},
    applyPermissionSync: () => {},
    setPermission: async () => {},
    run: async () => { startHost(); await finished; },
    send: (text: string, _parts?: unknown, cids: readonly string[] = [],
      token = `operator-${++operatorTurns}`) => {
      if (closing) {
        events.push(`send-after-close ${token}`);
        return hold?.(token) ?? Promise.reject(new Error("grok host is closed"));
      }
      return new Promise<void>((resolve, reject) =>
        queue.push({ token, text, cids: [...cids], resolve, reject }));
    },
    close: () => {
      if (closing) return;
      closing = true;
      if (active) {
        const turn = active;
        active = null;
        options.onTurnEnd?.({ turnToken: turn.token, conversationIds: turn.cids,
          error: { detail: "grok host closed" } });
        turn.reject(new Error("grok host is closed"));
      }
      for (const turn of queue.splice(0)) {
        options.onTurnEnd?.({ turnToken: turn.token, conversationIds: turn.cids,
          error: { detail: "grok host closed" } });
        turn.reject(new Error("grok host is closed"));
      }
      finish();
    },
    closed: finished,
  };
  const serverLink = {
    send: (e: Envelope) => {
      if (e.type === "inter_agent_message")
        notices.push({ cid: String(e.payload.conversation_id), afterClose: linkClosed });
    },
    setSessionId: () => {},
    close: () => { linkClosed = true; events.push("link.close"); },
    deliveryIncarnation: () => "fixture-incarnation",
    deliveryGeneration: () => "fixture-generation",
    acknowledgeInterAgentDelivery: (seq: number) => acks.push(seq),
    noticeAttributionMode: () => "legacy",
    reportDisconnectIntent: async () => { events.push("intent"); },
    requestDirectory: async () => ({ agents: [], users: [] }),
    sendInterAgent: async (e: Envelope) => {
      outbound.push(e);
      return acceptance;
    },
  } as unknown as ServerLink;
  const work = runGrokCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => ({ ...config }),
    loadWrapperBuildInfo: () => buildInfo,
    createServerLink: (_url, _id, o) => {
      link = o;
      queueMicrotask(() => {
        o.onPersonaPrompt?.("PERSONA");
        o.onNoticeAttributionMode?.("legacy");
        o.onInterAgentDeliveryStatus?.({ issued_seq: 0, acked_seq: 0 });
      });
      return serverLink;
    },
    createHost: (o) => { options = o; return host as never; },
  });
  return {
    work, ready, queue, prompts, notices, acks, events, outbound,
    get options() { return options; },
    get link() { return link; },
    close: () => host.close(),
    answerSends: (value: Promise<unknown>) => { acceptance = value; },
    holdAfterClose: (fn: (token: string) => Promise<never> | undefined) => { hold = fn; },
    /** Takes the head turn the way GrokHost does: prepareInput, then start. */
    startNext: () => {
      const turn = queue.shift()!;
      const prepared = options.prepareInput?.(turn.token);
      if (prepared === null) { turn.resolve(); return null; }
      if (prepared !== undefined) {
        turn.text = prepared.text;
        turn.cids = [...prepared.conversationIds];
      }
      active = turn;
      prompts.push({ token: turn.token, text: turn.text, cids: turn.cids });
      options.onTurnStart?.({ turnToken: turn.token });
      return turn;
    },
    endActive: (error?: { detail: string }) => {
      const turn = active!;
      active = null;
      options.onTurnEnd?.({ turnToken: turn.token, conversationIds: turn.cids,
        ...(error ? { error } : {}) });
      if (error) turn.reject(new Error(error.detail));
      else turn.resolve();
    },
    tool: (name: string) =>
      (options.toolDescriptors as ToolDescriptor[]).find((tool) => tool.name === name)!,
  };
}

const count = (notices: { cid: string }[], cid: string) =>
  notices.filter((notice) => notice.cid === cid).length;

describe("Grok inter-agent batching (runGrokCli)", () => {
  it("batches a server burst queued behind a turn, drops a closed item and acks only at start", async () => {
    const h = scripted();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await h.ready;
      h.link.onInstruction?.("operator turn");
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      h.startNext();
      for (let i = 1; i <= 12; i += 1) {
        const notice = message("server", i, `server-${i}`, `notice ${i}`);
        if (i === 7)
          (notice.payload as { error?: unknown }).error = { code: "delivery_lost", message: "notice 7 lost" };
        h.link.onInterAgentMessage?.(notice);
      }
      const closure = message("server", 13, "server-5", "conversation closed: done");
      closure.payload.kind = "done";
      (closure.payload as { meta: unknown }).meta = { done: true, propose_next: "" };
      h.link.onInterAgentMessage?.(closure);
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Queued behind the operator turn: nothing is acked yet.
      expect(h.acks).toEqual([]);
      h.endActive();
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      expect(h.acks).toEqual([]);
      const turn = h.startNext()!;
      const order = [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12];
      expect(turn.cids).toEqual(order.map((i) => `server-${i}`));
      const positions = order.map((i) => turn.text.indexOf(`conversation_id="server-${i}"`));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      expect(turn.text).toContain("notice 7 lost");
      await vi.waitFor(() => expect(Math.max(...h.acks)).toBe(13));
      h.endActive({ detail: "grok turn failed" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.notices).toEqual([]);
    } finally {
      h.close();
      await h.work;
      stderr.mockRestore();
    }
  });

  it("keeps arrival order across senders: P1, Q1, P2", async () => {
    const h = scripted();
    try {
      await h.ready;
      h.link.onInstruction?.("operator turn");
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      h.startNext();
      h.link.onInterAgentMessage?.(message("p", 1, "a", "P1"));
      h.link.onInterAgentMessage?.(message("q", 2, "b", "Q1"));
      h.link.onInterAgentMessage?.(message("p", 3, "c", "P2"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.acks).toEqual([]);
      h.endActive();
      const watermarks: number[] = [];
      const bodies: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        await vi.waitFor(() => expect(h.queue.length).toBeGreaterThan(0));
        const turn = h.startNext()!;
        bodies.push(turn.cids.join(","));
        await vi.waitFor(() => expect(h.acks.length).toBeGreaterThan(0));
        await vi.waitFor(() => expect(Math.max(...h.acks)).toBe(i + 1));
        watermarks.push(Math.max(...h.acks));
        h.endActive();
      }
      expect(bodies).toEqual(["a", "b", "c"]);
      expect(watermarks).toEqual([1, 2, 3]);
    } finally {
      h.close();
      await h.work;
    }
  });

  it("resolves only the replied conversation of a mixed batch when the turn fails", async () => {
    const h = scripted();
    try {
      await h.ready;
      h.link.onInstruction?.("operator turn");
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      h.startNext();
      h.link.onInterAgentMessage?.(message("p", 1, "A", "on A"));
      h.link.onInterAgentMessage?.(message("p", 2, "B", "on B"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      h.endActive();
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      const turn = h.startNext()!;
      expect(turn.cids).toEqual(["A", "B"]);
      await h.tool("send_to_agent").handler({
        to: "p", conversation_id: "A", kind: "response", body: "reply on A",
      });
      h.endActive({ detail: "grok turn failed" });
      await vi.waitFor(() => expect(h.notices).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.notices.map((notice) => notice.cid)).toEqual(["B"]);
    } finally {
      h.close();
      await h.work;
    }
  });

  it("classifies a reply during an operator turn, so a waiting send_to_agent gets it", async () => {
    const h = scripted();
    try {
      await h.ready;
      h.link.onInstruction?.("operator turn");
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      h.startNext();
      const waiting = h.tool("send_to_agent").handler({
        to: "p", kind: "request", body: "question", wait_for_response: true,
        timeout_ms: 3_000,
      });
      await vi.waitFor(() => expect(h.outbound).toHaveLength(1));
      const sent = h.outbound[0]!.payload;
      h.link.onInterAgentMessage?.(message("p", 1, String(sent.conversation_id),
        "the answer", Number(sent.turn_number) + 1));
      const result = await waiting;
      expect(JSON.stringify(result.content)).toContain("the answer");
      expect(h.acks).toEqual([]);
      handoffToolResult(result, () => {});
      expect(h.acks).toEqual([1]);
      // The instruction chain still waits: a second instruction reaches the
      // host only after the running turn ends.
      h.link.onInstruction?.("second instruction");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.queue).toHaveLength(0);
      h.endActive();
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      expect(h.queue[0]!.text).toBe("second instruction");
    } finally {
      h.close();
      await h.work;
    }
  });

  it.each([
    ["peer", ["taken by the wait", "sent later"]],
    ["server", ["sent later"]],
  ])("queues what the wait took from %s once when the send is rejected", async (from, bodies) => {
    const h = scripted();
    let reject!: (value: unknown) => void;
    h.answerSends(new Promise((resolve) => { reject = resolve; }));
    try {
      await h.ready;
      h.link.onInstruction?.("operator turn");
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      h.startNext();
      const waiting = h.tool("send_to_agent").handler({ to: "peer", kind: "request",
        body: "question", conversation_id: "c", wait_for_response: true });
      await vi.waitFor(() => expect(h.outbound).toHaveLength(1));
      const first = message(from, 1, "c", "taken by the wait", 2);
      // From the server this closes the conversation, and closed input is not injected.
      if (from === "server") first.payload.meta = { done: true, propose_next: "" };
      h.link.onInterAgentMessage?.(first);
      await new Promise((resolve) => setTimeout(resolve, 20));
      reject({ kind: "rejected", reason: "delivery_backlog" });
      expect(JSON.stringify(await waiting)).toContain("delivery_backlog");
      expect(h.acks).toEqual([]);
      h.link.onInterAgentMessage?.(message("peer", 2, "d", "sent later"));
      h.endActive();
      while (h.acks.at(-1) !== 2) {
        await vi.waitFor(() => expect(h.queue.length).toBeGreaterThan(0));
        if (h.startNext()) h.endActive();
      }
      expect(h.prompts.map((prompt) => prompt.text).join().match(/taken by the wait|sent later/g))
        .toEqual(bodies);
    } finally {
      h.close();
      await h.work;
    }
  });

  it("hands queued batches to the closed host's rejection path: one notice per peer conversation per batch", async () => {
    const h = scripted();
    await h.ready;
    // Positive controls on the same fakes: a peer turn starts and is acked,
    // and a failed peer turn yields exactly one notice.
    h.link.onInterAgentMessage?.(message("r", 1, "R", "control"));
    await vi.waitFor(() => expect(h.queue).toHaveLength(1));
    h.startNext();
    await vi.waitFor(() => expect(h.acks).toEqual([1]));
    h.endActive({ detail: "grok turn failed" });
    await vi.waitFor(() => expect(count(h.notices, "R")).toBe(1));

    h.link.onInstruction?.("operator turn");
    await vi.waitFor(() => expect(h.queue).toHaveLength(1));
    h.startNext();
    const promptsBeforeClose = h.prompts.length;
    h.link.onInterAgentMessage?.(message("p", 2, "X", "P1", 1));
    h.link.onInterAgentMessage?.(message("q", 3, "Z", "Q1"));
    h.link.onInterAgentMessage?.(message("p", 4, "X", "P2", 2));
    h.link.onInterAgentMessage?.(message("p", 5, "X", "P3", 3));
    h.link.onInterAgentMessage?.(message("p", 6, "Y", "P4"));
    h.link.onInterAgentMessage?.(message("server", 7, "S", "S1"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.close();
    h.link.onInterAgentMessage?.(message("p", 8, "W", "P5"));
    await h.work;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(count(h.notices, "X")).toBe(2);
    expect(count(h.notices, "Y")).toBe(1);
    expect(count(h.notices, "Z")).toBe(1);
    expect(count(h.notices, "W")).toBe(1);
    expect(count(h.notices, "S")).toBe(0);
    expect(h.acks).toEqual([1]);
    expect(h.prompts).toHaveLength(promptsBeforeClose);
  });

  it("resolves a batch rejected after the link closed once, without an ack (bounded, no delivery claim)", async () => {
    const h = scripted();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let heldToken: string | undefined;
    let sendsAfterClose = 0;
    h.holdAfterClose((token) => {
      if (++sendsAfterClose !== 3) return undefined;
      heldToken = token;
      return gate.then(() => { throw new Error("grok host is closed"); });
    });
    await h.ready;
    h.link.onInstruction?.("operator turn");
    await vi.waitFor(() => expect(h.queue).toHaveLength(1));
    h.startNext();
    h.link.onInterAgentMessage?.(message("p", 1, "X", "P1", 1));
    h.link.onInterAgentMessage?.(message("q", 2, "Z", "Q1"));
    h.link.onInterAgentMessage?.(message("p", 3, "X", "P2", 2));
    h.link.onInterAgentMessage?.(message("p", 4, "Y", "P3"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.close();
    await h.work;
    expect(h.events).toContain("link.close");
    // The second batch reaches the closed host only after the link closed.
    await vi.waitFor(() => expect(heldToken).toBeDefined());
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Each batch is resolved locally once: [P1] for X, [Q1] for Z, then
    // the held [P2, P3] for X and Y, whose notices are recorded after close.
    expect(count(h.notices, "Z")).toBe(1);
    expect(count(h.notices, "X")).toBe(2);
    expect(count(h.notices, "Y")).toBe(1);
    expect(h.notices.filter((n) => n.cid === "Y").every((n) => n.afterClose)).toBe(true);
    expect(h.acks).toEqual([]);
  });

  it("keeps peer messages, instructions and work notices in arrival order across a running turn", async () => {
    const h = scripted();
    try {
      await h.ready;
      h.link.onInterAgentMessage?.(message("p", 1, "A", "P1"));
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      h.startNext();
      h.link.onInterAgentMessage?.(message("p", 2, "B", "P2"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      h.link.onInstruction?.("operator instruction");
      h.link.onWorkNotice?.({ work_id: "wrk_x" } as never);
      h.link.onInterAgentMessage?.(message("p", 3, "C", "P3"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.queue).toHaveLength(0);
      const order: string[] = [];
      h.endActive();
      for (let i = 0; i < 4; i += 1) {
        await vi.waitFor(() => expect(h.queue).toHaveLength(1));
        const turn = h.startNext()!;
        order.push(turn.cids.length > 0 ? turn.cids.join(",")
          : turn.text.startsWith("Work notice:") ? "work notice" : turn.text);
        h.endActive();
      }
      expect(order).toEqual(["B", "operator instruction", "work notice", "C"]);
    } finally {
      h.close();
      await h.work;
    }
  });

  it("releases a conversation closed before the input boundary, so a failed turn notifies only the rest", async () => {
    const h = scripted();
    try {
      await h.ready;
      h.link.onInstruction?.("operator turn");
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      h.startNext();
      h.link.onInterAgentMessage?.(message("p", 1, "A", "on A"));
      h.link.onInterAgentMessage?.(message("p", 2, "B", "on B"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      h.endActive();
      await vi.waitFor(() => expect(h.queue).toHaveLength(1));
      // The server closes A while the batch waits for its input boundary.
      const closure = message("server", 3, "A", "conversation closed");
      closure.payload.kind = "done";
      (closure.payload as { meta: unknown }).meta = { done: true, propose_next: "" };
      h.link.onInterAgentMessage?.(closure);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const turn = h.startNext()!;
      expect(turn.cids).toEqual(["B"]);
      h.endActive({ detail: "grok turn failed" });
      await vi.waitFor(() => expect(h.notices).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.notices.map((notice) => notice.cid)).toEqual(["B"]);
    } finally {
      h.close();
      await h.work;
    }
  });
});
