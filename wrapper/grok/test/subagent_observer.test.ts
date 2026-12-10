import "../../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { makeTask } from "@kaoiro/agent-common";
import { MAX_ACTIVE_TASK_CACHE_BYTES, MAX_ACTIVE_TASK_CACHE_ENTRIES } from "../../core/src/transport.js";
import { SUBAGENT_LIMIT, SubagentObserver } from "../src/grok/subagent_observer.js";

type Note = { sessionId: string; update: Record<string, unknown> };
const observed = JSON.parse(readFileSync(new URL(
  "./fixtures/subagent-observed.json", import.meta.url), "utf8")) as {
    parallel: Note[]; "final-sleep": Note[]; progress: Note;
  };
const parallel = observed.parallel;
const cancelled = observed["final-sleep"];
const changed = (note: Note, update: Record<string, unknown>): Note =>
  ({ ...note, update: { ...note.update, ...update } });

describe("Grok subagent observer", () => {
  it("projects interleaved observed children and suppresses duplicates", () => {
    const observer = new SubagentObserver();
    const send = vi.fn();
    const parent = parallel[0]!.sessionId;
    observer.observe(observed.progress, parent, send);
    for (const note of parallel) observer.observe(note, parent, send);
    observer.observe(parallel[0]!, parent, send);
    observer.observe(parallel[2]!, parent, send);
    expect(send.mock.calls.map(([value]) => [value.kind, value.status])).toEqual([
      ["started", "running"], ["started", "running"],
      ["completed", "completed"], ["completed", "completed"],
    ]);
    expect(send.mock.calls.map(([value]) => value.task_id)).toEqual([
      parallel[0]!.update.subagent_id, parallel[1]!.update.subagent_id,
      parallel[0]!.update.subagent_id, parallel[1]!.update.subagent_id,
    ]);
    expect(send.mock.calls.map(([value]) => value.task_type)).toEqual([
      "local_agent", "local_agent", "local_agent", "local_agent",
    ]);
  });

  it("maps observed cancellation and does not treat unknown status as success", () => {
    const send = vi.fn();
    const parent = cancelled[0]!.sessionId;
    const first = new SubagentObserver();
    first.observe(cancelled[0]!, parent, send);
    first.observe(cancelled[1]!, parent, send);
    expect(send.mock.calls[1]![0].status).toBe("stopped");
    const second = new SubagentObserver();
    second.observe(cancelled[0]!, parent, send);
    second.observe(changed(cancelled[1]!, { status: "unmeasured" }), parent, send);
    expect(send.mock.calls[3]![0].status).toBe("failed");
  });

  it("rejects unmatched, malformed and foreign notifications without closing a child", () => {
    const observer = new SubagentObserver();
    const send = vi.fn();
    const start = parallel[0]!;
    const end = parallel[2]!;
    const parent = start.sessionId;
    observer.observe(end, parent, send);
    observer.observe({ update: { ...start.update, parent_session_id: undefined } },
      undefined, send);
    observer.observe({ ...start, sessionId: "foreign" }, parent, send);
    observer.observe(changed(start, { parent_session_id: "foreign" }), parent, send);
    observer.observe(changed(start, { subagent_id: "tasklist" }), parent, send);
    observer.observe(changed(start, { subagent_id: "a".repeat(257) }), parent, send);
    observer.observe(changed(start, { subagent_id: "\ud800" }), parent, send);
    observer.observe(changed(start, { attempt_id: "" }), parent, send);
    observer.observe(changed(start, { child_session_id: "" }), parent, send);
    observer.observe(changed(start, { child_session_id: parent }), parent, send);
    expect(send).not.toHaveBeenCalled();
    observer.observe(start, parent, send);
    observer.observe(changed(end, { attempt_id: "other" }), parent, send);
    observer.observe(changed(end, { child_session_id: "other" }), parent, send);
    expect(send).toHaveBeenCalledTimes(1);
    observer.observe(end, parent, send);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps admitted children until their end after the limit", () => {
    const observer = new SubagentObserver(1);
    const send = vi.fn();
    const parent = parallel[0]!.sessionId;
    observer.observe(parallel[0]!, parent, send);
    observer.observe(parallel[1]!, parent, send);
    observer.observe(parallel[2]!, parent, send);
    expect(send.mock.calls.map(([value]) => value.kind)).toEqual(["started", "completed"]);
  });

  it("limits identifiers by UTF-8 bytes at the 256-byte boundary", () => {
    const observer = new SubagentObserver();
    const send = vi.fn();
    const start = parallel[0]!;
    const accepted = "é".repeat(128);
    const rejected = "é".repeat(129);
    expect(Buffer.byteLength(accepted)).toBe(256);
    expect(Buffer.byteLength(rejected)).toBe(258);
    observer.observe(changed(start, { subagent_id: accepted }), start.sessionId, send);
    observer.observe(changed(start, { subagent_id: rejected }), start.sessionId, send);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].task_id).toBe(accepted);
  });

  it("accepts the session_id alias for matching notifications", () => {
    const observer = new SubagentObserver();
    const send = vi.fn();
    const { sessionId, ...note } = parallel[0]!;
    observer.observe({ ...note, session_id: sessionId }, sessionId, send);
    expect(send).toHaveBeenCalledOnce();
  });

  it("fits the per-generation limit in both replay cache bounds", () => {
    const config = { agent_id: "a".repeat(256), server_url: "ws://x",
      persona: { id: "a".repeat(256), name: "\0".repeat(256),
        sprite_set: "\0".repeat(256) }, display_name: "\0".repeat(256) };
    const envelope = makeTask(config, "waiting_permission", "2026-12-10T12:00:00.000Z",
      { kind: "started", status: "running", task_id: "\0".repeat(256),
        task_type: "local_agent" });
    const bytes = Buffer.byteLength(JSON.stringify(envelope));
    expect(bytes).toBe(7190);
    expect(bytes * SUBAGENT_LIMIT).toBeLessThanOrEqual(MAX_ACTIVE_TASK_CACHE_BYTES);
    expect(SUBAGENT_LIMIT).toBeLessThanOrEqual(MAX_ACTIVE_TASK_CACHE_ENTRIES);
  });
});
