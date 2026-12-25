import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, expect, it } from "vitest";
import type { WrapperConfig } from "@kaoiro/agent-common";
import { createTestHost, type TestHost } from "./acp_fake.js";

const config: WrapperConfig = {
  agent_id: "a", persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P", server_url: "ws://unused",
};
const hosts: TestHost[] = [];
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 5));
  }
}
afterEach(async () => {
  for (const t of hosts.splice(0)) {
    for (const a of t.agys) a.exit(0);
    await t.host.close();
  }
});

it("loads history on a separate process and waits for exit before the turn", async () => {
  const t = createTestHost(config, { onState: () => {}, resumeSessionId: "s", closeGraceMs: 5_000 });
  hosts.push(t);
  t.onSpawn = a => { if (t.agys.length === 1) a.survivesTerm = true; };
  const history = new Promise<string[]>(resolve => t.host.scheduleHistoryReplay(async read => {
    resolve((await read()).logs.map(row => String(row.payload.text)));
  }));
  await t.host.send("next");
  await waitFor(() => t.signals.some(signal => signal.signal === "SIGTERM"));
  await new Promise(r => setTimeout(r, 30));
  expect(t.agys).toHaveLength(1);
  t.agys[0]!.exit(null, "SIGTERM");
  expect(await history).toEqual(["Restored history; original times are unavailable.", "previous"]);
  expect(t.agys[0]?.count("session/load")).toBe(1);
  expect(t.agys[0]?.count("session/prompt")).toBe(0);
  expect(t.agys[0]?.signalCode).not.toBeNull();
  await waitFor(() => t.agys.length === 2);
  expect(t.agys[1]?.count("session/load")).toBe(0);
});

it("does not spawn when there is no session", async () => {
  const t = createTestHost(config, { onState: () => {} });hosts.push(t);
  const result = new Promise<number>(resolve => t.host.scheduleHistoryReplay(async read => {
    resolve((await read()).logs.length);
  }));
  expect(await result).toBe(0);
  expect(t.agys).toHaveLength(0);
});

it("aborts a held load on interrupt and allows the next input", async () => {
  const t = createTestHost(config, { onState: () => {}, resumeSessionId: "s" });
  hosts.push(t);t.onSpawn = a => { a.hold.add("session/load"); };
  const result = new Promise<boolean>(resolve => t.host.scheduleHistoryReplay(async read => {
    try { await read(); resolve(false); } catch { resolve(true); }
  }));
  await waitFor(() => !!t.agys[0]?.count("session/load"));
  await t.host.interrupt();
  expect(await result).toBe(true);
  expect(t.agys[0]?.signalCode).not.toBeNull();
  t.onSpawn = () => {};
  await t.host.send("next");
  await waitFor(() => t.agys.length >= 2);
  expect(t.agys).toHaveLength(2);
});

it("times out a held load and lets the queued turn start", async () => {
  const t = createTestHost(config, {
    onState: () => {}, resumeSessionId: "s",
    setTimer: (callback, delay) => setTimeout(callback, delay === 30_000 ? 30 : delay),
  });
  hosts.push(t);t.onSpawn = a => { if (t.agys.length === 1) a.hold.add("session/load"); };
  const result = new Promise<boolean>(resolve => t.host.scheduleHistoryReplay(async read => {
    try { await read(); resolve(false); } catch { resolve(true); }
  }));
  await t.host.send("next");
  expect(await result).toBe(true);
  await waitFor(() => t.agys.length === 2);
  expect(t.agys[0]?.signalCode).not.toBeNull();
});

it("rejects a load error without blocking the next input", async () => {
  const t = createTestHost(config, { onState: () => {}, resumeSessionId: "s" });
  hosts.push(t);
  t.onSpawn = a => { if (t.agys.length === 1) a.failRequest.set("session/load", { code: -32603, message: "no" }); };
  const result = new Promise<boolean>(resolve => t.host.scheduleHistoryReplay(async read => {
    try { await read(); resolve(false); } catch { resolve(true); }
  }));
  await t.host.send("next");expect(await result).toBe(true);
  await waitFor(() => t.agys.length === 2);
  expect(t.agys[0]?.signalCode).not.toBeNull();
});

it("fails the load if the history process asks for permission", async () => {
  const t = createTestHost(config, { onState: () => {}, resumeSessionId: "s" });
  hosts.push(t);t.onSpawn = a => { a.hold.add("session/load"); };
  const result = new Promise<boolean>(resolve => t.host.scheduleHistoryReplay(async read => {
    try { await read(); resolve(false); } catch { resolve(true); }
  }));
  await waitFor(() => !!t.agys[0]?.count("session/load"));
  void t.agys[0]!.ask("p", "tool", { sessionId: "s" });
  expect(await result).toBe(true);
});

it("stops an active load when the host closes", async () => {
  const t = createTestHost(config, { onState: () => {}, resumeSessionId: "s" });
  hosts.push(t);t.onSpawn = a => { a.hold.add("session/load"); };
  const result = new Promise<boolean>(resolve => t.host.scheduleHistoryReplay(async read => {
    try { await read(); resolve(false); } catch { resolve(true); }
  }));
  await waitFor(() => !!t.agys[0]?.count("session/load"));
  await t.host.close();
  expect(await result).toBe(true);
  expect(t.agys[0]?.signalCode).not.toBeNull();
});
