import "../../../scripts/test/fixtures/test-isolation.mjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ServerLink wraps phoenix Socket/Channel; mock the module so the channel
// event handlers can be invoked directly. `handlers` captures every
// channel.on(event, cb) registration so a test can fire a synthetic push.
// `lastPush` exposes the most recent channel.push() so a test can drive
// its receive("ok") / receive("error") / receive("timeout") branches.
type PushReceivers = Map<string, (payload: unknown) => void>;
// `lastChannelParams` exposes the join params the channel was opened with,
// so a test can assert what rides the handshake (persona_id / transition_id).
// `handlers` maps an event to EVERY callback registered for it, not just the
// last one. Phoenix 1.8.19's Channel.on appends and its trigger invokes all of
// them; a Map<string, callback> silently collapsed duplicates, which hid a
// raw `channel.on` added on top of an already-bound event (ふじ #208 レビュー
// MF-4 — the structural meta-test below could not see it).
const mock = vi.hoisted(() => ({
  connected: true,
  channelState: "joined",
  joinRef: "join-1",
  onPush: null as ((event: string, payload: unknown) => void) | null,
  onError: null as (() => void) | null,
  handlers: new Map<string, ((payload: unknown) => void)[]>(),
  lastPush: null as { event: string; payload: unknown; receivers: Map<string, (payload: unknown) => void> } | null,
  // Every push in order — `replay_ia` is chunked into several (M4), so a
  // test asserting the split cannot look at `lastPush` alone.
  pushes: [] as { event: string; payload: unknown }[],
  lastChannelParams: null as unknown,
  lastTimeout: undefined as number | undefined,
  onOpen: null as (() => void) | null,
  onClose: null as ((event?: { code?: number }) => void) | null,
  // ADR-0051 D2: the hydration verdict rides the JOIN reply, so a test has
  // to be able to fire the join push's receive("ok") the way the phoenix
  // client does on every (re)join.
  joinReceivers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock("phoenix", () => {
  class Channel {
    get state() { return mock.channelState; }
    joinRef() { return mock.joinRef; }
    on(event: string, cb: (payload: unknown) => void): void {
      const bound = mock.handlers.get(event);
      if (bound === undefined) mock.handlers.set(event, [cb]);
      else bound.push(cb);
    }
    join(): {
      receive: (
        status: string,
        cb: (payload: unknown) => void,
      ) => ReturnType<Channel["join"]>;
    } {
      const chain = {
        receive(status: string, cb: (payload: unknown) => void) {
          mock.joinReceivers.set(status, cb);
          return chain;
        },
      };
      return chain;
    }
    push(event: string, payload: unknown, timeout?: number): {
      receive: (
        status: string,
        cb: (payload: unknown) => void,
      ) => ReturnType<Channel["push"]>;
    } {
      const receivers: PushReceivers = new Map();
      mock.lastTimeout = timeout;
      mock.lastPush = { event, payload, receivers };
      mock.pushes.push({ event, payload });
      mock.onPush?.(event, payload);
      const chain = {
        receive(status: string, cb: (payload: unknown) => void) {
          receivers.set(status, cb);
          return chain;
        },
      };
      return chain;
    }
    leave(): void {}
  }
  class Socket {
    isConnected(): boolean { return mock.connected; }
    connect(): void {}
    channel(_topic: string, params?: unknown): Channel {
      mock.lastChannelParams = params;
      return new Channel();
    }
    onOpen(cb: () => void): void {
      mock.onOpen = cb;
    }
    disconnect(): void {}
    onClose(callback: (event?: { code?: number }) => void): void { mock.onClose = callback; }
    onError(callback: () => void): void { mock.onError = callback; }
  }
  return { Channel, Socket };
});

import {
  MAX_ACTIVE_TASK_CACHE_BYTES,
  MAX_ACTIVE_TASK_CACHE_ENTRIES,
  MAX_PENDING_DELIVERY_STAGE_REPORTS,
  MAX_REPLAY_IA_PUSH_BYTES,
  SERVER_EVENT_VERSION_POLICY,
  WRAPPER_CONTROL_EVENT_POLICY,
  ServerLink,
  PermissionSyncTimeoutError,
  PERMISSION_SYNC_TIMEOUT_MS,
  chunkReplayIaItems,
  hydrationVerdictFrom,
} from "../src/transport.js";
import type { ServerLinkOptions } from "../src/transport.js";
import type { Envelope, PermissionSyncMessage } from "@kaoiro/protocol";
import type { VersionedWrapperEvent } from "../src/transport.js";
import { createDeliveryAcknowledgementRuntime } from "../../agent-common/src/delivery_ack.js";
import { DeliveryPolicyController } from "../src/delivery_policy.js";

beforeEach(() => {
  mock.connected = true;
  mock.channelState = "joined";
  mock.joinRef = "join-1";
  mock.onPush = null;
});

describe("ServerLink delivery policy", () => {
  beforeEach(() => {
    mock.handlers.clear(); mock.pushes = []; mock.lastPush = null; mock.joinReceivers.clear();
  });
  const policy = (payload: unknown, joinRef = mock.joinRef): void => {
    for (const handler of mock.handlers.get("delivery_policy") ?? []) {
      (handler as (payload: unknown, ref: string, join: string) => void)(payload, "push-ref", joinRef);
    }
  };
  const setup = () => {
    const controller = new DeliveryPolicyController();
    const link = new ServerLink("ws://x/wrapper", "policy.agent", { personaId: "p", deliveryPolicy: controller });
    return { controller, link, acks: () => mock.pushes.filter(push => push.event === "delivery_policy_applied") };
  };

  it("declares support, receives centrally, installs off before the flat versioned ack", () => {
    const { controller, acks } = setup();
    expect(mock.lastChannelParams).toMatchObject({ delivery_policy: "v1" });
    expect(mock.handlers.get("delivery_policy")).toHaveLength(1);
    policy({ version: "0", revision: 1, policy: "on" });
    expect(acks()).toHaveLength(0);
    mock.joinReceivers.get("ok")!({ delivery_policy: "v1" });
    policy({ version: "0", revision: 1, policy: "on" });
    expect(controller.decision().allowed).toBe(true);
    mock.onPush = event => {
      if (event === "delivery_policy_applied") expect(controller.decision()).toMatchObject({ allowed: false, revision: 2, policy: "off" });
    };
    policy({ version: "0", revision: 2, policy: "off" });
    expect(acks().map(push => push.payload)).toEqual([{ version: "0", revision: 1 }, { version: "0", revision: 2 }]);
  });

  it("ignores an old join reference, applies current version-mismatched rows and fences channel-only rejoins", () => {
    const warning = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { controller, acks } = setup();
      mock.joinReceivers.get("ok")!({ delivery_policy: "v1" });
      warning.mockClear();
      policy({ revision: 5, policy: "on" });
      expect(controller.decision().allowed).toBe(true);
      expect(warning.mock.calls.map(call => String(call[0])).join(""))
        .toContain("delivery_policy: server declared protocol version (absent)");
      emit("phx_error", {});
      expect(controller.decision().allowed).toBe(false);
      mock.joinRef = "join-2";
      mock.joinReceivers.get("ok")!({ delivery_policy: "v1" });
      policy({ version: "0", revision: 6, policy: "on" }, "join-1");
      policy({ version: "0", revision: 2, policy: "on" });
      expect(controller.decision().allowed).toBe(false);
      expect(acks()).toHaveLength(1);
      expect(warning.mock.calls.map(call => String(call[0])).join("")).toContain("delivery_policy_revision_below_high_water");
      warning.mockClear();
      policy({ version: "future", revision: 5, policy: "on" });
      expect(controller.decision().allowed).toBe(true);
      expect(acks()).toHaveLength(2);
      expect(warning.mock.calls.map(call => String(call[0])).join(""))
        .toContain('delivery_policy: server declared protocol version "future"');
    } finally { warning.mockRestore(); }
  });

  it.each(["socket", "channel", "close", "error", "timeout"])("does not buffer or retry ack across %s loss", loss => {
    const warning = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { controller, acks } = setup();
      mock.joinReceivers.get("ok")!({ delivery_policy: "v1" });
      policy({ version: "0", revision: 1, policy: "on" });
      const pending = mock.lastPush!;
      if (loss === "socket") mock.connected = false;
      else if (loss === "channel") mock.channelState = "joining";
      else if (loss === "close") mock.onClose?.();
      else if (loss === "error") mock.onError?.();
      else mock.joinReceivers.get("timeout")!({});
      pending.receivers.get("timeout")!({});
      policy({ version: "0", revision: 2, policy: "on" });
      expect(acks()).toHaveLength(1);
      expect(controller.decision().allowed).toBe(false);
    } finally { warning.mockRestore(); }
  });

  it("retries the exact current ack once, without older responses reopening off", () => {
    const warning = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { controller, acks } = setup();
      mock.joinReceivers.get("ok")!({ delivery_policy: "v1" });
      policy({ version: "0", revision: 1, policy: "on" });
      const old = mock.lastPush!;
      policy({ version: "0", revision: 2, policy: "off" });
      mock.lastPush!.receivers.get("timeout")!({});
      mock.lastPush!.receivers.get("timeout")!({});
      old.receivers.get("timeout")!({});
      expect(acks().map(push => push.payload)).toEqual([{ version: "0", revision: 1 }, { version: "0", revision: 2 }, { version: "0", revision: 2 }]);
      expect(controller.decision().allowed).toBe(false);
    } finally { warning.mockRestore(); }
  });
});

function emit(event: string, payload: unknown): void {
  const bound = mock.handlers.get(event);
  if (bound === undefined || bound.length === 0) {
    throw new Error(`no handler registered for ${event}`);
  }
  // Every registered callback, matching Phoenix's own trigger (ふじ MF-4).
  for (const handler of bound) handler(payload);
}

describe("ServerLink — initial envelope sequence (#104)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
    mock.joinReceivers.clear();
    mock.channelState = "joined";
    mock.onClose = null;
  });

  it("first send は seq=1 を付与し ext を透過する", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    link.send({
      version: "0", agent_id: "a.agent",
      persona: { id: "ao", name: "あお", sprite_set: "ao" },
      display_name: "あお",
      ts: "T", type: "state_change", state: "idle", payload: {},
      ext: { engine: "claude-code",
        session_capabilities: { supports_attachments: true } },
    } as Envelope);

    expect(mock.lastPush).toMatchObject({ event: "envelope", payload: {
      seq: 1, ext: { engine: "claude-code",
        session_capabilities: { supports_attachments: true } },
    } });
  });
});

describe("ServerLink — reconnect active task replay (issue #178)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
    mock.onOpen = null;
  });

  it("preserves Antigravity launch observations on pre-join and post-join replay", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const requested = { sandbox: "danger-full-access", approval: "never", network_access: false };
    const submitted = { revision: 0, requested, execution_id: "turn" };
    const effective = { ...submitted, session_id: "sid", network_access: true,
      permission: { sandbox: requested.sandbox, approval: requested.approval, enforcement: "advisory" } };
    const ext = { engine: "antigravity", antigravity_launch_control: {
      ...submitted, status: "applied", submitted, effective,
      constraints: { approval: "never", enforcement: "advisory" },
    } };
    link.send({ version: "0", agent_id: "a.agent", display_name: "Ao",
      persona: { id: "ao", name: "Ao", sprite_set: "ao" }, ts: "T",
      type: "state_change", state: "waiting_input", payload: {}, ext });
    mock.onOpen?.();
    mock.joinReceivers.get("ok")!({});
    expect(mock.pushes.filter(p => p.event === "envelope")
      .map(p => (p.payload as Envelope).ext)).toEqual([ext, ext, ext]);
    link.close();
  });

  it("replays an active child with a fresh sequence after reconnect", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const state = {
      version: "0", agent_id: "a.agent",
      persona: { id: "ao", name: "あお", sprite_set: "ao" },
      display_name: "あお",
      ts: "T", type: "state_change", state: "idle", payload: {}, ext: {},
    } as Envelope;
    const child = {
      ...state,
      type: "task",
      payload: {
        agent_id: "a.agent",
        task_id: "child-1",
        task_type: "local_agent",
        kind: "updated",
        status: "running",
      },
    } as Envelope;

    link.send(state);
    link.send(child);
    // WrapperChannel.terminate/2 discards TaskStates on the old connection.
    mock.pushes = [];
    mock.onOpen?.();

    expect(mock.pushes.map(({ payload }) => (payload as Envelope).type)).toEqual([
      "state_change",
      "task",
    ]);
    expect(mock.pushes[1]?.payload).toMatchObject({
      seq: 4,
      payload: { task_id: "child-1", task_type: "local_agent" },
    });
  });

  it("completed task は active cache から外れ、再接続時に復活させない", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const base = {
      version: "0", agent_id: "a.agent",
      persona: { id: "ao", name: "あお", sprite_set: "ao" },
      display_name: "あお",
      ts: "T", type: "task", state: "thinking", ext: {},
    };
    link.send({
      ...base,
      payload: {
        agent_id: "a.agent", task_id: "child-1", task_type: "local_agent",
        kind: "started", status: "running",
      },
    } as Envelope);
    link.send({
      ...base,
      payload: {
        agent_id: "a.agent", task_id: "child-1", task_type: "local_agent",
        kind: "completed", status: "completed",
      },
    } as Envelope);

    mock.pushes = [];
    mock.onOpen?.();

    expect(mock.pushes).toEqual([]);
  });

  it("evicts the oldest updated children and bounds reconnect warnings", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
      const base = {
        version: "0", agent_id: "a.agent",
        persona: { id: "ao", name: "ao", sprite_set: "ao" },
        display_name: "ao",
        ts: "T", type: "task", state: "thinking", ext: {},
      };
      function sendChild(index: number, kind: "started" | "updated") {
        link.send({
          ...base,
          payload: {
            agent_id: "a.agent", task_id: `child-${index}`, task_type: "local_agent",
            kind, status: "running",
          },
        } as Envelope);
      }

      for (let index = 1; index <= MAX_ACTIVE_TASK_CACHE_ENTRIES; index += 1) {
        sendChild(index, "started");
      }
      sendChild(1, "updated");
      sendChild(MAX_ACTIVE_TASK_CACHE_ENTRIES + 1, "started");
      sendChild(MAX_ACTIVE_TASK_CACHE_ENTRIES + 2, "started");

      mock.pushes = [];
      mock.onOpen?.();
      const replayedIds = mock.pushes.map(
        ({ payload }) => (payload as Envelope).payload.task_id,
      );

      expect(replayedIds).toHaveLength(MAX_ACTIVE_TASK_CACHE_ENTRIES);
      expect(replayedIds[0]).toBe("child-4");
      expect(replayedIds).toContain("child-1");
      expect(replayedIds).toContain(`child-${MAX_ACTIVE_TASK_CACHE_ENTRIES + 2}`);
      expect(stderr).toHaveBeenCalledOnce();
    } finally {
      stderr.mockRestore();
    }
  });

  it("JSON byte ceiling も reconnect cache に適用する", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const base = {
      version: "0", agent_id: "a.agent",
      persona: { id: "ao", name: "あお", sprite_set: "ao" },
      display_name: "あお",
      ts: "T", type: "task", state: "thinking", ext: {},
    };
    const summary = "x".repeat(64_000);
    const sample = {
      ...base,
      payload: {
        agent_id: "a.agent", task_id: "large-0", task_type: "local_agent",
        kind: "started", status: "running", summary,
      },
    } as Envelope;
    const count = Math.floor(
      MAX_ACTIVE_TASK_CACHE_BYTES / Buffer.byteLength(JSON.stringify(sample), "utf8"),
    ) + 1;

    for (let index = 0; index < count; index += 1) {
      link.send({
        ...base,
        payload: {
          agent_id: "a.agent", task_id: `large-${index}`, task_type: "local_agent",
          kind: "started", status: "running", summary,
        },
      } as Envelope);
    }

    mock.pushes = [];
    mock.onOpen?.();
    const replayedIds = mock.pushes.map(
      ({ payload }) => (payload as Envelope).payload.task_id,
    );

    expect(replayedIds.length).toBeLessThan(count);
    expect(replayedIds).not.toContain("large-0");
    expect(replayedIds).toContain(`large-${count - 1}`);
    expect(stderr).toHaveBeenCalledOnce();
    stderr.mockRestore();
  });
});

describe("ServerLink — join params (phase-27 transition_id, #150)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastChannelParams = null;
  });

  it("transitionId を transition_id として join params に載せる", () => {
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      transitionId: "tr-1",
    });

    expect(mock.lastChannelParams).toEqual(expect.objectContaining({
      persona_id: "ao",
      transition_id: "tr-1",
      inter_agent_delivery_ack: "dispatch-v1",
      delivery_resync: "skip-v1",
      delivery_generation: expect.any(String),
    }));
  });

  it("declares work wait semantics only with protected work sends", () => {
    const options = { personaId: "ao", workControl: "v1" } as const;
    new ServerLink("ws://x/wrapper", "a.agent", options);
    expect(mock.lastChannelParams).not.toHaveProperty("work_done_waits");
    new ServerLink("ws://x/wrapper", "a.agent", {
      ...options, interAgentReplyBasis: "v1",
    });
    expect(mock.lastChannelParams).toHaveProperty("work_done_waits", "v1");
  });

  it("transitionId 未指定なら key ごと省略する", () => {
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });

    expect(mock.lastChannelParams).toEqual(expect.objectContaining({
      persona_id: "ao",
      inter_agent_delivery_ack: "dispatch-v1",
      delivery_resync: "skip-v1",
      delivery_generation: expect.any(String),
    }));
  });

  it("空文字の transitionId も key ごと省略する", () => {
    // The server reads a blank transition_id as a mismatch, not as the
    // legacy absent case, so a blank must never reach the handshake.
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      transitionId: "",
    });

    expect(mock.lastChannelParams).toEqual(expect.objectContaining({
      persona_id: "ao",
      inter_agent_delivery_ack: "dispatch-v1",
      delivery_resync: "skip-v1",
      delivery_generation: expect.any(String),
    }));
  });

  it("同じ transitionId でも wrapper process ごとの delivery_generation は異なる", () => {
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      transitionId: "runner-reuses-this",
    });
    const first = mock.lastChannelParams as { delivery_generation: string };

    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      transitionId: "runner-reuses-this",
    });
    const second = mock.lastChannelParams as { delivery_generation: string };

    expect(first.delivery_generation).not.toBe("runner-reuses-this");
    expect(second.delivery_generation).not.toBe("runner-reuses-this");
    expect(second.delivery_generation).not.toBe(first.delivery_generation);
  });

  it("dispatch-v1 join status と連続 ack push を wire に載せる", async () => {
    const statuses: unknown[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onInterAgentDeliveryStatus: (status) => statuses.push(status),
    });
    mock.joinReceivers.get("ok")?.({
      delivery: { issued_seq: 4, acked_seq: 2, pending_since: "T" },
    });
    expect(statuses).toEqual([{ issued_seq: 4, acked_seq: 2, pending_since: "T" }]);

    link.acknowledgeInterAgentDelivery(3);
    expect(mock.lastPush).toMatchObject({
      event: "delivery_ack", payload: { delivery_seq: 3 },
    });
    const pending = link.requestInterAgentDeliveryStatus();
    mock.lastPush?.receivers.get("ok")?.({ delivery: { issued_seq: 4, acked_seq: 3, pending_since: "T" } });
    await expect(pending).resolves.toEqual({ issued_seq: 4, acked_seq: 3, pending_since: "T" });
  });

  it("uses default recovery composition to retire a dropped seq and deliver a later input once", async () => {
    vi.useFakeTimers();
    const arrivals: number[] = [];
    const statuses: unknown[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onInterAgentMessage: (envelope) => arrivals.push((envelope as unknown as { delivery_seq: number }).delivery_seq),
      onInterAgentDeliveryStatus: (status) => statuses.push(status),
    });
    try {
      mock.joinReceivers.get("ok")?.({ delivery_resync: "skip-v1", delivery: { issued_seq: 67, acked_seq: 67, pending_since: null } });
      emit("envelope", { version: "0", type: "inter_agent_message", delivery_seq: 69 });
      emit("delivery_status", { version: "0", issued_seq: 69, acked_seq: 67, pending_since: "T" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mock.lastPush).toMatchObject({ event: "delivery_resync", payload: { cutoff: 69, missing_ranges: [[68, 68]] } });
      const pending = mock.lastPush!;
      emit("envelope", { version: "0", type: "inter_agent_message", delivery_seq: 68 });
      expect(arrivals).toEqual([69]);
      pending.receivers.get("ok")?.({ request_id: (pending.payload as { request_id: string }).request_id, delivery: { issued_seq: 69, acked_seq: 68, pending_since: "T", lost_count: 1 }, skipped_ranges: [[68, 68]] });
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses.at(-1)).toEqual({ issued_seq: 69, acked_seq: 68, pending_since: "T", lost_count: 1, skipped_ranges: [[68, 68]] });
      link.acknowledgeInterAgentDelivery(69);
      expect(mock.lastPush).toMatchObject({ event: "delivery_ack", payload: { delivery_seq: 69 } });
      emit("envelope", { version: "0", type: "inter_agent_message", delivery_seq: 69 });
      expect(arrivals).toEqual([69]);
      const discarded = { version: "0", type: "inter_agent_message", delivery_seq: 70 };
      emit("envelope", discarded);
      link.retireInterAgentDeliveries([discarded as unknown as Envelope]);
      expect(mock.lastPush).toMatchObject({ event: "delivery_resync", payload: { missing_ranges: [[70, 70]], reason: "interrupted" } });
      const retirement = mock.lastPush!;
      const drained = link.flushInterAgentRetirements();
      retirement.receivers.get("ok")?.({ request_id: (retirement.payload as { request_id: string }).request_id,
        delivery: { issued_seq: 70, acked_seq: 70, pending_since: null }, skipped_ranges: [[70, 70]] });
      await vi.advanceTimersByTimeAsync(0);
      await drained;
    } finally {
      link.close();
      vi.useRealTimers();
    }
  });

  describe("deliveryRetirementReady (issue #1469)", () => {
    beforeEach(() => {
      mock.handlers.clear(); mock.pushes = []; mock.lastPush = null; mock.joinReceivers.clear();
    });
    const envelope = (seq: number) => ({ version: "0", type: "inter_agent_message", delivery_seq: seq }) as unknown as Envelope;
    const requests = () => mock.pushes.filter((push) => push.event === "delivery_resync");
    function joined() {
      const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
      mock.joinReceivers.get("ok")?.({
        delivery_resync: "skip-v1",
        inter_agent_delivery_incarnation: "i1",
        delivery: { issued_seq: 0, acked_seq: 0, pending_since: null },
      });
      const first = envelope(1);
      const second = envelope(2);
      emit("envelope", first);
      emit("envelope", second);
      return { link, first, second };
    }
    const answer = (push: { payload: unknown; receivers: Map<string, (payload: unknown) => void> }, seq: number) =>
      push.receivers.get("ok")?.({
        request_id: (push.payload as { request_id: string }).request_id,
        delivery: { issued_seq: 2, acked_seq: 0, pending_since: "T" },
        skipped_ranges: [[seq, seq]],
      });

    it("is true only while a retirement would go on the wire in this run, and stays read-only", async () => {
      vi.useFakeTimers();
      const { link, first } = joined();
      try {
        const before = mock.pushes.length;
        expect(link.deliveryRetirementReady()).toBe(true);
        expect(mock.pushes.length).toBe(before);
        // A socket that is already closing, before the link was told: the
        // ledger still says joined, but the push would be held for the next join.
        mock.connected = false;
        expect(link.deliveryRetirementReady()).toBe(false);
        mock.connected = true;
        mock.channelState = "errored";
        expect(link.deliveryRetirementReady()).toBe(false);
        mock.channelState = "joined";
        expect(link.deliveryRetirementReady()).toBe(true);
        // Request A is on the wire and its reply is held: not ready, and the
        // checked path would not retire a second delivery.
        link.retireInterAgentDeliveries([first]);
        expect(requests()).toHaveLength(1);
        expect(link.deliveryRetirementReady()).toBe(false);
        answer(mock.lastPush!, 1);
        await vi.advanceTimersByTimeAsync(0);
        expect(link.deliveryRetirementReady()).toBe(true);
        expect(requests()).toHaveLength(1);
        // A disconnect makes it false until the link joins again.
        mock.onClose?.();
        expect(link.deliveryRetirementReady()).toBe(false);
        mock.joinReceivers.get("ok")?.({
          delivery_resync: "skip-v1",
          inter_agent_delivery_incarnation: "i1",
          delivery: { issued_seq: 2, acked_seq: 1, pending_since: "T" },
        });
        expect(link.deliveryRetirementReady()).toBe(true);
      } finally {
        link.close();
        vi.useRealTimers();
      }
    });

    it("control: a direct retirement while another request waits is only queued, and goes out after that reply", async () => {
      vi.useFakeTimers();
      const { link, first, second } = joined();
      try {
        link.retireInterAgentDeliveries([first]);
        const requestA = mock.lastPush!;
        expect(requests()).toHaveLength(1);
        // The hazard the readiness query avoids: nothing is sent for 2 now.
        link.retireInterAgentDeliveries([second]);
        expect(requests()).toHaveLength(1);
        expect(link.deliveryRetirementReady()).toBe(false);
        answer(requestA, 1);
        await vi.advanceTimersByTimeAsync(0);
        // It is sent for the first time only after A's reply, and the ledger is
        // busy again until that second reply.
        expect(requests()).toHaveLength(2);
        expect(link.deliveryRetirementReady()).toBe(false);
        answer(mock.lastPush!, 2);
        await vi.advanceTimersByTimeAsync(0);
        expect(link.deliveryRetirementReady()).toBe(true);
      } finally {
        link.close();
        vi.useRealTimers();
      }
    });
  });
});

