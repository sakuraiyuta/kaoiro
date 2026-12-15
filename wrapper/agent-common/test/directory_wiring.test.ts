import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import { ServerLink } from "@kaoiro/wrapper-core";
import { InterAgentTool } from "../src/inter_agent.js";
import type { WrapperConfig } from "../src/types.js";

// Issue #1439: the real reply parser, wired to the real tool the way the engine
// CLIs wire it (`requestDirectory: () => link.requestDirectory()`), so a raw
// server reply reaches the model only through the parser's rebuild.

type Receiver = (payload: unknown) => void;

const replies = new Map<string, unknown>();

class TestChannel {
  state = "joined";
  on(): void {}
  join(): { receive: () => unknown } {
    const chain = { receive: () => chain };
    return chain;
  }
  push(event: string): { receive: (status: string, receiver: Receiver) => unknown } {
    const chain = {
      receive: (status: string, receiver: Receiver) => {
        if (status === "ok" && replies.has(event)) queueMicrotask(() => receiver(replies.get(event)));
        return chain;
      },
    };
    return chain;
  }
  leave(): void {}
}

class TestSocket {
  isConnected(): boolean { return true; }
  connect(): void {}
  channel(): TestChannel { return new TestChannel(); }
  onOpen(): void {}
  disconnect(): void {}
  onClose(): void {}
  onError(): void {}
}

vi.stubGlobal("WebSocket", class {});

const persona = { id: "ao", name: "あお", sprite_set: "ao" };
const lastLoss = { at: "2026-12-07T00:00:00Z", first_seq: 2, last_seq: 3, count: 2, reason: "loss" };
const lastUncertain = {
  at: "2026-12-07T00:00:00Z", incarnation: "inc", generation: "gen", delivery_seq: 3, reason: "turn_steer_timeout",
};
const ledger = { issued_seq: 3, acked_seq: 3, lost_count: 2, uncertain_count: 1 };

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona,
  display_name: "あお",
  server_url: "ws://localhost:4000/wrapper",
};

function wiredTool(): InterAgentTool {
  const link = new ServerLink(config.server_url, config.agent_id, { personaId: "ao" }, () => new TestSocket() as never);
  return new InterAgentTool({
    config,
    getState: () => "idle",
    send: () => {},
    requestDirectory: () => link.requestDirectory(),
    requestInterAgentDeliveryStatus: () => link.requestInterAgentDeliveryStatus(),
  });
}

describe("directory replies reach the tools only through the parser", () => {
  it("list_agents returns rebuilt nested values and omits an impossible date", async () => {
    replies.set("directory_request", {
      agents: [{
        agent_id: "peer.1",
        persona: { ...persona, personality: "secret" },
        state: "idle",
        last_activity_at: "2026-02-30T00:00:00Z",
        inter_agent_delivery: { ...ledger, last_loss: { ...lastLoss, extra: "x" } },
      }],
      users: [],
    });

    const result = await wiredTool().listAgents();
    const { agents } = JSON.parse(result.content[0]!.text) as { agents: Record<string, unknown>[] };

    expect(agents).toEqual([{
      agent_id: "peer.1",
      persona,
      state: "idle",
      inter_agent_delivery: { ...ledger, last_loss: lastLoss },
    }]);
  });

  it("list_agents discloses only a positive child report flag", async () => {
    const own = { agent_id: config.agent_id, persona, state: "idle", self: true };
    const peer = { agent_id: "peer.1", persona, state: "waiting_input" };
    const older = { agent_id: "peer.2", persona, state: "idle" };
    const flag = { has_running_subagents: true };
    const details = {
      task_id: "task-1", task_type: "local_agent", count: 1,
      prompt: "private", description: "private", usage: { turns: 1 },
    };
    replies.set("directory_request", {
      agents: [
        { ...own, ...flag },
        { ...peer, ...flag, ...details, tasks: [details] },
        older,
      ],
      users: [],
    });

    const result = await wiredTool().listAgents();
    expect(JSON.parse(result.content[0]!.text).agents).toEqual([
      { ...own, ...flag }, { ...peer, ...flag }, older,
    ]);
  });

  // Issue #1440: one peer shares the caller's persona. Leaving out the marked
  // row must leave exactly that peer, with and without a server that knows the
  // request bit.
  it("list_agents marks the caller's own row beside a peer of the same persona", async () => {
    const axes = { sandbox: "workspace-write", approval: "never" };
    const own = { agent_id: config.agent_id, persona, state: "idle", self: true };
    const peer = { agent_id: "peer.1", persona, state: "tool_running", permission: axes, network_access: false };
    const list = async (agents: unknown[]) => {
      replies.set("directory_request", { agents, users: [] });
      const result = await wiredTool().listAgents();
      return (JSON.parse(result.content[0]!.text) as { agents: Record<string, unknown>[] }).agents;
    };
    const candidates = (rows: Record<string, unknown>[]) =>
      rows.filter((row) => row.self !== true).map((row) => row.agent_id);

    const marked = await list([
      { ...own, cwd: "/work" },
      { ...peer, permission: { ...axes, enforcement: "os" }, permission_control: { status: "applied" } },
    ]);
    expect(marked).toEqual([own, peer]);
    expect(candidates(marked)).toEqual(["peer.1"]);

    const fromOlderServer = await list([peer]);
    expect(fromOlderServer).toEqual([peer]);
    expect(candidates(fromOlderServer)).toEqual(["peer.1"]);
  });

  // Issue #222 AC5: the self and peer allow-lists are independent; the same
  // self-only values reach whoami and never a list_agents row.
  it("keeps self-only values in whoami and out of list_agents", async () => {
    const selfOnly = { cwd: "/work", session_id: "session-1", permission_mode: "default" };
    replies.set("directory_request", {
      agents: [{ agent_id: "peer.1", persona, state: "idle", ...selfOnly }],
      users: [],
    });
    const link = new ServerLink(config.server_url, config.agent_id, { personaId: "ao" }, () => new TestSocket() as never);
    const tool = new InterAgentTool({
      config,
      getState: () => "idle",
      send: () => {},
      requestDirectory: () => link.requestDirectory(),
      getWhoami: () => ({ agent_id: config.agent_id, persona, state: "idle", ...selfOnly }),
    });

    const { agents } = JSON.parse((await tool.listAgents()).content[0]!.text) as { agents: Record<string, unknown>[] };
    expect(agents).toEqual([{ agent_id: "peer.1", persona, state: "idle" }]);
    const self = JSON.parse((await tool.whoami()).content[0]!.text) as Record<string, unknown>;
    expect(self).toMatchObject(selfOnly);
  });

  it("whoami returns the rebuilt delivery child", async () => {
    replies.set("delivery_status_request", {
      delivery: { ...ledger, last_uncertain: { ...lastUncertain, extra: "x" } },
    });

    const result = await wiredTool().whoami();
    const self = JSON.parse(result.content[0]!.text) as Record<string, unknown>;

    expect(self.inter_agent_delivery).toEqual({ ...ledger, last_uncertain: lastUncertain });
  });
});
