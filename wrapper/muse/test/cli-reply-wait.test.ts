// issue #1835: a reply that arrives while a send_to_agent call waits for it is
// handed to that call without waiting for the end of the turn. Everything that
// is not "early" keeps its place and its classification time on the chain.
import "../../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { InterAgentTool, type Envelope, type ToolDescriptor } from "@kaoiro/agent-common";
import { ToolHost } from "@kaoiro/agent-common/dist/toolhost.js";
import type { ServerLink, ServerLinkOptions } from "@kaoiro/wrapper-core";
import { runMuseCli } from "../src/cli.js";
import { MuseHost } from "../src/host.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/muse.mjs", import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Acceptance = { kind: "accepted"; stamp: null } | { kind: "rejected"; reason: string };
const ACCEPTED: Acceptance = { kind: "accepted", stamp: null };
interface Entry { at: string; abs: number; label?: string; text?: string }

// Nothing below asserts how fast the machine is. A wait for an event gives up
// after WAIT, and a call that must be answered early gets a timeout_ms far above
// any real delay: a call answered late would return reply_pending instead.
const WAIT = 30_000;
const CALL_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT = 60_000;
const until = (check: () => void) => vi.waitFor(check, { timeout: WAIT });

afterEach(() => vi.restoreAllMocks());

/** A Muse wrapper on a fake link and the fixture agent. `after` runs once a send
 *  was answered and plays the peer; `accept` answers each send. */
