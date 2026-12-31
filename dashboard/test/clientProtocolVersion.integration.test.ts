import "./isolation.setup";
// @vitest-environment jsdom
// ADR-0015 coverage for the client -> server hop (issue #208, extending
// issue #172): EVERY message this client pushes carries a flat `version`
// frame key, not just the subset the server relays on to the runner.
//
// This file used to be `runnerControlVersion.integration.test.ts` and pinned
// the opposite: it asserted `restore` had NO version, as a deliberate scope
// marker for the runner-relay subset. That pin encoded the exact misreading
// #208 exists to remove — ADR-0015 covers all three parties and draws no
// runner-relay exception — so the case is inverted here rather than deleted.
//
// Drives the REAL phoenix client (only the WebSocket transport is a fake),
// same pattern as reconnect.integration.test.ts, but this fake additionally
// auto-acks every push with a generic "ok" phx_reply so `pushAsync()`
// promises resolve and the channel actually reaches the "joined" state
// (Phoenix buffers pushes made before join completes, then flushes them).
// This asserts what actually leaves the socket, not a stubbed connection.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Channel } from "phoenix";
import { clientBuildIdentity } from "../src/lib/buildIdentity";
import {
  CLIENT_EVENT_VERSION_POLICY,
  connectKaoiro,
  type KaoiroConnection,
} from "../src/lib/protocol";

type WireFrame = {
  joinRef: string | null;
  ref: string | null;
  topic: string;
  event: string;
  payload: unknown;
};

class AckingWebSocket {
  static instances: AckingWebSocket[] = [];
  static actionMarker = false;
  static restoreCwd = true;
  static restoreReply: unknown = {};
  static clientList = true;
  static clients: unknown;
  static markerReply: Record<string, string> = {};
  static questions = true;
  static exchanges = true;
  static sheets = true;
  static panels = true;
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState: number = AckingWebSocket.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: WireFrame[] = [];
  /** Binary (V2) frames, which carry no JSON payload to inspect. Only
   *  `attach_chunk` uses this path — see the ADR-0015 carve-out below. */
  binarySent: unknown[] = [];

  constructor(public url: string) {
    AckingWebSocket.instances.push(this);
    setTimeout(() => {
      if (this.readyState === AckingWebSocket.CLOSED) return;
      this.readyState = AckingWebSocket.OPEN;
      this.onopen?.({});
    }, 0);
  }

  send(data: string | ArrayBufferLike | ArrayBufferView): void {
    // phoenix encodes an ArrayBuffer payload as a V2 binary frame. There is
    // no JSON to parse and the server answers `attach_chunk` with :noreply,
    // so record it and stop — auto-acking would be a lie about the wire.
    if (typeof data !== "string") {
      this.binarySent.push(data);
      return;
    }
    const [joinRef, ref, topic, event, payload] = JSON.parse(data) as [
      string | null,
      string | null,
      string,
      string,
      unknown,
    ];
    this.sent.push({ joinRef, ref, topic, event, payload });
    // Exercise negotiation and reply parsing through Phoenix by supplying
    // the advertised capabilities and a configurable path response.
    setTimeout(() => {
      if (this.readyState !== AckingWebSocket.OPEN) return;
      const capabilities = {
        delivery_policy_control: "v1",
        ...(AckingWebSocket.clientList ? { client_list: "v1" } : {}),
        ...(AckingWebSocket.actionMarker ? { action_marker: "v1" } : {}),
        ...AckingWebSocket.markerReply,
        ...(AckingWebSocket.questions ? { operator_questions: "v1" } : {}),
        ...(AckingWebSocket.exchanges
          ? { operator_question_exchanges: "v1" } : {}),
        ...(AckingWebSocket.restoreCwd ? { restore_cwd: "v1" } : {}),
        ...(AckingWebSocket.sheets
          ? { matters: "v1", state_sheet: "v1" } : {}),
        ...(AckingWebSocket.panels ? { panels: "v1" } : {}),
      };
      const response = event === "get_restore_cwd"
        ? AckingWebSocket.restoreReply
        : event === "list_clients" ? AckingWebSocket.clients : capabilities;
      const reply = [
        joinRef, ref, topic, "phx_reply", { status: "ok", response },
      ];
      this.onmessage?.({ data: JSON.stringify(reply) });
    }, 0);
  }

  close(): void {
    this.readyState = AckingWebSocket.CLOSED;
  }
}

function makeHandlers() {
  return {
    onStatus: vi.fn(),
    onClientListSupport: vi.fn(),
    onJoined: vi.fn(),
    onQuestionSnapshot: vi.fn(), onQuestionChange: vi.fn(),
    onQuestionJoin: vi.fn(), onJoinEnded: vi.fn(),
    onSnapshot: vi.fn(),
    onEnvelope: vi.fn(),
    onHosts: vi.fn(),
  };
}

/** Advances fake timers in small steps so every hop of the join/ack
 *  round-trip (WS open -> phx_join send -> reply schedule -> onmessage ->
 *  channel "joined") settles, without depending on the exact hop count. */
async function settleSocket(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await vi.advanceTimersByTimeAsync(5);
  }
}

async function connectAndJoin(): Promise<{
  conn: KaoiroConnection;
  ws: AckingWebSocket;
}>;
async function connectAndJoin(handlers: ReturnType<typeof makeHandlers>): Promise<{
  conn: KaoiroConnection;
  ws: AckingWebSocket;
}>;
async function connectAndJoin(handlers = makeHandlers()): Promise<{
  conn: KaoiroConnection;
  ws: AckingWebSocket;
}> {
  const conn = connectKaoiro("ws://test/client", handlers, {
    transport: AckingWebSocket,
    heartbeatIntervalMs: 1000,
  });
  await settleSocket();
  const ws = AckingWebSocket.instances[0];
  if (ws === undefined) throw new Error("fake WebSocket was not created");
  return { conn, ws };
}

