import "./isolation.setup";
// The dashboard receives replayed JSONL rows through the same `envelope`
// route as live rows. Pin the complete reset → replay → completion → live
// sequence against the production replay-window helper used by App.svelte.
import { describe, expect, it } from "vitest";
import {
  beginTimelineReplay,
  completeTimelineReplay,
  computeStaleTimelineKeys,
  isTimelineReplayEnvelope,
  retainTimelineReplaysOfGeneration,
} from "../src/lib/timelineArrival";
import { conversationEntryKey, isTimelineArrival } from "../src/lib/conversationTimeline";
import type { Envelope } from "../src/lib/protocol";

function assistant(seq: number, text: string): Envelope {
  return {
    version: "0",
    agent_id: "agent-a",
    session_id: "resume-session",
    ts: `2026-07-25T00:00:0${seq}Z`,
    seq,
    type: "log",
    state: "thinking",
    payload: { kind: "assistant", text },
  };
}

describe("timeline replay/live arrival integration (#121)", () => {
  it("only treats an inherited name as replaying while its window is open", () => {
    const row = { ...assistant(1, "line"), agent_id: "constructor" };
    expect(isTimelineReplayEnvelope({}, row)).toBe(false);
    const active = beginTimelineReplay({}, row.agent_id, "r", 1);
    expect(isTimelineReplayEnvelope(active, row)).toBe(true);
    const closed = completeTimelineReplay(active, row.agent_id, "r");
    expect(isTimelineReplayEnvelope(closed, row)).toBe(false);
  });

  it("history_reset → replayed assistant → complete → live assistant で replay だけ pulse しない", () => {
    let active = beginTimelineReplay({}, "agent-a", "replay-1", 1);
    let pulseKeys = new Set<string>();

    const replayed = assistant(1, "JSONL replay");
    if (isTimelineArrival(replayed) && !isTimelineReplayEnvelope(active, replayed)) {
      pulseKeys.add(conversationEntryKey(replayed));
    }
    expect(pulseKeys).toEqual(new Set());

    active = completeTimelineReplay(active, "agent-a", "replay-1");
    const live = assistant(2, "live reply");
    if (isTimelineArrival(live) && !isTimelineReplayEnvelope(active, live)) {
      pulseKeys.add(conversationEntryKey(live));
    }
    expect(pulseKeys).toEqual(new Set([conversationEntryKey(live)]));
  });

  it("古い replay complete は現行 replay の抑止を解除しない", () => {
    let active = beginTimelineReplay({}, "agent-a", "replay-new", 1);
    active = completeTimelineReplay(active, "agent-a", "replay-old");
    expect(isTimelineReplayEnvelope(active, assistant(1, "still replay"))).toBe(true);
  });
});

// ふじ 30-10 must-fix M1: an epoch discard wipes history-derived state, and
// the replay marker of the CURRENT connection is not history-derived — its
// replay is still arriving. Generation tagging is what tells the two apart.
describe("retainTimelineReplaysOfGeneration (ふじ 30-10 M1)", () => {
  it("現行 generation の marker は残り、旧 generation の marker は落ちる", () => {
    let active = beginTimelineReplay({}, "agent-old", "replay-old", 1);
    active = beginTimelineReplay(active, "agent-new", "replay-new", 2);

    const retained = retainTimelineReplaysOfGeneration(active, 2);

    expect(Object.keys(retained)).toEqual(["agent-new"]);
    expect(retained["agent-new"]).toEqual({
      replayId: "replay-new",
      generation: 2,
    });
  });

  it("epoch discard 後も現行 replay の pulse 抑止が続く", () => {
    const active = retainTimelineReplaysOfGeneration(
      beginTimelineReplay({}, "agent-a", "replay-2", 2),
      2,
    );
    expect(isTimelineReplayEnvelope(active, assistant(1, "replayed"))).toBe(true);
  });

  it("再接続 (誰も新 generation を持たない) では全 marker が落ちる", () => {
    const active = beginTimelineReplay({}, "agent-a", "replay-1", 1);
    expect(retainTimelineReplaysOfGeneration(active, 2)).toEqual({});
  });
});

describe("computeStaleTimelineKeys (ふじ #118 再レビュー must-fix 2026-07-25)", () => {
  function ia(seq: number, to: string): Envelope {
    return {
      version: "0",
      agent_id: "agent-a",
      session_id: "resume-session",
      ts: `2026-07-25T00:00:0${seq}Z`,
      seq,
      type: "inter_agent_message",
      state: "thinking",
      payload: { kind: "message", to, text: "hi" },
    } as unknown as Envelope;
  }

  it("prev と next の差分が stale (next にも残る entry の key は含めない)", () => {
    const a = assistant(1, "a");
    const b = ia(2, "agent-b");
    const c = assistant(3, "c");
    const stale = computeStaleTimelineKeys([a, b, c], [b], conversationEntryKey);
    expect(stale).toEqual(
      new Set([conversationEntryKey(a), conversationEntryKey(c)]),
    );
    expect(stale.has(conversationEntryKey(b))).toBe(false);
  });

  it("next=[] (agent_deleted / 全消去) では prev の全 key が stale", () => {
    const a = assistant(1, "a");
    const b = ia(2, "agent-b");
    const stale = computeStaleTimelineKeys([a, b], [], conversationEntryKey);
    expect(stale).toEqual(
      new Set([conversationEntryKey(a), conversationEntryKey(b)]),
    );
  });

  it("a row that survives into next keeps its read/pulse state (as filterAfterHistoryCleared keeps rows)", () => {
    // The IA row stays in next, as filterAfterHistoryCleared keeps an IA row
    // newer than the clear watermark. The old implementation (all of prev
    // stale) dropped this row's read/pulse state as well.
    const assistantEntry = assistant(1, "before");
    const iaEntry = ia(2, "agent-b");
    const stale = computeStaleTimelineKeys(
      [assistantEntry, iaEntry],
      [iaEntry],
      conversationEntryKey,
    );
    expect(stale.has(conversationEntryKey(iaEntry))).toBe(false);
    expect(stale.has(conversationEntryKey(assistantEntry))).toBe(true);
  });

  it("prev が空なら stale も空 (副作用なし)", () => {
    expect(computeStaleTimelineKeys([], [], conversationEntryKey)).toEqual(
      new Set(),
    );
    expect(computeStaleTimelineKeys([], [assistant(1, "x")], conversationEntryKey)).toEqual(
      new Set(),
    );
  });
});
