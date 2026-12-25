import "./isolation.setup";
// @vitest-environment jsdom
// Exercise the default App -> AgentCard / AgentDetail wiring with pending
// records on a live state that has already advanced to tool_running.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";

const captured = vi.hoisted(() => ({ handlers: null as KaoiroHandlers | null }));

vi.mock("../src/lib/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/protocol")>();
  return {
    ...actual,
    connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
      captured.handlers = handlers;
      return {
        disconnect: () => {}, reconnect: () => {}, notifyOnline: () => {},
        sendInstruction: () => {}, sendInterrupt: () => {}, stop: async () => {},
        restore: async () => {}, deleteAgent: async () => {}, renameAgent: async () => {},
      };
    },
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

const App = (await import("../src/App.svelte")).default;
const { settings, setAgentTurnEnds } =
  await import("../src/lib/settings.svelte");
let component: object | null = null;

function agent(agentId: string, name: string, state = "tool_running", pending: boolean | "question" = false): Envelope {
  return {
    version: "0", agent_id: agentId,
    persona: { id: agentId, name, sprite_set: agentId }, display_name: name,
    ts: "2026-09-27T00:00:00Z", type: "state_change", state, payload: {},
    ...(pending === true
      ? { ext: { pending_permission: { request_id: `req-${agentId}`, tool_name: "request_session_reset" } } }
      : pending === "question"
        ? { ext: { pending_question: { request_id: `q-${agentId}`, questions: [] } } }
        : { ext: {} }),
  } as unknown as Envelope;
}

async function mountApp(): Promise<KaoiroHandlers> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => { if (captured.handlers === null) throw new Error("not connected"); });
  return captured.handlers!;
}