/** Phoenix's own transport frames. They are not application messages and
 *  carry no ADR-0015 version, so they are excluded from the sweep. */
const TRANSPORT_EVENTS = new Set(["phx_join", "phx_leave", "heartbeat"]);

/** Every APPLICATION frame that left the socket, in send order. */
function appFrames(ws: AckingWebSocket): WireFrame[] {
  return ws.sent.filter((f) => !TRANSPORT_EVENTS.has(f.event));
}

function injectServerPush(ws: AckingWebSocket, event: string, payload: unknown): void {
  ws.onmessage?.({
    data: JSON.stringify([null, null, "agents:lobby", event, payload]),
  });
}

const question = {
  id: "q", agent_id: "a", revision: 1, asked_at: "2026-12-01T12:00:00Z",
  content: { decision: "Which?", background: "b", waiting: true,
    recommendation: "a", meanwhile: "m" },
  state: "open" as const, answer: null, withdraw_reason: null,
  delivery: null, room_name: null,
};
const SERVER_EVENT_PAYLOADS: Record<keyof typeof CLIENT_EVENT_VERSION_POLICY, Record<string, unknown>> = {
  operator_questions_snapshot: { questions: [question] },
  operator_question_changed: { question, removed: ["old"] },
  matters_snapshot: { matters: [] },
  state_sheet_snapshot: {
    room_id: "lobby", request_id: "r", target: "none:room:lobby", rows: [],
  },
  state_sheet_changed: {
    room_id: "lobby", target: "none:room:lobby", removed: [],
    row: {
      agent_id: "a", display_name: "A", reported_at: "2026-12-29T00:00:00Z",
      revision: 1, reached: "r", course: [],
    },
  },
  state_sheet_reset: {},
  panel_changed: {
    room_id: "lobby", target: "none:room:lobby", removed: [],
    row: {
      agent_id: "a", reported_at: "2026-12-29T00:00:00Z", revision: 1,
      title: "t", surface: {}, text: "t",
    },
  },
  snapshot: { agents: {} },
  delivery_policy_changed: { agent_id: "test", delivery_policy: { policy: "unknown", confirmed: false, pending: false, wrapper_support: false } },
  task_snapshot: { tasks: {} },
  delivery_snapshot: { deliveries: {} },
  history: { agents: {} },
  hosts: { hosts: {} },
  directory: { entries: {} },
  history_cleared: { agent_id: "a", session_id: "s" },
  history_reset: { agent_id: "a" },
  history_replay_complete: { agent_id: "a", replay_id: "r" },
  history_replay_envelope: {
    pane_agent_id: "a",
    envelope: { version: "0", agent_id: "a", ts: "t", type: "log", state: "idle" },
  },
  agent_deleted: { agent_id: "a" },
  delivery_status: { agent_id: "a", delivery: { issued_seq: 1, acked_seq: 1 } },
  session_reset_started: { request_id: "r", agent_id: "a", mode: "new" },
  session_reset_completed: { request_id: "r", agent_id: "a", mode: "new", to_session_id: null },
  session_reset_failed: { request_id: "r", agent_id: "a", mode: "new", reason: "timeout" },
  envelope: { version: "0", agent_id: "a", ts: "t", type: "log", state: "idle" },
  spawn_result: { host_id: "h", agent_id: "a", ok: true },
  runner_sessions: { host_id: "h", cwd: "/workspace", sessions: [] },
  catalog_result: { host_id: "h", engine: "codex", request_id: "r", ok: true },
  wrapper_build_info: {
    builds: {
      a: {
        build_version: "2026.9.0",
        build_channel: "dev",
        build_revision: "0123456789012345678901234567890123456789",
        build_dirty: false,
      },
    },
  },
  action_marker_snapshot: { agents: {}, requests: {} },
  action_marker_changed: { agent_id: "a", markers: [], requests: [] },
  status_line_snapshot: {
    agents: { a: { seq: 1, head: "h", truncated: false, bytes: 1, updated_at: "t" } },
  },
  status_line: { agent_id: "a", seq: 1, head: "h", truncated: false, bytes: 1, updated_at: "t" },
  status_line_settings: { retention: 20, source: "default", min: 1, max: 100 },
  rooms_snapshot: { rooms: [{ id: "lobby", name: null }], memberships: {} },
  open_conversations_snapshot: { conversations: [] },
};

const AGENT_ID = "hostA.abc123";

/** One entry per push-capable `KaoiroConnection` method.
 *
 *  `event` is the wire event the call is expected to produce, or `null` for
 *  the binary carve-out. `fire` performs the call; some of these return a
 *  promise that only settles on a server broadcast the fake never sends
 *  (`refreshModels`, `refreshEngineCatalog`) or on a reply body the generic
 *  ok-ack does not supply (`spawn`), so those swallow their rejection — the
 *  outgoing frame is what is under test. */
