import "../../../scripts/test/fixtures/test-isolation.mjs";
// phase-28 C2 (#158 / ADR-0043) — request_session_reset tool + turn-boundary
// dispatch.
//
// Scope note: the operator approval itself is NOT exercised here, for the same
// reason as request_compact — the gate is the tool's ABSENCE from the
// auto-allow default (read_only_tools.ts, pinned in request_compact.test.ts),
// and the canUseTool binding lives in the real SDK. What is testable is that
// the tool only reserves, that the reservation fires at the turn boundary and
// nowhere else, and that a refusal is never swallowed.
import { describe, expect, it } from "vitest";
import {
  SessionResetCoordinator,
  requestSessionResetDescriptor,
  validateRequestSessionResetInput,
} from "../src/request_session_reset.js";
import type {
  SessionResetAccepted,
  SessionResetMode,
} from "../src/request_session_reset.js";

function collector() {
  const reserved: { mode: SessionResetMode; reason?: string }[] = [];
  const tool = requestSessionResetDescriptor({
    reserve: (mode, reason) => {
      reserved.push({ mode, ...(reason !== undefined ? { reason } : {}) });
    },
  });
  return { reserved, tool };
}

describe("request_session_reset descriptor", () => {
  it("承認後の呼び出しは予約するだけで、その場では何も起きない", async () => {
    const { reserved, tool } = collector();
    const result = await tool.handler({ mode: "new" });
    expect(reserved).toEqual([{ mode: "new" }]);
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain("reserved");
    // 「この turn の終了後に適用され、まだ拒否され得る」ことを model に
    // 伝えていること (ADR-0043 D3 の時間差)。
    expect(result.content[0]?.text).toContain("after this turn finishes");
    expect(result.content[0]?.text).toContain("refuse");
  });

  it("reason は server payload へ渡すだけで tool result に echo しない", async () => {
    const { reserved, tool } = collector();
    const result = await tool.handler({
      mode: "clear",
      reason: "行き止まりの調査で会話が埋まった",
    });
    expect(reserved).toEqual([
      { mode: "clear", reason: "行き止まりの調査で会話が埋まった" },
    ]);
    expect(result.content[0]?.text).not.toContain("行き止まり");
  });

  it("mode が不正なら予約せず isError を返す", async () => {
    const { reserved, tool } = collector();
    for (const mode of [undefined, "reset", 1, null]) {
      const result = await tool.handler({ mode });
      expect(result.isError).toBe(true);
    }
    expect(reserved).toEqual([]);
  });

  it("description は D5 (事前の外部化) を明記し、所要時間を約束しない", () => {
    const { tool } = collector();
    expect(tool.description).toContain("BEFORE calling this");
    expect(tool.description).toContain("WORKLOG");
    expect(tool.description).toContain("nothing is carried across");
    expect(tool.description).not.toMatch(/second|minute/i);
  });

  it("offerCompact: false drops the request_compact hint, default keeps it (issue #347)", () => {
    const { tool } = collector();
    expect(tool.description).toContain("request_compact");
    const bare = requestSessionResetDescriptor({
      reserve: () => {},
      offerCompact: false,
    });
    expect(bare.description).not.toContain("request_compact");
    expect(bare.description).toContain("BEFORE calling this");
  });

  it("validateRequestSessionResetInput rejects a bad mode, a non-string reason and an oversized input", () => {
    expect(validateRequestSessionResetInput({ mode: "new" })).toEqual({ ok: true });
    expect(validateRequestSessionResetInput({ mode: "clear", reason: "x" })).toEqual({ ok: true });
    expect(validateRequestSessionResetInput({ mode: "sideways" })).toMatchObject({ ok: false });
    expect(validateRequestSessionResetInput({ mode: "new", reason: 3 })).toMatchObject({ ok: false });
    expect(
      validateRequestSessionResetInput({ mode: "new", reason: "x".repeat(20_000) }),
    ).toMatchObject({ ok: false });
  });
});

