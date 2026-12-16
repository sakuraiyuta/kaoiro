import "./isolation.setup";
// @vitest-environment jsdom
// Issue #1657: the operator ends one stale marker from the Action needed list,
// through the default App -> ActionMarkerDrawer wiring.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { Envelope, KaoiroConnection, KaoiroHandlers } from "../src/lib/protocol";

type Clear = KaoiroConnection["clearActionMarker"];

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
  clear: null as unknown as Mock<Clear>,
}));

vi.mock("../src/lib/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/protocol")>();
  return {
    ...actual,
    connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
      captured.handlers = handlers;
      return {
        disconnect: () => {}, reconnect: () => {}, notifyOnline: () => {},
        clearActionMarker: (...args: Parameters<Clear>) => captured.clear(...args),
      };
    },
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

const App = (await import("../src/App.svelte")).default;
let component: object | null = null;

const row = (letter: string, reason: string) => ({
  id: letter.repeat(22), reason, updated_at: "2026-12-16T00:00:00Z",
});
const FIRST = row("a", "first reason");
const SECOND = row("b", "second reason");

function peer(): Envelope {
  return {
    version: "0", agent_id: "peer",
    persona: { id: "p", name: "Peer", sprite_set: "p" }, display_name: "Peer",
    ts: "2026-12-16T00:00:00Z", type: "state_change", state: "idle",
    payload: {}, ext: {},
  } as unknown as Envelope;
}

async function open(clearSupported = true): Promise<KaoiroHandlers> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => expect(captured.handlers).not.toBeNull());
  const h = captured.handlers!;
  join(h, clearSupported);
  await tick();
  await showList();
  return h;
}

function join(h: KaoiroHandlers, clearSupported: boolean): void {
  h.onActionMarkerUnavailable?.();
  h.onActionMarkerJoin?.(true, clearSupported);
  h.onHosts?.([]);
  h.onSnapshot({ peer: peer() });
  h.onActionMarkerSnapshot?.(new Map([["peer", [FIRST, SECOND]]]), new Map());
}

async function showList(): Promise<void> {
  document.querySelector<HTMLButtonElement>(".marker-toggle")!.click();
  await tick();
}

const items = () => [...document.querySelectorAll(".marker-drawer li")];
const reasons = () => items().map((li) => li.querySelector("p")!.textContent);
const clearButtons = () => items().flatMap((li) =>
  [...li.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "解除"));
const alerts = () => items().map((li) =>
  li.querySelector("[role=alert]")?.textContent?.trim());

beforeEach(() => {
  captured.handlers = null;
  captured.clear = vi.fn<Clear>(async () => {});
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

it("clears the confirmed marker and keeps the row until the server's change", async () => {
  const confirm = vi.fn((_message?: string) => true);
  vi.stubGlobal("confirm", confirm);
  let accept = () => {};
  captured.clear = vi.fn<Clear>(() => new Promise<void>((resolve) => { accept = resolve; }));
  const h = await open();
  expect(clearButtons()).toHaveLength(2);

  const index = reasons().findIndex((text) => text?.includes(SECOND.reason));
  clearButtons()[index]!.click();
  await tick();
  expect(confirm).toHaveBeenCalledOnce();
  expect(confirm.mock.calls[0]).toEqual([expect.stringContaining("Peer")]);
  expect(confirm.mock.calls[0]).toEqual([expect.stringContaining(SECOND.reason)]);
  expect(captured.clear.mock.calls).toEqual([["peer", SECOND.id]]);

  // Pending: the same row cannot be asked twice.
  expect(clearButtons().map((b) => b.disabled).filter(Boolean)).toHaveLength(1);
  clearButtons()[index]!.click();
  expect(captured.clear).toHaveBeenCalledOnce();

  accept();
  await vi.waitFor(() => expect(clearButtons().every((b) => !b.disabled)).toBe(true));
  expect(items()).toHaveLength(2);
  expect(document.querySelector(".marker-toggle")!.textContent).toContain("2");

  h.onActionMarkerChange?.("peer", [FIRST], undefined, []);
  await tick();
  expect(reasons()).toEqual([expect.stringContaining(FIRST.reason)]);
  expect(document.querySelector(".marker-toggle")!.textContent).toContain("1");
});

it("sends nothing when the operator cancels", async () => {
  vi.stubGlobal("confirm", vi.fn(() => false));
  await open();
  clearButtons()[0]!.click();
  await tick();
  expect(captured.clear).not.toHaveBeenCalled();
  expect(clearButtons().every((b) => !b.disabled)).toBe(true);
});

it.each([
  ["action_marker_unavailable", "依頼の解除を確認できませんでした: action_marker_unavailable"],
  ["timeout", "依頼の解除を確認できませんでした: timeout"],
  ["unknown_action_marker", undefined],
])("keeps the row and reports %s as %s", async (reason, shown) => {
  vi.stubGlobal("confirm", vi.fn(() => true));
  captured.clear = vi.fn<Clear>(async () => { throw new Error(reason); });
  await open();
  clearButtons()[1]!.click();
  await vi.waitFor(() => expect(captured.clear).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(clearButtons().every((b) => !b.disabled)).toBe(true));
  expect(alerts()).toEqual([undefined, shown]);
  expect(items()).toHaveLength(2);
});

it("offers no clear button while the server cannot clear one marker", async () => {
  const h = await open(false);
  expect(items()).toHaveLength(2);
  expect(clearButtons()).toHaveLength(0);

  // A rejoin decides again in both directions.
  join(h, true);
  await tick();
  await showList();
  expect(clearButtons()).toHaveLength(2);
  join(h, false);
  await tick();
  await showList();
  expect(items()).toHaveLength(2);
  expect(clearButtons()).toHaveLength(0);
});