describe("ServerLink — ファイルアップロード wire (ADR-0025)", () => {
  beforeEach(() => mock.handlers.clear());

  it("attach_open は payload を onAttachOpen に渡す", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onAttachOpen: (msg) => seen.push(msg),
    });
    emit("attach_open", {
      upload_id: "u1",
      filename: "a.png",
      mime: "image/png",
      size: 100,
      chunks: 1,
    });
    expect(seen).toEqual([
      {
        upload_id: "u1",
        filename: "a.png",
        mime: "image/png",
        size: 100,
        chunks: 1,
      },
    ]);
  });

  it("attach_open の必須フィールド欠落は無視", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onAttachOpen: (msg) => seen.push(msg),
    });
    emit("attach_open", { upload_id: "u1" }); // missing fields
    expect(seen).toEqual([]);
  });

  it("attach_chunk は ArrayBuffer をそのまま渡す", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onAttachChunk: (p) => seen.push(p),
    });
    const buf = new ArrayBuffer(4);
    emit("attach_chunk", buf);
    expect(seen).toEqual([buf]);
  });

  it("attach_chunk は ArrayBufferView も透過する(Node ws)", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onAttachChunk: (p) => seen.push(p),
    });
    const view = new Uint8Array([1, 2, 3]);
    emit("attach_chunk", view);
    expect(seen).toEqual([view]);
  });

  it("attach_chunk が JSON のときはドロップ", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onAttachChunk: (p) => seen.push(p),
    });
    emit("attach_chunk", { not: "binary" });
    expect(seen).toEqual([]);
  });

  it("attach_close は upload_id を onAttachClose に渡す", () => {
    const seen: string[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onAttachClose: (id) => seen.push(id),
    });
    emit("attach_close", { upload_id: "u1" });
    expect(seen).toEqual(["u1"]);
  });

  it("instruction の attachment_ids を onInstruction に渡す", () => {
    const seen: Array<{ text: string; ids?: string[] }> = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onInstruction: (text, ids) =>
        seen.push(ids === undefined ? { text } : { text, ids }),
    });
    emit("instruction", { text: "見て", attachment_ids: ["u1", "u2"] });
    expect(seen).toEqual([{ text: "見て", ids: ["u1", "u2"] }]);
  });

  it("passes the server-owned instruction delivery_intent to its callback", () => {
    const intents: string[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onInstruction: (_text, _ids, intent) => { if (intent) intents.push(intent); },
    });
    emit("instruction", { text: "early", delivery_intent: "early" });
    emit("instruction", { text: "normal", delivery_intent: "normal" });
    expect(intents).toEqual(["early", "normal"]);
  });

  it("instruction の attachment_ids が空 / 非配列なら undefined", () => {
    const seen: Array<{ text: string; ids?: string[] }> = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onInstruction: (text, ids) =>
        seen.push(ids === undefined ? { text } : { text, ids }),
    });
    emit("instruction", { text: "a", attachment_ids: [] });
    emit("instruction", { text: "b", attachment_ids: "wrong" });
    emit("instruction", { text: "c" });
    expect(seen).toEqual([{ text: "a" }, { text: "b" }, { text: "c" }]);
  });

  it("instruction の attachment_ids 内の非文字列は除外する", () => {
    const seen: Array<{ text: string; ids?: string[] }> = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onInstruction: (text, ids) =>
        seen.push(ids === undefined ? { text } : { text, ids }),
    });
    emit("instruction", { text: "mix", attachment_ids: ["u1", 42, "u2"] });
    expect(seen).toEqual([{ text: "mix", ids: ["u1", "u2"] }]);
  });
});

describe("ServerLink — set_model / set_effort 制御 (#54)", () => {
  beforeEach(() => mock.handlers.clear());

  it("set_model は payload.model を onSetModel へ渡す", () => {
    const seen: string[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onSetModel: (value) => seen.push(value),
    });
    emit("set_model", { model: "opus[1m]" });
    expect(seen).toEqual(["opus[1m]"]);
  });

  it("set_effort は payload.effort を onSetEffort へ渡す", () => {
    const seen: string[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onSetEffort: (level) => seen.push(level),
    });
    emit("set_effort", { effort: "max" });
    expect(seen).toEqual(["max"]);
  });

  it("誤フィールド / 非文字列の payload は無視する", () => {
    const model: string[] = [];
    const effort: string[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onSetModel: (value) => model.push(value),
      onSetEffort: (level) => effort.push(level),
    });
    emit("set_model", { value: "opus" }); // wrong field name
    emit("set_model", { model: 42 }); // non-string
    emit("set_effort", { level: "max" }); // wrong field name
    expect(model).toEqual([]);
    expect(effort).toEqual([]);
  });
});

describe("ServerLink — permission synchronization", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.joinReceivers.clear();
    mock.lastChannelParams = null;
    mock.onOpen = null;
  });

  function observationSync(
    slot: "effective" | "last_effective",
    enforcement: unknown,
  ) {
    const next = { revision: 1, requested: { sandbox: "danger-full-access", network_access: true } };
    const submitted = { ...next, execution_id: "exec-1" };
    return {
      version: "0",
      next,
      control: {
        ...next,
        constraints: { approval: "on-request", enforcement: "os" as unknown },
        status: slot === "effective" ? "applied" : "pending",
        ...(slot === "effective" ? { submitted } : {}),
        [slot]: {
          ...submitted,
          session_id: "session-1",
          turn_id: "turn-1",
          permission: {
            sandbox: "danger-full-access",
            approval: "on-request",
            ...(enforcement === undefined ? {} : { enforcement }),
          },
          network_access: true,
        },
      },
    };
  }

  describe.each(["effective", "last_effective"] as const)("%s enforcement", (slot) => {
    it.each([undefined, "os", "mode", "advisory"])("preserves %s and releases synchronization", async (enforcement) => {
      const received: PermissionSyncMessage[] = [];
      const link = new ServerLink("ws://x/wrapper", "a.agent", {
        personaId: "ao",
        permissionSync: { engine: "grok", onSync: (message) => received.push(message) },
      });
      try {
        mock.joinReceivers.get("ok")?.({ permission_sync: true });
        const ready = link.waitForPermissionSync();
        emit("permission_sync", observationSync(slot, enforcement));
        expect(received).toHaveLength(1);
        await ready;
        const permission = received[0]!.control![slot]!.permission;
        expect(Object.hasOwn(permission, "enforcement")).toBe(enforcement !== undefined);
        expect(permission.enforcement).toBe(enforcement);
      } finally {
        link.close();
      }
    });

    it.each([null, "", "invalid", true, 1, [], {}].map(value => ({ value })))(
      "rejects present-invalid $value without releasing synchronization",
      async ({ value }) => {
        const received: PermissionSyncMessage[] = [];
        const link = new ServerLink("ws://x/wrapper", "a.agent", {
          personaId: "ao",
          permissionSync: { engine: "grok", onSync: (message) => received.push(message) },
        });
        try {
          mock.joinReceivers.get("ok")?.({ permission_sync: true });
          let released = false;
          void link.waitForPermissionSync().then(() => { released = true; });
          emit("permission_sync", observationSync(slot, value));
          await Promise.resolve();
          expect(received).toHaveLength(0);
          expect(released).toBe(false);
          emit("permission_sync", observationSync(slot, "os"));
          await vi.waitFor(() => expect(released).toBe(true));
          expect(received).toHaveLength(1);
        } finally {
          link.close();
        }
      },
    );
  });

  it.each([undefined, null, "", "invalid"])("rejects invalid constraints enforcement %s", async (enforcement) => {
    const received: PermissionSyncMessage[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      permissionSync: { engine: "grok", onSync: (message) => received.push(message) },
    });
    try {
      mock.joinReceivers.get("ok")?.({ permission_sync: true });
      let released = false;
      void link.waitForPermissionSync().then(() => { released = true; });
      const sync = observationSync("last_effective", "os");
      if (enforcement === undefined) delete (sync.control.constraints as Record<string, unknown>).enforcement;
      else sync.control.constraints.enforcement = enforcement;
      emit("permission_sync", sync);
      await Promise.resolve();
      expect(received).toHaveLength(0);
      expect(released).toBe(false);
      emit("permission_sync", observationSync("last_effective", "os"));
      await vi.waitFor(() => expect(released).toBe(true));
      expect(received).toHaveLength(1);
    } finally {
      link.close();
    }
  });

  it("negotiated join は authoritative permission_sync まで次の exec barrier を閉じる", async () => {
    const negotiated: boolean[] = [];
    const received: unknown[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      permissionSync: {
        engine: "codex",
        onNegotiated: (supported) => negotiated.push(supported),
        onSync: (message, generation) => received.push({ message, generation }),
      },
    });
    expect(mock.lastChannelParams).toEqual(expect.objectContaining({
      permission_sync: { engine: "codex" },
    }));

    mock.joinReceivers.get("ok")?.({ permission_sync: true });
    await expect(link.waitForPermissionSyncNegotiation()).resolves.toBe(true);
    let released = false;
    void link.waitForPermissionSync().then(() => {
      released = true;
    });
    await Promise.resolve();
    expect(released).toBe(false);

    emit("permission_sync", { version: "0", control: null, next: null });
    await vi.waitFor(() => expect(released).toBe(true));
    expect(negotiated).toEqual([true]);
    expect(received).toEqual([
      {
        message: { version: "0", control: null, next: null },
        generation: 1,
      },
    ]);
  });

  it("rejects an applied permission_sync whose approval disagrees between submitted and effective (issue #359)", async () => {
    const received: unknown[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      permissionSync: {
        engine: "antigravity",
        onSync: (message) => received.push(message),
      },
    });
    mock.joinReceivers.get("ok")?.({ permission_sync: true });
    await expect(link.waitForPermissionSyncNegotiation()).resolves.toBe(true);

    const makeControl = (effectiveApproval: string): Record<string, unknown> => ({
      revision: 5,
      requested: { sandbox: "workspace-write", network_access: false, approval: "local" },
      status: "applied",
      constraints: { approval: "local", enforcement: "advisory" },
      submitted: {
        revision: 5,
        requested: { sandbox: "workspace-write", network_access: false, approval: "local" },
        execution_id: "e5",
      },
      effective: {
        revision: 5,
        requested: {
          sandbox: "workspace-write",
          network_access: false,
          approval: effectiveApproval,
        },
        execution_id: "e5",
        session_id: "s",
        turn_id: "t",
        permission: {
          sandbox: "workspace-write",
          approval: effectiveApproval,
          enforcement: "advisory",
        },
        network_access: false,
      },
    });
    const next = {
      revision: 5,
      requested: { sandbox: "workspace-write", network_access: false, approval: "local" },
    };

    // submitted.approval=local vs effective.requested.approval=never: not the
    // same selection, so the applied evidence is rejected (permissionSyncFrom
    // → null, onSync never fires) and #permissionSyncAccepting stays open.
    emit("permission_sync", { version: "0", control: makeControl("never"), next });
    // A matching approval is accepted.
    emit("permission_sync", { version: "0", control: makeControl("local"), next });

    await vi.waitFor(() => expect(received.length).toBe(1));
    const only = received[0] as {
      control: { effective: { requested: { approval: string } } };
    };
    expect(only.control.effective.requested.approval).toBe("local");
  });

  it("accepts an applied permission_sync whose effective observation omits turn_id (advisory antigravity, issue #359 M1)", async () => {
    const received: unknown[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      permissionSync: {
        engine: "antigravity",
        onSync: (message) => received.push(message),
      },
    });
    mock.joinReceivers.get("ok")?.({ permission_sync: true });
    await expect(link.waitForPermissionSyncNegotiation()).resolves.toBe(true);

    const cell = { sandbox: "workspace-write", network_access: false, approval: "local" };
    const submission = { revision: 6, requested: cell, execution_id: "e6" };
    const control = {
      revision: 6,
      requested: cell,
      status: "applied",
      constraints: { approval: "local", enforcement: "advisory" },
      submitted: submission,
      // effective OMITS turn_id — antigravity has no engine per-turn identity.
      effective: {
        ...submission,
        session_id: "s6",
        permission: { sandbox: "workspace-write", approval: "local", enforcement: "advisory" },
        network_access: false,
      },
    };
    emit("permission_sync", {
      version: "0",
      control,
      next: { revision: 6, requested: cell },
    });
    await vi.waitFor(() => expect(received.length).toBe(1));
    const only = received[0] as { control: { effective: Record<string, unknown> } };
    expect(only.control.effective).not.toHaveProperty("turn_id");
    expect(only.control.effective.session_id).toBe("s6");
  });

  it("still rejects an applied permission_sync whose effective turn_id is present but empty (issue #359 M1)", async () => {
    const received: unknown[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      permissionSync: {
        engine: "antigravity",
        onSync: (message) => received.push(message),
      },
    });
    mock.joinReceivers.get("ok")?.({ permission_sync: true });
    await expect(link.waitForPermissionSyncNegotiation()).resolves.toBe(true);

    const cell = { sandbox: "workspace-write", network_access: false, approval: "local" };
    const submission = { revision: 7, requested: cell, execution_id: "e7" };
    const control = {
      revision: 7,
      requested: cell,
      status: "applied",
      constraints: { approval: "local", enforcement: "advisory" },
      submitted: submission,
      effective: {
        ...submission,
        session_id: "s7",
        // Present-but-invalid turn_id: optional means absent, NOT empty.
        turn_id: "",
        permission: { sandbox: "workspace-write", approval: "local", enforcement: "advisory" },
        network_access: false,
      },
    };
    emit("permission_sync", {
      version: "0",
      control,
      next: { revision: 7, requested: cell },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(received.length).toBe(0);
  });

  it("legacy join は capability false で既存 dispatch を止めない", async () => {
    const negotiated: boolean[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      permissionSync: {
        engine: "codex",
        onNegotiated: (supported) => negotiated.push(supported),
      },
    });
    mock.joinReceivers.get("ok")?.({});

    await expect(link.waitForPermissionSyncNegotiation()).resolves.toBe(false);
    await expect(link.waitForPermissionSync()).resolves.toBeUndefined();
    expect(negotiated).toEqual([false]);
  });

  it("complete positive revision の set_permission だけを host へ relay する", () => {
    const selections: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onSetPermission: (selection) => selections.push(selection),
    });

    emit("set_permission", {
      version: "future-version",
      revision: 1,
      sandbox: "workspace-write",
      network_access: true,
    });
    emit("set_permission", {
      version: "0",
      revision: 2,
      sandbox: "workspace-write",
    });
    emit("set_permission", {
      version: "0",
      revision: 0,
      sandbox: "read-only",
      network_access: false,
    });
    expect(selections).toEqual([
      {
        revision: 1,
        requested: { sandbox: "workspace-write", network_access: true },
      },
    ]);
  });

  it("relays the mutable approval axis on a set_permission (issue #359)", () => {
    const selections: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onSetPermission: (selection) => selections.push(selection),
    });

    // valid approval rides through into requested.
    emit("set_permission", {
      version: "0",
      revision: 4,
      sandbox: "workspace-write",
      network_access: false,
      approval: "local",
    });
    // a malformed approval rejects the whole selection fail-closed (not relayed).
    emit("set_permission", {
      version: "0",
      revision: 5,
      sandbox: "workspace-write",
      network_access: false,
      approval: "bogus",
    });

    expect(selections).toEqual([
      {
        revision: 4,
        requested: {
          sandbox: "workspace-write",
          network_access: false,
          approval: "local",
        },
      },
    ]);
  });

  it("permission outcome を versioned session_lifecycle audit として送る", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    link.reportPermissionLifecycle({
      version: "0",
      kind: "permission_failed",
      at: "2026-09-06T00:00:00Z",
      details: {
        revision: 1,
        requested: { sandbox: "workspace-write", network_access: true },
        reason: "policy_mismatch",
        execution_id: "exec-1",
      },
    });

    expect(mock.lastPush).toEqual(expect.objectContaining({
      event: "session_lifecycle",
      payload: {
        version: "0",
        kind: "permission_failed",
        at: "2026-09-06T00:00:00Z",
        details: {
          revision: 1,
          requested: { sandbox: "workspace-write", network_access: true },
          reason: "policy_mismatch",
          execution_id: "exec-1",
        },
      },
    }));
  });
});

// issue #187 段階3 / issue #209 D22: display_name_sync carries the
// authoritative display name and revision on every join and on a live
// rename. The value and revision narrows below are the only guard in front
// of onRenameDisplayName.
describe("ServerLink — display_name_sync (issue #187 段階3, issue #209 D22)", () => {
  beforeEach(() => mock.handlers.clear());

  it("display_name_sync は display_name/revision を onRenameDisplayName へ渡す", () => {
    const seen: Array<[string, number]> = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onRenameDisplayName: (name, revision) => seen.push([name, revision]),
    });
    emit("display_name_sync", { display_name: "Renamed", revision: 1 });
    expect(seen).toEqual([["Renamed", 1]]);
  });

  it("非文字列 display_name / 非数値 revision / 誤フィールドは無視する", () => {
    const seen: Array<[string, number]> = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onRenameDisplayName: (name, revision) => seen.push([name, revision]),
    });
    emit("display_name_sync", { display_name: 42, revision: 1 });
    emit("display_name_sync", { display_name: "x", revision: "1" });
    emit("display_name_sync", { display_name: "x", revision: 1.5 });
    emit("display_name_sync", { value: "x", revision: 1 });
    // `name`, the key of the retired persona_sync event, is a wrong field.
    emit("display_name_sync", { name: "x", revision: 1 });
    expect(seen).toEqual([]);
  });

  // issue #187 段階3 ふじ MF-4 レビュー指摘: name は plain string
  // チェックだけで、server と同じ trim/grapheme/制御文字 contract を
  // 検証していなかった。`validDisplayNameOrNull` (users projection と
  // 同じ関数) を再利用する形に直した。
  it("空文字 / 64 grapheme 超 / 制御文字混入の display_name は無視する", () => {
    const seen: Array<[string, number]> = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onRenameDisplayName: (name, revision) => seen.push([name, revision]),
    });
    emit("display_name_sync", { display_name: "", revision: 1 });
    emit("display_name_sync", { display_name: "   ", revision: 2 });
    emit("display_name_sync", { display_name: "a".repeat(65), revision: 3 });
    emit("display_name_sync", {
      display_name: `bad${String.fromCharCode(0x01)}name`,
      revision: 4,
    });
    expect(seen).toEqual([]);
  });

  // grapheme cluster での数え方が server (String.length/1) と一致する
  // ことを、users projection の narrow と同じ境界値で再確認する。
  it("結合文字/ZWJ絵文字で server の 64 grapheme 境界ちょうどの display_name は通す", () => {
    const seen: Array<[string, number]> = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onRenameDisplayName: (name, revision) => seen.push([name, revision]),
    });
    const boundaryName = "👨‍👩‍👧‍👦".repeat(64);
    emit("display_name_sync", { display_name: boundaryName, revision: 1 });
    expect(seen).toEqual([[boundaryName, 1]]);
  });

  // AgentDirectory.rename/2 は revision を 0 始まりで単調 +1 しか発行
  // しない — 負値は producer の domain 外という意味で定義上 malformed
  // であり、drop する理由はそれだけ (guard poisoning 対策ではない:
  // host.renamePersona の `revision <= #personaRevision` guard は
  // baseline 0 から出発するため、そもそも負値が植わることはない)。
  it("負の revision は無視する", () => {
    const seen: Array<[string, number]> = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onRenameDisplayName: (name, revision) => seen.push([name, revision]),
    });
    emit("display_name_sync", { display_name: "x", revision: -1 });
    expect(seen).toEqual([]);
  });

  // ADR-0015 warn-then-accept (issue #187 段階3, ふじ MF-1 レビュー
  // 指摘): 一致時は無警告、欠落/不一致時は警告しつつ display_name/revision
  // が valid なら受理継続する — rename 自体を version でブロックしない。
  it("version が一致 (\"0\") なら警告しない", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const seen: Array<[string, number]> = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onRenameDisplayName: (name, revision) => seen.push([name, revision]),
    });
    emit("display_name_sync", { version: "0", display_name: "Renamed", revision: 1 });
    expect(seen).toEqual([["Renamed", 1]]);
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  it("version が欠落/不一致でも警告した上で display_name/revision が valid なら受理継続する", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const seen: Array<[string, number]> = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onRenameDisplayName: (name, revision) => seen.push([name, revision]),
    });
    emit("display_name_sync", { display_name: "Missing version", revision: 1 });
    emit("display_name_sync", { version: "1", display_name: "Mismatched version", revision: 2 });
    expect(seen).toEqual([
      ["Missing version", 1],
      ["Mismatched version", 2],
    ]);
    expect(stderr).toHaveBeenCalledTimes(2);
    expect(stderr.mock.calls[0]![0]).toContain("display_name_sync");
    expect(stderr.mock.calls[0]![0]).toContain("(absent)");
    expect(stderr.mock.calls[1]![0]).toContain("display_name_sync");
    expect(stderr.mock.calls[1]![0]).toContain('"1"');
    stderr.mockRestore();
  });

  it("does not listen for the retired persona_sync event", () => {
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onRenameDisplayName: () => {},
    });
    expect(mock.handlers.get("persona_sync") ?? []).toHaveLength(0);
  });
});

describe("ServerLink — refresh_models 制御 (ADR-0037 F6, ADR-0039 F9 v2)", () => {
  beforeEach(() => mock.handlers.clear());

  it("passes the request_id of refresh_models to onRefreshModels", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onRefreshModels: (payload) => seen.push(payload),
    });
    emit("refresh_models", { request_id: "r1" });
    expect(seen).toEqual([{ request_id: "r1" }]);
  });

  it("ignores extra keys and still passes the request_id", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onRefreshModels: (payload) => seen.push(payload),
    });
    // Forward-compat: additional fields must not suppress the trigger.
    emit("refresh_models", { request_id: "r2", extra: "ignored", nested: { a: 1 } });
    expect(seen).toEqual([{ request_id: "r2" }]);
  });

  it("drops a refresh_models without a string request_id", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onRefreshModels: (payload) => seen.push(payload),
    });
    emit("refresh_models", {});
    emit("refresh_models", { extra: "ignored" });
    emit("refresh_models", { request_id: 1 });
    emit("refresh_models", { request_id: null });
    expect(seen).toEqual([]);
  });
});

describe("ServerLink — inter_agent_message inbound (protocol-inter-agent, phase-8)", () => {
  beforeEach(() => mock.handlers.clear());

  it("type=inter_agent_message の envelope を onInterAgentMessage に渡す", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onInterAgentMessage: (env) => seen.push(env),
    });
    const env = {
      type: "inter_agent_message",
      agent_id: "peer.agent",
      payload: { to: "a.agent", body: "hi" },
    };
    emit("envelope", env);
    expect(seen).toEqual([env]);
  });

  it("type 違いの envelope は無視する (state_change など)", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onInterAgentMessage: (env) => seen.push(env),
    });
    emit("envelope", { type: "state_change", agent_id: "a.agent" });
    emit("envelope", "not a map");
    expect(seen).toEqual([]);
  });
});

