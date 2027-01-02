import "../../../scripts/test/fixtures/test-isolation.mjs";
// Issue 482. In the production Claude CLI the two status line tools reach the
// server link through providers that `cli.ts` hands to `InterAgentTool`. Both
// providers are optional in the type, so leaving one out compiles, and every
// Claude agent would then answer "wrapper is not connected to a server". This
// composes the real CLI around a stand-in link and calls the tools the way the
// SDK MCP server would, so a missing provider fails here and not only in a unit
// test that builds its own `InterAgentTool`.
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { testStatusLineContract } from "../../agent-common/test/status_line_contract.js";
import { expectLinkToolsReachLink, linkToolStubs } from "../../agent-common/test/link_tool_contract.js";
import { expectRevisionsKeptApart, questionLink } from "../../agent-common/test/question_tool_contract.js";
import {
  expectAssignments, expectSheetTools, SHEET_TOOLS, sheetLink,
} from "../../agent-common/test/state_sheet_contract.js";
import type { ToolDescriptor, WrapperConfig } from "@kaoiro/agent-common";
import { ServerLink } from "@kaoiro/wrapper-core";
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
  settings: {
    allowed?: string[]; work?: boolean; delivery?: boolean;
    questions?: boolean; empty?: boolean; exchanges?: boolean; sheets?: boolean;
  } = {},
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
  const link = {
    ...linkTools,
    ...sheetLink(settings.sheets === true, settings.sheets === true, true),
    operatorQuestionsAvailable: () => settings.questions === true,
    requestOperatorQuestion: vi.fn(questionLink(settings.exchanges === true)),
    workControlSupported: () => settings.work ?? true,
    deliveryModes: () => settings.delivery === false ? null : {},
    requestWorkOpResult: vi.fn(async (_input: unknown) => ({ error: "unknown_operation" })),
    requestDeliveryStatus: vi.fn(async (input: { turn_number?: number }) =>
      input.turn_number ? { delivery_status: { status: "expired" } } : { delivery: {} }),
    close: () => {},
    currentSessionId: () => null,
    send: () => {},
    setStatusLine,
    readStatusLine,
  };
  let instruction: (() => void) | undefined;
  let notice!: () => void;
  let rejoin!: () => void;
  let reserve!: () => Promise<unknown>;
  let checkQueue: (() => Promise<void>) | undefined;
  const host = { send: async () => {}, wakeForAnswer: () => {},
    canPushLiveInput: () => false, canFoldLiveInput: () => false,
    state: "idle",
    statusExtSnapshot: () => ({}),
    statusSnapshot: () => ({ agent_id: config.agent_id, persona: config.persona, state: "idle" as const }),
    run: async () => { await checkQueue?.(); await exercise?.(wired, exposed, linkTools); },
  };
  let descriptors!: ToolDescriptor[];
  let wired: ToolDescriptor[] = [];
  let exposed: string[] = [];
  let extras: string[] = [];
  let allowed: string[] | undefined;
  let sdk!: ReturnType<typeof buildKaoiroMcpServer>;

  // Each simulated CLI runs in this test process and adds a SIGINT handler.
  const signals = process.listeners("SIGINT");
  await runClaudeCli({
    parseCliArgs: () => ({ configPath: "test" }),
    loadConfig: () => ({
      ...config,
      ...(settings.allowed ? { allowed_tools: settings.allowed } : {}),
    }),
    createServerLink: (_url, _agentId, options) => {
      expect(options.operatorQuestions).toBe("v1");
      expect(options.operatorQuestionExchanges).toBe("v1");
      expect(options.stateSheet).toBe("v1");
      expect(options.panels).toBe("v1");
      expect(options.panelCatalog).toBe("v2");
      expect(options.sheetMatter).toBe("v1");
      instruction = () => options.onInstruction?.("queued", ["file"]);
      notice = () => options.onOperatorQuestionWaiting?.();
      rejoin = () => options.onHydration?.(null);
      if (settings.questions && !settings.empty) notice();
      queueMicrotask(() => options.onPersonaPrompt?.("system prompt"));
      return link as never;
    },
    createHost: (_cfg, options) => {
      allowed = options.queryOptions?.allowedTools;
      if (settings.questions) checkQueue = async () => {
        const slot = options.answerSlot!;
        if (!settings.empty) {
          expect(slot.wanted()).toBe(true);
          instruction!();
          expect(slot.wanted()).toBe(false);
          slot.close();
          return;
        }
        expect(slot.wanted()).toBe(false);
        rejoin();
        expect(slot.wanted()).toBe(false);
        expect(link.requestOperatorQuestion).not.toHaveBeenCalled();
        notice();
        expect(slot.wanted()).toBe(true);
        instruction!();
        expect(slot.wanted()).toBe(false);
        await vi.waitFor(() => expect(slot.wanted()).toBe(true));
        await reserve();
        expect(slot.wanted()).toBe(false);
        link.requestOperatorQuestion.mockResolvedValueOnce({
          ok: false, reason: "question_change_unconfirmed",
        });
        slot.accepted("lost");
        await Promise.resolve();
        rejoin();
        expect(link.requestOperatorQuestion.mock.calls).toEqual([
          ["accepted", { question_id: "lost" }],
          ["accepted", { question_id: "lost" }],
        ]);
        slot.close();
      };
      else expect(options.answerSlot).toBeUndefined();
      return host as never;
    },
    buildMcpServer: (actualInterAgent, claudeOnly = [], resolveOrigin) => {
      reserve = () => claudeOnly.find(t =>
        t.descriptor.name === "request_session_reset")!.descriptor.handler({ mode: "new" });
      extras = claudeOnly.map((item) => item.descriptor.name);
      descriptors = kaoiroToolDescriptors(actualInterAgent);
      wired = actualInterAgent.descriptors();
      exposed = kaoiroToolDescriptors(actualInterAgent, claudeOnly).map((d) => d.name);
      sdk = buildKaoiroMcpServer(actualInterAgent, claudeOnly, resolveOrigin);
      return sdk;
    },
  }).finally(() => {
    for (const listener of process.listeners("SIGINT")) {
      if (!signals.includes(listener)) process.off("SIGINT", listener);
    }
  });
  return {
    descriptors, setStatusLine, readStatusLine, wired, exposed, extras,
    sdk, allowed, link,
  };
}

