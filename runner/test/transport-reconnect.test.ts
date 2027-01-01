import "../../scripts/test/fixtures/test-isolation.mjs";
import type { RunnerSessions, SessionMeta } from "@kaoiro/protocol";
import { ServerLink } from "@kaoiro/wrapper-core";
import { Channel } from "phoenix";
import { describe, expect, it, vi } from "vitest";
import { RunnerLink } from "../src/transport.js";
import { startPhoenixOutageServer } from "./phoenixOutageServer.js";
import type { OutageMode, WireEvent } from "./phoenixOutageServer.js";

// Production composition, nothing injected: RunnerLink and ServerLink build
// their sockets the way the runner and every wrapper do. A server restart
// (close 1012, or 1000 for a socket it could not drain) followed by a few
// seconds of refused, 502 or silent upgrades must end in a reconnect.
// `@kaoiro/wrapper-core` resolves to its built dist, so these tests exercise
// the artifact that ships.

const OUTAGE_MS = 3_000;

async function waitUntil(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return done();
}

const describeEvents = (events: WireEvent[]) =>
  events.map((e) => `${e.topic} ${e.event}`).join("\n");

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const register = { version: "0" as const, host_id: "outage-host",
  cwd_allowlist: [] };
type OutageServer = Awaited<ReturnType<typeof startPhoenixOutageServer>>;

async function withRunner(
  run: (server: OutageServer, link: RunnerLink) => Promise<void>,
  onStop = (_payload: unknown) => {},
) {
  const server = await startPhoenixOutageServer();
  const link = new RunnerLink(server.url("/runner"), register.host_id, {
    register, heartbeatMs: 60_000, logHeartbeats: () => false, onStop,
  });
  try {
    expect(await waitUntil(() => server.count("register") === 1, 5_000))
      .toBe(true);
    await run(server, link);
  } finally { link.close(); await server.close(); }
}

