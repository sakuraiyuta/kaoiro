import "./isolation.setup";
// @vitest-environment jsdom
// issue #176: restarting one agent from its detail view. Mounts the real App,
// because the operator gate and the state of the request live there: a rejoin
// empties the agent table and remounts AgentDetail.
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../src/lib/i18n/index.svelte";
import {
  RESTART_NOT_CONNECTED,
  RESTART_UNCONFIRMED,
  type Envelope,
  type KaoiroHandlers,
} from "../src/lib/protocol";

type Reply = { agentId: string; resolve: () => void; reject: (error: Error) => void };

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
  restarts: [] as Reply[],
}));

vi.mock("../src/lib/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/protocol")>();
  return {
    ...actual,
    connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
      captured.handlers = handlers;
      return {
        disconnect: () => {},
        reconnect: () => {},
        notifyOnline: () => {},
        getRestoreCwd: async () => null,
        restart: (agentId: string) =>
          new Promise<void>((resolve, reject) => {
            captured.restarts.push({ agentId, resolve, reject });
          }),
      };
    },
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

const App = (await import("../src/App.svelte")).default;

const A = "host-a.a";
const B = "host-a.b";
const UNKNOWN = "再起動はすでに依頼された可能性があります";
const REPEAT = "もう一度再起動することがあります";

let component: object | null = null;
let confirm: ReturnType<typeof vi.fn<(text?: string) => boolean>>;

function agent(id: string, state: Envelope["state"]): Envelope {
  return {
    version: "0",
    agent_id: id,
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: id === A ? "あお" : "べに",
    ts: "2026-12-15T00:00:00Z",
    type: "state_change",
    state,
    payload: {},
    ext: { engine: "claude-code" },
  };
}

function snapshot(state: Envelope["state"] = "tool_running"): Record<string, Envelope> {
  return { [A]: agent(A, state), [B]: agent(B, "idle") };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await tick();
    flushSync();
  }
}

const handlers = () => captured.handlers!;
const button = () => document.querySelector<HTMLButtonElement>("button.restart");
const notice = () => document.querySelector(".restart-unconfirmed")?.textContent ?? null;
const errorLine = () => document.querySelector(".action-error")?.textContent ?? null;

async function open(id: string): Promise<void> {
  const name = id === A ? "あお" : "べに";
  document.querySelector<HTMLButtonElement>(`button[aria-label^="${name}"][aria-label$="の詳細を開く"]`)!.click();
  await settle();
}

async function switchAgent(): Promise<void> {
  document.querySelector<HTMLButtonElement>("button.agent-switch.next")!.click();
  await settle();
}

async function closeDetail(): Promise<void> {
  document.querySelector<HTMLButtonElement>("button.back")!.click();
  await settle();
}

async function click(): Promise<void> {
  button()!.click();
  await settle();
}

async function reply(index: number, reason?: string): Promise<void> {
  const request = captured.restarts[index]!;
  if (reason === undefined) request.resolve();
  else request.reject(new Error(reason));
  await settle();
}

async function live(state: Envelope["state"], id = A): Promise<void> {
  handlers().onEnvelope(agent(id, state));
  await settle();
}

async function mountApp(role: "operator" | "viewer" = "operator"): Promise<void> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => {
    if (captured.handlers === null) throw new Error("not connected yet");
  });
  handlers().onStatus("connected");
  if (role === "operator") handlers().onHosts?.([], false);
  handlers().onSnapshot(snapshot());
  await settle();
  await open(A);
}

/** The App side of a dropped and rejoined channel, one frame at a time. */
async function rejoin(): Promise<void> {
  handlers().onStatus("disconnected");
  await settle();
  expect(button()).toBeNull();
  handlers().onStatus("connected");
  handlers().onJoined?.();
  await settle();
  expect(document.querySelector("button.back")).toBeNull();
  handlers().onHosts?.([], false);
  handlers().onSnapshot(snapshot());
  await settle();
  expect(document.querySelector("button.back")).not.toBeNull();
}

