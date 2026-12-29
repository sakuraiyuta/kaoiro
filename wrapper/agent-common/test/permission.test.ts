import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fitsApprovalPayload,
  MAX_INPUT_BYTES,
  PermissionBroker,
} from "../src/permission.js";
import type {
  Envelope,
  PendingPermissionExt,
  WrapperConfig,
} from "../src/types.js";

const config: WrapperConfig = {
  agent_id: "test.perm",
  persona: { id: "ao", name: "あお", sprite_set: "ao" },
  display_name: "あお",
  server_url: "ws://localhost:4000/wrapper",
};

const offer: NonNullable<PendingPermissionExt["remember"]> = {
  id: "offer", scope: "session",
  allows: [{ tool: "Bash", match: "exact", value: "marker" }],
};

function makeBroker(
  overrides: {
    timeoutMs?: number;
    onPendingChange?: (pending: PendingPermissionExt | null) => void;
  } = {},
) {
  const sent: Envelope[] = [];
  let counter = 0;
  const broker = new PermissionBroker({
    config,
    send: (envelope) => sent.push(envelope),
    now: () => "2026-06-11T00:00:00Z",
    newId: () => `req-${++counter}`,
    ...overrides,
  });
  return { broker, sent };
}

describe("PermissionBroker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("decide は permission_request エンベロープを送る", () => {
    const { broker, sent } = makeBroker();

    void broker.decide("Bash", { command: "ls" });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "permission_request",
      state: "waiting_permission",
      agent_id: "test.perm",
      payload: {
        request_id: "req-1",
        tool_name: "Bash",
        input: { command: "ls" },
      },
    });
  });

  it("permission_decision の relay で resolve する", async () => {
    const { broker } = makeBroker();

    const pending = broker.decide("Bash", {});
    broker.resolve({ request_id: "req-1", allow: true });

    await expect(pending).resolves.toStrictEqual({ allow: true, cause: "operator" });
  });

  it("deny の message を伝える", async () => {
    const { broker } = makeBroker();

    const pending = broker.decide("Bash", {});
    broker.resolve({ request_id: "req-1", allow: false, message: "却下" });

    await expect(pending).resolves.toEqual({ allow: false, message: "却下", cause: "operator" });
  });

  it("既定では timeout なし (SDK と同じく無制限待機、ADR-0022)", async () => {
    const { broker } = makeBroker();

    const pending = broker.decide("Bash", {});
    // 24h を仮想時間で進めても deny で解決しない。
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    const racer = Promise.race([
      pending,
      new Promise((r) => setTimeout(() => r("still-pending"), 0)),
    ]);
    vi.advanceTimersByTime(1);
    await expect(racer).resolves.toBe("still-pending");

    broker.resolve({ request_id: "req-1", allow: true });
    await expect(pending).resolves.toMatchObject({ allow: true });
  });

  it("opt-in の有限 timeoutMs では fail-closed deny する", async () => {
    const { broker } = makeBroker({ timeoutMs: 5_000 });

    const pending = broker.decide("Bash", {});
    vi.advanceTimersByTime(5_000);

    await expect(pending).resolves.toEqual({
      allow: false,
      message: "kaoiro: permission request timed out",
      cause: "timeout",
    });
  });

  it("タイムアウト後の遅延 decision は無視される", async () => {
    const { broker } = makeBroker({ timeoutMs: 1000 });

    const pending = broker.decide("Bash", {});
    vi.advanceTimersByTime(1000);
    broker.resolve({ request_id: "req-1", allow: true });

    await expect(pending).resolves.toMatchObject({ allow: false });
  });

  it("onPendingChange は decide で pending、resolve で null を順に呼ぶ", async () => {
    const events: (PendingPermissionExt | null)[] = [];
    const { broker } = makeBroker({
      onPendingChange: (p) => events.push(p),
    });

    const pending = broker.decide("Bash", { command: "ls" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      request_id: "req-1",
      tool_name: "Bash",
      input: { command: "ls" },
      ts: "2026-06-11T00:00:00Z",
    });

    broker.resolve({ request_id: "req-1", allow: true });
    await pending;
    expect(events).toHaveLength(2);
    expect(events[1]).toBeNull();
  });

  it("falls the single slot back to a still-live request (issue #285 M2)", async () => {
    // ADR-0022 gives the wrapper ONE authoritative pending slot; concurrent
    // tool calls compete for it. Settling the newest must hand the slot back
    // to the older one rather than empty it, or that request stays hidden
    // from the operator with no way to answer it.
    const events: (PendingPermissionExt | null)[] = [];
    const { broker } = makeBroker({ onPendingChange: (p) => events.push(p) });

    const first = broker.decide("Bash", { command: "one" });
    const second = broker.decide("Bash", { command: "two" });
    expect(events.map((p) => p?.request_id ?? null)).toEqual(["req-1", "req-2"]);

    broker.resolve({ request_id: "req-2", allow: true });
    await second;
    expect(events[events.length - 1]).toMatchObject({ request_id: "req-1" });

    broker.resolve({ request_id: "req-1", allow: true });
    await first;
    expect(events[events.length - 1]).toBeNull();
  });

  it("onPendingChange は close でも null を呼ぶ", async () => {
    const events: (PendingPermissionExt | null)[] = [];
    const { broker } = makeBroker({
      onPendingChange: (p) => events.push(p),
    });

    const pending = broker.decide("Bash", {});
    broker.close();
    await pending;
    expect(events[events.length - 1]).toBeNull();
  });

  it("未知の request_id は無視される", () => {
    const { broker } = makeBroker();
    expect(() =>
      broker.resolve({ request_id: "req-none", allow: true }),
    ).not.toThrow();
  });

  it("16KB 超の input は payload から落とし truncated を立てる", () => {
    const { broker, sent } = makeBroker();

    void broker.decide("Write", { content: "x".repeat(20_000) });

    expect(sent[0]?.payload).toMatchObject({
      tool_name: "Write",
      truncated: true,
    });
    expect(sent[0]?.payload).not.toHaveProperty("input");
  });

  // fitsApprovalPayload is exported so callers outside this class can fail
  // closed before an oversized input ever reaches decide(). Pin it against
  // decide()'s own truncated/not-truncated split, not a re-derived
  // expectation — two independently computed byte counts could agree by
  // coincidence and still drift later.
  it("fitsApprovalPayload は decide() の truncated 判定と一致する", () => {
    const { broker: brokerA, sent: sentA } = makeBroker();
    const underCap = { content: "x".repeat(100) };
    void brokerA.decide("Write", underCap);
    expect(fitsApprovalPayload(underCap)).toBe(true);
    expect(sentA[0]?.payload).not.toHaveProperty("truncated");

    const { broker: brokerB, sent: sentB } = makeBroker();
    const overCap = { content: "x".repeat(20_000) };
    void brokerB.decide("Write", overCap);
    expect(fitsApprovalPayload(overCap)).toBe(false);
    expect(sentB[0]?.payload).toMatchObject({ truncated: true });

    expect(MAX_INPUT_BYTES).toBe(16_384);
  });

  // Quotes, line breaks and multibyte text grow when they are serialized.
  it.each([[0, false], [1, true]])("judges the serialized UTF-8 size at the limit %i byte over", (over, truncated) => {
    const events: (PendingPermissionExt | null)[] = [];
    const { broker, sent } = makeBroker({ onPendingChange: (p) => events.push(p) });
    const head = "\"\\\n\u0001あ𠮷";
    const input = { command: head + "x".repeat(
      MAX_INPUT_BYTES + over - Buffer.byteLength(JSON.stringify({ command: head }))) };
    expect(Buffer.byteLength(JSON.stringify(input))).toBe(MAX_INPUT_BYTES + over);

    void broker.decide("Bash", input, undefined, { remember: offer });

    for (const record of [sent[0]?.payload, events[0]]) {
      expect(record).toMatchObject(truncated
        ? { truncated: true } : { input, remember: offer });
      expect(record).not.toHaveProperty(truncated ? "input" : "truncated");
      if (truncated) expect(record).not.toHaveProperty("remember");
    }
  });

  it.each([true, false])("sends the marks of an input its caller dropped, then allow=%s", async (allow) => {
    const events: (PendingPermissionExt | null)[] = [];
    const { broker, sent } = makeBroker({ onPendingChange: (p) => events.push(p) });
    const input = { mark: "too large" };

    const pending = broker.decide("Write", input, undefined, { omitted: true, remember: offer });

    for (const record of [sent[0]?.payload, events[0]]) {
      expect(record).toMatchObject({ input, truncated: true });
      expect(record).not.toHaveProperty("remember");
    }
    broker.resolve({ request_id: "req-1", allow });
    await expect(pending).resolves.toStrictEqual({ allow, cause: "operator" });
  });

  it("does not mark a request whose caller dropped nothing", () => {
    const { broker, sent } = makeBroker();
    void broker.decide("Write", { a: 1 }, undefined, { omitted: false });
    expect(sent[0]?.payload).not.toHaveProperty("truncated");
  });

  it("close は保留中の要求を全て deny で解決する", async () => {
    const { broker } = makeBroker();

    const a = broker.decide("Bash", {});
    const b = broker.decide("Write", {});
    broker.close();

    await expect(a).resolves.toMatchObject({ allow: false });
    await expect(b).resolves.toMatchObject({ allow: false });
  });

  // issue #347: the request is bound to the lifetime of the tool call that
  // asked, and the envelope goes out before the host stamp.
  it("sends permission_request BEFORE onPendingChange (codex emits state inside the stamp)", () => {
    const order: string[] = [];
    const broker = new PermissionBroker({
      config,
      send: () => order.push("send"),
      onPendingChange: (pending) => order.push(pending === null ? "clear" : "stamp"),
      now: () => "T",
      newId: () => "req-1",
    });
    void broker.decide("Bash", {});
    expect(order).toEqual(["send", "stamp"]);
  });

  it("signal abort settles the request as a deny and clears the slot", async () => {
    const events: (PendingPermissionExt | null)[] = [];
    const { broker, sent } = makeBroker({ onPendingChange: (p) => events.push(p) });
    const controller = new AbortController();
    const pending = broker.decide("Bash", {}, controller.signal);
    expect(sent).toHaveLength(1);
    controller.abort();
    await expect(pending).resolves.toMatchObject({
      allow: false,
      message: "kaoiro: tool call cancelled",
    });
    expect(events.at(-1)).toBeNull();
    // A late operator answer finds nothing to resolve.
    broker.resolve({ request_id: "req-1", allow: true });
    expect(events.at(-1)).toBeNull();
  });

  it("an already-aborted signal denies without sending a request", async () => {
    const events: (PendingPermissionExt | null)[] = [];
    const { broker, sent } = makeBroker({ onPendingChange: (p) => events.push(p) });
    await expect(broker.decide("Bash", {}, AbortSignal.abort())).resolves.toMatchObject({
      allow: false,
    });
    expect(sent).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("removes its abort listener once the request settles", async () => {
    const { broker } = makeBroker();
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const pending = broker.decide("Bash", {}, controller.signal);
    expect(removed).not.toHaveBeenCalled();
    broker.resolve({ request_id: "req-1", allow: true });
    await expect(pending).resolves.toMatchObject({ allow: true });
    expect(removed).toHaveBeenCalledTimes(1);
    expect(removed.mock.calls[0]![0]).toBe("abort");
  });
});

