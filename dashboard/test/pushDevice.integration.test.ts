import "./isolation.setup";
// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { expect, test, vi } from "vitest";
import { PushDevice } from "../src/lib/push.svelte";
import { setLocale } from "../src/lib/i18n/index.svelte";

const browser = vi.hoisted(() => {
  let subscription: object | null = null;
  const unsubscribe = vi.fn(async () => { subscription = null; return true; });
  const subscribe = vi.fn(async () =>
    (subscription = { endpoint: "https://example.invalid/push", unsubscribe }));
  return { subscribe, unsubscribe, getSubscription: async () => subscription };
});
vi.mock("../src/lib/notify", () => ({
  activeRegistration: async () => ({ pushManager: browser }),
}));
test("consent stays with the OAuth user and preferences follow the device", async () => {
  const consent = "kaoiro:push-consent:v1";
  let expires_at: number | null = null;
  const fetch = vi.fn(async (_url, options: RequestInit) => {
    if (options.method === "PUT") {
      expires_at = 100;
      return new Response(null, { status: 204 });
    }
    const registered = new Headers(options.headers).has("x-push-device");
    return Response.json({ public_key: "test", expires_at: registered ? expires_at : null });
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("crypto", webcrypto);
  const device = new PushDevice();
  device.open("first");
  await vi.waitFor(() => expect(device.available && !device.busy).toBe(true));
  expect(device.enabled).toBe(false);
  device.toggle();
  await vi.waitFor(() => expect(device.enabled).toBe(true));
  setLocale("ja");
  device.sync();
  await vi.waitFor(() => expect(fetch.mock.calls.some(([, options]) =>
    String(options.body).includes('"language":"ja"'))).toBe(true));
  device.stop();
  expires_at = null;
  device.open("first");
  await vi.waitFor(() => expect(device.enabled).toBe(true));
  expect(browser.subscribe).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem(consent)).toBe("first");
  device.open("second");
  await vi.waitFor(() => expect(device.busy).toBe(false));
  expect(device.enabled).toBe(false);
  expect(browser.unsubscribe).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem(consent)).toBeNull();
  device.open("first");
  await vi.waitFor(() => expect(device.busy).toBe(false));
  expect(device.enabled).toBe(false);
  expect(browser.subscribe).toHaveBeenCalledTimes(2);
  vi.unstubAllGlobals();
});