beforeEach(() => {
  captured.handlers = null;
  captured.restarts = [];
  confirm = vi.fn<(text?: string) => boolean>(() => true);
  window.confirm = confirm;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => ({
    ok: true,
    status: 200,
    json: async () => (String(input).includes("/session/ticket") ? { ticket: "t-1" } : {}),
  })));
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("restart an agent from its detail view (issue #176)", () => {
  it("offers the button to a connected operator for a live agent only", async () => {
    await mountApp();
    expect(button()?.textContent?.trim()).toBe("エージェントを再起動");

    await live("disconnected");
    expect(button()).toBeNull();
    await live("idle");
    expect(button()).not.toBeNull();

    handlers().onStatus("disconnected");
    await settle();
    expect(button()).toBeNull();
  });

  it("hides it from a viewer, and from an operator who rejoins as a viewer", async () => {
    await mountApp("viewer");
    expect(document.querySelector("button.back")).not.toBeNull();
    expect(button()).toBeNull();

    handlers().onHosts?.([], false);
    await settle();
    expect(button()).not.toBeNull();
    handlers().onJoined?.();
    handlers().onSnapshot(snapshot());
    await settle();
    expect(document.querySelector("button.back")).not.toBeNull();
    expect(button()).toBeNull();
  });

  it.each(["idle", "tool_running"] as const)("asks first, then sends once: %s", async (state) => {
    await mountApp();
    await live(state);
    confirm.mockReturnValueOnce(false);
    await click();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.lastCall![0]).toContain("「あお」");
    expect(confirm.mock.lastCall![0]).toContain("モデルと effort は以前の値に戻ることがあります");
    expect(captured.restarts).toHaveLength(0);

    await click();
    expect(captured.restarts.map((r) => r.agentId)).toEqual([A]);
    expect(button()!.disabled).toBe(true);
    await click();
    expect(captured.restarts).toHaveLength(1);

    await reply(0);
    expect(button()!.disabled).toBe(false);
    expect(notice()).toBeNull();
    expect(errorLine()).toBeNull();
  });

  it("tells a refusal and an unsent request apart from a missing reply", async () => {
    await mountApp();
    await click();
    await reply(0, "agent_busy");
    expect(errorLine()).toBe("「あお」の再起動は拒否されました (agent_busy)");
    expect(notice()).toBeNull();
    expect(button()!.disabled).toBe(false);

    await click();
    await reply(1, RESTART_NOT_CONNECTED);
    expect(errorLine()).toContain("「あお」の再起動は依頼していません");
    expect(notice()).toBeNull();
    expect(button()!.disabled).toBe(false);

    await click();
    await reply(2, RESTART_UNCONFIRMED);
    expect(notice()).toContain(UNKNOWN);
    expect(errorLine()).toBeNull();
    expect(button()!.disabled).toBe(false);
  });

  it("keeps the missing reply on screen until a later request is acknowledged", async () => {
    await mountApp();
    await click();
    expect(confirm.mock.lastCall![0]).not.toContain(REPEAT);
    await reply(0, RESTART_UNCONFIRMED);
    await live("disconnected");
    expect(button()).toBeNull();
    expect(notice()).toContain(UNKNOWN);
    await live("idle");
    expect(notice()).toContain(UNKNOWN);

    await click();
    expect(confirm.mock.lastCall![0]).toContain(REPEAT);
    await reply(1, "agent_busy");
    expect(notice()).toContain(UNKNOWN);
    await click();
    await reply(2, RESTART_NOT_CONNECTED);
    expect(notice()).toContain(UNKNOWN);
    await click();
    await reply(3);
    expect(notice()).toBeNull();
    await click();
    expect(confirm.mock.lastCall![0]).not.toContain(REPEAT);
  });

  it("keeps the notice and the repeat warning across a rejoin of the open view", async () => {
    await mountApp();
    await click();
    await reply(0, RESTART_UNCONFIRMED);
    await rejoin();
    expect(notice()).toContain(UNKNOWN);
    await click();
    expect(confirm.mock.lastCall![0]).toContain(REPEAT);
    expect(captured.restarts.map((r) => r.agentId)).toEqual([A, A]);
  });

  it("keeps a pending request locked across a rejoin, then reports the missing reply", async () => {
    await mountApp();
    await click();
    await rejoin();
    expect(button()!.disabled).toBe(true);
    await reply(0, RESTART_UNCONFIRMED);
    expect(button()!.disabled).toBe(false);
    expect(notice()).toContain(UNKNOWN);
    expect(captured.restarts).toHaveLength(1);
  });

  it("keeps the lock and the notice with the agent the request started on", async () => {
    await mountApp();
    await click();
    await switchAgent();
    expect(button()!.disabled).toBe(false);
    await reply(0, RESTART_UNCONFIRMED);
    expect(notice()).toBeNull();
    await click();
    expect(captured.restarts.map((r) => r.agentId)).toEqual([A, B]);
    expect(confirm.mock.lastCall![0]).not.toContain(REPEAT);
    await switchAgent();
    expect(notice()).toContain(UNKNOWN);
    expect(button()!.disabled).toBe(false);
  });

  it("ends the notice when the view is closed, also for a result that arrives later", async () => {
    await mountApp();
    await click();
    await reply(0, RESTART_UNCONFIRMED);
    await closeDetail();
    await open(A);
    expect(notice()).toBeNull();

    await click();
    await closeDetail();
    await reply(1, RESTART_UNCONFIRMED);
    await open(A);
    expect(notice()).toBeNull();
    expect(button()!.disabled).toBe(false);
  });

  it("follows the UI language", async () => {
    await mountApp();
    await click();
    await reply(0, RESTART_UNCONFIRMED);
    setLocale("en");
    await settle();
    expect(button()!.textContent?.trim()).toBe("Restart agent");
    expect(notice()).toContain("may already have been requested");
    await click();
    expect(confirm.mock.lastCall![0]).toContain("may have run");
    expect(confirm.mock.lastCall![0]).toContain('Restart "あお"');
    await reply(1, "agent_busy");
    expect(errorLine()).toBe('Restart of "あお" was refused (agent_busy)');
  });
});
