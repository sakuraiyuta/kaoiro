import "./isolation.setup";
// @vitest-environment jsdom
// Issue #2092: the state sheet dialog through the default App wiring.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";
import type { SheetRow } from "../src/lib/stateSheet";

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
  read: vi.fn(async (_room: string, _id: string) => {}),
}));

vi.mock("../src/lib/protocol", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/protocol")>(),
  connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
    captured.handlers = handlers;
    return {
      disconnect: () => {}, reconnect: () => {}, notifyOnline: () => {},
      clearActionMarker: async () => {}, getRestoreCwd: async () => null,
      readStateSheet: captured.read,
    };
  },
  fetchPersonaManifest: async () => ({ kind: "unavailable" }),
  fetchAuthMethods: async () => ({ token: true, oauth: [] }),
}));

const App = (await import("../src/App.svelte")).default;
let component: object | null = null;

const peer = (id: string) => ({
  version: "0", agent_id: id, display_name: id.toUpperCase(),
  persona: { id, name: id.toUpperCase(), sprite_set: id },
  ts: "2026-12-29T00:00:00Z", type: "state_change", state: "thinking",
  payload: {}, ext: {},
} as unknown as Envelope);

const report = (agent: string, over: Partial<SheetRow> = {}): SheetRow => ({
  agent_id: agent, display_name: `name-${agent}`,
  reported_at: "2026-12-29T00:00:00Z", revision: 1,
  reached: `reached-${agent}`, course: [], ...over,
});

const line = (head: string) => ({
  cleared: false as const, seq: 1, head, truncated: false,
  bytes: head.length, updatedAt: "2026-12-29T00:00:00Z",
});

async function start(supported = true): Promise<KaoiroHandlers> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => expect(captured.handlers).not.toBeNull());
  const h = captured.handlers!;
  h.onSheetJoin?.(supported);
  h.onHosts?.([]);
  h.onSnapshot({ a: peer("a"), b: peer("b") });
  h.onRoomsSnapshot?.({
    rooms: [{ id: "lobby", name: null }, { id: "r1", name: "Room one" }],
    memberships: new Map([["a", "r1"], ["b", "lobby"]]), incomplete: false,
  });
  h.onStatusLineSnapshot?.(
    { a: line("WORKING | now-a\nmore"), b: line("IDLE | now-b") }, false);
  h.onSheetMatters?.([{ id: "m1", room_id: "r1", title: "Ship it" }]);
  await tick();
  return h;
}

const button = () =>
  document.querySelector<HTMLButtonElement>(".sheet-toggle");
const sheet = () => document.querySelector(".sheet-drawer")!;
const room = (id: string) => sheet().querySelector(`[data-room="${id}"]`)!;
const card = (id: string) => sheet().querySelector(`[data-agent="${id}"]`)!;

// Answers the read of one room with rows for its current target.
function answer(
  h: KaoiroHandlers, roomId: string, target: string, rows: SheetRow[],
) {
  const [, id] = captured.read.mock.calls
    .filter(([at]) => at === roomId).at(-1)!;
  h.onSheetSnapshot?.({ room_id: roomId, request_id: id, target, rows });
}

async function open(): Promise<void> {
  button()!.click();
  await tick();
}

