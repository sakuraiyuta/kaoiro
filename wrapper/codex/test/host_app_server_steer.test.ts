import "../../../scripts/test/fixtures/test-isolation.mjs";
import { DeliveryPolicyController } from "@kaoiro/wrapper-core";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { OperatorAnswers, type Envelope, type WrapperConfig } from "@kaoiro/agent-common";
import { CodexHost, type CodexHostOptions } from "../src/host.js";
import { AppServerSession } from "../src/app_server_session.js";
import type { RpcObject } from "../src/app_server_rpc.js";

const config: WrapperConfig = { agent_id: "host-steer", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
  server_url: "ws://unused", model: "gpt-5.6-sol", effort: "high", codex_auth_mode: "chatgpt", codex_chatgpt_plan: "plus" };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn();vi.restoreAllMocks(); });

type SteerReply = (request: RpcObject, reply: (value: unknown) => void, error: (code: number, message: string, data?: unknown) => void) => void;

function legacyDeliveryPolicy() {
  const controller = new DeliveryPolicyController();
  controller.acceptJoin({}, controller.beginJoin());
  return controller;
}

function fixture(optIn = true, extra: Partial<CodexHostOptions> = {},
  launch = config, holdConfig?: Promise<void>) {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdout = new PassThrough(), stderr = new PassThrough(), sent: RpcObject[] = [];
  let number = 0, holdThread = false;
  let holdStart: (() => void) | null = null, holdStarts = false;
  let heldInterrupt: (() => void) | null = null, holdInterrupts = false;
  let onSteer: SteerReply = (request, reply) => reply({ turnId: (request.params as { expectedTurnId: string }).expectedTurnId });
  const send = (value: unknown) => stdout.write(JSON.stringify(value) + "\n");
  const stdin = new Writable({ write(chunk, _encoding, cb) {
    const request = JSON.parse(String(chunk)) as RpcObject;sent.push(request);
    const reply = (result: unknown) => send({ id: request.id, result });
    if (request.method === "initialize") reply({ userAgent: "test/0.156.1" });
    if (request.method === "thread/start" && !holdThread) reply({ thread: { id: "thread" }, model: "gpt-5.6-sol", reasoningEffort: "medium" });
    if (request.method === "account/rateLimits/read") send({ id: request.id, error: { code: -32600, message: "no account" } });
    if (request.method === "config/read") {
      const read = () => reply({ config: { model_reasoning_effort: "low" } });
      if (holdConfig) void holdConfig.then(read);
      else read();
    }
    if (request.method === "turn/start") {
      number += 1;
      const id = `turn-${number}`;
      const respond = () => { reply({ turn: { id } });send({ method: "turn/started", params: { threadId: "thread", turn: { id } } }); };
      if (holdStarts) holdStart = respond; else respond();
    }
    if (request.method === "turn/steer") onSteer(request, reply, (code, message, data) =>
      send({ id: request.id, error: { code, message, ...(data === undefined ? {} : { data }) } }));
    if (request.method === "turn/interrupt") {
      const finish = () => { reply({});send({ method: "turn/completed", params: { threadId: "thread", turn: { id: `turn-${number}`, status: "interrupted" } } }); };
      if (holdInterrupts) heldInterrupt = finish; else finish();
    }
    cb();
  } });
  Object.assign(child, { stdin, stdout, stderr, exitCode: null, signalCode: null });
  const exit = () => {
    if (child.exitCode !== null) return;
    Object.assign(child, { exitCode: 0 });child.emit("exit", 0, null);stdout.end();stderr.end();queueMicrotask(() => child.emit("close", 0, null));
  };
  stdin.on("finish", exit);child.kill = vi.fn(() => { exit();return true; });
  const logs: Envelope[] = [], rejected: Envelope[] = [];
  let available = true, syncPending = false, blocked = false;
  const options: CodexHostOptions = { deliveryPolicy: legacyDeliveryPolicy(), appendSystemPrompt: "PERSONA",
    appServerSessionFactory: options => AppServerSession.create({ ...options, transport: { spawnChild: () => child, shutdownTimeoutMs: 100 } }),
    onState: () => {}, onLog: e => logs.push(e), onInstructionRejected: e => rejected.push(e),
    permissionSyncPending: () => syncPending, liveInputBlocked: () => blocked, ...extra };
  if (optIn) options.operatorSteer = { available: () => available };
  const host = new CodexHost(launch, options);
  const running = host.run();cleanup.push(async () => { host.close();await running; });
  const byMethod = (method: string) => sent.filter(r => r.method === method);
  const texts = (method: string) => byMethod(method).map(r => (r.params as { input: { text: string }[] }).input[0]?.text);
  const system = () => logs.flatMap(e => (e.payload as { kind?: string; text?: string }).kind === "system" ? [(e.payload as { text: string }).text] : []);
  const operator = (text: string, intent: "early" | "normal" = "early", attachmentIds?: string[]) =>
    host.send(text, attachmentIds, undefined, undefined, { source: "operator", intent });
  const terminal = (status = "completed") => send({ method: "turn/completed", params: { threadId: "thread", turn: { id: `turn-${number}`, status } } });
  const inputItem = (clientId: string) => send({ method: "item/started", params: { threadId: "thread", turnId: `turn-${number}`,
    item: { type: "userMessage", id: `u-${clientId}`, clientId, content: [] } } });
  const completedItem = (clientId: string, text: string) => send({ method: "item/completed", params: { threadId: "thread", turnId: `turn-${number}`,
    item: { type: "userMessage", id: `u-${clientId}`, clientId, content: [{ type: "text", text }] } } });
  const clientId = (index: number) => (byMethod("turn/steer")[index]?.params as { clientUserMessageId: string }).clientUserMessageId;
  return { host, running, sent, logs, rejected, send, exit, byMethod, texts, system, operator, terminal, inputItem, completedItem, clientId,
    get number() { return number; },
    set onSteer(fn: SteerReply) { onSteer = fn; },
    set holdThread(value: boolean) { holdThread = value; },
    set holdStarts(value: boolean) { holdStarts = value; },
    set holdInterrupts(value: boolean) { holdInterrupts = value; },
    releaseInterrupt() { const release = heldInterrupt;heldInterrupt = null;release?.(); },
    releaseStart() { const release = holdStart;holdStart = null;release?.(); },
    set available(value: boolean) { available = value; }, set syncPending(value: boolean) { syncPending = value; },
    set blocked(value: boolean) { blocked = value; } };
}

async function running(f: ReturnType<typeof fixture>) {
  await f.operator("BASE", "normal");
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(1));
  await vi.waitFor(() => expect(f.host.state).not.toBe("idle"));
}

