import "../../../scripts/test/fixtures/test-isolation.mjs";
// Issue 482. The status line tools reach Antigravity through
// `...interAgent.descriptors()` in the production CLI. This composes the real
// CLI around a stand-in link and calls the tool the way the tool host would, so a
// tool that is not in the real composition, or is not wired to the link's
// setStatusLine / readStatusLine, fails here and not only in a unit test of
// InterAgentTool.
import { describe, expect, it, vi } from "vitest";
import { testStatusLineContract } from "../../agent-common/test/status_line_contract.js";
import { expectLinkToolsReachLink, linkToolStubs } from "../../agent-common/test/link_tool_contract.js";
import {
  expectHttpAssignments, expectSheetTools, SHEET_TOOLS, sheetLink,
} from "../../agent-common/test/state_sheet_contract.js";
import type { Envelope, ToolDescriptor, WrapperConfig } from "@kaoiro/agent-common";
import { runAntigravityCli } from "../src/cli.js";

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

async function compose(
  exercise?: (tools: ToolDescriptor[], linkTools: ReturnType<typeof linkToolStubs>) => Promise<void>,
  sheets = false,
) {
  const requestedApproval = vi.fn();
  const requestConversationClose = vi.fn();
  let onPermission: ((envelope: Envelope) => void) | undefined;
  const setStatusLine = vi.fn(async (_text: string) => ({
    kind: "ok" as const,
    status_line: { bytes: 5, truncated: false, updated_at: "2026-10-03T12:00:00.000001Z" },
  }));
  const readStatusLine = vi.fn(async (agentId: string) => ({
    kind: "ok" as const,
    agent_id: agentId,
    status_line: { text: "peer text", bytes: 9, updated_at: "t" },
  }));
  let hostOptions!: Record<string, unknown>;
  const linkTools = linkToolStubs();
  const link = {
    ...linkTools,
    ...sheetLink(sheets, sheets, sheets),
    close: () => {},
    send: (envelope: Envelope) => {
      if (envelope.type === "permission_request") onPermission?.(envelope);
    },
    conversationToolsUnavailable: () => undefined,
    requestConversations: async () => ({ conversations: [] }),
    requestConversationClose,
    setStatusLine,
    readStatusLine,
  };
  const host = {
    state: "idle",
    statusExtSnapshot: () => ({ engine: "antigravity" }),
    statusSnapshot: () => ({ agent_id: config.agent_id, persona: config.persona, state: "idle" as const }),
    run: async () => {
      await exercise?.(hostOptions.toolDescriptors as ToolDescriptor[], linkTools);
    },
    setPendingPermission: () => {},
    setPendingQuestion: () => {},
    activeInterAgentTurnToken: () => "turn-1",
    beginPermissionWaitLease: () => null,
    endPermissionWaitLease: () => {},
  };

  await runAntigravityCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ ...config }),
    createServerLink: (_url, _agentId, options) => {
      expect(options.stateSheet).toBe("v1");
      expect(options.panels).toBe("v1");
      expect(options.panelCatalog).toBe("v2");
      expect(options.sheetMatter).toBe("v1");
      onPermission = (envelope) => {
        requestedApproval(envelope.payload.tool_name);
        queueMicrotask(() => options.onPermissionDecision?.({
          request_id: String(envelope.payload.request_id), allow: false,
        }));
      };
      queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
      return link as never;
    },
    createHost: (_config, options) => {
      hostOptions = options as unknown as Record<string, unknown>;
      return host as never;
    },
  });
  return { link, descriptors: hostOptions.toolDescriptors as ToolDescriptor[], setStatusLine, readStatusLine, requestedApproval, requestConversationClose };
}

describe("Antigravity CLI status line composition (issue 482)", () => {
  testStatusLineContract(compose);

  it("does not reach the link with an invalid input", async () => {
    const { descriptors, setStatusLine, readStatusLine } = await compose();

    const set = await descriptors.find((d) => d.name === "set_status_line")!.handler({ text: 7 });
    const read = await descriptors.find((d) => d.name === "read_status_line")!.handler({});

    expect(set.isError).toBe(true);
    expect(read.isError).toBe(true);
    expect(setStatusLine).not.toHaveBeenCalled();
    expect(readStatusLine).not.toHaveBeenCalled();
  });
});

it("routes conversation close through the operator broker", async () => {
  const fixture = await compose(async (tools) => {
    const signal = new AbortController().signal;
    expect(tools.filter(d => d.name === "list_conversations")).toHaveLength(1);
    expect(tools.filter(d => d.name === "close_conversation")).toHaveLength(1);
    const close = tools.find(d => d.name === "close_conversation")!;
    expect((await close.handler({ conversation_id: "cid" }, { signal })).isError).toBe(true);
  });
  expect(fixture.requestedApproval).toHaveBeenCalledWith("mcp__kaoiro__close_conversation");
  expect(fixture.requestConversationClose).not.toHaveBeenCalled();
});

it("binds work tools and action markers to the live link (issue 1597)", async () => {
  let outcome: unknown = "not run";
  await compose(async (tools, linkTools) => {
    outcome = await expectLinkToolsReachLink(linkTools, tools, tools.map((d) => d.name), true)
      .then(() => "ok", (error: unknown) => error);
  });
  expect(outcome).toBe("ok");
});

it("adds the state sheet tools only on negotiation and asks for no approval", async () => {
  const legacy = await compose();
  const { descriptors, link, requestedApproval } = await compose(undefined, true);
  const names = legacy.descriptors.map(d => d.name);
  expect(descriptors.map(d => d.name).filter(name => !names.includes(name))).toEqual(SHEET_TOOLS);
  await expectSheetTools(link, descriptors, (name, args) =>
    descriptors.find(d => d.name === name)!.handler(args));
  await expectHttpAssignments(link, descriptors);
  expect(requestedApproval).not.toHaveBeenCalled();
});