const PUSH_CASES: ReadonlyArray<{
  method: keyof KaoiroConnection;
  event: string | null;
  fire: (conn: KaoiroConnection) => unknown;
}> = [
  {
    method: "getRestoreCwd", event: "get_restore_cwd",
    fire: c => c.getRestoreCwd(AGENT_ID),
  },
  { method: "listSessionEvents", event: "list_session_events", fire: c => void c.listSessionEvents(AGENT_ID).catch(() => {}) },
  { method: "getDeliveryPolicy", event: "get_delivery_policy", fire: c => void c.getDeliveryPolicy(AGENT_ID).catch(() => {}) },
  { method: "setDeliveryPolicy", event: "set_delivery_policy", fire: c => void c.setDeliveryPolicy(AGENT_ID, "off", 1).catch(() => {}) },
  {
    method: "sendInstruction",
    event: "instruction",
    fire: (c) => c.sendInstruction(AGENT_ID, "hello"),
  },
  {
    method: "answerOperatorQuestion", event: "answer_operator_question",
    fire: c => c.answerOperatorQuestion(question, 0, "reply"),
  },
  {
    method: "askBackOperatorQuestion", event: "ask_back_operator_question",
    fire: c => c.askBackOperatorQuestion(question, "why?"),
  },
  {
    method: "clearActionMarker",
    event: "clear_action_marker",
    fire: (c) => c.clearActionMarker(AGENT_ID, "a".repeat(22)),
  },
  {
    method: "sendPermissionDecision",
    event: "permission_decision",
    fire: (c) => c.sendPermissionDecision(AGENT_ID, "req-1", true),
  },
  {
    method: "sendQuestionResponse",
    event: "question_response",
    fire: (c) => c.sendQuestionResponse(AGENT_ID, "req-1", { Q: "A" }),
  },
  {
    method: "sendInterrupt",
    event: "interrupt",
    fire: (c) => c.sendInterrupt(AGENT_ID),
  },
  {
    method: "setModel",
    event: "set_model",
    fire: (c) => c.setModel(AGENT_ID, "sonnet"),
  },
  {
    method: "setEffort",
    event: "set_effort",
    fire: (c) => c.setEffort(AGENT_ID, "high"),
  },
  {
    method: "refreshModels",
    event: "refresh_models",
    fire: (c) => void c.refreshModels(AGENT_ID).catch(() => {}),
  },
  {
    method: "refreshEngineCatalog",
    event: "refresh_engine_catalog",
    fire: (c) => void c.refreshEngineCatalog("hostA", "claude-code").catch(() => {}),
  },
  {
    method: "setPermissionMode",
    event: "set_permission_mode",
    fire: (c) => c.setPermissionMode(AGENT_ID, "default"),
  },
  {
    method: "setPermission",
    event: "set_permission",
    fire: (c) => c.setPermission(AGENT_ID, { sandbox: "read-only" }),
  },
  {
    method: "fetchStatusLineHistory",
    event: "status_line_history",
    fire: (c) => void c.fetchStatusLineHistory(AGENT_ID).catch(() => {}),
  },
  {
    method: "setStatusLineRetention",
    event: "set_status_line_retention",
    fire: (c) => c.setStatusLineRetention(10),
  },
  {
    method: "clearStatusLine",
    event: "clear_status_line",
    fire: (c) => c.clearStatusLine(AGENT_ID),
  },
  {
    method: "renameAgent",
    event: "rename_agent",
    fire: (c) => c.renameAgent(AGENT_ID, "あお"),
  },
  {
    method: "clearHistory",
    event: "clear_history",
    fire: (c) => c.clearHistory(AGENT_ID),
  },
  {
    method: "deleteAgent",
    event: "delete_agent",
    fire: (c) => c.deleteAgent(AGENT_ID),
  },
  { method: "stop", event: "stop", fire: (c) => c.stop(AGENT_ID) },
  { method: "restart", event: "restart", fire: (c) => c.restart(AGENT_ID) },
  { method: "restore", event: "restore", fire: (c) => c.restore(AGENT_ID) },
  {
    method: "resumeSession",
    event: "resume_session",
    fire: (c) => c.resumeSession(AGENT_ID, "sess-1"),
  },
  {
    method: "sendSessionReset",
    event: "session_reset",
    fire: (c) => c.sendSessionReset(AGENT_ID, "new"),
  },
  {
    method: "spawn",
    event: "spawn",
    fire: (c) =>
      void c
        .spawn({ host_id: "hostA", persona: "ao", cwd: "/workspace" })
        .catch(() => {}),
  },
  {
    method: "getLaunchDefaults",
    event: "launch_defaults",
    fire: (c) => c.getLaunchDefaults(),
  },
  {
    method: "listConversations",
    event: "list_conversations",
    fire: (c) => c.listConversations(),
  },
  {
    method: "closeConversation",
    event: "close_conversation",
    fire: (c) => void c.closeConversation("cid-1").catch(() => {}),
  },
  { method: "createRoom", event: "create_room", fire: (c) => void c.createRoom("Review").catch(() => {}) },
  { method: "setRoomRepresentative", event: "set_room_representative",
    fire: (c) => void c.setRoomRepresentative("r-1", null).catch(() => {}) },
  { method: "renameRoom", event: "rename_room", fire: (c) => void c.renameRoom("r-1", "Review").catch(() => {}) },
  { method: "deleteRoom", event: "delete_room", fire: (c) => void c.deleteRoom("r-1").catch(() => {}) },
  { method: "moveAgent", event: "move_agent", fire: (c) => void c.moveAgent(AGENT_ID, "r-1").catch(() => {}) },
  { method: "previewRoomMove", event: "preview_room_move", fire: (c) => void c.previewRoomMove(AGENT_ID, "r-1").catch(() => {}) },
  { method: "previewRoomDelete", event: "preview_room_delete", fire: (c) => void c.previewRoomDelete("r-1").catch(() => {}) },
  {
    method: "listClients",
    event: "list_clients",
    fire: (c) => c.listClients(),
  },
  {
    method: "readStateSheet",
    event: "read_state_sheet",
    fire: (c) => void c.readStateSheet("lobby", "r-1").catch(() => {}),
  },
  {
    method: "listUsers",
    event: "list_users",
    fire: (c) => c.listUsers(),
  },
  {
    method: "renameUser",
    event: "rename_user",
    fire: (c) => c.renameUser("u-1", "あお"),
  },
  {
    method: "enumerateSessions",
    event: "enumerate_sessions",
    fire: (c) => c.enumerateSessions("hostA", "/workspace"),
  },
  {
    method: "enumerateAgentSessions",
    event: "enumerate_sessions",
    fire: (c) => c.enumerateAgentSessions(AGENT_ID),
  },
  {
    method: "attachOpen",
    event: "attach_open",
    fire: (c) =>
      c.attachOpen(AGENT_ID, {
        upload_id: "up-1",
        filename: "a.png",
        mime: "image/png",
        size: 3,
        chunks: 1,
      }),
  },
  {
    method: "attachClose",
    event: "attach_close",
    fire: (c) => c.attachClose(AGENT_ID, "up-1"),
  },
  {
    method: "uploadFile",
    // Composite: attach_open -> attach_chunk(s) -> attach_close. The JSON
    // legs are asserted through `attach_open` here; the chunk leg is the
    // binary carve-out covered separately below.
    event: "attach_open",
    fire: (c) =>
      void c
        .uploadFile(AGENT_ID, new File([new Uint8Array([1, 2, 3])], "a.png"))
        .catch(() => {}),
  },
  {
    method: "attachChunk",
    // ADR-0015 carve-out: a V2 binary frame has no JSON object to hold a
    // `version` key. Asserted by its own case below.
    event: null,
    fire: (c) => c.attachChunk(new Uint8Array([1, 2, 3]).buffer),
  },
];

