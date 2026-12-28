import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import { ServerLink } from "../src/transport.js";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";

const until = async (check: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > end) throw new Error("loopback condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

it("replays offline compaction start/end before reannouncing the cached end", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let latest: Record<string, unknown> = {};
  const wire = await phoenixLoopback(async count => {
    if (count === 2) await held;
    return {};
  }, (event, payload) => {
    if (event === "envelope") latest = payload;
    return event === "directory_request" ? { agents: [{
      agent_id: "compact.peer", persona: { id: "p" }, state: "thinking",
      compacting: (latest.ext as Record<string, unknown>)?.compacting,
    }], users: [] } : {};
  });
  let joins = 0;
  const link = new ServerLink(wire.url, "compact.peer", {
    personaId: "p", onHydration: () => { joins++; },
  });
  try {
    await until(() => joins === 1);
    wire.push("phx_error", {});await until(() => wire.joins === 2);
    const base = { version: "0", agent_id: "compact.peer", ts: "T",
      type: "state_change", state: "thinking", payload: {},
      persona: { id: "p", name: "P", sprite_set: "p" },
      display_name: "P" } as const;
    link.send({ ...base, ext: { compacting: true } });
    link.send({ ...base, ext: {} });release();
    await until(() => joins === 2 && wire.received.filter(x => x.event === "envelope").length >= 3);
    const ext = wire.received.filter(x => x.event === "envelope")
      .map(x => (x.payload.ext as Record<string, unknown>).compacting);
    expect(ext).toEqual([true, undefined, undefined]);
    expect((await link.requestDirectory()).agents[0]).not.toHaveProperty("compacting");
  } finally { release();link.close();await wire.close(); }
});

