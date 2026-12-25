import "./isolation.setup";
// @vitest-environment jsdom
import { mount, tick, unmount } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";
import { DEFAULT_SETTINGS, settings } from "../src/lib/settings.svelte";
import { NotificationPreviews } from "../src/lib/notificationPreview";
import { PushDevice } from "../src/lib/push.svelte";
const live = vi.hoisted(() => ({ h: null as KaoiroHandlers | null }));
const alerts = vi.hoisted(() => [] as {
  current: () => boolean; preview: () => string | undefined; push: boolean;
}[]);
vi.mock("../src/lib/notify", async original => ({
  ...(await original<typeof import("../src/lib/notify")>()),
  notifyWait: (_e: Envelope, current: () => boolean,
    preview: () => string | undefined, push: boolean) => alerts.push({ current, preview, push }),
}));
vi.mock("../src/lib/protocol", async original => ({
  ...(await original<typeof import("../src/lib/protocol")>()),
  connectKaoiro: (_url: string, h: KaoiroHandlers) => {
    live.h = h;
    return { disconnect() {}, reconnect() {}, notifyOnline() {} };
  },
  fetchPersonaManifest: async () => ({ kind: "unavailable" }),
  fetchAuthMethods: async () => ({ token: true, oauth: [] }),
}));
const App = (await import("../src/App.svelte")).default;
let app: object;
const settle = async () => {
  for (let i = 0; i < 12; i++) { await Promise.resolve(); await tick(); }
};
afterEach(async () => {
  if (app) await unmount(app);
  document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks();
});
it("wires gates, invalidation, role and generation", async () => {
  Object.assign(settings, DEFAULT_SETTINGS, { locale: "en" });
  vi.spyOn(PushDevice.prototype, "open").mockImplementation(function (this: PushDevice) {
    this.enabled = true;
  });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200,
    json: async () => ({ ticket: "test" }) })));
  Object.defineProperty(window, "matchMedia", { configurable: true,
    value: () => ({ matches: true, addEventListener() {},
      removeEventListener() {} }) });
  app = mount(App, { target: document.body }); await settle();
  const h = live.h!; h.onJoined?.(); h.onSnapshot({});
  h.onWrapperBuildInfoSnapshot?.({}, false); await settle();
  let seq = 0;
  const send = (state: string, type = "state_change", agent_id = "a") =>
    h.onEnvelope({ version: "0", agent_id, ts: "2026-12-25", seq: ++seq,
      type, state, payload: { kind: "assistant", text: "private preview" } });
  const handoff = () => {
    send("thinking"); send("thinking", "log"); send("waiting_input");
    return alerts.at(-1)!;
  };
  const storage = vi.spyOn(Storage.prototype, "setItem");
  const consoleText = (["log", "warn", "error", "info"] as const)
    .map(kind => vi.spyOn(console, kind).mockImplementation(() => {}));
  const a = handoff(); expect([a.current(), a.preview()])
    .toEqual([true, "private preview"]);
  expect(a.push).toBe(true);
  send("waiting_input"); expect(alerts.at(-1)).toBe(a);
  for (const invalidate of [
    () => h.onHistoryReset?.("a"), () => h.onHistoryReset?.("a", "replay"),
    () => h.onHistoryCleared?.("a", "s"),
    () => send("idle", "session_boundary"),
    () => h.onSessionResetStarted?.({ agent_id: "a", request_id: "r",
      mode: "new", origin: "operator" }),
    () => h.onSessionResetCompleted?.({ agent_id: "a", request_id: "r",
      mode: "new", to_session_id: "next" }),
    () => h.onAgentDeleted?.("a"), () => h.onJoinEnded?.(),
    () => { h.onHistory?.({}, {}, "epoch-one", false);
      h.onHistory?.({}, {}, "epoch-two", false); },
  ]) {
    h.onHistoryReplayComplete?.("a", "replay");
    const pending = handoff();
    const cleared = vi.spyOn(NotificationPreviews.prototype, "invalidate");
    invalidate(); expect(cleared).toHaveBeenCalled(); cleared.mockRestore();
    expect(pending.current()).toBe(false);
  }
  const old = handoff();
  const joined = vi.spyOn(NotificationPreviews.prototype, "invalidate");
  h.onJoined?.(); expect(joined).toHaveBeenCalled(); joined.mockRestore();
  expect([old.current(), old.preview()]).toEqual([false, undefined]);
  h.onSnapshot({}); await settle(); const viewer = handoff();
  expect(viewer.preview()).toBeUndefined();
  expect(viewer.push).toBe(false);
  h.onWrapperBuildInfoSnapshot?.({}, false); await settle();
  const noClear = vi.spyOn(NotificationPreviews.prototype, "invalidate")
    .mockImplementation(() => {});
  const generation = handoff(); h.onJoined?.();
  h.onSnapshot({ a: { version: "0", agent_id: "a", ts: "2026-12-25",
    type: "state_change", state: "waiting_input" } });
  expect(generation.current()).toBe(false); noClear.mockRestore();
  const last = handoff(); send("thinking"); send("waiting_input");
  expect(last.current()).toBe(false);
  const keep = vi.spyOn(NotificationPreviews.prototype, "invalidate")
    .mockImplementation(() => {});
  const previous = handoff(); vi.stubGlobal("confirm", () => true);
  document.querySelector<HTMLButtonElement>("header button.logout")!.click();
  await settle();
  const input = document.querySelector<HTMLInputElement>(
    'input[type="password"]')!;
  input.value = "test";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await tick(); document.querySelector("form")!.dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  live.h!.onSnapshot({ a: { version: "0", agent_id: "a", ts: "2026-12-25",
    type: "state_change", state: "waiting_input" } });
  expect(previous.current()).toBe(false); keep.mockRestore();
  expect(JSON.stringify(storage.mock.calls)).not.toContain("private preview");
  expect(JSON.stringify(consoleText.map(spy => spy.mock.calls)))
    .not.toContain("private preview");
  const ending = handoff();
  const ended = vi.spyOn(NotificationPreviews.prototype, "invalidate");
  await unmount(app); app = null!; expect(ended).toHaveBeenCalled();
  expect(ending.current()).toBe(false);
});