interface Harness {
  coordinator: SessionResetCoordinator;
  requests: { mode: SessionResetMode; reason?: string }[];
  notices: string[];
  logs: string[];
  slept: number[];
}

function harness(outcomes: (string | SessionResetAccepted)[]): Harness {
  const requests: { mode: SessionResetMode; reason?: string }[] = [];
  const notices: string[] = [];
  const logs: string[] = [];
  const slept: number[] = [];
  let attempt = 0;
  const coordinator = new SessionResetCoordinator({
    request: async (mode, reason) => {
      requests.push({ mode, ...(reason !== undefined ? { reason } : {}) });
      const outcome =
        outcomes[Math.min(attempt++, outcomes.length - 1)] ?? {
          requestId: "rs-default",
        };
      if (typeof outcome === "string") throw new Error(outcome);
      return outcome;
    },
    notify: async (text) => {
      notices.push(text);
    },
    log: (text) => logs.push(text),
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  return { coordinator, requests, notices, logs, slept };
}

/** The coordinator dispatches in the background so the host's run loop is
 *  never blocked; let those microtasks settle before asserting. */
const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

/** Negative pin for the unconfirmed notice (CR-MF2 / CR-MF2-R). Nothing in
 *  it may state that the reset did not happen, nor name a deadline after
 *  which the agent may conclude that: the server's reset transaction has its
 *  own 60 s timeout and no relation to this wrapper's turn boundaries, so an
 *  accepted reset can replace the process after a short turn has ended. */
function expectNoAssertion(notice: string | undefined): void {
  expect(notice).toBeTypeOf("string");
  for (const claim of [
    "was not carried out",
    "context is unchanged",
    "it did not run",
    "did not happen",
    "next turn",
  ]) {
    expect(notice).not.toContain(claim);
  }
}

describe("SessionResetCoordinator", () => {
  it("turn 境界まで送らず、境界で 1 度だけ送る (ADR-0043 D3)", async () => {
    const h = harness([{ requestId: "rs-1" }]);
    h.coordinator.reserve("new", "理由");
    expect(h.requests).toEqual([]);
    expect(h.coordinator.pending).toBe(true);

    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toEqual([{ mode: "new", reason: "理由" }]);
    expect(h.coordinator.pending).toBe(false);

    // 予約が消費済みなので、次の境界では何も送らない。
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toHaveLength(1);
  });

  it("予約が無い境界では何もしない", async () => {
    const h = harness([{ requestId: "rs-1" }]);
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("境界前の 2 度目の予約は最新の意図で置き換える", async () => {
    const h = harness([{ requestId: "rs-1" }]);
    h.coordinator.reserve("new");
    h.coordinator.reserve("clear", "やはり表示ごと消したい");
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toEqual([
      { mode: "clear", reason: "やはり表示ごと消したい" },
    ]);
  });

  it("拒否されたら 1 回だけ再試行する", async () => {
    const h = harness(["agent_busy", { requestId: "rs-1" }]);
    h.coordinator.reserve("new");
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toHaveLength(2);
    expect(h.slept).toEqual([2500]);
    // 成功したので agent への失敗通知は出ない (この process はこの後
    // 差し替えられる)。
    expect(h.notices).toEqual([]);
  });

  it("再試行も拒否されたら『実行されなかった』と通知する", async () => {
    const h = harness(["agent_busy", "agent_busy"]);
    h.coordinator.reserve("clear");
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toHaveLength(2);
    expect(h.notices).toHaveLength(1);
    // 2 度とも同じ確定的な拒否なので、断定してよい。何が起きなかったのか /
    // 今どういう状態か / 次にどうできるかを含むこと。黙って諦めると agent は
    // reset 済みのつもりで書き続ける。
    expect(h.notices[0]).toContain("was not carried out");
    expect(h.notices[0]).toContain("agent_busy");
    expect(h.notices[0]).toContain("continue as you were");
    expect(h.logs.some((l) => l.includes("実行されませんでした"))).toBe(true);
  });

  // CR-MF2: Phoenix の push timeout は「server が受け取っていない」ことを
  // 意味しない。再送は受理済みの reset を二重要求しかねないので行わず、
  // 断定もしない。
  it("timeout は再送せず、結果未確認として通知する (CR-MF2)", async () => {
    const h = harness(["timeout"]);
    h.coordinator.reserve("new");
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toHaveLength(1);
    expect(h.slept).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain("could not be confirmed");
    expect(h.notices[0]).toContain("may still be running");
    expectNoAssertion(h.notices[0]);
    expect(h.logs.some((l) => l.includes("確認できませんでした"))).toBe(true);
  });

  // CR-MF2 反例: 1 回目が受理され reply だけ落ちた場合、次に見えるのは
  // session_reset_pending で、それは自分の reset が進行中である可能性が
  // 高い。「実行されなかった」と言ってはいけない。
  it("session_reset_pending も結果未確認として扱う (CR-MF2)", async () => {
    const h = harness(["session_reset_pending"]);
    h.coordinator.reserve("new");
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toHaveLength(1);
    expect(h.notices[0]).toContain("could not be confirmed");
    expectNoAssertion(h.notices[0]);
  });

  it("agent_busy 再送後の timeout も結果未確認として扱う (CR-MF2)", async () => {
    const h = harness(["agent_busy", "timeout"]);
    h.coordinator.reserve("new");
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toHaveLength(2);
    expect(h.notices[0]).toContain("could not be confirmed");
    expectNoAssertion(h.notices[0]);
  });

  it("受理後の terminal failure は request_id を照合して確定 failure として通知する (#248)", async () => {
    const h = harness([{ requestId: "rs-live" }]);
    h.coordinator.reserve("new");
    h.coordinator.onTurnEnd();
    await settle();

    h.coordinator.onResetFailed("rs-live", "timeout");
    await settle();

    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain("was not carried out");
    expect(h.notices[0]).toContain("timeout");
    expect(h.notices[0]).not.toContain("could not be confirmed");
  });

  it("別 request_id の lifecycle failure はこの wrapper へ注入しない (#248)", async () => {
    const h = harness([{ requestId: "rs-live" }]);
    h.coordinator.reserve("clear");
    h.coordinator.onTurnEnd();
    await settle();

    h.coordinator.onResetFailed("rs-stale", "timeout");
    await settle();

    expect(h.notices).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it("request ok より先着した terminal failure も request_id 照合後に通知する (#248)", async () => {
    let accept!: (value: SessionResetAccepted) => void;
    const requested = new Promise<SessionResetAccepted>((resolve) => {
      accept = resolve;
    });
    const notices: string[] = [];
    const coordinator = new SessionResetCoordinator({
      request: () => requested,
      notify: async (text) => {
        notices.push(text);
      },
      log: () => {},
    });
    coordinator.reserve("new");
    coordinator.onTurnEnd();
    await settle();

    coordinator.onResetFailed("rs-race", "timeout");
    accept({ requestId: "rs-race" });
    await settle();

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("was not carried out");
  });

  // CR-MF2-R: 未確認のまま何をすべきかは伝える。「再要求しない」と
  // 「どちらの結果でも安全なよう durable state を保つ」だけに留め、
  // 時限を切らない。
  it("未確認通知は再要求の抑止と durable state だけを求める (CR-MF2-R)", async () => {
    const h = harness(["unknown_error"]);
    h.coordinator.reserve("clear");
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.notices[0]).toContain("Do not request another reset");
    expect(h.notices[0]).toContain("safe under both outcomes");
    expect(h.notices[0]).toContain("durable");
    expectNoAssertion(h.notices[0]);
  });

  it("確定的な拒否は再送しないが断定はしてよい (CR-MF2)", async () => {
    const h = harness(["unsupported_session_reset"]);
    h.coordinator.reserve("clear");
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toHaveLength(1);
    expect(h.slept).toEqual([]);
    expect(h.notices[0]).toContain("was not carried out");
    expect(h.notices[0]).toContain("unsupported_session_reset");
  });

  it("通知の注入自体が失敗しても log には残す", async () => {
    const logs: string[] = [];
    const coordinator = new SessionResetCoordinator({
      request: async () => {
        throw new Error("agent_busy");
      },
      notify: async () => {
        throw new Error("queue closed");
      },
      log: (text) => logs.push(text),
      sleep: async () => {},
    });
    coordinator.reserve("new");
    coordinator.onTurnEnd();
    await settle();
    expect(logs.some((l) => l.includes("queue closed"))).toBe(true);
  });

  it("失敗通知が作る turn の境界で再送しない", async () => {
    const h = harness(["agent_busy", "agent_busy", "agent_busy"]);
    h.coordinator.reserve("new");
    h.coordinator.onTurnEnd();
    // 通知が新しい turn を作り、その境界がまた onTurnEnd を呼ぶ。予約は
    // 既に消費済みなので、ここで再送が始まってはいけない。
    h.coordinator.onTurnEnd();
    await settle();
    expect(h.requests).toHaveLength(2);
  });
});

// issue #347 M1: a reservation bound to an engine turn rides only that
// turn's authoritative terminal. Any other end consumes it with a notice.
describe("SessionResetCoordinator — turn boundaries", () => {
  it("dispatches on the owner turn's authoritative end", async () => {
    const h = harness([{ requestId: "rs-1" }]);
    h.coordinator.reserve("new", "why", "turn-A");
    h.coordinator.onTurnEnd({ turnToken: "turn-A", authoritative: true });
    await settle();
    expect(h.requests).toEqual([{ mode: "new", reason: "why" }]);
    expect(h.notices).toHaveLength(0);
  });

  it("a non-authoritative end drops the reservation with a notice, and a later end sends nothing", async () => {
    const h = harness([{ requestId: "rs-1" }]);
    h.coordinator.reserve("clear", undefined, "turn-A");
    h.coordinator.onTurnEnd({ turnToken: "turn-A", authoritative: false });
    await settle();
    expect(h.requests).toHaveLength(0);
    expect(h.coordinator.pending).toBe(false);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain("was cancelled");
    expect(h.notices[0]).toContain("context is unchanged");
    expect(h.logs[0]).toContain("reservation cancelled");
    h.coordinator.onTurnEnd({ turnToken: "turn-B", authoritative: true });
    await settle();
    expect(h.requests).toHaveLength(0);
  });

  it("another turn's authoritative end does not carry a reservation it did not make", async () => {
    const h = harness([{ requestId: "rs-1" }]);
    h.coordinator.reserve("new", undefined, "turn-A");
    h.coordinator.onTurnEnd({ turnToken: "turn-B", authoritative: true });
    await settle();
    expect(h.requests).toHaveLength(0);
    expect(h.notices[0]).toContain("no longer active");
  });

  it("an owner-bound reservation made while a dispatch is in flight is cancelled with the true cause", async () => {
    let release!: (value: SessionResetAccepted) => void;
    const h = harness([]);
    const coordinator = new SessionResetCoordinator({
      request: () =>
        new Promise<SessionResetAccepted>((resolve) => {
          release = resolve;
        }),
      notify: async (text) => {
        h.notices.push(text);
      },
      log: (text) => h.logs.push(text),
    });
    coordinator.reserve("new", undefined, "turn-A");
    coordinator.onTurnEnd({ turnToken: "turn-A", authoritative: true });
    // Still dispatching turn-A's reset when turn-B reserves and ends.
    coordinator.reserve("clear", undefined, "turn-B");
    coordinator.onTurnEnd({ turnToken: "turn-B", authoritative: true });
    await settle();
    expect(coordinator.pending).toBe(false);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain("another reset request is still in flight");
    // The earlier request's outcome is still open, so the notice must not
    // promise an unchanged context or invite another request (review N1).
    expect(h.notices[0]).toContain("earlier reset request is still being carried out");
    expect(h.notices[0]).not.toContain("context is unchanged");
    expect(h.notices[0]).not.toContain("You may request it again");
    release({ requestId: "rs-1" });
  });

  it("keeps the prior-pending wording on every drop while a dispatch is in flight", async () => {
    let release!: (value: SessionResetAccepted) => void;
    const notices: string[] = [];
    const coordinator = new SessionResetCoordinator({
      request: () =>
        new Promise<SessionResetAccepted>((resolve) => {
          release = resolve;
        }),
      notify: async (text) => {
        notices.push(text);
      },
      log: () => {},
    });
    coordinator.reserve("new", undefined, "turn-A");
    coordinator.onTurnEnd({ turnToken: "turn-A", authoritative: true });
    // turn-B reserves during turn-A's dispatch and is then interrupted.
    coordinator.reserve("clear", undefined, "turn-B");
    coordinator.onTurnEnd({ turnToken: "turn-B", authoritative: false });
    await settle();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("earlier reset request is still being carried out");
    expect(notices[0]).not.toContain("context is unchanged");
    release({ requestId: "rs-1" });
  });

  it("uses the adapter's cause for a non-authoritative end when given", async () => {
    const h = harness([{ requestId: "rs-1" }]);
    h.coordinator.reserve("new", undefined, "turn-A");
    h.coordinator.onTurnEnd({
      turnToken: "turn-A",
      authoritative: false,
      why: "the operator interrupted the turn that reserved it",
    });
    await settle();
    expect(h.requests).toHaveLength(0);
    expect(h.notices[0]).toContain("the operator interrupted the turn that reserved it");
    expect(h.notices[0]).toContain("context is unchanged");
  });

  it("an unowned reservation keeps the Claude semantics: any boundary dispatches", async () => {
    const h = harness([{ requestId: "rs-1" }]);
    h.coordinator.reserve("new");
    h.coordinator.onTurnEnd({ turnToken: "turn-B", authoritative: true });
    await settle();
    expect(h.requests).toHaveLength(1);
  });

  it("a cancellation notice that cannot be injected is still logged", async () => {
    const logs: string[] = [];
    const coordinator = new SessionResetCoordinator({
      request: async () => ({ requestId: "rs-1" }),
      notify: async () => {
        throw new Error("queue closed");
      },
      log: (text) => logs.push(text),
    });
    coordinator.reserve("new", undefined, "turn-A");
    coordinator.onTurnEnd({ turnToken: "turn-A", authoritative: false });
    await settle();
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("queue closed");
  });
});

describe("SessionResetCoordinator.blocksLiveInput", () => {
  it("holds from reservation through dispatch and acceptance until a terminal failure", async () => {
    const h = harness([{ requestId: "rs-live" }]);
    expect(h.coordinator.blocksLiveInput).toBe(false);
    h.coordinator.reserve("clear");
    expect(h.coordinator.blocksLiveInput).toBe(true);
    h.coordinator.onTurnEnd();
    expect(h.coordinator.pending).toBe(false);
    expect(h.coordinator.blocksLiveInput).toBe(true);
    await settle();
    expect(h.coordinator.blocksLiveInput).toBe(true);
    h.coordinator.onResetFailed("rs-other", "runner_unavailable");
    expect(h.coordinator.blocksLiveInput).toBe(true);
    h.coordinator.onResetFailed("rs-live", "runner_unavailable");
    expect(h.coordinator.blocksLiveInput).toBe(false);
    await settle();
    expect(h.notices).toHaveLength(1);
  });
});