/** Methods on `KaoiroConnection` that never push to the channel, so they are
 *  outside this file's subject. Everything else must appear in PUSH_CASES —
 *  the completeness test at the bottom enforces that. */
const NON_PUSH_METHODS = new Set<string>([
  "disconnect",
  "reconnect",
  "notifyOnline",
]);

beforeEach(() => {
  AckingWebSocket.instances.length = 0;
  AckingWebSocket.restoreCwd = true;
  AckingWebSocket.clientList = true;
  AckingWebSocket.clients = { clients: [{ self: true, declaration: null }] };
  AckingWebSocket.restoreReply = {};
  AckingWebSocket.markerReply = {};
  AckingWebSocket.questions = true;
  AckingWebSocket.exchanges = true;
  AckingWebSocket.sheets = true;
  AckingWebSocket.panels = true;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("declares only product data and forgets support on channel loss and replacement", async () => {
  const h = makeHandlers();
  const version = clientBuildIdentity.version;
  const check = (ws: AckingWebSocket, version: string) =>
    expect(ws.sent.find(f => f.event === "phx_join")?.payload).toEqual({
      client_declaration: {
        name: "kaoiro-dashboard", version,
        features: ["panels.v1", "panels.v2"],
      },
    });
  const closes = vi.spyOn(Channel.prototype, "onClose");
  // Capture the dashboard's reply handler before the first channel leaves.
  const join = Channel.prototype.join;
  let lateReply!: () => void;
  vi.spyOn(Channel.prototype, "join").mockImplementationOnce(
    function (this: Channel, timeout) {
      const push = join.call(this, timeout);
      const replies = vi.spyOn(push, "receive");
      lateReply = () => replies.mock.calls.find(([s]) => s === "ok")![1]({});
      return push;
    },
  );
  try {
    clientBuildIdentity.version = "2026.12.26.1";
    const { conn, ws } = await connectAndJoin(h);
    check(ws, "2026.12.26.1");
    expect(h.onClientListSupport).toHaveBeenLastCalledWith(true);
    const oldClose = closes.mock.calls.at(-1)![0];
    injectServerPush(ws, "phx_error", {});
    expect(h.onClientListSupport).toHaveBeenLastCalledWith(false);
    await expect(conn.listClients()).rejects.toThrow("unavailable");
    await vi.advanceTimersByTimeAsync(1200);
    expect(ws.sent.filter(f => f.event === "phx_join").map(f => f.payload))
      .toEqual([ws.sent[0].payload, ws.sent[0].payload]);
    expect(h.onClientListSupport).toHaveBeenLastCalledWith(true);
    // The composer reads this role hint synchronously at rejoin.
    expect(h.onClientListSupport.mock.invocationCallOrder.at(-1)!)
      .toBeLessThan(h.onJoined.mock.invocationCallOrder.at(-1)!);
    clientBuildIdentity.version = "invalid/branch";
    conn.reconnect();
    await settleSocket();
    check(AckingWebSocket.instances[1], "unknown");
    oldClose({}, null, null);
    expect(h.onClientListSupport).toHaveBeenLastCalledWith(true);
    expect(h.onJoined).toHaveBeenCalledTimes(3);
    lateReply();
    expect(h.onJoined).toHaveBeenCalledTimes(3);
    expect(h.onClientListSupport).toHaveBeenLastCalledWith(true);
    injectServerPush(AckingWebSocket.instances[1], "phx_close", {});
    expect(h.onClientListSupport).toHaveBeenLastCalledWith(false);
    AckingWebSocket.clientList = false;
    conn.reconnect();
    await settleSocket();
    expect(h.onClientListSupport).toHaveBeenLastCalledWith(false);
    const unsupported = conn.listClients();
    expect(appFrames(AckingWebSocket.instances[2])).toEqual([]);
    await expect(unsupported).rejects.toThrow("unavailable");
    conn.disconnect();
  } finally {
    clientBuildIdentity.version = version;
  }
});

it("checks the whole client list and preserves duplicate connections", async () => {
  const { conn } = await connectAndJoin();
  const own = { self: true, declaration: null };
  const d = { name: "A", version: "1", features: ["x.v1"] };
  const other = { self: false, declaration: d };
  for (const clients of [null, {}, [], [other], [own, own], [own, null],
    [own, { ...other, self: 0 }], [own, { self: false }],
    ...[{ name: 1 }, { version: null }, { features: {} }, { features: [1] }]
      .map(bad => [own, { ...other, declaration: { ...d, ...bad } }])]) {
    AckingWebSocket.clients = { clients };
    const assertion = expect(conn.listClients()).rejects.toThrow("invalid_reply");
    await settleSocket();
    await assertion;
  }
  const clients = [own, other, other];
  AckingWebSocket.clients = { clients };
  const result = conn.listClients();
  await settleSocket();
  expect(await result).toEqual(clients);
  conn.disconnect();
});

it("only reads restore cwd after negotiation on each join", async () => {
  const h = makeHandlers();
  const { conn, ws } = await connectAndJoin(h);
  const read = async () => {
    const result = conn.getRestoreCwd(AGENT_ID);
    await settleSocket();
    return result;
  };
  for (const reply of [{}, { restore_cwd: "" }, { restore_cwd: 7 }, null]) {
    AckingWebSocket.restoreReply = reply;
    expect(await read()).toBeNull();
  }
  expect(appFrames(ws)).toHaveLength(4);
  AckingWebSocket.restoreReply = { restore_cwd: "/launch" };
  AckingWebSocket.restoreCwd = false;
  let opening: Promise<string | null> | undefined;
  h.onStatus.mockImplementation((status) => {
    if (status === "connected") opening = conn.getRestoreCwd(AGENT_ID);
  });
  conn.reconnect();
  await settleSocket();
  expect(await opening).toBeNull();
  expect(await read()).toBeNull();
  expect(appFrames(AckingWebSocket.instances[1]!)).toEqual([]);
  AckingWebSocket.restoreCwd = true;
  conn.reconnect();
  await settleSocket();
  expect(await read()).toBe("/launch");
  expect(appFrames(AckingWebSocket.instances[2]!).map(f => f.payload))
    .toEqual([{ version: "0", agent_id: AGENT_ID }]);
  conn.disconnect();
});

it("preserves missing hosts diagnostics as unknown and forwards warnings", async () => {
  const handlers = makeHandlers();
  const { conn, ws } = await connectAndJoin(handlers);
  injectServerPush(ws, "hosts", { version: "0", hosts: {} });
  expect(handlers.onHosts).toHaveBeenLastCalledWith([], false, null);
  injectServerPush(ws, "hosts", { version: "0", hosts: {}, ingest_warnings: ["collision"] });
  expect(handlers.onHosts).toHaveBeenLastCalledWith([], false, ["collision"]);
  conn.disconnect();
});

it("hands the history push to onHistory as histories, watermarks, epoch and incomplete", async () => {
  const handlers = { ...makeHandlers(), onHistory: vi.fn() };
  const { conn, ws } = await connectAndJoin(handlers);
  const row = {
    version: "0",
    agent_id: "a",
    ts: "2026-12-09T00:00:00Z",
    type: "log",
    state: "idle",
    payload: { kind: "assistant", text: "row" },
  };
  injectServerPush(ws, "history", {
    version: "0",
    agents: { a: [row] },
    clear_watermarks: { b: "2026-12-09T00:00:01Z" },
    projection_epoch: "epoch-wire",
    history_incomplete: true,
  });
  expect(handlers.onHistory).toHaveBeenLastCalledWith(
    { a: [row] },
    { b: "2026-12-09T00:00:01Z" },
    "epoch-wire",
    true,
  );
  conn.disconnect();
});

it("sends room cleanup scope only when requested", async () => {
  const { conn, ws } = await connectAndJoin();
  const requests = [
    conn.listConversations(),
    conn.listConversations("room_cleanup"),
  ];
  await settleSocket();
  await Promise.all(requests);
  expect(appFrames(ws).filter(({ event }) => event === "list_conversations")
    .map(({ payload }) => payload)).toEqual([
    { version: "0" },
    { version: "0", scope: "room_cleanup" },
  ]);
  conn.disconnect();
});

describe("client -> server messages carry version (issue #208, ADR-0015)", () => {
  // Every case fires the push first, then advances fake timers with
  // settleSocket() so the auto-ack reply (a fake `setTimeout`) can run
  // before the returned promise is awaited — under vi.useFakeTimers() a
  // bare `await` on a timer-dependent promise never settles on its own.
  it.each(PUSH_CASES.filter((c) => c.event !== null))(
    "$method -> $event に version が乗る",
    async ({ event, fire }) => {
      const { conn, ws } = await connectAndJoin();
      const pending = fire(conn);
      await settleSocket();
      await pending;

      const frames = appFrames(ws);
      // The named event actually left the socket (a call that silently sends
      // nothing must not read as compliant).
      expect(frames.map((f) => f.event)).toContain(event);
      // EVERY frame the call produced carries the stamp — not merely the
      // first one matching `event` (ふじ #208 レビュー MF-2). `uploadFile`
      // is why: it is a three-leg composite (attach_open -> attach_chunk ->
      // attach_close), and asserting only the open leg let the close leg
      // lose its stamp with the suite still green. Reported as event names
      // so a failure says WHICH leg regressed.
      const unstamped = frames.filter(
        (f) => (f.payload as Record<string, unknown> | null)?.version !== "0",
      );
      expect(unstamped.map((f) => f.event)).toEqual([]);
    },
  );

  // The one documented exception (protocol.md 「version」節). A binary frame
  // carries a fixed length-prefixed header plus raw bytes; stamping a
  // `version` key would need a wire change, which #208 rules out of scope.
  // Pinned positively — the chunk must still reach the socket — so a future
  // change that quietly stops sending chunks does not read as "compliant".
  it("attach_chunk は binary frame なので version を持たない (恒久 carve-out)", async () => {
    const { conn, ws } = await connectAndJoin();
    conn.attachChunk(new Uint8Array([1, 2, 3]).buffer);
    await settleSocket();
    expect(ws.binarySent).toHaveLength(1);
    expect(ws.sent.some((f) => f.event === "attach_chunk")).toBe(false);
  });

  // Structural pin (issue #208, こはく D4 追加要請): the per-case list above
  // only proves what it enumerates. This asserts the enumeration itself is
  // complete, so adding a push method to `KaoiroConnection` without adding
  // it to PUSH_CASES fails here instead of silently going uncovered.
  it("PUSH_CASES が push 系メソッドを網羅している", async () => {
    const { conn } = await connectAndJoin();
    const pushMethods = Object.keys(conn)
      .filter((k) => !NON_PUSH_METHODS.has(k))
      .sort();
    const covered = [...new Set(PUSH_CASES.map((c) => c.method as string))].sort();
    expect(covered).toEqual(pushMethods);
  });
});

it("keeps the same session rows with or without the relay flag", async () => {
  const handlers = { ...makeHandlers(), onSessions: vi.fn() };
  const { conn, ws } = await connectAndJoin(handlers);
  const list = {
    host_id: "h", cwd: "/workspace", engine: "codex",
    sessions: [{ session_id: "one", summary: "first" }],
  };
  try {
    for (const extra of [{}, { truncated: true }]) {
      injectServerPush(ws, "runner_sessions", {
        version: "0", ...list, ...extra,
      });
    }
    expect(handlers.onSessions.mock.calls).toEqual([[list], [list]]);
  } finally { conn.disconnect(); }
});

describe("server -> dashboard event bindings carry version checks (issue #260)", () => {
  const events = (): Array<keyof typeof CLIENT_EVENT_VERSION_POLICY> =>
    Object.keys(CLIENT_EVENT_VERSION_POLICY).sort() as Array<keyof typeof CLIENT_EVENT_VERSION_POLICY>;

  it("T3-1: policy の35種すべてで欠落をwarnし、受信を継続する", async () => {
    const { ws } = await connectAndJoin();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(Object.keys(SERVER_EVENT_PAYLOADS).sort()).toEqual(events());
    for (const event of events()) {
      const { version: _version, ...withoutVersion } = SERVER_EVENT_PAYLOADS[event];
      injectServerPush(ws, event, withoutVersion);
    }

    expect(warn).toHaveBeenCalledTimes(35);
    for (const event of events()) {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${event}: server declared protocol version (absent)`));
    }
    warn.mockRestore();
  });

  it("T3-2: policy の35種すべてで一致versionは無警告", async () => {
    const { ws } = await connectAndJoin();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const event of events()) {
      injectServerPush(ws, event, { ...SERVER_EVENT_PAYLOADS[event], version: "0" });
    }

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("T3-3: policy の35種すべてで不一致versionをwarnし、受信を継続する", async () => {
    const { ws } = await connectAndJoin();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const event of events()) {
      injectServerPush(ws, event, { ...SERVER_EVENT_PAYLOADS[event], version: "9" });
    }

    expect(warn).toHaveBeenCalledTimes(35);
    for (const event of events()) {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${event}: server declared protocol version "9"`));
    }
    warn.mockRestore();
  });

  it("T3-4: policy の35種すべてを一回ずつだけ bind する", async () => {
    const on = vi.spyOn(Channel.prototype, "on");
    const { conn } = await connectAndJoin();
    const registrations = on.mock.calls
      .map(([event]) => event)
      .filter((event): event is keyof typeof CLIENT_EVENT_VERSION_POLICY =>
        typeof event === "string" && Object.hasOwn(CLIENT_EVENT_VERSION_POLICY, event),
      );

    expect([...registrations].sort()).toEqual(events());
    for (const event of events()) {
      expect(registrations.filter((registered) => registered === event)).toHaveLength(1);
    }

    conn.disconnect();
    on.mockRestore();
  });

  it("T3-5: protocol.ts の raw channel.on は bindServerEvent 内の1箇所だけ", async () => {
    const source = (await import("../src/lib/protocol.ts?raw")).default;
    expect((source.match(/\.on\(/g) ?? [])).toHaveLength(1);
  });
});

it("routes the sheet pushes and reads only on a join with both", async () => {
  vi.useFakeTimers();
  for (const sheets of [true, false]) {
    AckingWebSocket.instances = [];
    AckingWebSocket.sheets = sheets;
    const h = { ...makeHandlers(), onSheetJoin: vi.fn(),
      onSheetMatters: vi.fn(), onSheetSnapshot: vi.fn(),
      onSheetFailure: vi.fn(), onSheetChange: vi.fn(), onSheetReset: vi.fn() };
    const { conn, ws } = await connectAndJoin(h);
    for (const event of ["matters_snapshot", "state_sheet_snapshot",
      "state_sheet_changed", "state_sheet_reset"] as const) {
      injectServerPush(ws, event,
        { ...SERVER_EVENT_PAYLOADS[event], version: "0" });
    }
    injectServerPush(ws, "state_sheet_snapshot",
      { version: "0", unavailable: true });
    expect(h.onSheetJoin).toHaveBeenLastCalledWith(sheets);
    for (const handler of [h.onSheetMatters, h.onSheetSnapshot,
      h.onSheetChange, h.onSheetReset, h.onSheetFailure]) {
      expect(handler).toHaveBeenCalledTimes(sheets ? 1 : 0);
    }
    const read = conn.readStateSheet("lobby", "r-1").catch((e) => e.message);
    await settleSocket();
    expect(await read).toBe(sheets ? undefined : "unavailable");
    expect(appFrames(ws).map((frame) => frame.payload)).toEqual(sheets
      ? [{ version: "0", room_id: "lobby", request_id: "r-1" }] : []);
    conn.disconnect();
  }
});

it("routes panel pushes only on a join with sheets and panels", async () => {
  vi.useFakeTimers();
  for (const [sheets, panels] of [[true, true], [true, false], [false, true]]) {
    AckingWebSocket.instances = [];
    AckingWebSocket.sheets = sheets!;
    AckingWebSocket.panels = panels!;
    const h = { ...makeHandlers(), onSheetJoin: vi.fn(),
      onPanelChange: vi.fn() };
    const { conn, ws } = await connectAndJoin(h);
    for (const payload of [SERVER_EVENT_PAYLOADS.panel_changed, {
      room_id: "lobby", target: "none:room:lobby", unavailable: true },
    { room_id: "lobby", target: "none:room:lobby", row: {}, removed: [] }]) {
      injectServerPush(ws, "panel_changed", { ...payload, version: "0" });
    }
    expect(h.onPanelChange.mock.calls).toEqual(sheets && panels ? [
      [{ room_id: "lobby", target: "none:room:lobby",
        row: SERVER_EVENT_PAYLOADS.panel_changed!.row, removed: [] }],
      [{ room_id: "lobby", target: "none:room:lobby", unavailable: true }],
    ] : []);
    conn.disconnect();
  }
});

it("sends an empty marker set only to a marker-capable server", async () => {
  vi.useFakeTimers();
  try {
    for (const [supported, marker] of [
      [true, { action_marker_ids: [] }], [false, {}],
    ] as const) {
      AckingWebSocket.instances = [];
      AckingWebSocket.actionMarker = supported;
      const { conn, ws } = await connectAndJoin();
      const sends = [
        conn.sendInstruction(AGENT_ID, "text"),
        conn.sendInstruction(AGENT_ID, "", ["up-1"]),
      ];
      await settleSocket();
      await Promise.all(sends);
      const base = { version: "0", agent_id: AGENT_ID };
      expect(appFrames(ws).map((frame) => frame.payload)).toEqual([
        { ...base, text: "text", ...marker },
        { ...base, text: "", attachment_ids: ["up-1"], ...marker },
      ]);
      conn.disconnect();
    }
  } finally {
    AckingWebSocket.actionMarker = false;
    vi.useRealTimers();
  }
});

it.each([
  [{}, false, false],
  [{ action_marker: "v1" }, true, false],
  [{ action_marker: "v1", action_marker_clear: "v1" }, true, true],
  [{ action_marker: "v1", action_marker_clear: "v2" }, true, false],
])("reports the marker capabilities of a join with %j", async (
  reply, supported, clear,
) => {
  AckingWebSocket.markerReply = reply;
  const onActionMarkerJoin = vi.fn();
  const { conn } = await connectAndJoin(
    { ...makeHandlers(), onActionMarkerJoin } as ReturnType<typeof makeHandlers>,
  );
  expect(onActionMarkerJoin.mock.calls).toEqual([[supported, clear]]);
  conn.disconnect();
});

it("limits question events and answers to a live v1 join", async () => {
  // A server without question exchanges gets the step 1 payloads unchanged.
  AckingWebSocket.exchanges = false;
  const h = makeHandlers();
  const { conn, ws } = await connectAndJoin(h);
  const push = (socket: AckingWebSocket) => {
    for (const event of ["operator_questions_snapshot", "operator_question_changed"] as const)
      injectServerPush(socket, event, { version: "0", ...SERVER_EVENT_PAYLOADS[event] });
  };
  push(ws);
  expect(h.onQuestionSnapshot).toHaveBeenCalledWith([question]);
  expect(h.onQuestionChange).toHaveBeenCalledWith(question, ["old"]);
  for (const [option, comment] of [[0, "text"], [2, " "], [1, "both"]] as const)
    void conn.answerOperatorQuestion(question, option, comment);
  await settleSocket();
  const base = { version: "0", question_id: "q", revision: 1 };
  expect(appFrames(ws).map(f => f.payload)).toEqual([
    { ...base, question_comment: "text" }, { ...base, option: 2 },
    { ...base, option: 1, question_comment: "both" },
  ]);
  injectServerPush(ws, "phx_error", {});
  push(ws);
  AckingWebSocket.questions = false;
  await vi.advanceTimersByTimeAsync(1200);
  expect(h.onJoined).toHaveBeenCalledTimes(2);
  expect(h.onQuestionJoin.mock.calls).toEqual([[true, false], [false, false]]);
  expect(h.onJoinEnded.mock.invocationCallOrder.at(-1)!)
    .toBeLessThan(h.onQuestionJoin.mock.invocationCallOrder.at(-1)!);
  push(ws);
  await expect(conn.answerOperatorQuestion(question, 0, "no")).resolves
    .toEqual({ reason: "unavailable" });
  expect(appFrames(ws)).toHaveLength(3);
  expect(h.onQuestionSnapshot).toHaveBeenCalledOnce();
  expect(h.onQuestionChange).toHaveBeenCalledOnce();
  conn.disconnect();
});

it("asks back and claims revisions only on a server that takes them", async () => {
  const h = makeHandlers();
  const { conn, ws } = await connectAndJoin(h);
  expect(h.onQuestionJoin.mock.calls).toEqual([[true, true]]);
  void conn.answerOperatorQuestion(question, 0, "text");
  void conn.askBackOperatorQuestion({ ...question, revision: 2 }, "why?");
  await settleSocket();
  expect(appFrames(ws).map(f => [f.event, f.payload])).toEqual([
    ["answer_operator_question", { version: "0", question_id: "q",
      revision: 1, question_comment: "text", knows_revisions: true }],
    ["ask_back_operator_question", { version: "0", question_id: "q",
      revision: 2, question_comment: "why?" }],
  ]);
  AckingWebSocket.exchanges = false;
  injectServerPush(ws, "phx_error", {});
  await vi.advanceTimersByTimeAsync(1200);
  expect(h.onQuestionJoin.mock.calls.at(-1)).toEqual([true, false]);
  await expect(conn.askBackOperatorQuestion(question, "again")).resolves
    .toEqual({ reason: "unavailable" });
  expect(appFrames(ws)).toHaveLength(2);
  conn.disconnect();
});

const orderQuestion = {
  ...question,
  content: { ...question.content, order: true as const,
    options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] },
};

