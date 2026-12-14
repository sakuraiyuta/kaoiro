import "../../../scripts/test/fixtures/test-isolation.mjs";
// Issue 482. In the production Claude CLI the two status line tools reach the
// server link through providers that `cli.ts` hands to `InterAgentTool`. Both
// providers are optional in the type, so leaving one out compiles, and every
// Claude agent would then answer "wrapper is not connected to a server". This
// composes the real CLI around a stand-in link and calls the tools the way the
// SDK MCP server would, so a missing provider fails here and not only in a unit
// test that builds its own `InterAgentTool`.
import { describe, expect, it, vi } from "vitest";
import { testStatusLineContract } from "../../agent-common/test/status_line_contract.js";
import { expectLinkToolsReachLink, linkToolStubs } from "../../agent-common/test/link_tool_contract.js";
import type { ToolDescriptor, WrapperConfig } from "@kaoiro/agent-common";
import { runClaudeCli } from "../src/cli.js";
import { buildKaoiroMcpServer, kaoiroToolDescriptors } from "../src/inter_agent_sdk.js";

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

async function compose(
  exercise?: (wired: ToolDescriptor[], exposed: string[], linkTools: ReturnType<typeof linkToolStubs>) => Promise<void>,
) {
  const setStatusLine = vi.fn(async (_text: string) => ({
    kind: "ok" as const,
    status_line: { bytes: 5, truncated: false, updated_at: "2026-10-03T12:00:00.000001Z" },
  }));
  const readStatusLine = vi.fn(async (agentId: string) => ({
    kind: "ok" as const,
    agent_id: agentId,
    status_line: { text: "peer text", bytes: 9, updated_at: "t" },
  }));
  const linkTools = linkToolStubs();
  const link = { deliveryModes: () => undefined,
    ...linkTools,
    close: () => {},
    currentSessionId: () => null,
    send: () => {},
    setStatusLine,
    readStatusLine,
  };
  const host = { canPushLiveInput: () => false, canFoldLiveInput: () => false,
    state: "idle",
    statusExtSnapshot: () => ({}),
    statusSnapshot: () => ({ agent_id: config.agent_id, persona: config.persona, state: "idle" as const }),
    run: async () => { await exercise?.(wired, exposed, linkTools); },
  };
  let descriptors!: ToolDescriptor[];
  let wired: ToolDescriptor[] = [];
  let exposed: string[] = [];

  await runClaudeCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ ...config }),
    createServerLink: (_url, _agentId, options) => {
      queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
      return link as never;
    },
    createHost: () => host as never,
    buildMcpServer: (actualInterAgent, claudeOnly) => {
      descriptors = kaoiroToolDescriptors(actualInterAgent);
      wired = actualInterAgent.descriptors();
      exposed = kaoiroToolDescriptors(actualInterAgent, claudeOnly).map((d) => d.name);
      return buildKaoiroMcpServer(actualInterAgent, claudeOnly);
    },
  });
  return { descriptors, setStatusLine, readStatusLine };
}

describe("Claude CLI status line composition (issue 482)", () => {
  testStatusLineContract(compose);

});

// The SDK server registers kaoiroToolDescriptors(); work tools stay wired but
// unexposed until issue #831 decides otherwise.
it("binds work tools and action markers to the live link (issue 1597)", async () => {
  let outcome: unknown = "not run";
  await compose(async (wired, exposed, linkTools) => {
    outcome = await expectLinkToolsReachLink(linkTools, wired, exposed, false)
      .then(() => "ok", (error: unknown) => error);
  });
  expect(outcome).toBe("ok");
});