const turnChanged = (_: RpcObject, __: (value: unknown) => void, error: (code: number, message: string) => void) =>
  error(-32600, "no active turn to steer");

const iaHooks = () => ({ admit: () => null, onAdmit: () => {}, onPrecondition: () => false,
  onResponse: () => {}, onItem: () => {}, onTerminal: () => {}, onSettle: () => {} });

it("T15: IA may overtake peer roots twice; operator steering keeps its queue guard", async () => {
  const f = fixture(true, { interAgentSteer: { available: () => true } });
  await running(f);
  for (let index = 0; index < 3; index += 1) await f.host.send(`ROOT-${index}`, undefined, [`cid-${index}`], `root-${index}`);
  await f.operator("OPERATOR EARLY");
  expect(f.byMethod("turn/steer")).toHaveLength(0);
  expect(f.system()).toContain("Operator input queued for the next turn (behind_earlier_input).");
  // The operator fallback is also a real queued operator input, and must block IA.
  expect(await f.host.steerInterAgentInput("PEER BLOCKED", iaHooks(), "blocked"))
    .toEqual({ kind: "queued", reason: "behind_earlier_input" });
});

it("T15b: a write counts once even when three peer roots are waiting", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } }); await running(f);
  for (let index = 0; index < 3; index += 1) await f.host.send(`ROOT-${index}`, undefined, [`cid-${index}`], `root-${index}`);
  for (let index = 0; index < 2; index += 1) {
    expect((await f.host.steerInterAgentInput(`EARLY-${index}`, iaHooks(), `early-${index}`)).kind).toBe("sent");
  }
  expect(await f.host.steerInterAgentInput("THIRD", iaHooks(), "third")).toEqual({ kind: "queued", reason: "overtake_budget" });
  expect(f.byMethod("turn/steer")).toHaveLength(2);
});

it("T15c: a peer root that starts waiting mid-turn does not charge earlier steers", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } }); await running(f);
  expect((await f.host.steerInterAgentInput("BEFORE", iaHooks(), "before")).kind).toBe("sent");
  await f.host.send("ROOT", undefined, ["cid"], "root");
  for (let index = 0; index < 2; index += 1) {
    expect((await f.host.steerInterAgentInput(`AFTER-${index}`, iaHooks(), `after-${index}`)).kind).toBe("sent");
  }
  expect(f.byMethod("turn/steer")).toHaveLength(3);
});

it("T15d: the overtake budget belongs to the token and is reset at terminal", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } }); await running(f);
  await f.host.send("ROOT-1", undefined, ["cid-1"], "root-1");
  await f.host.send("ROOT-2", undefined, ["cid-2"], "root-2");
  for (let index = 0; index < 2; index += 1) await f.host.steerInterAgentInput(`OLD-${index}`, iaHooks(), `old-${index}`);
  f.terminal(); await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  expect(f.texts("turn/start")[1]).toBe("ROOT-1");
  for (let index = 0; index < 2; index += 1) {
    expect((await f.host.steerInterAgentInput(`NEW-${index}`, iaHooks(), `new-${index}`)).kind).toBe("sent");
  }
});

it("T15e: protocol-uncertain writes consume the same overtake budget", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } }); await running(f);
  await f.host.send("ROOT", undefined, ["cid"], "root");
  f.onSteer = (_request, reply) => reply({ turnId: "wrong-turn" });
  for (let index = 0; index < 2; index += 1) await f.host.steerInterAgentInput(`UNCERTAIN-${index}`, iaHooks(), `uncertain-${index}`);
  await new Promise(resolve => setImmediate(resolve));
  expect(await f.host.steerInterAgentInput("THIRD", iaHooks(), "third")).toEqual({ kind: "queued", reason: "overtake_budget" });
});

it.each(["synthetic", "placeholder"] as const)("T12: a queued %s input still blocks IA", async kind => {
  const f = fixture(false, { interAgentSteer: { available: () => true } }); await running(f);
  if (kind === "synthetic") await f.host.send("NOTICE");
  else expect(f.host.createInterAgentPlaceholder("placeholder", 1)).toBe(true);
  expect(await f.host.steerInterAgentInput("EARLY", iaHooks(), "early")).toEqual({ kind: "queued", reason: "behind_earlier_input" });
});

function supportingPolicy() {
  const controller = new DeliveryPolicyController();
  const join = controller.beginJoin();
  controller.acceptJoin({ delivery_policy: "v1" }, join);
  controller.apply({ revision: 1, policy: "on" }, join);
  return { controller, off: () => controller.apply({ revision: 2, policy: "off" }, join),
    on: () => controller.apply({ revision: 3, policy: "on" }, join) };
}

it.each(["operator", "peer"] as const)("fences %s at the final commit after turn/start readiness changes", async source => {
  const policy = supportingPolicy();
  const f = fixture(true, { deliveryPolicy: policy.controller, interAgentSteer: { available: () => true } });
  f.holdStarts = true;
  await f.operator("BASE", "normal");
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(1));
  const admitted = vi.fn(() => null);
  const hooks = { admit: admitted, onAdmit: vi.fn(), onPrecondition: () => false,
    onResponse: vi.fn(), onItem: vi.fn(), onTerminal: vi.fn(), onSettle: vi.fn() };
  const pending = source === "operator" ? f.operator("OFF ROOT")
    : f.host.steerInterAgentInput("OFF PEER", hooks, "off-peer");
  await new Promise(resolve => setImmediate(resolve));
  expect(f.byMethod("turn/steer")).toHaveLength(0);
  policy.off();
  f.releaseStart(); f.holdStarts = false;
  const outcome = await pending;
  expect(f.byMethod("turn/steer")).toHaveLength(0);
  expect(admitted).not.toHaveBeenCalled();
  expect(hooks.onAdmit).not.toHaveBeenCalled();
  if (source === "peer") {
    expect(outcome).toEqual({ kind: "queued", reason: "local_policy_disabled" });
    await f.host.send("OFF PEER", undefined, ["cid"], "root");
  } else expect(f.system()).toContain("Operator input queued for the next turn (local_policy_disabled).");
  policy.on();
  f.terminal();
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  expect(f.texts("turn/start")).toEqual(["BASE", source === "operator" ? "OFF ROOT" : "OFF PEER"]);
  await f.operator("NEW ON");
  expect(f.byMethod("turn/steer")).toHaveLength(1);
  f.inputItem(f.clientId(0)); f.terminal();
});

