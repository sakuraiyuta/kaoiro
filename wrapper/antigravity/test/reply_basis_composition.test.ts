import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import type { Envelope } from "@kaoiro/agent-common";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { runAntigravityCli } from "../src/cli.js";
import { createTestHost, type TestHost } from "./acp_fake.js";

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
