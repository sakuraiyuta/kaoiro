import "./isolation.setup";
// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PushDevice } from "../src/lib/push.svelte";
import { DEFAULT_SETTINGS, setAgentTurnEnds, updateSettings } from "../src/lib/settings.svelte";

const consent = "kaoiro:push-consent:v1";
let subscription: { endpoint: string; unsubscribe: typeof unsubscribe } | null;
let registered: boolean;
let status: number;
let gate: Promise<void> | undefined;
const unsubscribe = vi.fn(async () => { subscription = null; return true; });
const browser = {
  getSubscription: async () => subscription,
  subscribe: async () => {
    await gate;
    return (subscription = { endpoint: "https://example.invalid/device", unsubscribe });
  },
};
vi.mock("../src/lib/notify", () => ({
  activeRegistration: async () => ({ pushManager: browser }),
}));
const write = vi.fn(async (_url: string, options: RequestInit) => {
  if (options.method === "PUT" || options.method === "DELETE") {
    registered = options.method === "PUT";
    return new Response(null, { status: 204 });
  }
  if (status === 503) return new Response(null, { status });
  if (status === 0) return Response.json({ state: "disabled" });
  const expiry = registered && new Headers(options.headers).has("x-push-device");
  return Response.json({ public_key: "key", expires_at: expiry ? 100 : null });
});
beforeEach(() => {
  subscription = null;
  registered = false;
  gate = undefined;
  status = 200;
  updateSettings({ ...DEFAULT_SETTINGS, locale: "en" });
  unsubscribe.mockClear();
  write.mockClear();
  localStorage.clear();
  vi.stubGlobal("fetch", write);
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => {
  setAgentTurnEnds("test.agent", true);
  updateSettings({ notifyTurnEnds: true });
  vi.unstubAllGlobals();
});

const idle = (device: PushDevice) => vi.waitFor(() => expect(device.busy).toBe(false));
async function open(enable = true) {
  const device = new PushDevice();
  device.open("operator");
  await idle(device);
  if (enable) {
    device.toggle();
    await idle(device);
    expect(device.enabled).toBe(true);
  }
  return device;
}

test.each([false, true])("opt-out removes consent and the row, unsubscribe failure=%s", async (fails) => {
  const device = await open();
  if (fails) unsubscribe.mockRejectedValueOnce(new Error("browser unavailable"));
  device.toggle();
  await idle(device);
  expect(device.enabled).toBe(false);
  expect(localStorage.getItem(consent)).toBeNull();
  expect(registered).toBe(false);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(Boolean(subscription)).toBe(fails);
});

test("logout removes the subscription and a new token login clears consent", async () => {
  const device = await open();
  device.stop();
  await vi.waitFor(() => expect(subscription).toBeNull());
  expect(localStorage.getItem(consent)).toBe("operator");
  device.stop(true);
  expect(localStorage.getItem(consent)).toBeNull();
});

test("an enrollment overtaken by logout sends no registration", async () => {
  const device = await open(false);
  let resolve!: () => void;
  gate = new Promise<void>((done) => { resolve = done; });
  device.toggle();
  await Promise.resolve();
  device.stop();
  resolve();
  await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
  expect(registered).toBe(false);
});

test("a subscription left when the logout tab closes is removed on open", async () => {
  const receivingTab = await open();
  receivingTab.reset();
  expect(receivingTab.enabled).toBe(false);
  expect(subscription).not.toBeNull();
  registered = false; // The server handled logout before the browser unsubscribed.
  const next = new PushDevice();
  next.open("another-operator");
  await idle(next);
  expect(subscription).toBeNull();
  expect(next.enabled).toBe(false);
  expect(registered).toBe(false);
});

test.each([0, 503])("status %s preserves the subscription and warns only with consent", async (code) => {
  await open();
  status = code;
  expect((await open(false)).warning).toBe(true);
  expect(unsubscribe).not.toHaveBeenCalled();
  localStorage.removeItem(consent);
  expect((await open(false)).warning).toBe(false);
});

test("turn-end choices reach the server", async () => {
  const device = await open();
  updateSettings({ notifyTurnEnds: false });
  setAgentTurnEnds("test.agent", false);
  device.sync();
  await idle(device);
  expect(JSON.parse(write.mock.calls.filter(([, req]) => req.method === "PUT").at(-1)![1].body as string))
    .toMatchObject({ turn_ends: false, excluded: ["test.agent"] });
});

test("only the same OAuth user can restore consent, and language changes sync", async () => {
  const device = await open();
  updateSettings({ locale: "ja" });
  device.sync();
  await idle(device);
  expect(write.mock.calls.some(([, req]) =>
    req.method === "PUT" && String(req.body).includes('"language":"ja"'))).toBe(true);
  device.stop();
  registered = false;
  device.open("operator");
  await idle(device);
  expect(device.enabled).toBe(true);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(consent)).toBe("operator");
  device.open("another-operator");
  await idle(device);
  expect(localStorage.getItem(consent)).toBeNull();
  device.open("operator");
  await idle(device);
  expect(device.enabled).toBe(false);
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  expect(write.mock.calls.filter(([, req]) => req.method === "PUT")).toHaveLength(3);
});