it.each([["IA", 3, "inter_agent_steer_cap"], ["overtake", 2, "overtake_budget"]] as const)(
  "keeps the %s write budget across off and a later on", async (kind, limit, reason) => {
    const policy = supportingPolicy();
    const f = fixture(false, { deliveryPolicy: policy.controller, interAgentSteer: { available: () => true } });
    await running(f);
    if (kind === "overtake") await f.host.send("ROOT", undefined, ["cid"], "root");
    for (let index = 0; index < limit; index++) {
      expect((await f.host.steerInterAgentInput(`EARLY-${index}`, iaHooks(), `early-${index}`)).kind).toBe("sent");
    }
    policy.off(); policy.on();
    expect(await f.host.steerInterAgentInput("AFTER ON", iaHooks(), "after-on"))
      .toEqual({ kind: "queued", reason });
    expect(f.byMethod("turn/steer")).toHaveLength(limit);
  },
);

it("keeps an already started peer RPC owned across off, including late corroboration", async () => {
  const policy = supportingPolicy();
  const f = fixture(false, { deliveryPolicy: policy.controller, interAgentSteer: { available: () => true } });
  await running(f);
  let respond!: (value: unknown) => void;
  f.onSteer = (_request, reply) => { respond = reply; };
  const settled = vi.fn(), hooks = { admit: () => null, onAdmit: vi.fn(), onPrecondition: () => false,
    onResponse: vi.fn(), onItem: vi.fn(), onTerminal: vi.fn(), onSettle: settled };
  expect(await f.host.steerInterAgentInput("ACCEPTED", hooks, "accepted")).toMatchObject({ kind: "sent" });
  policy.off();
  f.completedItem("accepted", "ACCEPTED"); f.terminal();
  respond({ turnId: "turn-1" });
  await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
  expect(settled.mock.calls[0]?.slice(2, 5)).toEqual([{ kind: "A" }, true, "written"]);
  expect(f.texts("turn/start")).toEqual(["BASE"]);
  expect(f.byMethod("turn/steer")).toHaveLength(1);
});

it.each([
  "clean", "queued operator", "operator steer", "peer steer", "question",
  "permission", "interrupt",
])(
  "settles a peer root with %s", async (mode) => {
    const states: Envelope[] = [];
    const f = fixture(true, {
      onState: e => states.push(e),
      interAgentSteer: { available: () => true },
    });
    const origins = () => states.filter(e => e.state === "waiting_input")
      .map(e => e.ext.turn_origin);
    await f.host.send("PEER", undefined, ["cid"], "peer");
    await vi.waitFor(() => expect(f.texts("turn/start")).toEqual(["PEER"]));
    if (mode === "operator steer") {
      await f.operator("LIVE");
      expect(f.texts("turn/steer")).toEqual(["LIVE"]);
      f.inputItem(f.clientId(0));
    } else if (mode === "peer steer") {
      const id = "kaoiro-ia-steer:peer";
      const hooks = { ...iaHooks(), onItem: vi.fn() };
      const steer = await f.host.steerInterAgentInput("LIVE", hooks, id);
      expect(steer).toMatchObject({ kind: "sent", batchId: id });
      f.completedItem(id, "LIVE");
      await vi.waitFor(() => expect(hooks.onItem).toHaveBeenCalledOnce());
    } else if (mode === "question") {
      f.host.setPendingQuestion({ request_id: "q", questions: [], ts: "now" });
      f.host.setPendingQuestion(null);
    } else if (mode === "permission") {
      f.host.setPendingPermission({ request_id: "p", tool_name: "Bash", ts: "now" });
      f.host.setPendingPermission(null);
    }
    if (mode === "queued operator") await f.operator("NEXT", "normal");
    if (mode === "interrupt") {
      await f.host.interrupt();
      expect(f.byMethod("turn/interrupt")).toHaveLength(1);
    } else {
      f.terminal();
    }
    const expected = ["operator steer", "question", "interrupt"].includes(mode)
      ? undefined : "peer";
    await vi.waitFor(() => expect(origins()).toEqual([expected]));
    if (mode !== "queued operator") await f.operator("NEXT", "normal");
    await vi.waitFor(() => expect(f.texts("turn/start")).toEqual(["PEER", "NEXT"]));
    f.terminal();
    await vi.waitFor(() => expect(origins()).toEqual([expected, undefined]));
    if (mode === "clean") {
      await f.host.send("AUTO");
      await vi.waitFor(() => expect(f.texts("turn/start"))
        .toEqual(["PEER", "NEXT", "AUTO"]));
      f.terminal();
      await vi.waitFor(() => expect(origins()).toEqual([expected, undefined, undefined]));
    }
  },
);

it("steers an operator input into the running turn and reports inclusion", async () => {
  const f = fixture();
  await running(f);
  await f.operator("STEER");
  expect(f.byMethod("turn/steer")).toHaveLength(1);
  expect(f.byMethod("turn/steer")[0]?.params).toMatchObject({ threadId: "thread", expectedTurnId: "turn-1" });
  f.inputItem(f.clientId(0));
  f.terminal();
  await vi.waitFor(() => expect(f.system()).toContain("Operator input was included in the running turn."));
  expect(f.system()).toContain("Operator input accepted into the running turn.");
  expect(f.texts("turn/start")).toEqual(["BASE"]);
});

it("attaches IA to the current turn only after admission and correlates the completed item text", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } });
  await running(f);
  const events: string[] = [];
  const hooks = {
    admit: () => null,
    onAdmit: () => events.push("write"),
    onPrecondition: (_token: string, id: string, arrival: number) => f.host.createInterAgentPlaceholder(id, arrival),
    onResponse: (_token: string, _id: string, response: { kind: string }) => events.push(`response:${response.kind}`),
    onItem: () => events.push("item"),
    onTerminal: () => events.push("terminal"),
    onSettle: (_token: string, _id: string, response: { kind: string }, observed: boolean) => events.push(`settle:${response.kind}:${observed}`),
  };
  const result = await f.host.steerInterAgentInput("PEER BODY", hooks, "kaoiro-ia-steer:test");
  expect(result).toMatchObject({ kind: "sent", batchId: "kaoiro-ia-steer:test" });
  await vi.waitFor(() => expect(events).toContain("response:A"));
  f.completedItem("wrong-client", "PEER BODY");
  await new Promise(resolve => setImmediate(resolve));
  expect(events).not.toContain("item");
  f.completedItem("kaoiro-ia-steer:test", "PEER BODY");
  f.terminal();
  await vi.waitFor(() => expect(events).toContain("settle:A:true"));
  expect(events).toEqual(["write", "response:A", "item", "terminal", "settle:A:true"]);
  expect(f.texts("turn/start")).toEqual(["BASE"]);
});

