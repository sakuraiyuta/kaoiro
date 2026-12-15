import "./isolation.setup";
// @vitest-environment jsdom
// issue #176: what `restart` puts on the wire and how each result settles.
// Drives the real phoenix client; only the WebSocket is fake.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectKaoiro,
  RESTART_NOT_CONNECTED,
  RESTART_UNCONFIRMED,
  type KaoiroConnection,
} from "../src/lib/protocol";

type Frame = { event: string; payload: unknown };

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  /** How the server answers `restart`; null means it never replies. */
  static answer: { status: string; response: unknown } | null = null;
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState: number = FakeWebSocket.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: Frame[] = [];

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
    setTimeout(() => {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.({});
    }, 0);
  }

  send(data: string): void {
    const [joinRef, ref, topic, event, payload] = JSON.parse(data) as [
      string | null, string | null, string, string, unknown,
    ];
    this.sent.push({ event, payload });
    const body = event === "restart" ? FakeWebSocket.answer : { status: "ok", response: {} };
    if (body === null) return;
    setTimeout(() => {
      if (this.readyState !== FakeWebSocket.OPEN) return;
      this.onmessage?.({ data: JSON.stringify([joinRef, ref, topic, "phx_reply", body]) });
    }, 0);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  drop(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1006, reason: "" });
  }
}

// The host id holds a dot, so only the last one separates the agent suffix.
const AGENT = "lab.pc-1.abc123";
let conn: KaoiroConnection;

const joins = () => FakeWebSocket.instances.flatMap((ws) => ws.sent.filter((f) => f.event === "phx_join"));
const restarts = () => FakeWebSocket.instances.flatMap((ws) => ws.sent.filter((f) => f.event === "restart"));

async function settleSocket(): Promise<void> {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(5);
}

function restart(): { outcome: string | undefined } {
  const state: { outcome: string | undefined } = { outcome: undefined };
  conn.restart(AGENT).then(
    () => (state.outcome = "ok"),
    (error: Error) => (state.outcome = error.message),
  );
  return state;
}

beforeEach(() => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.answer = { status: "ok", response: {} };
  vi.useFakeTimers();
  conn = connectKaoiro(
    "ws://test/client",
    { onStatus: vi.fn(), onSnapshot: vi.fn(), onEnvelope: vi.fn(), onHosts: vi.fn() },
    { transport: FakeWebSocket, heartbeatIntervalMs: 60_000 },
  );
});

afterEach(() => {
  conn.disconnect();
  vi.useRealTimers();
});

describe("restart on the wire (issue #176)", () => {
  it("sends the owning host, the agent and the version once, and resolves on ok", async () => {
    await settleSocket();
    const sent = restart();
    await settleSocket();
    expect(sent.outcome).toBe("ok");
    expect(restarts()).toEqual([
      { event: "restart", payload: { host_id: "lab.pc-1", agent_id: AGENT, version: "0" } },
    ]);
  });

  it("rejects with the server's reason on a refusal", async () => {
    FakeWebSocket.answer = { status: "error", response: { reason: "agent_busy" } };
    await settleSocket();
    const sent = restart();
    await settleSocket();
    expect(sent.outcome).toBe("agent_busy");
  });

  it("reports a pushed request without a reply as unconfirmed and does not resend it", async () => {
    FakeWebSocket.answer = null;
    await settleSocket();
    const sent = restart();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sent.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sent.outcome).toBe(RESTART_UNCONFIRMED);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(restarts()).toHaveLength(1);
  });

  it("reports a connection lost after the push as unconfirmed, also once it has rejoined", async () => {
    FakeWebSocket.answer = null;
    await settleSocket();
    const sent = restart();
    expect(restarts()).toHaveLength(1);
    FakeWebSocket.instances[0]!.drop();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(joins()).toHaveLength(2);
    expect(sent.outcome).toBe(RESTART_UNCONFIRMED);
    expect(restarts()).toHaveLength(1);
  });

  it("refuses at once before the join, and sends nothing after it", async () => {
    const sent = restart();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.outcome).toBe(RESTART_NOT_CONNECTED);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(joins()).toHaveLength(1);
    expect(restarts()).toHaveLength(0);
  });

  it("refuses at once while disconnected, and sends nothing after the rejoin", async () => {
    await settleSocket();
    FakeWebSocket.instances[0]!.drop();
    const sent = restart();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.outcome).toBe(RESTART_NOT_CONNECTED);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(joins()).toHaveLength(2);
    expect(restarts()).toHaveLength(0);
  });
});
