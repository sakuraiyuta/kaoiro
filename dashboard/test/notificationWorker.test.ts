import "./isolation.setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Envelope } from "../src/lib/protocol";

const envelope: Envelope = {
  version: "0", agent_id: "a1", ts: "2026-06-16T00:00:00Z",
  type: "state", state: "waiting_input", display_name: "Agent",
};

class Worker extends EventTarget {
  state: ServiceWorkerState = "installing";
  setState(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe("hand-wait notification worker", () => {
  beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  async function setup(options: { permission?: NotificationPermission; constructorThrows?: boolean; register?: () => Promise<unknown> } = {}) {
    const worker = new Worker();
    const show = vi.fn().mockResolvedValue(undefined);
    const reg = { active: null as Worker | null, installing: worker, waiting: null, showNotification: show };
    const register = vi.fn(options.register ?? (() => Promise.resolve(reg)));
    const create = vi.fn(function () { if (options.constructorThrows !== false) throw new TypeError("unsupported"); });
    Object.assign(create, { permission: options.permission ?? "granted" });
    const play = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { serviceWorker: { register } });
    vi.stubGlobal("Notification", create);
    vi.stubGlobal("Audio", vi.fn(function () { return { volume: 0, play }; }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await import("../src/lib/notify");
    const { settings, setAgentTurnEnds } =
      await import("../src/lib/settings.svelte");
    settings.locale = "en";
    mod.registerNotificationWorker();
    return {
      settings, setAgentTurnEnds, mod, worker, reg, register,
      create, show, play, warn,
    };
  }

  it("mutes only turn ends, leaving requests and action markers audible", async () => {
    const s = await setup({ constructorThrows: false });
    s.settings.notifyTurnEnds = false;
    s.mod.notifyWait(envelope);
    expect(s.create).not.toHaveBeenCalled();
    expect(s.play).not.toHaveBeenCalled();
    for (const state of ["waiting_permission", "waiting_question"] as const) {
      s.mod.notifyWait({ ...envelope, state });
    }
    s.mod.notifyActionMarker("a1", "marker", "Peer", "Action", () => true);
    expect(s.create).toHaveBeenCalledTimes(3);
    for (const index of [1, 2]) {
      expect(s.create).toHaveBeenNthCalledWith(
        index, "Action requested - Agent", expect.anything(),
      );
    }
    expect(s.create).toHaveBeenLastCalledWith("Peer", expect.anything());
    expect(s.play).toHaveBeenCalledTimes(3);
  });

  it("checks the agent on activation and still delivers markers", async () => {
    const s = await setup();
    s.mod.notifyWait(envelope);
    await flush();
    s.setAgentTurnEnds("a1", false);
    s.mod.notifyWait(envelope);
    expect(s.create).toHaveBeenCalledOnce();
    expect(s.play).toHaveBeenCalledOnce();
    s.mod.notifyActionMarker("a1", "marker", "Peer", "Action", () => true);
    expect(s.play).toHaveBeenCalledTimes(2);
    s.reg.active = s.worker;
    s.worker.setState("activated");
    await flush();
    expect(s.show).toHaveBeenCalledExactlyOnceWith("Peer", expect.anything());
  });

  it("rechecks a muted turn end before worker delivery", async () => {
    const s = await setup();
    s.mod.notifyWait(envelope);
    await flush();
    s.settings.notifyTurnEnds = false;
    s.reg.active = s.worker;
    s.worker.setState("activated");
    await flush();
    expect(s.show).not.toHaveBeenCalled();
  });

  it("keeps the page constructor when it succeeds", async () => {
    const s = await setup({ constructorThrows: false });
    s.mod.notifyWait(envelope);
    await flush();
    expect(s.register).toHaveBeenCalledWith("/notification-worker/sw.js");
    expect(s.create).toHaveBeenCalledOnce();
    expect(s.create).toHaveBeenCalledWith("Turn ended - Agent", { body: "your turn", tag: "kaoiro:a1" });
    expect(s.show).not.toHaveBeenCalled();
    expect(s.play).toHaveBeenCalledOnce();
  });

  it.each([false, true])("resolves summaries at actual display (worker=%s)", async (worker) => {
    const s = await setup({ constructorThrows: worker });
    s.settings.notificationSummaryEnabled = true;
    let operator = true, current = true;
    const notify = () => s.mod.notifyWait(envelope, () => current,
      () => operator ? "masked preview" : undefined);
    notify();
    expect(s.create).toHaveBeenLastCalledWith("Turn ended - Agent",
      { body: "masked preview", tag: "kaoiro:a1" });
    if (worker) {
      await flush(); s.settings.notificationSummaryEnabled = false;
      s.reg.active = s.worker; s.worker.setState("activated"); await flush();
      expect(s.show).toHaveBeenLastCalledWith("Turn ended - Agent",
        { body: "your turn", tag: "kaoiro:a1" });
    }
    s.settings.notificationSummaryEnabled = false; notify(); await flush();
    expect((worker ? s.show : s.create).mock.lastCall?.[1].body).toBe("your turn");
    s.settings.notificationSummaryEnabled = true; operator = false;
    notify(); await flush();
    expect((worker ? s.show : s.create).mock.lastCall?.[1].body).toBe("your turn");
    const count = (worker ? s.show : s.create).mock.calls.length;
    current = false; notify(); await flush();
    expect((worker ? s.show : s.create).mock.calls.length).toBe(count);
  });

  it.each(["role", "wait"])("rechecks delayed %s changes", async (change) => {
    const s = await setup();
    let operator = true, current = true;
    s.settings.notificationSummaryEnabled = true;
    s.mod.notifyWait(envelope, () => current,
      () => operator ? "preview" : undefined);
    await flush();
    if (change === "role") operator = false; else current = false;
    s.reg.active = s.worker; s.worker.setState("activated"); await flush();
    if (change === "wait") expect(s.show).not.toHaveBeenCalled();
    else expect(s.show.mock.lastCall?.[1].body).toBe("your turn");
  });

  it("waits without blocking sound, then uses the same notification data", async () => {
    const s = await setup();
    expect(s.mod.notifyWait(envelope)).toBeUndefined();
    expect(s.play).toHaveBeenCalledOnce();
    await flush();
    expect(s.show).not.toHaveBeenCalled();
    s.reg.active = s.worker;
    s.worker.setState("activated");
    await flush();
    expect(s.show).toHaveBeenCalledExactlyOnceWith("Turn ended - Agent", { body: "your turn", tag: "kaoiro:a1" });
    expect(s.warn).not.toHaveBeenCalled();
  });

  it("observes an activating active worker even when another worker is installing", async () => {
    const s = await setup();
    const active = new Worker();
    active.setState("activating");
    s.reg.active = active;
    s.mod.notifyWait(envelope);
    await flush();
    active.setState("activated");
    await flush();
    expect(s.show).toHaveBeenCalledOnce();
  });

  it("expires independently and ignores a late activation", async () => {
    const s = await setup();
    s.mod.notifyWait(envelope);
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.warn).toHaveBeenCalledOnce();
    s.reg.active = s.worker;
    s.worker.setState("activated");
    await flush();
    expect(s.show).not.toHaveBeenCalled();
    s.mod.notifyWait(envelope);
    await flush();
    expect(s.show).toHaveBeenCalledOnce();
  });

  it("does not attach a worker listener when registration resolves after expiry", async () => {
    let resolveRegistration!: (value: unknown) => void;
    const deferred = new Promise((resolve) => { resolveRegistration = resolve; });
    const s = await setup({ register: () => deferred });
    const listen = vi.spyOn(s.worker, "addEventListener");
    s.mod.notifyWait(envelope);
    await vi.advanceTimersByTimeAsync(5000);
    resolveRegistration(s.reg);
    await flush();
    expect(listen).not.toHaveBeenCalled();
    expect(s.show).not.toHaveBeenCalled();
    expect(s.warn).toHaveBeenCalledOnce();
  });

  it("shows two pending alerts independently when activation arrives before their deadlines", async () => {
    const s = await setup();
    s.mod.notifyWait(envelope);
    s.mod.notifyWait({ ...envelope, agent_id: "a2" });
    await flush();
    await vi.advanceTimersByTimeAsync(4999);
    s.reg.active = s.worker;
    s.worker.setState("activated");
    await flush();
    expect(s.show).toHaveBeenCalledTimes(2);
    expect(s.show.mock.calls.map((call) => call[1].tag)).toEqual(["kaoiro:a1", "kaoiro:a2"]);
  });

  it.each(["default", "denied"] as const)("skips notifications when permission is %s", async (permission) => {
    const s = await setup({ permission });
    s.mod.notifyWait(envelope);
    await flush();
    expect(s.create).not.toHaveBeenCalled();
    expect(s.show).not.toHaveBeenCalled();
    expect(s.warn).not.toHaveBeenCalled();
    expect(s.play).toHaveBeenCalledOnce();
  });

  it("warns once when registration fails", async () => {
    const s = await setup({ register: () => Promise.reject(new Error("unavailable")) });
    s.mod.notifyWait(envelope);
    s.mod.notifyWait(envelope);
    await flush();
    expect(s.warn).toHaveBeenCalledOnce();
    expect(s.show).not.toHaveBeenCalled();
  });

  it("warns when registration has no worker", async () => {
    const s = await setup({ register: () => Promise.resolve({ active: null, installing: null, waiting: null }) });
    s.mod.notifyWait(envelope);
    await flush();
    expect(s.warn).toHaveBeenCalledOnce();
  });

  it("fails softly when registration throws synchronously", async () => {
    const s = await setup({ register: () => { throw new Error("unavailable"); } });
    s.mod.notifyWait(envelope);
    await flush();
    expect(s.warn).toHaveBeenCalledOnce();
    expect(s.play).toHaveBeenCalledOnce();
  });

  it("warns if the installing worker becomes redundant", async () => {
    const s = await setup();
    s.mod.notifyWait(envelope);
    await flush();
    s.worker.setState("redundant");
    await flush();
    expect(s.warn).toHaveBeenCalledOnce();
    expect(s.show).not.toHaveBeenCalled();
  });

  it("warns once when showNotification rejects", async () => {
    const s = await setup();
    s.reg.active = s.worker;
    s.worker.setState("activated");
    s.show.mockRejectedValue(new Error("denied"));
    s.mod.notifyWait(envelope);
    s.mod.notifyWait(envelope);
    await flush();
    expect(s.show).toHaveBeenCalledTimes(2);
    expect(s.warn).toHaveBeenCalledOnce();
  });

  it("fails softly without a service worker", async () => {
    const s = await setup();
    vi.stubGlobal("navigator", {});
    vi.resetModules();
    const mod = await import("../src/lib/notify");
    mod.registerNotificationWorker();
    mod.notifyWait(envelope);
    await flush();
    expect(s.warn).toHaveBeenCalledOnce();
    expect(s.play).toHaveBeenCalledOnce();
    expect(s.show).not.toHaveBeenCalled();
  });
});