it("inserts an exceptional fallback slot at its original arrival before later input", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } });
  await running(f);
  await f.operator("LATER ROOT", "normal");
  expect(f.host.createInterAgentPlaceholder("exceptional", 1.5)).toBe(true);
  expect(f.host.replaceInterAgentPlaceholder("exceptional", "EXCEPTIONAL FALLBACK", ["cid"], "fallback-token")).toBe(true);
  f.terminal();
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  expect(f.texts("turn/start")[1]).toContain("EXCEPTIONAL FALLBACK");
  f.terminal();
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(3));
  expect(f.texts("turn/start")[2]).toContain("LATER ROOT");
  expect(f.host.pendingInterAgentPlaceholderCount).toBe(0);
});

it("reconciles a response arriving after terminal without a second turn-end callback", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } });
  await running(f);
  let replyAfterTerminal: ((value: unknown) => void) | undefined;
  f.onSteer = (_request, reply) => { replyAfterTerminal = reply; };
  const events: string[] = [];
  await f.host.steerInterAgentInput("PEER BODY", {
    admit: () => null, onAdmit: () => events.push("write"),
    onPrecondition: (_token, id, arrival) => f.host.createInterAgentPlaceholder(id, arrival),
    onResponse: (_token, _id, response) => events.push(`response:${response.kind}`),
    onItem: () => events.push("item"),
    onTerminal: () => events.push("terminal"),
    onSettle: (_token, _id, response, observed) => events.push(`settle:${response.kind}:${observed}`),
  }, "kaoiro-ia-steer:late");
  f.completedItem("kaoiro-ia-steer:late", "PEER BODY");
  f.terminal();
  await vi.waitFor(() => expect(events).toContain("terminal"));
  expect(events).not.toContain("settle:A:true");
  replyAfterTerminal?.({ turnId: "turn-1" });
  await vi.waitFor(() => expect(events).toContain("settle:A:true"));
  expect(events).toEqual(["write", "item", "terminal", "response:A", "settle:A:true"]);
});

it("a completed item with the right client ID but wrong text cannot authorize IA", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } });
  await running(f);
  const item = vi.fn(), settle = vi.fn();
  await f.host.steerInterAgentInput("PEER BODY", {
    admit: () => null, onAdmit: () => {},
    onPrecondition: (_token, id, arrival) => f.host.createInterAgentPlaceholder(id, arrival),
    onResponse: () => {}, onItem: item,
    onTerminal: () => {}, onSettle: settle,
  }, "kaoiro-ia-steer:conflict");
  f.completedItem("kaoiro-ia-steer:conflict", "WRONG BODY");
  f.completedItem("kaoiro-ia-steer:conflict", "PEER BODY");
  f.terminal();
  await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
  expect(item).not.toHaveBeenCalled();
  expect(settle.mock.calls[0]?.[5]).toBe(true);
});

it("limits IA to three writes while preserving the common eight-write cap", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } });
  await running(f);
  const hooks = { admit: () => null, onAdmit: () => {},
    onPrecondition: (_token: string, id: string, arrival: number) => f.host.createInterAgentPlaceholder(id, arrival),
    onResponse: () => {}, onItem: () => {}, onTerminal: () => {}, onSettle: () => {} };
  for (let index = 0; index < 3; index += 1) {
    expect((await f.host.steerInterAgentInput(`PEER ${index}`, hooks, `kaoiro-ia-steer:${index}`)).kind).toBe("sent");
  }
  expect(await f.host.steerInterAgentInput("PEER 3", hooks, "kaoiro-ia-steer:3"))
    .toEqual({ kind: "queued", reason: "inter_agent_steer_cap" });
  expect(f.byMethod("turn/steer")).toHaveLength(3);
});

it("holds a rejected IA steer at its arrival position before later root input", async () => {
  const f = fixture(false, { interAgentSteer: { available: () => true } });
  await running(f);
  f.onSteer = turnChanged;
  const batchId = "kaoiro-ia-steer:rejected";
  await f.host.steerInterAgentInput("PEER BODY", {
    admit: () => null, onAdmit: () => {},
    onPrecondition: (_token, id, arrival) => f.host.createInterAgentPlaceholder(id, arrival),
    onResponse: () => {}, onItem: () => {}, onTerminal: () => {},
    onSettle: () => expect(f.host.replaceInterAgentPlaceholder(batchId, "PEER ROOT", ["cid"], "root-token")).toBe(true),
  }, batchId);
  await f.operator("LATER", "normal");
  f.terminal();
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  f.terminal();
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(3));
  expect(f.texts("turn/start")).toEqual(["BASE", "PEER ROOT", "LATER"]);
});

it("AC-1: after a P response a later operator input queues behind the placeholder (P -> op2 -> T)", async () => {
  const f = fixture();
  await running(f);
  f.onSteer = turnChanged;
  await f.operator("OP1");
  await f.operator("OP2");
  expect(f.byMethod("turn/steer")).toHaveLength(1);
  f.terminal();
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  f.terminal();
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(3));
  expect(f.texts("turn/start")).toEqual(["BASE", "OP1", "OP2"]);
  expect(f.byMethod("turn/steer")).toHaveLength(1);
});

it("AC-1: a contradicting input item removes the placeholder and op2 goes next (P -> op2 -> O -> T)", async () => {
  const f = fixture();
  await running(f);
  f.onSteer = turnChanged;
  await f.operator("OP1");
  await f.operator("OP2");
  f.inputItem(f.clientId(0));
  f.terminal();
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  expect(f.texts("turn/start")).toEqual(["BASE", "OP2"]);
  expect(f.byMethod("turn/steer")).toHaveLength(1);
  expect(f.system()).toContain("Operator input delivery is unknown (protocol_contradiction); it will not be re-sent.");
});

it("a V response is never resubmitted and does not hold a later input", async () => {
  const f = fixture();
  await running(f);
  let first = true;
  f.onSteer = (request, reply) => {
    reply({ turnId: first ? "turn-other" : (request.params as { expectedTurnId: string }).expectedTurnId });first = false;
  };
  await f.operator("OP1");
  await f.operator("OP2");
  expect(f.byMethod("turn/steer")).toHaveLength(2);
  f.inputItem(f.clientId(1));
  f.terminal();
  await vi.waitFor(() => expect(f.system()).toContain("Operator input delivery is unknown (protocol_violation); it will not be re-sent."));
  expect(f.texts("turn/start")).toEqual(["BASE"]);
});

it("R3 must 2: with the echo present but permission sync pending, nothing is steered", async () => {
  const f = fixture();
  await running(f);
  f.syncPending = true;
  await f.operator("WAIT");
  expect(f.byMethod("turn/steer")).toHaveLength(0);
  expect(f.system()).toContain("Operator input queued for the next turn (pending_settings).");
  f.syncPending = false;
  await f.operator("LATER");
  expect(f.byMethod("turn/steer")).toHaveLength(0);
  expect(f.system()).toContain("Operator input queued for the next turn (behind_earlier_input).");
});

