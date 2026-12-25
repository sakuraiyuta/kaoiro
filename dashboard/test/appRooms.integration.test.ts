import "./isolation.setup";
// @vitest-environment jsdom
// Issue #537 in the real App: where the room separators go, who sees the room
// controls (the UI half of the operator gate; the server refuses the calls
// itself), and what a rejoin or an incomplete snapshot does.
//
// Same connectKaoiro mock as appPermissionOperatorGate.integration.test.ts,
// which is module-scope and so needs its own file.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../src/lib/i18n/index.svelte";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";
import type { OpenConversation } from "../src/lib/openConversations";
import { ROOM_FOLD_STORAGE_KEY } from "../src/lib/roomFold";
import { ROOM_ORDER_STORAGE_KEY } from "../src/lib/roomOrder";
import { parseRoomsSnapshot } from "../src/lib/rooms";
import { SETTINGS_STORAGE_KEY, settings, updateSettings } from "../src/lib/settings.svelte";

HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
  sendInterrupt: vi.fn(),
  reconnect: (() => {}) as () => void,
  moveAgent: (async () => ({ closedCount: 0, movedCount: 1 })) as () => Promise<unknown>,
}));

vi.mock("../src/lib/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/protocol")>();
  return {
    ...actual,
    connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
      captured.handlers = handlers;
      return {
        disconnect: () => {},
        reconnect: () => captured.reconnect(),
        notifyOnline: () => {},
        getRestoreCwd: async () => null,
        sendInstruction: () => {},
        sendInterrupt: captured.sendInterrupt,
        stop: async () => {},
        restore: async () => {},
        deleteAgent: async () => {},
        renameAgent: async () => {},
        setPermission: async () => null,
        moveAgent: () => captured.moveAgent(),
        previewRoomMove: async () => ({ closingCount: 1, memberCount: 1 }),
        previewRoomDelete: async () => ({ closingCount: 0, memberCount: 0 }),
        // Enough to open a room cleanup confirmation: a complete list with no
        // open conversation. Confirming a cleanup is covered elsewhere.
        listConversations: async () => Object.assign([], { incomplete: false }),
      };
    },
    fetchPersonaManifest: async () => ({ kind: "unavailable" }),
    fetchAuthMethods: async () => ({ token: true, oauth: [] }),
  };
});

const App = (await import("../src/App.svelte")).default;

let component: object | null = null;

function envelope(agentId: string, name: string): Envelope {
  return {
    version: "0",
    agent_id: agentId,
    persona: { id: "p", name, sprite_set: "p" },
    display_name: name,
    ts: "2026-11-10T00:00:00Z",
    type: "state_change",
    state: "idle",
    payload: {},
    ext: { engine: "codex" },
  } as unknown as Envelope;
}

const RAW = {
  rooms: [{ id: "lobby", name: null }, { id: "r1", name: "Review" }, { id: "r2", name: "Docs" }],
  memberships: { "h.a": "lobby", "h.b": "r1" },
};

function snapshot(raw: unknown) {
  const parsed = parseRoomsSnapshot(raw);
  if (parsed === null) throw new Error("not a snapshot");
  return parsed;
}

async function mountApp(role: "operator" | "viewer", raw: unknown | null = RAW): Promise<KaoiroHandlers> {
  component = mount(App, { target: document.body });
  await vi.waitFor(() => {
    if (captured.handlers === null) throw new Error("not connected yet");
  });
  const h = captured.handlers!;
  h.onStatus("connected");
  if (role === "operator") h.onHosts?.([], false);
  h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo") });
  if (raw !== null) h.onRoomsSnapshot?.(snapshot(raw));
  await tick();
  return h;
}

const rows = () => [...document.querySelectorAll(".live-dashboard .agents > li")];
const kinds = () => rows().map((li) =>
  li.classList.contains("rooms-toolbar") ? "toolbar"
    : li.classList.contains("room-header") ? `header:${li.getAttribute("data-room")}`
    : `card:${li.querySelector("article")?.textContent?.includes("Alpha") ? "h.a" : "h.b"}`);
const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label);

