import "../../../scripts/test/fixtures/test-isolation.mjs";
import { EventEmitter, once } from "node:events";
import { createConnection } from "node:net";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { access, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selfCommand } from "@kaoiro/wrapper-core";
import { AppServerSession } from "../src/app_server_session.js";
import { ToolHost } from "../src/toolhost.js";
import { BRIDGE_TOOL_TIMEOUT_SEC } from "../src/host.js";
import type { Envelope } from "@kaoiro/agent-common";

const sessions: AppServerSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(s => s.close()));
  // Keep the real socket fixtures disposable even when cleanup is mutated.
  if (vi.isMockFunction(ToolHost.listen)) {
    for (const result of vi.mocked(ToolHost.listen).mock.results) {
      if (result.type !== "return") continue;
      const host = await result.value;
      host.close();
      await rm(dirname(host.socketPath), { recursive: true, force: true });
    }
  }
  vi.restoreAllMocks();
});
function childFixture(closeDelayMs = 0, openDelayMs = 0, servers?: unknown) {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdout = new PassThrough(), stderr = new PassThrough();
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  let fail = false;
  const ignored = new Set<string>();
  const stdin = new Writable({ write(chunk: Buffer, _encoding, cb) {
    const request = JSON.parse(chunk.toString()); sent.push(request);
    if (request.id !== undefined && !ignored.has(request.method)) {
      const reply = () => stdout.write(JSON.stringify(fail || (request.method === "config/read" && servers === undefined) ? { id: request.id, error: { code: -1, message: "fixture failure" } } : {
        id: request.id, result: request.method === "initialize" ? { userAgent: "kaoiro/test" }
          : request.method === "account/rateLimits/read" ? { rateLimits: { limitId: "codex", primary: { usedPercent: 25, windowDurationMins: 300 } } }
          : request.method === "config/read" ? { config: { mcp_servers: servers } }
          : request.method === "turn/start" ? { turn: { id: "turn" } } : { thread: { id: "thread" } },
      }) + "\n");
      if (openDelayMs && (request.method === "thread/start" || request.method === "thread/resume")) setTimeout(reply, openDelayMs);
      else reply();
    }
    cb();
  } });
  Object.assign(child, { stdin, stdout, stderr, exitCode: null, signalCode: null });
  const finish = () => { stdout.end(); stderr.end(); child.emit("close", 0); };
  stdin.on("finish", () => {
    if (closeDelayMs === 0) finish();
    else setTimeout(finish, closeDelayMs);
  });
  return { child, sent, fail() { fail = true; }, ignore(method: string) { ignored.add(method); } };
}
const tool = { name: "probe", description: "probe", inputSchema: { type: "object" }, handler: async () => ({ content: [] }) };

it.each(["start", "resume"].flatMap(action => [undefined, "/tmp/fuji464-private-tool-home"].map(toolHome => ({ action, toolHome }))))("sends the marker policy on thread/$action with toolHome=$toolHome before any turn", async ({ action, toolHome }) => {
  const fixture = childFixture();
  const session = await AppServerSession.create({
    ...(toolHome === undefined ? {} : { toolHome }),
    turnSignal: () => null,
    transport: { spawnChild: () => fixture.child },
  }); sessions.push(session);
  if (action === "start") await session.startThread();
  else await session.resumeThread("existing-thread");
  const open = fixture.sent.find(r => r.method === `thread/${action}`);
  expect((open?.params.config as { shell_environment_policy: { set: Record<string, string> } }).shell_environment_policy.set).toEqual({
    KAOIRO_AGENT: "1", ...(toolHome === undefined ? {} : { CODEX_HOME: toolHome }),
  });
  expect(fixture.sent.some(r => r.method === "turn/start")).toBe(false);
});

it("does not start a turn after native resume rejects the policy", async () => {
  const fixture = childFixture();
  const session = await AppServerSession.create({
    toolHome: "/tmp/fuji464-private-tool-home",
    turnSignal: () => null,
    transport: { spawnChild: () => fixture.child },
  }); sessions.push(session);
  fixture.fail();
  await expect(session.resumeThread("existing-thread")).rejects.toThrow("fixture failure");
  expect(fixture.sent.some(r => r.method === "turn/start")).toBe(false);
});

