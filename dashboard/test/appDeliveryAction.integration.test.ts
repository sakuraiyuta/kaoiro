import "./isolation.setup";
// @vitest-environment jsdom
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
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
        getRestoreCwd: async () => null,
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

vi.mock("../src/lib/AgentDetail.svelte", async () => ({ default: (await import("./fixtures/RetainedDeliveryAction.svelte")).default }));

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
it("action rechecks role before calling the store even before the old DOM is removed", async () => {
  const { DeliveryPolicyStore } = await import("../src/lib/deliveryPolicyStore.svelte");
  const set = vi.spyOn(DeliveryPolicyStore.prototype, "set").mockResolvedValue();
  const h = await ready(true); const action = document.querySelector<HTMLButtonElement>("[data-retained-delivery]")!;
  h.onJoined?.(); action.click();
  expect(set).not.toHaveBeenCalled();
});