// The wire text, not the object: an older server refuses one field too many.
it("claims to know orders only for a question that asks for one", async () => {
  const h = makeHandlers();
  const { conn, ws } = await connectAndJoin(h);
  const answers: [typeof question, number, string, number[]?][] = [
    [question, 0, "text"], [question, 2, "", [1]], [question, 1, "both", []],
    [orderQuestion, 0, "", [2, 1]], [orderQuestion, 0, "why", []],
    [orderQuestion, 0, "both", [1, 2]],
  ];
  for (const [q, option, comment, order] of answers)
    void conn.answerOperatorQuestion(q, option, comment, order);
  await settleSocket();
  const base = '"question_id":"q","revision":1';
  const end = '"knows_revisions":true';
  const version = '"version":"0"';
  expect(appFrames(ws).map(f => JSON.stringify(f.payload))).toEqual([
    `{${base},"question_comment":"text",${end},${version}}`,
    `{${base},"option":2,${end},${version}}`,
    `{${base},"option":1,"question_comment":"both",${end},${version}}`,
    `{${base},"order":[2,1],${end},"knows_order":true,${version}}`,
    `{${base},"question_comment":"why",${end},"knows_order":true,${version}}`,
    `{${base},"order":[1,2],"question_comment":"both",${end},` +
      `"knows_order":true,${version}}`,
  ]);
  conn.disconnect();
});