describe("ServerLink status_line capability on real Phoenix WebSocket (issue 1347)", () => {
  it("fails immediately mid-join, blocks pushes on an unsupported/rolled-back server, and allows pushes when status_line v1 is advertised", async () => {
    let releaseFirstJoin!: () => void;
    const firstJoinHeld = new Promise<void>((resolve) => {
      releaseFirstJoin = resolve;
    });

    // Join 1: old server omitting status_line (held initially to exercise mid-join).
    // Join 2: supporting server advertising status_line: "v1".
    // Join 3: rolled-back server omitting status_line again.
    let join1Seen = false;
    const wire = await phoenixLoopback(
      async (count) => {
        if (count === 1) {
          join1Seen = true;
          await firstJoinHeld;
          return {};
        }
        if (count === 2) return { status_line: "v1", conversation_tools: "v1" };
        return {};
      },
      (event, payload) => {
        if (event === "conversation_list_request") return { conversations: [] };
        if (event === "conversation_close_request") {
          return { status: "closed", conversation_id: payload.conversation_id };
        }
        if (event === "directory_request") return { agents: [], users: [] };
        if (event === "status_line_set") {
          return {
            status_line: {
              bytes: Buffer.byteLength(String(payload.text ?? ""), "utf8"),
              truncated: false,
              updated_at: "2026-12-06T00:00:00Z",
            },
          };
        }
        if (event === "status_line_get") {
          return { agent_id: String(payload.agent_id ?? ""), status_line: null };
        }
        return {};
      },
    );

    let hydrations = 0;
    const link = new ServerLink(wire.url, "yoshie.1347", {
      personaId: "yoshie",
      onHydration: () => {
        hydrations += 1;
      },
    });
    const statusFrames = () =>
      wire.received.filter(
        (item) => item.event === "status_line_set" || item.event === "status_line_get",
      );
    const conversationEvents = () =>
      wire.received.filter((item) => item.event.startsWith("conversation_"));
    const signal = new AbortController().signal;

    try {
      // Mid-join: phx_join has reached the server, reply is still held.
      await until(() => join1Seen);
      expect(await link.setStatusLine("mid-join")).toEqual({
        kind: "error",
        reason: "not_connected",
      });
      expect(await link.readStatusLine("peer.1")).toEqual({
        kind: "error",
        reason: "not_connected",
      });
      expect(await link.requestConversations(false)).toEqual({ error: "not_connected" });

      // Release join 1 (server without status_line capability).
      releaseFirstJoin();
      await until(() => hydrations === 1);
      expect(statusFrames()).toEqual([]);

      // Unsupported server: both calls fail immediately without pushing or reconnecting.
      expect(await link.setStatusLine("unsupported")).toEqual({
        kind: "error",
        reason: "status_line_unsupported",
      });
      expect(await link.readStatusLine("peer.1")).toEqual({
        kind: "error",
        reason: "status_line_unsupported",
      });
      expect(statusFrames()).toEqual([]);
      expect(wire.joins).toBe(1);
      expect(await link.requestConversationClose("cid", signal)).toEqual({
        error: "conversation_tools_unsupported",
      });
      expect(conversationEvents()).toEqual([]);
      // Same connection remains healthy for ordinary requests.
      expect(await link.requestDirectory()).toEqual({ agents: [], users: [] });
      expect(wire.joins).toBe(1);

      // Rejoin to a supporting server (join 2: status_line: "v1").
      wire.drop();
      await until(() => hydrations === 2);
      expect(await link.setStatusLine("working")).toEqual({
        kind: "ok",
        status_line: { bytes: 7, truncated: false, updated_at: "2026-12-06T00:00:00Z" },
      });
      expect(await link.readStatusLine("peer.1")).toEqual({
        kind: "ok",
        agent_id: "peer.1",
        status_line: null,
      });
      expect(statusFrames().map((item) => item.event)).toEqual([
        "status_line_set",
        "status_line_get",
      ]);
      expect(await link.requestConversations(true)).toEqual({ conversations: [] });
      expect(await link.requestConversationClose("cid", signal)).toEqual({
        status: "closed", conversation_id: "cid",
      });
      expect(await link.requestConversationClose("cid", AbortSignal.abort())).toEqual({
        error: "stale_tool_call",
      });
      expect(conversationEvents().map((item) => item.payload)).toEqual([
        { version: "0", include_closed: true },
        { version: "0", conversation_id: "cid" },
      ]);

      // Server-only rollback (join 3: status_line omitted again).
      wire.drop();
      await until(() => hydrations === 3);
      expect(await link.setStatusLine("after rollback")).toEqual({
        kind: "error",
        reason: "status_line_unsupported",
      });
      expect(await link.readStatusLine("peer.1")).toEqual({
        kind: "error",
        reason: "status_line_unsupported",
      });
      expect(statusFrames().map((item) => item.event)).toEqual([
        "status_line_set",
        "status_line_get",
      ]);
      expect(wire.joins).toBe(3);
      expect(await link.requestConversations(false)).toEqual({
        error: "conversation_tools_unsupported",
      });
      expect(conversationEvents()).toHaveLength(2);
      expect(await link.requestDirectory()).toEqual({ agents: [], users: [] });
      expect(wire.joins).toBe(3);
    } finally {
      releaseFirstJoin();
      link.close();
      await wire.close();
    }
  }, 30_000);
});

it.each([false, true])("keeps the initial question tools decision across rejoin (%s)", async initial => {
  const cap = { operator_questions: "v1" };
  const wire = await phoenixLoopback(
    n => n === 1 && !initial ? {} : cap,
    () => ({ version: "0", question: null }),
  );
  let joins = 0;
  const link = new ServerLink(wire.url, "question.peer", {
    personaId: "p", operatorQuestions: "v1", onHydration: () => { joins++; },
  });

  try {
    await until(() => joins === 1);
    expect(link.operatorQuestionsAvailable()).toBe(initial);
    wire.drop();
    await until(() => joins === 2);
    const declarations = wire.received.filter(x => x.event === "phx_join")
      .map(x => x.payload.operator_questions);
    expect(declarations).toEqual(["v1", initial ? "v1" : undefined]);
    expect(link.operatorQuestionsAvailable()).toBe(initial);
    const claim = await link.requestOperatorQuestion("claim");
    if (initial) expect(claim).toEqual({ ok: true, value: { version: "0", question: null } });
    else expect(claim.ok).toBe(false);
    expect(wire.received.filter(x => x.event === "operator_question_claim"))
      .toHaveLength(initial ? 1 : 0);
  } finally {
    link.close();
    await wire.close();
  }
});