it.each([undefined, false, true])("sets the bridge with sub-agents=%s", async internalSubagents => {
  const fixture = childFixture();
  const listen = vi.spyOn(ToolHost, "listen");
  const controller = new AbortController();
  const session = await AppServerSession.create({
    thread: { developerInstructions: "persona", sandbox: "read-only", cwd: "/tmp" },
    ...(internalSubagents === undefined ? {} : { internalSubagents }),
    tools: [tool], turnSignal: () => controller.signal, bridgeStderrPath: "/tmp/bridge.stderr.log",
    transport: { spawnChild: () => fixture.child },
  }); sessions.push(session);
  expect(await session.resumeThread("thread")).toBe("thread");
  expect(fixture.sent.filter(r => r.method === "account/rateLimits/read")).toHaveLength(1);
  expect(session.rateLimits).toEqual({ readStatus: "available", buckets: [
    { limitId: "codex", windows: { five_hour: { utilization: 0.25 } } },
  ] });
  const params = fixture.sent.find(r => r.method === "thread/resume")!.params;
  expect(params).toMatchObject({ developerInstructions: "persona", sandbox: "read-only", cwd: "/tmp", approvalPolicy: "never", approvalsReviewer: "user" });
  const config = params.config as { features: unknown; mcp_servers: { kaoiro: { command: string; args: string[]; env: Record<string, string>; tool_timeout_sec: number; default_tools_approval_mode: string } } };
  expect(config.features).toEqual({
    goals: false,
    ...(internalSubagents === undefined ? {} : {
      multi_agent: internalSubagents,
    }),
    ...(internalSubagents === false ? { multi_agent_v2: false } : {}),
  });
  if (internalSubagents === false) expect(config).toHaveProperty("agents.enabled", false);
  else expect(config).not.toHaveProperty("agents");
  // Without the question there is one server, and no config to read for it.
  expect(Object.keys(config.mcp_servers)).toEqual(["kaoiro"]);
  expect(fixture.sent.some(r => r.method === "config/read")).toBe(false);
  const bridge = config.mcp_servers.kaoiro;
  expect(bridge.env.KAOIRO_BRIDGE_ASKS).toBe("0");
  const [command, ...args] = [
    ...selfCommand(), "wrapper", "codex", "bridge",
  ];
  expect(bridge.command).toBe(command);
  expect(bridge.args).toEqual(args);
  expect(bridge.tool_timeout_sec).toBe(BRIDGE_TOOL_TIMEOUT_SEC);
  expect(bridge.default_tools_approval_mode).toBe("approve");
  expect(bridge).toMatchObject({ required: true, startup_timeout_sec: 30 });
  expect(bridge.env.KAOIRO_BRIDGE_STDERR_PATH).toBe("/tmp/bridge.stderr.log");
  const host = await listen.mock.results[0]!.value as ToolHost;
  expect(bridge.env.KAOIRO_BRIDGE_SOCKET).toBe(host.socketPath);
  expect((await stat(dirname(host.socketPath))).mode & 0o777).toBe(0o700);
  expect((await stat(host.socketPath)).isSocket()).toBe(true);
  expect(listen.mock.calls[0]![1]!.turnSignal!()).toBe(controller.signal);
  await expect(session.startThread()).rejects.toThrow("already opening or bound");
  await expect(session.startTurn({ threadId: "foreign", hostTurnToken: "x", input: "hello" })).rejects.toThrow("does not match");
  await session.close(); await session.close();
  await expect(access(dirname(host.socketPath))).rejects.toThrow();
  await expect(session.startThread()).rejects.toThrow("closed");
  await expect(session.startTurn({ threadId: "thread", hostTurnToken: "x", input: "hello" })).rejects.toThrow("closed");
});