it("reads an order and a matter and drops a list with a broken one", async () => {
  const h = makeHandlers();
  const { conn, ws } = await connectAndJoin(h);
  const snapshot = (row: object) => injectServerPush(ws,
    "operator_questions_snapshot", { version: "0", questions: [row] });
  const answered = (answer: object) => ({ ...orderQuestion, state: "answered",
    delivery: "kept", answer: { option: null, comment: null, ...answer } });
  for (const bad of [
    { ...orderQuestion, content: { ...orderQuestion.content, order: false } },
    { ...question, content: { ...question.content, order: true } },
    answered({ order: "21" }), answered({ order: [1.5] }),
    { ...question, matter: "m" }, { ...question, matter: { id: 1, title: "t" } },
    { ...question, matter: { id: "m" } },
  ]) snapshot(bad);
  expect(h.onQuestionSnapshot).not.toHaveBeenCalled();
  for (const good of [orderQuestion, answered({ order: [2, 1] }),
    answered({}), { ...question, matter: null },
    { ...question, matter: { id: "m", title: null } },
    { ...question, matter: { id: "m", title: "Exhibit" } }]) snapshot(good);
  expect(h.onQuestionSnapshot).toHaveBeenCalledTimes(6);
  conn.disconnect();
});

it("reads an exchange and drops a list with a broken one", async () => {
  const h = makeHandlers();
  const { conn, ws } = await connectAndJoin(h);
  const asked = (delivery: string, reply: unknown) => ({
    ...question, exchanges: [{ text: "why?", delivery, reply }],
  });
  const snapshot = (row: object) => injectServerPush(ws,
    "operator_questions_snapshot", { version: "0", questions: [row] });
  for (const bad of [asked("lost", null), asked("kept", 1),
    { ...question, exchanges: [{ delivery: "kept", reply: null }] },
    { ...question, exchanges: {} }]) snapshot(bad);
  expect(h.onQuestionSnapshot).not.toHaveBeenCalled();
  for (const delivery of ["kept", "handed_over", "accepted", "not_needed",
    "impossible"]) snapshot(asked(delivery, "because"));
  snapshot(asked("kept", null));
  expect(h.onQuestionSnapshot).toHaveBeenCalledTimes(6);
  conn.disconnect();
});

it("hands the requests of both marker events to the app", async () => {
  AckingWebSocket.markerReply = { action_marker: "v1" };
  const onActionMarkerSnapshot = vi.fn();
  const onActionMarkerChange = vi.fn();
  const { conn, ws } = await connectAndJoin({
    ...makeHandlers(), onActionMarkerSnapshot, onActionMarkerChange,
  } as ReturnType<typeof makeHandlers>);
  const rows = [
    { kind: "permission" },
    { kind: "permission_recovery", engine: "codex", switch_axes: null },
  ];
  injectServerPush(ws, "action_marker_snapshot", {
    version: "0", agents: {}, requests: { a: rows },
  });
  injectServerPush(ws, "action_marker_changed", {
    version: "0", agent_id: "a", markers: [], requests: rows.slice(1),
  });
  expect(onActionMarkerSnapshot.mock.calls).toEqual([
    [new Map(), new Map([["a", rows]])],
  ]);
  expect(onActionMarkerChange.mock.calls).toEqual([["a", [], undefined, rows.slice(1)]]);
  conn.disconnect();
});
