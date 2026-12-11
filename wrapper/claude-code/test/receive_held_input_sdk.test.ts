import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it } from "vitest";
import { InterAgentTool } from "@kaoiro/agent-common";
import type { Envelope } from "@kaoiro/agent-common";
import { buildKaoiroMcpServer } from "../src/inter_agent_sdk.js";
import { InterAgentTurnCoordinator } from "../src/inter_agent_turn_coordinator.js";

// issue #971: receive_held_input reaches the real SDK MCP server through its
// own optional slot and takes held input only at the result handoff.

const config = { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost" };

function inbound(peer: string, cid: string, turn: number): Envelope {
  return { version: "0", agent_id: peer, persona: config.persona, display_name: peer, ts: "2026-12-12T00:00:00Z",
    type: "inter_agent_message", state: "thinking",
    payload: { to: "self", conversation_id: cid, turn_number: turn, kind: "inform", body: `${peer}:${cid}:${turn}`,
      meta: { done: false, propose_next: "" }, owner: { kind: "user", id: "operator" } }, ext: {} } as Envelope;
}

async function connect(interAgent: InterAgentTool, origin: { token: string } | undefined) {
  const sdk = buildKaoiroMcpServer(interAgent, [], async () => origin);
  type Transport = Parameters<typeof sdk.instance.connect>[0];
  const responses: Array<Record<string, any>> = [];
  const transport: Transport = { start: async () => {}, close: async () => {}, send: async message => { responses.push(message as Record<string, any>); } };
  await sdk.instance.connect(transport);
  const request = async (method: string, params: Record<string, unknown>) => {
    const id = responses.length + 1;
    transport.onmessage!({ jsonrpc: "2.0", id, method, params });
    await new Promise<void>(resolve => { const poll = () => responses.length >= id ? resolve() : setTimeout(poll, 5); poll(); });
    return responses[id - 1]!;
  };
  return { sdk, request };
}

function rig(withClaim: boolean) {
  const coordinator = new InterAgentTurnCoordinator({ createTurnToken: (() => { let n = 0; return () => `B${++n}`; })(), onDispatch: () => {} });
  const interAgent = new InterAgentTool({
    config, getState: () => "thinking", send: () => {}, replyBasisMode: () => "v1",
    unreadCount: () => coordinator.unreadCount("T"),
    ...(withClaim ? { claimHeld: fit => coordinator.claimHeld("T", fit) } : {}),
  });
  interAgent.replyBasis.begin("T", []);
  return { coordinator, interAgent };
}

it("lists receive_held_input only when the host wires the claim", async () => {
  for (const withClaim of [true, false]) {
    const { interAgent } = rig(withClaim);
    const { sdk, request } = await connect(interAgent, { token: "T" });
    try {
      const listed = await request("tools/list", {});
      const names = (listed.result.tools as Array<{ name: string }>).map(tool => tool.name);
      expect(names.includes("receive_held_input")).toBe(withClaim);
      expect(names).toContain("send_to_agent");
    } finally { await sdk.instance.close(); }
  }
});

it("takes held input through the SDK write boundary with a reply ticket", async () => {
  const { coordinator, interAgent } = rig(true);
  coordinator.receive(inbound("a", "x", 1), "reply-owed");
  coordinator.receive(inbound("b", "y", 3), "reply-owed");
  expect(coordinator.unreadCount("T")).toBe(2);
  const { sdk, request } = await connect(interAgent, { token: "T" });
  try {
    const response = await request("tools/call", { name: "receive_held_input", arguments: {}, _meta: { "claudecode/toolUseId": "receive" } });
    const body = JSON.parse(response.result.content[0].text) as Record<string, any>;
    expect(body.messages.map((m: any) => [m.from, m.reply_authorization?.in_reply_to])).toEqual([["a", 1], ["b", 3]]);
    expect(coordinator.unreadCount("T")).toBe(0);
    expect(interAgent.pendingConversationIdsForTurn("T").sort()).toEqual(["x", "y"]);
  } finally { await sdk.instance.close(); }
});

it("takes nothing when the call has no live origin", async () => {
  const { coordinator, interAgent } = rig(true);
  coordinator.receive(inbound("a", "x", 1), "reply-owed");
  const { sdk, request } = await connect(interAgent, undefined);
  try {
    const response = await request("tools/call", { name: "receive_held_input", arguments: {}, _meta: { "claudecode/toolUseId": "receive" } });
    expect(JSON.parse(response.result.content[0].text).error).toBe("unbound_tool_call");
    expect(coordinator.unreadCount("T")).toBe(1);
  } finally { await sdk.instance.close(); }
});
