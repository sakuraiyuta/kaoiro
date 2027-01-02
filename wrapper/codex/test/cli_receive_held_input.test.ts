import "../../../scripts/test/fixtures/test-isolation.mjs";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { expect, it, vi } from "vitest";
import { handoffToolResult, type Envelope, type InterAgentMessagePayload, type WrapperConfig } from "@kaoiro/agent-common";
import { runCodexCli } from "../src/cli.js";
import { CodexHost, type CodexHostOptions } from "../src/host.js";
import { AppServerSession } from "../src/app_server_session.js";
import type { RpcObject } from "../src/app_server_rpc.js";

// issue #971: a Codex turn that takes held input owns the reply obligation
// of the conversation it took, through receive_held_input or a stale
// recovery, even when that input sat in a dispatched host batch.

const config: WrapperConfig = {
  agent_id: "self", persona: { id: "fixture", name: "Fixture", sprite_set: "fixture" },
  display_name: "Fixture", server_url: "ws://unused", model: "gpt-5.6-sol", effort: "low",
  codex_auth_mode: "chatgpt", codex_chatgpt_plan: "plus",
};

function inbound(peer: string, cid: string, turn: number, seq: number): Envelope {
  return { version: "0", agent_id: peer, persona: config.persona, display_name: peer,
    ts: "2026-12-12T00:00:00Z", type: "inter_agent_message", state: "thinking", ext: {}, delivery_seq: seq,
    payload: { to: "self", conversation_id: cid, turn_number: turn, kind: "request", body: `BODY-${cid}-${turn}`,
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" }, notice_attribution: "v1", new_conversation: false,
      delivery_authority: { requested: "normal", granted: "normal" },
    } satisfies InterAgentMessagePayload } as Envelope;
}

async function compose(staleFor?: { cid: string; expected: number }) {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdout = new PassThrough(), stderr = new PassThrough(), requests: RpcObject[] = [];
  let turn = 0;
  const notify = (message: unknown) => stdout.write(JSON.stringify(message) + "\n");
  const stdin = new Writable({ write(chunk, _encoding, callback) {
    const request = JSON.parse(String(chunk)) as RpcObject;
    requests.push(request);
    const reply = (result: unknown) => notify({ id: request.id, result });
    switch (request.method) {
      case "initialize": reply({ userAgent: "fixture/0.159.3" }); break;
      case "thread/start": reply({ thread: { id: "thread" }, model: config.model, reasoningEffort: "low" }); break;
      case "config/read": reply({ config: { model_reasoning_effort: "low", mcp_servers: { kaoiro: { enabled: true }, kaoiro__ask: { enabled: true } } } }); break;
      case "account/rateLimits/read": notify({ id: request.id, error: { code: -32600, message: "fixture has no account" } }); break;
      case "turn/start":
        turn += 1; reply({ turn: { id: `turn-${turn}` } });
        notify({ method: "turn/started", params: { threadId: "thread", turn: { id: `turn-${turn}` } } }); break;
      case "turn/interrupt":
        reply({}); notify({ method: "turn/completed", params: { threadId: "thread", turn: { id: `turn-${turn}`, status: "interrupted" } } }); break;
    }
    callback();
  } });
  Object.assign(child, { stdin, stdout, stderr, exitCode: null, signalCode: null });
  const exit = () => {
    if (child.exitCode !== null) return;
    Object.assign(child, { exitCode: 0 }); child.emit("exit", 0, null);
    stdout.end(); stderr.end(); queueMicrotask(() => child.emit("close", 0, null));
  };
  stdin.on("finish", exit); child.kill = vi.fn(() => { exit(); return true; });
  let callbacks!: Record<string, any>, host!: CodexHost, options!: CodexHostOptions;
  const sent: Envelope[] = [];
  const link = { close: () => {}, send: () => {}, currentSessionId: () => null, setSessionId: () => {},
    permissionSyncPending: () => false,
    deliveryModes: () => ({ version: "v1", early: "steer", yield: "none", stage_reports: true }),
    noticeAttributionMode: () => "v1", deliveryIncarnation: () => "inc", deliveryGeneration: () => "gen",
    reportDeliveryStage: () => {}, acknowledgeInterAgentDelivery: () => {},
    sendInterAgent: async (envelope: Envelope) => {
      sent.push(envelope);
      const payload = envelope.payload as unknown as InterAgentMessagePayload;
      if (staleFor && payload.conversation_id === staleFor.cid && payload.notice_type === undefined &&
          payload.in_reply_to !== staleFor.expected) {
        return { kind: "rejected", reason: "stale_reply_basis",
          details: { conversation_id: staleFor.cid, expected_peer_turn: staleFor.expected, supplied_basis: payload.in_reply_to } };
      }
      return { kind: "accepted", stamp: null };
    },
  };
  const scratch = mkdtempSync(join(tmpdir(), "kaoiro971-codex-held-"));
  vi.stubEnv("HOME", scratch);
  vi.stubEnv("CODEX_HOME", join(scratch, "codex"));
  const beforeSignals = process.listeners("SIGINT");
  const running = runCodexCli({ parseCliArgs: () => ({ configPath: "fixture" }), loadConfig: () => ({ ...config }),
    prepareStartup: async () => {},
    createServerLink: (_url, _id, incoming) => {
      incoming.deliveryPolicy?.acceptJoin({}, incoming.deliveryPolicy.beginJoin());
      callbacks = incoming as unknown as Record<string, any>;
      queueMicrotask(() => incoming.onPersonaPrompt?.("PERSONA")); return link as never;
    },
    createHost: (loaded, incoming) => {
      options = incoming;
      host = new CodexHost(loaded, { ...incoming,
        appServerSessionFactory: sessionOptions => AppServerSession.create({ ...sessionOptions,
          transport: { spawnChild: () => child, shutdownTimeoutMs: 100 } }),
      }); return host;
    },
  });
  await vi.waitFor(() => expect(host).toBeDefined());
  callbacks.onReplyBasisMode("v1"); callbacks.onInterAgentDeliveryStatus({ acked_seq: 0 });
  const byMethod = (method: string) => requests.filter(request => request.method === method);
  const tool = (name: string) => options.toolDescriptors!.find(descriptor => descriptor.name === name)!;
  const failures = (cid: string) => sent.filter(envelope =>
    (envelope.payload as unknown as InterAgentMessagePayload).notice_type === "turn_failure" && envelope.payload.conversation_id === cid);
  const close = async () => {
    host?.close(); await running;
    for (const listener of process.listeners("SIGINT")) if (!beforeSignals.includes(listener)) process.removeListener("SIGINT", listener);
    vi.unstubAllEnvs(); rmSync(scratch, { recursive: true, force: true });
  };
  return { callbacks, host: () => host, byMethod, tool, notify, sent, failures, close };
}