describe("session reports", () => {
  // external_size: 120 empty, 125 before the rows, 20 for truncated.
  const base = {
    version: "0", host_id: register.host_id, cwd: "/日1234567890",
    engine: "claude-code",
  } as const;
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    session_id: String(i).padStart(36, "0"),
    mtime: new Date(i * 1000).toISOString(),
  }));
  const large = "x".repeat(65_536);

  it("sends the newest prefix only on overflow", async () =>
    withRunner(async (server, link) => {
      const expected: RunnerSessions[] = [];
      const sizes = [[0, 653], [60, 220], [100, 156]] as const;
      for (const [length, count] of sizes) {
        const sessions = rows.map(row => length === 0 ? row :
          { ...row, summary: "あ".repeat(length) });
        const newest = sessions.slice(-count).reverse();
        link.sendSessions({ ...base, sessions });
        expected.push({ ...base, sessions: newest, truncated: true });
      }
      // Exactly 65,536 decoded bytes. JSON escapes do not count.
      // 116 + 654 * 100 + 17 for the summary field + 3 for its value.
      const last = { ...rows[653]!, summary: '"\\\n' };
      const exact = {
        ...base, cwd: "/日1", sessions: [...rows.slice(0, 653), last],
      };
      link.sendSessions(exact);
      expected.push(exact);
      for (const extra of [91, 92]) {
        const cwd = base.cwd + "x".repeat(extra);
        link.sendSessions({ ...base, cwd, sessions: rows });
        const sessions = rows.slice(extra === 91 ? -653 : -652).reverse();
        expected.push({ ...base, cwd, sessions, truncated: true });
      }
      expect(await waitUntil(() => server.count("sessions") === 6, 5000))
        .toBe(true);
      expect(server.events.filter(e => e.event === "sessions")
        .map(e => e.payload)).toEqual(expected);
    }));

  it("logs no summary, and sends and receives when the log fails", async () => {
    const lines: string[] = [];
    const output = vi.spyOn(process.stderr, "write").mockImplementation((line) => {
      lines.push(String(line));
      if (String(line).startsWith("runner: phoenix")) throw new Error("no log");
      return true;
    });
    const row = { session_id: "s", summary: "what somebody wrote" };
    const onStop = vi.fn();
    try {
      await withRunner(async (server, link) => {
        link.sendSessions({ ...base, sessions: [row, row], truncated: true });
        server.send("runner:outage-host", "stop");
        expect(await waitUntil(() => server.count("sessions") === 1 &&
          onStop.mock.calls.length === 1, 5_000)).toBe(true);
      }, onStop);
    } finally { output.mockRestore(); }
    expect(lines.join("")).toMatch(
      /push: runner:outage-host sessions \(\d+, \d+\) .*"sessions":"<2 items>"/);
    expect(lines.join("")).toContain('"<2 items>","truncated":true');
    expect(lines.join("")).not.toContain(row.summary);
  });

  it("sends only the newest row when its summary is too large", async () =>
    withRunner(async (server, link) => {
      const sessions = [rows[0]!, { ...rows[1]!, summary: large }];
      link.sendSessions({ ...base, sessions });
      expect(await waitUntil(() => server.count("sessions") === 1, 5000))
        .toBe(true);
      expect(server.events.find(e => e.event === "sessions")?.payload)
        .toEqual({ ...base, sessions: [rows[1]!], truncated: true });
    }));

  it("keeps ties stable and sheds only oversized metadata", async () =>
    withRunner(async (server, link) => {
      const { engine, ...plain } = base;
      const missing = { session_id: "missing" };
      const invalid = { session_id: "bad", mtime: "unknown" };
      const tie = { session_id: "tie", mtime: "1970-01-01T01:00:00+01:00" };
      const big = { session_id: "big", summary: large };
      const sessions = [
        missing, rows[0]!, invalid, tie, rows[1]!, big, { session_id: "later" },
      ];
      const pairs: [SessionMeta[], SessionMeta[]][] = [
        [sessions, [rows[1]!, rows[0]!, tie, missing, invalid]],
        [[{ ...rows[0]!, summary: large }], [rows[0]!]],
        [[{ ...big, mtime: large }], [{ session_id: "big" }]],
        [[{ session_id: large }], []],
      ];
      for (const [input] of pairs) {
        link.sendSessions({ ...plain, sessions: input });
      }
      expect(await waitUntil(() => server.count("sessions") === 4, 5000))
        .toBe(true);
      expect(server.events.filter(e => e.event === "sessions")
        .map(e => e.payload)).toEqual(pairs.map(([, kept]) =>
          ({ ...plain, sessions: kept, truncated: true })));
    }));

  it("reserves the flag on an empty list and logs a rejection once", async () =>
    withRunner(async (server, link) => {
      const output = vi.spyOn(process.stderr, "write");
      const original = Channel.prototype.push;
      const push = vi.spyOn(Channel.prototype, "push");
      try {
        const cwd = base.cwd + "x".repeat(65_536 - 140);
        link.sendSessions({ ...base, cwd: cwd + "x", sessions: rows });
        expect(push).not.toHaveBeenCalled();
        expect(output).toHaveBeenCalledWith(
          "runner: sessions envelope too large\n",
        );
        link.sendSessions({ ...base, cwd, sessions: rows });
        expect(await waitUntil(() => server.count("sessions") === 1, 5000))
          .toBe(true);
        expect(server.events.find(e => e.event === "sessions")?.payload)
          .toEqual({ ...base, cwd, sessions: [], truncated: true });
        push.mockImplementationOnce(function (this: Channel, ...args) {
          const sent = original.apply(this, args);
          vi.spyOn(sent, "receive").mockImplementation((status, callback) => {
            if (status === "error") callback({ reason: "private detail" });
            return sent;
          });
          return sent;
        });
        output.mockClear();
        link.sendSessions({ ...base, sessions: [] });
        expect(output.mock.calls.filter(([line]) =>
          String(line).startsWith("runner: sessions"))).toEqual([
          ["runner: sessions rejected by server\n"],
        ]);
        expect(push).toHaveBeenCalledTimes(2);
      } finally { push.mockRestore(); output.mockRestore(); }
    }));
});