describe("Claude CLI status line composition (issue 482)", () => {
  testStatusLineContract(compose);

});

it("binds work tools and action markers to the live link (issue 1597)", async () => {
  let outcome: unknown = "not run";
  await compose(async (wired, exposed, linkTools) => {
    outcome = await expectLinkToolsReachLink(linkTools, wired, exposed, true)
      .then(() => "ok", (error: unknown) => error);
  });
  expect(outcome).toBe("ok");
});

async function connect(settings?: Parameters<typeof compose>[1]) {
  const cli = await compose(undefined, settings);
  const server = cli.sdk.instance;
  const replies: Record<string, any>[] = [];
  const transport: Parameters<typeof server.connect>[0] = {
    start: async () => {},
    close: async () => {},
    send: async (msg) => { replies.push(msg); },
  };
  await server.connect(transport);
  onTestFinished(() => server.close());
  const request = async (method: string, params: Record<string, unknown>) => {
    const id = replies.length + 1;
    transport.onmessage!({ jsonrpc: "2.0", id, method, params });
    await vi.waitFor(() => expect(replies).toHaveLength(id));
    return replies[id - 1]!;
  };
  const call = (name: string, args: Record<string, unknown>) =>
    request("tools/call", { name, arguments: args });
  return { ...cli, request, call, transport };
}

