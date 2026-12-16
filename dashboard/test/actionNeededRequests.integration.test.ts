import "./isolation.setup";
// @vitest-environment jsdom
// Issue #1657: pending permissions and questions in the Action needed list,
// through the default App -> ActionMarkerDrawer / AgentDetail wiring.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cases from "../../protocol/fixtures/action-needed-requests.json" with { type: "json" };
import type { ActionRequestKind } from "../src/lib/actionMarkers";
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
        clearActionMarker: async () => {},
      };
    },
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

const App = (await import("../src/App.svelte")).default;
let component: object | null = null;

const CAPABILITIES = {
  supports_attachments: true, supports_user_input_dialog: true,
  supports_model_switch: true, supports_session_reset: true,
  session_reset_modes: ["new", "clear"],
};
const PERMISSION = { pending_permission: { request_id: "p-1", tool_name: "Bash" } };
const QUESTION = {
  pending_question: {
    request_id: "q-1",
    questions: [{
      question: "Which?", header: "Pick", multiSelect: false,
      options: [{ label: "A", description: "a" }, { label: "B", description: "b" }],
    }],
  },
};
const marker = (letter: string) => ({
  id: letter.repeat(22), reason: `reason ${letter}`, updated_at: "2026-12-16T00:00:00Z",
});

function peer(
  id: string, ext: Record<string, unknown> = {}, state = "thinking", type = "state_change",
): Envelope {
  return {
    version: "0", agent_id: id, display_name: id.toUpperCase(),
    persona: { id, name: id.toUpperCase(), sprite_set: id },
    ts: "2026-12-16T00:00:00Z", type, state, payload: {}, ext,
  } as unknown as Envelope;
}

type Requests = Record<string, ActionRequestKind[]>;

function join(
  h: KaoiroHandlers, peers: Envelope[], requests: Requests,
  markers: Record<string, ReturnType<typeof marker>[]> = {},
): void {
  h.onActionMarkerUnavailable?.();
  h.onActionMarkerJoin?.(true, true);
  h.onHosts?.([]);
  h.onSnapshot(Object.fromEntries(peers.map((p) => [p.agent_id, p])));
  h.onActionMarkerSnapshot?.(
    new Map(Object.entries(markers)), new Map(Object.entries(requests)),
  );
}

async function mountApp(): Promise<KaoiroHandlers> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => expect(captured.handlers).not.toBeNull());
  return captured.handlers!;
}

const toggle = () => document.querySelector<HTMLButtonElement>(".marker-toggle")!;
const items = () => [...document.querySelectorAll(".marker-drawer li")];
const texts = () => items().map((li) => li.textContent!.replace(/\s+/g, " ").trim());
const docks = () => [
  ...(document.querySelector(".permission-dock") ? ["permission"] : []),
  ...(document.querySelector(".question-dock") ? ["question"] : []),
];

async function select(id: string, label: string): Promise<void> {
  toggle().click();
  await tick();
  const row = items().find((li) =>
    li.textContent!.includes(id.toUpperCase()) && li.textContent!.includes(label))!;
  row.querySelector("button")!.click();
  await tick();
  expect(document.querySelector(".marker-drawer")).toBeNull();
}

beforeEach(() => {
  captured.handlers = null;
  // jsdom does not implement showModal/close.
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => ({
    ok: true, status: 200,
    json: async () => String(input).includes("/session/ticket") ? { ticket: "t" } : {},
  })));
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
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

