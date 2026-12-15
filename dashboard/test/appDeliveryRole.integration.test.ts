import "./isolation.setup";
// @vitest-environment jsdom
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
  getRestoreCwd: vi.fn<(id: string) => Promise<string | null>>(),
}));

vi.mock("../src/lib/protocol", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/protocol")>();
  return {
    ...actual,
    connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
      captured.handlers = handlers;
      return {
        disconnect: () => {},
        reconnect: () => {},
        notifyOnline: () => {},
        getRestoreCwd: captured.getRestoreCwd,
        sendInstruction: () => {},
        sendInterrupt: () => {},
        stop: async () => {},
        restore: async () => {},
        deleteAgent: async () => {},
        renameAgent: async () => {},
        setPermission: async () => null,
      };
    },
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

const App = (await import("../src/App.svelte")).default;

let component: object | null = null;

function switchCapableEnvelope(): Envelope {
  return {
    version: "0",
    agent_id: "host-a.p",
    persona: { id: "p", name: "あお", sprite_set: "p" },
    display_name: "あお",
    ts: "2026-09-06T00:00:00Z",
    type: "state_change",
    state: "idle",
    payload: {},
    ext: {
      cwd: "/launch",
      engine: "codex",
      delivery_policy: { policy: "on", revision: 1, applied_revision: 1, confirmed: true, pending: false, wrapper_support: true, mechanisms: { operator_early: "none", inter_agent_early: "steer", inter_agent_yield: "none" } },
      permission: {
        sandbox: "workspace-write",
        approval: "never",
        enforcement: "os",
      },
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: true,
        supports_permission_switch: true,
      },
    },
  } as unknown as Envelope;
}

async function mountApp(): Promise<KaoiroHandlers> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => {
    if (captured.handlers === null) throw new Error("not connected yet");
  });
  return captured.handlers!;
}

async function openDetailFromGrid(): Promise<void> {
  const openButton = document.querySelector<HTMLButtonElement>(
    'button[aria-label$="の詳細を開く"]',
  );
  expect(openButton).not.toBeNull();
  openButton!.click();
  await tick();
}

beforeEach(() => {
  captured.handlers = null;
  captured.getRestoreCwd.mockReset().mockResolvedValue("/launch");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/session/ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "t-1" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }),
  );
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});


function policyCheckbox() { return document.querySelector<HTMLInputElement>('.delivery-policy input[type="checkbox"]'); }
async function ready(operator: boolean) {
  const h = await mountApp(); h.onStatus("connected"); h.onJoined?.(); h.onDeliveryPolicyControl?.(true);
  if (operator) h.onHosts?.([], false);
  h.onSnapshot({ "host-a.p": switchCapableEnvelope() }); await tick(); await openDetailFromGrid(); return h;
}
it("operator sees control; a viewer never receives it despite a valid API marker", async () => {
  const h = await ready(true); expect(policyCheckbox()).not.toBeNull();
  h.onJoined?.(); h.onDeliveryPolicyControl?.(true); h.onSnapshot({ "host-a.p": switchCapableEnvelope() }); await tick();
  expect(policyCheckbox()).toBeNull(); expect(document.querySelector('.delivery-policy')?.textContent).toContain("保存設定: on");
});

function paths() {
  return Array.from(document.querySelectorAll(".cc-cwd"), el => el.textContent);
}

function holdRead() {
  let resolve!: (value: string) => void;
  const pending = new Promise<string>(done => { resolve = done; });
  captured.getRestoreCwd.mockReturnValueOnce(pending);
  return resolve;
}

it("reads the launch path once per open or rejoin, even offline", async () => {
  const h = await ready(true);
  const id = "host-a.p";
  const read = captured.getRestoreCwd;
  expect(read.mock.calls).toEqual([[id]]);
  expect(paths()).toEqual(["/launch", "/launch"]);
  const live = switchCapableEnvelope();
  const moved = { ...live, ext: { ...live.ext, cwd: "/worktree" } };
  h.onEnvelope(moved);
  await tick();
  expect(paths()).toEqual(["/worktree", "/launch"]);
  expect(read).toHaveBeenCalledTimes(1);

  h.onJoined?.();
  h.onHosts?.([]);
  h.onSnapshot({ [id]: { ...moved, state: "disconnected" } });
  await tick();
  await tick();
  expect(paths()).toEqual(["/worktree", "/launch"]);
  expect(read).toHaveBeenCalledTimes(2);

  h.onJoined?.();
  h.onHosts?.([]);
  h.onDirectory?.({
    [id]: { persona: { id: "p" }, display_name: "あお", last_seen: null },
  });
  h.onSnapshot({});
  await tick();
  await tick();
  expect(paths()).toEqual(["/launch"]);
  expect(read).toHaveBeenCalledTimes(3);
  h.onStatus("disconnected");
  await tick();
  expect(paths()).toEqual([]);
  read.mockRejectedValueOnce(new Error("timeout"));
  h.onStatus("connected");
  await tick();
  await tick();
  expect(paths()).toEqual([]);
  expect(read).toHaveBeenCalledTimes(4);
});

it("never requests or shows either path for viewers on any join", async () => {
  const h = await ready(false);
  expect(captured.getRestoreCwd).not.toHaveBeenCalled();
  expect(paths()).toEqual([]);
  h.onHosts?.([]);
  await tick();
  await tick();
  expect(paths()).toEqual(["/launch", "/launch"]);
  h.onJoined?.();
  h.onSnapshot({ "host-a.p": switchCapableEnvelope() });
  await tick();
  expect(paths()).toEqual([]);
  expect(captured.getRestoreCwd).toHaveBeenCalledTimes(1);
});

it("drops late reads after switching, closing and rejoining", async () => {
  const first = holdRead();
  const h = await ready(true);
  const a = switchCapableEnvelope();
  const b = { ...a, agent_id: "host-a.b", display_name: "B" };
  h.onSnapshot({ "host-a.p": a, "host-a.b": b });
  await tick();
  captured.getRestoreCwd.mockResolvedValueOnce("/b");
  document.querySelector<HTMLButtonElement>(".agent-switch.next")!.click();
  await tick();
  await tick();
  first("/stale-a");
  await tick();
  expect(paths()).toEqual(["/launch", "/b"]);

  const previous = holdRead();
  h.onJoined?.();
  h.onHosts?.([]);
  h.onSnapshot({ "host-a.b": b });
  await tick();
  expect(paths()).toEqual(["/launch"]);
  const closed = holdRead();
  h.onJoined?.();
  h.onHosts?.([]);
  h.onSnapshot({ "host-a.b": b });
  await tick();
  previous("/stale-join");
  await tick();
  expect(paths()).toEqual(["/launch"]);
  document.querySelector<HTMLButtonElement>("button.back")!.click();
  await tick();
  captured.getRestoreCwd.mockResolvedValueOnce(null);
  await openDetailFromGrid();
  closed("/stale-closed");
  await tick();
  expect(paths()).toEqual(["/launch"]);
  expect(captured.getRestoreCwd.mock.calls).toEqual([
    ["host-a.p"], ["host-a.b"], ["host-a.b"], ["host-a.b"], ["host-a.b"],
  ]);
});