it("registers exactly the shared and Claude-only descriptors on the SDK", async () => {
  const { wired, exposed, extras, request } = await connect();
  const expected = [...wired.map((d) => d.name), ...extras].sort();
  const reply = await request("tools/list", {});
  const names = reply.result.tools.map((t: { name: string }) => t.name);
  expect(names.sort()).toEqual(expected);
  expect(exposed.sort()).toEqual(expected);
  expect(names).toEqual(expect.arrayContaining([
    "work_status", "work_op_result", "delivery_status", "receive_held_input",
  ]));
});

it("auto-allows the three reads unless an explicit list replaces the defaults", async () => {
  const { allowed } = await compose();
  expect(allowed?.sort()).toEqual([
    "Read", "Grep", "Glob", "LS", "NotebookRead",
    ...[
      "list_agents", "list_conversations", "whoami", "set_status_line",
      "read_status_line", "raise_action_needed", "withdraw_action_needed",
      "receive_held_input", "work_status", "work_op_result", "delivery_status",
    ].map((name) => "mcp__kaoiro__" + name),
  ].sort());
  for (const override of [[], ["mcp__kaoiro__work_status"]]) {
    const cli = await compose(undefined, { allowed: [...override] });
    expect(cli.allowed).toEqual(override);
  }
});

it("keeps empty joins idle, defers for reset and resends lost reports", async () => {
  await compose(undefined, { questions: true, empty: true });
});

it("exposes and auto-allows question tools only on a supporting join", async () => {
  const base = await compose();
  const { request, call, link, allowed } = await connect({ questions: true });
  const names = ["leave_question", "withdraw_question", "my_questions"];
  const reply = await request("tools/list", {});
  expect(base.exposed).toHaveLength(16);
  expect(reply.result.tools.map((t: ToolDescriptor) => t.name).sort())
    .toEqual([...base.exposed, ...names].sort());
  expect(allowed).toEqual([...base.allowed!, ...names.map(n => "mcp__kaoiro__" + n)]);
  for (const override of [[], ["Read"]]) {
    const cli = await compose(undefined, { questions: true, allowed: [...override] });
    expect(cli.allowed).toEqual(override);
  }
  await call("my_questions", {});
  expect(link.requestOperatorQuestion).toHaveBeenCalledWith("read", {});
});

it("exposes and auto-allows the state sheet tools only on a supporting join", async () => {
  const base = await compose();
  const { request, call, link, allowed } = await connect({ sheets: true });
  const { tools } = (await request("tools/list", {})).result;
  const names = tools.map((t: ToolDescriptor) => t.name);
  expect(names.sort()).toEqual([...base.exposed, ...SHEET_TOOLS].sort());
  expect(allowed).toEqual([...base.allowed!, ...SHEET_TOOLS.map(n => "mcp__kaoiro__" + n)]);
  for (const override of [[], ["Read"]]) {
    const cli = await compose(undefined, { sheets: true, allowed: [...override] });
    expect(cli.exposed).toEqual(expect.arrayContaining(SHEET_TOOLS));
    expect(cli.allowed).toEqual(override);
  }
  await expectSheetTools(link, tools, async (name, args) => (await call(name, args)).result);
  await expectAssignments(link, tools, async args => (await call("put_panel", args)).result);
});