beforeEach(() => {
  captured.handlers = null;
  captured.sendInterrupt.mockClear();
  captured.reconnect = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    if (String(input).includes("/session/ticket")) return { ok: true, status: 200, json: async () => ({ ticket: "t-1" }) };
    return { ok: true, status: 200, json: async () => ({}) };
  }));
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  document.body.innerHTML = "";
  localStorage.removeItem(ROOM_ORDER_STORAGE_KEY);
  localStorage.removeItem(ROOM_FOLD_STORAGE_KEY);
  // `settings` is loaded once per module, so reset the field itself.
  updateSettings({ gridRoomControlsEnabled: true });
  localStorage.removeItem(SETTINGS_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the grid", () => {
  it("stays flat, with no room control, until a snapshot arrives (an older server)", async () => {
    await mountApp("operator", null);

    expect(kinds()).toEqual(["card:h.a", "card:h.b"]);
    expect(button("部屋を作成")).toBeUndefined();
    expect(button("部屋を移動")).toBeUndefined();
  });

  it("puts the lobby first, then each room with its tiles, an empty room included", async () => {
    await mountApp("operator");

    expect(kinds()).toEqual([
      "toolbar", "header:lobby", "card:h.a", "header:r1", "card:h.b", "header:r2",
    ]);
    const headers = [...document.querySelectorAll(".live-dashboard .room-header")];
    expect(headers.map((h) => h.querySelector("h3")?.textContent)).toEqual(["ロビー", "Review", "Docs"]);
    expect(headers[2]!.textContent).toContain("この部屋に agent はいません");
  });

  it("lists an agent the complete snapshot omits in the lobby, and an incomplete one's omission as unconfirmed", async () => {
    const h = await mountApp("operator", { ...RAW, memberships: { "h.b": "r1" } });
    expect(kinds().slice(0, 3)).toEqual(["toolbar", "header:lobby", "card:h.a"]);

    h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: { "h.b": "r1" }, snapshot_incomplete: true }));
    await tick();

    expect(kinds()).toEqual(["toolbar", "header:lobby", "header:r1", "card:h.b", "header:r2", "header:unknown", "card:h.a"]);
    expect(document.querySelector('[data-room="unknown"] h3')?.textContent).toBe("部屋を確認できていません");
  });

  it("does not read a viewer's omission as the lobby: its snapshot does not list every agent", async () => {
    await mountApp("viewer", { ...RAW, memberships: { "h.b": "r1" } });

    expect(kinds()).toEqual(["header:lobby", "header:r1", "card:h.b", "header:r2", "header:unknown", "card:h.a"]);
  });

  it("goes back to flat when the connection rejoins, until the new snapshot arrives", async () => {
    const h = await mountApp("operator");
    expect(kinds()).toContain("header:r1");

    h.onJoined?.();
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo") });
    await tick();

    expect(kinds()).toEqual(["card:h.a", "card:h.b"]);
  });
});

describe("grid room folding", () => {
  const header = (id: string) => document.querySelector<HTMLElement>(
    `.live-dashboard .room-header[data-room="${id}"]`,
  )!;
  const toggle = (id: string) => header(id).querySelector<HTMLButtonElement>(
    ".grid-room-toggle",
  )!;
  const tile = (name: string) => document.querySelector<HTMLButtonElement>(
    `button[aria-label="${name} の詳細を開く"]`,
  )!.closest("li")!;

  it("folds only the chosen room for a viewer and preserves navigation", async () => {
    await mountApp("viewer");
    const move = vi.spyOn(captured, "moveAgent");
    expect(toggle("r1").getAttribute("aria-expanded")).toBe("true");
    toggle("r1").click(); await tick();
    expect(tile("Bravo").hidden).toBe(true);
    expect(tile("Bravo").inert).toBe(true);
    expect(tile("Alpha").hidden).toBe(false);
    expect(captured.sendInterrupt).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(toggle("r1").getAttribute("aria-expanded")).toBe("false");
    document.querySelector<HTMLButtonElement>("button[aria-label='Alpha の詳細を開く']")!.click();
    await tick();
    expect(document.querySelector("button[aria-label='次のエージェント Bravo へ']")).not.toBeNull();
  });

  it("persists a folded room and restores it after rename", async () => {
    await mountApp("operator");
    toggle("r1").click(); await tick();
    expect(JSON.parse(localStorage.getItem(ROOM_FOLD_STORAGE_KEY)!)).toContain("room:r1");
    await unmount(component!); component = null; document.body.innerHTML = "";
    captured.handlers = null;
    await mountApp("operator", { ...RAW, rooms: [RAW.rooms[0], { id: "r1", name: "New" }] });
    expect(tile("Bravo").hidden).toBe(true);
    expect(toggle("r1").getAttribute("aria-label")).toContain("New");
    toggle("r1").click(); await tick();
    expect(tile("Bravo").hidden).toBe(false);
  });

  it("uses live members for count and lamp and supports empty rooms", async () => {
    const h = await mountApp("operator");
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"),
      "h.b": { ...envelope("h.b", "Bravo"), state: "waiting_question" },
      "h.c": { ...envelope("h.c", "Offline"), state: "disconnected" },
      "h.d": { ...envelope("h.d", "Delta"), state: "error" } });
    h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: { ...RAW.memberships, "h.c": "r1", "h.d": "r1" } }));
    await tick(); toggle("r1").click(); toggle("r2").click(); await tick();
    expect(header("r1").querySelector(".count")?.textContent).toContain("2");
    expect(header("r1").querySelector(".state-lamp")?.getAttribute("data-state")).toBe("waiting_question");
    expect(header("r2").querySelector(".state-lamp")?.getAttribute("data-state")).toBe("idle");
  });

  it("offers lobby and unconfirmed controls and prunes missing room keys", async () => {
    localStorage.setItem(ROOM_FOLD_STORAGE_KEY, JSON.stringify(["room:gone", "unknown"]));
    const h = await mountApp("viewer", { rooms: [RAW.rooms[0]], memberships: {} });
    expect(toggle("lobby")).not.toBeNull();
    h.onRoomsSnapshot?.(snapshot({ rooms: [RAW.rooms[0]], memberships: {},
      snapshot_incomplete: true }));
    await tick();
    expect(toggle("unknown")).not.toBeNull();
    expect(JSON.parse(localStorage.getItem(ROOM_FOLD_STORAGE_KEY)!)).toContain("unknown");
    toggle("unknown").click(); await tick();
    expect(JSON.parse(localStorage.getItem(ROOM_FOLD_STORAGE_KEY)!)).not.toContain("room:gone");
    expect(JSON.parse(localStorage.getItem(ROOM_FOLD_STORAGE_KEY)!)).not.toContain("unknown");
  });

  it("does not prune preferences before a room snapshot", async () => {
    localStorage.setItem(ROOM_FOLD_STORAGE_KEY, JSON.stringify(["room:gone", "unknown"]));
    await mountApp("viewer", null);
    expect(JSON.parse(localStorage.getItem(ROOM_FOLD_STORAGE_KEY)!)).toEqual(["room:gone", "unknown"]);
  });

  it("opens by default when saved data is malformed", async () => {
    localStorage.setItem(ROOM_FOLD_STORAGE_KEY, "{");
    await mountApp("operator");
    expect(tile("Bravo").hidden).toBe(false);
  });

  it.each(["ja", "en"] as const)("names the room in %s", async (locale) => {
    setLocale(locale); await mountApp("viewer");
    expect(toggle("r1").getAttribute("aria-label")).toContain("Review");
    expect(toggle("r1").getAttribute("aria-expanded")).toBe("true");
    setLocale("ja");
  });
});