describe("runner reconnect boundaries", () => {
  it("registers current settings once after a channel-only rejoin", async () =>
    withRunner(async (server, link) => {
      server.holdJoins();
      server.send("runner:outage-host", "phx_error");
      expect(await waitUntil(() => server.count("phx_join") === 2, 10_000))
        .toBe(true);
      const first = { ...register, cwd_allowlist: ["/first"] };
      const latest = { ...register, cwd_allowlist: ["/latest"] };
      link.updateRegister(first);
      link.updateRegister(latest);
      server.send("runner:outage-host", "phx_error");
      expect(await waitUntil(() => server.count("phx_join") === 3, 10_000))
        .toBe(true);
      link.updateRegister(latest);
      server.replyJoin(1);
      await delay(100);
      expect(server.count("register")).toBe(1);
      server.replyJoin(2);
      expect(await waitUntil(() => server.count("register") >= 2, 10_000))
        .toBe(true);
      await delay(100);
      expect(server.connections()).toBe(1);
      expect(server.events.filter(e => e.event === "register")
        .map(e => e.payload)).toEqual([register, latest]);
    }), 40_000);

  it.each(["error", "silent"] as const)("does not retry a %s register", async (reply) => {
    const realTimeout = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(
      ((callback: Parameters<typeof setTimeout>[0], ms?: number, ...args: unknown[]) =>
        Reflect.apply(realTimeout, globalThis, [callback, ms === 10_000 ? 150 : ms, ...args])) as typeof setTimeout,
    );
    const output = vi.spyOn(process.stderr, "write");
    const server = await startPhoenixOutageServer(() => ({}), reply);
    const link = new RunnerLink(server.url("/runner"), register.host_id, {
      register, heartbeatMs: 60_000, logHeartbeats: () => false,
    });
    try {
      expect(await waitUntil(() => server.count("register") === 1, 2_000)).toBe(true);
      await delay(400);
      expect(timer.mock.calls.filter(([, ms]) => ms === 10_000).length)
        .toBeGreaterThanOrEqual(2);
      expect(server.count("register")).toBe(1);
      expect(output.mock.calls.some(([line]) =>
        String(line).includes("runner: register rejected:"))).toBe(reply === "error");
    } finally { link.close(); await server.close(); timer.mockRestore(); output.mockRestore(); }
  });

  it("does not register again after the server closed its channel", async () =>
    withRunner(async (server) => {
      server.send("runner:outage-host", "phx_close");
      await delay(50);
      await server.outage("502", 0, 1000);
      expect(await waitUntil(() => server.connections() === 2, 2_000)).toBe(true);
      await delay(1_300);
      expect(server.count("register")).toBe(1);
      expect(server.count("phx_join")).toBe(1);
    }));

  it("close() ends the retries that follow a normal close", async () =>
    withRunner(async (server, link) => {
      const outage = server.outage("502", 500, 1000);
      await delay(200);
      link.close();
      await outage;
      await delay(1_300);
      expect(server.connections()).toBe(1);
    }));

  // The channel fails first, then the server ends the socket normally
  // (issue #914). A change made while the runner is down rides the retry.
  it("registers the latest payload once after a channel error and a normal close",
    async () => withRunner(async (server, link) => {
      const updated = { ...register, cwd_allowlist: ["/updated"] };
      server.send("runner:outage-host", "phx_error");
      await delay(50);
      const outage = server.outage("refuse", 500, 1000);
      await delay(200);
      link.updateRegister(updated);
      await outage;
      expect(await waitUntil(() => server.count("register") === 2, 10_000),
        describeEvents(server.events)).toBe(true);
      await delay(1_300);
      expect(server.events.filter((e) => e.event === "register")
        .map((e) => e.payload)).toEqual([register, updated]);
      expect(server.count("phx_join")).toBe(2);
    }), 30_000);

  it("registers no more often after Phoenix reopens on a heartbeat timeout",
    async () => {
      const realTimeout = globalThis.setTimeout;
      const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(
        ((callback: Parameters<typeof setTimeout>[0], ms?: number,
          ...args: unknown[]) => Reflect.apply(realTimeout, globalThis,
          [callback, ms === 30_000 ? 100 : ms, ...args])) as typeof setTimeout,
      );
      const output = vi.spyOn(process.stderr, "write");
      try {
        await withRunner(async (server) => {
          server.rejectJoins();
          server.silenceCurrentHeartbeats();
          server.send("runner:outage-host", "phx_error");
          expect(await waitUntil(() => server.connections() === 2,
            900)).toBe(true);
          expect(timer.mock.calls.some(([, ms]) => ms === 30_000)).toBe(true);
          expect(output.mock.calls.some(([line]) =>
            String(line).includes("code=1000"))).toBe(true);
          await delay(1_300);
          expect(server.count("register")).toBe(1);
          expect(server.connections()).toBe(2);
        });
      } finally { timer.mockRestore(); output.mockRestore(); }
    },
  );
});