describe("PermissionBroker settlement cause and per-request options", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("labels each settlement with what settled it", async () => {
    const { broker } = makeBroker({ timeoutMs: 1_000 });
    const operator = broker.decide("A", {});
    broker.resolve({ request_id: "req-1", allow: false });
    await expect(operator).resolves.toMatchObject({ allow: false, cause: "operator" });

    const timeout = broker.decide("B", {});
    vi.advanceTimersByTime(1_000);
    await expect(timeout).resolves.toMatchObject({ allow: false, cause: "timeout" });

    const controller = new AbortController();
    const aborted = broker.decide("C", {}, controller.signal);
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ allow: false, cause: "aborted" });
    await expect(broker.decide("D", {}, AbortSignal.abort()))
      .resolves.toMatchObject({ allow: false, cause: "aborted" });

    const closed = broker.decide("E", {});
    broker.close();
    await expect(closed).resolves.toMatchObject({ allow: false, cause: "closed" });
  });

  it("runs onSettled before the slot changes, so a reentrant callback sees a settled request", async () => {
    const order: string[] = [];
    let settledSeen = false;
    const { broker } = makeBroker({
      onPendingChange: (pending) => {
        order.push(pending === null ? "slot:null" : `slot:${pending.request_id}`);
        if (pending === null) expect(settledSeen).toBe(true);
      },
    });
    const decision = broker.decide("A", {}, undefined, {
      onSettled: (settled) => {
        settledSeen = true;
        order.push(`settled:${settled.cause}:${settled.allow}`);
      },
    });
    broker.resolve({ request_id: "req-1", allow: true });
    order.push("resolved-call-returned");
    await decision;
    expect(order).toEqual([
      "slot:req-1", "settled:operator:true", "slot:null", "resolved-call-returned",
    ]);
  });

  it("uses a per-request deadline over the broker timeout, and null for none", async () => {
    const { broker } = makeBroker({ timeoutMs: 300_000 });
    const short = broker.decide("A", {}, undefined, { deadlineMs: 50 });
    const none = broker.decide("B", {}, undefined, { deadlineMs: null });
    const inherited = broker.decide("C", {});
    vi.advanceTimersByTime(50);
    await expect(short).resolves.toMatchObject({ cause: "timeout" });
    vi.advanceTimersByTime(300_000);
    await expect(inherited).resolves.toMatchObject({ cause: "timeout" });
    let noneSettled = false;
    void none.then(() => { noneSettled = true; });
    vi.advanceTimersByTime(10 * 60_000);
    await Promise.resolve();
    expect(noneSettled).toBe(false);
    broker.resolve({ request_id: "req-2", allow: true });
    await expect(none).resolves.toMatchObject({ allow: true, cause: "operator" });
  });

  it("does not call onSettled for a signal that is already aborted", async () => {
    const onSettled = vi.fn();
    const { broker, sent } = makeBroker();
    await broker.decide("A", {}, AbortSignal.abort(), { onSettled });
    expect(onSettled).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });
});