// phase-28 C2 / CR-MF1. The refusal reason reaches an operator log AND a
// turn injected into the model, so it must be a value from the closed
// vocabulary or nothing at all — never server-supplied free text.
describe("ServerLink — requestSessionReset (phase-28 C2)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
  });

  function push(): { link: ServerLink; pending: Promise<{ requestId: string }> } {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
    });
    const pending = link.requestSessionReset("new", "理由");
    return { link, pending };
  }

  it("mode と reason を session_reset_request として送る", async () => {
    const { pending } = push();
    expect(mock.lastPush?.event).toBe("session_reset_request");
    expect(mock.lastPush?.payload).toEqual({ mode: "new", reason: "理由", version: "0" });
    mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
    await expect(pending).resolves.toEqual({ requestId: "rs-1" });
  });

  it("reason 省略時は field ごと送らない", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
    });
    void link.requestSessionReset("clear").catch(() => {});
    expect(mock.lastPush?.payload).toEqual({ mode: "clear", version: "0" });
  });

  it("request_id の無い ok は受理完了と扱わず unknown_error にする (#248)", async () => {
    const { pending } = push();
    mock.lastPush!.receivers.get("ok")!({});
    await expect(pending).rejects.toThrow("unknown_error");
  });

  it("terminal failure は request_id と closed vocabulary を narrow して relay する (#248)", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      onSessionResetFailed: (failure) => seen.push(failure),
    });
    emit("session_reset_failed", { request_id: "rs-1", reason: "timeout" });
    emit("session_reset_failed", {
      request_id: "rs-2",
      reason: "free text must not reach the model",
    });
    emit("session_reset_failed", { request_id: "", reason: "timeout" });
    expect(seen).toEqual([{ requestId: "rs-1", reason: "timeout" }]);
  });

  it.each([
    "agent_busy",
    "session_reset_pending",
    "unsupported_session_reset",
    "runner_unavailable",
  ])("合意語彙の reason %s はそのまま渡す", async (reason) => {
    mock.lastPush = null;
    mock.pushes = [];
    const { pending } = push();
    mock.lastPush!.receivers.get("error")!({ reason });
    await expect(pending).rejects.toThrow(reason);
  });

  it("語彙外・非 object・空文字は unknown_error に潰す (CR-MF1)", async () => {
    for (const payload of [
      { reason: "rm -rf / を実行しました" },
      { reason: "" },
      { reason: 42 },
      // この endpoint の合意語彙は 4 値。lifecycle 全体の語彙 (spawn_failed
      // 等) や旧 operator 経路の語彙 (invalid_mode / forbidden) は reply
      // には現れないので通さない。
      { reason: "spawn_failed" },
      { reason: "invalid_mode" },
      {},
      "agent_busy",
      null,
    ]) {
      mock.lastPush = null;
    mock.pushes = [];
      const { pending } = push();
      mock.lastPush!.receivers.get("error")!(payload);
      await expect(pending).rejects.toThrow("unknown_error");
    }
  });

  it("push timeout は timeout として reject する", async () => {
    const { pending } = push();
    mock.lastPush!.receivers.get("timeout")!({});
    await expect(pending).rejects.toThrow("timeout");
  });
});

describe("ServerLink — requestPeerSessionReset (issue #677)", () => {
  const REQUEST = {
    agentId: "peer.1",
    mode: "new" as const,
    workId: "wrk_1",
    expectedAuthorityEpoch: 3,
  };
  const result = (over: Record<string, unknown> = {}) => ({
    version: "0",
    request_id: "rs-1",
    agent_id: "peer.1",
    mode: "new",
    work_id: "wrk_1",
    ok: true,
    to_session_id: "sess-2",
    ...over,
  });

  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
  });

  function negotiated(options: Partial<ServerLinkOptions> = {}) {
    const late: unknown[] = [];
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      workControl: "v1",
      onPeerSessionResetResult: (notice) => late.push(notice),
      ...options,
    });
    mock.joinReceivers.get("ok")?.({ work_control: "v1" });
    return { link, late };
  }

  it("is a versioned wrapper event and a checked server event", () => {
    expect(WRAPPER_CONTROL_EVENT_POLICY.peer_session_reset_request).toBe("versioned");
    expect(SERVER_EVENT_VERSION_POLICY.peer_session_reset_result).toBe("checked");
  });

  it("rejects work_control_unavailable without pushing when work control was not negotiated", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    await expect(link.requestPeerSessionReset(REQUEST, { wait: true }))
      .rejects.toThrow("work_control_unavailable");
    expect(mock.pushes).toEqual([]);
  });

  it("sends the grant and omits an absent reason", () => {
    const { link } = negotiated();
    void link.requestPeerSessionReset(REQUEST, { wait: false }).catch(() => {});
    expect(mock.lastPush?.event).toBe("peer_session_reset_request");
    expect(mock.lastPush?.payload).toStrictEqual({
      agent_id: "peer.1",
      mode: "new",
      work_id: "wrk_1",
      expected_authority_epoch: 3,
      version: "0",
    });
    void link.requestPeerSessionReset({ ...REQUEST, reason: "fresh start" }, { wait: false })
      .catch(() => {});
    expect(mock.lastPush?.payload).toMatchObject({ reason: "fresh start" });
  });

  it("wait=false settles accepted at once and hands the later result to the adapter", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: false });
    mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
    await expect(pending).resolves.toEqual({ outcome: "accepted", requestId: "rs-1" });
    expect(late).toEqual([]);
    emit("peer_session_reset_result", result());
    expect(late).toEqual([{
      requestId: "rs-1", agentId: "peer.1", mode: "new", workId: "wrk_1",
      ok: true, toSessionId: "sess-2",
    }]);
  });

  it("wait=true settles with the terminal result and does not also hand it to the adapter", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
    emit("peer_session_reset_result", result());
    await expect(pending).resolves.toEqual({
      outcome: "completed", requestId: "rs-1", toSessionId: "sess-2",
    });
    expect(late).toEqual([]);
  });

  it("wait=true reports failed with a closed reason, collapsing an unknown one", async () => {
    for (const [sent, expected] of [
      ["spawn_failed", "spawn_failed"],
      ["free text must not reach the model", "unknown_error"],
      [undefined, "unknown_error"],
    ] as const) {
      const { link } = negotiated();
      const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
      mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
      emit("peer_session_reset_result", result({ ok: false, reason: sent, to_session_id: undefined }));
      await expect(pending).resolves.toEqual({
        outcome: "failed", requestId: "rs-1", reason: expected,
      });
      mock.handlers.clear();
    }
  });

  it("a null to_session_id (lazy Codex thread) completes with null", async () => {
    const { link } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
    emit("peer_session_reset_result", result({ to_session_id: null }));
    await expect(pending).resolves.toEqual({
      outcome: "completed", requestId: "rs-1", toSessionId: null,
    });
  });

  it("a result that overtakes the reply is not lost (wait=true)", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    emit("peer_session_reset_result", result());
    mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
    await expect(pending).resolves.toEqual({
      outcome: "completed", requestId: "rs-1", toSessionId: "sess-2",
    });
    expect(late).toEqual([]);
  });

  it("a result that overtakes the reply is handed to the adapter (wait=false)", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: false });
    emit("peer_session_reset_result", result({ ok: false, reason: "timeout", to_session_id: undefined }));
    expect(late).toEqual([]);
    mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
    await expect(pending).resolves.toEqual({ outcome: "accepted", requestId: "rs-1" });
    expect(late).toMatchObject([{ requestId: "rs-1", ok: false, reason: "timeout" }]);
  });

  describe("the 70 s wait", () => {
    it("gives up with outcome timeout at 70 s, not before, and a later result reaches the adapter", async () => {
      vi.useFakeTimers();
      try {
        const { link, late } = negotiated();
        let settled: unknown = null;
        void link.requestPeerSessionReset(REQUEST, { wait: true }).then((r) => { settled = r; });
        mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
        await vi.advanceTimersByTimeAsync(69_999);
        expect(settled).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toEqual({ outcome: "timeout", requestId: "rs-1" });
        emit("peer_session_reset_result", result());
        expect(late).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a result inside the window cancels the timer", async () => {
      vi.useFakeTimers();
      try {
        const { link, late } = negotiated();
        const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
        mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
        emit("peer_session_reset_result", result());
        await expect(pending).resolves.toMatchObject({ outcome: "completed" });
        expect(vi.getTimerCount()).toBe(0);
        expect(late).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.each([
    "reset_not_authorized",
    "work_control_unavailable",
    "unknown_agent",
    "unsupported_session_reset",
    "agent_in_conversation",
    "agent_busy",
    "session_reset_pending",
    "runner_unavailable",
    "room_mismatch",
    "rooms_unavailable",
  ])("passes the closed reply reason %s through", async (reason) => {
    const { link } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    mock.lastPush!.receivers.get("error")!({ reason });
    await expect(pending).rejects.toThrow(reason);
  });

  it("collapses a reason outside the closed vocabulary to unknown_error", async () => {
    for (const payload of [
      { reason: "rm -rf / was executed" },
      { reason: "" },
      { reason: "invalid_mode" },
      { reason: "spawn_failed" },
      {},
      "agent_busy",
      null,
    ]) {
      const { link } = negotiated();
      const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
      mock.lastPush!.receivers.get("error")!(payload);
      await expect(pending).rejects.toThrow("unknown_error");
    }
  });

  it("an ok reply without a request_id is not an acceptance", async () => {
    const { link } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    mock.lastPush!.receivers.get("ok")!({});
    await expect(pending).rejects.toThrow("unknown_error");
  });

  it("a reply timeout rejects as timeout and a result arriving afterwards reaches the adapter", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    mock.lastPush!.receivers.get("timeout")!({});
    await expect(pending).rejects.toThrow("timeout");
    emit("peer_session_reset_result", result());
    expect(late).toHaveLength(1);
  });

  it("a result held while the reply was pending is flushed to the adapter when the reply is an error", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    emit("peer_session_reset_result", result());
    expect(late).toEqual([]);
    mock.lastPush!.receivers.get("timeout")!({});
    await expect(pending).rejects.toThrow("timeout");
    expect(late).toHaveLength(1);
  });

  it("flushes a held result to the adapter when the reply is an error", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    emit("peer_session_reset_result", result());
    mock.lastPush!.receivers.get("error")!({ reason: "agent_busy" });
    await expect(pending).rejects.toThrow("agent_busy");
    expect(late).toHaveLength(1);
  });

  it("flushes a held result to the adapter when the ok reply carries no request_id", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: true });
    emit("peer_session_reset_result", result({ request_id: "rs-9" }));
    mock.lastPush!.receivers.get("ok")!({});
    await expect(pending).rejects.toThrow("unknown_error");
    expect(late).toMatchObject([{ requestId: "rs-9" }]);
  });

  it("hands a held result nobody claims to the adapter once the reply settled", async () => {
    const { link, late } = negotiated();
    const pending = link.requestPeerSessionReset(REQUEST, { wait: false });
    emit("peer_session_reset_result", result({ request_id: "rs-other" }));
    expect(late).toEqual([]);
    mock.lastPush!.receivers.get("ok")!({ request_id: "rs-1" });
    await expect(pending).resolves.toEqual({ outcome: "accepted", requestId: "rs-1" });
    expect(late).toMatchObject([{ requestId: "rs-other" }]);
  });

  it("keeps a held result while another request is still awaiting its reply", async () => {
    const { link, late } = negotiated();
    const first = link.requestPeerSessionReset(REQUEST, { wait: true });
    const firstPush = mock.lastPush!;
    const second = link.requestPeerSessionReset({ ...REQUEST, workId: "wrk_2" }, { wait: true });
    const secondPush = mock.lastPush!;
    emit("peer_session_reset_result", result({ request_id: "rs-2", work_id: "wrk_2" }));
    firstPush.receivers.get("error")!({ reason: "agent_busy" });
    await expect(first).rejects.toThrow("agent_busy");
    expect(late).toEqual([]);
    secondPush.receivers.get("ok")!({ request_id: "rs-2" });
    await expect(second).resolves.toMatchObject({ outcome: "completed", requestId: "rs-2" });
    expect(late).toEqual([]);
  });

  it("bounds the results held while a reply is pending", async () => {
    const { link, late } = negotiated();
    void link.requestPeerSessionReset(REQUEST, { wait: true }).catch(() => {});
    for (let i = 0; i < 17; i += 1) {
      emit("peer_session_reset_result", result({ request_id: `rs-${i}` }));
    }
    expect(late).toMatchObject([{ requestId: "rs-0" }]);
  });

  it("ignores a result that is not well formed", () => {
    const { late } = negotiated();
    for (const bad of [
      null,
      "text",
      result({ version: "1" }),
      result({ version: undefined }),
      result({ request_id: "" }),
      result({ request_id: 7 }),
      result({ mode: "reset" }),
      result({ agent_id: "a".repeat(257) }),
      result({ work_id: "w".repeat(129) }),
      result({ work_id: "" }),
      result({ ok: "true" }),
      result({ to_session_id: 7 }),
    ]) {
      emit("peer_session_reset_result", bad);
    }
    expect(late).toEqual([]);
  });

  it("an unclaimed well-formed result reaches the adapter", () => {
    const { late } = negotiated();
    emit("peer_session_reset_result", result({ request_id: "rs-other" }));
    expect(late).toMatchObject([{ requestId: "rs-other", ok: true }]);
  });
});

describe("ServerLink — requestDirectory (protocol-inter-agent companion)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
  });

  it("projects the durable uncertainty summary without inventing a delivery outcome", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({ agents: [{ agent_id: "peer.1", persona: {}, state: "idle",
      inter_agent_delivery: { issued_seq: 3, acked_seq: 3, lost_count: 0, uncertain_count: 2,
        last_uncertain: { at: "2026-10-01T00:00:00Z", incarnation: "inc", generation: "gen",
          delivery_seq: 3, reason: "turn_steer_timeout" } } }], users: [] });
    expect((await pending).agents[0]?.inter_agent_delivery).toMatchObject({
      acked_seq: 3, lost_count: 0, uncertain_count: 2,
      last_uncertain: { delivery_seq: 3, reason: "turn_steer_timeout" },
    });
  });

  it("directory_request の reply から agents 配列を返す", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();

    expect(mock.lastPush?.event).toBe("directory_request");
    // Shared verbatim with directory_leaf_projection_test.exs (issue #1440).
    expect(mock.lastPush?.payload).toEqual({ version: "0", include_self: true });

    mock.lastPush!.receivers.get("ok")!({
      agents: [
        {
          agent_id: "peer.1",
          persona: { id: "ao", name: "あお", sprite_set: "ao" },
          state: "idle",
          engine: "codex",
          model: "gpt-5.6-sol",
          effort: "high",
        },
        // optional field の型違いはentryごと落とさずfieldだけ省く
        {
          agent_id: "peer.2",
          persona: { id: "fuji", name: "藤", sprite_set: "fuji" },
          state: "thinking",
          engine: 1,
          model: "",
          effort: ["high"],
        },
        // 不正 entry (agent_id 欠落) は filter で落とす
        { persona: {}, state: "thinking" },
      ],
    });

    const { agents, users } = await pending;
    expect(agents).toEqual([
      {
        agent_id: "peer.1",
        persona: { id: "ao", name: "あお", sprite_set: "ao" },
        state: "idle",
        engine: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
      },
      {
        agent_id: "peer.2",
        persona: { id: "fuji", name: "藤", sprite_set: "fuji" },
        state: "thinking",
      },
    ]);
    // users キー無しの reply は旧 server 相当 — 空配列に narrow する
    // (issue #187 段階2 D8 back-compat)。
    expect(users).toEqual([]);
  });

  /** Drives one entry through the narrow and returns what survived. */
  async function narrowOne(
    entry: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
    });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({
      agents: [
        { agent_id: "peer.1", persona: {}, state: "idle", ...entry },
      ],
    });
    const {
      agents: [narrowed],
    } = await pending;
    return narrowed as unknown as Record<string, unknown>;
  }

  it.each([
    [{ id: "lobby", name: null }, { id: "lobby", name: null }],
    [{ id: "r1", name: " Blue " }, { id: "r1", name: "Blue" }],
  ])("room を narrow して残す (issue #537): %j", async (room, expected) => {
    expect((await narrowOne({ room })).room).toEqual(expected);
  });

  it.each(["new", "resumed"])("retains session origin %s", async origin => {
    expect((await narrowOne({ session_origin: origin })).session_origin).toBe(origin);
  });

  it.each([undefined, null, "unknown", 0])("omits invalid session origin %j", async origin => {
    expect(await narrowOne({ session_origin: origin })).not.toHaveProperty("session_origin");
  });

  it.each([
    null, "lobby", {}, { id: "", name: null }, { id: 7, name: "Blue" }, { id: "r1" },
    { id: "r1", name: "" }, { id: "r1", name: "bad\nname" }, { id: "r1", name: 3 },
  ])("不正な room は lobby で補わず field ごと落とす: %j", async room => {
    expect(await narrowOne({ room })).not.toHaveProperty("room");
  });

  it("状況判断メタデータ 6 field を素通しする (#150)", async () => {
    const narrowed = await narrowOne({
      context: { used_tokens: 1200, max_tokens: 200000, used_percentage: 0.6 },
      session_started_at: "2026-07-28T01:12:44Z",
      turns: 17,
      last_activity_at: "2026-07-28T03:41:09Z",
      conversation: { active: true, peers: ["peer.2"] },
      rate_limits: {
        five_hour: { status: "allowed", utilization: 0.42, resets_at: 1785200000 },
      },
    });

    expect(narrowed).toEqual({
      agent_id: "peer.1",
      persona: {},
      state: "idle",
      context: { used_tokens: 1200, max_tokens: 200000, used_percentage: 0.6 },
      session_started_at: "2026-07-28T01:12:44Z",
      turns: 17,
      last_activity_at: "2026-07-28T03:41:09Z",
      conversation: { active: true, peers: ["peer.2"] },
      rate_limits: {
        five_hour: { status: "allowed", utilization: 0.42, resets_at: 1785200000 },
      },
    });
  });

  it("未知の nested key は写さない", async () => {
    const narrowed = await narrowOne({
      context: {
        used_tokens: 1,
        max_tokens: 2,
        used_percentage: 3,
        cwd: "/secret",
      },
      rate_limits: { five_hour: { utilization: 0.1, quota_owner: "operator" } },
    });

    expect(narrowed.context).toEqual({
      used_tokens: 1,
      max_tokens: 2,
      used_percentage: 3,
    });
    expect(narrowed.rate_limits).toEqual({ five_hour: { utilization: 0.1 } });
  });

  it("malformed な top-level field だけを落とし sibling は残す", async () => {
    const narrowed = await narrowOne({
      // 3 数値が揃わない context は field ごと drop
      context: { used_tokens: 1, max_tokens: "many", used_percentage: 3 },
      conversation: { active: "yes", peers: [] },
      turns: -1,
      session_started_at: "",
      rate_limits: { seven_day: { utilization: 0.71 } },
    });

    expect(narrowed).toEqual({
      agent_id: "peer.1",
      persona: {},
      state: "idle",
      rate_limits: { seven_day: { utilization: 0.71 } },
    });
  });

  it("status が 64 bytes を超える window は drop する", async () => {
    const narrowed = await narrowOne({
      rate_limits: {
        five_hour: { status: "あ".repeat(22), utilization: 0.1 },
        seven_day: { status: "allowed" },
      },
    });

    // 22 全角文字 = 66 bytes > 64。値側 bound を超えた window ごと落とす。
    expect(narrowed.rate_limits).toEqual({ seven_day: { status: "allowed" } });
  });

  it("present な値が 1 つでも不正なら window ごと drop する", async () => {
    // utilization だけを落として resets_at を残すと、不完全な窓が完全な窓の
    // ように読める。plan D4 の「逸脱時は当該 window を drop」に従う。
    const narrowed = await narrowOne({
      rate_limits: {
        five_hour: { utilization: "high", resets_at: 1785200000 },
        seven_day: { resets_at: 1785600000 },
      },
    });

    expect(narrowed.rate_limits).toEqual({
      seven_day: { resets_at: 1785600000 },
    });
  });

  it("field を 1 つも持たない window は drop する", async () => {
    const narrowed = await narrowOne({
      rate_limits: { five_hour: {}, seven_day: { utilization: 0.71 } },
    });

    expect(narrowed.rate_limits).toEqual({ seven_day: { utilization: 0.71 } });
  });

  it("window key の charset / 長さ違反を drop する", async () => {
    const narrowed = await narrowOne({
      rate_limits: {
        "five hour": { utilization: 0.1 },
        [`w${"x".repeat(32)}`]: { utilization: 0.2 },
        five_hour: { utilization: 0.3 },
      },
    });

    expect(narrowed.rate_limits).toEqual({ five_hour: { utilization: 0.3 } });
  });

  it("array を object として受理しない (server の is_map と揃える)", async () => {
    // typeof [] === "object" なので素朴な判定では rate_limits: [{...}] が
    // key "0" の window として通る。Elixir 側は is_map/1 で落とすため、
    // 通してしまうと両側の受理集合がずれる。
    const narrowed = await narrowOne({
      context: [1, 2, 3],
      rate_limits: [{ utilization: 0.1 }],
      conversation: ["peer.2"],
    });

    expect(narrowed).toEqual({
      agent_id: "peer.1",
      persona: {},
      state: "idle",
    });
  });

  it("window 値が array の場合も drop する", async () => {
    const narrowed = await narrowOne({
      rate_limits: {
        five_hour: [{ utilization: 0.1 }],
        seven_day: { utilization: 0.71 },
      },
    });

    expect(narrowed.rate_limits).toEqual({ seven_day: { utilization: 0.71 } });
  });

  it("MAX_SAFE_INTEGER ちょうどは受理する (境界)", async () => {
    const narrowed = await narrowOne({
      context: {
        used_tokens: Number.MAX_SAFE_INTEGER,
        max_tokens: Number.MAX_SAFE_INTEGER,
        used_percentage: 1,
      },
      rate_limits: {
        five_hour: { utilization: -Number.MAX_SAFE_INTEGER },
      },
    });

    expect(narrowed.context).toEqual({
      used_tokens: Number.MAX_SAFE_INTEGER,
      max_tokens: Number.MAX_SAFE_INTEGER,
      used_percentage: 1,
    });
    expect(narrowed.rate_limits).toEqual({
      five_hour: { utilization: -Number.MAX_SAFE_INTEGER },
    });
  });

  it("finite でも 1e20 のような巨大値は drop する", async () => {
    // normative contract は「有限数」ではなく |x| <= 2^53-1。1e20 は
    // finite だが double の精度劣化域にあり、Elixir の任意精度整数と
    // 一致しないため drop する。
    const narrowed = await narrowOne({
      context: { used_tokens: 1e20, max_tokens: 200000, used_percentage: 1 },
      rate_limits: { five_hour: { resets_at: 1e20 } },
    });

    expect(narrowed.context).toBeUndefined();
    expect(narrowed.rate_limits).toBeUndefined();
  });

  it("safe integer 範囲を超える数値は drop する", async () => {
    // Number.isFinite だけでは 2^53 超を通すが、その値は既に精度を失って
    // おり、Elixir が受理した任意精度整数と一致しない。
    const narrowed = await narrowOne({
      context: {
        used_tokens: Number.MAX_SAFE_INTEGER + 2,
        max_tokens: 200000,
        used_percentage: 1,
      },
      rate_limits: {
        five_hour: { utilization: Number.MAX_SAFE_INTEGER + 2 },
        seven_day: { utilization: 0.71 },
      },
    });

    expect(narrowed.context).toBeUndefined();
    expect(narrowed.rate_limits).toEqual({ seven_day: { utilization: 0.71 } });
  });

  it("window 数超過は canonical 優先 + lexical で決定的に 8 件へ切る", async () => {
    const many: Record<string, unknown> = {};
    // 挿入順は canonical を最後にして、key 順に依存しないことを示す。
    for (const key of ["z9", "z8", "z7", "z6", "z5", "z4", "z3", "z2", "z1"]) {
      many[key] = { utilization: 0.1 };
    }
    many.seven_day = { utilization: 0.7 };
    many.five_hour = { utilization: 0.5 };

    const narrowed = await narrowOne({ rate_limits: many });

    expect(Object.keys(narrowed.rate_limits as object)).toEqual([
      "five_hour",
      "seven_day",
      "z1",
      "z2",
      "z3",
      "z4",
      "z5",
      "z6",
    ]);
  });

  it("大小文字混在の overflow は ASCII code-unit 順で切る", async () => {
    // localeCompare だと多くの locale で "a" < "Z" になり、binary sort の
    // server ("Z" < "a") と生存 window が食い違う。ASCII 順で固定する。
    const many: Record<string, unknown> = {};
    for (const key of ["a1", "a2", "a3", "Z1", "Z2", "Z3", "B1", "B2", "B3"]) {
      many[key] = { utilization: 0.1 };
    }

    const narrowed = await narrowOne({ rate_limits: many });

    // ASCII: 大文字 (0x42 'B', 0x5A 'Z') がすべて小文字 (0x61 'a') より前。
    expect(Object.keys(narrowed.rate_limits as object)).toEqual([
      "B1",
      "B2",
      "B3",
      "Z1",
      "Z2",
      "Z3",
      "a1",
      "a2",
    ]);
  });

  it("keeps Claude's scoped weekly windows within the cap (issue #1090)", async () => {
    // The longest scoped key: `seven_day_` plus a 22-character name, 32 bytes.
    const longest = "seven_day_abcdefghijklmnopqrstuv";
    const many: Record<string, unknown> = {};
    for (const key of ["z5", "z4", "z3", "z2", "z1", longest]) {
      many[key] = { utilization: 0.1 };
    }
    many.seven_day_fable = { utilization: 0.05, resets_at: 1797206400 };
    many.seven_day_opus = { utilization: 0.2 };
    many.seven_day = { utilization: 0.18, resets_at: 1797206400 };
    many.five_hour = { utilization: 0.5 };

    const narrowed = await narrowOne({ rate_limits: many });

    expect(new Set(Object.keys(narrowed.rate_limits as object))).toEqual(new Set([
      "five_hour",
      "seven_day",
      longest,
      "seven_day_fable",
      "seven_day_opus",
      "z1",
      "z2",
      "z3",
    ]));
    expect((narrowed.rate_limits as Record<string, unknown>).seven_day_fable)
      .toEqual({ utilization: 0.05, resets_at: 1797206400 });
  });

  it("agents/users が無い reply でも空配列で resolve する (旧 server 後方互換)", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({});
    expect(await pending).toEqual({ agents: [], users: [] });
  });

  it("error reply は reject する", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("error")!({ reason: "forbidden" });
    await expect(pending).rejects.toThrow(/directory_request failed/);
  });

  it("timeout は reject する", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("timeout")!(undefined);
    await expect(pending).rejects.toThrow(/directory_request timeout/);
  });

  it("keeps only valid nested wrapper build identities", async () => {
    const valid = await narrowOne({
      build: {
        revision: "0123456789abcdef0123456789abcdef01234567",
        dirty: false,
        version: "2026.9.123456",
        channel: "release",
      },
    });
    expect(valid.build).toEqual({
      revision: "0123456789abcdef0123456789abcdef01234567",
      dirty: false,
      version: "2026.9.123456",
      channel: "release",
    });

    const unknown = await narrowOne({
      build: { revision: "unknown", dirty: false, version: "unknown", channel: "dev" },
    });
    expect(unknown.build).toEqual({
      revision: "unknown", dirty: false, version: "unknown", channel: "dev",
    });

    for (const build of [
      { revision: "bad", dirty: false, version: "2026.9.0", channel: "dev" },
      { revision: "0123456789abcdef0123456789abcdef01234567", dirty: false, version: "bad", channel: "dev" },
      { revision: "unknown", dirty: false, version: "unknown", channel: "release" },
      { revision: "0123456789abcdef0123456789abcdef01234567", dirty: "false", version: "2026.9.0", channel: "dev" },
    ]) {
      const invalid = await narrowOne({ build });
      expect(invalid).not.toHaveProperty("build");
    }
  });

  // issue #259 W1 (S2 の本体): directory-only 形状の生 payload が narrow を
  // 通って agents に残ることを pin する。完了条件1の wrapper 側。
  it("directory-only 形状 (persona あり / directory_only: true / last_seen あり / engine 等なし) の payload が agents に残る", async () => {
    const narrowed = await narrowOne({
      persona: { id: "no-such-pack" },
      state: "disconnected",
      directory_only: true,
      last_seen: "2026-08-21T00:00:00Z",
    });

    expect(narrowed).toEqual({
      agent_id: "peer.1",
      persona: { id: "no-such-pack" },
      state: "disconnected",
      directory_only: true,
      last_seen: "2026-08-21T00:00:00Z",
    });
  });

  it("keeps only closed disconnect origin/reason pairs in directory entries", async () => {
    const valid = await narrowOne({
      state: "disconnected",
      disconnect: { origin: "agent_self", reason: "crash" },
    });
    expect(valid?.disconnect).toEqual({ origin: "agent_self", reason: "crash" });

    const invalid = await narrowOne({
      state: "disconnected",
      disconnect: { origin: "operator", reason: "crash" },
    });
    expect(invalid).not.toHaveProperty("disconnect");

    const live = await narrowOne({
      state: "idle",
      disconnect: { origin: "agent_self", reason: "crash" },
    });
    expect(live).not.toHaveProperty("disconnect");
  });

  // issue #259 W1 (S1 再発防止): persona キーが無い payload は narrow が
  // entry ごと落とす — この挙動が変わると directory-only entry は
  // wrapper に届かず、ログも残らず消える (S1 が言っていた defect そのもの)。
  it("persona キーが無い payload は entry ごと落ちる", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({
      agents: [
        { agent_id: "peer.gone", state: "disconnected", directory_only: true },
      ],
    });
    const { agents } = await pending;
    expect(agents).toEqual([]);
  });

  // issue #259 W2: narrow の閉じ方 — server は true のときだけ載せる規約
  // (F6-2 fail-closed) なので、それ以外の値は field だけ落として entry は
  // 残す。
  it("directory_only が false / 文字列 / 数値なら field が落ちる (entry は残る)", async () => {
    for (const value of [false, "true", 1]) {
      const narrowed = await narrowOne({ directory_only: value });
      expect(narrowed.directory_only).toBeUndefined();
      expect(narrowed.agent_id).toBe("peer.1");
    }
  });

  // issue #259 W3: last_seen も他の optional text field と同じ
  // nonEmptyText narrow — domain 外なら field だけ落として entry は残す。
  it("last_seen が domain 外なら field が落ちる (entry は残る)", async () => {
    for (const value of ["", 123, null]) {
      const narrowed = await narrowOne({ last_seen: value });
      expect(narrowed.last_seen).toBeUndefined();
      expect(narrowed.agent_id).toBe("peer.1");
    }
  });

  it("projects only a complete, valid delivery_modes value", async () => {
    const valid = await narrowOne({
      delivery_modes: { early: "none", yield: "none", stage_reports: true },
    });
    expect(valid.delivery_modes).toEqual({ early: "none", yield: "none", stage_reports: true });

    const malformed = await narrowOne({
      delivery_modes: { early: "unknown", yield: "none", stage_reports: true },
    });
    expect(malformed.delivery_modes).toBeUndefined();
    expect(malformed.agent_id).toBe("peer.1");
  });

  // Issue #1439: nested values are rebuilt from their documented leaves.
  const persona = { id: "ao", name: "あお", sprite_set: "ao" };
  const lastLoss = { at: "2026-12-07T00:00:00Z", first_seq: 2, last_seq: 3, count: 2, reason: "loss" };
  const lastUncertain = {
    at: "2026-12-07T00:00:00Z", incarnation: "inc", generation: "gen", delivery_seq: 3, reason: "turn_steer_timeout",
  };
  const ledger = { issued_seq: 3, acked_seq: 3, lost_count: 2, uncertain_count: 1 };

  it("persona keeps exactly the three string leaves", async () => {
    const narrowed = await narrowOne({ persona: { ...persona, personality: "secret" } });
    expect(narrowed.persona).toEqual(persona);
  });

  it("persona drops a leaf of the wrong type and keeps the others", async () => {
    const narrowed = await narrowOne({ persona: { ...persona, name: 1 } });
    expect(narrowed.persona).toEqual({ id: "ao", sprite_set: "ao" });
  });

  it("drops an entry whose persona is a JSON array", async () => {
    expect(await narrowOne({ persona: [] })).toBeUndefined();
  });

  it("rebuilds last_loss and last_uncertain without unknown members", async () => {
    const narrowed = await narrowOne({
      inter_agent_delivery: {
        ...ledger,
        last_loss: { ...lastLoss, extra: "x" },
        last_uncertain: { ...lastUncertain, extra: "x" },
      },
    });
    expect(narrowed.inter_agent_delivery).toEqual({ ...ledger, last_loss: lastLoss, last_uncertain: lastUncertain });
  });

  it("drops a malformed delivery child and keeps the ledger", async () => {
    const narrowed = await narrowOne({
      inter_agent_delivery: {
        ...ledger,
        last_loss: { ...lastLoss, count: "2" },
        last_uncertain: { ...lastUncertain, delivery_seq: 0 },
      },
    });
    expect(narrowed.inter_agent_delivery).toEqual(ledger);
  });

  it("rebuilds the delivery children on the whoami source too", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestInterAgentDeliveryStatus();
    mock.lastPush?.receivers.get("ok")?.({
      delivery: { ...ledger, last_loss: { ...lastLoss, extra: "x" }, last_uncertain: { ...lastUncertain, extra: "x" } },
    });
    await expect(pending).resolves.toEqual({ ...ledger, last_loss: lastLoss, last_uncertain: lastUncertain });
  });

  it("accepts only a literal child report flag on a live row", async () => {
    const flag = { has_running_subagents: true };
    expect((await narrowOne(flag)).has_running_subagents).toBe(true);

    for (const entry of [
      {},
      { ...flag, state: "disconnected" },
      { ...flag, directory_only: true },
      ...[false, null, 1, "true", [], {}].map((value) => ({
        has_running_subagents: value,
      })),
    ]) {
      expect(await narrowOne(entry)).not.toHaveProperty("has_running_subagents");
    }
  });

  it("accepts only a literal compaction marker on a live row", async () => {
    const flag = { compacting: true };
    expect((await narrowOne(flag)).compacting).toBe(true);

    for (const entry of [
      {},
      { ...flag, state: "disconnected" },
      { ...flag, directory_only: true },
      ...[false, null, 1, "true", [], {}].map((value) => ({
        compacting: value,
      })),
    ]) {
      expect(await narrowOne(entry)).not.toHaveProperty("compacting");
    }
  });

  describe("own row and effective permission (issue #1440)", () => {
    it("keeps the self mark only as a literal true on this wrapper's own id", async () => {
      expect((await narrowOne({ agent_id: "a.agent", self: true })).self).toBe(true);

      for (const entry of [
        { self: true },
        { agent_id: "a.agent", self: false },
        { agent_id: "a.agent", self: "true" },
        { agent_id: "a.agent", self: 1 },
      ]) {
        const narrowed = await narrowOne(entry);
        expect(narrowed).not.toHaveProperty("self");
        expect(narrowed.agent_id).toBe(entry.agent_id ?? "peer.1");
      }
    });

    it("keeps every value of both permission axes", async () => {
      for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
        for (const approval of ["untrusted", "on-request", "local", "on-failure", "never"]) {
          const permission = { sandbox, approval };
          expect((await narrowOne({ permission })).permission).toEqual(permission);
        }
      }
      expect((await narrowOne({ network_access: true })).network_access).toBe(true);
      expect((await narrowOne({ network_access: false })).network_access).toBe(false);
    });

    it("rebuilds permission without an unknown member", async () => {
      const permission = { sandbox: "workspace-write", approval: "never" };
      expect((await narrowOne({ permission: { ...permission, enforcement: "os", extra: "x" } })).permission)
        .toEqual(permission);
    });

    it.each([
      { sandbox: "bogus", approval: "never" }, { sandbox: "read-only", approval: "bogus" },
      { sandbox: "read-only" }, { approval: "never" }, {}, [], null, "workspace-write",
    ])("drops a malformed permission and keeps its sibling: %j", async permission => {
      const narrowed = await narrowOne({ permission, network_access: true });
      expect(narrowed).not.toHaveProperty("permission");
      expect(narrowed.network_access).toBe(true);
    });

    it.each(["true", 1, null, {}])("drops a malformed network_access and keeps its sibling: %j", async network_access => {
      const permission = { sandbox: "workspace-write", approval: "never" };
      const narrowed = await narrowOne({ permission, network_access });
      expect(narrowed).not.toHaveProperty("network_access");
      expect(narrowed.permission).toEqual(permission);
    });
  });

  describe("directory timestamps", () => {
    // Shared verbatim with server/test/kaoiro_server_web/channels/
    // directory_leaf_projection_test.exs ("directory timestamps"): the shape the
    // server emits. It is not a calendar check; the parser adds that.
    const emitted = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
    const valid = [
      "2026-12-07T05:05:58.123456Z",
      "2026-12-07T05:05:58Z",
      "2026-12-07T05:05:58.1Z",
      "2028-02-29T00:00:00Z",
      "0099-02-28T00:00:00Z",
      "0000-01-01T00:00:00Z",
      "0004-02-29T00:00:00Z",
    ];
    const invalid = [
      "2026-02-30T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "0100-02-29T00:00:00Z",
      "2026-13-07T00:00:00Z",
      "2026-12-07T24:00:00Z",
      "2026-12-07T23:60:00Z",
      "2026-12-07T23:59:60Z",
      "2026-12-07T05:05:58.1234567Z",
      "2026-12-07T05:05:58+09:00",
      "2026-12-07 05:05:58Z",
      "yesterday",
    ];
    const fields = ["session_started_at", "last_activity_at", "last_seen"] as const;

    it.each(fields)("%s keeps each emitted calendar-valid form", async (field) => {
      for (const value of valid) {
        expect(value).toMatch(emitted);
        expect((await narrowOne({ [field]: value }))[field]).toBe(value);
      }
    });

    it.each(fields)("%s omits any other value and keeps the entry", async (field) => {
      for (const value of invalid) {
        const narrowed = await narrowOne({ [field]: value });
        expect(narrowed[field]).toBeUndefined();
        expect(narrowed.agent_id).toBe("peer.1");
      }
    });
  });
});

