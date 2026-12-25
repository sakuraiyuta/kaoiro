import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import type { RpcObject } from "../src/app_server_rpc.js";
import { COMMAND, FILE, THREAD, harness, settle } from "./app_server_approval_harness.js";

const started = { type: "subAgentActivity", kind: "started", agentThreadId: "child" };
const spawn = { type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
  senderThreadId: THREAD, receiverThreadIds: ["child"] };

async function setup(item: RpcObject = started, method = "item/started") {
  const h = await harness();
  await h.reserve(); h.startNamed("t1"); await settle();
  h.item("t1", method, item); await settle();
  return h;
}

const childRequest = (h: Awaited<ReturnType<typeof harness>>, id: number,
  threadId = "child", turnId = "child-turn", method = COMMAND) =>
  h.request(id, turnId, { threadId, itemId: `i${id}` }, method);

describe("direct child approvals", () => {
  it.each([[started, "item/started"], [spawn, "item/completed"]] as const)(
    "routes the native launch and a second child turn", async (item, method) => {
      const h = await setup(item, method);
      childRequest(h, 1); await settle();
      expect(h.slots.at(-1)).toMatchObject({ tool_name: "codex:subagent:command_execution" });
      h.decide("req-1", true); await settle();
      childRequest(h, 2, "child", "next-turn"); await settle();
      h.decide("req-2", false); await settle();
      expect(h.f.replies()).toEqual([{ id: 1, result: { decision: "accept" } },
        { id: 2, result: { decision: "decline" } }]);
      await h.finish();
    });

  it.each(["sendInput", "resumeAgent", "closeAgent", "wait"])(
    "does not authorize a v1 %s event", async tool => {
      const h = await setup({ ...spawn, tool }, "item/completed");
      childRequest(h, 1); await settle();
      expect(h.slots).toEqual([]); expect(h.f.replies()[0]).toMatchObject({ id: 1, error: { code: -32601 } });
      await h.finish();
    });

  it("rejects unknown, grandchild, prior-turn and child-after-terminal requests", async () => {
    const h = await setup();
    childRequest(h, 1, "unknown"); childRequest(h, 2, "grandchild");
    h.completed("t1"); await settle();
    childRequest(h, 3); await settle();
    await h.reserve("next"); h.startNamed("t2"); await settle();
    childRequest(h, 4); await settle();
    expect(h.slots).toEqual([]);
    expect(h.f.replies().map(x => (x.error as { code: number }).code)).toEqual([-32601, -32601, -32601, -32601]);
    await h.finish();
  });

  it.each([
    ["failed v1", THREAD, "t1", "item/completed", { ...spawn, status: "failed", receiverThreadIds: ["x"] }],
    ["two receivers", THREAD, "t1", "item/completed", { ...spawn, receiverThreadIds: ["x", "y"] }],
    ["different sender", THREAD, "t1", "item/completed", { ...spawn, senderThreadId: "other", receiverThreadIds: ["x"] }],
    ["grandchild v1", "child", "ct", "item/completed", { ...spawn, senderThreadId: "child", receiverThreadIds: ["x"] }],
    ["grandchild v2", "child", "ct", "item/started", { ...started, agentThreadId: "x" }],
  ] as const)("does not authorize %s", async (_label, threadId, turnId, method, item) => {
    const h = await setup();
    h.f.send({ method, params: { threadId, turnId, item } });
    childRequest(h, 1, "x"); await settle();
    expect(h.slots).toEqual([]);
    expect(h.f.replies()).toMatchObject([{ id: 1, error: { code: -32601 } }]);
    await h.finish();
  });

  it.each(["resolved", "disconnect"])("clears a pending child on %s without a reply", async event => {
    const h = await setup(); childRequest(h, 1); await settle();
    if (event === "resolved") h.resolved(1); else h.f.eof();
    await settle(); h.decide("req-1", true); h.completed("t1"); await settle();
    expect(h.f.replies()).toEqual([]); expect(h.slots.at(-1)).toBeNull();
    await h.finish();
  });

  it("does not accept a child completed event or model text as a launch", async () => {
    const h = await setup({ ...started, kind: "completed" });
    h.item("t1", "item/started", { type: "agentMessage", text: JSON.stringify(started) });
    childRequest(h, 1); await settle();
    expect(h.slots).toEqual([]); expect(h.f.replies()[0]).toMatchObject({ error: { code: -32601 } });
    await h.finish();
  });

  it("declines pending children on abort and rejects a request before the parent terminal", async () => {
    const h = await setup(); childRequest(h, 1); await settle();
    h.transport.abortApprovals("tok"); childRequest(h, 2); await settle();
    h.decide("req-1", true); h.completed("t1"); await settle();
    expect(h.slots.at(-1)).toBeNull();
    expect(h.f.replies()).toMatchObject([{ id: 1, result: { decision: "decline" } },
      { id: 2, error: { code: -32601 } }]);
    await h.finish();
  });

  it("declines a pending child at parent completion and ignores a late decision", async () => {
    const h = await setup(); childRequest(h, 1); await settle();
    h.completed("t1"); await settle(); h.decide("req-1", true);
    expect(h.f.replies()).toEqual([{ id: 1, result: { decision: "decline" } }]);
    await h.finish();
  });

  it("keeps large child file-change origin and excludes the inactivity estimate", async () => {
    const h = await setup();
    h.f.send({ method: "item/started", params: { threadId: "child", turnId: "ct",
      item: { type: "fileChange", id: "i1", changes: [{ path: "x", diff: "x".repeat(17000) }] } } });
    childRequest(h, 1, "child", "ct", FILE); await settle();
    expect(h.slots.at(-1)).toMatchObject({ tool_name: "codex:subagent:file_change", truncated: true });
    expect(h.slots.at(-1)?.input).toBeUndefined();
    h.decide("req-1", false); childRequest(h, 2); await settle();
    expect(h.slots.at(-1)?.input).not.toHaveProperty("inactivity_limit_ms");
    await h.finish();
  });
  it.each([{ approvals: false }, { policy: "never" as const }])(
    "rejects a known child when the parent gate is closed: %o", async options => {
      const h = await harness(options); await h.reserve(); h.startNamed("t1"); await settle();
      h.item("t1", "item/started", started); childRequest(h, 1); await settle();
      expect(h.slots).toEqual([]); expect(h.f.replies()[0]).toMatchObject({ error: { code: -32601 } });
      await h.finish();
    });

  it("rejects an early request without reconsidering it after the child is known", async () => {
    const h = await harness(); await h.reserve(); h.startNamed("t1"); await settle();
    childRequest(h, 1); h.item("t1", "item/started", started); await settle();
    expect(h.slots).toEqual([]); expect(h.f.replies()[0]).toMatchObject({ error: { code: -32601 } });
    childRequest(h, 2); await settle(); expect(h.slots.at(-1)).toMatchObject({ request_id: "req-1" });
    await h.finish();
  });

  it("separates parallel decisions and file snapshots from the parent and other child", async () => {
    const h = await setup();
    h.item("t1", "item/started", { ...started, agentThreadId: "child2" });
    for (const [threadId, turnId, id, diff] of [
      [THREAD, "t1", "i1", "parent"], ["child", "ct1", "i2", "first"],
      ["child2", "ct2", "i3", "second"],
    ]) h.f.send({ method: "item/started", params: { threadId, turnId,
      item: { type: "fileChange", id, changes: [{ path: "x", diff }] } } });
    h.request(1, "t1", { itemId: "i1" }, FILE);
    childRequest(h, 2, "child", "ct1", FILE); childRequest(h, 3, "child2", "ct2", FILE);
    await settle();
    expect(h.slots.filter(Boolean).map(x => x?.input?.changes)).toEqual([
      [{ path: "x", diff: "parent" }], [{ path: "x", diff: "first" }],
      [{ path: "x", diff: "second" }],
    ]);
    h.decide("req-3", false); h.decide("req-2", true); h.decide("req-1", false);
    expect(h.f.replies()).toEqual([{ id: 3, result: { decision: "decline" } },
      { id: 2, result: { decision: "accept" } }, { id: 1, result: { decision: "decline" } }]);
    await h.finish();
  });

  it("keeps the parent snapshot allowance when the child's allowance is full", async () => {
    const h = await setup();
    for (let i = 0; i < 256; i++) h.f.send({ method: "item/started", params: {
      threadId: "child", turnId: "ct", item: { type: "fileChange", id: `child-${i}`, changes: [] },
    } });
    h.item("t1", "item/started", { type: "fileChange", id: "i1", changes: [{ path: "p" }] });
    h.request(1, "t1", { itemId: "i1" }, FILE); await settle();
    expect(h.slots.at(-1)?.input?.changes).toEqual([{ path: "p" }]);
    await h.finish();
  });

});