describe("the Action needed list", () => {
  it("counts rows, puts requests first and offers Clear on markers only", async () => {
    const h = await mountApp();
    join(
      h, [peer("b", { ...PERMISSION, ...QUESTION }), peer("a", PERMISSION)],
      { b: ["permission", "question"], a: ["permission"] },
      { b: [marker("x"), marker("y"), marker("z")] },
    );
    await tick();
    expect(toggle().textContent).toContain("6");
    toggle().click();
    await tick();
    expect(texts().slice(0, 3)).toEqual(["A 許可待ち", "B 許可待ち", "B 回答待ち"]);
    expect(texts().slice(3).every((text) => text.includes("reason"))).toBe(true);
    expect(items().map((li) =>
      [...li.querySelectorAll("button")].some((b) => b.textContent?.trim() === "解除"),
    )).toEqual([false, false, false, true, true, true]);

    h.onActionMarkerChange?.("b", [marker("x")], undefined, ["question"]);
    await tick();
    expect(texts().slice(0, 2)).toEqual(["A 許可待ち", "B 回答待ち"]);
    expect(toggle().textContent).toContain("3");
    h.onActionMarkerChange?.("b", [], undefined, []);
    h.onActionMarkerChange?.("a", [], undefined, []);
    await tick();
    expect(items()).toHaveLength(0);
    expect(toggle().textContent).toContain("0");
  });

  it("follows the snapshot of each connection", async () => {
    const h = await mountApp();
    join(h, [peer("a", PERMISSION)], { a: ["permission"] });
    await tick();
    expect(toggle().textContent).toContain("1");
    h.onActionMarkerUnavailable?.();
    await tick();
    expect(toggle()).toBeNull();
    join(h, [peer("a")], {});
    await tick();
    expect(toggle().textContent).toContain("0");
  });

  it("adds no alert of its own, and none between two waits", async () => {
    const page = vi.fn(function () {});
    vi.stubGlobal("Notification", Object.assign(page, { permission: "granted" }));
    const play = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("Audio", vi.fn(function () { return { play }; }));
    const h = await mountApp();
    join(h, [peer("a")], {});
    h.onActionMarkerChange?.("a", [], undefined, ["permission"]);
    h.onActionMarkerChange?.("a", [], undefined, ["permission", "question"]);
    expect(page).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();

    h.onEnvelope(peer("a", PERMISSION, "waiting_permission"));
    expect(page).toHaveBeenCalledOnce();
    h.onActionMarkerChange?.("a", [], undefined, ["question"]);
    h.onEnvelope(peer("a", QUESTION, "waiting_question"));
    expect(page).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledOnce();
  });
});

describe("the dialogs behind a row", () => {
  it("shows the dialogs of the shared cases and no other", async () => {
    const h = await mountApp();
    join(h, [peer("a")], { a: ["permission"] });
    await tick();
    await select("a", "許可待ち");
    h.onActionMarkerChange?.("a", [], undefined, []);
    const shown: unknown[] = [];
    for (const { name, ext } of cases) {
      h.onEnvelope(peer("a"));
      await tick();
      h.onEnvelope(peer("a", ext as Record<string, unknown>));
      await tick();
      shown.push([name, docks()]);
    }
    expect(shown).toEqual(cases.map(({ name, kinds }) => [name, kinds]));
  });

  it("keeps a listed question answerable and nothing else without capabilities", async () => {
    const h = await mountApp();
    const supported = peer("a", { ...QUESTION, session_capabilities: CAPABILITIES });
    join(h, [supported], { a: ["question"] });
    await tick();
    await select("a", "回答待ち");
    expect(docks()).toEqual(["question"]);
    const attach = () => document.querySelector<HTMLInputElement>("input[type=file]");
    const attachable = () => attach() !== null && !attach()!.disabled;
    expect(attachable()).toBe(true);

    h.onEnvelope(peer("a", QUESTION, "waiting_question", "instruction_rejected"));
    await tick();
    expect(docks()).toEqual(["question"]);
    expect(attachable()).toBe(false);

    // The list of the current connection decides, not what was shown before.
    h.onActionMarkerChange?.("a", [], undefined, ["permission"]);
    await tick();
    expect(docks()).toEqual([]);
    h.onActionMarkerChange?.("a", [], undefined, ["question"]);
    await tick();
    expect(docks()).toEqual(["question"]);
    h.onActionMarkerUnavailable?.();
    await tick();
    expect(docks()).toEqual([]);

    // A server that lists markers only.
    join(h, [peer("a", QUESTION)], {});
    await tick();
    expect(docks()).toEqual([]);
  });

  it.each([
    ["null", null], ["false", false],
    ["unsupported", { ...CAPABILITIES, supports_user_input_dialog: false }],
  ])("lets an envelope that says %s decide over the list", async (_name, capabilities) => {
    const h = await mountApp();
    join(h, [peer("a", { ...QUESTION, session_capabilities: CAPABILITIES })], { a: ["question"] });
    await tick();
    await select("a", "回答待ち");
    expect(docks()).toEqual(["question"]);
    h.onEnvelope(peer("a", { ...QUESTION, session_capabilities: capabilities }));
    await tick();
    expect(docks()).toEqual([]);
  });
});