describe("ServerLink — ADR-0015 stage 2 wrapper -> server stamps", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
    mock.joinReceivers.clear();
    mock.channelState = "joined";
    mock.onClose = null;
  });

  const versioned = () =>
    Object.entries(WRAPPER_CONTROL_EVENT_POLICY)
      .filter(([, policy]) => policy === "versioned")
      .map(([event]) => event)
      .sort();

  const replayEnvelope = (): Envelope => ({
    version: "0",
    agent_id: "a.agent",
    persona: { id: "ao", name: "あお", sprite_set: "ao" },
    display_name: "あお",
    ts: "2026-08-08T00:00:00Z",
    type: "inter_agent_message",
    state: "idle",
    payload: {
      to: "b.agent",
      conversation_id: "cid-1",
      turn_number: 1,
      kind: "inform",
      body: "hi",
      meta: { done: false, propose_next: "" },
    },
    ext: {},
  } as unknown as Envelope);

  const fire: Record<VersionedWrapperEvent, (link: ServerLink) => void> = {
    delivery_policy_applied: () => emit("delivery_policy", { version: "0", revision: 1, policy: "off" }),
    delivery_ack: (link) => link.acknowledgeInterAgentDelivery(1),
    disconnect_intent: (link) => void link.reportDisconnectIntent("stop"),
    delivery_status_request: (link) => void link.requestInterAgentDeliveryStatus(),
    yield_claim: (link) => void link.requestYieldClaim({
      incarnation: "inc-1", generation: "gen-1", yield_token: "yield-1",
      conversation_id: "cid-1", turn_number: 1, work_id: "wrk_1", authority_epoch: 1,
    }),
    delivery_stage: (link) => link.reportDeliveryStage({ incarnation: "inc-1", delivery_seq: 1, stage: "queued", at: "2026-09-28T00:00:00Z" }),
    work_op_result_request: (link) => void link.requestWorkOpResult({ operation_id: "op_1_abcdefghijklmnopqrstuv" }),
    work_status_request: (link) => void link.requestWorkStatus({ work_id: "wrk_1" }),
    delivery_resync: (link) => void link.requestInterAgentDeliveryResync({ request_id: "request", cutoff: 1, missing_ranges: [[1, 1]] }),
    history_reset: (link) => link.sendHistoryReset("r"),
    replay_ia: (link) => link.sendReplayIa("r", [{ ingress_stamp: [1, 1], envelope: replayEnvelope() }]),
    history_replay_complete: (link) => link.sendHistoryReplayComplete("r"),
    directory_request: (link) => void link.requestDirectory(),
    status_line_set: (link) => void link.setStatusLine("working"),
    status_line_get: (link) => void link.readStatusLine("b.agent"),
    conversation_list_request: (link) => void link.requestConversations(false),
    conversation_close_request: (link) =>
      void link.requestConversationClose("cid", new AbortController().signal),
    operator_question_ask: link => void link.requestOperatorQuestion("ask"),
    operator_question_withdraw: link => void link.requestOperatorQuestion("withdraw"),
    operator_question_revise: link => void link.requestOperatorQuestion("revise"),
    operator_question_read: link => void link.requestOperatorQuestion("read"),
    operator_question_claim: link => void link.requestOperatorQuestion("claim"),
    operator_question_accepted: link => void link.requestOperatorQuestion("accepted"),
    sheet_target: link => void link.requestStateSheet("sheet_target"),
    put_panel: link => void link.requestStateSheet("put_panel"),
    report_state: link => void link.requestStateSheet("report_state"),
    action_marker_raise: (link) => void link.raiseActionNeeded("request"),
    action_marker_withdraw: (link) =>
      void link.withdrawActionNeeded("0123456789012345678901"),
    session_reset_request: (link) => void link.requestSessionReset("new").catch(() => {}),
    peer_session_reset_request: (link) => void link.requestPeerSessionReset({
      agentId: "peer.1", mode: "new", workId: "wrk_1", expectedAuthorityEpoch: 1,
    }, { wait: false }).catch(() => {}),
    session_lifecycle: (link) =>
      link.reportSessionLifecycle(
        "threshold_notice",
        undefined,
        "2026-08-31T00:00:00Z",
      ),
    wrapper_build_info: () => {},
  };

  it("T1-1: fire table covers every active versioned event", () => {
    expect(WRAPPER_CONTROL_EVENT_POLICY.yield_claim).toBe("versioned");
    expect(Object.keys(fire).sort()).toEqual(versioned());
  });

  it("T1-2: every active versioned event is actually sent", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      deliveryPolicy: new DeliveryPolicyController(),
      interAgentReplyBasis: "v1",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "tool_boundary", stage_reports: true },
      operatorQuestions: "v1", operatorQuestionExchanges: "v1", stateSheet: "v1", panels: "v1", workControl: "v1",
      buildInfo: { revision: "0123456789012345678901234567890123456789", dirty: false, version: "2026.9.0", channel: "dev" },
    });
    // delivery_ack(1) must name a sequence the ledger has seen issued.
    mock.joinReceivers.get("ok")?.({
      operator_questions: "v1", operator_question_exchanges: "v1", state_sheet: "v1", panels: "v1", delivery_policy: "v1", action_marker: "v1", status_line: "v1", conversation_tools: "v1",
      inter_agent_delivery_modes: "v1", work_control: "v1", inter_agent_delivery_incarnation: "inc-1",
      delivery: { issued_seq: 1, acked_seq: 0, pending_since: "T" },
    });
    for (const [event, trigger] of Object.entries(fire)) {
      trigger(link);
      if (["sheet_target", "report_state", "put_panel"].includes(event)) {
        mock.lastPush!.receivers.get("ok")?.({ version: "0" });
        await Promise.resolve();
      }
    }
    expect(mock.pushes.map((push) => push.event).sort()).toEqual(Object.keys(fire).sort());
  });

  it("T1-3: all active versioned payloads carry a flat version", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      deliveryPolicy: new DeliveryPolicyController(),
      interAgentReplyBasis: "v1",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "tool_boundary", stage_reports: true },
      operatorQuestions: "v1", operatorQuestionExchanges: "v1", stateSheet: "v1", panels: "v1", workControl: "v1",
      buildInfo: { revision: "0123456789012345678901234567890123456789", dirty: false, version: "2026.9.0", channel: "dev" },
    });
    // delivery_ack(1) must name a sequence the ledger has seen issued.
    mock.joinReceivers.get("ok")?.({
      operator_questions: "v1", operator_question_exchanges: "v1", state_sheet: "v1", panels: "v1", delivery_policy: "v1", action_marker: "v1", status_line: "v1", conversation_tools: "v1",
      inter_agent_delivery_modes: "v1", work_control: "v1", inter_agent_delivery_incarnation: "inc-1",
      delivery: { issued_seq: 1, acked_seq: 0, pending_since: "T" },
    });
    for (const [event, trigger] of Object.entries(fire)) {
      trigger(link);
      if (["sheet_target", "report_state", "put_panel"].includes(event)) {
        mock.lastPush!.receivers.get("ok")?.({ version: "0" });
        await Promise.resolve();
      }
    }
    for (const push of mock.pushes) expect(push.payload).toMatchObject({ version: "0" });
  });

  it("requires both sides of the question handshake", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    expect(mock.lastChannelParams).not.toHaveProperty("operator_questions");
    mock.joinReceivers.get("ok")?.({ operator_questions: "v1" });
    expect(await link.requestOperatorQuestion("claim")).toMatchObject({ ok: false });
    expect(mock.pushes).toEqual([]);
  });

  it.each([
    ["not declared", {}, { operator_questions: "v1", operator_question_exchanges: "v1" }],
    ["not echoed", { operatorQuestionExchanges: "v1" }, { operator_questions: "v1" }],
    ["echoed without questions", { operatorQuestionExchanges: "v1" }, { operator_question_exchanges: "v1" }],
    ["another version", { operatorQuestionExchanges: "v1" },
      { operator_questions: "v1", operator_question_exchanges: "v2" }],
  ] as const)("refuses a revision locally when exchanges are %s", async (_name, declared, reply) => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao", operatorQuestions: "v1", ...declared,
    });
    mock.joinReceivers.get("ok")?.(reply);
    expect(link.operatorQuestionExchangesAvailable()).toBe(false);
    expect(await link.requestOperatorQuestion("revise"))
      .toEqual({ ok: false, reason: "questions_unavailable" });
    expect(await link.requestOperatorQuestion("ask", { question_content: { order: true } }))
      .toEqual({ ok: false, reason: "questions_unavailable" });
    expect(mock.pushes).toEqual([]);
    link.close();
  });

  it("hands the final row of a lost revision on and drops the support with the join", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao", operatorQuestions: "v1", operatorQuestionExchanges: "v1",
    });
    expect(mock.lastChannelParams).toMatchObject({ operator_question_exchanges: "v1" });
    mock.joinReceivers.get("ok")?.({ operator_questions: "v1", operator_question_exchanges: "v1" });
    const lost = link.requestOperatorQuestion("revise");
    const error = { reason: "question_final", question: { id: "mine" } };
    mock.lastPush!.receivers.get("error")?.({ version: "0", ...error });
    expect(await lost).toEqual({ ok: false, ...error });
    const unknown = link.requestOperatorQuestion("revise");
    mock.lastPush!.receivers.get("timeout")?.({});
    expect(await unknown).toEqual({ ok: false, reason: "question_change_unconfirmed" });
    emit("phx_error", {});
    expect(link.operatorQuestionExchangesAvailable()).toBe(false);
    mock.joinReceivers.get("ok")?.({ operator_questions: "v1" });
    expect(link.operatorQuestionsAvailable()).toBe(true);
    expect(link.operatorQuestionExchangesAvailable()).toBe(false);
    link.close();
  });

  it.each(([[true, true, 2], [true, false, 1], [false, true, 0], [false, false, 0]] as const)
    .flatMap(c => (["ask", "revise"] as const).map(action => [...c, action] as const)))(
    "sends an order only if the first join (%s) and the present one (%s) support it, %i times by %s",
    async (first, present, sent, action) => {
      const link = new ServerLink("ws://x/wrapper", "a.agent", {
        personaId: "ao", operatorQuestions: "v1", operatorQuestionExchanges: "v1",
      });
      const join = (exchanges: boolean) => mock.joinReceivers.get("ok")?.({
        operator_questions: "v1", ...(exchanges ? { operator_question_exchanges: "v1" } : {}),
      });
      const events = () => mock.pushes.map(p => p.event)
        .filter(e => e.startsWith("operator_question_"));
      const send = async (by: "ask" | "revise", content: object) => {
        const reply = link.requestOperatorQuestion(by, { question_content: content });
        mock.lastPush?.receivers.get("timeout")?.({});
        await reply;
      };
      join(first);
      await send(action, { order: true });
      emit("phx_error", {});
      join(present);
      await send(action, { order: true });
      const expected = Array(sent).fill(`operator_question_${action}`);
      expect(events()).toEqual(expected);
      await send("ask", {});
      expect(events()).toEqual([...expected, "operator_question_ask"]);
      link.close();
    },
  );

  it("reports a timed-out question read as unavailable", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao", operatorQuestions: "v1",
    });
    mock.joinReceivers.get("ok")?.({ operator_questions: "v1" });
    const read = link.requestOperatorQuestion("read");
    mock.lastPush!.receivers.get("timeout")?.({});
    expect(await read).toEqual({ ok: false, reason: "questions_unavailable" });
    link.close();
  });

  it("never buffers a claim or delivers a reply from an older join", async () => {
    const waiting = vi.fn();
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao", operatorQuestions: "v1", onOperatorQuestionWaiting: waiting,
    });
    const join = () => mock.joinReceivers.get("ok")?.({ operator_questions: "v1" });
    const notice = () => emit("operator_question_waiting", { version: "0" });
    notice();
    join();
    notice();
    emit("operator_question_waiting", { version: "0", question: {} });
    emit("operator_question_waiting", { version: "1" });
    for (const handler of mock.handlers.get("operator_question_waiting")!) {
      Reflect.apply(handler, null, [{ version: "0" }, "push-ref", "old-join"]);
    }
    expect(waiting).toHaveBeenCalledTimes(1);
    const refused = { ok: false, reason: "questions_unavailable" };
    mock.channelState = "joining";
    expect(await link.requestOperatorQuestion("claim")).toEqual(refused);
    mock.channelState = "joined";
    mock.connected = false;
    expect(await link.requestOperatorQuestion("claim")).toEqual(refused);
    mock.connected = true;
    expect(mock.pushes).toEqual([]);
    const pending = link.requestOperatorQuestion("claim");
    expect(mock.lastTimeout).toBe(60_000);
    const old = mock.lastPush!;
    emit("phx_error", {});
    notice();
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(await link.requestOperatorQuestion("claim")).toEqual(refused);
    join();
    old.receivers.get("ok")?.({ version: "0", question: { id: "old" } });
    const uncertain = { ok: false, reason: "question_change_unconfirmed" };
    expect(await pending).toEqual(uncertain);
    const lost = link.requestOperatorQuestion("ask");
    mock.lastPush!.receivers.get("timeout")?.({});
    expect(await lost).toEqual(uncertain);
    for (const status of ["ok", "error"]) {
      const invalid = link.requestOperatorQuestion("withdraw");
      mock.lastPush!.receivers.get(status)?.({ version: "1", reason: "question_final" });
      expect(await invalid).toEqual(uncertain);
    }
    const final = link.requestOperatorQuestion("withdraw");
    const error = { reason: "question_final", question: { id: "mine" } };
    mock.lastPush!.receivers.get("error")?.({ version: "0", ...error });
    expect(await final).toEqual({ ok: false, ...error });
    const malformed = link.requestOperatorQuestion("withdraw");
    mock.lastPush!.receivers.get("error")?.({ version: "0", reason: "raw text" });
    expect(await malformed).toEqual(uncertain);
    const failed = link.requestOperatorQuestion("read");
    mock.lastPush!.receivers.get("error")?.({
      version: "0", reason: "question_final", question: {}, fields: [3],
    });
    expect(await failed).toEqual({ ok: false, reason: "question_final" });
    const read = link.requestOperatorQuestion("read");
    mock.lastPush!.receivers.get("error")?.({ version: "0", reason: "invalid_payload", fields: ["question_id"] });
    expect(await read).toMatchObject({ ok: false, fields: ["question_id"] });
    link.close();
    expect(await link.requestOperatorQuestion("claim")).toEqual(refused);
  });

  it.each([
    ["not declared", {}, { state_sheet: "v1" }],
    ["not echoed", { stateSheet: "v1" }, {}],
    ["another version", { stateSheet: "v1" }, { state_sheet: "v2" }],
  ] as const)("sends nothing to the state sheet when it is %s", async (_name, declared, reply) => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao", ...declared });
    if (!("stateSheet" in declared)) expect(mock.lastChannelParams).not.toHaveProperty("state_sheet");
    mock.joinReceivers.get("ok")?.(reply);
    expect(link.stateSheetAvailable()).toBe(false);
    for (const event of ["sheet_target", "report_state"] as const) {
      expect(await link.requestStateSheet(event)).toEqual({ ok: false, reason: "sheet_unavailable" });
    }
    expect(mock.pushes).toEqual([]);
    link.close();
  });

  it("accepts a state sheet reply only from its own join and never repeats a report", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao", stateSheet: "v1" });
    expect(mock.lastChannelParams).toMatchObject({ state_sheet: "v1" });
    const join = () => mock.joinReceivers.get("ok")?.({ state_sheet: "v1" });
    const refused = { ok: false, reason: "sheet_unavailable" };
    const uncertain = { ok: false, reason: "sheet_change_unconfirmed" };
    expect(await link.requestStateSheet("report_state")).toEqual(refused);
    join();
    mock.connected = false;
    expect(await link.requestStateSheet("report_state")).toEqual(refused);
    mock.connected = true;
    mock.channelState = "joining";
    expect(await link.requestStateSheet("report_state")).toEqual(refused);
    mock.channelState = "joined";
    expect(mock.pushes).toEqual([]);

    const payload = { target: "none:room:lobby", revision: 0, sheet_content: { reached: "x" } };
    const saved = link.requestStateSheet("report_state", payload);
    expect(mock.lastPush).toMatchObject({ event: "report_state", payload: { version: "0", ...payload } });
    const value = { version: "0", revision: 1 };
    mock.lastPush!.receivers.get("ok")?.(value);
    expect(await saved).toEqual({ ok: true, value });

    const read = link.requestStateSheet("sheet_target");
    const oldRead = mock.lastPush!;
    const report = link.requestStateSheet("report_state");
    expect(mock.lastPush).toBe(oldRead);
    emit("phx_error", {});
    expect(link.stateSheetAvailable()).toBe(false);
    join();
    expect(link.stateSheetAvailable()).toBe(true);
    oldRead.receivers.get("ok")?.({ version: "0", target: "old", revision: 0 });

    expect(await read).toEqual(refused);
    expect(await report).toEqual({ ok: false, reason: "sheet_not_saved" });

    const inFlight = link.requestStateSheet("report_state");
    const oldReport = mock.lastPush!;
    emit("phx_error", {});
    join();
    oldReport.receivers.get("ok")?.(value);
    expect(await inFlight).toEqual(uncertain);

    for (const [status, reply] of [
      ["timeout", {}], ["ok", { version: "1", revision: 1 }], ["ok", null],
      ["error", { version: "0", reason: "raw text" }], ["error", { reason: "sheet_full" }],
    ] as const) {
      const lost = link.requestStateSheet("report_state");
      mock.lastPush!.receivers.get(status)?.(reply);
      expect(await lost).toEqual(uncertain);
    }
    // The connection can be gone before its error or close event arrives.
    const late = link.requestStateSheet("report_state");
    mock.connected = false;
    mock.lastPush!.receivers.get("ok")?.(value);
    expect(await late).toEqual(uncertain);
    mock.connected = true;
    expect(mock.pushes.filter(p => p.event === "report_state")).toHaveLength(8);
    const pending = link.requestStateSheet("sheet_target");
    mock.lastPush!.receivers.get("timeout")?.({});
    expect(await pending).toEqual(refused);
    link.close();
    expect(await link.requestStateSheet("sheet_target")).toEqual(refused);
  });

  it("requires panels at first and current join and never upgrades a legacy link", async () => {
    for (const initial of [{ panels: "v1" }, { state_sheet: "v1", panels: "v2" }]) {
      const link = new ServerLink("ws://x/wrapper", "a.agent", {
        personaId: "ao", stateSheet: "v1", panels: "v1",
      });
      expect(mock.lastChannelParams).toMatchObject({ panels: "v1" });
      mock.joinReceivers.get("ok")?.(initial);
      mock.joinReceivers.get("ok")?.({ state_sheet: "v1", panels: "v1" });
      expect(link.panelsAvailable()).toBe(false);
      expect((await link.requestStateSheet("put_panel")).ok).toBe(false);
      expect((await link.requestStateSheet("sheet_target", { include_panel: true })).ok).toBe(false);
    }
    expect(mock.pushes).toHaveLength(0);
  });

  it("reads the matter only while the initial and the current join negotiated it", async () => {
    const offer = { state_sheet: "v1", sheet_matter: "v1" };
    const ask = { include_matter: true };
    const unavailable = { ok: false, reason: "matter_unavailable" };
    const connect = () => new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao", stateSheet: "v1", sheetMatter: "v1",
    });
    for (const initial of [{ state_sheet: "v1" }, { ...offer, sheet_matter: "v2" }]) {
      const link = connect();
      expect(mock.lastChannelParams).toMatchObject(offer);
      mock.joinReceivers.get("ok")?.(initial);
      expect(mock.lastChannelParams).not.toHaveProperty("sheet_matter");
      mock.joinReceivers.get("ok")?.(offer);
      expect(link.sheetMatterAvailable()).toBe(false);
      expect(await link.requestStateSheet("sheet_target", ask)).toEqual(unavailable);
    }
    expect(mock.pushes).toHaveLength(0);

    const link = connect();
    const join = mock.joinReceivers.get("ok")!;
    const read = async (payload: Record<string, unknown>) => {
      const reply = link.requestStateSheet("sheet_target", payload);
      mock.lastPush?.receivers.get("ok")?.({ version: "0" });
      return (await reply).ok;
    };
    join(offer);
    expect(await read(ask)).toBe(true);
    expect(mock.lastPush!.payload).toMatchObject(ask);
    join({ state_sheet: "v1" });
    expect(await link.requestStateSheet("sheet_target", ask)).toEqual(unavailable);
    expect(mock.pushes).toHaveLength(1);
    expect(await read({})).toBe(true);
    join(offer);
    expect(await read(ask)).toBe(true);
  });

  const v2Offer = { state_sheet: "v1", panels: "v1", panel_catalog: "v2" };
  const assignment = { panel_content: { blocks: [{ text: "x" }, { stages: [], rows: [] }] } };
  const unavailable = { ok: false, reason: "panel_unavailable" };

  function assignmentLink() {
    return new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao", stateSheet: "v1", panels: "v1", panelCatalog: "v2",
    });
  }

  it("requires both v1 capabilities and the exact catalog on the initial join", async () => {
    for (const initial of [
      { state_sheet: "v1", panels: "v1" }, { ...v2Offer, panel_catalog: "v3" },
      { ...v2Offer, state_sheet: null }, { ...v2Offer, panels: null },
    ]) {
      const link = assignmentLink();
      expect(mock.lastChannelParams).toMatchObject(v2Offer);
      mock.joinReceivers.get("ok")?.(initial);
      expect(link.assignmentsAvailable()).toBe(false);
      expect(mock.lastChannelParams).not.toHaveProperty("panel_catalog");
      mock.joinReceivers.get("ok")?.(v2Offer);
      expect(await link.requestStateSheet("put_panel", assignment)).toEqual(unavailable);
    }
    expect(mock.pushes).toHaveLength(0);
  });

  it("suspends assignment writes on downgrade and discards stale replies", async () => {
    const link = assignmentLink();
    const join = mock.joinReceivers.get("ok")!;
    join(v2Offer);
    const first = link.requestStateSheet("put_panel", assignment);
    const old = mock.lastPush!;
    const waiting = link.requestStateSheet("put_panel", assignment);
    join({ state_sheet: "v1", panels: "v1" });
    expect(await waiting).toEqual({ ok: false, reason: "sheet_not_saved" });
    expect(await link.requestStateSheet("put_panel", assignment)).toEqual(unavailable);
    const basic = link.requestStateSheet("put_panel", {
      panel_content: { blocks: [{ columns: [], rows: [] }, { stages: [] }] },
    });
    mock.lastPush!.receivers.get("ok")?.({ version: "0" });
    expect((await basic).ok).toBe(true);
    join(v2Offer);
    old.receivers.get("ok")?.({ version: "0" });
    expect(await first).toEqual({ ok: false, reason: "sheet_change_unconfirmed" });
    const again = link.requestStateSheet("put_panel", assignment);
    expect(mock.lastPush!.payload).toMatchObject(assignment);
    mock.lastPush!.receivers.get("ok")?.({ version: "0" });
    expect((await again).ok).toBe(true);
    expect(mock.pushes).toHaveLength(3);
  });

  it("checks the blocks again just before sending a queued panel", async () => {
    const { link } = joinedSheets();
    const read = link.requestStateSheet("sheet_target");
    const payload: Record<string, unknown> = { panel_content: { blocks: [{ text: "x" }] } };
    const waiting = link.requestStateSheet("put_panel", payload);
    Object.assign(payload, assignment);
    mock.lastPush!.receivers.get("ok")?.({ version: "0" });
    await read;
    expect(mock.pushes.map(p => p.event)).toEqual(["sheet_target"]);
    expect(await waiting).toEqual(unavailable);
  });

  function joinedSheets() {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao", stateSheet: "v1", panels: "v1",
    });
    const join = () => mock.joinReceivers.get("ok")?.({ state_sheet: "v1", panels: "v1" });
    join();
    return { link, join };
  }

  it("releases queued writes on disconnect before the active call ends", async () => {
    const { link } = joinedSheets();
    const read = link.requestStateSheet("sheet_target");
    const waiting = link.requestStateSheet("put_panel");
    emit("phx_error", {});
    expect(await Promise.race([waiting, Promise.resolve("pending")]))
      .toEqual({ ok: false, reason: "sheet_not_saved" });
    mock.lastPush!.receivers.get("timeout")?.({});
    await read;
    expect(mock.pushes.map(p => p.event)).toEqual(["sheet_target"]);
  });

  it("ignores a late timeout from an old join while draining the new queue", async () => {
    const { link, join } = joinedSheets();
    const read = link.requestStateSheet("sheet_target");
    const old = mock.lastPush!;
    emit("phx_error", {});
    join();
    const report = link.requestStateSheet("report_state");
    const panel = link.requestStateSheet("put_panel");
    const events = () => mock.pushes.map(p => p.event);
    expect(events()).toEqual(["sheet_target", "report_state"]);
    old.receivers.get("timeout")?.({});
    await read;
    expect(events()).toEqual(["sheet_target", "report_state"]);
    mock.lastPush!.receivers.get("ok")?.({ version: "0" });
    await report;
    expect(events()).toEqual(["sheet_target", "report_state", "put_panel"]);
    mock.lastPush!.receivers.get("ok")?.({ version: "0" });
    await panel;
  });

  it("starts the oldest waiter first and drops the rest on a new join alone", async () => {
    const { link, join } = joinedSheets();
    const read = link.requestStateSheet("sheet_target");
    const report = link.requestStateSheet("report_state");
    const panel = link.requestStateSheet("put_panel");
    mock.lastPush!.receivers.get("ok")?.({ version: "0" });
    await read;
    expect(mock.pushes.map(p => p.event)).toEqual(["sheet_target", "report_state"]);
    join();
    expect(await Promise.race([panel, Promise.resolve("pending")]))
      .toEqual({ ok: false, reason: "sheet_not_saved" });
    mock.lastPush!.receivers.get("timeout")?.({});
    await report;
    expect(mock.pushes).toHaveLength(2);
  });

  it("passes the expected block shape through to the agent", async () => {
    const { link } = joinedSheets();
    const put = link.requestStateSheet("put_panel");
    const error = { reason: "invalid_payload", field: "blocks[0]", expected: "{text}" };
    mock.lastPush!.receivers.get("error")?.({ version: "0", ...error });
    expect(await put).toEqual({ ok: false, ...error });
  });

  it("serializes sheets, skips aborted writes and caps waiting calls at four", async () => {
    const { link } = joinedSheets();
    const controller = new AbortController();
    const read = link.requestStateSheet("sheet_target", { include_panel: true });
    const aborted = link.requestStateSheet("put_panel", {}, controller.signal);
    const report = link.requestStateSheet("report_state");
    const panel = link.requestStateSheet("put_panel");
    const last = link.requestStateSheet("sheet_target");
    expect(await link.requestStateSheet("put_panel")).toEqual({ ok: false, reason: "sheet_busy" });
    expect(mock.pushes).toHaveLength(1);
    controller.abort();
    mock.lastPush!.receivers.get("timeout")?.({});
    await read;
    expect(await aborted).toEqual({ ok: false, reason: "sheet_not_saved" });
    expect(mock.lastPush!.event).toBe("report_state");
    mock.lastPush!.receivers.get("ok")?.({ version: "0" });
    await report;
    expect(mock.lastPush!.event).toBe("put_panel");
    mock.lastPush!.receivers.get("error")?.({
      version: "0", reason: "stale_revision", panel_revision: 8, extra: "drop",
    });
    expect(await panel).toEqual({ ok: false, reason: "stale_revision", panel_revision: 8 });
    mock.lastPush!.receivers.get("timeout")?.({});
    await last;
    expect(mock.pushes.map(p => p.event)).toEqual([
      "sheet_target", "report_state", "put_panel", "sheet_target",
    ]);
    mock.joinReceivers.get("ok")?.({ state_sheet: "v1" });
    expect(link.panelsAvailable()).toBe(false);
  });

  it("hands on only the known details of a state sheet refusal", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao", stateSheet: "v1" });
    mock.joinReceivers.get("ok")?.({ state_sheet: "v1" });
    const send = async (error: object) => {
      const reply = link.requestStateSheet("report_state");
      mock.lastPush!.receivers.get("error")?.({ version: "0", ...error });
      return await reply;
    };
    for (const error of [
      { reason: "too_large", field: "reached", actual: 769, limit: 768, unit: "bytes" },
      { reason: "stale_target", target: "none:room:lobby", revision: 0 },
      { reason: "stale_revision", target: "none:room:lobby", revision: 4 },
    ]) expect(await send(error)).toEqual({ ok: false, ...error });
    expect(await send({ reason: "sheet_full", field: 3, revision: "4", limit: 1.5, note: "x" }))
      .toStrictEqual({ ok: false, reason: "sheet_full" });
    link.close();
  });

  it("sends marker events only during a supported join, preserving own rows", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const id = "0123456789012345678901";
    const markers = [{ id, reason: "work", updated_at: "2026-12-02T00:00:00Z" }];
    const join = (reply: object) => mock.joinReceivers.get("ok")?.(reply);
    const beforeJoin = link.raiseActionNeeded("work");
    expect(mock.pushes).toEqual([]);
    expect(await beforeJoin).toMatchObject({ kind: "error" });
    join({ action_marker: "unknown" });
    const unknown = link.withdrawActionNeeded(id);
    expect(mock.pushes).toEqual([]);
    expect(await unknown).toMatchObject({ kind: "error" });
    join({ action_marker: "v1" });

    const raise = link.raiseActionNeeded("work");
    expect(mock.lastPush?.event).toBe("action_marker_raise");
    mock.lastPush?.receivers.get("ok")?.({ id, markers, updated_at: markers[0]?.updated_at });
    expect(await raise).toMatchObject({ kind: "ok", markers });
    const withdraw = link.withdrawActionNeeded(id);
    expect(mock.lastPush?.event).toBe("action_marker_withdraw");
    mock.lastPush?.receivers.get("error")?.({ reason: "marker_not_found", markers });
    expect(await withdraw).toEqual({ kind: "error", reason: "marker_not_found", markers });

    emit("phx_error", {});
    expect(await link.raiseActionNeeded("offline")).toMatchObject({ kind: "error" });
    join({});
    expect(await link.withdrawActionNeeded(id)).toMatchObject({ kind: "error" });
    expect(mock.pushes.map(({ event }) => event)).toEqual([
      "action_marker_raise", "action_marker_withdraw",
    ]);
  });

  describe("operator_input_modes negotiation", () => {
    const declared = { version: "v1", early: "steer" } as const;
    const open = (withDeclaration: boolean) => {
      const seen: boolean[] = [];
      const link = new ServerLink("ws://x/wrapper", "a.agent", {
        personaId: "ao",
        interAgentDeliveryModes: { version: "v1", early: "none", yield: "none", stage_reports: true },
        ...(withDeclaration ? { operatorInputModes: declared } : {}),
        onOperatorInputModes: supported => seen.push(supported),
      });
      return { link, seen };
    };

    it("declares at join and exposes the declaration only after the echo", () => {
      const { link, seen } = open(true);
      expect(mock.lastChannelParams).toMatchObject({ operator_input_modes: declared });
      expect(link.operatorInputModes()).toBeNull();
      mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", operator_input_modes: "v1" });
      expect(link.operatorInputModes()).toEqual(declared);
      expect(seen).toEqual([true]);
    });

    it("stays unavailable when an old server does not echo", () => {
      const { link, seen } = open(true);
      mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1" });
      expect(link.operatorInputModes()).toBeNull();
      expect(seen).toEqual([false]);
    });

    it("does not declare, and ignores a stray echo, without the option", () => {
      const { link } = open(false);
      expect(mock.lastChannelParams).not.toHaveProperty("operator_input_modes");
      mock.joinReceivers.get("ok")?.({ operator_input_modes: "v1" });
      expect(link.operatorInputModes()).toBeNull();
    });

    it("exposes permission-sync readiness synchronously across join and rejoin", () => {
      const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao", permissionSync: { engine: "codex" } });
      expect(link.permissionSyncPending()).toBe(true);
      mock.joinReceivers.get("ok")?.({ permission_sync: true });
      expect(link.permissionSyncPending()).toBe(true);
      emit("permission_sync", { version: "0", control: null, next: null });
      expect(link.permissionSyncPending()).toBe(false);
      mock.channelState = "joining";
      expect(link.permissionSyncPending()).toBe(true);
      mock.channelState = "joined";
      mock.onOpen?.();
      expect(link.permissionSyncPending()).toBe(true);
      mock.joinReceivers.get("ok")?.({ permission_sync: true });
      emit("permission_sync", { version: "0", control: null, next: null });
      expect(link.permissionSyncPending()).toBe(false);
      const unsynced = new ServerLink("ws://x/wrapper", "b.agent", { personaId: "ao" });
      expect(unsynced.permissionSyncPending()).toBe(false);
    });

    it("drops on disconnect and re-negotiates on the next join", () => {
      const { link, seen } = open(true);
      mock.joinReceivers.get("ok")?.({ operator_input_modes: "v1" });
      mock.onClose?.({ code: 1006 });
      expect(link.operatorInputModes()).toBeNull();
      mock.joinReceivers.get("ok")?.({});
      expect(link.operatorInputModes()).toBeNull();
      mock.joinReceivers.get("ok")?.({ operator_input_modes: "v1" });
      expect(link.operatorInputModes()).toEqual(declared);
      expect(seen).toEqual([true, false, true]);
    });
  });

  it("refuses yield_claim when tool-boundary yield was not negotiated", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "none", stage_reports: true },
    });
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1" });
    const claim = link.requestYieldClaim({
      incarnation: "inc-1", generation: "gen-1", yield_token: "yield-1",
      conversation_id: "cid-1", turn_number: 1, work_id: "wrk_1", authority_epoch: 1,
    });
    expect(mock.pushes.filter(push => push.event === "yield_claim")).toEqual([]);
    await expect(claim).rejects.toThrow("yield_claim_unavailable");
  });

  it("矛盾した release buildInfo は wrapper_build_info で unknown/dev に落とす", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      buildInfo: {
        revision: "unknown",
        dirty: true,
        version: "2026.9.0",
        channel: "release",
      },
    });
    mock.joinReceivers.get("ok")!({});
    const push = mock.pushes.find((entry) => entry.event === "wrapper_build_info");
    expect(push?.payload).toMatchObject({
      build_revision: "unknown",
      build_dirty: false,
      build_version: "unknown",
      build_channel: "dev",
    });
  });

  it("reports delivery stages only with the server-issued join incarnation", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "none", stage_reports: true },
    });
    expect(link.deliveryIncarnation()).toBeNull();
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1" });
    expect(link.deliveryIncarnation()).toBeNull();
    link.reportDeliveryStage({ incarnation: "invented", delivery_seq: 1, stage: "queued", at: "T" });
    expect(mock.pushes.some(push => push.event === "delivery_stage")).toBe(false);
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "server-incarnation" });
    expect(link.deliveryIncarnation()).toBe("server-incarnation");
    expect(link.reportDeliveryStage({
      incarnation: "invented", delivery_seq: 1, stage: "queued", at: "T",
    })).toBe(false);
    expect(mock.pushes.some(push => push.event === "delivery_stage")).toBe(false);
    expect(link.reportDeliveryStage({ incarnation: link.deliveryIncarnation()!, delivery_seq: 1, stage: "queued", at: "T" })).toBe(true);
    expect(mock.lastPush).toMatchObject({ event: "delivery_stage", payload: { incarnation: "server-incarnation", generation: expect.any(String) } });
  });

  it("retains changed queued meanings while coalescing timestamp-only pending retries", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "fold", yield: "tool_boundary", stage_reports: true } });
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
    const base = { incarnation: "inc-a", delivery_seq: 8, stage: "queued" as const, at: "T", mode: "yield" as const };
    link.reportDeliveryStage(base);
    link.reportDeliveryStage({ ...base, at: "later" });
    expect(mock.pushes.filter(push => push.event === "delivery_stage")).toHaveLength(1);
    const changed = { ...base, at: "T2", mode: "normal" as const, reason: "local_policy_disabled",
      yield_disposition: { outcome: "downgraded" as const, reason: "local_policy_disabled", at: "T2" } };
    link.reportDeliveryStage(changed);
    link.reportDeliveryStage({ ...changed, at: "later", yield_disposition: { ...changed.yield_disposition, at: "later" } });
    const sent = mock.pushes.filter(push => push.event === "delivery_stage");
    expect(sent).toHaveLength(2);
    expect(sent[1]?.payload).toMatchObject(changed);
    link.reportDeliveryStage({ ...changed, reason: "another" });
    link.reportDeliveryStage({ ...changed, yield_disposition: { ...changed.yield_disposition, outcome: "cut" } });
    link.reportDeliveryStage({ ...changed, yield_disposition: { ...changed.yield_disposition, reason: "another" } });
    expect(mock.pushes.filter(push => push.event === "delivery_stage")).toHaveLength(5);
    const submitted = { ...base, stage: "submitted" as const, handoff: "prompt_hook" as const };
    link.reportDeliveryStage(submitted);
    link.reportDeliveryStage({ ...submitted, mode: "normal", reason: "changed" });
    expect(mock.pushes.filter(push => push.event === "delivery_stage")).toHaveLength(6);
  });

  it.each(["mode", "reason", "outcome", "disposition reason"] as const)(
    "preserves a queued change to %s independently of the other fields", field => {
      const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
        interAgentDeliveryModes: { version: "v1", early: "fold", yield: "tool_boundary", stage_reports: true } });
      mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
      const base = { incarnation: "inc-a", delivery_seq: 8, stage: "queued" as const, at: "T", mode: "normal" as const,
        reason: "before", yield_disposition: { outcome: "downgraded" as const, reason: "before", at: "T" } };
      link.reportDeliveryStage(base);
      const changed = field === "mode" ? { ...base, mode: "early" as const }
        : field === "reason" ? { ...base, reason: "after" }
        : field === "outcome" ? { ...base, yield_disposition: { ...base.yield_disposition, outcome: "cut" as const } }
        : { ...base, yield_disposition: { ...base.yield_disposition, reason: "after" } };
      link.reportDeliveryStage(changed);
      link.reportDeliveryStage({ ...changed, at: "later", yield_disposition: { ...changed.yield_disposition, at: "later" } });
      const sent = mock.pushes.filter(push => push.event === "delivery_stage");
      expect(sent).toHaveLength(2);
      expect(sent[1]?.payload).toMatchObject(changed);
    },
  );

  it("counts distinct queued meanings against the same pending-report capacity", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "fold", yield: "none", stage_reports: true } });
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
    for (let index = 0; index < MAX_PENDING_DELIVERY_STAGE_REPORTS; index++) {
      expect(link.reportDeliveryStage({ incarnation: "inc-a", delivery_seq: 1, stage: "queued", at: "T", reason: `variant-${index}` })).toBe(true);
    }
    expect(link.reportDeliveryStage({ incarnation: "inc-a", delivery_seq: 1, stage: "queued", at: "T", reason: "overflow" })).toBe(false);
    expect(mock.pushes.filter(push => push.event === "delivery_stage")).toHaveLength(MAX_PENDING_DELIVERY_STAGE_REPORTS);
  });

  it.each(["error", "timeout"] as const)("retains a %s stage report until the same-identity rejoin acknowledges it", status => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "none", stage_reports: true },
    });
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
    const report = { incarnation: "inc-a", generation: link.deliveryGeneration(), delivery_seq: 8, stage: "submitted" as const, at: "T" };
    expect(link.reportDeliveryStage(report)).toBe(true);
    const first = mock.lastPush!;
    expect(first.event).toBe("delivery_stage");
    first.receivers.get(status)?.({});

    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
    const second = mock.lastPush!;
    expect(second.event).toBe("delivery_stage");
    expect(second.payload).toMatchObject(report);
    second.receivers.get("ok")?.({});

    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
    expect(mock.pushes.filter(push => push.event === "delivery_stage")).toHaveLength(2);
  });

  it("holds a handoff reported while disconnected and resends its captured identity after rejoin", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "none", stage_reports: true },
    });
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
    mock.pushes = [];
    mock.channelState = "errored";
    mock.onClose?.({ code: 1006 });
    expect(link.reportDeliveryStage({
      incarnation: "inc-a", generation: link.deliveryGeneration(), delivery_seq: 9, stage: "submitted", at: "T",
    })).toBe(true);
    expect(mock.pushes).toEqual([]);

    mock.channelState = "joined";
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
    expect(mock.lastPush).toMatchObject({
      event: "delivery_stage",
      payload: { incarnation: "inc-a", generation: link.deliveryGeneration(), delivery_seq: 9, stage: "submitted" },
    });
  });

  it("retires unconfirmed reports when a rejoin replaces the incarnation", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "none", stage_reports: true },
    });
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-old" });
    link.reportDeliveryStage({
      incarnation: "inc-old", generation: link.deliveryGeneration(), delivery_seq: 7, stage: "queued", at: "T",
    });
    mock.pushes = [];
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-new" });
    expect(mock.pushes.filter(push => push.event === "delivery_stage")).toEqual([]);
    expect(link.reportDeliveryStage({
      incarnation: "inc-new", generation: link.deliveryGeneration(), delivery_seq: 7, stage: "queued", at: "T2",
    })).toBe(true);
    expect(mock.lastPush).toMatchObject({
      event: "delivery_stage",
      payload: { incarnation: "inc-new", generation: link.deliveryGeneration(), delivery_seq: 7, at: "T2" },
    });
  });

  it("reclaims pending-report capacity when a rejoin replaces the incarnation", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "none", stage_reports: true },
    });
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-old" });
    for (let sequence = 1; sequence <= MAX_PENDING_DELIVERY_STAGE_REPORTS; sequence += 1) {
      expect(link.reportDeliveryStage({
        incarnation: "inc-old", generation: link.deliveryGeneration(), delivery_seq: sequence, stage: "queued", at: "T",
      })).toBe(true);
    }
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-new" });
    expect(link.reportDeliveryStage({
      incarnation: "inc-new", generation: link.deliveryGeneration(), delivery_seq: 1, stage: "queued", at: "T2",
    })).toBe(true);
  });

  it("bounds retained unconfirmed stage reports and accepts new work after an acknowledgement", () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", {
      personaId: "ao",
      interAgentDeliveryModes: { version: "v1", early: "none", yield: "none", stage_reports: true },
    });
    mock.joinReceivers.get("ok")?.({ inter_agent_delivery_modes: "v1", inter_agent_delivery_incarnation: "inc-a" });
    for (let sequence = 1; sequence <= MAX_PENDING_DELIVERY_STAGE_REPORTS; sequence += 1) {
      expect(link.reportDeliveryStage({
        incarnation: "inc-a", generation: link.deliveryGeneration(), delivery_seq: sequence, stage: "queued", at: "T",
      })).toBe(true);
    }
    expect(link.reportDeliveryStage({
      incarnation: "inc-a", generation: link.deliveryGeneration(), delivery_seq: MAX_PENDING_DELIVERY_STAGE_REPORTS + 1, stage: "queued", at: "T",
    })).toBe(false);
    expect(mock.pushes.filter(push => push.event === "delivery_stage")).toHaveLength(MAX_PENDING_DELIVERY_STAGE_REPORTS);
    mock.lastPush!.receivers.get("ok")?.({});
    expect(link.reportDeliveryStage({
      incarnation: "inc-a", generation: link.deliveryGeneration(), delivery_seq: MAX_PENDING_DELIVERY_STAGE_REPORTS + 1, stage: "queued", at: "T",
    })).toBe(true);
  });

  it("T1-4: control call site は funnel を迂回しない", async () => {
    const source = await import("node:fs/promises").then((fs) => fs.readFile(new URL("../src/transport.ts", import.meta.url), "utf8"));
    expect((source.match(/this\.\#channel\.push\(/g) ?? [])).toHaveLength(2);
  });

  it("waits for the disconnect intent acknowledgement", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const accepted = link.reportDisconnectIntent("crash");
    expect(mock.lastPush).toMatchObject({
      event: "disconnect_intent",
      payload: { version: "0", reason: "crash" },
    });
    mock.lastPush!.receivers.get("ok")!({});
    await expect(accepted).resolves.toBe(true);

    const rejected = link.reportDisconnectIntent("stop");
    mock.lastPush!.receivers.get("error")!({ reason: "stale_disconnect_owner" });
    await expect(rejected).resolves.toBe(false);
  });
});

