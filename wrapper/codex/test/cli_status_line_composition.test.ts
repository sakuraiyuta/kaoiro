import "../../../scripts/test/fixtures/test-isolation.mjs";
// Issue 482. The status line tools reach Codex through
// `...interAgent.descriptors()` in the production CLI. This composes the real
// CLI around a stand-in link and calls the tool the way the bridge would, so a
// tool that is not in the real composition, or is not wired to the link's
// setStatusLine / readStatusLine, fails here and not only in a unit test of
// InterAgentTool.
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolHost } from "../src/toolhost.js";
import { testStatusLineContract } from "../../agent-common/test/status_line_contract.js";
import { expectLinkToolsReachLink, linkToolStubs } from "../../agent-common/test/link_tool_contract.js";
import { expectRevisionsKeptApart, questionLink } from "../../agent-common/test/question_tool_contract.js";
import {
  expectAssignments, expectSheetTools, SHEET_TOOLS, sheetLink,
} from "../../agent-common/test/state_sheet_contract.js";
import type { Envelope, OperatorAnswers, ToolDescriptor, WrapperConfig } from "@kaoiro/agent-common";
import { runCodexCli } from "../src/cli.js";

const config: WrapperConfig = {
  agent_id: "self.agent",
  persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P",
  server_url: "ws://localhost:4000/wrapper",
};

async function compose(
  exercise?: (tools: ToolDescriptor[], linkTools: ReturnType<typeof linkToolStubs>) => Promise<void>,
  questions = false,
  reserve = false,
  steering = true,
  exchanges = false,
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
    operatorQuestionsAvailable: () => questions,
    requestOperatorQuestion: vi.fn(questionLink(exchanges)),
    permissionSyncPending: () => false,
    close: () => {},
    currentSessionId: () => null,
    send: (envelope: Envelope) => {
      if (envelope.type === "permission_request") onPermission?.(envelope);
    },
    conversationToolsUnavailable: () => undefined,
    requestConversations: async () => ({ conversations: [] }),
    requestConversationClose,
    setStatusLine,
    readStatusLine,
  };
  const wakeForAnswer = vi.fn();
  let instruct!: () => void;
  let rejoin!: () => void;
  const host = {
    wakeForAnswer,
    send: async () => {},
    state: "idle",
    statusExtSnapshot: () => ({}),
    statusSnapshot: () => ({ agent_id: config.agent_id, persona: config.persona, state: "idle" as const }),
    run: async () => {
      if (reserve) {
        const slot = hostOptions.answerSlot as OperatorAnswers;
        instruct();
        expect(slot.wanted()).toBe(false);
        await vi.waitFor(() => expect(wakeForAnswer).toHaveBeenCalledOnce());
        expect(slot.wanted()).toBe(true);
        slot.close();
      }
      await exercise?.(hostOptions.toolDescriptors as ToolDescriptor[], linkTools);
    },
    setPendingPermission: () => {},
  };

  await runCodexCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({ ...config, in_flight_delivery_enabled: steering }),
    createServerLink: (_url, _agentId, options) => {
      rejoin = () => options.onHydration?.(null);
      instruct = () => options.onInstruction?.("instruction", ["image"]);
      expect(options.operatorQuestions).toBe("v1");
      expect(options.operatorQuestionExchanges).toBe("v1");
      expect(options.stateSheet).toBe("v1");
      expect(options.panels).toBe("v1");
      expect(options.panelCatalog).toBe("v2");
      expect(options.sheetMatter).toBe("v1");
      if (questions) options.onOperatorQuestionWaiting?.();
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
    prepareStartup: async () => {},
  });
  return { slot: hostOptions.answerSlot as OperatorAnswers | undefined,
    rejoin, link, hostOptions,
    descriptors: hostOptions.toolDescriptors as ToolDescriptor[], setStatusLine, readStatusLine, requestedApproval, requestConversationClose };
}

describe("Codex CLI status line composition (issue 482)", () => {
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

it("adds question tools and preserves an early notice only on negotiation", async () => {
  const legacy = await compose();
  expect(legacy.slot).toBeUndefined();
  expect(legacy.descriptors).toHaveLength(16);
  const { slot, descriptors, requestedApproval } = await compose(undefined, true);
  expect(slot?.wanted()).toBe(true);
  expect(descriptors).toHaveLength(19);
  const names = legacy.descriptors.map(d => d.name);
  expect(descriptors.map(d => d.name).filter(name => !names.includes(name)))
    .toEqual(["leave_question", "withdraw_question", "my_questions"]);
  const read = await descriptors.find(d => d.name === "my_questions")!.handler({});
  expect(read.isError).not.toBe(true);
  expect(requestedApproval).not.toHaveBeenCalled();
});

it("adds the state sheet tools only on negotiation and asks for no approval", async () => {
  const legacy = await compose();
  const { descriptors, link, requestedApproval } =
    await compose(undefined, false, false, true, false, true);
  const names = legacy.descriptors.map(d => d.name);
  expect(descriptors.map(d => d.name).filter(name => !names.includes(name))).toEqual(SHEET_TOOLS);
  await expectSheetTools(link, descriptors, (name, args) =>
    descriptors.find(d => d.name === name)!.handler(args));
  const host = await ToolHost.listen(descriptors);
  const client = new Client({ name: "test", version: "1" });
  try {
    const bridge = new URL("../dist/bridge.js", import.meta.url);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--input-type=module", "-e", `import { main } from "${bridge.href}"; await main()`],
      env: { KAOIRO_BRIDGE_SOCKET: host.socketPath },
    }));
    const { tools } = await client.listTools();
    await expectAssignments(link, tools, args =>
      client.callTool({ name: "put_panel", arguments: args }));
  } finally {
    await client.close();
    host.close();
  }
  expect(requestedApproval).not.toHaveBeenCalled();
});

it.each([false, true])("never turns a reply into a new question (exchanges %s)", async exchanges => {
  const { descriptors, slot, link } = await compose(undefined, true, false, true, exchanges);
  await expectRevisionsKeptApart(async (name, args) => {
    link.requestOperatorQuestion.mockClear();
    const result = await descriptors.find(d => d.name === name)!.handler(args);
    const { reason, fields } = JSON.parse(result.content[0]!.text);
    return { sent: link.requestOperatorQuestion.mock.calls, reason, fields };
  }, exchanges);
  slot!.close();
});

it("reserves priority before host.send sees an operator attachment", async () => {
  await compose(undefined, true, true);
});

it("keeps the input gates and retries lost reports without steering", async () => {
  const { slot, rejoin, link, hostOptions } = await compose(undefined, true, false, false);
  expect(hostOptions.operatorSteer).toBeUndefined();
  expect(hostOptions.interAgentSteer).toBeUndefined();
  expect((hostOptions.permissionSyncPending as () => boolean)()).toBe(false);
  expect((hostOptions.liveInputBlocked as () => boolean)()).toBe(false);
  link.requestOperatorQuestion.mockRejectedValueOnce(new Error("lost"));
  slot!.accepted("question");
  await Promise.resolve();
  rejoin();
  expect(link.requestOperatorQuestion.mock.calls).toEqual([
    ["accepted", { question_id: "question" }],
    ["accepted", { question_id: "question" }],
  ]);
  slot!.close();
});