it("re-evaluates every guard at the commit point after waiting for the start response", async () => {
  for (const change of ["reserve", "interrupt"] as const) {
    const f = fixture();
    f.holdStarts = true;
    await f.operator("BASE", "normal");
    await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(1));
    const pending = f.operator("DURING");
    await new Promise(resolve => setImmediate(resolve));
    if (change === "reserve") f.blocked = true;
    else void f.host.interrupt().catch(() => {});
    f.releaseStart();
    await pending;
    expect(f.byMethod("turn/steer"), change).toHaveLength(0);
    await f.host.close();
  }
});

it("a pending session-reset notice keeps later operator input off the running turn", async () => {
  const f = fixture();
  await running(f);
  await f.host.send("RESET FAILED", undefined, undefined, undefined, { source: "reset_notice" });
  await f.operator("AFTER");
  expect(f.byMethod("turn/steer")).toHaveLength(0);
  expect(f.system()).toContain("Operator input queued for the next turn (reset_pending).");
});

it("settles once when a disconnect overlaps close", async () => {
  const f = fixture();
  await running(f);
  f.onSteer = () => {};
  const pending = f.operator("LOST");
  await vi.waitFor(() => expect(f.byMethod("turn/steer")).toHaveLength(1));
  f.exit();
  f.host.close();
  await pending;
  await vi.waitFor(() => expect(f.system().filter(t => t.startsWith("Operator input delivery is unknown"))).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(f.system().filter(t => t.startsWith("Operator input"))).toEqual(["Operator input delivery is unknown (connection); it will not be re-sent."]);
});

it("queues input with attachments, and never steers with the opt-in unavailable or for normal intent", async () => {
  const f = fixture();
  await running(f);
  await f.operator("WITH IMAGE", "early", ["upload-1"]);
  expect(f.system()).toContain("Operator input queued for the next turn (attachments_not_steerable).");
  await f.operator("NORMAL", "normal");
  const g = fixture(false);
  await running(g);
  await g.operator("NO OPT-IN");
  expect(f.byMethod("turn/steer")).toHaveLength(0);
  expect(g.byMethod("turn/steer")).toHaveLength(0);
});

it("rechecks the echo at the commit point and caps steers per turn", async () => {
  const f = fixture();
  await running(f);
  f.available = false;
  await f.operator("NO ECHO");
  expect(f.byMethod("turn/steer")).toHaveLength(0);
  expect(f.system()).toContain("Operator input queued for the next turn (operator_steer_unavailable).");
  const g = fixture();
  await running(g);
  for (let i = 0; i < 9; i += 1) await g.operator(`S${i}`);
  expect(g.byMethod("turn/steer")).toHaveLength(8);
  expect(g.system()).toContain("Operator input queued for the next turn (steer_cap).");
});

it("G5: a pending model or effort keeps operator input off the running turn", async () => {
  for (const change of ["model", "effort"] as const) {
    const f = fixture();
    await running(f);
    if (change === "model") await f.host.setModel("gpt-5.6-sol");
    else await f.host.setEffort("low");
    await f.operator(`AFTER ${change}`);
    expect(f.byMethod("turn/steer"), change).toHaveLength(0);
    expect(f.system()).toContain("Operator input queued for the next turn (pending_settings).");
  }
});

it("after a foreign turn the next dispatch fails closed and settles every queued entry once", async () => {
  for (const head of ["ia", "operator"] as const) {
    const starts = vi.fn(), ends = vi.fn(), finals = vi.fn();
    const f = fixture(true, { onTurnStart: starts, onTurnEnd: ends, onTurnFinalized: finals });
    await running(f);
    f.send({ method: "turn/started", params: { threadId: "thread", turn: { id: "foreign-1" } } });
    await vi.waitFor(() => expect(f.system()).toContain(
      "The app-server ran a turn this wrapper did not start; steering and new turns are stopped pending operator recovery."));
    const ia = (token: string) => f.host.send(`IA ${token}`, undefined, [`cid-${token}`], token);
    if (head === "ia") { await ia("ia-1");await f.operator("OP", "normal");await ia("ia-2"); }
    else { await f.operator("OP", "normal");await ia("ia-1");await ia("ia-2"); }
    f.terminal();
    await vi.waitFor(() => expect(finals.mock.calls.map(([x]) => x.turnToken)).toEqual(expect.arrayContaining(["ia-1", "ia-2"])));
    await new Promise(resolve => setTimeout(resolve, 50));
    const count = (spy: typeof starts, token: string) => spy.mock.calls.filter(([x]) => x.turnToken === token).length;
    for (const token of ["ia-1", "ia-2"]) {
      expect(count(starts, token), `${head} start ${token}`).toBe(0);
      expect(count(ends, token), `${head} end ${token}`).toBe(1);
      expect(count(finals, token), `${head} final ${token}`).toBe(1);
    }
    expect(f.texts("turn/start"), head).toEqual(["BASE"]);
    expect(f.byMethod("turn/steer")).toHaveLength(0);
    expect(f.host.state, `${head} host state`).toBe("error");
    for (const token of ["ia-1", "ia-2"]) {
      const [end] = ends.mock.calls.filter(([x]) => x.turnToken === token).map(([x]) => x);
      expect(end, `${head} end ${token}`).not.toHaveProperty("terminal");
      expect(end?.error?.detail, `${head} end ${token}`).toContain("did not start");
    }
  }
});

it("fences a foreign turn with IA steering enabled and operator steering disabled", async () => {
  const ends = vi.fn();
  const f = fixture(false, { interAgentSteer: { available: () => true }, onTurnEnd: ends });
  await running(f);
  f.send({ method: "turn/started", params: { threadId: "thread", turn: { id: "foreign-1" } } });
  await vi.waitFor(() => expect(f.system()).toContain(
    "The app-server ran a turn this wrapper did not start; steering and new turns are stopped pending operator recovery."));
  await f.host.send("IA", undefined, ["cid-ia"], "ia-1");
  f.terminal();
  await vi.waitFor(() => expect(ends.mock.calls.map(([end]) => end.turnToken)).toContain("ia-1"));
  expect(f.byMethod("turn/start")).toHaveLength(1);
});


it("a later operator steer cannot overtake a queued peer root", async () => {
  const f = fixture(true, { interAgentSteer: { available: () => true } });
  await running(f);
  await f.host.send("EARLIER PEER ROOT", undefined, ["peer-cid"], "peer-root-token");
  await f.operator("LATER OPERATOR");
  expect(f.byMethod("turn/steer")).toHaveLength(0);
});

it("a later peer steer cannot overtake a queued operator root", async () => {
  const f = fixture(true, { interAgentSteer: { available: () => true } });
  await running(f);
  await f.operator("EARLIER OPERATOR ROOT", "normal");
  const result = await f.host.steerInterAgentInput("LATER PEER", {
    admit: () => null, onAdmit: () => {},
    onPrecondition: (_token, id, arrival) => f.host.createInterAgentPlaceholder(id, arrival),
    onResponse: () => {}, onItem: () => {},
    onTerminal: () => {}, onSettle: () => {},
  }, "kaoiro-ia-steer:later-peer");
  expect(result).toMatchObject({ kind: "queued", reason: "behind_earlier_input" });
  expect(f.byMethod("turn/steer")).toHaveLength(0);
});

it("a conflicting IA item after precondition rejection releases its placeholder", async () => {
  const f = fixture(true, { interAgentSteer: { available: () => true } });
  await running(f);
  f.onSteer = turnChanged;
  let conflict = false;
  await f.host.steerInterAgentInput("PEER BODY", {
    admit: () => null, onAdmit: () => {},
    onPrecondition: (_token, id, arrival) => f.host.createInterAgentPlaceholder(id, arrival),
    onResponse: () => {}, onItem: () => {}, onTerminal: () => {},
    onSettle: (_token, id, _response, _observed, _write, itemConflict) => {
      conflict = itemConflict;
      f.host.removeInterAgentPlaceholder(id);
    },
  }, "kaoiro-ia-steer:review-conflict");
  await vi.waitFor(() => expect(f.byMethod("turn/steer")).toHaveLength(1));
  f.completedItem("kaoiro-ia-steer:review-conflict", "WRONG BODY");
  await f.operator("LATER ROOT", "normal");
  f.terminal();
  await vi.waitFor(() => expect(conflict).toBe(true));
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  expect(f.texts("turn/start")).toEqual(["BASE", "LATER ROOT"]);
});

it("G-a: an operator input arriving while an interrupt is in flight is queued as turn_ending, not steered", async () => {
  const f = fixture();
  await running(f);
  await f.operator("BARRIER");
  expect(f.byMethod("turn/steer")).toHaveLength(1);
  f.inputItem(f.clientId(0));
  f.holdInterrupts = true;
  const interrupted = f.host.interrupt();
  await vi.waitFor(() => expect(f.byMethod("turn/interrupt")).toHaveLength(1));
  await f.operator("AFTER INTERRUPT");
  expect(f.byMethod("turn/steer")).toHaveLength(1);
  expect(f.system()).toContain("Operator input queued for the next turn (turn_ending).");
  f.releaseInterrupt();
  await interrupted;
  await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  expect(f.texts("turn/start")).toEqual(["BASE", "AFTER INTERRUPT"]);
});

const pendingRow = () => ({ row: {} as Envelope, images: false, waiting: true });
const sendRow = (f: ReturnType<typeof fixture>, text: string, row: ReturnType<typeof pendingRow>, intent: "early" | "normal", ids?: string[]) =>
  f.host.send(text, ids, undefined, undefined, { source: "operator", intent, pendingRow: row });

it("a row waits through an interrupt until its own turn starts; a refused input's row does not", async () => {
  const f = fixture(), rows = [pendingRow(), pendingRow(), pendingRow()] as const;await running(f);
  await sendRow(f, "SAME", rows[0], "normal");await sendRow(f, "SAME", rows[1], "normal");
  await sendRow(f, "REFUSED", rows[2], "normal", ["unknown"]);
  expect(rows.map(row => row.waiting)).toEqual([true, true, false]);
  await f.host.interrupt();await vi.waitFor(() => expect(f.byMethod("turn/start")).toHaveLength(2));
  expect(rows.map(row => row.waiting)).toEqual([false, true, false]);
});

it("a steered row stops waiting at the write, and waits again only when the input is requeued", async () => {
  const f = fixture(), taken = pendingRow(), requeued = pendingRow(), atReplay: boolean[] = [];await running(f);
  await sendRow(f, "TAKEN", taken, "early");let refuse!: () => void;
  f.onSteer = (request, reply, error) => { refuse = () => turnChanged(request, reply, error); };
  const sending = sendRow(f, "REQUEUED", requeued, "early");
  await vi.waitFor(() => expect(f.byMethod("turn/steer")).toHaveLength(2));expect(requeued.waiting).toBe(false);
  refuse();await sending;f.host.scheduleHistoryReplay(async () => { atReplay.push(taken.waiting, requeued.waiting); });
  f.terminal();await vi.waitFor(() => expect(f.texts("turn/start")).toEqual(["BASE", "REQUEUED"]));
  expect(atReplay).toEqual([false, true]);expect(requeued.waiting).toBe(false);
});

it("holds a rejected IA steer until settlement even after its slot is removed", async () => {
  const f = fixture(true, { interAgentSteer: { available: () => true } });
  await running(f);
  f.onSteer = turnChanged;
  const rejected = "kaoiro-ia-steer:pending";
  await f.host.steerInterAgentInput("FIRST", {
    ...iaHooks(),
    onPrecondition: (_token, id, arrival) =>
      f.host.createInterAgentPlaceholder(id, arrival),
  }, rejected);
  await vi.waitFor(() => expect(f.host.pendingInterAgentPlaceholderCount).toBe(1));
  f.host.removeInterAgentPlaceholder(rejected);
  expect(await f.host.steerInterAgentInput("SECOND", iaHooks(), "next"))
    .toEqual({ kind: "queued", reason: "behind_earlier_input" });
  expect(f.texts("turn/steer")).toEqual(["FIRST"]);
  f.terminal();
});

function pause() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const questionId = "ed9db22f-1413-43ad-b11d-fb9ed8c5a116";
const answer = (comment: string, id = questionId) => ({
  id, state: "answered", delivery: "handed_over",
  content: { decision: "Which?" }, answer: { comment, option: null },
});

function questions(extra: Partial<CodexHostOptions> = {},
  launch = config, holdConfig?: Promise<void>) {
  const claims: (() => Promise<ReturnType<typeof answer> | null>)[] = [];
  const reports: string[] = [], revisions: unknown[] = [];
  let requests = 0, refuse = false;
  const slot = new OperatorAnswers({
    operatorQuestionsAvailable: () => true,
    requestOperatorQuestion: async (action, payload) => {
      if (action === "accepted") {
        reports.push(String(payload?.question_id));
        revisions.push(payload?.revision);
        if (refuse) return { ok: false, reason: "question_change_unconfirmed" };
        return { ok: true, value: {} };
      }
      expect(action).toBe("claim");
      requests++;
      return { ok: true, value: { question: await claims.shift()?.() ?? null } };
    },
  }, () => f.host.wakeForAnswer(), () => false);
  const f = fixture(true, { answerSlot: slot,
    interAgentSteer: { available: () => true }, ...extra }, launch, holdConfig);
  const order = () => f.texts("turn/start").map(t => t?.split("\n").at(-1));
  const seen = (...want: string[]) =>
    vi.waitFor(() => expect(order()).toEqual(want), { interval: 5 });
  return { f, slot, reports, revisions, order, seen,
    get requests() { return requests; },
    set refuse(value: boolean) { refuse = value; },
    offer(...rows: typeof claims) { claims.push(...rows); slot.notice(); },
    peer: (t: string) => f.host.send(t, undefined, ["c"], t),
  };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

it("wakes at rest and retries only the report after rejoin", async () => {
  const r = questions();
  await running(r.f);
  r.f.terminal();
  await vi.waitFor(() => expect(r.f.host.state).toBe("waiting_input"));
  r.refuse = true;
  r.offer(async () => answer("WINNER"));
  await vi.waitFor(() => expect(r.reports).toEqual([questionId]));
  r.refuse = false;
  r.slot.rejoined();
  r.f.terminal();
  await vi.waitFor(() => expect(r.requests).toBe(2));
  r.slot.rejoined();
  expect(r.reports).toEqual([questionId, questionId]);
  expect(r.order()).toEqual(["BASE", "WINNER"]);
  expect(r.f.logs.filter(e => JSON.stringify(e).includes("WINNER"))
    .map(e => e.payload)).toEqual([{ kind: "user", text: r.f.texts("turn/start")[1] }]);
});

it("starts a turn for a counter-question and reports its revision", async () => {
  const r = questions();
  await running(r.f);
  const row = { id: questionId, state: "open", revision: 2, content: { decision: "Which?" },
    exchanges: [{ text: "OLD", delivery: "accepted", reply: "So" },
      { text: "WHY", delivery: "handed_over", reply: null }] };
  r.offer(async () => row as never, async () => answer("DECIDED"));
  r.f.terminal();
  await r.seen("BASE", "WHY");
  r.f.terminal();
  await r.seen("BASE", "WHY", "DECIDED");
  await vi.waitFor(() => expect(r.reports).toEqual([questionId, questionId]));
  expect(r.revisions).toEqual([2, undefined]);
});

it("runs history, notices and earlier instructions first, then alternates with peers", async () => {
  const r = questions();
  await running(r.f);
  const history: number[] = [];
  r.f.host.scheduleHistoryReplay(async () => { history.push(r.requests); });
  await r.peer("P1");
  await r.f.operator("OP", "normal");
  await r.f.host.send("NOTICE");
  await r.peer("P2");
  await r.peer("P3");
  const id = "ee8da41d-0a96-4a56-b3e2-4b416bb95a3c";
  r.offer(async () => answer("ONE"), async () => answer("TWO", id));
  const want = ["BASE"];
  for (const text of ["P1", "OP", "NOTICE", "ONE", "P2", "TWO", "P3"]) {
    r.f.terminal();
    want.push(text);
    await r.seen(...want);
  }
  expect(history).toEqual([0]);
  expect(r.reports).toEqual([questionId, id]);
});

it("claims again when a new notice beats an empty reply", async () => {
  const r = questions(), gate = pause();
  r.offer(async () => { await gate.wait; return null; });
  await vi.waitFor(() => expect(r.requests).toBe(1));
  r.offer(async () => answer("NEW"));
  gate.release();
  await r.seen("NEW");
  expect(r.requests).toBe(2);
});

it("queues early input behind the claim even across an interrupt", async () => {
  const r = questions(), gate = pause();
  r.offer(async () => { await gate.wait; return answer("FIRST"); });
  await vi.waitFor(() => expect(r.requests).toBe(1));
  await r.f.operator("EARLY");
  expect(await r.f.host.steerInterAgentInput("PEER", iaHooks(), "before"))
    .toMatchObject({ kind: "queued", reason: "idle" });
  await r.peer("PEER");
  await r.f.host.interrupt();
  gate.release();
  await r.seen("FIRST");
  r.f.terminal();
  await r.seen("FIRST", "EARLY");
  r.f.terminal();
  await r.seen("FIRST", "EARLY", "PEER");
  expect(r.f.texts("turn/steer")).toEqual([]);
});

it("waits for an unsettled steer and its fallback before claiming", async () => {
  const r = questions();
  await running(r.f);
  let refuse!: () => void;
  r.f.onSteer = (q, reply, error) => { refuse = () => turnChanged(q, reply, error); };
  const steer = r.f.operator("STEER");
  await vi.waitFor(() => expect(r.f.texts("turn/steer")).toEqual(["STEER"]));
  r.offer(async () => answer("AFTER"));
  r.f.terminal();
  await vi.waitFor(() => expect(r.f.host.activeInterAgentTurnToken()).toBeNull());
  expect(r.requests).toBe(0);
  refuse();
  await steer;
  await r.seen("BASE", "STEER");
  r.f.terminal();
  await r.seen("BASE", "STEER", "AFTER");
});

it("retains the mark during sync and reset until the retry timer", async () => {
  const r = questions();
  await running(r.f);
  r.f.syncPending = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    r.offer(async () => answer("OPEN"));
    r.f.terminal();
    await tick();
    expect(r.requests).toBe(0);
    r.f.syncPending = false;
    r.f.blocked = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.requests).toBe(0);
    r.f.blocked = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.requests).toBe(1);
  } finally { vi.useRealTimers(); }
  await r.seen("BASE", "OPEN");
});

