import "../../../scripts/test/fixtures/test-isolation.mjs";
// issue #2263: a subagent's frames and requests must not stand for the parent's
// own state. The lists below are what the host publishes: the state, then the
// request IDs of `ext` in brackets.
import { describe, expect, it } from "vitest";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { PermissionBroker, QuestionBroker } from "@kaoiro/agent-common";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { DeliveryPolicyController } from "@kaoiro/wrapper-core";
import { AgentHost } from "../src/host.js";
import type { AgentHostOptions } from "../src/host.js";

const config: WrapperConfig = { agent_id: "test.agent", persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P", server_url: "ws://localhost:4000/wrapper" };
const CHILD = "toolu_parent";
type Hook = (input: never, id: undefined, options: { signal: AbortSignal }) => Promise<unknown>;

/** A host whose SDK stream the test feeds frame by frame. */
async function rig() {
  const published: string[] = [], warnings: string[] = [], results: Record<string, unknown>[] = [], notices: string[] = [], frames: SDKMessage[] = [];
  let wake = () => {}, reportUsage = () => {}, ended = false, index = 0, requests = 0, progress = 0;
  const usageReady = new Promise<void>(resolve => { reportUsage = resolve; });
  let host!: AgentHost, sdk!: Parameters<NonNullable<AgentHostOptions["queryFn"]>>[0], input!: AsyncIterator<SDKUserMessage>;
  const broker = new PermissionBroker({ config, send: () => {}, newId: () => `P${++requests}`, onPendingChange: p => host.setPendingPermission(p) });
  const questions = new QuestionBroker({ config, send: () => {}, newId: () => `Q${++requests}`, onPendingChange: q => host.setPendingQuestion(q) });
  const policy = new DeliveryPolicyController();
  policy.acceptJoin({}, policy.beginJoin());
  host = new AgentHost(config, {
    deliveryPolicy: policy,
    queryFn: args => {
      sdk = args;
      input = (args.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      return Object.assign((async function* () {
        while (!ended) {
          while (frames.length > 0) yield frames.shift()!;
          await new Promise<void>(resolve => { wake = resolve; });
        }
      })(), { interrupt: async () => {}, supportedModels: async () => [], supportedCommands: async () => [],
        getContextUsage: async () => { await usageReady; return { totalTokens: 597_127, maxTokens: 1_000_000, percentage: 60 }; },
      }) as unknown as Query;
    },
    enqueueInjection: async task => { await task(); },
    warn: message => warnings.push(message),
    onTurnProgress: () => { progress++; },
    onSessionLifecycle: kind => { notices.push(kind); },
    onLog: ({ type, payload }) => { if (type === "result") results.push(payload); },
    decidePermission: (tool, value) => broker.decide(tool, value),
    decideQuestion: value => questions.decide(value),
    cancelDecision: (kind, request_id) => kind === "permission"
      ? broker.resolve({ request_id, allow: false }) : questions.resolve({ request_id, cancelled: true } as never),
    onState: ({ state, ext }: Envelope) => {
      const ids = [ext?.pending_permission, ext?.pending_question].map(p => (p as { request_id: string } | undefined)?.request_id);
      published.push(`${state}[${ids.filter(Boolean).join()}]`);
    },
  });
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
  const push = async (frame: object) => { frames.push({ session_id: "s", ...frame } as SDKMessage); wake(); await settle(); };
  const parent = (id: string | null) => ({ parent_tool_use_id: id });
  const call = (tool: string, value: object, signal: AbortSignal) => sdk.options!.canUseTool!(tool, value as never, { signal } as never);
  const running = host.run();
  await settle();
  const r = {
    host, broker, warnings, results, notices, settle, progress: () => progress,
    /** Reports a context use above the work budget, which queues the notice. */
    fillContext: async () => { reportUsage(); await settle(); },
    /** What was published since the last call. */
    seen: () => published.splice(0),
    take: async () => { const next = input.next(); await settle(); return next; },
    init: () => push({ type: "system", subtype: "init" }),
    text: (from: string | null = null, error?: string) => push({ type: "assistant", ...parent(from), message: { content: [{ type: "text", text: "x" }] }, ...(error ? { error } : {}) }),
    use: (id: string, from: string | null = null) => push({ type: "assistant", ...parent(from), message: { content: [{ type: "tool_use", id, name: "Bash", input: {} }] } }),
    done: (id: string, from: string | null = null) => push({ type: "user", ...parent(from), message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } }),
    partial: (from: string | null) => push({ type: "stream_event", ...parent(from), event: { type: "message_start" } }),
    result: (extra: object = {}) => push({ type: "result", subtype: "success", is_error: false, result: "ok", result_index: index++, ...extra }),
    hook: (id: string, prompt: string) => (sdk.options!.hooks!.UserPromptSubmit!.at(-1)!.hooks[0] as unknown as Hook)({ hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: id, prompt } as never, undefined, { signal: new AbortController().signal }),
    open: async (kind: "permission" | "question", signal = new AbortController().signal) => {
      const answer = kind === "permission" ? call("Bash", { command: "x" }, signal) : call("AskUserQuestion", { questions: [] }, signal);
      await settle(); return { answer };
    },
    allow: async (id: string) => { broker.resolve({ request_id: id, allow: true }); await settle(); },
    reply: async (id: string) => { questions.resolve({ request_id: id, answers: {} } as never); await settle(); },
    send: async (text: string) => { await host.send(text); await settle(); },
    stop: async () => { ended = true; wake(); host.close(); await running; },
  };
  return r;
}
type Rig = Awaited<ReturnType<typeof rig>>;
async function atRest(run: (r: Rig) => Promise<void>): Promise<void> {
  const r = await rig();
  try {
    void r.take(); await r.send("first"); await r.init(); await r.text(); await r.result();
    expect(r.seen()).toEqual(["sending[]", "thinking[]", "done[]", "waiting_input[]"]);
    await run(r);
  } finally { await r.stop(); }
}

describe("frames of a subagent (issue #2263)", () => {
  it("leave a resting parent at rest", () => atRest(async r => {
    await r.use("c1", CHILD); await r.done("c1", CHILD); await r.text(CHILD); await r.text(CHILD, "rate_limit");
    expect(r.seen()).toEqual([]);
    expect(r.warnings).toEqual([]);
  }));
  it("leave the parent in its own tool call, and still count as progress", async () => {
    const r = await rig();
    try {
      void r.take(); await r.send("first"); await r.use("root"); r.seen();
      const before = r.progress();
      await r.use("c1", CHILD); await r.done("c1", CHILD); await r.text(CHILD);
      expect(r.seen()).toEqual([]);
      expect(r.progress() - before).toBe(3);
      await r.done("root");
      expect(r.seen()).toEqual(["thinking[]"]);
    } finally { await r.stop(); }
  });
  it.each([[CHILD, false], [null, true]] as const)("give an error class to the parent's result only from its own frame: %s", async (from, own) => {
    const r = await rig();
    try {
      void r.take(); await r.send("first"); await r.text(); await r.text(from, "authentication_failed"); r.seen();
      await r.result({ is_error: true, terminal_reason: "completed" });
      expect(r.results.at(-1)!.error_code).toBe(own ? "authentication_failed" : undefined);
    } finally { await r.stop(); }
  });
  it.each([[CHILD, "sending[]"], [null, "waiting_input[]"]] as const)("do not end the wait for the parent's first frame: partial of %s", (from, last) => atRest(async r => {
    void r.take(); await r.send("second"); await r.init(); await r.partial(from);
    await r.result({ origin: { kind: "task-notification" } });
    expect(r.seen().at(-1)).toBe(last);
  }));
});

describe("a request while no turn is active (issue #2263)", () => {
  it.each([
    ["two permissions, newest first", ["permission", "permission"], ["waiting_permission[P1]", "waiting_permission[P2]"], (r: Rig) => r.allow("P2")],
    ["a question on top of a permission", ["permission", "question"], ["waiting_permission[P1]", "waiting_question[P1,Q2]"], (r: Rig) => r.reply("Q2")],
  ] as const)("publishes what is left: %s", (_name, kinds, opened, settleNewest) => atRest(async r => {
    const first = await r.open(kinds[0]), second = await r.open(kinds[1]);
    expect(r.seen()).toEqual(opened);
    await settleNewest(r);
    expect(r.seen()).toEqual(["waiting_permission[P1]"]);
    await r.allow("P1");
    expect(r.seen()).toEqual(["waiting_input[]"]);
    expect([(await first.answer)!.behavior, (await second.answer)!.behavior]).toEqual(["allow", "allow"]);
    expect(r.warnings).toEqual([]);
  }));
  it("publishes what is left when the SDK cancels one", () => atRest(async r => {
    const cancel = new AbortController(), first = await r.open("permission"), second = await r.open("permission", cancel.signal);
    r.seen(); cancel.abort(); await r.settle();
    expect(r.seen()).toEqual(["waiting_permission[P1]"]);
    await r.allow("P1");
    expect(r.seen()).toEqual(["waiting_input[]"]);
    expect([(await first.answer)!.behavior, (await second.answer)!.behavior]).toEqual(["allow", "deny"]);
  }));
  it("keeps the request on screen over the next init, then shows sending until the parent speaks", () => atRest(async r => {
    await r.open("permission"); void r.take(); await r.send("second"); await r.init();
    expect(r.seen()).toEqual(["waiting_permission[P1]"]);
    await r.allow("P1");
    expect(r.seen()).toEqual(["sending[]"]);
    await r.text();
    expect(r.seen()).toEqual(["thinking[]"]);
  }));
  it("shows sending when it is answered before the next init", () => atRest(async r => {
    await r.open("question"); void r.take(); await r.send("second"); r.seen();
    await r.reply("Q1"); await r.init();
    expect(r.seen()).toEqual(["sending[]"]);
  }));
  it("keeps the state of a parent that went ahead, without the answered ID", () => atRest(async r => {
    await r.open("permission"); void r.take(); await r.send("second"); await r.init(); await r.use("root");
    expect(r.seen()).toEqual(["waiting_permission[P1]", "tool_running[P1]"]);
    await r.allow("P1"); await r.done("root");
    expect(r.seen()).toEqual(["tool_running[]", "thinking[]"]);
  }));
  it("shows sending while a pushed input waits for its hook", () => atRest(async r => {
    void r.take(); await r.send("second"); await r.hook("p2", "second"); await r.init(); await r.text();
    expect(r.host.pushLiveInput({ kind: "fold", text: id => `fold_id: ${id}`, envelopes: [], conversationIds: [] })).toMatchObject({ kind: "pushed" });
    void r.take(); await r.settle(); await r.result(); r.seen();
    expect([r.host.activeInterAgentTurnToken(), r.host.hasPendingPushedReceipt()]).toEqual([null, true]);
    await r.open("permission"); await r.allow("P1");
    expect(r.seen()).toEqual(["waiting_permission[P1]", "sending[]"]);
  }));
  it("shows sending for a queued instruction, but not for a context notice that can be taken back", () => atRest(async r => {
    await r.fillContext();
    expect(r.notices).toContain("threshold_notice");
    r.seen(); await r.open("permission"); await r.allow("P1");
    expect(r.seen()).toEqual(["waiting_permission[P1]", "waiting_input[]"]);
    await r.open("permission"); await r.send("second"); await r.allow("P2");
    expect(r.seen()).toEqual(["waiting_permission[P2]", "sending[]"]);
  }));
  it("leaves a foreign root to its own frames", () => atRest(async r => {
    await r.text(); await r.open("permission"); r.seen();
    await r.allow("P1"); await r.text(CHILD);
    expect(r.seen()).toEqual(["waiting_permission[]"]);
    await r.result();
    expect(r.seen()).toEqual(["done[]", "waiting_input[]"]);
  }));
  it.each(["permission", "question"] as const)("opens nothing for a %s that is already cancelled", kind => atRest(async r => {
    expect((await (await r.open(kind, AbortSignal.abort())).answer)!.behavior).toBe("deny");
    expect(r.seen()).toEqual([]);
    // The broker saw no request: the next one is its first.
    await r.open("permission");
    expect(r.seen()).toEqual(["waiting_permission[P1]"]);
  }));
  it.each(["permission", "question"] as const)("opens nothing for a %s after a fail-stop, also in a live turn", kind => atRest(async r => {
    await r.open("permission"); void r.take(); await r.send("second");
    r.host.failStopForWatchdogAttributionUnknown();
    expect(r.host.activeInterAgentTurnToken()).not.toBeNull();
    r.seen();
    expect((await (await r.open(kind)).answer)!.behavior).toBe("deny");
    await r.allow("P1");
    expect(r.seen()).toEqual([]);
  }));
  it("still takes an answer to a question of the turn that drains after close", () => atRest(async r => {
    void r.take(); await r.send("second"); await r.use("root"); void r.host.close(); r.seen();
    const question = await r.open("question");
    expect(r.seen()).toEqual(["waiting_question[Q1]"]);
    await r.reply("Q1");
    expect((await question.answer)!.behavior).toBe("allow");
    expect(r.seen()).toEqual(["tool_running[]"]);
  }));
  it.each(["permission", "question"] as const)("opens nothing for a %s after close", kind => atRest(async r => {
    await r.open("permission"); await r.host.close(); r.seen();
    expect((await (await r.open(kind)).answer)!.behavior).toBe("deny");
    await r.allow("P1");
    expect(r.seen()).toEqual([]);
  }));
});