describe("ServerLink — requestDirectory の users projection (issue #187 段階2)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
  });

  it("users entry を narrow する", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({
      agents: [],
      users: [
        { id: "1", kind: "user", display_name: "Ao", role: "operator" },
      ],
    });

    const { users } = await pending;
    expect(users).toEqual([
      { id: "1", kind: "user", display_name: "Ao", role: "operator" },
    ]);
  });

  it("malformed な user entry を 1 件だけ落とし他の user / agent は保持する", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({
      agents: [{ agent_id: "peer.1", persona: {}, state: "idle" }],
      users: [
        { id: "1", kind: "user", display_name: "Ao", role: "operator" },
        // id 欠落
        { kind: "user", display_name: "Bad", role: "viewer" },
        // display_name が空文字
        { id: "2", kind: "user", display_name: "", role: "viewer" },
        // role が数値 (型違反)
        { id: "3", kind: "user", display_name: "Bad2", role: 1 },
        // kind が未知の値 (issue #187 段階2 M2 レビュー指摘: 型は
        // string で一致するが allow-list 外の値)
        { id: "5", kind: "agent", display_name: "Bad3", role: "operator" },
        // role が未知の値 (同上、passthrough は却下)。`admin` はこの
        // ケースの題材だったが issue #188 で実在の role になったため、
        // どの role 表にも無い綴りへ差し替えた
        { id: "6", kind: "user", display_name: "Bad4", role: "root" },
        // id が charset (issue #61) 違反
        { id: "has space", kind: "user", display_name: "Bad5", role: "viewer" },
        { id: "4", kind: "user", display_name: "Viewer", role: "viewer" },
      ],
    });

    const { agents, users } = await pending;
    expect(agents).toEqual([
      { agent_id: "peer.1", persona: {}, state: "idle" },
    ]);
    expect(users).toEqual([
      { id: "1", kind: "user", display_name: "Ao", role: "operator" },
      { id: "4", kind: "user", display_name: "Viewer", role: "viewer" },
    ]);
  });

  // admin は valid role なので、unknown role として落としてはならない。
  // ここで落ちると、サーバが送っていても admin だけ users から消え、
  // operator / viewer は通るという非対称な欠落になる (issue #188)。
  // 「users を agent へ出すかどうか」自体は別軸で、
  // KAOIRO_EXPOSE_USERS_TO_AGENTS=false なら admin 含め全員出ない。
  it("admin role の user entry を落とさない", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({
      agents: [],
      users: [
        { id: "1", kind: "user", display_name: "Admin", role: "admin" },
        { id: "2", kind: "user", display_name: "Op", role: "operator" },
      ],
    });

    const { users } = await pending;
    expect(users).toEqual([
      { id: "1", kind: "user", display_name: "Admin", role: "admin" },
      { id: "2", kind: "user", display_name: "Op", role: "operator" },
    ]);
  });

  it("users が非配列なら空配列に narrow する", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({ agents: [], users: { not: "array" } });

    const { users } = await pending;
    expect(users).toEqual([]);
  });

  // issue #187 段階2 ふじ MF-1 レビュー指摘: 旧実装は display_name を
  // non-empty string としてしか検証しておらず、server 側 M5
  // (`valid_display_name/1`: trim 後 non-empty / 64 grapheme cluster
  // 以下 / 制御文字禁止) がこの narrow に反映されていなかった。overlong
  // / 制御文字混入の user が個別に drop され、正当な sibling は残る
  // ことを固定する。
  it("display_name が 64 grapheme 超・制御文字混入の user を個別に drop する", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    const overlong = "a".repeat(65);
    const withControlChar = `bad${String.fromCharCode(0x01)}name`;
    mock.lastPush!.receivers.get("ok")!({
      agents: [],
      users: [
        { id: "1", kind: "user", display_name: overlong, role: "operator" },
        { id: "2", kind: "user", display_name: withControlChar, role: "viewer" },
        { id: "3", kind: "user", display_name: "OK", role: "operator" },
      ],
    });

    const { users } = await pending;
    expect(users).toEqual([
      { id: "3", kind: "user", display_name: "OK", role: "operator" },
    ]);
  });

  // grapheme cluster での数え方だけが server (`String.length/1`) と
  // 一致する — この narrow が UTF-16 code unit 数や Unicode code point
  // 数で数えていたら、server が「64 以下」として実際に通した ZWJ
  // 絵文字の名前を誤って drop してしまう。境界ちょうど (64 grapheme)
  // の値が生き残ることを pin する (実効性は mutation で確認: grapheme
  // 判定を素の `.length` に戻すとこのテストが red になる)。
  it("結合文字/ZWJ絵文字で server の 64 grapheme 境界ちょうどの display_name を drop しない", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    // "👨‍👩‍👧‍👦" is 1 grapheme cluster but 7 code points / 11 UTF-16
    // code units (ZWJ-joined family emoji) — 64 repeats is exactly the
    // server's grapheme boundary while being far over 64 in either of
    // the other two units.
    const boundaryName = "👨‍👩‍👧‍👦".repeat(64);
    expect([...boundaryName].length).toBeGreaterThan(64);
    expect(boundaryName.length).toBeGreaterThan(64);
    mock.lastPush!.receivers.get("ok")!({
      agents: [],
      users: [
        { id: "1", kind: "user", display_name: boundaryName, role: "operator" },
      ],
    });

    const { users } = await pending;
    expect(users).toEqual([
      { id: "1", kind: "user", display_name: boundaryName, role: "operator" },
    ]);
  });

  // code-review round finding, issue #187 段階2 MF-1 follow-up:
  // isValidDisplayName validated the TRIMMED name but the entry carried
  // the untrimmed original back — a display_name that only becomes
  // valid after trimming (leading/trailing whitespace) was accepted but
  // forwarded with the padding still attached, diverging from the
  // trim-then-validate contract this narrow claims to mirror.
  it("前後に空白を含む display_name は trim 済みの値で forward される", async () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    const pending = link.requestDirectory();
    mock.lastPush!.receivers.get("ok")!({
      agents: [],
      users: [
        { id: "1", kind: "user", display_name: " Ao ", role: "operator" },
      ],
    });

    const { users } = await pending;
    expect(users).toEqual([
      { id: "1", kind: "user", display_name: "Ao", role: "operator" },
    ]);
  });
});

