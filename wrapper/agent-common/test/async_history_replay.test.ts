import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { makeLog, type WrapperConfig, type SidecarRecord } from "../src/index.js";
import { AsyncHistoryReplay, type AsyncHistoryJob, type AsyncHistoryReplayOptions, type AsyncHistorySnapshot } from "../src/async_history_replay.js";
const MAX_HISTORY = 200;

const config: WrapperConfig = { agent_id: "history", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://unused" };
const row = (text: string, kind: "assistant" | "user" = "assistant") => makeLog(config, "idle", "T", { kind, text });
function deferred() { let resolve!: () => void;const promise = new Promise<void>(r => { resolve = r; });return { promise, resolve }; }
function fixture(resume = true, antigravity = false, extra: Partial<AsyncHistoryReplayOptions<AsyncHistorySnapshot>> = {}) {
  const events: unknown[] = [], jobs: AsyncHistoryJob<AsyncHistorySnapshot>[] = [];
  let connected = true, generation = 1;
  const readSidecar = vi.fn((): SidecarRecord[] => []), warn = vi.fn();
  const replay = new AsyncHistoryReplay<AsyncHistorySnapshot>({ limit: MAX_HISTORY, warningPrefix: "test", onError: error => { throw error; }, schedule: job => jobs.push(job),
    ...(antigravity ? { holdFromVerdict: true, completeWithoutReset: true } : {}),
    captureFence: () => { const captured = generation;return () => connected && captured === generation; },
    seedState: () => events.push("state"), sessionId: () => "thread", readSidecar,
    sendHistoryReset: id => events.push(["reset", id]), sendEnvelope: e => events.push(e),
    sendReplayIa: id => events.push(["ia", id]), sendHistoryReplayComplete: id => events.push(["complete", id]),
    ...(resume ? { legacyResumeSessionId: "thread" } : {}), warn, ...extra });
  const verdict = (id: string) => replay.onVerdict({ replay_required: true, replay_id: id });
  return { replay, events, jobs, readSidecar, warn, verdict,
    disconnect: () => { connected = false; }, rejoin: () => { generation += 1;connected = true; } };
}

it.each(["full", "tail"] as const)("publishes %s in bounded display order only after readiness and asynchronous completion", async coverage => {
  const f = fixture(), logs = [row("first"), row("last")];f.verdict("r1");expect(f.jobs).toHaveLength(0);
  f.replay.markReady();expect(f.jobs).toHaveLength(1);const gate = deferred();
  const job = f.jobs[0]!(async () => { await gate.promise;return { coverage, logs }; });
  expect(f.events).toEqual([]);gate.resolve();await job;
  expect(f.events).toEqual(["state", ["reset", "r1"], ...logs, ["complete", "r1"]]);
  expect(f.readSidecar).toHaveBeenCalledTimes(1);
});

it("preserves default immediate user delivery before the scheduled job", () => {
  const f = fixture();f.replay.markReady();f.verdict("r");
  f.replay.sendLiveLog(row("new", "user"));
  expect(f.events).toEqual([row("new", "user")]);
});

it("holds user rows from verdict through reset and orders them after history", async () => {
  const f = fixture(true, true);f.replay.markReady();f.verdict("r");
  const user = { ...row("new", "user"), ts: "2026-01-01T00:00:00.000Z" };
  const history = { ...row("old"), ts: "2026-01-02T00:00:00.000Z" };
  f.replay.sendLiveLog(user);expect(f.events).toEqual([]);
  await f.jobs[0]!(async () => ({ coverage: "full", logs: [history] }));
  expect(f.events.slice(0, 4)).toEqual(["state", ["reset", "r"], history, ["complete", "r"]]);
  expect(Date.parse((f.events[4] as typeof user).ts)).toBeGreaterThan(Date.parse(history.ts));
});

it("closes an empty attempt without resetting or changing user timestamps", async () => {
  const f = fixture(true, true);f.replay.markReady();f.verdict("r");
  const user = row("new", "user");f.replay.sendLiveLog(user);
  await f.jobs[0]!(async () => ({ coverage: "full", logs: [] }));
  expect(f.events).toEqual([["complete", "r"], user]);
});

it("releases held rows on close when the scheduled job never runs", () => {
  const f = fixture(true, true);f.replay.markReady();f.verdict("r");
  const user = row("new", "user");f.replay.sendLiveLog(user);f.replay.close();
  expect(f.events).toEqual([user]);
});

it("holds only user rows, and drops nothing after close", () => {
  const f = fixture(true, true);f.replay.markReady();f.verdict("r");
  const user = row("new", "user"), request = { ...row("ask"), type: "permission_request" as const };
  const late = row("late", "user"), state = { ...row("stopped"), type: "state_change" as const };
  f.replay.sendLiveLog(user);f.replay.sendLiveLog(request);expect(f.events).toEqual([request]);
  f.replay.close();f.replay.sendLiveLog(late);f.replay.sendLiveLog(state);
  expect(f.events).toEqual([request, user, late, state]);
});

it("completes a failed read without resetting and preserves timestamps", async () => {
  const f = fixture(true, true);f.replay.markReady();f.verdict("r");
  const user = row("new", "user");f.replay.sendLiveLog(user);
  await expect(f.jobs[0]!(async () => { throw new Error("failed"); })).rejects.toThrow("failed");
  expect(f.events).toEqual([["complete", "r"], user]);
});

it.each(["close", "supersede"])("does not complete a read that fails after %s", async how => {
  const f = fixture(true, true);f.replay.markReady();f.verdict("r");
  const gate = deferred();
  const job = f.jobs[0]!(async () => { await gate.promise;throw new Error("aborted"); });
  if (how === "close") f.replay.close();else f.verdict("r2");
  gate.resolve();await expect(job).rejects.toThrow("aborted");
  expect(f.events).toEqual([]);
});

it("releases held rows when the queued job has lost its fence", async () => {
  const f = fixture(true, true);f.replay.markReady();f.verdict("r");
  const user = row("new", "user");f.replay.sendLiveLog(user);f.disconnect();
  await f.jobs[0]!(async () => ({ coverage: "full", logs: [] }));
  expect(f.events).toEqual([user]);
});

it("does not resume holding after an already completed verdict is repeated", async () => {
  const f = fixture(true, true);f.replay.markReady();f.verdict("r");
  await f.jobs[0]!(async () => ({ coverage: "full", logs: [] }));
  f.verdict("r");f.replay.sendLiveLog(row("new", "user"));
  expect(f.events).toEqual([["complete", "r"], row("new", "user")]);
});

it("leaves the projection intact on incomplete history and retries only a new modern replay id", async () => {
  const f = fixture();f.replay.markReady();f.verdict("r1");
  await f.jobs[0]!(async () => ({ coverage: "incomplete", reason: "invalid_response", logs: [row("partial")] }));
  expect(f.events).toEqual([]);expect(f.readSidecar).not.toHaveBeenCalled();expect(f.warn).toHaveBeenCalledTimes(1);
  expect(f.warn.mock.calls[0]?.[0]).toContain("history_unavailable: invalid_response");
  f.verdict("r1");expect(f.jobs).toHaveLength(1);
  f.rejoin();f.verdict("r2");f.verdict("r2");expect(f.jobs).toHaveLength(2);
  await f.jobs[1]!(async () => ({ coverage: "full", logs: [row("retry")] }));
  expect(f.events).toEqual(["state", ["reset", "r2"], row("retry"), ["complete", "r2"]]);
});

it("does not retry a legacy resume after incomplete history or read a fresh legacy session", async () => {
  const f = fixture();f.replay.onVerdict(null);f.replay.markReady();
  await f.jobs[0]!(async () => ({ coverage: "incomplete", reason: "rpc_rejected", logs: [] }));
  f.rejoin();f.replay.onVerdict(null);expect(f.jobs).toHaveLength(1);expect(f.events).toEqual([]);
  const fresh = fixture(false);fresh.replay.onVerdict(null);fresh.replay.markReady();expect(fresh.jobs).toHaveLength(0);
});

it("discards an obsolete snapshot and carries user rows through the replacement replay", async () => {
  const f = fixture(), gate = deferred();f.replay.markReady();f.verdict("old");
  const old = f.jobs[0]!(async () => { await gate.promise;return { coverage: "full", logs: [row("obsolete")] }; });
  f.replay.sendLiveLog(row("queued", "user"));f.replay.sendLiveLog(row("live assistant"));
  f.rejoin();f.verdict("new");gate.resolve();await old;
  expect(f.events).toEqual([row("live assistant")]);
  await f.jobs[1]!(async () => ({ coverage: "full", logs: [row("current")] }));
  expect(f.events).toEqual([row("live assistant"), "state", ["reset", "new"], row("current"), ["complete", "new"], row("queued", "user")]);
});

it("never publishes into a disconnected socket before a replacement verdict arrives", async () => {
  const f = fixture(), gate = deferred();f.replay.markReady();f.verdict("old");
  const old = f.jobs[0]!(async () => { await gate.promise;return { coverage: "full", logs: [row("obsolete")] }; });
  f.replay.sendLiveLog(row("queued", "user"));f.disconnect();gate.resolve();await old;expect(f.events).toEqual([]);
  f.rejoin();f.replay.onVerdict({ replay_required: false });expect(f.events).toEqual([row("queued", "user")]);
});

it("bounds only the user rows held during read and synchronous replay publication", async () => {
  const f = fixture(), gate = deferred();f.replay.markReady();f.replay.sendLiveLog(row("before", "user"));f.verdict("r");
  const job = f.jobs[0]!(async () => { await gate.promise;return { coverage: "full", logs: [] }; });
  for (let n = 0; n <= MAX_HISTORY; n++) f.replay.sendLiveLog(row(String(n), "user"));
  expect(f.events).toEqual([row("before", "user")]);gate.resolve();await job;
  expect(f.events).toEqual([row("before", "user"), "state", ["reset", "r"], ["complete", "r"], ...Array.from({ length: MAX_HISTORY }, (_, n) => row(String(n + 1), "user"))]);
  f.replay.sendLiveLog(row("after", "user"));expect(f.events.at(-1)).toEqual(row("after", "user"));
});

it("releases buffered user rows after incomplete history without a reset", async () => {
  const f = fixture(), gate = deferred();f.replay.markReady();f.verdict("r");
  const job = f.jobs[0]!(async () => { await gate.promise;return { coverage: "incomplete", logs: [] }; });
  f.replay.sendLiveLog(row("queued", "user"));gate.resolve();await job;
  expect(f.events).toEqual([row("queued", "user")]);expect(f.warn).toHaveBeenCalledTimes(1);
});

it("coalesces obsolete requests before reading and suppresses publication after close", async () => {
  const f = fixture();f.replay.markReady();f.verdict("old");f.verdict("new");
  const read = vi.fn(async () => ({ coverage: "full" as const, logs: [] }));await f.jobs[0]!(read);expect(read).not.toHaveBeenCalled();
  const gate = deferred(), job = f.jobs[1]!(async () => { await gate.promise;return { coverage: "full", logs: [] }; });
  f.replay.sendLiveLog(row("held", "user"));f.replay.close();gate.resolve();await job;expect(f.events).toEqual([]);
});


it("keeps sidecar replay between transcript logs and completion", async () => {
  const f = fixture();f.readSidecar.mockReturnValue([{ ingress_stamp: [1, 1], envelope: row("sidecar") }]);
  f.replay.markReady();f.verdict("r");
  await f.jobs[0]!(async () => ({ coverage: "full", logs: [row("history")] }));
  expect(f.events).toEqual(["state", ["reset", "r"], row("history"), ["ia", "r"], ["complete", "r"]]);
});

it("does not replace an in-flight read with the same verdict", async () => {
  const f = fixture(), gate = deferred();f.replay.markReady();f.verdict("r");
  const job = f.jobs[0]!(async () => { await gate.promise;return { coverage: "full", logs: [row("history")] }; });
  f.verdict("r");gate.resolve();await job;expect(f.jobs).toHaveLength(1);
  expect(f.events).toEqual(["state", ["reset", "r"], row("history"), ["complete", "r"]]);
});

it("rejects a replay request without an id without reading or resetting", () => {
  const f = fixture();f.replay.markReady();f.replay.onVerdict({ replay_required: true });
  expect(f.jobs).toHaveLength(0);expect(f.events).toEqual([]);expect(f.warn).toHaveBeenCalledTimes(1);
});

it.each(["thread", null])("repeats waiting rows once before each completion, with session %s", async session => {
  const history = { ...row("old"), ts: "2026-01-02T00:00:00.000Z" }, at = (ms: number) => ({ ...row("same", "user"), ts: `2026-01-02T00:00:00.00${ms}Z` });
  const before = row("same", "user"), during = row("same", "user"), steered = row("same", "user");
  let pending = [before];
  const f = fixture(true, false, { sessionId: () => session, pendingUsers: () => pending }), gate = deferred();
  f.replay.markReady();f.verdict("r1");f.replay.sendLiveLog(before);
  const job = f.jobs[0]!(async () => { await gate.promise;return { coverage: "full", logs: [history] }; });
  f.replay.sendLiveLog(steered);f.replay.sendLiveLog(during);pending = [before, during];gate.resolve();await job;
  expect(f.events).toEqual([before, "state", ["reset", "r1"], history, at(1), at(2), ["complete", "r1"], steered]);
  // The connection broke before that completion; one input has started since.
  f.events.length = 0;f.disconnect();f.rejoin();pending = [during];f.verdict("r2");
  await f.jobs[1]!(async () => ({ coverage: "full", logs: [history] }));
  expect(f.events).toEqual(["state", ["reset", "r2"], history, at(1), ["complete", "r2"]]);
});

it("adds no waiting row without a reset, and keeps a held one for the next replay", async () => {
  const held = row("held", "user"), f = fixture(true, false, { pendingUsers: () => [held], onError: () => {} });
  const read = async (id: string, result: () => AsyncHistorySnapshot) => {
    f.events.length = 0;f.verdict(id);const job = f.jobs.at(-1)!(async () => result());f.replay.sendLiveLog(held);await job;
  };
  f.replay.markReady();f.replay.onVerdict({ replay_required: false });expect(f.events).toEqual([]);
  await read("r1", () => ({ coverage: "incomplete", logs: [] }));expect(f.events).toEqual([held]);
  await read("r2", () => { throw new Error("read failed"); });expect(f.events).toEqual([held]);
  await read("r3", () => { f.disconnect();return { coverage: "full", logs: [] }; });expect(f.events).toEqual([]);
  f.rejoin();f.verdict("r4");await f.jobs.at(-1)!(async () => ({ coverage: "full", logs: [] }));
  expect(f.events).toEqual(["state", ["reset", "r4"], { ...held, ts: "1970-01-01T00:00:00.001Z" }, ["complete", "r4"]]);
});
