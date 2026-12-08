import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { makeLog, type Envelope, type WrapperConfig } from "@kaoiro/agent-common";
import { MuseHistoryReplay, type MuseHistoryJob } from "../src/history_replay.js";

const config: WrapperConfig = { agent_id: "history", persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P", server_url: "ws://unused" };
const row = (text: string) => makeLog(config, "idle", "T", { kind: "user", text });
function fixture(overrides: Record<string, unknown> = {}) {
  const jobs: MuseHistoryJob[] = [], events: Envelope[] = [], warn = vi.fn();
  const replay = new MuseHistoryReplay({ schedule: job => jobs.push(job), captureFence: () => () => true,
    seedState: () => {}, sessionId: () => "session", readSidecar: () => [],
    sendHistoryReset: () => {}, sendEnvelope: e => events.push(e), sendReplayIa: () => {},
    sendHistoryReplayComplete: () => {}, warn, ...overrides });
  replay.markReady();
  return { replay, jobs, events, warn };
}
const message = (reason: string) => `muse history_unavailable: ${reason}; retry requires a new hydration verdict`;
const verdict = { replay_required: true, replay_id: "r" };

it("keeps the production buffer limit and warning text", async () => {
  const f = fixture();f.replay.onVerdict(verdict);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const job = f.jobs[0]!(async () => { await gate;return { coverage: "incomplete", logs: [] }; });
  for (let n = 0; n <= 200; n++) f.replay.sendLiveLog(row(String(n)));
  release();await job;
  expect(f.events).toEqual(Array.from({ length: 200 }, (_, n) => row(String(n + 1))));
  expect(f.warn).toHaveBeenCalledTimes(1);expect(f.warn).toHaveBeenCalledWith(message("invalid_response"));
  f.replay.onVerdict({ replay_required: true });
  expect(f.warn).toHaveBeenLastCalledWith(message("invalid_verdict"));
});

it("writes the default warning with a newline", () => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const f = fixture({ warn: undefined });f.replay.onVerdict({ replay_required: true });
    expect(stderr).toHaveBeenCalledWith(`${message("invalid_verdict")}\n`);
  } finally { stderr.mockRestore(); }
});

it.each(["read", "publish", "post-fence"])("handles %s exceptions at the original boundary", async where => {
  const error = new Error("failure");let fences = 0;
  const f = fixture({ captureFence: () => () => {
    fences += 1;if (where === "post-fence" && fences === 2) throw error;return true;
  }, sendHistoryReset: () => { if (where === "publish") throw error; } });
  f.replay.onVerdict(verdict);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const job = f.jobs[0]!(async () => { await gate;if (where === "read") throw error;return { coverage: "full", logs: [] }; });
  f.replay.sendLiveLog(row("held"));release();
  await expect(job).resolves.toBeUndefined();expect(f.warn).toHaveBeenCalledTimes(1);expect(f.warn).toHaveBeenCalledWith(message("load_failed"));
  expect(f.events).toEqual([row("held")]);
});

it("does not catch an initial fence exception", async () => {
  const error = new Error("initial");const f = fixture({ captureFence: () => () => { throw error; } });
  f.replay.onVerdict(verdict);const read = vi.fn();
  await expect(f.jobs[0]!(read)).rejects.toBe(error);
  expect(read).not.toHaveBeenCalled();expect(f.warn).not.toHaveBeenCalled();
  f.replay.sendLiveLog(row("after fence error"));
  expect(f.events).toEqual([row("after fence error")]);
});

it("propagates a fence exception only in finally", async () => {
  const error = new Error("finally");let fences = 0;
  const f = fixture({ captureFence: () => () => { if (++fences === 3) throw error;return true; } });
  f.replay.onVerdict(verdict);
  let release!: () => void;const gate = new Promise<void>(resolve => { release = resolve; });
  const job = f.jobs[0]!(async () => { await gate;return { coverage: "full", logs: [] }; });
  f.replay.sendLiveLog(row("held"));release();
  await expect(job).rejects.toBe(error);expect(f.events).toEqual([]);
  expect(f.warn).not.toHaveBeenCalled();
});

it("propagates a finally fence exception after a handled read failure", async () => {
  const prior = new Error("prior"), final = new Error("finally");let fences = 0;
  const f = fixture({ captureFence: () => () => { if (++fences === 2) throw final;return true; } });
  f.replay.onVerdict(verdict);
  let release!: () => void;const gate = new Promise<void>(resolve => { release = resolve; });
  const job = f.jobs[0]!(async () => { await gate;throw prior; });
  f.replay.sendLiveLog(row("held"));release();
  await expect(job).rejects.toBe(final);expect(f.events).toEqual([]);
  expect(f.warn).toHaveBeenCalledTimes(1);expect(f.warn).toHaveBeenCalledWith(message("load_failed"));
});

it("preserves a throwing incomplete warning", async () => {
  const error = new Error("warning");const warn = vi.fn((text: string) => {
    if (text === message("invalid_response")) throw error;
  });
  const f = fixture({ warn });f.replay.onVerdict(verdict);
  let release!: () => void;const gate = new Promise<void>(resolve => { release = resolve; });
  const job = f.jobs[0]!(async () => { await gate;return { coverage: "incomplete", logs: [] }; });
  f.replay.sendLiveLog(row("held"));release();
  await expect(job).resolves.toBeUndefined();expect(warn.mock.calls.map(([text]) => text)).toEqual([message("invalid_response"), message("load_failed")]);
  expect(f.events).toEqual([row("held")]);
});

it("propagates a throwing load_failed warning after releasing held rows", async () => {
  const error = new Error("warning");const warn = vi.fn(() => { throw error; });
  const f = fixture({ warn });f.replay.onVerdict(verdict);
  let release!: () => void;const gate = new Promise<void>(resolve => { release = resolve; });
  const job = f.jobs[0]!(async () => { await gate;throw new Error("read"); });
  f.replay.sendLiveLog(row("held"));release();
  await expect(job).rejects.toBe(error);expect(f.events).toEqual([row("held")]);
  expect(warn).toHaveBeenCalledTimes(1);expect(warn).toHaveBeenCalledWith(message("load_failed"));
});