describe("remembered permission decisions", () => {
  const offer = (id: string): PendingPermissionExt["remember"] => ({
    id, scope: "session",
    allows: [{ tool: "Bash", match: "exact", value: "marker" }],
  });
  it.each([true, false])("ignores a mismatch before %s", async allow => {
    const { broker } = makeBroker();
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const pending = broker.decide("Bash", {}, undefined,
        { remember: offer("id") });
      broker.resolve({ request_id: "req-1", allow: true,
        remember: "bad-marker" });
      expect(write.mock.calls).toEqual([
        ["Ignored permission decision: offer mismatch\n"]]);
      broker.resolve({ request_id: "req-1", allow,
        ...(!allow && { remember: "bad" }) });
      expect(await pending).toStrictEqual({ allow, cause: "operator" });
    } finally { write.mockRestore(); }
  });
  it("binds offers to live requests and settles each only once", async () => {
    const change = vi.fn(), onSettled = vi.fn();
    const { broker, sent } = makeBroker({ onPendingChange: change });
    const open = (id: string) => broker.decide("Bash", {}, undefined,
      { remember: offer(id), onSettled });
    const a = open("a"), b = open("b");
    expect(sent.map(e => e.payload?.remember))
      .toEqual([offer("a"), offer("b")]);
    const answer = (request_id: string, remember: string) =>
      broker.resolve({ request_id, remember, allow: true });
    answer("req-1", "b"); answer("req-2", "a");
    expect(onSettled).not.toHaveBeenCalled();
    answer("req-2", "b"); broker.resolve({ request_id: "req-2", allow: false });
    expect(await b).toMatchObject({ allow: true, remember: "b" });
    expect(change.mock.lastCall?.[0]).toMatchObject({
      request_id: "req-1", remember: offer("a") });
    answer("req-1", "a");
    expect(await a).toMatchObject({ allow: true, remember: "a" });
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(change).toHaveBeenLastCalledWith(null);
  });
  it("ignores a matching answer after cancellation", async () => {
    const { broker } = makeBroker(), onSettled = vi.fn();
    const controller = new AbortController();
    const pending = broker.decide("Bash", {}, controller.signal,
      { remember: offer("a"), onSettled });
    controller.abort();
    broker.resolve({ request_id: "req-1", allow: true, remember: "a" });
    expect(await pending).toMatchObject({ allow: false, cause: "aborted" });
    expect(onSettled).toHaveBeenCalledTimes(1);
  });
  it("omits offers for a truncated input and ignores their ids", async () => {
    const { broker, sent } = makeBroker(), onSettled = vi.fn();
    const controller = new AbortController();
    const pending = broker.decide("Bash",
      { command: "x".repeat(MAX_INPUT_BYTES) },
      controller.signal, { remember: offer("a"), onSettled });
    expect(sent[0]?.payload?.remember).toBeUndefined();
    broker.resolve({ request_id: "req-1", allow: true, remember: "a" });
    controller.abort();
    broker.resolve({ request_id: "req-1", allow: true, remember: "a" });
    expect(await pending).toMatchObject({ allow: false, cause: "aborted" });
    expect(onSettled).toHaveBeenCalledTimes(1);
  });
});
