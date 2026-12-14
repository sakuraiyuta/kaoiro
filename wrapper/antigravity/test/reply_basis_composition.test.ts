import "../../../scripts/test/fixtures/test-isolation.mjs";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import type { Envelope } from "@kaoiro/agent-common";
import { ToolHost } from "@kaoiro/agent-common/dist/toolhost.js";
import { ServerLink } from "@kaoiro/wrapper-core";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { runAntigravityCli } from "../src/cli.js";
import { createTestHost, type TestHost } from "./acp_fake.js";

type PhoenixSocket = ReturnType<NonNullable<ConstructorParameters<typeof ServerLink>[3]>>;
type Decoded = { event: string; payload: { status?: string; response?: { reason?: string } } };
type DecodingSocket = PhoenixSocket & { defaultDecoder: (raw: unknown, cb: (msg: Decoded) => void) => void };
const { Socket } = createRequire(new URL("../../core/package.json", import.meta.url))("phoenix") as {
  Socket: new (url: string, options: unknown) => DecodingSocket;
};

it("binds two confirmed inputs to their own reply basis over ToolHost", async () => {
  const wire = await phoenixLoopback(() => ({ inter_agent_reply_basis: "v1" }));
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
  let test: TestHost | undefined;
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => config,
    probeSshAgentIdentities: async () => "unknown",
    createHost: (cfg, options) => {
      test = createTestHost(cfg, options);
      return test.host;
    },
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
    const first = test!.agy();
    const endpoint = first.mcp!;
    const args = { to: "peer", conversation_id: "cid", kind: "response", body: "first" };
    expect((await first.callTool("send_to_agent", args)).body).not.toContain("isError");
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect((sent()[0]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(1);
    first.respond("end_turn");
    wire.push("envelope", inbound(3) as unknown as Record<string, unknown>);
    await vi.waitFor(() => expect(test!.agys[1]?.promptOpen).toBe(true));
    await expect(first.callTool("send_to_agent", args, { mcp: endpoint })).rejects.toThrow();
    const second = test!.agy();
    expect((await second.callTool("send_to_agent", { ...args, body: "second" })).body).not.toContain("isError");
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    expect((sent()[1]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(3);
  } finally {
    for (const agy of test?.agys ?? []) agy.exit(0);
    await test?.host.close();
    await run;
    await wire.close();
  }
}, 20000);

it("sends a turn failure notice over the negotiated v1 link", async () => {
  const wire = await phoenixLoopback(() => ({ inter_agent_reply_basis: "v1" }));
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
  let test: TestHost | undefined;
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => config,
    probeSshAgentIdentities: async () => "unknown",
    createHost: (cfg, options) => { test = createTestHost(cfg, options); return test.host; },
  });
  void run.catch(() => {});
  const inbound: Envelope = {
    version: "0", agent_id: "peer", persona, display_name: "Peer",
    ts: "2026-12-14T00:00:00Z", type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: "cid", turn_number: 1,
      kind: "request", body: "input", meta: { done: false, propose_next: "" },
      owner: { kind: "user", id: "operator" } }, ext: {},
  } as Envelope;
  try {
    await vi.waitFor(() => expect(wire.joins).toBe(1));
    wire.push("persona_prompt", { version: "0", prompt: "persona" });
    await vi.waitFor(() => expect(test).toBeDefined());
    wire.push("envelope", inbound as unknown as Record<string, unknown>);
    await vi.waitFor(() => expect(test!.agy()?.promptOpen).toBe(true));
    test!.agy().fail(-32001, "fixture failure");
    await vi.waitFor(() => {
      const notices = wire.received.filter(x => x.event === "envelope" &&
        x.payload.type === "inter_agent_message" &&
        (x.payload.payload as Record<string, unknown>).notice_type === "turn_failure");
      expect(notices).toHaveLength(1);
    });
  } finally {
    for (const agy of test?.agys ?? []) agy.exit(0);
    await test?.host.close();
    await run;
    await wire.close();
  }
}, 20000);