describe("the question tool (issue #2292)", () => {
  const open = async (action: string, servers: unknown) => {
    const fixture = childFixture(0, 0, servers);
    const session = await AppServerSession.create({
      thread: { cwd: "/tmp" }, tools: [tool, { ...tool, name: "ask_user_question" }], turnSignal: () => null,
      bridgeStderrPath: "/tmp/bridge.stderr.log", transport: { spawnChild: () => fixture.child },
    }); sessions.push(session);
    return { sent: fixture.sent, opened: action === "start" ? session.startThread() : session.resumeThread("thread") };
  };

  it.each(["start", "resume"])("thread/%s offers it by a server of its own, with the user's choice", async action => {
    const { sent, opened } = await open(action, {
      kaoiro: { enabled: true, tools: { ask_user_question: { approval_mode: "prompt" } } }, kaoiro__ask: { enabled: true },
    });
    await opened;
    expect(sent.map(r => r.method).filter(m => /^(config|thread)\//.test(m))).toEqual(["config/read", `thread/${action}`]);
    expect(sent.find(r => r.method === "config/read")!.params).toEqual({ cwd: "/tmp", includeLayers: false });
    const { mcp_servers: servers, features } = sent.find(r => r.method === `thread/${action}`)!.params.config as
      { mcp_servers: Record<string, { env: Record<string, string> }>; features: unknown };
    expect(features).toEqual({ goals: false });
    const [command, ...args] = [...selfCommand(), "wrapper", "codex", "bridge"];
    const common = { command, args, required: true, startup_timeout_sec: 30, default_tools_approval_mode: "approve" };
    const env = { KAOIRO_BRIDGE_SOCKET: servers.kaoiro!.env.KAOIRO_BRIDGE_SOCKET, KAOIRO_BRIDGE_STDERR_PATH: "/tmp/bridge.stderr.log" };
    expect(servers).toEqual({
      kaoiro: { ...common, env: { ...env, KAOIRO_BRIDGE_ASKS: "0" }, tool_timeout_sec: BRIDGE_TOOL_TIMEOUT_SEC },
      kaoiro__ask: { ...common, env: { ...env, KAOIRO_BRIDGE_ASKS: "1" }, tool_timeout_sec: 604_800,
        omit_tools_from: ["code_mode", "deferred"], tools: { ask_user_question: { approval_mode: "prompt" } } },
    });
  });

  it.each(["start", "resume"].flatMap(action => [[action, undefined], [action, {}]]))("thread/%s does not open when the config cannot be read (%j)", async (action, servers) => {
    const { sent, opened } = await open(action as string, servers);
    await expect(opened).rejects.toThrow("Could not read the Codex config");
    expect(sent.some(r => r.method.startsWith("thread/"))).toBe(false);
  });
});

it("omits MCP for no descriptors and fences concurrent setup and premature turns", async () => {
  const fixture = childFixture(); const listen = vi.spyOn(ToolHost, "listen");
  const session = await AppServerSession.create({ turnSignal: () => null, transport: { spawnChild: () => fixture.child } }); sessions.push(session);
  await expect(session.startTurn({ threadId: "thread", hostTurnToken: "x", input: "hello" })).rejects.toThrow("not ready");
  const first = session.startThread();
  void first.catch(() => {});
  await expect(session.resumeThread("thread")).rejects.toThrow("already opening or bound");
  await expect(first).resolves.toBe("thread");
  expect(listen).not.toHaveBeenCalled();
  expect(fixture.sent.find(r => r.method === "thread/start")!.params.config).toEqual({
    features: { goals: false },
    shell_environment_policy: { set: { KAOIRO_AGENT: "1" } },
  });
});

it.each(["construction", "initialization"])("releases the real private socket on %s failure", async mode => {
  const fixture = childFixture(); const listen = vi.spyOn(ToolHost, "listen");
  const options = { tools: [tool], turnSignal: () => null, transport: { spawnChild: () => {
    if (mode === "construction") throw new Error("spawn failed");
    return fixture.child;
  } } };
  if (mode === "construction") await expect(AppServerSession.create(options)).rejects.toThrow("spawn failed");
  else {
    const session = await AppServerSession.create(options); sessions.push(session); fixture.fail();
    await expect(session.startThread()).rejects.toThrow("fixture failure");
  }
  const host = await listen.mock.results[0]!.value as ToolHost;
  await expect(access(dirname(host.socketPath))).rejects.toThrow();
});

it("rejects new tool connections as soon as close starts and waits for child exit", async () => {
  const fixture = childFixture(300);
  const listen = vi.spyOn(ToolHost, "listen");
  let childClosed = false, calls = 0;
  fixture.child.once("close", () => { childClosed = true; });
  const session = await AppServerSession.create({
    tools: [{ ...tool, handler: async () => { calls += 1; return { content: [] }; } }],
    turnSignal: () => new AbortController().signal,
    transport: { spawnChild: () => fixture.child },
  }); sessions.push(session);
  await session.startThread();
  const host = await listen.mock.results[0]!.value as ToolHost;
  const closing = session.close();
  expect(session.close()).toBe(closing);
  expect(childClosed).toBe(false);
  const socket = createConnection(host.socketPath);
  socket.once("connect", () => socket.write(JSON.stringify({ id: 1, method: "call_tool", name: "probe", input: {} }) + "\n"));
  try {
    await expect(once(socket, "connect")).rejects.toThrow();
    await closing;
    expect(childClosed).toBe(true);
    expect(calls).toBe(0);
    await expect(access(dirname(host.socketPath))).rejects.toThrow();
  } finally {
    socket.destroy();
    await closing;
  }
});

it("aborts an active tool handler synchronously before waiting for child exit", async () => {
  const fixture = childFixture(300);
  const listen = vi.spyOn(ToolHost, "listen");
  let childClosed = false;
  fixture.child.once("close", () => { childClosed = true; });
  let enter!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>(resolve => { enter = resolve; });
  const session = await AppServerSession.create({
    tools: [{ ...tool, handler: async (_input, context) => {
      const signal = context!.signal!;
      enter(signal);
      return new Promise(resolve => signal.addEventListener("abort", () => resolve({ content: [] }), { once: true }));
    } }],
    turnSignal: () => new AbortController().signal,
    transport: { spawnChild: () => fixture.child },
  }); sessions.push(session);
  await session.startThread();
  const host = await listen.mock.results[0]!.value as ToolHost;
  const socket = createConnection(host.socketPath);
  const disconnected = once(socket, "close");
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify({ id: 1, method: "call_tool", name: "probe", input: {} }) + "\n");
    const signal = await entered;
    expect(signal.aborted).toBe(false);
    const closing = session.close();
    expect(signal.aborted).toBe(true);
    expect(childClosed).toBe(false);
    await disconnected;
    await closing;
    expect(childClosed).toBe(true);
  } finally {
    socket.destroy();
    await session.close();
  }
});