it("does not send a queued panel cancelled through the SDK", async () => {
  const { link, transport, call } = await connect({ sheets: true });

  // Keep the real sheet queue. Only the Phoenix replies are under test control.
  type Reply = (body: unknown) => void;
  const replies = new Map<string, Reply>();
  const sent: string[] = [];
  const push = (event: string) => {
    const handlers = new Map<string, Reply>();
    return {
      receive(status: string, reply: Reply) {
        handlers.set(status, reply);
        if (status === "ok") replies.set(event, reply);
        return this;
      },
      trigger(status: string, body: unknown) { handlers.get(status)?.(body); },
    };
  };
  const socket = {
    connect() {}, disconnect() {}, onOpen() {}, onClose() {}, onError() {},
    isConnected: () => true,
    channel: () => ({
      state: "joined", on() {}, leave() {}, join: () => push("join"),
      push(event: string) { sent.push(event); return push(event); },
    }),
  };
  const server = new ServerLink(config.server_url, config.agent_id, {
    personaId: "p", stateSheet: "v1", panels: "v1",
  }, () => socket as never);
  onTestFinished(() => server.close());
  replies.get("join")!({ state_sheet: "v1", panels: "v1" });
  link.requestStateSheet.mockImplementation(
    server.requestStateSheet.bind(server),
  );

  const target = "none:room:lobby";
  const first = call("report_state", { target, revision: 0, reached: "Built" });
  await vi.waitFor(() => expect(sent).toEqual(["report_state"]));
  transport.onmessage!({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "put_panel", arguments: {
      target, panel_revision: 0, title: "Plan", blocks: [{ text: "Test" }],
    } },
  });
  const requests = link.requestStateSheet.mock;
  await vi.waitFor(() => expect(requests.calls[1]?.[0]).toBe("put_panel"));
  expect(sent).toEqual(["report_state"]);
  expect(requests.calls[1]![2]?.aborted).not.toBe(true);
  transport.onmessage!({
    jsonrpc: "2.0", method: "notifications/cancelled",
    params: { requestId: 2, reason: "interrupt" },
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  replies.get("report_state")!({ version: "0", revision: 1 });
  expect((await first).result.isError).not.toBe(true);
  expect(sent).toEqual(["report_state"]);
  expect(requests.calls[1]![2]?.aborted).toBe(true);
  await expect(requests.results[1]!.value).resolves.toEqual({
    ok: false, reason: "sheet_not_saved",
  });
});

it("refuses a misspelled sheet field in the SDK and sends nothing", async () => {
  const { request, call, link } = await connect({ sheets: true });
  const report = { target: "none:room:lobby", revision: 2, reached: "Built" };
  const step = { name: "Test", state: "done" };
  for (const [name, args, field] of [
    ["report_state", { ...report, nex: "lost" }, "nex"],
    ["report_state", { ...report, couse: [] }, "couse"],
    ["report_state", { ...report, agent_id: "other" }, "agent_id"],
    ["put_panel", { target: report.target, panel_revision: 0, title: "x",
      blocks: [{ text: "x" }], agent_id: "other" }, "agent_id"],
    ["sheet_target", { include_pane: true }, "include_pane"],
    ["sheet_target", { include_roe: true }, "include_roe"],
    ["report_state", { ...report, next: null }, "next"],
    ["report_state", { ...report, course: null }, "course"],
    ["report_state", { ...report, course: [{ ...step, stage: "x" }] }, "stage"],
  ] as const) {
    const { result } = await call(name, args);
    expect(result.isError, field).toBe(true);
    expect(result.content[0].text).toContain(field);
  }
  expect(link.requestStateSheet).not.toHaveBeenCalled();
  const { tools } = (await request("tools/list", {})).result;
  for (const name of SHEET_TOOLS) {
    expect(tools.find((t: ToolDescriptor) => t.name === name).inputSchema.additionalProperties)
      .toBe(false);
  }
});

it("refuses a misspelled question field in the SDK and sends nothing", async () => {
  const { request, call, link } = await connect({ questions: true });
  const content = {
    decision: "d", background: "b", recommendation: "r", waiting: true, meanwhile: "m",
  };
  const question_id = "ee8da41d-0a96-4a56-b3e2-4b416bb95a3c";
  for (const [name, args, field] of [
    ["leave_question", { ...content, needed_byy: "Friday" }, "needed_byy"],
    ["withdraw_question", { question_id, reason: "Done", revison: 2 }, "revison"],
    ["my_questions", { id: question_id }, "id"],
  ] as const) {
    const { result } = await call(name, args);
    expect(result.isError, field).toBe(true);
    expect(result.content[0].text).toContain(`"${field}"`);
  }
  expect(link.requestOperatorQuestion).not.toHaveBeenCalled();
  const { tools } = (await request("tools/list", {})).result;
  for (const name of ["leave_question", "withdraw_question", "my_questions"]) {
    expect(tools.find((t: ToolDescriptor) => t.name === name).inputSchema.additionalProperties)
      .toBe(false);
  }
});

it.each([false, true])("never turns a reply into a new question in the SDK (exchanges %s)", async exchanges => {
  const { call, link } = await connect({ questions: true, exchanges });
  await expectRevisionsKeptApart(async (name, args) => {
    link.requestOperatorQuestion.mockClear();
    const { result } = await call(name, args);
    const { reason, fields } = JSON.parse(result.content[0].text);
    return { sent: link.requestOperatorQuestion.mock.calls, reason, fields };
  }, exchanges);
});

it("routes work reads and reports server refusals through the SDK", async () => {
  const { link, call } = await connect();
  const pair = { conversation_id: "c", turn_number: 1 };
  const op = { operation_id: "op" };
  const read = async (name: string, input: Record<string, unknown>) => {
    const { result } = await call(name, input);
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0].text);
  };
  expect(await read("work_status", {})).toEqual({ works: [] });
  expect(await read("work_status", { work_id: "w" })).toEqual({ works: [] });
  expect(await read("work_op_result", op)).toEqual({ error: "unknown_operation" });
  expect(await read("delivery_status", {})).toEqual({ delivery: {} });
  expect(await read("delivery_status", pair)).toEqual({
    delivery_status: { status: "expired" },
  });
  // The SDK strips unknown keys before invoking the shared strict parser.
  expect(await read("work_status", { workId: "w" })).toEqual({ works: [] });
  expect(await read("delivery_status", { conversationId: "c", turnNumber: 1 }))
    .toEqual({ delivery: {} });
  expect(link.requestWorkStatus.mock.calls).toEqual([[{}], [{ work_id: "w" }], [{}]]);
  expect(link.requestWorkOpResult.mock.calls).toEqual([[op]]);
  expect(link.requestDeliveryStatus.mock.calls).toEqual([[{}], [pair], [{}]]);

  link.requestWorkStatus.mockRejectedValueOnce(new Error("work_not_authorized"));
  const { result } = await call("work_status", { work_id: "other" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("work_not_authorized");
});

it("rejects incomplete and invalid work arguments before transport", async () => {
  const { link, call } = await connect();
  for (const [name, args] of [
    ["work_status", { work_id: "" }],
    ["work_op_result", {}],
    ["delivery_status", { conversation_id: "c" }],
    ["delivery_status", { turn_number: 1 }],
    ["delivery_status", { conversation_id: "c", turn_number: 0 }],
  ] as const) {
    const response = await call(name, args);
    expect(response.error !== undefined || response.result.isError === true).toBe(true);
  }
  expect(link.requestWorkStatus).not.toHaveBeenCalled();
  expect(link.requestWorkOpResult).not.toHaveBeenCalled();
  expect(link.requestDeliveryStatus).not.toHaveBeenCalled();
});

it.each([[true, false], [false, true], [false, false]])(
  "checks work (%s) and delivery (%s) independently",
  async (work, delivery) => {
    const { link, call } = await connect({ work, delivery });
    for (const [name, args, available] of [
      ["work_status", {}, work],
      ["work_op_result", { operation_id: "op" }, work],
      ["delivery_status", {}, delivery],
    ] as const) {
      const { result } = await call(name, args);
      if (available) expect(result.isError).not.toBe(true);
      else {
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          error: "work_control_unavailable", send_not_attempted: true,
        });
      }
    }
    expect(link.requestWorkStatus).toHaveBeenCalledTimes(work ? 1 : 0);
    expect(link.requestWorkOpResult).toHaveBeenCalledTimes(work ? 1 : 0);
    expect(link.requestDeliveryStatus).toHaveBeenCalledTimes(delivery ? 1 : 0);
  },
);
