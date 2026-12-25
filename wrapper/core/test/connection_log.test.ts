import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  STILL_DISCONNECTED_MS,
  STILL_DISCONNECTED_REPEAT_MS,
} from "../src/connection_log.js";
import { ServerLink } from "../src/transport.js";

type Factory = NonNullable<ConstructorParameters<typeof ServerLink>[3]>;

const JOINED = { delivery_resync: "skip-v1" };

/** A socket whose lifecycle callbacks the test fires by hand. */
function fakeSocket() {
  const on: Record<string, (event?: unknown) => void> = {};
  const channel = {
    state: "joining",
    on: (event: string, callback: () => void) => { on[event] = callback; },
    join: () => join,
    push: () => join,
    // Phoenix reports a local leave through the same phx_close binding.
    leave: () => on.phx_close?.(),
  };
  const join = {
    receive: (status: string, callback: (reply: unknown) => void) => {
      on[`join ${status}`] ??= callback;
      return join;
    },
  };
  const socket = {
    connect() {}, isConnected: () => false, channel: () => channel,
    disconnect: () => on.close?.({ code: 1005 }),
    onOpen: (callback: () => void) => { on.open = callback; },
    onError: (callback: () => void) => { on.error = callback; },
    onClose: (callback: () => void) => { on.close = callback; },
  };
  return { on, factory: (() => socket) as unknown as Factory };
}

let lines: string[];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  lines = [];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    lines.push(String(text).trim());
    return true;
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function start() {
  const { on, factory } = fakeSocket();
  const link = new ServerLink("ws://x/wrapper", "log-agent", { personaId: "p" }, factory);
  on["join ok"]!(JOINED);
  lines.length = 0;
  return { on, link };
}

it("reports a lost link, counts attempts while it lasts, and ends at the join", () => {
  const { on } = start();
  on.close!({ code: 1000 });
  expect(lines).toEqual(["[kaoiro] not connected to the server (close code 1000); retrying"]);

  on.close!({ code: 1006 });
  on.close!({ code: 1006 });
  vi.advanceTimersByTime(STILL_DISCONNECTED_MS - 1);
  expect(lines).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(lines[1]).toBe("[kaoiro] still not connected to the server after 60 s " +
    "(last close code 1006, 2 finished attempts since)");

  // An open socket whose join has not succeeded carries no traffic yet.
  on.open!();
  vi.advanceTimersByTime(STILL_DISCONNECTED_REPEAT_MS);
  expect(lines).toHaveLength(3);
  expect(lines[2]).toContain("after 660 s (last close code 1006, 2 finished attempts since)");

  on["join ok"]!(JOINED);
  expect(lines[3]).toBe("[kaoiro] joined the server after 660 s without a connection");
  vi.advanceTimersByTime(2 * STILL_DISCONNECTED_REPEAT_MS);
  expect(lines).toHaveLength(4);
});

it("starts a new count for the next loss", () => {
  const { on } = start();
  on.close!({ code: 1012 });
  on.close!({ code: 1006 });
  on["join ok"]!(JOINED);
  on.close!({ code: 1012 });
  vi.advanceTimersByTime(STILL_DISCONNECTED_MS);
  expect(lines.at(-1)).toContain("(last close code 1012, 0 finished attempts since)");
});

it("close() stops the reports without a word", () => {
  const { on, link } = start();
  on.close!({ code: 1006 });
  lines.length = 0;
  link.close();
  on.close!({ code: 1006 });
  vi.advanceTimersByTime(2 * STILL_DISCONNECTED_REPEAT_MS);
  expect(lines).toEqual([]);
});

it("a channel closed by the server is reported once and ends the reports", () => {
  const { on } = start();
  on.close!({ code: 1006 });
  lines.length = 0;
  on.phx_close!();
  on.close!({ code: 1000 });
  vi.advanceTimersByTime(2 * STILL_DISCONNECTED_REPEAT_MS);
  expect(lines).toEqual(["[kaoiro] the server closed this agent's channel; not rejoining"]);
});