describe("detail navigation", () => {
  it("steps to the next tile in the grid's room order, not in id order", async () => {
    const h = await mountApp("operator", { ...RAW, memberships: { "h.a": "lobby", "h.b": "r1", "h.c": "lobby" } });
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo"), "h.c": envelope("h.c", "Charlie") });
    await tick();
    expect(kinds().filter((k) => k.startsWith("card")).length).toBe(3);

    document.querySelector<HTMLButtonElement>("button[aria-label='Alpha の詳細を開く']")!.click();
    await tick();

    expect(document.querySelector("button[aria-label='次のエージェント Charlie へ']")).not.toBeNull();
    expect(document.querySelector("button[aria-label='次のエージェント Bravo へ']")).toBeNull();
  });
});

describe("the agent strip in the detail view", () => {
  const chipNames = (root: ParentNode) =>
    [...root.querySelectorAll(".chip")].map((el) => (el.getAttribute("title") ?? "").split(" — ")[0]);

  async function openAlphaDetail(h: KaoiroHandlers): Promise<void> {
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo"), "h.c": envelope("h.c", "Charlie") });
    await tick();
    document.querySelector<HTMLButtonElement>("button[aria-label='Alpha の詳細を開く']")!.click();
    await tick();
  }

  it("groups the chips by room in the grid's order, not in id order", async () => {
    const h = await mountApp("operator", { ...RAW, memberships: { "h.a": "lobby", "h.b": "r1", "h.c": "lobby" } });
    await openAlphaDetail(h);

    const groups = [...document.querySelectorAll<HTMLElement>(".agent-strip .strip-group")];
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["ロビー", "Review"]);
    expect(groups.map((g) => chipNames(g))).toEqual([["Alpha", "Charlie"], ["Bravo"]]);
  });

  it("prints each room's name under its chips and keeps it as the full title", async () => {
    const h = await mountApp("operator", { ...RAW, memberships: { "h.a": "lobby", "h.b": "r1", "h.c": "lobby" } });
    await openAlphaDetail(h);

    const groups = [...document.querySelectorAll<HTMLElement>(".agent-strip .strip-group")];
    expect(groups.map((g) => g.querySelector(".strip-label")?.textContent)).toEqual(["ロビー", "Review"]);
    expect(groups.map((g) => g.getAttribute("title"))).toEqual(["ロビー", "Review"]);
    // The label is visual only; the group's aria-label already names the room.
    expect(groups.every((g) => g.querySelector(".strip-label")?.getAttribute("aria-hidden") === "true")).toBe(true);
  });

  it("keeps the chips flat, in id order, until a snapshot arrives", async () => {
    const h = await mountApp("operator", null);
    await openAlphaDetail(h);

    const strip = document.querySelector(".agent-strip")!;
    expect(strip.querySelectorAll(".strip-group")).toHaveLength(0);
    expect(strip.querySelectorAll(".strip-label")).toHaveLength(0);
    expect(chipNames(strip)).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("leaves out a room with no agent", async () => {
    const h = await mountApp("operator", { ...RAW, memberships: { "h.a": "lobby", "h.b": "lobby", "h.c": "lobby" } });
    await openAlphaDetail(h);

    const groups = [...document.querySelectorAll<HTMLElement>(".agent-strip .strip-group")];
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["ロビー"]);
  });
});