beforeEach(() => {
  captured.handlers = null;
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => ({
    ok: true, status: 200,
    json: async () => String(input).includes("/session/ticket")
      ? { ticket: "t", user: "one" } : {},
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
});

describe("state sheet dialog", () => {
  it("offers the sheet only on a server that carries it", async () => {
    await start(false);
    expect(button()).toBeNull();
    expect(captured.read).not.toHaveBeenCalled();
  });

  it("lists the reports of each room with its matter", async () => {
    const h = await start();
    answer(h, "r1", "m1", [report("a", {
      next: "land it",
      course: [{ name: "build", state: "active", note: "today" }],
    })]);
    await open();
    expect(room("r1").querySelector("h3")!.textContent)
      .toMatch(/Room one\s+Ship it/);
    expect(room("lobby").querySelector("h3")!.textContent)
      .toContain("案件なしの期間");
    expect(card("a").textContent!.replace(/\s+/g, " ")).toMatch(
      /name-a agent の報告 .*到達点 reached-a 次 land it 道のり 進行中 build today/);
    expect(card("a").querySelector("strong bdi")!.textContent).toBe("name-a");
    expect(room("lobby").textContent).toContain("確認中");
    answer(h, "lobby", "none:room:lobby", []);
    await tick();
    expect(room("lobby").textContent).toContain("報告はまだありません");
  });

  it("adds the public first line only for a member of the room", async () => {
    const h = await start();
    answer(h, "r1", "m1", [report("a"), report("b"), report("gone")]);
    await open();
    expect(card("a").querySelector(".status-line")!.textContent)
      .toMatch(/公開ステータス\s+WORKING \| now-a\s+…/);
    expect(card("a").textContent).not.toContain("この部屋を離れた");
    for (const id of ["b", "gone"]) {
      expect(card(id).textContent).toContain("この部屋を離れた");
      expect(card(id).querySelector(".status-line")).toBeNull();
    }
  });

  it("sizes the status line only when the server cut it", async () => {
    const h = await start();
    answer(h, "r1", "m1", [report("a")]);
    await open();
    const shown = () => card("a").querySelector(".status-line")!.textContent!;
    const cases = [
      ["single", false, "single", /…|KB/],
      ["first\nsecond", false, "…", /second|KB/],
      ["cut head", true, "…続きあり (2.0 KB)", /never/],
    ] as const;
    for (const [seq, [head, truncated, has, lacks]] of cases.entries()) {
      h.onStatusLine?.("a", { ...line(head), seq: seq + 2, truncated,
        bytes: 2048, updatedAt: `2026-12-29T00:00:0${seq + 1}Z` });
      await tick();
      expect(shown()).toContain(has);
      expect(shown()).not.toMatch(lacks);
    }
  });

  it("does not call an agent gone before the sets are complete", async () => {
    const h = await start();
    h.onSnapshotIncomplete?.(true);
    answer(h, "r1", "m1", [report("gone")]);
    await open();
    expect(card("gone").textContent).not.toContain("この部屋を離れた");
  });

  it("does not count report text as action needed", async () => {
    const h = await start();
    h.onActionMarkerJoin?.(true, true);
    h.onActionMarkerSnapshot?.(new Map(), new Map());
    await tick();
    const counted = () =>
      document.querySelector(".marker-toggle")!.textContent!.trim();
    const before = counted();
    answer(h, "r1", "m1", [report("a", { reached: "要対応: approve" })]);
    await open();
    expect(card("a").textContent).toContain("要対応: approve");
    expect(counted()).toBe(before);
  });

  it("holds no report after the join ends or after logout", async () => {
    const h = await start();
    answer(h, "r1", "m1", [report("a")]);
    await open();
    h.onJoinEnded?.();
    await tick();
    expect(document.querySelector(".sheet-drawer")).toBeNull();
    h.onJoined?.();
    h.onSheetJoin?.(true);
    h.onHosts?.([]);
    await tick();
    expect(sheet().textContent).not.toContain("reached-a");
    vi.stubGlobal("confirm", () => true);
    document.querySelector<HTMLButtonElement>("header button.logout")!.click();
    await vi.waitFor(() =>
      expect(document.querySelector("form.login-card")).not.toBeNull());
    expect(document.querySelector(".sheet-drawer")).toBeNull();
    // The next login holds nothing until its own join says so.
    captured.handlers = null;
    const token = document.querySelector<HTMLInputElement>(
      "form.login-card input")!;
    token.value = "test";
    token.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    document.querySelector<HTMLButtonElement>(
      "form.login-card button[type=submit]")!.click();
    await vi.waitFor(() => expect(captured.handlers).not.toBeNull());
    captured.handlers!.onHosts?.([]);
    await tick();
    expect(button()).toBeNull();
  });
});