beforeEach(() => {
  captured.handlers = null;
  settings.notifyTurnEnds = true;
  settings.notificationSoundEnabled = true;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/session/ticket")) return { ok: true, status: 200, json: async () => ({ ticket: "t-1" }) };
    return { ok: true, status: 200, json: async () => ({}) };
  }));
  Object.defineProperty(window, "matchMedia", { configurable: true, value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function escalation(sender: string, seq: number): Envelope {
  return {
    ...agent(sender, "Sender"),
    type: "inter_agent_message",
    seq,
    payload: {
      kind: "escalate-to-user", to: "b", conversation_id: `case-${seq}`,
      turn_number: sender === "server" ? 0 : 1, body: "private decision",
    },
  } as Envelope;
}

function notificationSpy(worker = false) {
  const page = vi.fn(function () {
    if (worker) throw new TypeError("worker only");
  });
  vi.stubGlobal("Notification", Object.assign(page, { permission: "granted" }));
  const play = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("Audio", vi.fn(function () { return { play }; }));
  return { page, play };
}

describe("live notification kinds", () => {
  it.each([true, false])("mutes one ID until deletion (%s)", async sound => {
    const { page, play } = notificationSpy();
    const h = await mountApp();
    h.onHosts?.([]);
    settings.notificationSoundEnabled = sound;
    const x = agent("x", "X");
    const y = { ...x, agent_id: "y", display_name: "Y" };
    h.onSnapshot({ x, y });
    setAgentTurnEnds("x", false);
    h.onEnvelope({ ...x, state: "disconnected" });
    h.onSnapshot({});
    h.onSnapshot({ x, y });
    for (const state of ["waiting_permission", "waiting_question"] as const) {
      h.onEnvelope(x);
      h.onEnvelope({ ...x, state: "waiting_input" });
      expect(page).not.toHaveBeenCalled();
      expect(play).not.toHaveBeenCalled();
      h.onEnvelope({ ...x, state });
      h.onEnvelope(escalation("x", state === "waiting_question" ? 2 : 1));
      h.onEnvelope(y);
      h.onEnvelope({ ...y, state: "waiting_input" });
      expect(page).toHaveBeenCalledTimes(3);
      expect(page).toHaveBeenLastCalledWith(
        "ターン終了 - Y", expect.anything(),
      );
      expect(play).toHaveBeenCalledTimes(sound ? 3 : 0);
      page.mockClear();
      play.mockClear();
    }
    h.onSnapshot({});
    localStorage.setItem("kaoiro:turn-end-muted:v1:other", "1");
    expect(localStorage.getItem("kaoiro:turn-end-muted:v1:x")).toBe("1");
    h.onAgentDeleted?.("x");
    expect(localStorage.getItem("kaoiro:turn-end-muted:v1:x")).toBeNull();
    expect(localStorage.getItem("kaoiro:turn-end-muted:v1:other")).toBe("1");
    h.onEnvelope({ ...x, state: "waiting_input" });
    expect(page).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledTimes(sound ? 1 : 0);
  });

  it.each([true, false])("alerts even after a muted wait (%s)", async enabled => {
    const { page, play } = notificationSpy();
    const h = await mountApp();
    settings.notifyTurnEnds = enabled;
    h.onSnapshot({ a: agent("a", "A", "waiting_question") });
    expect(page).not.toHaveBeenCalled();
    for (const state of ["waiting_permission", "waiting_question"]) {
      h.onEnvelope(agent("a", "A"));
      h.onEnvelope(agent("a", "A", "waiting_input"));
      expect(page).toHaveBeenCalledTimes(enabled ? 1 : 0);
      h.onEnvelope(agent("a", "A", state));
      h.onEnvelope(agent("a", "A", state));
      expect(page).toHaveBeenCalledTimes(enabled ? 2 : 1);
      expect(page).toHaveBeenLastCalledWith("操作依頼 - A", expect.anything());
      expect(play).toHaveBeenCalledTimes(enabled ? 2 : 1);
      page.mockClear();
      play.mockClear();
    }
  });

  it("alerts once per live request, separately from the wait", async () => {
    const { page, play } = notificationSpy();
    const h = await mountApp();
    h.onEnvelope(escalation("a", 1));
    h.onHosts?.([]);
    h.onSnapshot({ a: agent("a", "A"), b: agent("b", "B") });
    h.onHistory?.({ a: [escalation("a", 2)] }, {});
    h.onHistoryReset?.("a", "replay");
    h.onHistoryReplayEnvelope?.("a", escalation("a", 3));
    h.onEnvelope(escalation("server", 4));
    const ordinary = escalation("a", 5);
    h.onEnvelope({
      ...ordinary,
      payload: { ...ordinary.payload, kind: "inform" },
    });
    expect(play).not.toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
    const first = escalation("a", 6);
    h.onEnvelope(first);
    h.onEnvelope(first);
    h.onEnvelope(escalation("a", 7));
    expect(page).toHaveBeenCalledTimes(2);
    expect(page).toHaveBeenCalledWith("操作依頼 - A", {
      body: "エージェントが判断を求めています",
    });
    h.onHistoryReplayComplete?.("a", "replay");
    h.onEnvelope(agent("a", "A", "waiting_input"));
    expect(page).toHaveBeenLastCalledWith("ターン終了 - A", expect.anything());
    expect(play).toHaveBeenCalledTimes(3);
  });

  it.each(["keep", "downgrade", "logout"])(
    "checks the session before worker display (%s)", async change => {
      const { page } = notificationSpy(true);
      const show = vi.fn().mockResolvedValue(undefined);
      let activate!: () => void;
      const ready = new Promise(resolve => {
        const active = Object.assign(new EventTarget(), { state: "activated" });
        activate = () => resolve({ active, showNotification: show });
      });
      vi.stubGlobal("navigator", {
        ...navigator, serviceWorker: { register: () => ready },
      });
      const h = await mountApp();
      h.onHosts?.([]);
      h.onEnvelope(escalation("a", 1));
      h.onEnvelope(agent("a", "A", "waiting_input"));
      expect(page).toHaveBeenCalledTimes(2);
      if (change === "downgrade") h.onJoined?.();
      if (change === "logout") {
        vi.stubGlobal("confirm", () => true);
        document.querySelector<HTMLButtonElement>("button.logout")!.click();
        await tick();
      }
      activate();
      await new Promise(resolve => setTimeout(resolve, 0));
      // A rejoin changes the generation as well as the role.
      expect(show.mock.calls.map(call => call[0])).toEqual(
        change === "keep" ? ["操作依頼 - Sender", "ターン終了 - A"]
          : [],
      );
    },
  );
});

describe("default App pending attention wiring (issue #421)", () => {
  it("lights Hisui's card badge and Chloe's blindspot, clears on settle, and excludes Hisui when selected", async () => {
    const handlers = await mountApp();
    handlers.onHosts?.([]);
    handlers.onSnapshot({
      "host.chloe": agent("host.chloe", "クロエ", "waiting_input"),
      "host.hisui": agent("host.hisui", "ひすい", "tool_running", true),
    });
    await tick();

    const hisuiCard = [...document.querySelectorAll("article.card")]
      .find((card) => card.textContent?.includes("ひすい"));
    expect(hisuiCard?.querySelector(".badge")).not.toBeNull();

    const chloeCard = [...document.querySelectorAll("article.card")]
      .find((card) => card.textContent?.includes("クロエ"));
    chloeCard?.querySelector<HTMLButtonElement>('button[aria-label$="の詳細を開く"]')?.click();
    await tick();
    expect(document.querySelector("button.blindspot")?.textContent).toContain("他に 1 体が要対応");
    expect(document.querySelector("button.blindspot")?.getAttribute("data-tone")).toBe("waiting_permission");

    handlers.onEnvelope(agent("host.hisui", "ひすい", "tool_running", false));
    await tick();
    expect(document.querySelector("button.blindspot")).toBeNull();

    handlers.onEnvelope(agent("host.hisui", "ひすい", "tool_running", true));
    await tick();
    document.querySelector<HTMLButtonElement>('button.chip[title^="ひすい"]')?.click();
    await tick();
    expect(document.querySelector("button.blindspot")).toBeNull();
  });

  it("does not light attention for tool_running without a pending record", async () => {
    const handlers = await mountApp();
    handlers.onHosts?.([]);
    handlers.onSnapshot({ "host.hisui": agent("host.hisui", "ひすい", "tool_running", false) });
    await tick();
    expect(document.querySelector(".badge")).toBeNull();
  });

  it("also lights attention for a pending question while live state is tool_running", async () => {
    const handlers = await mountApp();
    handlers.onHosts?.([]);
    handlers.onSnapshot({ "host.hisui": agent("host.hisui", "ひすい", "tool_running", "question") });
    await tick();
    expect(document.querySelector(".badge")).not.toBeNull();
  });
});