it.each(["start", "resume"])("waits for required MCP during %s and permits a response after 30 seconds", async mode => {
  const fixture = childFixture(0, 31_000);
  const session = await AppServerSession.create({ tools: [tool], turnSignal: () => null,
    transport: { spawnChild: () => fixture.child } }); sessions.push(session);
  vi.useFakeTimers();
  try {
    const opening = mode === "start" ? session.startThread() : session.resumeThread("thread");
    const ready = expect(opening).resolves.toBe("thread");
    void ready.catch(() => {});
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(session.startTurn({ threadId: "thread", hostTurnToken: "early", input: "hello" })).rejects.toThrow("not ready");
    expect(fixture.sent.filter(r => r.method === "turn/start")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    await ready;
    await session.startTurn({ threadId: "thread", hostTurnToken: "ready", input: "hello" });
    expect(fixture.sent.filter(r => r.method === "turn/start")).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it.each([
  ["thread/start", true, undefined, 35_000],
  ["thread/resume", true, undefined, 35_000],
  ["thread/start", false, undefined, 25_000],
  ["thread/start", true, 200, 200],
  ["initialize", true, undefined, 25_000],
  ["account/rateLimits/read", true, undefined, 25_000],
  ["turn/start", true, undefined, 25_000],
] as const)("bounds %s (MCP=%s, override=%s) at %s ms", async (method, withTools, override, timeout) => {
  const fixture = childFixture(); fixture.ignore(method);
  const session = await AppServerSession.create({ ...(withTools ? { tools: [tool] } : {}), turnSignal: () => null,
    transport: { spawnChild: () => fixture.child, ...(override === undefined ? {} : { requestTimeoutMs: override }) } });
  sessions.push(session);
  vi.useFakeTimers();
  try {
    if (method === "turn/start") await session.startThread();
    const operation = method === "turn/start"
      ? session.startTurn({ threadId: "thread", hostTurnToken: "timeout", input: "hello" })
      : method === "thread/resume" ? session.resumeThread("thread") : session.startThread();
    let settled = false;
    void operation.then(() => { settled = true; }, () => { settled = true; });
    const failure = expect(operation).rejects.toThrow(`App-server response timeout: ${method}`);
    void failure.catch(() => {});
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(settled).toBe(false);
    expect(fixture.child.stdin.writableEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.child.stdin.writableEnded).toBe(true);
    await failure;
    if (method !== "turn/start") {
      expect(fixture.sent.filter(r => r.method === "turn/start")).toHaveLength(0);
      await expect(session.startTurn({ threadId: "thread", hostTurnToken: "after", input: "hello" })).rejects.toThrow("closed");
    }
  } finally { vi.useRealTimers(); }
});

it("fences history before binding and after close, and rejects turns during a pending read", async () => {
  const fixture = childFixture();
  fixture.ignore("thread/read");
  const session = await AppServerSession.create({ turnSignal: () => null, transport: { spawnChild: () => fixture.child } });
  sessions.push(session);
  const config = { agent_id: "history", persona: { id: "fuji", name: "Fuji", sprite_set: "fuji" }, display_name: "Fuji", server_url: "ws://localhost/wrapper" };
  const read = () => session.readHistory(config, () => "2026-09-18T00:00:00Z");
  await expect(read()).rejects.toThrow("not ready");
  const opening = session.startThread();
  await expect(read()).rejects.toThrow("not ready");
  await opening;
  const pending = read();
  const rejected = expect(pending).rejects.toThrow("closed");
  await expect(session.startTurn({ threadId: "thread", hostTurnToken: "host", input: "hello" })).rejects.toThrow("active or submitting");
  expect(fixture.sent.some(r => r.method === "turn/start")).toBe(false);
  await session.close();
  await rejected;
  await expect(read()).rejects.toThrow("closed");
});

it("real session resolver and ToolHost reject absent or old native turn IDs before a send sink", async () => {
  const fixture = childFixture(); const listen = vi.spyOn(ToolHost, "listen");
  const controller = new AbortController(); const sink = vi.fn();
  const { InterAgentTool } = await import("@kaoiro/agent-common");
  const ia = new InterAgentTool({ config: { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost" },
    getState: () => "thinking", send: sink, replyBasisMode: () => "v1" });
  ia.beginReplyInput("T2", controller.signal);
  const session = await AppServerSession.create({ tools: ia.descriptors(), turnSignal: () => controller.signal,
    transport: { spawnChild: () => fixture.child } }); sessions.push(session);
  await session.startThread();
  await session.startTurn({ threadId: "thread", hostTurnToken: "T2", input: "new input" });
  const host = await listen.mock.results[0]!.value as ToolHost;
  const call = async (metadata: unknown) => {
    const socket = createConnection(host.socketPath); socket.setEncoding("utf8");
    try {
      await once(socket, "connect");
      const response = once(socket, "data");
      socket.write(JSON.stringify({ id: 1, method: "call_tool", name: "send_to_agent", metadata,
        input: { to: "peer", conversation_id: "cid", kind: "response", body: "reply" } }) + "\n");
      return JSON.parse(String((await response)[0]));
    } finally { socket.destroy(); }
  };
  const meta = (turn_id: string, thread_id = "thread") => ({ "x-codex-turn-metadata": { thread_id, turn_id } });
  for (const metadata of [undefined, meta("old-T"), meta("turn", "foreign")]) {
    expect(JSON.stringify(await call(metadata))).toContain("unbound_tool_call");
    expect(sink).not.toHaveBeenCalled();
  }
  expect(JSON.stringify(await call(meta("turn")))).toContain("sent"); expect(sink).toHaveBeenCalledTimes(1);
  controller.abort();
  expect(JSON.stringify(await call(meta("turn")))).toMatch(/stale_tool_call|unbound_tool_call/);
  expect(sink).toHaveBeenCalledTimes(1);
  ia.endReplyInput("T2");
});

it("real app-server resolver carries recovery and accepted follow-ups within one native turn", async () => {
  const fixture = childFixture(), listen = vi.spyOn(ToolHost, "listen");
  const controller = new AbortController(), wire: number[] = [];
  const { InterAgentTool } = await import("@kaoiro/agent-common");
  const config = { agent_id: "self", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://localhost" };
  const input = (n: number) => ({ version: "0", agent_id: "peer", persona: config.persona, display_name: "P", ts: "2026-10-18T00:00:00Z",
    type: "inter_agent_message", state: "thinking", payload: { to: "self", conversation_id: "cid", turn_number: n, kind: "response", body: `input ${n}` }, ext: {} }) as Envelope;
  const ia = new InterAgentTool({ config, getState: () => "thinking", send: () => {}, replyBasisMode: () => "v1",
    claimRecovery: () => wire.length === 1 ? { envelopes: [input(4)], commit: vi.fn(), rollback: vi.fn() } : undefined,
    sendInterAgent: async envelope => {
      wire.push(envelope.payload.in_reply_to as number);
      return [1, 3].includes(wire.length) ? { kind: "rejected", reason: "stale_reply_basis", details: { expected_peer_turn: 4 } } : { kind: "accepted", stamp: null };
    } });
  ia.prepareReplyInput("T", [input(1)]); ia.beginReplyInput("T", controller.signal);
  const session = await AppServerSession.create({ tools: ia.descriptors(), turnSignal: () => controller.signal,
    transport: { spawnChild: () => fixture.child } }); sessions.push(session);
  await session.startThread(); await session.startTurn({ threadId: "thread", hostTurnToken: "T", input: "test" });
  const host = await listen.mock.results[0]!.value as ToolHost;
  const call = async (fields: Record<string, unknown> = {}, turnId = "turn") => {
    const socket = createConnection(host.socketPath); socket.setEncoding("utf8");
    try {
      await once(socket, "connect");
      const response = once(socket, "data");
      socket.write(JSON.stringify({ id: 1, method: "call_tool", name: "send_to_agent",
        metadata: { "x-codex-turn-metadata": { thread_id: "thread", turn_id: turnId } },
        input: { to: "peer", conversation_id: "cid", kind: "response", body: "reply", ...fields } }) + "\n");
      return JSON.parse(String((await response)[0]));
    } finally { socket.destroy(); }
  };
  const parts = (response: any): any[] => response.result.content.flatMap((part: { text: string }) => { try { return [JSON.parse(part.text)]; } catch { return []; } });
  try {
    const original = parts(await call())[0].reply_authorization;
    const accepted = await call({ in_reply_to: 4, reply_ticket: original.reply_ticket });
    const next = parts(accepted).find(part => part.reply_authorization_source === "accepted_reply").reply_authorization;
    expect(parts(await call())[0].guidance).toContain("already handed off");
    expect((await call({ in_reply_to: 4, reply_ticket: next.reply_ticket, body: "follow-up" })).result.isError).not.toBe(true);
    expect(wire).toEqual([1, 4, 1, 4]);
    expect(JSON.stringify(await call({}, "old-turn"))).toContain("unbound_tool_call");
    expect(wire).toHaveLength(4);
  } finally { controller.abort(); ia.endReplyInput("T"); }
});

it.each([true, false])("observes bound child tasks only when enabled (%s)", async enabled => {
  const f = childFixture(20);
  const publish = vi.fn();
  const session = await AppServerSession.create({
    turnSignal: () => null, onChildTask: publish, internalSubagents: enabled,
    transport: { spawnChild: () => f.child },
  });
  sessions.push(session);
  const launch = (agentThreadId: string) => ({ method: "item/started", params: {
    threadId: "thread", turnId: "t", item: {
      type: "subAgentActivity", kind: "started", agentThreadId,
    },
  } });
  await session.startThread();
  // Close during publication. The second line is routed from the same
  // stdout chunk before the transport's queued close begins.
  publish.mockImplementationOnce(() => { void session.close(); });
  const batch = [
    { method: "turn/started", params: { threadId: "thread", turn: { id: "t" } } },
    launch("first"), launch("late"),
  ];
  (f.child.stdout as PassThrough).write(
    batch.map(frame => JSON.stringify(frame)).join("\n") + "\n");
  await new Promise(resolve => setImmediate(resolve));
  await session.close();
  expect(publish).toHaveBeenCalledTimes(enabled ? 1 : 0);
});