it("leaves the answer kept during a permission block", async () => {
  const r = questions({ permissionSyncSupported: true, permissionGateTimeoutMs: 10 });
  await running(r.f);
  r.f.terminal();
  await vi.waitFor(() => expect(r.f.host.state).toBe("waiting_input"));
  r.offer(async () => answer("OPEN"));
  await tick();
  expect(r.requests).toBe(0);
  await r.f.host.setPermission({ revision: 1, requested: {
    sandbox: "workspace-write", network_access: false,
  } });
  await r.seen("BASE", "OPEN");
});

it("releases the slot after ten seconds and appends a late answer once", async () => {
  const r = questions(), gate = pause();
  await running(r.f);
  await r.peer("P1");
  await r.peer("P2");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    r.offer(async () => { await gate.wait; return answer("LATE"); });
    r.f.terminal();
    await tick();
    await vi.advanceTimersByTimeAsync(9999);
    expect(r.order()).toEqual(["BASE"]);
    expect(r.requests).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
  } finally { vi.useRealTimers(); }
  await r.seen("BASE", "P1");
  gate.release();
  await tick();
  r.f.terminal();
  await r.seen("BASE", "P1", "P2");
  r.f.terminal();
  await r.seen("BASE", "P1", "P2", "LATE");
  r.f.terminal();
  await vi.waitFor(() => expect(r.requests).toBe(2));
  expect(r.order()).toEqual(["BASE", "P1", "P2", "LATE"]);
  expect(r.reports).toEqual([questionId]);
});