async function startLink() {
  const server = await startPhoenixOutageServer((topic) =>
    topic.startsWith("wrapper:") ? { inter_agent_reply_basis: "v1" } : {},
  );
  const modes: string[] = [];
  const link = new ServerLink(server.url("/wrapper"), "outage-agent", {
    personaId: "p",
    interAgentReplyBasis: "v1",
    onReplyBasisMode: (mode) => modes.push(mode),
  });
  return { server, link, modes };
}

describe(`reconnect after a server restart (Node ${process.versions.node})`, () => {
  // After a 3 s outage Phoenix's next attempt lands about 1.3 s after the
  // server is back. 5 s stays short of the 7 s the handshake bound would take
  // to rescue a failed attempt, so the failure close is what passes here.
  it.each<[OutageMode, number, number]>([
    ["refuse", 5_000, 1012],
    ["502", 5_000, 1012],
    // The hung attempt ends only at the 10 s handshake bound.
    ["silent", 15_000, 1012],
    ["refuse", 5_000, 1000],
    ["502", 5_000, 1000],
    ["silent", 15_000, 1000],
  ])("RunnerLink recovers from %s within %i ms after %i", async (mode, recoveryMs, code) => {
    const server = await startPhoenixOutageServer();
    const link = new RunnerLink(server.url("/runner"), "outage-host", {
      register,
      heartbeatMs: 60_000,
      logHeartbeats: () => false,
    });
    try {
      expect(await waitUntil(() => server.count("register") === 1, 5_000)).toBe(true);
      await server.outage(mode, OUTAGE_MS, code);
      const recovered = await waitUntil(() => server.count("register") === 2, recoveryMs);
      expect(recovered, describeEvents(server.events)).toBe(true);
    } finally {
      link.close();
      await server.close();
    }
  }, 30_000);

  it.each([1012, 1000])("ServerLink rejoins after close %i and a refused outage, and its reply basis settles again", async (code) => {
    const { server, link, modes } = await startLink();
    try {
      expect(await waitUntil(() => modes.includes("v1"), 5_000)).toBe(true);
      await server.outage("refuse", OUTAGE_MS, code);
      const recovered = await waitUntil(
        () => server.count("phx_join", "wrapper:") === 2 && modes.at(-1) === "v1",
        5_000,
      );
      expect(recovered, `${modes.join(",")}\n${describeEvents(server.events)}`).toBe(true);
      expect(modes.slice(modes.indexOf("v1") + 1)).toContain("pending");
      expect(await link.waitForReplyBasisMode()).toBe("v1");
    } finally {
      link.close();
      await server.close();
    }
  }, 30_000);

  // The order seen in issue #1877: drained with 1012, back for a moment,
  // then dropped with 1000 by a second stop.
  it("ServerLink rejoins when a second stop follows its first rejoin", async () => {
    const { server, link, modes } = await startLink();
    const joins = () => server.count("phx_join", "wrapper:");
    try {
      expect(await waitUntil(() => modes.includes("v1"), 5_000)).toBe(true);
      await server.outage("502", 300, 1012);
      expect(await waitUntil(() => joins() === 2 && modes.at(-1) === "v1", 5_000)).toBe(true);
      await server.outage("refuse", 1_000, 1000);
      expect(await waitUntil(() => joins() === 3 && modes.at(-1) === "v1", 5_000),
        `${modes.join(",")}\n${describeEvents(server.events)}`).toBe(true);
      expect(await link.waitForReplyBasisMode()).toBe("v1");
    } finally {
      link.close();
      await server.close();
    }
  }, 30_000);
});
