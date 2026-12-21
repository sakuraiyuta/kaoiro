import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { AgentHost } from "../src/host.js";

const hosts: AgentHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function createHost() {
  const host = new AgentHost({ agent_id: "self.agent", display_name: "P",
    persona: { id: "p", name: "P", sprite_set: "p" },
    server_url: "ws://localhost:4000/wrapper" },
  { onState: () => {}, nativeContinuations: true });
  hosts.push(host);
  host.toolOrigins.begin("first");
  return host;
}

it.each(["retire", "interrupt", "close", "freeze", "reset", "rebind",
  "replace", "reject", "full"])("refuses an acquired origin after %s",
  async change => {
    const host = createHost();
    host.toolOrigins.bind("call", "first");
    expect(await host.resolveToolOrigin("call")).toBeDefined();
    if (change === "retire") host.toolOrigins.retire();
    if (change === "interrupt") await host.interrupt();
    if (change === "close") await host.close();
    if (change === "freeze") host.toolOrigins.freeze();
    if (change === "reset") host.toolOrigins.reset();
    if (change === "rebind") {
      host.toolOrigins.reset(); host.toolOrigins.begin("second");
      host.toolOrigins.bind("call", "second");
    }
    if (change === "replace") {
      host.toolOrigins.beginIndependent("second");
      host.toolOrigins.bind("call", "second");
    }
    if (change === "reject") host.toolOrigins.reject("call");
    if (change === "full") {
      for (let n = 0; n < 8192; n++)
        host.toolOrigins.bind(`fill-${n}`, "first");
    }
    expect(await host.resolveToolOrigin("call")).toBeUndefined();
  });

it("keeps a live independent origin beyond five seconds", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const host = createHost();
  host.toolOrigins.beginIndependent("independent");
  host.toolOrigins.bind("call", "independent");
  const origin = await host.resolveToolOrigin("call");
  expect(origin).toBeDefined();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await host.resolveToolOrigin("call")).toBe(origin);
});

it("rejects evidence returned after the acquisition deadline", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const host = createHost();
  host.toolOrigins.bind("call", "first");
  const resolve = host.toolOrigins.resolveBound.bind(host.toolOrigins);
  vi.spyOn(host.toolOrigins, "resolveBound").mockImplementation(async id => {
    const origin = await resolve(id);
    await vi.advanceTimersByTimeAsync(5000);
    return origin;
  });
  expect(await host.resolveToolOrigin("call")).toBeUndefined();
});

it("does not record a failed acquisition as success at capacity", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const host = createHost();
  host.toolOrigins.bind("call", "first");
  for (let n = 0; n < 8191; n++)
    host.toolOrigins.bind(`fill-${n}`, "first");
  const resolve = host.toolOrigins.resolveBound.bind(host.toolOrigins);
  let delayed = false;
  vi.spyOn(host.toolOrigins, "resolveBound").mockImplementation(async id => {
    const origin = await resolve(id);
    if (!delayed) {
      delayed = true;
      await vi.advanceTimersByTimeAsync(5000);
    }
    return origin;
  });
  expect(await host.resolveToolOrigin("call")).toBeUndefined();
  expect(await host.resolveToolOrigin("call")).toBeUndefined();
});

it("does not revive an early failed acquisition in a later turn", async () => {
  const host = createHost();
  const acquisition = host.resolveToolOrigin("call");
  host.toolOrigins.retire();
  expect(await acquisition).toBeUndefined();
  host.toolOrigins.begin("second");
  host.toolOrigins.bind("call", "second");
  expect(await host.resolveToolOrigin("call")).toBeUndefined();
});

it("bounds missing evidence even when reject is at capacity", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const host = createHost();
  for (let n = 0; n < 8192; n++)
    host.toolOrigins.bind(`fill-${n}`, "first");
  const acquisition = host.resolveToolOrigin("call");
  await vi.advanceTimersByTimeAsync(5000);
  expect(await acquisition).toBeUndefined();
  host.toolOrigins.reset(); host.toolOrigins.begin("second");
  host.toolOrigins.bind("call", "second");
  expect(await host.resolveToolOrigin("call")).toBeUndefined();
});

it("keeps the resolver's existing admission cap at 8192", async () => {
  const host = createHost();
  for (let n = 0; n < 8192; n++) {
    host.toolOrigins.bind(`fill-${n}`, "first");
    expect(await host.resolveToolOrigin(`fill-${n}`)).toBeDefined();
  }
  host.toolOrigins.reset(); host.toolOrigins.begin("second");
  host.toolOrigins.bind("overflow", "second");
  expect(await host.resolveToolOrigin("overflow")).toBeUndefined();
});