async function startRig(opts: {
  accept?: (sent: Envelope) => Promise<Acceptance> | Acceptance;
  after?: (sent: Envelope) => void;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "muse-reply-wait-"));
  const promptsFile = join(root, "prompts.jsonl");
  const sendLog = join(root, "send.jsonl");
  const acks: { seq: number; at: number }[] = [];
  const notices: Envelope[] = [];
  const sends: Envelope[] = [];
  const states: Envelope[] = [];
  const classified: { seq: unknown; at: number }[] = [];
  let seq = 0;
  let options!: ServerLinkOptions;
  let host!: MuseHost;
  let tools: ToolDescriptor[] = [];
  const original = InterAgentTool.prototype.receiveInbound;
  vi.spyOn(InterAgentTool.prototype, "receiveInbound").mockImplementation(
    function (this: InterAgentTool, envelope: Envelope) {
      classified.push({ seq: (envelope as { delivery_seq?: unknown }).delivery_seq, at: Date.now() });
      return original.call(this, envelope);
    });
  const envelope = (from: string, payload: Record<string, unknown>): Envelope => ({
    version: "0", agent_id: from, persona: { id: "q", name: "Q", sprite_set: "q" },
    display_name: "Q", ts: new Date().toISOString(), type: "inter_agent_message",
    state: "tool_running", delivery_seq: ++seq,
    payload: { to: "muse-test", kind: "inform", body: "text",
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" }, ...payload },
    ext: {},
  } as unknown as Envelope);
  const lines = (file: string) => existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  const rig = {
    acks, notices, sends, states, classified, tools: () => tools,
    deliver: (e: Envelope) => options.onInterAgentMessage?.(e),
    peer: (p: { cid: string; turn: number; body?: string; from?: string; kind?: string }) =>
      envelope(p.from ?? "peer.agent", { conversation_id: p.cid, turn_number: p.turn,
        body: p.body ?? "text", kind: p.kind ?? "inform" }),
    reply: (sent: Envelope, turn?: number) => {
      const p = sent.payload as unknown as { conversation_id: string; turn_number: number };
      return envelope("peer.agent", { conversation_id: p.conversation_id,
        turn_number: turn ?? p.turn_number + 1, kind: "response", body: "I can see a.txt" });
    },
    closeNotice: (cid: string) => envelope("server", { conversation_id: cid, turn_number: 0,
      kind: "done", meta: { done: true, propose_next: "" } }),
    // A failure notice for a delivery this wait did not send: no wait takes it.
    failureNotice: (cid: string) => envelope("server", { conversation_id: cid, turn_number: 0,
      notice_type: "turn_failure", body: "peer turn failed", error: { code: "api_error",
        message: "peer failed", peer: "peer.agent",
        affected_deliveries: [{ peer_turn_number: 99, delivery_seq: 9 }] } }),
    start: (via: "instruction" | "peer", command: string) => via === "instruction"
      ? options.onInstruction?.(command)
      : rig.deliver(rig.peer({ cid: "boss-cid", turn: 1, from: "boss.agent", body: command, kind: "query" })),
    prompts: () => lines(promptsFile).map((l) => JSON.parse(l) as string),
    log: (at: string) => lines(sendLog).map((l) => JSON.parse(l) as Entry).filter((e) => e.at === at),
    turnEnd: async () => {
      await until(() => expect(rig.log("turn-end")).toHaveLength(1));
      return rig.log("turn-end")[0]!.abs;
    },
    classifiedBefore: (at: number) => classified.filter((c) => c.at < at).map((c) => c.seq),
    close: async () => {
      host?.close();
      await work.catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
  const work = runMuseCli({
    parseCliArgs: () => ({ configPath: "unused" }),
    loadConfig: () => ({ agent_id: "muse-test", server_url: "ws://localhost",
      persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P" }),
    loadWrapperBuildInfo: () => ({ revision: "unknown", dirty: false,
      built_at: "unknown", version: "unknown", channel: "dev" }),
    createServerLink: (_url, _id, o: ServerLinkOptions) => {
      options = o;
      queueMicrotask(() => o.onPersonaPrompt?.("persona"));
      return {
        workControlSupported: () => true,
        send: (e: Envelope) => {
          if (e.type === "inter_agent_message") notices.push(e);
          if (e.type === "state_change") states.push(e);
        },
        sendInterAgent: async (sent: Envelope) => {
          sends.push(sent);
          const answer = await (opts.accept?.(sent) ?? ACCEPTED);
          if (answer.kind === "accepted") queueMicrotask(() => opts.after?.(sent));
          return answer;
        },
        noticeAttributionMode: () => "pending",
        requestDirectory: async () => ({ agents: [], users: [] }),
        acknowledgeInterAgentDelivery: (n: number) => acks.push({ seq: n, at: Date.now() }),
        deliveryIncarnation: () => undefined,
        deliveryGeneration: () => undefined,
        close() {}, setSessionId() {}, reportDisconnectIntent: async () => {},
      } as unknown as ServerLink;
    },
    createHost: (o) => {
      tools = o.toolDescriptors ?? [];
      return new MuseHost({ ...o, cwd: root, executable: FIXTURE,
        env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"),
          KAOIRO_TEST_MUSE_PROMPTS_FILE: promptsFile, KAOIRO_TEST_SEND_LOG: sendLog } });
    },
    onHostCreated: (h) => { host = h; },
  });
  await until(() => expect(host?.state).toBe("waiting_input"));
  options.onInterAgentDeliveryStatus?.({ acked_seq: 0 } as never);
  return rig;
}

// The three conditions hold: the call returns the reply itself. A wait that ran
// to timeout_ms returns reply_pending, and the reply would be a second prompt.
it.each(["instruction", "peer"] as const)(
  "returns a reply that arrives while the call waits, in a turn started by %s", async (via) => {
    const rig = await startRig({ after: (sent) => { setTimeout(() => rig.deliver(rig.reply(sent)), 400); } });
    try {
      rig.start(via, `send-wait:1:${CALL_TIMEOUT_MS}:20000:0`);
      await rig.turnEnd();
      const [returned] = rig.log("tool-returned");
      expect(returned!.text).toContain('"reply"');
      expect(returned!.text).not.toContain("reply_pending");
      await sleep(300);
      expect(rig.prompts()).toHaveLength(1);
      expect(rig.acks.map((a) => a.seq)).toEqual(via === "peer" ? [1, 2] : [1]);
      await until(() => {
        const done = rig.states.findIndex(e => e.state === "done");
        expect(rig.states[done + 1]?.state).toBe("waiting_input");
        expect(rig.states[done + 1]?.ext.turn_origin)
          .toBe(via === "peer" ? "peer" : undefined);
      });
    } finally { await rig.close(); }
  }, TEST_TIMEOUT);

it("returns the reply of one conversation while another conversation's closing send is unaccepted", async () => {
  let releaseA!: () => void;
  const rig = await startRig({
    accept: (sent) => (sent.payload as { conversation_id: string }).conversation_id === "cid-a"
      ? new Promise<Acceptance>((resolve) => { releaseA = () => resolve(ACCEPTED); }) : ACCEPTED,
    after: (sent) => {
      if ((sent.payload as { conversation_id: string }).conversation_id !== "cid-b") return;
      setTimeout(() => rig.deliver(rig.peer({ cid: "cid-a", turn: 3 })), 100);
      setTimeout(() => rig.deliver(rig.reply(sent)), 250);
    },
  });
  try {
    rig.start("instruction", "two-sends:");
    await until(() => expect(rig.log("tool-returned").some((e) => e.label === "b")).toBe(true));
    const b = rig.log("tool-returned").find((e) => e.label === "b")!;
    expect(b.text).toContain('"reply"');
    expect(rig.log("tool-returned").some((e) => e.label === "a")).toBe(false);
    releaseA();
    await rig.turnEnd();
  } finally { await rig.close(); }
}, TEST_TIMEOUT);

// A condition does not hold: the envelope is not classified before the turn ends.
it.each([
  ["no wait is registered", "send-wait:0:0:20000:1500", 300],
  ["the wait already timed out", "send-wait:1:800:20000:1500", 1_200],
])("does not classify early when %s", async (_name, command, replyAt) => {
  const rig = await startRig({ after: (sent) => { setTimeout(() => rig.deliver(rig.reply(sent)), replyAt); } });
  try {
    rig.start("instruction", command);
    const end = await rig.turnEnd();
    expect(rig.classifiedBefore(end)).toEqual([]);
    await until(() => expect(rig.classified).toHaveLength(1));
  } finally { await rig.close(); }
}, TEST_TIMEOUT);

it("does not classify a message and a closing notice of one conversation early without a wait", async () => {
  const rig = await startRig();
  try {
    rig.start("instruction", "send-wait:0:0:20000:1500");
    await sleep(300);
    rig.deliver(rig.peer({ cid: "cid-n", turn: 1, body: "first" }));
    rig.deliver(rig.closeNotice("cid-n"));
    const end = await rig.turnEnd();
    expect(rig.classifiedBefore(end)).toEqual([]);
    await until(() => expect(rig.prompts().some((p) => p.includes("first"))).toBe(true));
  } finally { await rig.close(); }
}, TEST_TIMEOUT);

it("does not classify early while the send of the wait is not accepted, then a rejection follows", async () => {
  let reject!: () => void;
  const rig = await startRig({
    accept: () => new Promise<Acceptance>((resolve) => {
      reject = () => resolve({ kind: "rejected", reason: "unknown_agent" });
    }),
  });
  try {
    rig.start("instruction", `send-wait:1:${CALL_TIMEOUT_MS}:20000:200:cid-r`);
    await until(() => expect(rig.sends).toHaveLength(1));
    rig.deliver(rig.peer({ cid: "cid-r", turn: 2 }));
    await sleep(300);
    reject();
    const end = await rig.turnEnd();
    expect(rig.classifiedBefore(end)).toEqual([]);
    await until(() => expect(rig.classified).toHaveLength(1));
  } finally { await rig.close(); }
}, TEST_TIMEOUT);

// A reply consumed ahead of an earlier unclassified message would make that message stale.
it("does not classify a reply ahead of an earlier message of its conversation", async () => {
  const rig = await startRig({
    // The earlier message is delivered before the send is accepted, the reply after.
    accept: () => {
      rig.deliver(rig.peer({ cid: "cid-m", turn: 5, body: "earlier message" }));
      return ACCEPTED;
    },
    after: (sent) => { setTimeout(() => rig.deliver(rig.reply(sent, 6)), 200); },
  });
  try {
    rig.start("instruction", "send-wait:1:1500:20000:300:cid-m");
    const end = await rig.turnEnd();
    expect(rig.classifiedBefore(end)).toEqual([]);
    await until(() => expect(rig.prompts().some((p) => p.includes("earlier message"))).toBe(true));
    expect(JSON.stringify(rig.notices)).not.toContain("stale_turn");
  } finally { await rig.close(); }
}, TEST_TIMEOUT);

it("hands over once an early envelope that no wait takes, and the reply that follows it", async () => {
  const rig = await startRig({
    after: (sent) => {
      const cid = (sent.payload as { conversation_id: string }).conversation_id;
      setTimeout(() => rig.deliver(rig.failureNotice(cid)), 150);
      setTimeout(() => rig.deliver(rig.reply(sent)), 300);
    },
  });
  try {
    rig.start("instruction", `send-wait:1:${CALL_TIMEOUT_MS}:20000:300`);
    await rig.turnEnd();
    expect(rig.log("tool-returned")[0]!.text).toContain('"reply"');
    await until(() => expect(rig.prompts().filter((p) => p.includes("peer failed"))).toHaveLength(1));
    await sleep(300);
    expect(rig.prompts().filter((p) => p.includes("peer failed"))).toHaveLength(1);
    expect(rig.prompts().some((p) => p.includes("I can see"))).toBe(false);
    expect(JSON.stringify(rig.notices)).not.toContain("stale_turn");
  } finally { await rig.close(); }
}, TEST_TIMEOUT);

// No turn runs, so the message is classified before the send is answered. A
// closing notice closes the conversation: it is only acknowledged.
it.each([["peer", 1], ["server", 0]] as const)(
  "queues what the wait took from the %s %i time(s) when the send is rejected", async (from, times) => {
    let reject!: () => void;
    const rig = await startRig({ accept: () => new Promise<Acceptance>((resolve) => {
      reject = () => resolve({ kind: "rejected", reason: "unknown_agent" });
    }) });
    try {
      const waiting = rig.tools().find((tool) => tool.name === "send_to_agent")!.handler({
        to: "peer.agent", kind: "query", body: "ask", conversation_id: "cid-t", wait_for_response: true });
      await until(() => expect(rig.sends).toHaveLength(1));
      rig.deliver(from === "peer" ? rig.peer({ cid: "cid-t", turn: 2 }) : rig.closeNotice("cid-t"));
      await until(() => expect(rig.classified).toHaveLength(1));
      await sleep(50);
      expect(rig.acks).toEqual([]);
      reject();
      await waiting;
      await until(() => expect(rig.acks.map((a) => a.seq)).toEqual([1]));
      await sleep(300);
      expect(rig.prompts()).toHaveLength(times);
    } finally { await rig.close(); }
  }, TEST_TIMEOUT);

// The boundary of issue #1838: the answer is written before the wrapper can see
// the cut, so the reply counts as handed over.
it("acknowledges a consumed reply once and never injects it when the cut is not visible yet", async () => {
  const rig = await startRig();
  const toolHost = await ToolHost.listen(rig.tools());
  const entry = toolHost.mcpServer();
  const cut = new AbortController();
  try {
    const call = fetch(entry.url, { method: "POST", signal: cut.signal, headers: {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...Object.fromEntries(entry.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_to_agent",
      arguments: { to: "peer.agent", kind: "query", body: "ask", conversation_id: "cid-h",
        wait_for_response: true, timeout_ms: CALL_TIMEOUT_MS } } }) }).catch(() => {});
    await until(() => expect(rig.sends).toHaveLength(1));
    await sleep(100);
    rig.deliver(rig.reply(rig.sends[0]!));
    cut.abort();
    await call;
    await until(() => expect(rig.acks.map((a) => a.seq)).toEqual([1]));
    await sleep(400);
    expect(rig.acks).toHaveLength(1);
    expect(rig.prompts()).toHaveLength(0);
  } finally { toolHost.close(); await rig.close(); }
}, TEST_TIMEOUT);
