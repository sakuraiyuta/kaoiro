import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { makeLog, type WrapperConfig, type SidecarRecord } from "../src/index.js";
import { AsyncHistoryReplay, type AsyncHistoryJob, type AsyncHistorySnapshot } from "../src/async_history_replay.js";
const MAX_HISTORY = 200;

const config: WrapperConfig = { agent_id: "history", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://unused" };
const row = (text: string, kind: "assistant" | "user" = "assistant") => makeLog(config, "idle", "T", { kind, text });
function deferred() { let resolve!: () => void;const promise = new Promise<void>(r => { resolve = r; });return { promise, resolve }; }
function fixture(resume = true, antigravity = false, pending?: () => ReturnType<typeof row>[], session = "thread") {
  const events: unknown[] = [], jobs: AsyncHistoryJob<AsyncHistorySnapshot>[] = [];
  let connected = true, generation = 1;
  const readSidecar = vi.fn((): SidecarRecord[] => []), warn = vi.fn();
  const replay = new AsyncHistoryReplay<AsyncHistorySnapshot>({ limit: MAX_HISTORY, warningPrefix: "test", onError: error => { throw error; }, schedule: job => jobs.push(job),
    ...(antigravity ? { holdFromVerdict: true, completeWithoutReset: true } : {}),
    captureFence: () => { const captured = generation;return () => connected && captured === generation; },
    seedState: () => events.push("state"), sessionId: () => session || null, readSidecar, pendingUsers: pending,
    sendHistoryReset: id => events.push(["reset", id]), sendEnvelope: e => events.push(e),
    sendReplayIa: id => events.push(["ia", id]), sendHistoryReplayComplete: id => events.push(["complete", id]),
    ...(resume ? { legacyResumeSessionId: "thread" } : {}), warn });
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

it.each(["thread", ""]) ("replays pending rows before completion with session %s", async session => {
  const pending = [row("before", "user")], f = fixture(true, false, () => pending, session);
  f.replay.sendLiveLog(pending[0]!);f.replay.markReady();f.verdict("r");
  const gate = deferred();
  const job = f.jobs[0]!(async () => { await gate.promise;return { coverage: "full", logs: [row("old")] }; });
  const during = { ...row("during", "user"), ts: "2001-01-01T00:00:00.000Z" };
  pending.push(during);f.replay.sendLiveLog(during);gate.resolve();await job;
  const reset = f.events.findIndex(e => Array.isArray(e) && e[0] === "reset");
  const complete = f.events.findIndex(e => Array.isArray(e) && e[0] === "complete");
  const after = f.events.slice(reset + 1, complete) as ReturnType<typeof row>[];
  expect(after.map(e => e.payload.text)).toEqual(["old", "before", "during"]);
  expect(Date.parse(after[2]!.ts)).toBeGreaterThan(Date.parse(after[1]!.ts));
  expect(f.events.slice(complete + 1)).toEqual([]);
});

it("never appends pending rows without a reset", async () => {
  const pending = [row("queued", "user")], f = fixture(true, false, () => pending);
  f.replay.markReady();f.replay.onVerdict({ replay_required: false });
  expect(f.events).toEqual([]);f.verdict("incomplete");
  await f.jobs[0]!(async () => ({ coverage: "incomplete", logs: [] }));
  expect(f.events).toEqual([]);
});

it("replays pending rows again after a disconnect before completion", async () => {
  const pending = [row("waiting", "user")], f = fixture(true, false, () => pending);
  f.replay.markReady();f.verdict("old");const gate = deferred();
  const old = f.jobs[0]!(async () => { await gate.promise;return { coverage: "full", logs: [] }; });
  f.disconnect();f.rejoin();f.verdict("new");gate.resolve();await old;
  await f.jobs[1]!(async () => ({ coverage: "full", logs: [] }));
  expect(f.events.filter(e => typeof e === "object" && !Array.isArray(e) &&
    (e as ReturnType<typeof row>).payload.text === "waiting")).toHaveLength(1);
  expect(f.events.filter(e => Array.isArray(e) && e[0] === "complete")).toEqual([["complete", "new"]]);
});
