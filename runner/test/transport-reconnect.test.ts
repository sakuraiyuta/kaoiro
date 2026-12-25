import "../../scripts/test/fixtures/test-isolation.mjs";
import { ServerLink } from "@kaoiro/wrapper-core";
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
) {
  const server = await startPhoenixOutageServer();
  const link = new RunnerLink(server.url("/runner"), register.host_id, {
    register, heartbeatMs: 60_000, logHeartbeats: () => false,
  });
  try {
    expect(await waitUntil(() => server.count("register") === 1, 5_000))
      .toBe(true);
    await run(server, link);
  } finally { link.close(); await server.close(); }
}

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