describe("strip room collapsing", () => {
  const group = (key: string) => document.querySelector<HTMLElement>(`[data-strip-key="${key}"]`)!;
  const toggle = (key: string) => group(key).querySelector<HTMLButtonElement>(".room-toggle")!;
  const open = (key: string) => toggle(key).getAttribute("aria-expanded") === "true";
  const detail = async (name = "Alpha") => {
    document.querySelector<HTMLButtonElement>(`button[aria-label='${name} の詳細を開く']`)!.click();
    await tick();
  };
  it("opens the selected room only, supports several rooms, and preserves manual closure across updates", async () => {
    const h = await mountApp("operator"); await detail();
    expect(open("room:lobby")).toBe(true); expect(open("room:r1")).toBe(false);
    toggle("room:r1").click(); await tick();
    expect(open("room:lobby")).toBe(true); expect(open("room:r1")).toBe(true);
    toggle("room:lobby").click(); await tick();
    h.onSnapshot({ "h.a": { ...envelope("h.a", "Alpha"), state: "disconnected" }, "h.b": envelope("h.b", "Bravo"), "h.c": envelope("h.c", "Charlie") });
    await tick();
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo") });
    h.onRoomsSnapshot?.(snapshot(RAW)); await tick();
    expect(open("room:lobby")).toBe(false);
    expect(open("room:r1")).toBe(true);
  });
  it("next opens the destination without closing other rooms or changing navigation order", async () => {
    await mountApp("operator"); await detail();
    const next = document.querySelector<HTMLButtonElement>("button[aria-label='次のエージェント Bravo へ']")!;
    expect(next).not.toBeNull(); next.click(); await tick();
    expect(open("room:r1")).toBe(true); expect(open("room:lobby")).toBe(true);
    expect(document.querySelector("button[aria-label='前のエージェント Alpha へ']")).not.toBeNull();
  });
  it("keeps unknown open across snapshots and rejoin gaps for a viewer", async () => {
    const raw = { ...RAW, memberships: { "h.b": "r1" }, snapshot_incomplete: true };
    const h = await mountApp("viewer", raw); await detail();
    expect(open("unknown")).toBe(true);
    h.onRoomsSnapshot?.(snapshot(raw)); await tick(); expect(open("unknown")).toBe(true);
    toggle("unknown").click(); await tick();
    h.onJoined?.(); await tick();
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo") });
    h.onRoomsSnapshot?.(snapshot(raw)); await tick();
    expect(open("unknown")).toBe(false);
    document.querySelector<HTMLButtonElement>("button.back")!.click(); await tick(); await detail();
    expect(open("unknown")).toBe(true);
  });
  it("opens an offline selection's room and reacts to actual membership changes", async () => {
    const h = await mountApp("operator", { ...RAW, memberships: { "h.a": "lobby", "h.b": "lobby", "h.c": "r1" } });
    h.onSnapshot({ "h.a": { ...envelope("h.a", "Alpha"), state: "disconnected" }, "h.b": envelope("h.b", "Bravo"), "h.c": envelope("h.c", "Charlie") });
    await tick(); await detail();
    expect(open("room:lobby")).toBe(true);
    h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: { "h.a": "r1", "h.b": "lobby", "h.c": "r1" } })); await tick();
    expect(open("room:r1")).toBe(true); expect(open("room:lobby")).toBe(true);
  });
  it("has no controls for a lone lobby, but retains controls with unknown or an empty second room", async () => {
    const h = await mountApp("operator", { rooms: [{ id: "lobby", name: null }], memberships: {} }); await detail();
    expect(document.querySelectorAll(".room-toggle")).toHaveLength(0);
    expect(group("room:lobby").querySelector(".strip-reveal")?.getAttribute("aria-hidden")).toBe("false");
    h.onRoomsSnapshot?.(snapshot({ rooms: [{ id: "lobby", name: null }], memberships: { "h.b": "missing" } })); await tick();
    expect(toggle("unknown")).not.toBeNull(); expect(toggle("room:lobby")).not.toBeNull();
    h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: {} })); await tick();
    expect(toggle("room:lobby")).not.toBeNull();
  });
  it("reopens for a different agent in the same room and prunes only deleted confirmed keys", async () => {
    const h = await mountApp("operator", { ...RAW, memberships: { "h.a": "lobby", "h.b": "r1", "h.c": "lobby" } });
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo"), "h.c": envelope("h.c", "Charlie") }); await tick(); await detail();
    toggle("room:r1").click(); toggle("room:lobby").click(); await tick();
    document.querySelector<HTMLButtonElement>("button[aria-label='次のエージェント Charlie へ']")!.click(); await tick();
    expect(open("room:lobby")).toBe(true);
    h.onRoomsSnapshot?.(snapshot({ rooms: [{ id: "lobby", name: null }], memberships: {} })); await tick();
    h.onRoomsSnapshot?.(snapshot(RAW)); await tick();
    expect(open("room:r1")).toBe(false);
  });
  it("moves focused chips to the destination folder when the source disappears", async () => {
    const h = await mountApp("operator"); await detail();
    toggle("room:r1").click(); await tick();
    group("room:r1").querySelector<HTMLButtonElement>(".chip")!.focus();
    h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: { "h.a": "lobby", "h.b": "r2" } }));
    await tick(); await tick();
    expect(document.querySelector('[data-strip-key="room:r1"]')).toBeNull();
    expect(document.activeElement).toBe(toggle("room:r2"));
  });
  it("does not steal focus that moved to a detail control during a membership update", async () => {
    const h = await mountApp("operator"); await detail();
    toggle("room:r1").click(); await tick();
    group("room:r1").querySelector<HTMLButtonElement>(".chip")!.focus();
    h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: { "h.a": "lobby", "h.b": "r2" } }));
    const settings = document.querySelector<HTMLButtonElement>("button.settings-toggle")!;
    queueMicrotask(() => settings.focus());
    await tick(); await tick();
    expect(document.activeElement).toBe(settings);
  });
  it("updates count and lamp while collapsed without writing a display preference", async () => {
    const h = await mountApp("operator"); await detail();
    const save = vi.spyOn(Storage.prototype, "setItem");
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": { ...envelope("h.b", "Bravo"), state: "waiting_question" } }); await tick();
    expect(group("room:r1").querySelector(".strip-count")?.textContent).toBe("1");
    expect(group("room:r1").querySelector(".state-lamp")?.getAttribute("data-state")).toBe("waiting_question");
    toggle("room:r1").click(); await tick(); expect(save).not.toHaveBeenCalled();
  });
});