it("reprepares changed settings before writing the answer only once", async () => {
  const { effort: _effort, ...launch } = config;
  const gate = pause(), sync = vi.fn(async () => {});
  const r = questions({ waitForPermissionSync: sync }, launch, gate.wait);
  await r.f.host.setModel("gpt-6-astra");
  r.offer(async () => answer("ONCE"));
  await vi.waitFor(() => expect(r.f.byMethod("config/read").length).toBeGreaterThan(0));
  await r.f.host.setModel("gpt-5.6-sol");
  await r.f.host.setEffort("low");
  const before = sync.mock.calls.length;
  gate.release();
  await vi.waitFor(() => expect(r.reports).toEqual([questionId]));
  expect(sync.mock.calls.length - before).toBeGreaterThan(1);
  expect(r.f.byMethod("turn/start")[0]?.params)
    .toMatchObject({ model: "gpt-5.6-sol", effort: "low" });
  expect(r.order()).toEqual(["ONCE"]);
});

it.each(["invalid", "missing"])("does not accept a %s turn/start reply", async mode => {
  const r = questions();
  r.f.holdStarts = true;
  r.offer(async () => answer("LOST"));
  await r.seen("LOST");
  if (mode === "invalid") {
    r.f.send({ id: r.f.byMethod("turn/start")[0]!.id, result: { turn: {} } });
  } else r.f.exit();
  await vi.waitFor(() => expect(r.f.host.activeInterAgentTurnToken()).toBeNull());
  expect(r.order()).toEqual(["LOST"]);
  expect(r.reports).toEqual([]);
});