describe("ServerLink — question_response (ADR-0027)", () => {
  beforeEach(() => mock.handlers.clear());

  it("answers を onQuestionResponse へ渡す", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onQuestionResponse: (r) => seen.push(r),
    });
    emit("question_response", {
      request_id: "q-1",
      answers: { "どれ?": "A" },
    });
    expect(seen).toEqual([{ request_id: "q-1", answers: { "どれ?": "A" } }]);
  });

  it("cancelled を伝える", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onQuestionResponse: (r) => seen.push(r),
    });
    emit("question_response", { request_id: "q-2", answers: {}, cancelled: true });
    expect(seen).toEqual([
      { request_id: "q-2", answers: {}, cancelled: true },
    ]);
  });

  it("request_id 欠落 / answers 非オブジェクトは頑健に扱う", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
      onQuestionResponse: (r) => seen.push(r),
    });
    emit("question_response", { answers: {} }); // no request_id -> dropped
    emit("question_response", { request_id: "q-3", answers: "wrong" });
    expect(seen).toEqual([{ request_id: "q-3", answers: {} }]);
  });
});

describe("hydrationVerdictFrom (ADR-0051 D2)", () => {
  it("replay_required: true は replay_id とともに返す", () => {
    expect(
      hydrationVerdictFrom({
        hydration: { replay_required: true, replay_id: "hydr-1" },
      }),
    ).toEqual({ replay_required: true, replay_id: "hydr-1" });
  });

  it("replay_required: false は id 無しで返す", () => {
    expect(hydrationVerdictFrom({ hydration: { replay_required: false } })).toEqual(
      { replay_required: false },
    );
  });

  it("hydration が無い応答 (旧 server) は null = legacy fallback", () => {
    expect(hydrationVerdictFrom({})).toBeNull();
    expect(hydrationVerdictFrom(null)).toBeNull();
    expect(hydrationVerdictFrom({ hydration: "yes" })).toBeNull();
  });

  it("required なのに replay_id が使えない応答は null に潰す", () => {
    // 推測で wrapper 採番の id を使うと server の in_flight 記録と一致せず
    // replay_ia が stale_replay で全部弾かれる。legacy 扱いのほうが安全。
    expect(
      hydrationVerdictFrom({ hydration: { replay_required: true } }),
    ).toBeNull();
    expect(
      hydrationVerdictFrom({ hydration: { replay_required: true, replay_id: "" } }),
    ).toBeNull();
    expect(
      hydrationVerdictFrom({ hydration: { replay_required: 1 } }),
    ).toBeNull();
  });
});

// ふじ 30-10 must-fix M4 の境界。budget は JSON の実 byte 長で測る。
describe("chunkReplayIaItems (ADR-0051 D3-3 / 8MB frame 対策)", () => {
  function row(seq: number, bodyBytes: number): {
    ingress_stamp: [number, number];
    envelope: Envelope;
  } {
    return {
      ingress_stamp: [seq, 0],
      envelope: {
        version: "0",
        agent_id: "host-1.self",
        persona: { id: "ao", name: "あお", sprite_set: "ao" },
        display_name: "あお",
        ts: "2026-08-08T00:00:00Z",
        type: "inter_agent_message",
        state: "idle",
        payload: { body: "x".repeat(bodyBytes) },
        ext: {},
      } as unknown as Envelope,
    };
  }

  it("budget 以内なら 1 chunk のまま", () => {
    const items = [row(1, 10), row(2, 10)];
    expect(chunkReplayIaItems(items, 10_000)).toEqual([items]);
  });

  it("budget ちょうどでは分割せず、1 byte 超えた行から次 chunk へ回す", () => {
    const first = row(1, 100);
    const size = Buffer.byteLength(JSON.stringify(first), "utf8") + 1;

    // 2 行ぶんちょうどの budget: 3 行目だけが溢れる。
    const chunks = chunkReplayIaItems([first, row(2, 100), row(3, 100)], size * 2);

    expect(chunks.map((c) => c.length)).toEqual([2, 1]);
  });

  // ふじ 30-10 2 巡目 should: 単独でも budget に収まらない行を送ると、
  // frame reject → complete 未達 → 再 join で同じ行を送り直す loop に戻る。
  // 破損 sidecar 行と同じく fail-closed で落とし、残りは通す。
  it("budget 単体で超える 1 行は落とし、残りの行は通す", () => {
    const huge = row(1, 5_000);
    const small = row(2, 10);
    const chunks = chunkReplayIaItems([huge, small], 1_000);
    expect(chunks).toEqual([[small]]);
  });

  it("全行が budget 超なら chunk なし (push を出さない)", () => {
    expect(chunkReplayIaItems([row(1, 5_000)], 100)).toEqual([]);
  });

  it("空入力は chunk なし (push を 1 本も出さないため)", () => {
    expect(chunkReplayIaItems([])).toEqual([]);
  });

  it("既定 budget は 8MB frame 上限より十分小さい", () => {
    expect(MAX_REPLAY_IA_PUSH_BYTES).toBeLessThanOrEqual(8_000_000 / 4);
  });
});