/** The live turn holds peer A's root; peer B's input waits in a dispatched
 *  host batch whose token owns B's pending-reply record. */
async function liveTurnWithQueuedBatch(f: Awaited<ReturnType<typeof compose>>) {
  await f.callbacks.onInterAgentMessage(inbound("peer-a", "R", 1, 60));
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(1));
  const owner = f.host().activeInterAgentTurnToken();
  expect(owner).not.toBeNull();
  await f.callbacks.onInterAgentMessage(inbound("peer-b", "X", 4, 61));
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(1));
  return owner!;
}

it("ends a turn that took a dispatched batch with that conversation's turn failure", async () => {
  const f = await compose();
  try {
    const owner = await liveTurnWithQueuedBatch(f);
    const result = await f.tool("receive_held_input").handler({}, { origin: { token: owner } });
    const body = JSON.parse(result.content[0]!.text);
    expect(body.messages.map((m: any) => [m.from, m.conversation_id, m.reply_authorization?.in_reply_to]))
      .toEqual([["peer-b", "X", 4]]);
    expect(handoffToolResult(result, () => {})).toBe(true);
    f.notify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn-1", status: "failed" } } });
    await vi.waitFor(() => expect(f.failures("X")).toHaveLength(1));
    expect(f.failures("X")[0]!.payload).toMatchObject({ to: "peer-b", conversation_id: "X" });
    expect(f.failures("R")).toHaveLength(1);
    // The emptied batch starts no root of its own.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.byMethod("turn/start")).toHaveLength(1);
    expect(f.failures("X")).toHaveLength(1);
  } finally { await f.close(); }
}, 15_000);

it("ends a turn whose stale recovery took a dispatched batch with that conversation's turn failure", async () => {
  const f = await compose({ cid: "X", expected: 4 });
  try {
    const owner = await liveTurnWithQueuedBatch(f);
    const result = await f.tool("send_to_agent").handler({ to: "peer-b", conversation_id: "X", kind: "response", body: "ANSWER" },
      { origin: { token: owner } });
    const recovery = JSON.parse(result.content[0]!.text);
    expect(recovery.error).toBe("stale_reply_basis");
    expect(recovery.recovery.map((e: Envelope) => e.payload.conversation_id)).toEqual(["X"]);
    expect(handoffToolResult(result, () => {})).toBe(true);
    f.notify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn-1", status: "failed" } } });
    await vi.waitFor(() => expect(f.failures("X")).toHaveLength(1));
    expect(f.failures("X")[0]!.payload).toMatchObject({ to: "peer-b", conversation_id: "X" });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.byMethod("turn/start")).toHaveLength(1);
  } finally { await f.close(); }
}, 15_000);