it("closes a waiting claim immediately without using the reply", async () => {
  const r = questions(), gate = pause();
  r.offer(async () => { await gate.wait; return answer("LATE"); });
  await vi.waitFor(() => expect(r.requests).toBe(1));
  r.f.host.close();
  await r.f.running;
  gate.release();
  await tick();
  expect(r.order()).toEqual([]);
  expect(r.reports).toEqual([]);
}, 2000);

it("keeps a placeholder ahead of a waiting answer", async () => {
  const r = questions();
  await running(r.f);
  expect(r.f.host.createInterAgentPlaceholder("held", 2)).toBe(true);
  r.offer(async () => answer("QUEUED"));
  r.f.terminal();
  await vi.waitFor(() => expect(r.f.host.activeInterAgentTurnToken()).toBeNull());
  expect(r.requests).toBe(0);
  r.f.host.removeInterAgentPlaceholder("held");
  await r.seen("BASE", "QUEUED");
});

it("drops a picked answer interrupted before the write", async () => {
  const gate = pause();
  const sync = vi.fn(() => gate.wait);
  const r = questions({ waitForPermissionSync: sync });
  r.offer(async () => answer("STOP"));
  await vi.waitFor(() => expect(sync).toHaveBeenCalled());
  await r.f.host.interrupt();
  gate.release();
  await vi.waitFor(() => expect(r.requests).toBe(2));
  expect(r.order()).toEqual([]);
  expect(r.reports).toEqual([]);
});

it("allows ordinary operator and peer steers into a started answer turn", async () => {
  const r = questions();
  r.f.holdStarts = true;
  r.offer(async () => answer("FIRST"));
  await r.seen("FIRST");
  expect(r.reports).toEqual([]);
  r.f.releaseStart();
  await vi.waitFor(() => expect(r.reports).toEqual([questionId]));
  await r.f.operator("OP");
  expect(await r.f.host.steerInterAgentInput("PEER", iaHooks(), "later"))
    .toMatchObject({ kind: "sent" });
  expect(r.f.texts("turn/steer")).toEqual(["OP", "PEER"]);
  r.f.terminal();
  await vi.waitFor(() => expect(r.requests).toBe(2));
  expect(r.order()).toEqual(["FIRST"]);
  expect(r.reports).toEqual([questionId]);
});

it("leaves the answer kept after an enforced foreign turn", async () => {
  const r = questions();
  await running(r.f);
  r.f.terminal();
  await vi.waitFor(() => expect(r.f.host.state).toBe("waiting_input"));
  r.f.send({ method: "turn/started", params: {
    threadId: "thread", turn: { id: "foreign" },
  } });
  await vi.waitFor(() => expect(r.f.system().join()).toContain("new turns are stopped"));
  r.offer(async () => answer("KEPT"));
  await tick();
  expect(r.requests).toBe(0);
  expect(r.order()).toEqual(["BASE"]);
  expect(r.reports).toEqual([]);
});

it("leaves the answer kept if an interrupted thread open later fails", async () => {
  const close = vi.spyOn(AppServerSession.prototype, "close");
  const r = questions();
  r.f.holdThread = true;
  await r.f.operator("BASE", "normal");
  await vi.waitFor(() => expect(r.f.byMethod("thread/start")).toHaveLength(1));
  await r.f.host.interrupt();
  await vi.waitFor(() => expect(r.f.host.state).toBe("waiting_input"));
  r.f.send({ id: r.f.byMethod("thread/start")[0]!.id,
    error: { code: -32600, message: "rejected" } });
  await vi.waitFor(() => expect(close).toHaveBeenCalled());
  await close.mock.results[0]!.value;
  await tick();
  r.offer(async () => answer("KEPT"));
  await tick();
  expect(r.requests).toBe(0);
  expect(r.order()).toEqual([]);
  expect(r.reports).toEqual([]);
});

it("closes the answer slot synchronously on watchdog fail-stop", async () => {
  const r = questions();
  await running(r.f);
  expect(r.f.host.failStopForWatchdogAttributionUnknown()).toBe(true);
  r.slot.notice();
  expect(r.slot.wanted()).toBe(false);
});

it("closes the answer slot if startup throws", async () => {
  const slot = new OperatorAnswers({
    operatorQuestionsAvailable: () => true, requestOperatorQuestion: vi.fn(),
  }, vi.fn(), () => false);
  const host = new CodexHost(config, {
    deliveryPolicy: legacyDeliveryPolicy(), answerSlot: slot,
    onState: vi.fn(), appendSystemPrompt: "PERSONA",
  });
  vi.spyOn(host, "initializeRateLimits").mockRejectedValue(new Error("startup"));
  await expect(host.run()).rejects.toThrow("startup");
  slot.notice();
  expect(slot.wanted()).toBe(false);
});