describe("ServerLink — hydration verdict と IA acceptance ack (ADR-0051)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
    mock.joinReceivers.clear();
  });

  /** An IA envelope whose body fills most of the server's 64 KiB
   *  per-envelope budget — the size the M4 frame-overflow was measured at. */
  function bulkyInterAgentEnvelope(bodyBytes: number): Envelope {
    const envelope = interAgentEnvelope() as unknown as {
      payload: { body: string };
    };
    envelope.payload = { ...envelope.payload, body: "x".repeat(bodyBytes) };
    return envelope as unknown as Envelope;
  }

  function interAgentEnvelope(): Envelope {
    return {
      version: "0",
      agent_id: "host-1.self",
      persona: { id: "ao", name: "あお", sprite_set: "ao" },
      display_name: "あお",
      ts: "2026-08-08T00:00:00Z",
      type: "inter_agent_message",
      state: "idle",
      payload: {
        to: "host-1.peer",
        conversation_id: "cid-1",
        turn_number: 1,
        kind: "inform",
        body: "hi",
        meta: { done: false, propose_next: "" },
        owner: { kind: "user", id: "operator" },
      },
      ext: {},
    } as unknown as Envelope;
  }

  it("join 応答の hydration を onHydration へ渡す (再 join のたび)", () => {
    const seen: unknown[] = [];
    new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
      onHydration: (verdict) => seen.push(verdict),
    });

    const ok = mock.joinReceivers.get("ok");
    expect(ok).toBeDefined();
    ok?.({ hydration: { replay_required: true, replay_id: "hydr-1" } });
    ok?.({ hydration: { replay_required: false } });
    // 旧 server の join 応答 (hydration 無し) は legacy fallback の null。
    ok?.({});

    expect(seen).toEqual([
      { replay_required: true, replay_id: "hydr-1" },
      { replay_required: false },
      null,
    ]);
  });

  it("IA 送信は acceptance ack の ingress_stamp で onInterAgentAck を呼ぶ", () => {
    const acks: { seq: unknown; stamp: [number, number] }[] = [];
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
      onInterAgentAck: (envelope, stamp) =>
        acks.push({ seq: (envelope as unknown as { seq: unknown }).seq, stamp }),
    });
    link.setSessionId("sess-1");
    link.send(interAgentEnvelope());

    mock.lastPush?.receivers.get("ok")?.({ ingress_stamp: [42, 7] });

    // 記録されるのは実際に wire に乗った envelope (seq / session_id 付き)。
    expect(acks).toEqual([{ seq: 1, stamp: [42, 7] }]);
  });

  it("stamp の無い ack (旧 server) では記録しない", () => {
    const acks: unknown[] = [];
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
      onInterAgentAck: () => acks.push("recorded"),
    });
    link.send(interAgentEnvelope());

    mock.lastPush?.receivers.get("ok")?.({});
    mock.lastPush?.receivers.get("ok")?.({ ingress_stamp: [1] });

    expect(acks).toEqual([]);
  });

  it("IA 以外の envelope には ack hook を張らない", () => {
    const acks: unknown[] = [];
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
      onInterAgentAck: () => acks.push("recorded"),
    });
    link.send({
      version: "0",
      agent_id: "host-1.self",
      persona: { id: "ao", name: "あお", sprite_set: "ao" },
      display_name: "あお",
      ts: "2026-08-08T00:00:00Z",
      type: "log",
      state: "idle",
      payload: { kind: "assistant", text: "x" },
      ext: {},
    } as unknown as Envelope);

    expect(mock.lastPush?.receivers.size).toBe(0);
    expect(acks).toEqual([]);
  });

  it("sendHistoryReset は server 採番 id を使い、省略時のみ wrapper 採番する", () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });

    expect(link.sendHistoryReset("hydr-server")).toBe("hydr-server");
    expect(mock.lastPush).toMatchObject({
      event: "history_reset",
      payload: { replay_id: "hydr-server" },
    });

    const legacyId = link.sendHistoryReset();
    expect(legacyId).toMatch(/^resume-/);
  });

  it("sendReplayIa は replay_id と items をそのまま push する", () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });
    const items = [
      { ingress_stamp: [1, 0] as [number, number], envelope: interAgentEnvelope() },
    ];

    link.sendReplayIa("hydr-1", items);

    expect(mock.lastPush).toMatchObject({
      event: "replay_ia",
      payload: { replay_id: "hydr-1", items },
    });
    expect(mock.pushes.filter((p) => p.event === "replay_ia")).toHaveLength(1);
  });

  // ふじ 30-10 must-fix M5: the acceptance ack has three legs and the tool
  // result depends on which one fires. `send()` only ever read "ok".
  it("sendInterAgent は ok で accepted + stamp を返し、sidecar も記録する", async () => {
    const acks: [number, number][] = [];
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
      onInterAgentAck: (_envelope, stamp) => acks.push(stamp),
    });

    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("ok")?.({ ingress_stamp: [9, 1] });

    await expect(pending).resolves.toEqual({ kind: "accepted", stamp: [9, 1] });
    expect(acks).toEqual([[9, 1]]);
  });

  it("keeps opted-in stale or unjoined sends off the channel", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });
    const count = mock.pushes.length;
    const envelope = interAgentEnvelope();
    mock.channelState = "joining";
    const unjoined = link.sendInterAgent(
      envelope, undefined, new AbortController().signal,
    );
    expect(mock.pushes).toHaveLength(count);
    await expect(unjoined).resolves.toMatchObject({
      kind: "rejected", reason: "inter_agent_disconnected",
      send_not_attempted: true,
    });
    mock.channelState = "joined";
    const expired = link.sendInterAgent(
      envelope, undefined, AbortSignal.abort(),
    );
    expect(mock.pushes).toHaveLength(count);
    await expect(expired).resolves.toMatchObject({
      kind: "rejected", reason: "stale_tool_call", send_not_attempted: true,
    });
    const live = link.sendInterAgent(
      envelope, undefined, new AbortController().signal,
    );
    mock.lastPush?.receivers.get("ok")?.({ ingress_stamp: [9, 1] });
    await expect(live).resolves.toEqual({ kind: "accepted", stamp: [9, 1] });
    expect(mock.pushes).toHaveLength(count + 1);
    link.close();
  });

  it("preserves bounded capacity diagnostics and ignores malformed or future details", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", { personaId: "ao" });
    const capacity = { limit: "work_max_records", scope: "store", maximum: 16 };
    const legacy = { limit: "work_nominated_per_principal", scope: "director", maximum: 16 };
    const inputs = [
      capacity, undefined,
      { ...legacy, maximum: 0 }, { ...legacy, scope: "future" },
      { ...legacy, limit: "future" }, { ...legacy, maximum: "16" },
      { ...capacity, maximum: 0 }, { ...capacity, maximum: -1 },
      { ...capacity, maximum: 1.5 }, { ...capacity, scope: "future" },
      { ...capacity, limit: "future" }, { ...capacity, maximum: "16" },
      legacy, { ...legacy, scope: "assignee" },
      { limit: "work_active_per_assignee", scope: "assignee", maximum: 16 },
    ];
    for (const details of inputs) {
      const pending = link.sendInterAgent(interAgentEnvelope());
      mock.lastPush?.receivers.get("error")?.({ reason: "work_capacity", details: { capacity: details } });
      await expect(pending).resolves.toEqual({ kind: "rejected", reason: "work_capacity", ...(details === capacity ? { details: { capacity } } : {}) });
    }
    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("error")?.({ reason: "work_settings_corrupt" });
    await expect(pending).resolves.toEqual({ kind: "rejected", reason: "work_settings_corrupt" });
  });

  it("decodes advisory fields additively and normalizes unknown mechanisms", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", { personaId: "ao" });
    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("ok")?.({
      ingress_stamp: [9, 2],
      delivery_authority: { requested: "early", granted: "normal", downgrade: "early_quota" },
      delivery: { advisory: { recipient_state: "thinking", granted: "normal", mechanism: "future-mechanism", unresolved_count: 4, guidance: "accepted; do not resend" } },
      work_control_result: { op: "revise", operation_id: "op_1_abcdefghijklmnopqrstuv", outcome: "applied" },
    });
    await expect(pending).resolves.toMatchObject({
      kind: "accepted", stamp: [9, 2],
      delivery_authority: { requested: "early", granted: "normal" },
      delivery: { advisory: { mechanism: "unknown", guidance: "accepted; do not resend" } },
      work_control_result: { op: "revise", outcome: "applied" },
    });
  });

  it("decodes the yield-token-unavailable downgrade reason", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", { personaId: "ao" });
    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("ok")?.({
      ingress_stamp: [9, 3],
      delivery_authority: { requested: "yield", granted: "early", downgrade: "yield_token_unavailable" },
    });
    await expect(pending).resolves.toMatchObject({
      kind: "accepted",
      delivery_authority: { requested: "yield", granted: "early", downgrade: "yield_token_unavailable" },
    });
  });

  it.each(["recipient_policy_off", "policy_unknown", "policy_unconfirmed"])("preserves %s in both authority and advisory", async downgrade => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", { personaId: "p" });
    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("ok")?.({
      delivery_authority: { requested: "early", granted: "normal", downgrade },
      delivery: { advisory: { recipient_state: "thinking", granted: "normal", mechanism: "queue", unresolved_count: 0, guidance: "queued", downgrade } },
    });
    await expect(pending).resolves.toMatchObject({ kind: "accepted",
      delivery_authority: { requested: "early", granted: "normal", downgrade },
      delivery: { advisory: { granted: "normal", downgrade } } });
  });

  it("refuses an ordinary work link before pushing when work control is unnegotiated", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", { personaId: "ao" });
    const envelope = interAgentEnvelope();
    envelope.payload = { ...envelope.payload, work_id: "wrk_1" };
    const pending = link.sendInterAgent(envelope);
    expect(mock.pushes).toEqual([]);
    await expect(pending).resolves.toEqual({ kind: "rejected", reason: "work_control_unavailable", send_not_attempted: true });
  });

  it("sendInterAgent は error で rejected + reason を返し、記録はしない", async () => {
    const acks: unknown[] = [];
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
      onInterAgentAck: () => acks.push("recorded"),
    });

    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("error")?.({ reason: "unknown_agent" });

    await expect(pending).resolves.toEqual({
      kind: "rejected",
      reason: "unknown_agent",
    });
    expect(acks).toEqual([]);
  });

  it.each([
    {
      reason: "work_operation_deduplicated",
      details: {
        operation_id: "op_1_abcdefghijklmnopqrstuv",
        delivery: "recorded",
        work_control_result: { op: "assign", operation_id: "op_1_abcdefghijklmnopqrstuv", outcome: "applied", deduplicated: true },
      },
    },
    {
      reason: "work_outcome_unknown",
      details: { operation_id: "op_2_abcdefghijklmnopqrstuv" },
    },
    {
      reason: "work_outcome_unknown",
      details: { work_id: "wrk_1", conversation_id: "cid-1" },
    },
    {
      reason: "work_applied_message_rejected",
      details: {
        operation_id: "op_3_abcdefghijklmnopqrstuv",
        delivery: "not_recorded",
        work_control_result: { op: "assign", operation_id: "op_3_abcdefghijklmnopqrstuv", outcome: "applied" },
      },
    },
  ])("decodes the structured $reason rejection without manufacturing acceptance", async ({ reason, details }) => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", { personaId: "ao" });
    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("error")?.({ reason, send_not_attempted: true, details });
    const acceptance = await pending;
    expect(acceptance).toMatchObject({ kind: "rejected", reason, send_not_attempted: true, details });
    expect(acceptance).not.toHaveProperty("stamp");
  });

  it("narrowly carries disconnect attribution on a preflight rejection", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });

    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("error")?.({
      reason: "disconnected",
      disconnect: { origin: "unplanned", reason: "socket_lost" },
    });

    await expect(pending).resolves.toEqual({
      kind: "rejected",
      reason: "disconnected",
      disconnect: { origin: "unplanned", reason: "socket_lost" },
    });
  });

  // issue #167 / こはく合意の Stage 3 回帰: server が :conversation_closed を
  // 返したときも、既存 reason (unknown_agent 等) と同じ pushRejectReason()
  // 実コード経路で rejected + reason に写ることを確認する。「他 reason で
  // 通っているから通るはず」の推定に留めない (こはく条件1)。
  it("sendInterAgent は conversation_closed も他の reject reason と同じ経路で返す (#167)", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });

    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("error")?.({ reason: "conversation_closed" });

    await expect(pending).resolves.toEqual({
      kind: "rejected",
      reason: "conversation_closed",
    });
  });

  it("sendInterAgent は peer_reconnecting を sidecar に記録せず機械識別可能に返す", async () => {
    const acks: unknown[] = [];
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
      onInterAgentAck: () => acks.push("recorded"),
    });

    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("error")?.({ reason: "peer_reconnecting" });

    await expect(pending).resolves.toEqual({
      kind: "rejected",
      reason: "peer_reconnecting",
    });
    expect(acks).toEqual([]);
  });

  it("sendInterAgent は timeout を unknown として返す (配送されたかは不明)", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });

    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("timeout")?.({});

    await expect(pending).resolves.toEqual({ kind: "unknown", reason: "timeout" });
  });

  it("reason の無い / 壊れた error 応答は unknown に正規化する", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });

    for (const payload of [{}, { reason: "" }, { reason: 7 }, null]) {
      const pending = link.sendInterAgent(interAgentEnvelope());
      mock.lastPush?.receivers.get("error")?.(payload);
      await expect(pending).resolves.toEqual({
        kind: "rejected",
        reason: "unknown",
      });
    }
  });

  it("stamp 無し ack でも accepted (旧 server): 配送は成功、復元だけ不可", async () => {
    const acks: unknown[] = [];
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
      onInterAgentAck: () => acks.push("recorded"),
    });

    const pending = link.sendInterAgent(interAgentEnvelope());
    mock.lastPush?.receivers.get("ok")?.({});

    await expect(pending).resolves.toEqual({ kind: "accepted", stamp: null });
    expect(acks).toEqual([]);
  });

  // ふじ 30-10 must-fix M4: 200 行 × 最大 64 KiB envelope = 約 12 MB。
  // wrapper socket の max_frame_size は 8 MB なので、単一 push だと frame
  // ごと reject → complete 未達 → 再 join で同じ batch を無限に送り直す。
  it("sendReplayIa は 8MB frame を超えない大きさに分割し、同じ replay_id で送る", () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });

    // 実測に合わせた最悪ケース: 上限いっぱいの envelope が 200 行。
    const items = Array.from({ length: 200 }, (_, i) => ({
      ingress_stamp: [1000 + i, 0] as [number, number],
      envelope: bulkyInterAgentEnvelope(60_000),
    }));
    // 前提の pin: 分割しなければ 8MB frame 上限を実際に超える入力である。
    expect(
      Buffer.byteLength(JSON.stringify({ replay_id: "hydr-1", items }), "utf8"),
    ).toBeGreaterThan(8_000_000);

    link.sendReplayIa("hydr-1", items);

    const pushes = mock.pushes.filter((p) => p.event === "replay_ia");
    expect(pushes.length).toBeGreaterThan(1);
    for (const push of pushes) {
      const payload = push.payload as { replay_id: string; items: unknown[] };
      expect(payload.replay_id).toBe("hydr-1");
      expect(Buffer.byteLength(JSON.stringify(push.payload), "utf8")).toBeLessThan(
        8_000_000,
      );
      // 1 push あたりの行数も server の @max_replay_ia_items 内に収まる。
      expect(payload.items.length).toBeLessThanOrEqual(200);
    }
    // 1 行も落とさない。
    expect(
      pushes.reduce(
        (n, p) => n + (p.payload as { items: unknown[] }).items.length,
        0,
      ),
    ).toBe(200);
  });

  it("空の items は push しない (server の hydration 状態を触らない)", () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });
    link.sendReplayIa("hydr-1", []);
    expect(mock.pushes.filter((p) => p.event === "replay_ia")).toEqual([]);
  });

  it("currentSessionId は未報告なら null (fresh session = 空 replay)", () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "host-1.self", {
      personaId: "ao",
    });
    expect(link.currentSessionId()).toBeNull();
    link.setSessionId("sess-1");
    expect(link.currentSessionId()).toBe("sess-1");
  });
});

// ADR-0015 receiver check, structurally (issue #208). The per-event
// warn-then-accept behaviour was previously pinned for the display-name
// sync events only — the events that happened to carry the check. #208
// moved the check into `#bindServerEvent`, so what needs
// pinning now is the STRUCTURE: every event this transport binds either
// runs the check or is a declared carve-out. A raw `channel.on` added
// later fails the first test here rather than going quietly unchecked.
describe("ServerLink — server -> wrapper version check の構造 (issue #208)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
  });

  /** Every event name actually registered on the channel by a fresh link. */
  function registeredEvents(): string[] {
    mock.handlers.clear();
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    return [...mock.handlers.keys()].sort();
  }

  it("登録済み event はすべて policy 表に載っている (checked か carve-out)", () => {
    const declared = Object.keys(SERVER_EVENT_VERSION_POLICY).sort();
    expect(registeredEvents()).toEqual(declared);
  });

  // 表に無い event を足す迂回は上のテストが拾うが、**既存 event の上に**
  // 素の channel.on を重ねる迂回は event 名の集合を変えないので拾えない
  // (ふじ #208 レビュー MF-4)。Phoenix は同一 event の全 callback を呼ぶ
  // ので、その handler は check を通らずに payload を受け取る。登録数を
  // 直接 assert してその経路を塞ぐ。
  it("各 declared event はちょうど 1 回だけ bind される", () => {
    mock.handlers.clear();
    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });

    const counts = [...mock.handlers.entries()].map(
      ([event, bound]) => [event, bound.length] as const,
    );
    expect(counts.filter(([, n]) => n !== 1)).toEqual([]);
    // 表が空になって vacuously green になっていないことの担保。
    expect(counts.length).toBe(Object.keys(SERVER_EVENT_VERSION_POLICY).length);
  });

  it("checked な event は version 不一致で警告し、処理は継続する", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const checked = Object.entries(SERVER_EVENT_VERSION_POLICY)
      .filter(([, policy]) => policy === "checked")
      .map(([event]) => event);
    // Guard against the table silently emptying out — an all-carve-out
    // table would make this test vacuously green.
    expect(checked.length).toBeGreaterThan(10);

    for (const event of checked) {
      mock.handlers.clear();
      new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
      stderr.mockClear();
      emit(event, { version: "9" });
      expect(stderr, `${event} は不一致を警告する`).toHaveBeenCalledTimes(1);
      expect(stderr.mock.calls[0]![0]).toContain(event);
      if (event === "permission_sync") expect(stderr.mock.calls[0]![0]).not.toContain('"9"');
      else expect(stderr.mock.calls[0]![0]).toContain('"9"');

      stderr.mockClear();
      emit(event, {});
      expect(stderr, `${event} は欠落を警告する`).toHaveBeenCalledTimes(1);
      if (event === "permission_sync") expect(stderr.mock.calls[0]![0]).toContain("version mismatch");
      else expect(stderr.mock.calls[0]![0]).toContain("(absent)");

      stderr.mockClear();
      emit(event, { version: "0" });
      expect(stderr, `${event} は一致なら無警告`).not.toHaveBeenCalled();
    }
    stderr.mockRestore();
  });

  it("binaryFrame の carve-out は version を検査しない", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const carveOuts = Object.entries(SERVER_EVENT_VERSION_POLICY)
      .filter(([, policy]) => policy === "binaryFrame")
      .map(([event]) => event);
    expect(carveOuts).toEqual(["attach_chunk"]);

    new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    for (const event of carveOuts) {
      stderr.mockClear();
      emit(event, new Uint8Array([1, 2, 3]).buffer);
      expect(stderr, `${event} は binary frame なので検査しない`).not.toHaveBeenCalled();
    }
    stderr.mockRestore();
  });
});


it("captures a read-only replay fence invalidated by disconnection, channel loss and replacement join", () => {
  mock.connected = true;mock.channelState = "joined";mock.pushes = [];
  const link = new ServerLink("ws://x/wrapper", "history.agent", { personaId: "p" });
  const beforeJoin = link.captureHistoryReplayFence();expect(beforeJoin()).toBe(false);
  mock.joinReceivers.get("ok")?.({});
  const first = link.captureHistoryReplayFence(), pushes = [...mock.pushes];expect(first()).toBe(true);
  mock.connected = false;expect(first()).toBe(false);
  mock.connected = true;mock.channelState = "joining";expect(first()).toBe(false);
  mock.channelState = "joined";mock.joinReceivers.get("ok")?.({});
  expect(first()).toBe(false);expect(link.captureHistoryReplayFence()()).toBe(true);
  expect(beforeJoin()).toBe(false);expect(mock.pushes).toEqual(pushes);
});

describe("reply-basis negotiation", () => {
  it("uses the notice attribution echo only for the current joined channel", () => {
    const modes: string[] = [];
    const link = new ServerLink("ws://test", "self", { personaId: "p", noticeAttribution: "v1",
      onNoticeAttributionMode: mode => modes.push(mode) });
    try {
      expect(mock.lastChannelParams).toMatchObject({ notice_attribution: "v1" });
      expect(link.noticeAttributionMode()).toBe("pending");
      mock.joinReceivers.get("ok")?.({ notice_attribution: "v1" });
      expect(link.noticeAttributionMode()).toBe("v1");
      mock.joinReceivers.get("ok")?.({});
      expect(link.noticeAttributionMode()).toBe("legacy");
      expect(modes).toEqual(["v1", "legacy"]);
    } finally { link.close(); }
  });
  it("advertises v1, waits for the echo, and reports a legacy rejoin", async () => {
    const modes: string[] = [];
    const link = new ServerLink("ws://test", "self", { personaId: "p", interAgentReplyBasis: "v1", onReplyBasisMode: mode => modes.push(mode) });
    try {
      expect(mock.lastChannelParams).toMatchObject({ inter_agent_reply_basis: "v1" });
      let resolved = false;
      const waiting = link.waitForReplyBasisMode().then(mode => { resolved = true; return mode; });
      await Promise.resolve(); expect(resolved).toBe(false);
      mock.joinReceivers.get("ok")?.({ inter_agent_reply_basis: "v1" });
      expect(await waiting).toBe("v1");
      mock.joinReceivers.get("ok")?.({}); expect(await link.waitForReplyBasisMode()).toBe("legacy");
      expect(modes).toEqual(["v1", "legacy"]);
    } finally { link.close(); }
  });
  it("cancels a pending negotiation without authorizing a send", async () => {
    const link = new ServerLink("ws://test", "self", { personaId: "p", interAgentReplyBasis: "v1" });
    try { const abort = new AbortController(); const waiting = link.waitForReplyBasisMode(abort.signal); abort.abort(); expect(await waiting).toBe("pending"); }
    finally { link.close(); }
  });
});

describe("delivery ACK reconnect through production ServerLink", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
    mock.joinReceivers.clear();
    mock.connected = true;
    mock.channelState = "joined";
    mock.onClose = null;
  });

  function setup({ identity = true } = {}) {
    let link!: ServerLink;
    const envelope = {
      version: "0", agent_id: "a.agent", persona: { id: "p", name: "P", sprite_set: "p" },
      display_name: "P", ts: "T", type: "inter_agent_message", state: "idle",
      payload: { to: "self", conversation_id: "cid", turn_number: 1, kind: "inform", body: "hi" },
      delivery_seq: 1,
    } as unknown as Envelope;
    let turnEnvelopes = [envelope];
    const delivered: Envelope[] = [];
    const runtime = createDeliveryAcknowledgementRuntime(
      seq => link.acknowledgeInterAgentDelivery(seq),
      { deliverySequencesForTurn: () => [1], deliveryEnvelopesForTurn: () => turnEnvelopes },
      // Antigravity builds its runtime without this callback.
      identity
        ? () => {
          const incarnation = link?.deliveryIncarnation() ?? null;
          return incarnation === null ? null : { incarnation, generation: link.deliveryGeneration() };
        }
        : undefined,
    );
    const options: ServerLinkOptions = runtime.withServerLinkOptions({
      personaId: "p",
      onInterAgentMessage: (received: Envelope) => {
        delivered.push(received);
        runtime.captureDelivery(received);
      },
    });
    link = new ServerLink("ws://x/wrapper", "a.agent", options);
    const joined = (incarnation: string, issuedSeq = 1) => {
      mock.connected = true;
      mock.channelState = "joined";
      mock.joinReceivers.get("ok")?.({
        delivery_resync: "skip-v1",
        inter_agent_delivery_incarnation: incarnation,
        delivery: {
          issued_seq: issuedSeq,
          acked_seq: 0,
          lost_count: 0,
          ...(issuedSeq === 0 ? {} : { pending_since: "T" }),
        },
      });
    };
    const disconnect = () => {
      mock.connected = false;
      mock.channelState = "closed";
      mock.onClose?.({ code: 1006 });
    };
    const joinedWith = (incarnation: string | null, delivery: Record<string, unknown>) => {
      mock.connected = true;
      mock.channelState = "joined";
      mock.joinReceivers.get("ok")?.({
        delivery_resync: "skip-v1",
        ...(incarnation === null ? {} : { inter_agent_delivery_incarnation: incarnation }),
        delivery: { lost_count: 0, ...delivery },
      });
    };
    const setTurnEnvelopes = (envelopes: Envelope[]) => {
      turnEnvelopes = envelopes;
    };
    const withSeq = (seq: number) => ({ ...envelope, delivery_seq: seq }) as unknown as Envelope;
    return { delivered, disconnect, envelope, joined, joinedWith, link, runtime, setTurnEnvelopes, withSeq };
  }

  it("replays the completed turn watermark after same-identity socket rejoin", async () => {
    const { disconnect, envelope, joined, link, runtime } = setup();
    try {
      joined("same", 0);
      expect(link.deliveryIncarnation()).toBe("same");
      emit("envelope", envelope);
      disconnect();
      expect(link.deliveryIncarnation()).toBeNull();
      runtime.withHostOptions({}).onTurnStart({ turnToken: "turn" });
      expect(mock.pushes.filter(push => push.event === "delivery_ack")).toEqual([]);

      joined("same");
      await Promise.resolve();
      expect(mock.pushes.filter(push => push.event === "delivery_ack").map(push => push.payload))
        .toEqual([expect.objectContaining({ delivery_seq: 1 })]);
    } finally {
      link.close();
    }
  });

  it("does not replay a pending old-identity watermark after replacement join", async () => {
    const { disconnect, envelope, joined, link, runtime } = setup();
    try {
      joined("old", 0);
      emit("envelope", envelope);
      disconnect();
      runtime.withHostOptions({}).onTurnStart({ turnToken: "turn" });

      joined("new");
      await Promise.resolve();
      expect(mock.pushes.filter(push => push.event === "delivery_ack")).toEqual([]);
    } finally {
      link.close();
    }
  });

  const ackedSeqs = (): unknown[] => mock.pushes
    .filter(push => push.event === "delivery_ack")
    .map(push => (push.payload as { delivery_seq: unknown }).delivery_seq);

  it("sends the outstanding watermark once per join across repeated same-identity rejoins", async () => {
    const { disconnect, envelope, joined, link, runtime } = setup();
    try {
      joined("same", 0);
      emit("envelope", envelope);
      disconnect();
      runtime.withHostOptions({}).onTurnStart({ turnToken: "turn" });
      joined("same");
      await Promise.resolve();
      expect(ackedSeqs()).toEqual([1]);

      // The server has not acknowledged that push when the socket drops again.
      mock.pushes = [];
      disconnect();
      joined("same");
      await Promise.resolve();
      expect(ackedSeqs()).toEqual([1]);
    } finally {
      link.close();
    }
  });

  it("sends one watermark when a rejoin baseline closes an out-of-order gap", async () => {
    const { disconnect, envelope, joined, link, runtime } = setup();
    try {
      joined("same", 0);
      (envelope as unknown as { delivery_seq: number }).delivery_seq = 2;
      emit("envelope", envelope);
      disconnect();
      runtime.withHostOptions({}).onTurnStart({ turnToken: "turn" });
      expect(ackedSeqs()).toEqual([]);

      mock.connected = true;
      mock.channelState = "joined";
      mock.joinReceivers.get("ok")?.({
        delivery_resync: "skip-v1",
        inter_agent_delivery_incarnation: "same",
        delivery: { issued_seq: 2, acked_seq: 1, lost_count: 0, pending_since: "T" },
      });
      await Promise.resolve();
      expect(ackedSeqs()).toEqual([2]);
    } finally {
      link.close();
    }
  });

  it("resends the watermark after a channel-only rejoin on an open socket", async () => {
    const { envelope, joined, link, runtime } = setup();
    try {
      joined("same", 0);
      emit("envelope", envelope);
      runtime.withHostOptions({}).onTurnStart({ turnToken: "turn" });
      expect(ackedSeqs()).toEqual([1]);

      // The channel errors and rejoins; the socket never closes.
      mock.pushes = [];
      emit("phx_error", {});
      joined("same");
      await Promise.resolve();
      expect(ackedSeqs()).toEqual([1]);
    } finally {
      link.close();
    }
  });

  it("starts a fresh sequence space when the rejoin reports a new incarnation", async () => {
    const { delivered, disconnect, envelope, joinedWith, link, runtime, setTurnEnvelopes, withSeq } = setup();
    try {
      joinedWith("old", { issued_seq: 2, acked_seq: 2 });
      (envelope as unknown as { delivery_seq: number }).delivery_seq = 3;
      emit("envelope", envelope);
      runtime.withHostOptions({}).onTurnStart({ turnToken: "old-turn" });
      expect(ackedSeqs()).toEqual([3]);

      // The server lost its ledger entry and restarted the sequence space.
      mock.pushes = [];
      disconnect();
      joinedWith("new", { issued_seq: 0, acked_seq: 0 });
      await Promise.resolve();
      expect(ackedSeqs()).toEqual([]);

      const fresh = withSeq(1);
      emit("envelope", fresh);
      expect(delivered.at(-1)).toBe(fresh);
      setTurnEnvelopes([fresh]);
      runtime.withHostOptions({}).onTurnStart({ turnToken: "new-turn" });
      expect(ackedSeqs()).toEqual([1]);
    } finally {
      link.close();
    }
  });

  it("keeps the received ledger across a same-incarnation rejoin", () => {
    const { delivered, disconnect, joinedWith, link, withSeq } = setup();
    try {
      joinedWith("same", { issued_seq: 0, acked_seq: 0 });
      emit("envelope", withSeq(1));
      expect(delivered).toHaveLength(1);

      disconnect();
      joinedWith("same", { issued_seq: 1, acked_seq: 0, pending_since: "T" });
      // A replaced ledger would request seq 1, received but not yet
      // dispatched, as missing.
      expect(mock.pushes.filter(push => push.event === "delivery_resync")).toEqual([]);
      emit("envelope", withSeq(1));
      expect(delivered).toHaveLength(1);
    } finally {
      link.close();
    }
  });

  it("keeps the ledger across a join that reports no incarnation", () => {
    const { delivered, disconnect, joinedWith, link, withSeq } = setup();
    try {
      joinedWith("old", { issued_seq: 0, acked_seq: 0 });
      emit("envelope", withSeq(1));
      disconnect();
      joinedWith(null, { issued_seq: 1, acked_seq: 0, pending_since: "T" });
      disconnect();
      joinedWith("old", { issued_seq: 1, acked_seq: 0, pending_since: "T" });
      expect(mock.pushes.filter(push => push.event === "delivery_resync")).toEqual([]);
      emit("envelope", withSeq(1));
      expect(delivered).toHaveLength(1);
    } finally {
      link.close();
    }
  });

  it("does not resync the replaced ledger's gap into the new incarnation", async () => {
    vi.useFakeTimers();
    const { delivered, joinedWith, link, withSeq } = setup();
    try {
      joinedWith("old", { issued_seq: 1, acked_seq: 1 });
      emit("envelope", withSeq(3));
      expect(delivered).toHaveLength(1);

      // Channel-only rejoin: the socket stays open, so nothing calls
      // DeliveryRecovery.disconnected() on the old ledger's gap timer.
      emit("phx_error", {});
      joinedWith("new", { issued_seq: 0, acked_seq: 0 });
      mock.pushes = [];
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mock.pushes.filter(push => push.event === "delivery_resync")).toEqual([]);
    } finally {
      link.close();
      vi.useRealTimers();
    }
  });

  it("admits a join-time ACK when a new incarnation continues the sequence", () => {
    const { disconnect, envelope, joinedWith, link, runtime } = setup({ identity: false });
    try {
      joinedWith("old", { issued_seq: 2, acked_seq: 2 });
      (envelope as unknown as { delivery_seq: number }).delivery_seq = 4;
      emit("envelope", envelope);
      runtime.withHostOptions({}).onTurnStart({ turnToken: "turn" });
      expect(ackedSeqs()).toEqual([]);

      // The server re-minted its incarnation but kept the sequence; the join
      // baseline closes the gap and the status callback acknowledges 4.
      disconnect();
      joinedWith("new", { issued_seq: 4, acked_seq: 3, pending_since: "T" });
      expect(ackedSeqs()).toEqual([4]);
      expect(mock.pushes.filter(push => push.event === "delivery_resync")).toEqual([]);
    } finally {
      link.close();
    }
  });

  it("drops a watermark beyond every sequence the current ledger has seen", async () => {
    const { delivered, disconnect, envelope, joinedWith, link, runtime, withSeq } = setup({ identity: false });
    try {
      joinedWith("old", { issued_seq: 2, acked_seq: 2 });
      (envelope as unknown as { delivery_seq: number }).delivery_seq = 3;
      emit("envelope", envelope);

      // An old-space input reaches its turn only after the new join. With no
      // identity callback the acknowledgement ledger cannot tell it is stale.
      disconnect();
      joinedWith("new", { issued_seq: 0, acked_seq: 0 });
      await Promise.resolve();
      mock.pushes = [];
      runtime.withHostOptions({}).onTurnStart({ turnToken: "late-old-turn" });
      expect(ackedSeqs()).toEqual([]);

      const fresh = withSeq(1);
      emit("envelope", fresh);
      expect(delivered.at(-1)).toBe(fresh);
    } finally {
      link.close();
    }
  });
});

