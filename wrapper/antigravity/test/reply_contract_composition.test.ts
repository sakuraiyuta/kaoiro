import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import type { Envelope } from "@kaoiro/agent-common";
import { ServerLink } from "@kaoiro/wrapper-core";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { runAntigravityCli } from "../src/cli.js";
import { createTestHost, type TestHost } from "./acp_fake.js";

it.each(["v1", "legacy"] as const)(
  "negotiates %s and preserves the input basis across operator input",
  async mode => {
    const wire = await phoenixLoopback(() => mode === "v1"
      ? { inter_agent_reply_basis: "v1" } : {});
    const persona = { id: "p", name: "P", sprite_set: "p" };
    const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
    let test: TestHost | undefined;
    let serverLink: ServerLink | undefined;
    let transportSignal: AbortSignal | undefined;
    let hostOptions!: Parameters<typeof createTestHost>[1];
    const run = runAntigravityCli({
      parseCliArgs: () => ({ configPath: "fixture" }),
      loadConfig: () => config,
      probeSshAgentIdentities: async () => "unknown",
      createServerLink: (...args) => {
        const link = new ServerLink(...args);
        serverLink = link;
        const send = link.sendInterAgent.bind(link);
        link.sendInterAgent = (envelope, generation, signal) => {
          transportSignal = signal;
          return send(envelope, generation, signal);
        };
        return link;
      },
      createHost: (cfg, options) => {
        hostOptions = options;
        test = createTestHost(cfg, options);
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
        kind: "request", body: "input", meta: { done: false, propose_next: "" },
        owner: { kind: "user", id: "operator" } }, ext: {},
    } as Envelope;
    try {
      await vi.waitFor(() => expect(wire.joins).toBe(1));
      const join = wire.received.find(x => x.event === "phx_join")!;
      expect(join.payload.inter_agent_reply_basis).toBe("v1");
      wire.push("persona_prompt", { version: "0", prompt: "persona" });
      await vi.waitFor(() => expect(test).toBeDefined());
      wire.push("envelope", inbound as unknown as Record<string, unknown>);
      await vi.waitFor(() => expect(test!.agy()?.promptOpen).toBe(true));
      const first = test!.agy();
      const mcp = first.mcp!;
      const list = await fetch(mcp.url, { method: "POST", headers: {
        ...mcp.headers, "content-type": "application/json",
        accept: "application/json, text/event-stream",
      }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      const tools = await list.text();
      expect(tools).toContain("send_to_agent");
      expect(tools).not.toContain("receive_held_input");
      const args = { to: "peer", conversation_id: "cid", kind: "response", body: "reply" };
      expect((await first.callTool("send_to_agent", args)).body).not.toContain("isError");
      expect(transportSignal).toBeInstanceOf(AbortSignal);
      expect(transportSignal?.aborted).toBe(false);
      await vi.waitFor(() => expect(sent()).toHaveLength(1));
      const reply = sent()[0]!.payload.payload as Record<string, unknown>;
      if (mode === "v1") expect(reply.in_reply_to).toBe(1);
      else expect(reply).not.toHaveProperty("in_reply_to");
      if (mode === "v1") {
        expect((await first.callTool("send_to_agent", {
          to: "peer", kind: "request", body: "new conversation",
        })).body).not.toContain("isError");
        await vi.waitFor(() => expect(sent()).toHaveLength(2));
        expect(sent()[1]!.payload.payload).toMatchObject({ new_conversation: true });
      }
      if (mode === "v1") {
        first.fail(-32001, "fixture failure after accepted reply");
        await vi.waitFor(() => expect(first.exitCode !== null || first.signalCode !== null).toBe(true));
        await serverLink!.requestDirectory();
        expect(sent()).toHaveLength(2);
      } else first.respond("end_turn");
      wire.push("instruction", { text: "operator input" });
      await vi.waitFor(() => expect(test!.agys[1]?.promptOpen).toBe(true));
      const second = test!.agy();
      const count = sent().length;
      expect((await second.callTool("send_to_agent", args)).body).not.toContain("isError");
      await vi.waitFor(() => expect(sent()).toHaveLength(count + 1));
      if (mode === "v1") {
        expect((sent().at(-1)!.payload.payload as Record<string, unknown>).in_reply_to).toBe(1);
        hostOptions.onSessionId?.("session-1");
        expect((await second.callTool("send_to_agent", args)).body).not.toContain("isError");
        await vi.waitFor(() => expect(sent()).toHaveLength(count + 2));
        hostOptions.onSessionId?.("replacement-session");
        const stale = await second.callTool("send_to_agent", args);
        expect(stale.body).toContain("stale_tool_call");
        await serverLink!.requestDirectory();
        expect(sent()).toHaveLength(count + 2);
      }
    } finally {
      for (const agy of test?.agys ?? []) agy.exit(0);
      await test?.host.close();
      await run;
      await wire.close();
    }
  }, 20000,
);
it("refuses a send between an interrupt and settlement", async () => {
  const wire = await phoenixLoopback(() => ({ inter_agent_reply_basis: "v1" }));
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
  let test: TestHost | undefined;
  let link: ServerLink | undefined;
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => config,
    probeSshAgentIdentities: async () => "unknown",
    createServerLink: (...args) => { link = new ServerLink(...args); return link; },
    createHost: (cfg, options) => { test = createTestHost(cfg, options); return test.host; },
  });
  void run.catch(() => {});
  const sent = () => wire.received.filter(x =>
    x.event === "envelope" && x.payload.type === "inter_agent_message");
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
    const first = test!.agy();
    first.hold.add("session/cancel");
    void test!.host.interrupt();
    await vi.waitFor(() => expect(first.requests.some(r => r.method === "session/cancel")).toBe(true));
    const args = { to: "peer", conversation_id: "cid", kind: "response", body: "after interrupt" };
    const result = await first.callTool("send_to_agent", args);
    await link!.requestDirectory();
    expect(sent()).toHaveLength(0);
    expect(result.body).toContain("unbound_tool_call");
  } finally {
    for (const agy of test?.agys ?? []) agy.exit(0);
    await test?.host.close();
    await run;
    await wire.close();
  }
}, 20000);