it("rejects a call before prompt delivery is confirmed", async () => {
  const wire = await phoenixLoopback(() => ({ inter_agent_reply_basis: "v1" }));
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
  let test: TestHost | undefined;
  let link: ServerLink | undefined;
  let confirm!: () => void;
  const confirmed = new Promise<void>(resolve => { confirm = resolve; });
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => config,
    probeSshAgentIdentities: async () => "unknown",
    createServerLink: (...args) => { link = new ServerLink(...args); return link; },
    createHost: (cfg, options) => {
      test = createTestHost(cfg, { ...options, onTurnStart: info => {
        options.onTurnStart?.(info);
        confirm();
      } });
      test.onSpawn = agy => { agy.holdPromptWrite = true; };
      return test.host;
    },
  });
  void run.catch(() => {});
  const sent = () => wire.received.filter(x =>
    x.event === "envelope" && x.payload.type === "inter_agent_message");
  const inbound: Envelope = {
    version: "0", agent_id: "peer", persona, display_name: "Peer",
    ts: "2026-12-14T00:00:00Z", type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: "cid", turn_number: 1,
      kind: "request", body: "input",
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" } },
    ext: {},
  } as Envelope;
  try {
    await vi.waitFor(() => expect(wire.joins).toBe(1));
    wire.push("persona_prompt", { version: "0", prompt: "persona" });
    await vi.waitFor(() => expect(test).toBeDefined());
    wire.push("envelope", inbound as unknown as Record<string, unknown>);
    await vi.waitFor(() => expect(test!.agy()?.writeHeld).toBe(true));
    const agy = test!.agy();
    const args = { to: "peer", conversation_id: "cid", kind: "response", body: "reply" };
    const rejected = await agy.callTool("send_to_agent", args);
    expect(rejected.body).toContain("unbound_tool_call");
    await link!.requestDirectory();
    expect(sent()).toHaveLength(0);
    agy.releasePromptWrite();
    await confirmed;
    await agy.callTool("send_to_agent", args);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect((sent()[0]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(1);
  } finally {
    for (const agy of test?.agys ?? []) { agy.releasePromptWrite(); agy.exit(0); }
    await test?.host.close();
    await run;
    await wire.close();
  }
}, 20000);