describe("ServerLink — status line (issue 482)", () => {
  beforeEach(() => {
    mock.handlers.clear();
    mock.lastPush = null;
    mock.pushes = [];
  });

  const newLink = () => {
    const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
    mock.joinReceivers.get("ok")?.({ status_line: "v1" });
    return link;
  };

  describe("the status_line field of a directory entry", () => {
    const head = "# Reviewing\n\nissue 482";
    const valid = { head, truncated: false, bytes: Buffer.byteLength(head), updated_at: "2026-10-03T12:00:00.000001Z" };

    async function narrowed(statusLine: unknown): Promise<Record<string, unknown>> {
      const link = newLink();
      const pending = link.requestDirectory();
      mock.lastPush!.receivers.get("ok")!({
        agents: [{ agent_id: "peer.1", persona: {}, state: "idle", engine: "codex", status_line: statusLine }],
      });
      const {
        agents: [entry],
      } = await pending;
      return entry as unknown as Record<string, unknown>;
    }

    it("keeps a valid head with its flag, size and time", async () => {
      expect((await narrowed(valid)).status_line).toEqual(valid);
    });

    it("keeps a head cut at the limit, and an empty head when even the first grapheme did not fit", async () => {
      const atLimit = { head: "a".repeat(512), truncated: true, bytes: 16384, updated_at: "t" };
      const none = { head: "", truncated: true, bytes: 601, updated_at: "t" };

      expect((await narrowed(atLimit)).status_line).toEqual(atLimit);
      expect((await narrowed(none)).status_line).toEqual(none);
    });

    // Each malformed variant drops the field alone; the entry and its siblings
    // still reach the model.
    it.each([
      ["a head over 512 bytes", { ...valid, head: "a".repeat(513), truncated: true, bytes: 600 }],
      ["a head over 512 bytes of multibyte text", { ...valid, head: "あ".repeat(171), truncated: true, bytes: 600 }],
      ["a size smaller than its own head", { ...valid, bytes: 3 }],
      ["a size of zero", { ...valid, bytes: 0 }],
      ["a size over the stored limit", { ...valid, bytes: 16385 }],
      ["a fractional size", { ...valid, bytes: 21.5 }],
      ["a non-boolean truncated", { ...valid, truncated: "no" }],
      ["a missing truncated", { head: valid.head, bytes: valid.bytes, updated_at: valid.updated_at }],
      ["an empty head that is not truncated", { ...valid, head: "", truncated: false }],
      ["an escape character in the head", { ...valid, head: "x\u001b[31m", bytes: 10 }],
      ["a NUL in the head", { ...valid, head: "x\u0000y", bytes: 10 }],
      ["an empty updated_at", { ...valid, updated_at: "" }],
      ["a missing updated_at", { head: valid.head, truncated: false, bytes: valid.bytes }],
      ["a head that is not a string", { ...valid, head: 7 }],
      ["not an object", "# Reviewing"],
    ])("drops the field alone for %s", async (_name, statusLine) => {
      const entry = await narrowed(statusLine);

      expect(entry).not.toHaveProperty("status_line");
      expect(entry).toMatchObject({ agent_id: "peer.1", state: "idle", engine: "codex" });
    });

    it("lets newline and tab through", async () => {
      const text = { head: "a\n\tb", truncated: false, bytes: 4, updated_at: "t" };

      expect((await narrowed(text)).status_line).toEqual(text);
    });
  });

  describe("setStatusLine", () => {
    it("pushes status_line_set with the text and a flat version", () => {
      void newLink().setStatusLine("working");

      expect(mock.lastPush?.event).toBe("status_line_set");
      expect(mock.lastPush?.payload).toEqual({ text: "working", version: "0" });
    });

    it("resolves the stored size and never the text", async () => {
      const pending = newLink().setStatusLine("working");
      mock.lastPush!.receivers.get("ok")!({
        status_line: { bytes: 7, truncated: false, updated_at: "2026-10-03T12:00:00.000001Z" },
      });

      expect(await pending).toEqual({
        kind: "ok",
        status_line: { bytes: 7, truncated: false, updated_at: "2026-10-03T12:00:00.000001Z" },
      });
    });

    it("resolves null after a clear", async () => {
      const pending = newLink().setStatusLine("");
      mock.lastPush!.receivers.get("ok")!({ status_line: null });

      expect(await pending).toEqual({ kind: "ok", status_line: null });
    });

    it("carries the server's reason, with the sizes of a too-large line", async () => {
      const pending = newLink().setStatusLine("x");
      mock.lastPush!.receivers.get("error")!({ reason: "status_line_too_large", max_bytes: 16384, bytes: 16385 });

      expect(await pending).toEqual({
        kind: "error",
        reason: "status_line_too_large",
        max_bytes: 16384,
        bytes: 16385,
      });
    });

    it("resolves an error result on a timeout and queues nothing", async () => {
      const pending = newLink().setStatusLine("x");
      mock.lastPush!.receivers.get("timeout")!(undefined);

      expect(await pending).toEqual({ kind: "error", reason: "timeout" });
      expect(mock.pushes.filter((push) => push.event === "status_line_set")).toHaveLength(1);
    });

    it.each([
      ["a reply with no status_line", {}],
      ["a size that is not an integer", { status_line: { bytes: "7", truncated: false, updated_at: "t" } }],
      ["a missing truncated", { status_line: { bytes: 7, updated_at: "t" } }],
      ["a size of zero", { status_line: { bytes: 0, truncated: false, updated_at: "t" } }],
      ["an empty time", { status_line: { bytes: 7, truncated: false, updated_at: "" } }],
      ["a payload that is not an object", "ok"],
    ])("does not report success for %s", async (_name, payload) => {
      const pending = newLink().setStatusLine("x");
      mock.lastPush!.receivers.get("ok")!(payload);

      expect(await pending).toEqual({ kind: "error", reason: "unknown_error" });
    });

    it("reads an error payload without a reason as unknown_error", async () => {
      const pending = newLink().setStatusLine("x");
      mock.lastPush!.receivers.get("error")!({});

      expect(await pending).toEqual({ kind: "error", reason: "unknown_error" });
    });
  });

  describe("readStatusLine", () => {
    it("pushes status_line_get for the agent with a flat version", () => {
      void newLink().readStatusLine("peer.1");

      expect(mock.lastPush?.event).toBe("status_line_get");
      expect(mock.lastPush?.payload).toEqual({ agent_id: "peer.1", version: "0" });
    });

    it("resolves the full text, its size and time", async () => {
      const pending = newLink().readStatusLine("peer.1");
      mock.lastPush!.receivers.get("ok")!({ agent_id: "peer.1", text: "# full", bytes: 6, updated_at: "t" });

      expect(await pending).toEqual({
        kind: "ok",
        agent_id: "peer.1",
        status_line: { text: "# full", bytes: 6, updated_at: "t" },
      });
    });

    it("resolves null when the peer has no line or cleared it", async () => {
      const pending = newLink().readStatusLine("peer.1");
      mock.lastPush!.receivers.get("ok")!({ agent_id: "peer.1", status_line: null });

      expect(await pending).toEqual({ kind: "ok", agent_id: "peer.1", status_line: null });
    });

    it("accepts a text of exactly the size limit, with newlines, tabs and multibyte text", async () => {
      const edge = "a".repeat(16384);
      const rich = "# 見出し\n\n- 項目\tok";
      for (const text of [edge, rich]) {
        const pending = newLink().readStatusLine("peer.1");
        mock.lastPush!.receivers.get("ok")!({
          agent_id: "peer.1",
          text,
          bytes: Buffer.byteLength(text, "utf8"),
          updated_at: "t",
        });

        expect(await pending).toMatchObject({ kind: "ok", status_line: { text } });
      }
    });

    it.each([
      ["a size that does not match the text", { text: "abc", bytes: 4 }],
      ["a size over the limit", { text: "a".repeat(16385), bytes: 16385 }],
      ["an empty text", { text: "", bytes: 0 }],
      ["a vertical tab", { text: "a\u000bb", bytes: 3 }],
      ["an escape", { text: "a\u001b[31mb", bytes: 7 }],
      ["a DEL", { text: "a\u007fb", bytes: 3 }],
      ["a carriage return", { text: "a\rb", bytes: 3 }],
    ])("does not hand the model %s", async (_name, fields) => {
      const pending = newLink().readStatusLine("peer.1");
      mock.lastPush!.receivers.get("ok")!({ agent_id: "peer.1", updated_at: "t", ...fields });

      expect(await pending).toEqual({ kind: "error", reason: "unknown_error" });
    });

    it("refuses an answer about another agent", async () => {
      const pending = newLink().readStatusLine("peer.1");
      mock.lastPush!.receivers.get("ok")!({ agent_id: "peer.2", text: "x", bytes: 1, updated_at: "t" });

      expect(await pending).toEqual({ kind: "error", reason: "unknown_error" });
    });

    it("carries the server's reason, and times out as an error result", async () => {
      const refused = newLink().readStatusLine("peer.1");
      mock.lastPush!.receivers.get("error")!({ reason: "unknown_agent" });
      expect(await refused).toEqual({ kind: "error", reason: "unknown_agent" });

      const slow = newLink().readStatusLine("peer.1");
      mock.lastPush!.receivers.get("timeout")!(undefined);
      expect(await slow).toEqual({ kind: "error", reason: "timeout" });
    });
  });

  describe("status_line capability gating (issue 1347)", () => {
    const statusPushes = () =>
      mock.pushes.filter((p) => p.event === "status_line_set" || p.event === "status_line_get");

    it("fails immediately with not_connected while disconnected, mid-join, or closed without pushing", async () => {
      const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
      mock.joinReceivers.get("ok")?.({ status_line: "v1" });

      mock.channelState = "joining";
      expect(await link.setStatusLine("mid-join")).toEqual({ kind: "error", reason: "not_connected" });
      expect(await link.readStatusLine("peer.1")).toEqual({ kind: "error", reason: "not_connected" });

      mock.channelState = "closed";
      expect(await link.setStatusLine("closed")).toEqual({ kind: "error", reason: "not_connected" });
      expect(await link.readStatusLine("peer.1")).toEqual({ kind: "error", reason: "not_connected" });

      mock.channelState = "joined";
      mock.connected = false;
      expect(await link.setStatusLine("offline")).toEqual({ kind: "error", reason: "not_connected" });
      expect(await link.readStatusLine("peer.1")).toEqual({ kind: "error", reason: "not_connected" });

      mock.connected = true;
      link.close();
      expect(await link.setStatusLine("after-close")).toEqual({ kind: "error", reason: "not_connected" });
      expect(await link.readStatusLine("peer.1")).toEqual({ kind: "error", reason: "not_connected" });
      expect(statusPushes()).toEqual([]);
    });

    it("sends status_line_set and status_line_get only on a join that advertises status_line v1", async () => {
      const link = new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao" });
      const join = (reply: object) => mock.joinReceivers.get("ok")?.(reply);

      // Before any join reply has settled, capability is unsupported.
      expect(await link.setStatusLine("before")).toEqual({ kind: "error", reason: "status_line_unsupported" });
      expect(await link.readStatusLine("peer.1")).toEqual({ kind: "error", reason: "status_line_unsupported" });

      for (const reply of [{}, { status_line: "v2" }, { status_line: true }, { status_line: null }]) {
        join(reply);
        expect(await link.setStatusLine("old")).toEqual({ kind: "error", reason: "status_line_unsupported" });
        expect(await link.readStatusLine("peer.1")).toEqual({ kind: "error", reason: "status_line_unsupported" });
      }
      expect(statusPushes()).toEqual([]);

      join({ status_line: "v1" });
      const setPending = link.setStatusLine("working");
      expect(mock.lastPush?.event).toBe("status_line_set");
      mock.lastPush!.receivers.get("ok")!({
        status_line: { bytes: 7, truncated: false, updated_at: "2026-12-06T00:00:00Z" },
      });
      expect(await setPending).toMatchObject({ kind: "ok" });

      const readPending = link.readStatusLine("peer.1");
      expect(mock.lastPush?.event).toBe("status_line_get");
      mock.lastPush!.receivers.get("ok")!({ agent_id: "peer.1", status_line: null });
      expect(await readPending).toEqual({ kind: "ok", agent_id: "peer.1", status_line: null });
      expect(statusPushes().map((p) => p.event)).toEqual(["status_line_set", "status_line_get"]);
    });

    it.each([
      ["phx_error", () => emit("phx_error", {})],
      ["phx_close", () => emit("phx_close", {})],
      ["socket error", () => mock.onError?.()],
      ["socket close", () => mock.onClose?.({ code: 1006 })],
    ])("clears status_line capability on %s so a rolled-back rejoin stays gated", async (_label, trigger) => {
      const link = newLink();
      trigger();

      expect(await link.setStatusLine("after-drop")).toEqual({ kind: "error", reason: "status_line_unsupported" });
      expect(await link.readStatusLine("peer.1")).toEqual({ kind: "error", reason: "status_line_unsupported" });

      mock.joinReceivers.get("ok")?.({});
      expect(await link.setStatusLine("after-rollback")).toEqual({ kind: "error", reason: "status_line_unsupported" });
      expect(await link.readStatusLine("peer.1")).toEqual({ kind: "error", reason: "status_line_unsupported" });
      expect(statusPushes()).toEqual([]);
    });
  });
});

describe("self identity request failures", () => {
  it("returns unavailable when the request times out", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "self.agent", { personaId: "default" });
    try {
      const pending = link.requestSelfIdentity();
      expect(mock.lastPush?.event).toBe("directory_request");
      mock.lastPush!.receivers.get("timeout")!({});
      expect(await pending).toBeNull();
    } finally { link.close(); }
  });

  it("does not enqueue while the socket is connected but the channel is rejoining", async () => {
    const link = new ServerLink("ws://localhost:4000/wrapper", "self.agent", { personaId: "default" });
    try {
      mock.channelState = "joining";
      const count = mock.pushes.length;
      expect(await link.requestSelfIdentity()).toBeNull();
      expect(mock.pushes).toHaveLength(count);
    } finally { link.close(); mock.channelState = "joined"; }
  });
});


describe("permission sync deadlines and disconnected errors", () => {
  beforeEach(() => { mock.handlers.clear();mock.joinReceivers.clear();mock.pushes = []; });
  const sync = { version: "0", control: null, next: null };
  const setup = (onSync = vi.fn()) => new ServerLink("ws://x/wrapper", "deadline", {
    personaId: "p", permissionSync: { engine: "codex", onSync },
  });
  const join = (supported = true) => mock.joinReceivers.get("ok")?.({ permission_sync: supported });
  const referenced = (ref = mock.joinRef) => {
    for (const handler of mock.handlers.get("permission_sync") ?? []) {
      (handler as (...args: unknown[]) => void)(sync, "ref", ref);
    }
  };

  it("bounds the default initial wait, does not renew on rejoin, and recovers future waits only", async () => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});const link = setup();
    try {
      let ready = false;
      const first = link.waitForPermissionSync().then(() => { ready = true; }, error => error);
      expect(link.permissionSyncPending()).toBe(true);
      expect(PERMISSION_SYNC_TIMEOUT_MS).toBe(30_000);
      await vi.advanceTimersByTimeAsync(29_999);expect(ready).toBe(false);
      mock.onOpen?.();join();
      await vi.advanceTimersByTimeAsync(1);
      expect(await first).toBeInstanceOf(PermissionSyncTimeoutError);
      await expect(link.waitForPermissionSync()).rejects.toBeInstanceOf(PermissionSyncTimeoutError);
      referenced();await expect(link.waitForPermissionSync()).resolves.toBeUndefined();
      expect(ready).toBe(false);expect(vi.getTimerCount()).toBe(0);
    } finally { link.close();vi.useRealTimers(); }
  });

  it("rejects an existing waiter and removes its timer on full close", async () => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
    const link = setup(), waiting = link.waitForPermissionSync();
    const rejection = expect(waiting).rejects.toThrow("permission_sync_closed");
    try { link.close();await rejection;expect(vi.getTimerCount()).toBe(0); }
    finally { link.close();vi.useRealTimers(); }
  });

  it("rearms an early timer callback against the original monotonic deadline", async () => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const link = setup();let failure:unknown;
    void link.waitForPermissionSync().catch(error => { failure = error; });
    try {
      now.mockReturnValue(30_999.5);await vi.advanceTimersByTimeAsync(30_000);
      expect(failure).toBeUndefined();expect(vi.getTimerCount()).toBe(1);
      now.mockReturnValue(31_000);await vi.advanceTimersByTimeAsync(1);
      expect(failure).toBeInstanceOf(PermissionSyncTimeoutError);expect(vi.getTimerCount()).toBe(0);
    } finally { link.close();now.mockRestore();vi.useRealTimers(); }
  });

  it.each(["phx_error", "phx_close", "socket_error", "socket_close"])("invalidates a ready sync on %s", async event => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});const applied = vi.fn(), link = setup(applied);
    try {
      join();referenced();await link.waitForPermissionSync();
      if (event === "socket_error") mock.onError?.();
      else if (event === "socket_close") mock.onClose?.();
      else emit(event, {});
      let ready = false;void link.waitForPermissionSync().then(() => { ready = true; }, () => {});
      await Promise.resolve();expect(ready).toBe(false);
      referenced();expect(applied).toHaveBeenCalledTimes(1);
    } finally { link.close();vi.useRealTimers(); }
  });

  it("keeps current-join application ahead of release and rejects stale or reentrant application", async () => {
    const applied = vi.fn(() => { expect(link.permissionSyncPending()).toBe(true); });
    const link = setup(applied);
    try {
      join();referenced("old");expect(applied).not.toHaveBeenCalled();
      referenced();await link.waitForPermissionSync();
      mock.onError?.();join();applied.mockImplementation(() => { mock.onError?.(); });
      referenced();expect(link.permissionSyncPending()).toBe(true);
    } finally { link.close(); }
  });

  it("uses the monotonic deadline before late application and permits an expired legacy baseline", async () => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});const link = setup();
    try {
      join();const expired = link.waitForPermissionSync().catch(error => error);
      vi.spyOn(performance, "now").mockReturnValue(performance.now() + 30_001);
      referenced();expect(await expired).toBeInstanceOf(PermissionSyncTimeoutError);
      await link.waitForPermissionSync();
      vi.restoreAllMocks();mock.onError?.();const next = link.waitForPermissionSync().catch(error => error);
      await vi.advanceTimersByTimeAsync(30_000);expect(await next).toBeInstanceOf(PermissionSyncTimeoutError);
      join(false);await expect(link.waitForPermissionSync()).resolves.toBeUndefined();
    } finally { link.close();vi.restoreAllMocks();vi.useRealTimers(); }
  });

  it("never releases on application failure, including after expiry or on a mandatory legacy join", async () => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});const link = setup(vi.fn(() => { throw Error("private marker"); }));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      join();referenced();const failed = link.waitForPermissionSync().catch(error => error);
      await vi.advanceTimersByTimeAsync(30_000);expect(await failed).toBeInstanceOf(PermissionSyncTimeoutError);
      mock.onOpen?.();join();referenced();
      await expect(link.waitForPermissionSync()).rejects.toBeInstanceOf(PermissionSyncTimeoutError);
      emit("set_permission", { version: "0", revision: 1, sandbox: "read-only", network_access: false });
      join(false);await expect(link.waitForPermissionSync()).rejects.toBeInstanceOf(PermissionSyncTimeoutError);
      expect(stderr.mock.calls.flat().join("")).not.toContain("private marker");
    } finally { link.close();stderr.mockRestore();vi.useRealTimers(); }
  });

  it.each([
    [null, "payload"], [{version: 9}, "version"],
    [{version:"0",control:null,next:{}}, "control/next"],
    [{version:"0",control:{secret:"marker"},next:{}}, "control"],
    [{version:"0",control:{revision:0,requested:{sandbox:"read-only",network_access:false},status:"pending",constraints:{approval:"never",enforcement:"os"}},next:{secret:"marker"}}, "next"],
  ])("logs one rejected field without values", (payload, field) => {
    const link = setup(), stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      join();emit("permission_sync", payload);
      const lines = stderr.mock.calls.map(call => String(call[0]));
      expect(lines.filter(line => line.includes("permission_sync rejected"))).toEqual([`[kaoiro] permission_sync rejected: field=${field}\n`]);
      expect(lines.join("")).not.toContain("marker");expect(lines.join("")).not.toContain("secret");
    } finally { link.close();stderr.mockRestore(); }
  });

  it("expires before a late throwing application and never completes a closed legacy join", async () => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
    const link = setup(vi.fn(() => { throw Error("application failed"); }));
    try {
      join();let failure:unknown;void link.waitForPermissionSync().catch(error => { failure = error; });
      vi.spyOn(performance,"now").mockReturnValue(performance.now()+30_001);
      referenced();await Promise.resolve();expect(failure).toBeInstanceOf(PermissionSyncTimeoutError);
    } finally { link.close();vi.restoreAllMocks();vi.useRealTimers(); }
    let closed!:ServerLink;
    closed = new ServerLink("ws://x/wrapper","closed",{personaId:"p",permissionSync:{engine:"codex",onNegotiated:()=>closed.close()}});
    join(false);expect(closed.permissionSyncPending()).toBe(true);
    await expect(closed.waitForPermissionSync()).rejects.toThrow("permission_sync_closed");
  });

  it("defers an error on an open socket whose channel is not joined", () => {
    const link = new ServerLink("ws://x/wrapper","joining",{personaId:"p"});
    try { mock.connected=true;mock.channelState="joining";link.send(result("held"));expect(mock.pushes).toEqual([]);
      mock.channelState="joined";join();expect(mock.pushes).toHaveLength(1);
    } finally { link.close(); }
  });

  const result = (text: string, is_error = true) => ({ version:"0",agent_id:"deadline",display_name:"P",ext:{},persona:{id:"p",name:"P",sprite_set:"p"},ts:"T",state:"error",type:"result",payload:{text,is_error} }) as Envelope;
  it.each(["phx_error", "phx_close"])("holds the latest disconnected error through %s, flushes once, and clears only on close", event => {
    const link = new ServerLink("ws://x/wrapper", "deadline", {personaId:"p"});
    try {
      link.send(result("connected"));expect(mock.pushes).toHaveLength(1);
      mock.connected = false;link.send(result("old"));link.send(result("latest"));
      expect(mock.pushes).toHaveLength(1);
      link.send(result("success",false));link.send({...result("log"),type:"log"});
      expect(mock.pushes).toHaveLength(3);
      link.send({...result("state"),type:"state_change",state:"waiting_input",payload:{}});
      emit(event, {});mock.connected = true;
      join();join();
      const frames = mock.pushes.filter(push => push.event === "envelope").map(push => push.payload as Envelope);
      expect(frames.filter(frame => frame.type === "result" && frame.payload.is_error === true).map(frame => frame.payload.text)).toEqual(["connected","latest"]);
      expect(frames.at(-1)?.state).toBe("waiting_input");
      mock.connected = false;link.send(result("discard"));link.close();mock.connected = true;join();
      expect(mock.pushes.filter(push => (push.payload as Envelope).payload?.text === "discard")).toHaveLength(0);
    } finally { link.close(); }
  });
});

it("drops the whole permission decision for a malformed remember id", () => {
  mock.handlers.clear();
  const seen: unknown[] = [];
  new ServerLink("ws://x/wrapper", "a.agent", { personaId: "ao",
    onPermissionDecision: r => seen.push(r) });
  const once = { request_id: "p", allow: true };
  for (const remember of [null, 1, {}, false]) {
    emit("permission_decision", { ...once, remember });
  }
  emit("permission_decision", once);
  emit("permission_decision", { ...once, remember: "id" });
  expect(seen).toEqual([once, { ...once, remember: "id" }]);
});
