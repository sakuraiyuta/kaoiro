import "../../../scripts/test/fixtures/test-isolation.mjs";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import type { Envelope } from "@kaoiro/agent-common";
import { ServerLink } from "@kaoiro/wrapper-core";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { runAntigravityCli } from "../src/cli.js";
import { createTestHost, type TestHost } from "./acp_fake.js";

type Socket = ReturnType<NonNullable<ConstructorParameters<typeof ServerLink>[3]>>;
type Message = { event: string; payload: { status?: string; response?: { reason?: string } } };
type DecodingSocket = Socket & { defaultDecoder: (raw: unknown, cb: (msg: Message) => void) => void };
const { Socket: PhoenixSocket } = createRequire(new URL("../../core/package.json", import.meta.url))("phoenix") as {
  Socket: new (url: string, options: unknown) => DecodingSocket;
};

it("hands a queued input back on stale rejection with a usable ticket", async () => {
  const wire = await phoenixLoopback(() => ({ inter_agent_reply_basis: "v1" }),
    () => ({ ingress_stamp: [1, 0] }),
    (event, payload) => event === "envelope" &&
      (payload.payload as { body?: string })?.body === "old" ? {
        reason: "stale_reply_basis", conversation_id: "cid",
        expected_peer_turn: 3, supplied_basis: 1,
      } : undefined);
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
  let test: TestHost | undefined;
  let release!: () => void;
  let received!: () => void;
  const receivedLater = new Promise<void>(resolve => { received = resolve; });
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => config,
    probeSshAgentIdentities: async () => "unknown",
    createServerLink: (url, id, options) => {
      let socket: DecodingSocket;
      const handle = options.onInterAgentMessage;
      return new ServerLink(url, id, { ...options, onInterAgentMessage: envelope => {
        const done = handle?.(envelope);
        if (envelope.payload.turn_number === 3) void Promise.resolve(done).then(received);
      } }, (target, socketOptions) => {
        socket = new PhoenixSocket(target, { ...socketOptions,
          decode: (raw: unknown, callback: (msg: Message) => void) => {
            socket.defaultDecoder(raw, msg => {
              if (msg.event === "phx_reply" && msg.payload.status === "error" &&
                  msg.payload.response?.reason === "stale_reply_basis") {
                release = () => callback(msg);
              } else callback(msg);
            });
          },
        });
        return socket;
      });
    },
    createHost: (cfg, options) => { test = createTestHost(cfg, options); return test.host; },
  });
  void run.catch(() => {});
  const sent = () => wire.received.filter(x =>
    x.event === "envelope" && x.payload.type === "inter_agent_message");
  const inbound = (turn: number): Envelope => ({
    version: "0", agent_id: "peer", persona, display_name: "Peer",
    ts: "2026-12-14T00:00:00Z", type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: "cid", turn_number: turn,
      kind: "request", body: `input ${turn}`,
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" } },
    ext: {},
  } as Envelope);
  try {
    await vi.waitFor(() => expect(wire.joins).toBe(1));
    wire.push("persona_prompt", { version: "0", prompt: "persona" });
    await vi.waitFor(() => expect(test).toBeDefined());
    wire.push("envelope", inbound(1) as unknown as Record<string, unknown>);
    await vi.waitFor(() => expect(test!.agy()?.promptOpen).toBe(true));
    const agy = test!.agy();
    const pending = agy.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "response", body: "old",
    });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    wire.push("envelope", inbound(3) as unknown as Record<string, unknown>);
    await receivedLater;
    release();
    const result = JSON.parse((await pending).body).result;
    const recovery = JSON.parse(result.content[0].text);
    expect(recovery.recovery).toHaveLength(1);
    expect(recovery.recovery[0].payload.turn_number).toBe(3);
    expect(recovery.reply_authorization.in_reply_to).toBe(3);
    await agy.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "response", body: "recovered",
      ...recovery.reply_authorization,
    });
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    expect((sent()[1]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(3);
  } finally {
    release?.();
    for (const agy of test?.agys ?? []) agy.exit(0);
    await test?.host.close();
    await run;
    await wire.close();
  }
}, 20000);