it("does not push a retired input waiting for rejoin negotiation", async () => {
  let rejoin!: (value: Record<string, unknown>) => void;
  const heldJoin = new Promise<Record<string, unknown>>(resolve => { rejoin = resolve; });
  const wire = await phoenixLoopback(n => n === 1
    ? { inter_agent_reply_basis: "v1" } : heldJoin);
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
  let test: TestHost | undefined;
  let link: ServerLink | undefined;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => config,
    probeSshAgentIdentities: async () => "unknown",
    createServerLink: (...args) => { link = new ServerLink(...args); return link; },
    createHost: (cfg, options) => {
      test = createTestHost(cfg, {
        ...options,
        toolHostListen: (descriptors, hostOptions) => ToolHost.listen(
          descriptors.map(descriptor => descriptor.name !== "send_to_agent" ? descriptor : {
            ...descriptor,
            handler: async (...args: Parameters<typeof descriptor.handler>) => {
              entered();
              return descriptor.handler(...args);
            },
          }), hostOptions),
      });
      return test.host;
    },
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
    const first = test!.agy();
    wire.drop();
    await vi.waitFor(() => expect(wire.joins).toBe(2), { timeout: 10000 });
    const args = { to: "peer", conversation_id: "cid", kind: "response", body: "old" };
    const pending = first.callTool("send_to_agent", args).catch(() => undefined);
    await waiting;
    first.respond("end_turn");
    await vi.waitFor(() => expect(first.exitCode !== null || first.signalCode !== null).toBe(true));
    rejoin({ inter_agent_reply_basis: "v1" });
    await link!.waitForReplyBasisMode();
    await pending;
    await link!.requestDirectory();
    expect(sent()).toHaveLength(0);
    wire.push("envelope", inbound(2) as unknown as Record<string, unknown>);
    await vi.waitFor(() => expect(test!.agys[1]?.promptOpen).toBe(true));
    await test!.agy().callTool("send_to_agent", { ...args, body: "live" });
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect((sent()[0]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(2);
  } finally {
    rejoin({});
    for (const agy of test?.agys ?? []) agy.exit(0);
    await test?.host.close();
    await run;
    await wire.close();
  }
}, 30000);

it.each(["origin", "handler"] as const)(
  "retired input cannot send after a pause at %s",
  async pause => {
    const wire = await phoenixLoopback(() => ({ inter_agent_reply_basis: "v1" }));
    const persona = { id: "p", name: "P", sprite_set: "p" };
    const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
    let test: TestHost | undefined;
    let link: ServerLink | undefined;
    let resume!: () => void;
    let entered!: () => void;
    let completed!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const finished = new Promise<void>(resolve => { completed = resolve; });
    let paused = false;
    const run = runAntigravityCli({
      parseCliArgs: () => ({ configPath: "fixture" }),
      loadConfig: () => config,
      probeSshAgentIdentities: async () => "unknown",
      createServerLink: (...args) => { link = new ServerLink(...args); return link; },
      createHost: (cfg, options) => {
        test = createTestHost(cfg, {
          ...options,
          toolHostListen: (descriptors, hostOptions) => {
            const wrapped = descriptors.map(descriptor => {
              if (descriptor.name !== "send_to_agent" || pause !== "handler") return descriptor;
              return { ...descriptor, handler: async (...args: Parameters<typeof descriptor.handler>) => {
                if (!paused) { paused = true; entered(); await held; }
                try { return await descriptor.handler(...args); } finally { completed(); }
              } };
            });
            return ToolHost.listen(wrapped, {
              ...hostOptions,
              resolveOrigin: async metadata => {
                if (pause === "origin" && !paused) {
                  paused = true; entered(); await held;
                  try { return await hostOptions.resolveOrigin?.(metadata); } finally { completed(); }
                }
                return hostOptions.resolveOrigin?.(metadata);
              },
            });
          },
        });
        return test.host;
      },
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
      const first = test!.agy();
      const args = { to: "peer", conversation_id: "cid", kind: "response", body: "late" };
      const pending = first.callTool("send_to_agent", args).catch(() => undefined);
      await reached;
      first.respond("end_turn");
      wire.push("envelope", inbound(2) as unknown as Record<string, unknown>);
      await vi.waitFor(() => expect(test!.agys[1]?.promptOpen).toBe(true));
      resume();
      await finished;
      await pending;
      await link!.requestDirectory();
      expect(sent()).toHaveLength(0);
      await test!.agy().callTool("send_to_agent", { ...args, body: "live" });
      await vi.waitFor(() => expect(sent()).toHaveLength(1));
      expect((sent()[0]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(2);
    } finally {
      resume();
      for (const agy of test?.agys ?? []) agy.exit(0);
      await test?.host.close();
      await run;
      await wire.close();
    }
  }, 20000,
);

for (const outcome of ["accepted", "rejected", "unknown", "accepted_failure"] as const) {
  const check = outcome === "accepted_failure" ? it.fails : it;
  const name = outcome === "accepted_failure"
    ? "does not send a failure notice while acceptance is pending"
    : `does not retry a ${outcome} push after retirement`;
  check(name, async () => {
  let release!: (value: Record<string, unknown>) => void;
  const ack = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  const wire = await phoenixLoopback(
    () => ({ inter_agent_reply_basis: "v1" }),
    (event, payload) => event === "envelope" && payload.type === "inter_agent_message"
      ? ack : {},
    (event, payload) => outcome === "rejected" && event === "envelope" &&
      payload.type === "inter_agent_message" ? { reason: "delivery_backlog" } : undefined,
  );
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
  let test: TestHost | undefined;
  let link: ServerLink | undefined;
  let report!: (result: string) => void;
  const internalResult = new Promise<string>(resolve => { report = resolve; });
  let releaseRejection: (() => void) | undefined;
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => config,
    probeSshAgentIdentities: async () => "unknown",
    createServerLink: (url, id, options) => {
      let socket: DecodingSocket;
      link = new ServerLink(url, id, options, (target, socketOptions) => {
        socket = new Socket(target, {
          ...socketOptions,
          decode: (raw: unknown, callback: (msg: Decoded) => void) => {
            socket.defaultDecoder(raw, msg => {
              if (msg.event === "phx_reply" && msg.payload.status === "error" &&
                  msg.payload.response?.reason === "delivery_backlog") {
                releaseRejection = () => callback(msg);
              } else callback(msg);
            });
          },
        });
        return socket;
      });
      return link;
    },
    createHost: (cfg, options) => {
      test = createTestHost(cfg, {
        ...options,
        toolHostListen: (descriptors, hostOptions) => ToolHost.listen(
          descriptors.map(descriptor => descriptor.name !== "send_to_agent" ? descriptor : {
            ...descriptor,
            handler: async (...args: Parameters<typeof descriptor.handler>) => {
              const result = await descriptor.handler(...args);
              report(JSON.stringify(result));
              return result;
            },
          }), hostOptions),
      });
      return test.host;
    },
  });
  void run.catch(() => {});
  const sent = () => wire.received.filter(x =>
    x.event === "envelope" && x.payload.type === "inter_agent_message");
  const inbound: Envelope = {
    version: "0", agent_id: "peer", persona, display_name: "Peer",
    ts: "2026-12-14T00:00:00Z", type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: "cid", turn_number: 1,
      kind: "request", body: "input",
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" } },
    ext: {},
  } as Envelope;
  try {
    await vi.waitFor(() => expect(wire.joins).toBe(1));
    wire.push("persona_prompt", { version: "0", prompt: "persona" });
    await vi.waitFor(() => expect(test).toBeDefined());
    wire.push("envelope", inbound as unknown as Record<string, unknown>);
    await vi.waitFor(() => expect(test!.agy()?.promptOpen).toBe(true));
    const first = test!.agy();
    const pending = first.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "response", body: "first",
    }).catch(() => undefined);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect((sent()[0]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(1);
    if (outcome === "rejected") await vi.waitFor(() => expect(releaseRejection).toBeDefined());
    if (outcome === "accepted_failure") first.fail(-32001, "fixture failure");
    else first.respond("end_turn");
    await vi.waitFor(() => expect(first.exitCode !== null || first.signalCode !== null).toBe(true));
    if (outcome === "unknown") wire.drop();
    release({ ingress_stamp: [1, 0] });
    releaseRejection?.();
    await pending;
    const result = await internalResult;
    expect(result).toContain(outcome === "unknown" ? "delivery unknown" :
      outcome === "rejected" ? "delivery_backlog" : "sent");
    if (outcome === "rejected") {
      const parsed = JSON.parse(result) as { content: { text: string }[] };
      expect(JSON.parse(parsed.content[0]!.text)).toMatchObject({
        error: "delivery_backlog", send_not_attempted: false,
      });
    }
    if (outcome === "unknown") {
      await vi.waitFor(() => expect(wire.joins).toBe(2), { timeout: 10000 });
      await link!.waitForReplyBasisMode();
    }
    await link!.requestDirectory();
    expect(sent()).toHaveLength(1);
  } finally {
    release({});
    releaseRejection?.();
    for (const agy of test?.agys ?? []) agy.exit(0);
    await test?.host.close();
    await run;
    await wire.close();
  }
  }, 30000);
}