it.each([false, true])("keeps the initial exchanges decision across rejoin (%s)", async initial => {
  const cap = { operator_questions: "v1", operator_question_exchanges: "v1" };
  const wire = await phoenixLoopback(
    n => n === 1 && !initial ? { operator_questions: "v1" } : cap, () => ({}),
  );
  let joins = 0;
  const link = new ServerLink(wire.url, "question.peer", {
    personaId: "p", operatorQuestions: "v1", operatorQuestionExchanges: "v1",
    onHydration: () => { joins++; },
  });
  try {
    await until(() => joins === 1);
    wire.drop();
    await until(() => joins === 2);
    expect(wire.received.filter(x => x.event === "phx_join")
      .map(x => [x.payload.operator_questions, x.payload.operator_question_exchanges]))
      .toEqual([["v1", "v1"], ["v1", initial ? "v1" : undefined]]);
    expect(link.operatorQuestionsAvailable()).toBe(true);
    expect(link.operatorQuestionExchangesAvailable()).toBe(initial);
  } finally {
    link.close();
    await wire.close();
  }
});

it.each([false, true])("keeps the initial state sheet decision across rejoin (%s)", async initial => {
  const wire = await phoenixLoopback(
    n => n === 1 && !initial ? {} : { state_sheet: "v1" },
    () => ({ version: "0", target: "none:room:lobby", revision: 0 }),
  );
  let joins = 0;
  const link = new ServerLink(wire.url, "sheet.peer", {
    personaId: "p", stateSheet: "v1", onHydration: () => { joins++; },
  });
  try {
    await until(() => joins === 1);
    expect(link.stateSheetAvailable()).toBe(initial);
    wire.drop();
    await until(() => joins === 2);
    expect(wire.received.filter(x => x.event === "phx_join").map(x => x.payload.state_sheet))
      .toEqual(["v1", initial ? "v1" : undefined]);
    expect(link.stateSheetAvailable()).toBe(initial);
    expect((await link.requestStateSheet("sheet_target")).ok).toBe(initial);
    expect(wire.received.filter(x => x.event === "sheet_target")).toHaveLength(initial ? 1 : 0);
  } finally {
    link.close();
    await wire.close();
  }
});

it("ends an unanswered report on close", async () => {
  const wire = await phoenixLoopback(() => ({ state_sheet: "v1" }),
    event => event === "report_state" ? new Promise<never>(() => {}) : {});
  const link = new ServerLink(wire.url, "sheet.peer", { personaId: "p", stateSheet: "v1" });
  try {
    await until(() => link.stateSheetAvailable());
    const report = link.requestStateSheet("report_state");
    await until(() => wire.received.some(e => e.event === "report_state"));
    link.close();
    expect(await report).toEqual({ ok: false, reason: "sheet_change_unconfirmed" });
  } finally { link.close(); await wire.close(); }
});

it("ends an unanswered question claim on close", async () => {
  const wire = await phoenixLoopback(() => ({ operator_questions: "v1" }),
    event => event === "operator_question_claim" ? new Promise<never>(() => {}) : {});
  const link = new ServerLink(wire.url, "question.peer", {
    personaId: "p", operatorQuestions: "v1",
  });
  try {
    await until(() => link.operatorQuestionsAvailable());
    const claim = link.requestOperatorQuestion("claim");
    await until(() => wire.received.some(e => e.event === "operator_question_claim"));
    link.close();
    expect(await claim).toEqual({ ok: false, reason: "question_change_unconfirmed" });
  } finally { link.close(); await wire.close(); }
});
