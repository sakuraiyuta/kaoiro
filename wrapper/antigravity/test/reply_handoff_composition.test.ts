import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import type { Envelope } from "@kaoiro/agent-common";
import { ToolHost } from "@kaoiro/agent-common/dist/toolhost.js";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { runAntigravityCli } from "../src/cli.js";
import { createTestHost, type TestHost } from "./acp_fake.js";

it("returns an unhanded reply and discards its ticket when the input ends", async () => {
  const wire = await phoenixLoopback(() => ({ inter_agent_reply_basis: "v1",
    inter_agent_delivery_incarnation: "fixture", delivery: { issued_seq: 0, acked_seq: 0 } }),
    () => ({ ingress_stamp: [1, 0] }));
  const persona = { id: "p", name: "P", sprite_set: "p" };
  const config = { agent_id: "self", persona, display_name: "P", server_url: wire.url };
  let test: TestHost | undefined;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let authorization: { in_reply_to: number; reply_ticket: string } | undefined;
  let handedAuthorization: { in_reply_to: number; reply_ticket: string } | undefined;
  let firstResult = true;
  const run = runAntigravityCli({
    parseCliArgs: () => ({ configPath: "fixture" }),
    loadConfig: () => config,
    probeSshAgentIdentities: async () => "unknown",
    createHost: (cfg, options) => {
      test = createTestHost(cfg, {
        ...options,
        toolHostListen: (descriptors, hostOptions) => ToolHost.listen(
          descriptors.map(descriptor => descriptor.name !== "send_to_agent" ? descriptor : {
            ...descriptor,
            handler: async (...args: Parameters<typeof descriptor.handler>) => {
              const result = await descriptor.handler(...args);
              if (firstResult) {
                firstResult = false;
                authorization = JSON.parse(result.content[0]!.text).reply_authorization;
                await held;
              } else if (result.content[0]!.text.includes("reply_authorization")) {
                handedAuthorization = JSON.parse(result.content[0]!.text).reply_authorization;
              }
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
  const inbound = (turn: number, kind: "request" | "response"): Envelope => ({
    version: "0", agent_id: "peer", persona, display_name: "Peer",
    ts: "2026-12-14T00:00:00Z", type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: "cid", turn_number: turn, kind,
      body: `input ${turn}`, ...(turn > 1 ? { in_reply_to: turn - 1 } : {}),
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" } },
    ext: {}, ...(turn > 1 ? { delivery_seq: (turn - 1) / 2 } : {}),
  } as Envelope);
  try {
    await vi.waitFor(() => expect(wire.joins).toBe(1));
    wire.push("persona_prompt", { version: "0", prompt: "persona" });
    await vi.waitFor(() => expect(test).toBeDefined());
    wire.push("envelope", inbound(1, "request") as unknown as Record<string, unknown>);
    await vi.waitFor(() => expect(test!.agy()?.promptOpen).toBe(true));
    const first = test!.agy();
    const pending = first.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "request", body: "question",
      wait_for_response: true, timeout_ms: 30000,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    wire.push("envelope", inbound(3, "response") as unknown as Record<string, unknown>);
    await vi.waitFor(() => expect(authorization).toBeDefined());
    expect(wire.received.filter(x => x.event === "delivery_ack")).toHaveLength(0);
    const provisional = await first.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "response", body: "premature",
      ...authorization,
    });
    expect(provisional.body).toContain("invalid_reply_ticket");
    first.respond("end_turn");
    await vi.waitFor(() => expect(test!.agys[1]?.promptOpen).toBe(true));
    await vi.waitFor(() => expect(wire.received.some(x => x.event === "delivery_ack" &&
      x.payload.delivery_seq === 1)).toBe(true));
    release();
    await pending;
    const second = test!.agy();
    const stale = await second.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "response", body: "stale",
      ...authorization,
    });
    expect(stale.body).toContain("invalid_reply_ticket");
    const next = second.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "response", body: "reply",
      wait_for_response: true, timeout_ms: 30000,
    });
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    expect((sent()[1]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(3);
    wire.push("envelope", inbound(5, "response") as unknown as Record<string, unknown>);
    expect((await next).body).toContain("reply_authorization");
    await vi.waitFor(() => expect(wire.received.some(x => x.event === "delivery_ack" &&
      x.payload.delivery_seq === 2)).toBe(true));
    expect(handedAuthorization?.in_reply_to).toBe(5);
    await second.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "response", body: "authorized",
      ...handedAuthorization,
    });
    await vi.waitFor(() => expect(sent()).toHaveLength(3));
    expect((sent()[2]!.payload.payload as Record<string, unknown>).in_reply_to).toBe(5);
    const spent = await second.callTool("send_to_agent", {
      to: "peer", conversation_id: "cid", kind: "response", body: "duplicate",
      ...handedAuthorization,
    });
    expect(spent.body).toContain("spent_reply_ticket");
    expect(sent()).toHaveLength(3);
  } finally {
    release();
    for (const agy of test?.agys ?? []) agy.exit(0);
    await test?.host.close();
    await run;
    await wire.close();
  }
}, 20000);