describe("the room order", () => {
  const headerNames = () =>
    [...document.querySelectorAll(".live-dashboard .room-header h3")].map((h) => h.textContent);
  const aria = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`)!;

  it("moves a room up with its tiles and keeps the order in this browser", async () => {
    await mountApp("operator");

    aria("部屋 Review を上へ移動").click();
    await tick();

    expect(headerNames()).toEqual(["Review", "ロビー", "Docs"]);
    expect(kinds()).toEqual(["toolbar", "header:r1", "card:h.b", "header:lobby", "card:h.a", "header:r2"]);
    expect(JSON.parse(localStorage.getItem(ROOM_ORDER_STORAGE_KEY)!)).toEqual(["r1", "lobby", "r2"]);
  });

  it("disables up on the first room and down on the last", async () => {
    await mountApp("operator");

    expect(aria("部屋 ロビー を上へ移動").disabled).toBe(true);
    expect(aria("部屋 ロビー を下へ移動").disabled).toBe(false);
    expect(aria("部屋 Docs を下へ移動").disabled).toBe(true);
    expect(aria("部屋 Docs を上へ移動").disabled).toBe(false);
  });

  it("applies a saved order on load and puts a room it does not name last", async () => {
    localStorage.setItem(ROOM_ORDER_STORAGE_KEY, JSON.stringify(["r2", "r1"]));
    await mountApp("operator");

    expect(kinds()).toEqual(["toolbar", "header:r2", "header:r1", "card:h.b", "header:lobby", "card:h.a"]);
  });

  it("is open to a viewer: it changes only what this browser shows", async () => {
    await mountApp("viewer");

    aria("部屋 Review を上へ移動").click();
    await tick();

    expect(kinds()).toEqual(["header:r1", "card:h.b", "header:lobby", "card:h.a", "header:r2"]);
  });

  it("has no control on the group of rooms the server did not confirm", async () => {
    await mountApp("viewer", { ...RAW, memberships: { "h.b": "r1" } });

    expect(document.querySelector('[data-room="unknown"] button.reorder')).toBeNull();
    expect(document.querySelector('[data-room="r1"] button.reorder')).not.toBeNull();
  });

  it("steps the detail view's next button through the new order", async () => {
    const h = await mountApp("operator", { ...RAW, memberships: { "h.a": "lobby", "h.b": "r1", "h.c": "r2" } });
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo"), "h.c": envelope("h.c", "Charlie") });
    await tick();
    aria("部屋 Docs を上へ移動").click();
    await tick();
    document.querySelector<HTMLButtonElement>("button[aria-label='Alpha の詳細を開く']")!.click();
    await tick();

    expect(document.querySelector("button[aria-label='次のエージェント Charlie へ']")).not.toBeNull();
    expect(document.querySelector("button[aria-label='次のエージェント Bravo へ']")).toBeNull();
  });
});

describe("who sees the controls", () => {
  it("shows an operator create, rename, delete (never on the lobby) and a move on each tile", async () => {
    await mountApp("operator");

    expect(button("部屋を作成")).toBeDefined();
    const renames = [...document.querySelectorAll<HTMLButtonElement>("button[aria-label^='部屋'][aria-label$='を改名']")];
    expect(renames.map((b) => b.getAttribute("aria-label"))).toEqual(["部屋 ロビー を改名", "部屋 Review を改名", "部屋 Docs を改名"]);
    const deletes = [...document.querySelectorAll<HTMLButtonElement>("button[aria-label^='部屋'][aria-label$='を削除']")];
    expect(deletes.map((b) => b.getAttribute("aria-label"))).toEqual(["部屋 Review を削除", "部屋 Docs を削除"]);
    expect(document.querySelectorAll("button[aria-label$='を別の部屋へ移動']")).toHaveLength(2);
  });

  it("shows a viewer the rooms and who is in them, and no control", async () => {
    await mountApp("viewer");

    expect(kinds()).toEqual(["header:lobby", "card:h.a", "header:r1", "card:h.b", "header:r2"]);
    expect(button("部屋を作成")).toBeUndefined();
    expect(document.querySelector("button[aria-label$='を改名']")).toBeNull();
    expect(document.querySelector("button[aria-label$='を削除']")).toBeNull();
    expect(document.querySelector("button[aria-label$='を別の部屋へ移動']")).toBeNull();
  });

  it("drops the controls of a viewer-downgraded rejoin", async () => {
    const h = await mountApp("operator");
    expect(button("部屋を作成")).toBeDefined();

    h.onJoined?.();
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha"), "h.b": envelope("h.b", "Bravo") });
    h.onRoomsSnapshot?.(snapshot(RAW));
    await tick();

    expect(button("部屋を作成")).toBeUndefined();
    expect(document.querySelector("button[aria-label$='を別の部屋へ移動']")).toBeNull();
  });
});

describe("the dialog", () => {
  it("opens on a tile's move button, and a rejoin closes it", async () => {
    const h = await mountApp("operator");

    document.querySelector<HTMLButtonElement>("button[aria-label='Alpha を別の部屋へ移動']")!.click();
    await vi.waitFor(() => expect(document.querySelector("dialog")?.getAttribute("aria-label")).toBe("Alpha を別の部屋へ移動"));
    await vi.waitFor(() => expect(text()).toContain("この移動で 1 件の会話が閉じます。"));

    h.onJoined?.();
    await tick();

    expect(document.querySelector("dialog")).toBeNull();
  });

  it("reconnects after an unconfirmed move only when the operator presses reload", async () => {
    captured.moveAgent = vi.fn(async () => { throw new Error("room_change_unconfirmed"); });
    await mountApp("operator");

    document.querySelector<HTMLButtonElement>("button[aria-label='Alpha を別の部屋へ移動']")!.click();
    await vi.waitFor(() => expect(button("移動する")?.disabled).toBe(false));
    button("移動する")!.click();
    await vi.waitFor(() => expect(button("読み直す")).toBeDefined());
    expect(captured.reconnect).not.toHaveBeenCalled();

    button("読み直す")!.click();
    await tick();

    expect(captured.reconnect).toHaveBeenCalledTimes(1);
    expect(document.querySelector("dialog")).toBeNull();
  });
});

describe("offline tiles", () => {
  it("are separated by room too, an empty room left out", async () => {
    const h = await mountApp("operator");

    h.onDirectory?.({
      "h.off": { persona: { id: "p", name: "Off", sprite_set: "p" }, display_name: "Off", last_seen: null },
    });
    h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: { ...RAW.memberships, "h.off": "r2" } }));
    await tick();

    const headers = [...document.querySelectorAll(".offline .room-header")];
    expect(headers.map((x) => x.querySelector("h3")?.textContent)).toEqual(["Docs"]);
    expect(document.querySelector(".offline button[aria-label$='を改名']")).toBeNull();
  });
});

describe("open conversations (issue #536)", () => {
  const talk = (...participants: string[]): OpenConversation =>
    ({ participants, turns: 4, tokens: 900, startedAt: "2026-12-25T05:00:00Z" });
  const squash = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, " ").trim() ?? null;
  const row = () => document.querySelector(".open-conversations");
  const mark = (name: string) => squash([...document.querySelectorAll("article")]
    .find((card) => card.querySelector("h2")?.textContent === name)?.querySelector(".partners"));
  async function send(h: KaoiroHandlers, rows: OpenConversation[], incomplete = false): Promise<void> {
    h.onOpenConversations!({ rows, incomplete });
    await tick();
  }

  it.each(["operator", "viewer"] as const)("shows %s who talks with whom, and follows each frame", async (role) => {
    const h = await mountApp(role);
    // Nothing is said before a frame: an older server sends none.
    expect([row(), mark("Alpha"), mark("Bravo")]).toEqual([null, null, null]);

    await send(h, [talk("h.a", "h.b")]);
    expect([mark("Alpha"), mark("Bravo")]).toEqual(["⇔ Bravo", "⇔ Alpha"]);
    expect(squash(row()!.querySelector("summary"))).toBe("開いている会話 (1件)");
    expect(squash(row()!.querySelector("ul li"))).toMatch(
      /^Alpha ⇔ Bravo 4 turn・約 900 token・12\/25 \d\d:\d\d から$/,
    );
    expect(row()!.textContent).not.toContain("一部の会話を表示できません");

    row()!.querySelector("details")!.open = true;
    // jsdom sends no `toggle`; the browser spec opens it with a click.
    row()!.querySelector("details")!.dispatchEvent(new Event("toggle"));
    await send(h, []);
    expect([row(), mark("Alpha")]).toEqual([null, null]);

    await send(h, [], true);
    expect(squash(row())).toBe("開いている会話 (0件) 一部の会話を表示できません");
    expect(mark("Alpha")).toBeNull();
    expect(row()!.querySelector("details")!.open).toBe(true);
  });

  it("names two partners and counts the rest, a partner of two conversations once", async () => {
    const h = await mountApp("viewer");

    await send(h, [talk("h.a", "h.b"), talk("h.a", "h.c"), talk("h.a", "h.b")]);
    // `h.c` is no agent this client holds: it is named by its id.
    expect(mark("Alpha")).toBe("⇔ Bravo、h.c");

    await send(h, ["h.b", "h.c", "h.d", "h.e", "h.f", "h.g", "h.h"].map((id) => talk("h.a", id)));
    expect(mark("Alpha")).toBe("⇔ Bravo、h.c ほか 5");
    expect(document.querySelector(".partners")!.getAttribute("title")).toBe("Bravo、h.c、h.d、h.e、h.f、h.g、h.h");

    setLocale("en");
    await tick();
    expect(mark("Alpha")).toBe("⇔ Bravo, h.c +5");
    expect(squash(row()!.querySelector("summary"))).toBe("Open conversations (7)");
    expect(squash(row()!.querySelector("ul li"))).toMatch(
      /^Alpha ⇔ Bravo 4 turns · about 900 tokens · since 12\/25, \d\d:\d\d$/,
    );
    setLocale("ja");
  });

  it("lists the rows by room, in the grid's order", async () => {
    localStorage.setItem(ROOM_ORDER_STORAGE_KEY, JSON.stringify(["r2", "r1"]));
    const h = await mountApp("operator", {
      ...RAW, memberships: { "h.a": "lobby", "h.c": "lobby", "h.b": "r1", "h.d": "r1", "h.e": "r2", "h.f": "r2" },
    });

    await send(h, [talk("h.b", "h.d"), talk("h.a", "h.c"), talk("h.e", "h.f")]);

    const list = [...row()!.querySelectorAll("h3, ul li")].map((el) => squash(el)!.split(" 4 turn")[0]);
    const rooms = [...document.querySelectorAll(".live-dashboard .room-header h3")].map((el) => el.textContent);
    expect(list.filter((line) => rooms.includes(line!))).toEqual(rooms);
    expect(list).toEqual(["Docs", "h.e ⇔ h.f", "Review", "Bravo ⇔ h.d", "ロビー", "Alpha ⇔ h.c"]);
  });

  it("leaves an offline card without a mark", async () => {
    const h = await mountApp("operator");
    h.onSnapshot({
      "h.a": envelope("h.a", "Alpha"),
      "h.b": { ...envelope("h.b", "Bravo"), state: "disconnected" } as Envelope,
    });

    await send(h, [talk("h.a", "h.b")]);

    expect([mark("Alpha"), mark("Bravo")]).toEqual(["⇔ Bravo", null]);
  });

  it("forgets the list on a rejoin and on a logout", async () => {
    const h = await mountApp("operator");
    await send(h, [talk("h.a", "h.b")]);
    h.onJoined?.();
    h.onSnapshot({ "h.a": envelope("h.a", "Alpha") });
    await tick();
    expect([row(), mark("Alpha")]).toEqual([null, null]);

    await send(h, [talk("h.a", "h.b")]);
    vi.stubGlobal("confirm", () => true);
    captured.handlers = null;
    document.querySelector<HTMLButtonElement>("header button.logout")!.click();
    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('input[type="password"]');
      if (found === null) throw new Error("no login form yet");
      return found;
    });
    input.value = "token";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const again = await vi.waitFor(() => {
      if (captured.handlers === null) throw new Error("not connected yet");
      return captured.handlers as KaoiroHandlers;
    });
    again.onStatus("connected");
    again.onSnapshot({ "h.a": envelope("h.a", "Alpha") });
    await tick();
    expect(document.querySelector("article")).not.toBeNull();
    expect([row(), mark("Alpha")]).toEqual([null, null]);
  });
});

describe("language", () => {
  it("repaints the separators and buttons, and keeps the names an operator chose", async () => {
    await mountApp("operator");

    setLocale("en");
    await tick();

    const headers = [...document.querySelectorAll(".live-dashboard .room-header h3")];
    expect(headers.map((h) => h.textContent)).toEqual(["Lobby", "Review", "Docs"]);
    expect(button("Create room")).toBeDefined();
    expect(document.querySelector("button[aria-label='Rename room Review']")).not.toBeNull();
    expect(document.querySelectorAll("button[aria-label^='Move '][aria-label$=' to another room']")).toHaveLength(2);
    expect(text()).toContain("No agents in this room");
  });
});

describe("the room controls display setting (issue 1098)", () => {
  const all = (selector: string) => document.querySelectorAll(selector).length;
  // Every room control of the grid, live and offline, by kind.
  const controls = () => ({
    create: button("部屋を作成") === undefined ? 0 : 1,
    reorder: all(".room-header button.reorder"),
    rename: all("button[aria-label^='部屋'][aria-label$='を改名']"),
    delete: all("button[aria-label^='部屋'][aria-label$='を削除']"),
    cleanup: all("button[aria-label^='部屋'][aria-label$='を後片付け']"),
    liveMove: all(".live-dashboard button[aria-label$='を別の部屋へ移動']"),
    offlineMove: all(".offline button[aria-label$='を別の部屋へ移動']"),
  });
  const none = { create: 0, reorder: 0, rename: 0, delete: 0, cleanup: 0, liveMove: 0, offlineMove: 0 };

  async function withOffline(h: KaoiroHandlers): Promise<void> {
    h.onDirectory?.({
      "h.off": { persona: { id: "p", name: "Off", sprite_set: "p" }, display_name: "Off", last_seen: null },
    });
    h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: { ...RAW.memberships, "h.off": "r2" } }));
    await tick();
  }

  async function setControls(enabled: boolean): Promise<void> {
    updateSettings({ gridRoomControlsEnabled: enabled });
    await tick();
  }

  it("is on by default: an operator sees every room control, live and offline", async () => {
    expect(settings.gridRoomControlsEnabled).toBe(true);
    await withOffline(await mountApp("operator"));

    expect(controls()).toEqual({
      create: 1, reorder: 6, rename: 3, delete: 2, cleanup: 3, liveMove: 2, offlineMove: 1,
    });
  });

  it("off: an operator sees no room control, but the rooms, counts and disclosures stay", async () => {
    await withOffline(await mountApp("operator"));
    await setControls(false);

    expect(controls()).toEqual(none);
    expect(kinds()).toEqual(["header:lobby", "card:h.a", "header:r1", "card:h.b", "header:r2"]);
    expect([...document.querySelectorAll(".live-dashboard .room-header h3")].map((h) => h.textContent))
      .toEqual(["ロビー", "Review", "Docs"]);
    expect(all(".live-dashboard .room-header .count")).toBe(3);
    expect(all(".live-dashboard .grid-room-toggle")).toBe(3);
    expect(document.querySelector(".offline .room-header h3")?.textContent).toBe("Docs");
  });

  it("a viewer sees only the order buttons when on, and nothing when off", async () => {
    await mountApp("viewer");
    expect(controls()).toEqual({ ...none, reorder: 6 });

    await setControls(false);

    expect(controls()).toEqual(none);
    expect(all(".live-dashboard .grid-room-toggle")).toBe(3);
  });

  it("switching back on restores the controls without a reload", async () => {
    await mountApp("operator");
    await setControls(false);
    await setControls(true);

    expect(controls()).toEqual({ ...none, create: 1, reorder: 6, rename: 3, delete: 2, cleanup: 3, liveMove: 2 });
  });

  it("keeps applying the saved order and the folded rooms while the controls are hidden", async () => {
    localStorage.setItem(ROOM_ORDER_STORAGE_KEY, JSON.stringify(["r2", "r1"]));
    localStorage.setItem(ROOM_FOLD_STORAGE_KEY, JSON.stringify(["room:r1"]));
    await mountApp("operator");
    await setControls(false);

    expect(kinds()).toEqual(["header:r2", "header:r1", "card:h.b", "header:lobby", "card:h.a"]);
    const bravo = rows().find((li) => li.querySelector("article")?.textContent?.includes("Bravo")) as HTMLElement;
    expect(bravo.hidden).toBe(true);
    expect(JSON.parse(localStorage.getItem(ROOM_ORDER_STORAGE_KEY)!)).toEqual(["r2", "r1"]);
    expect(JSON.parse(localStorage.getItem(ROOM_FOLD_STORAGE_KEY)!)).toEqual(["room:r1"]);
  });

  it("does not close a move dialog that is already open, and the move still goes out", async () => {
    const move = vi.fn(async () => ({ closedCount: 0, movedCount: 1 }));
    captured.moveAgent = move;
    await mountApp("operator");
    document.querySelector<HTMLButtonElement>("button[aria-label='Alpha を別の部屋へ移動']")!.click();
    await vi.waitFor(() => expect(button("移動する")?.disabled).toBe(false));

    await setControls(false);

    expect(controls().liveMove).toBe(0);
    expect(document.querySelector("dialog")?.getAttribute("aria-label")).toBe("Alpha を別の部屋へ移動");
    button("移動する")!.click();
    await vi.waitFor(() => expect(move).toHaveBeenCalledTimes(1));
  });

  it("does not close a room cleanup confirmation that is already open", async () => {
    await mountApp("operator");
    document.querySelector<HTMLButtonElement>("button[aria-label='部屋 Review を後片付け']")!.click();
    await vi.waitFor(() =>
      expect(document.querySelector("dialog")?.getAttribute("aria-label")).toBe("部屋 Review の後片付け"));

    await setControls(false);

    expect(controls().cleanup).toBe(0);
    expect(document.querySelector("dialog")?.getAttribute("aria-label")).toBe("部屋 Review の後片付け");
    button("キャンセル")!.click();
    await tick();
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("does not change what an empty grid shows: rooms for an operator, the hint for a viewer", async () => {
    for (const role of ["operator", "viewer"] as const) {
      const shown: string[] = [];
      for (const enabled of [true, false]) {
        await setControls(enabled);
        component = mount(App, { target: document.body });
        await vi.waitFor(() => {
          if (captured.handlers === null) throw new Error("not connected yet");
        });
        const h = captured.handlers!;
        h.onStatus("connected");
        if (role === "operator") h.onHosts?.([], false);
        h.onSnapshot({});
        h.onRoomsSnapshot?.(snapshot({ ...RAW, memberships: {} }));
        await tick();
        const hint = text().includes("no agents yet");
        const headers = all(".live-dashboard .room-header");
        const empty = all(".live-dashboard .room-header .empty");
        shown.push(`${role}:${hint}:${headers}:${empty}`);
        await unmount(component);
        component = null;
        document.body.innerHTML = "";
        captured.handlers = null;
      }
      expect(shown[1], role).toBe(shown[0]);
      expect(shown[0]).toBe(role === "operator" ? "operator:false:3:3" : "viewer:true:0:0");
    }
  });
});
