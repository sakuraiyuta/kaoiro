import "./isolation.setup";
// @vitest-environment jsdom
// Issue #2092: the state sheet dialog through the default App wiring.
import { mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Envelope, KaoiroHandlers } from "../src/lib/protocol";
import type { SheetPanel, SheetRow } from "../src/lib/stateSheet";
import panelCases from "../../protocol/fixtures/panels-v1.json" with
  { type: "json" };
import assignmentCase from "../../protocol/fixtures/panels-v2.json" with
  { type: "json" };
import { setLocale } from "../src/lib/i18n/index.svelte";

const captured = vi.hoisted(() => ({
  handlers: null as KaoiroHandlers | null,
  nominate: vi.fn(async (_id: string, _agent: string | null) => {}),
  read: vi.fn(async (_room: string, _id: string) => {}),
}));

vi.mock("../src/lib/protocol", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/protocol")>(),
  connectKaoiro: (_url: string, handlers: KaoiroHandlers) => {
    captured.handlers = handlers;
    return {
      disconnect: () => {}, reconnect: () => {}, notifyOnline: () => {},
      clearActionMarker: async () => {}, getRestoreCwd: async () => null,
      readStateSheet: captured.read, setRoomRepresentative: captured.nominate,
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
  panels?: SheetPanel[] | null,
) {
  const [, id] = captured.read.mock.calls
    .filter(([at]) => at === roomId).at(-1)!;
  h.onSheetSnapshot?.({ room_id: roomId, request_id: id, target, rows,
    ...(panels === undefined ? {} : { panels }) });
}

// One of the two shared examples, drawn for an author.
const panel = (
  agent: string, index: number, over: Partial<SheetPanel> = {},
): SheetPanel => ({
  agent_id: agent, reported_at: "2026-12-29T09:05:00+09:00", revision: 1,
  title: panelCases[index]!.panel_content.title,
  surface: panelCases[index]!.surface, text: panelCases[index]!.text,
  ...over,
});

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

describe("agent IDs that also name inherited members", () => {
  const tile = (id: string) => [...document.querySelectorAll(".card")]
    .find((node) => node.querySelector(".id")?.textContent === id);
  const known = (id: string) => ({
    [id]: { display_name: "Renamed", persona: peer(id).persona!, last_seen: null },
  });
  const message = (id: string, text: string): Envelope => ({
    ...peer(id), type: "log", payload: { kind: "assistant", text },
  });

  it.each(["constructor", "__proto__", "host.normal"])(
    "reports, receives messages, renames, deletes and returns %s", async (id) => {
      const h = await start();
      const agents = { a: peer("a"), [id]: peer(id) };
      expect(Object.hasOwn(agents, id)).toBe(true);
      h.onSnapshot(agents);
      h.onRoomsSnapshot?.({
        rooms: [{ id: "lobby", name: null }, { id: "r1", name: "Room one" }],
        memberships: new Map([["a", "r1"], [id, "r1"]]), incomplete: false,
      });
      await tick();
      answer(h, "r1", "m1", [report(id), report("a")]);
      await open();
      expect(card(id).textContent).toContain("reached-" + id);
      expect(card("a").textContent).toContain("reached-a");
      sheet().querySelector<HTMLButtonElement>("header button")!.click();
      await tick();

      h.onEnvelope(message("a", "Neighbor line"));
      h.onEnvelope(message(id, "Private line"));
      h.onDirectory?.(known(id));
      h.onEnvelope({ ...peer(id), display_name: "Renamed" });
      await tick();
      expect(tile(id)!.querySelector("h2")!.textContent).toBe("Renamed");
      expect(tile(id)!.querySelector(".error-icon")).toBeNull();
      expect(tile(id)!.querySelector(".badge")).toBeNull();
      tile(id)!.querySelector<HTMLButtonElement>("button.open")!.click();
      await tick();
      const detail = () => document.querySelector(".detail");
      expect(detail()!.textContent).toContain("Private line");
      expect(detail()!.textContent).not.toContain("Neighbor line");
      expect(detail()!.querySelector('[data-testid="inter-agent-delivery-status"]')).toBeNull();
      expect(detail()!.querySelector('[data-testid="wrapper-build-info"]')).toBeNull();
      const policy = () => detail()!.querySelector(".delivery-policy")!;
      expect(policy().querySelector('[role="status"]')!.textContent).toBe("接続待ち");
      h.onDeliveryStatus?.(id, { issued_seq: 3, acked_seq: 2 });
      await tick();
      expect(detail()!.querySelector('[data-testid="inter-agent-delivery-status"]')
        ?.textContent).toContain("2/3");

      // The selected agent can temporarily be known only to the directory.
      h.onSnapshot({ a: peer("a") });
      await tick();
      expect(policy().textContent).toContain("保存設定: unknown");
      h.onAgentDeleted?.(id);
      await tick();
      expect(detail()).toBeNull();
      expect(tile(id)).toBeUndefined();
      expect(tile("a")).toBeDefined();
      h.onEnvelope(peer(id));
      await tick();
      // The selection survives deletion, so a returning agent reopens its detail.
      expect(detail()!.textContent).toContain(id.toUpperCase());
      expect(detail()!.textContent).not.toContain("Private line");
      detail()!.querySelector<HTMLButtonElement>("button.back")!.click();
      await tick();
      tile("a")!.querySelector<HTMLButtonElement>("button.open")!.click();
      await tick();
      expect(detail()!.textContent).toContain("Neighbor line");
    },
  );

  it("removes an offline agent without a transcript and keeps its neighbor", async () => {
    const h = await start();
    const id = "constructor";
    h.onSnapshot({ a: peer("a"), [id]: { ...peer(id), state: "disconnected" } });
    h.onDirectory?.(known(id));
    await tick();
    expect(tile(id)).toBeDefined();
    h.onAgentDeleted?.(id);
    await tick();
    expect(tile(id)).toBeUndefined();
    expect(tile("a")).toBeDefined();

    h.onDirectory?.(known(id));
    await tick();
    expect(tile(id)!.querySelector("h2")!.textContent).toBe("Renamed");
  });

  it("keeps new join traffic across an epoch change and a replay reset", async () => {
    const h = await start();
    const id = "__proto__";
    h.onHistory?.({}, {}, "old");
    h.onJoined?.();
    const agents = { [id]: peer(id) };
    expect(Object.hasOwn(agents, id)).toBe(true);
    h.onSnapshot(agents);
    h.onHosts?.([]);
    h.onEnvelope(message(id, "Discarded"));
    h.onHistoryReset?.(id, "r");
    h.onHistoryReplayEnvelope?.(id, {
      ...peer("a"), type: "inter_agent_message",
      payload: { to: id, kind: "inform", conversation_id: "c1",
        turn_number: 1, body: "Restored" },
    });
    h.onHistoryReplayComplete?.(id, "r");
    h.onHistory?.({}, {}, "new");
    await tick();
    tile(id)!.querySelector<HTMLButtonElement>("button.open")!.click();
    await tick();
    const detail = document.querySelector(".detail")!;
    expect(detail.textContent).toContain("Restored");
    expect(detail.textContent).not.toContain("Discarded");
  });

  it("clears, resets and restores agents that have no transcript yet", async () => {
    const h = await start();
    const ids = ["constructor", "toString", "valueOf", "hasOwnProperty"];
    const [cleared, renewed, reset, restored] = ids as [string, string, string, string];
    const talk = (to: string, ts: string, body: string) => ({
      ...peer("a"), ts, type: "inter_agent_message",
      payload: { to, kind: "inform", conversation_id: "c1", turn_number: 1, body },
    }) as unknown as Envelope;
    h.onSnapshot(Object.fromEntries(["a", ...ids].map((id) => [id, peer(id)])));
    h.onHistory?.({}, {}, "e1");
    const at = "2026-12-29T00:05:00Z";
    h.onHistoryCleared?.(cleared, "s1", at);
    h.onSessionResetCompleted?.({
      agent_id: renewed, mode: "clear", request_id: "r", clear_watermark: at,
    } as never);
    h.onHistoryReset?.(reset, "r1");
    h.onHistoryReplayEnvelope?.(restored, talk(restored, at, "Restored line"));
    for (const id of [cleared, renewed]) {
      h.onEnvelope(talk(id, "2026-12-29T00:04:00Z", "Hidden line"));
      h.onEnvelope(talk(id, "2026-12-29T00:06:00Z", "Later line"));
    }
    await tick();
    const read = async (id: string) => {
      tile(id)!.querySelector<HTMLButtonElement>("button.open")!.click();
      await tick();
      const text = document.querySelector(".detail")!.textContent!;
      document.querySelector<HTMLButtonElement>(".detail button.back")!.click();
      await tick();
      return text;
    };
    for (const id of [cleared, renewed]) {
      expect(await read(id)).toContain("Later line");
      expect(await read(id)).not.toContain("Hidden line");
    }
    expect(await read(restored)).toContain("Restored line");
  });
});

describe("representatives", () => {
  const header = () => document.querySelector(".live-dashboard .room-header")!;
  const choose = () => header().querySelector<HTMLButtonElement>(".choose");
  const save = () => document.querySelector<HTMLButtonElement>(
    ".room-dialog button[type=submit]")!;
  const radios = () => [...document.querySelectorAll<HTMLInputElement>(
    ".room-dialog input[type=radio]")];
  function refresh(h: KaoiroHandlers, id: string | null, cut = false) {
    h.onRoomsSnapshot?.({
      rooms: [{ id: "lobby", name: null, representative: id }],
      memberships: new Map([["a", "lobby"]]), incomplete: cut,
    });
  }

  it("shows only confirmed members and respects the room controls setting", async () => {
    const { updateSettings } = await import("../src/lib/settings.svelte");
    const h = await start();
    h.onStatus("connected");
    h.onRoomsSnapshot?.({
      rooms: [
        { id: "lobby", name: null, representative: "constructor" },
        { id: "r1", name: "one", representative: "a" },
      ],
      memberships: new Map([["a", "r1"]]), incomplete: false,
    });
    await tick();
    expect(header().querySelector(".representative")!.textContent)
      .toMatch(/constructor.*確認できません/s);
    updateSettings({ gridRoomControlsEnabled: false });
    try {
      await tick();
      expect(choose()).toBeNull();
      expect(header().textContent).toContain("constructor");
    } finally {
      updateSettings({ gridRoomControlsEnabled: true });
    }
    await tick();
    choose()!.click();
    await tick();
    expect(radios().map((r) => r.parentElement!.textContent!.trim()))
      .toEqual([expect.stringContaining("constructor"), "代表なし", "B b"]);
    radios()[2]!.click();
    await tick();
    h.onRoomsSnapshot?.({
      rooms: [
        { id: "lobby", name: null },
        { id: "r1", name: "one", representative: "a" },
      ],
      memberships: new Map([["a", "r1"]]), incomplete: false,
    });
    await tick();
    expect(save().disabled).toBe(true);
  });

  it.each(["", "a"])("keeps a missing ID until a deliberate choice '%s'",
    async (next) => {
      const h = await start();
      h.onStatus("connected");
      await tick();
      expect(choose()).toBeNull();
      expect(header().querySelector("details")!.textContent).toContain("上書き");
      refresh(h, "removed");
      await tick();
      expect(header().textContent).toContain("removed");
      choose()!.click();
      await tick();
      const [old, none, a] = radios();
      expect(old!.checked && old!.disabled).toBe(true);
      expect(save().disabled).toBe(true);
      save().click();
      expect(captured.nominate).not.toHaveBeenCalled();
      (next ? a : none)!.click();
      await tick();
      save().click();
      await tick();
      expect(captured.nominate.mock.calls).toEqual([["lobby", next || null]]);
      expect(header().textContent).toContain("removed");
      refresh(h, next || null);
      await tick();
      expect(header().textContent).toContain(next ? "A" : "代表なし");
    });

  it.each([null, "a"])("edits a deleted lobby ID to %s", async (id) => {
    const h = await start();
    h.onStatus("connected");
    h.onDirectory?.({ offline: {
      persona: { id: "offline" }, display_name: "A", last_seen: null,
    } });
    refresh(h, "offline");
    await tick();
    choose()!.click();
    await tick();
    const labels = radios().map((r) => r.parentElement!.textContent!.trim());
    expect(labels).toEqual(["代表なし", "A a", "B b", "A offline"]);
    h.onAgentDeleted?.("offline");
    await tick();
    expect(header().textContent).toContain("offline");
    expect(save().disabled).toBe(true);
    radios()[id === null ? 1 : 2]!.click();
    await tick();
    save().click();
    await tick();
    expect(captured.nominate.mock.calls).toEqual([["lobby", id]]);
  });

  it("permits a clear with no members but stops if the field disappears", async () => {
    const h = await start();
    h.onStatus("connected");
    h.onSnapshot({});
    refresh(h, "missing");
    await tick();
    choose()!.click();
    await tick();
    expect(radios()).toHaveLength(2);
    radios()[1]!.click();
    await tick();
    expect(save().disabled).toBe(false);
    h.onRoomsSnapshot?.({
      rooms: [{ id: "lobby", name: null }],
      memberships: new Map(), incomplete: false,
    });
    await tick();
    expect(save().disabled).toBe(true);
  });

  it("ignores a late reply after dismissing the dialog", async () => {
    const h = await start();
    h.onStatus("connected");
    refresh(h, "a");
    let finish!: () => void;
    captured.nominate.mockReturnValueOnce(new Promise<void>((resolve) => {
      finish = resolve;
    }));
    await tick();
    choose()!.click();
    await tick();
    save().click();
    await tick();
    document.querySelector(".room-dialog")!.closest("dialog")!
      .dispatchEvent(new Event("cancel"));
    await tick();
    choose()!.click();
    await tick();
    finish();
    await Promise.resolve();
    await tick();
    expect(save()).not.toBeNull();
  });

  it("blocks a vanished selection, keeps None and closes on a viewer rejoin", async () => {
    const h = await start();
    h.onStatus("connected");
    refresh(h, "b");
    await tick();
    choose()!.click();
    await tick();
    expect(radios()).toHaveLength(3);
    expect(save().disabled).toBe(false);
    refresh(h, "b", true);
    await tick();
    expect(save().disabled).toBe(true);
    expect(radios()[0]!.disabled).toBe(true);
    radios()[1]!.click();
    await tick();
    expect(save().disabled).toBe(false);
    h.onJoined?.();
    h.onSnapshot({ a: peer("a") });
    refresh(h, "removed");
    await tick();
    expect(radios()).toHaveLength(0);
    expect(choose()).toBeNull();
    expect(header().textContent).not.toContain("removed");
  });

  it("pins only the current member's report and renders the course once", async () => {
    const h = await start();
    refresh(h, "b");
    const plan = report("b", { course: [
      { name: "<img src=x>", state: "done" },
      { name: "next", state: "active" },
    ] });
    answer(h, "lobby", "none:room:lobby", [plan, report("a")]);
    await open();
    const first = () => room("lobby").querySelector("ul > li")!.getAttribute("data-agent");
    const course = () => room("lobby").querySelector(".leading-course");
    expect(first()).toBe("b");
    expect(course()!.textContent).toContain("name-b");
    expect(card("b").textContent).toContain("代表");
    expect(course()!.querySelector("time")!.dateTime).toBe(plan.reported_at);
    expect(course()!.querySelector("img")).toBeNull();
    expect(course()!.textContent).toMatch(/<img src=x>.*next/s);
    expect(card("b").querySelector("ol")).toBeNull();
    const reads = captured.read.mock.calls.length;
    for (const id of ["missing", null, "a", "b"]) {
      refresh(h, id, id === "b");
      await tick();
      expect(first()).toBe("a");
      expect(course()).toBeNull();
      expect(card("b").querySelector("ol")).not.toBeNull();
    }
    refresh(h, "b");
    await tick();
    expect(captured.read).toHaveBeenCalledTimes(reads);
    expect(first()).toBe("b");
    h.onSheetMatters?.([{ id: "m2", room_id: "lobby", title: "Next" }]);
    await tick();
    expect(course()).toBeNull();
    answer(h, "lobby", "m2", [report("a", {
      course: [{ name: "own plan", state: "active" }],
    })]);
    await tick();
    expect(first()).toBe("a");
    expect(course()).toBeNull();
    expect(card("a").textContent).not.toContain("代表");
    expect(card("a").querySelector("ol")!.textContent).toContain("own plan");
    h.onSheetChange?.({ room_id: "lobby", target: "m2", row: plan, removed: [] });
    await tick();
    expect(first()).toBe("b");
    expect(course()).not.toBeNull();
  });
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

describe("read-only panels", () => {
  const squeeze = (e: Element) => e.textContent!.replace(/\s+/g, " ").trim();
  const frames = () => [...sheet().querySelectorAll(".panel")];
  const frame = (id: string) =>
    sheet().querySelector(`[data-panel="${id}"]`)!;

  it("draws a table and numbered steps below the reports", async () => {
    const h = await start();
    answer(h, "r1", "m1", [report("a")], [panel("a", 1)]);
    await open();
    const drawn = frame("a");
    expect(squeeze(drawn.querySelector(".meta")!))
      .toBe("表示専用 name-a a 2026-12-29 00:05 UTC");
    expect(drawn.querySelector("h5")!.textContent).toBe('Drafts "A" | B');
    expect([...drawn.querySelectorAll("th")].map(squeeze))
      .toEqual(["Draft", "Time", "Risk"]);
    expect([...drawn.querySelectorAll("tbody tr")]
      .map((tr) => [...tr.querySelectorAll("td")].map(squeeze)))
      .toEqual([["A", "+ short", "− high"], ["B", "= same", "low"]]);
    expect([...drawn.querySelectorAll("ol li")].map(squeeze))
      .toEqual(["完了 Plan", "進行中 Test a | b", "予定 Ship"]);
    expect(drawn.querySelector(".scroll")!.getAttribute("tabindex")).toBe("0");
    expect(drawn.compareDocumentPosition(card("a")) &
      Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it("shows panels in a room without reports, by author", async () => {
    const h = await start();
    answer(h, "r1", "m1", [], [panel("z", 0), panel("b", 0)]);
    await open();
    expect(room("r1").textContent).toContain("報告はまだありません");
    expect(frames().map((f) => squeeze(f.querySelector(".meta")!))).toEqual([
      "表示専用 B b この部屋を離れた 2026-12-29 00:05 UTC",
      "表示専用 z この部屋を離れた 2026-12-29 00:05 UTC",
    ]);
  });

  it("shows other shapes as literal text and unsafe text as a notice", async () => {
    const h = await start();
    const markup = "<a href=http://x.test>x</a> **bold** http://y.test";
    answer(h, "r1", "m1", [], [
      panel("a", 0, { surface: {}, text: `Title: "t"\n${markup}` }),
      panel("b", 0, { surface: {}, text: "safe\u202eunsafe" }),
      panel("c", 0, { title: "t\u2028u" }),
    ]);
    await open();
    expect([...frame("a").querySelectorAll(".fallback")].map(squeeze))
      .toEqual(['Title: "t"', markup]);
    expect(frame("b").textContent).toContain("安全に表示できない");
    expect(frame("b").textContent).not.toContain("unsafe");
    expect(frame("c").querySelector("h5")).toBeNull();
    expect(frame("c").querySelector(".fallback")).not.toBeNull();
    expect(sheet().querySelectorAll(".panel a, .panel img, .panel button"))
      .toHaveLength(0);
  });

  it("draws a new revision afresh and keeps the reports on failure", async () => {
    const h = await start();
    answer(h, "r1", "m1", [report("a")], [panel("a", 1)]);
    await open();
    // A new revision is drawn in a new context, even with the same content.
    const table = frame("a").querySelector("table")!;
    h.onPanelChange?.({ room_id: "r1", target: "m1", removed: [],
      row: panel("a", 1, { revision: 2 }) });
    await tick();
    expect(table.isConnected).toBe(false);
    h.onPanelChange?.({ room_id: "r1", target: "m1", removed: [],
      row: panel("a", 0, { revision: 3 }) });
    await tick();
    expect(frame("a").querySelector("table")).toBeNull();
    expect(frame("a").querySelector("p[dir]")!.textContent).toBe("One");
    h.onPanelChange?.({ room_id: "r1", target: "m1", unavailable: true });
    await tick();
    expect(frames()).toHaveLength(0);
    expect(room("r1").textContent).toContain("パネルを読めません");
    expect(card("a").textContent).toContain("reached-a");
  });

  it("marks the panel of an author who is away, also without a report", async () => {
    const h = await start();
    answer(h, "r1", "m1", [], [panel("a", 0), panel("b", 0), panel("gone", 0)]);
    await open();
    const away = () => ["a", "b", "gone"].filter((id) =>
      frame(id).textContent!.includes("この部屋を離れた"));
    expect(away()).toEqual(["b", "gone"]);
    // Not known either way: no mark.
    h.onSnapshotIncomplete?.(true);
    await tick();
    expect(away()).toEqual(["b"]);
  });

  it("opens the sheet for authors named like object members", async () => {
    const h = await start();
    answer(h, "r1", "m1", [report("a")],
      ["constructor", "toString", "__proto__"].map((id) => panel(id, 0)));
    await open();
    expect(frames().map((f) => f.getAttribute("data-panel")).sort())
      .toEqual(["__proto__", "constructor", "toString"]);
    expect(squeeze(frame("constructor").querySelector(".meta")!))
      .toBe("表示専用 constructor この部屋を離れた 2026-12-29 00:05 UTC");
    expect(card("a").textContent).toContain("reached-a");
  });

  it("opens the sheet for a member named like an object member", async () => {
    const h = await start();
    h.onSnapshot({ a: peer("a"), constructor: peer("constructor") });
    h.onRoomsSnapshot?.({
      rooms: [{ id: "lobby", name: null }, { id: "r1", name: "Room one" }],
      memberships: new Map([["a", "r1"], ["constructor", "r1"]]),
      incomplete: false,
    });
    await tick();
    answer(h, "r1", "m1", [report("constructor")], [panel("constructor", 0)]);
    await open();
    expect(card("constructor").textContent).toContain("reached-constructor");
    expect(card("constructor").querySelector(".status-line")).toBeNull();
  });

  it("shows no panel area for a server without panels", async () => {
    const h = await start();
    answer(h, "r1", "m1", [report("a")]);
    await open();
    expect(frames()).toHaveLength(0);
    expect(room("r1").textContent).not.toContain("パネル");
  });
});

describe("assignment panels", () => {
  const squeeze = (e: Element) => e.textContent!.replace(/\s+/g, " ").trim();
  const frame = () => sheet().querySelector('[data-panel="a"]')!;
  const stageKeys = ["s1", "s2", "s3", "s4", "s5"];
  const empty = stageKeys.map(() => null);
  const work = (
    key: string, agent_id: string | null, cells: unknown[] = empty,
  ) => ({ key, title: `title-${key}`, agent_id, cells });

  // The shared example with its stages and rows replaced.
  function assignments(rows: object[], over: Partial<SheetPanel> = {}) {
    const surface = structuredClone(assignmentCase.surface) as any;
    Object.assign(surface.createSurface.components[1], {
      stages: stageKeys.map((key) => ({ key, name: `stage-${key}` })), rows,
    });
    return { agent_id: "a", reported_at: assignmentCase.reported_at,
      revision: 1, title: "Work", text: assignmentCase.text, surface, ...over };
  }
  const owners = () => [...frame().querySelectorAll("tbody tr")]
    .map((tr) => squeeze(tr.querySelector("td")!));
  const states = (index = 0) => [...frame()
    .querySelectorAll("tbody tr")[index]!.querySelectorAll("td")]
    .slice(1).map(squeeze);

  async function show(panels: SheetPanel[]) {
    const h = await start();
    answer(h, "r1", "m1", [], panels);
    await open();
    return h;
  }

  afterEach(() => { setLocale("auto"); });

  it("draws the shared example as a table with headings", async () => {
    await show([assignments([], { surface: assignmentCase.surface })]);
    const drawn = frame();
    expect([...drawn.querySelectorAll("thead th[scope=col]")].map(squeeze))
      .toEqual(["作業", "担当", "Design", "Build", "Check"]);
    expect([...drawn.querySelectorAll("tbody th[scope=row]")].map(squeeze))
      .toEqual(["App", "Guide"]);
    expect(states(0)).toEqual(["完了 2026-12-28 01:00 UTC (申告)",
      "作業中 2026-12-30 03:00 UTC", "— 未着手"]);
    expect(states(1)).toEqual(["省略 No change", '停止中 Waiting for "App"',
      "— 未着手"]);
    expect([...drawn.querySelectorAll(".legend li")].map(squeeze))
      .toEqual(["完了", "作業中", "停止中", "省略", "— 未着手"]);
    expect(drawn.querySelector(".scroll")!.getAttribute("tabindex")).toBe("0");
    // Marks are decoration: a screen reader gets each state word once.
    const marks = [...drawn.querySelectorAll("svg, .dash")];
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.filter((m) => m.getAttribute("aria-hidden") !== "true"))
      .toEqual([]);
  });

  it("names assignees from the directory by their whole ID", async () => {
    const h = await start();
    const named = (id: string, name: string) => ({
      ...peer(id), display_name: name,
    });
    const everyone = { a: peer("a"), desk: named("desk", "Desk"),
      "desk.writer2": named("desk.writer2", "Writer Two") };
    h.onSnapshot(everyone);
    // "desk.writer" begins one known ID and contains another.
    answer(h, "r1", "m1", [], [assignments([
      work("r1", "desk.writer"), work("r2", "desk.writer2"),
      work("r3", "desk"), work("r4", null), work("r5", "constructor"),
    ])]);
    await open();
    expect(owners()).toEqual(
      ["desk.writer", "Writer Two", "Desk", "担当未定", "constructor"]);
    const { "desk.writer2": _, ...rest } = everyone;
    h.onSnapshot(rest);
    await tick();
    expect(owners()[1]).toBe("desk.writer2");
  });

  it("marks only times the author declared, cut to the minute", async () => {
    const at = "2026-12-31T23:59:59Z";
    const cells = [
      { state: "done", at, source: "author" },
      { state: "done", at, source: "server" },
      { state: "active", at, source: "author" },
      { state: "active", at, source: "server" },
      null,
    ];
    await show([assignments([work("r1", null, cells)])]);
    expect(states()).toEqual([
      "完了 2026-12-31 23:59 UTC (申告)", "完了 2026-12-31 23:59 UTC",
      "作業中 2026-12-31 23:59 UTC (申告)", "作業中 2026-12-31 23:59 UTC",
      "— 未着手",
    ]);
    expect(frame().querySelector("td time")!.getAttribute("datetime")).toBe(at);
    setLocale("en");
    await tick();
    expect(states()).toEqual([
      "Done 2026-12-31 23:59 UTC (author)", "Done 2026-12-31 23:59 UTC",
      "In progress 2026-12-31 23:59 UTC (author)",
      "In progress 2026-12-31 23:59 UTC", "— Not started",
    ]);
  });

  it("keeps the table and its focus across revisions", async () => {
    const h = await show([assignments([work("r1", null)])]);
    const region = frame().querySelector<HTMLElement>(".scroll")!;
    const table = region.querySelector("table")!;
    region.focus();
    expect(document.activeElement).toBe(region);
    h.onPanelChange?.({ room_id: "r1", target: "m1", removed: [],
      row: assignments([
        work("r0", null),
        work("r1", null, [{ state: "stopped", reason: "wait" }, ...empty
          .slice(1)]),
      ], { revision: 2 }) });
    await tick();
    expect(frame().querySelector("table")).toBe(table);
    expect(document.activeElement).toBe(region);
    expect(states(1)[0]).toBe("停止中 wait");
    // A panel that stops being a table is drawn afresh.
    h.onPanelChange?.({ room_id: "r1", target: "m1", removed: [],
      row: panel("a", 0, { revision: 3 }) });
    await tick();
    expect(table.isConnected).toBe(false);
  });

  // Revisions change the table in place, so each step below also proves that
  // nothing of the step before is left.
  it("leaves nothing of an earlier revision behind", async () => {
    const h = await show([assignments([
      work("r1", null), work("r2", null), work("r3", null),
    ])]);
    let revision = 1;
    const apply = async (row: SheetPanel) => {
      h.onPanelChange?.({ room_id: "r1", target: "m1", removed: [],
        row: { ...row, revision: ++revision } });
      await tick();
    };
    const titles = () => [...frame().querySelectorAll("tbody th")].map(squeeze);
    const heads = () => [...frame().querySelectorAll("thead th")].map(squeeze);
    const shape = (rows: object[], keys: string[], extra: object[] = []) => {
      const panel = assignments(rows);
      const surface = panel.surface as any;
      const parts = surface.createSurface.components;
      parts[1].stages = keys.map((key) => ({ key, name: `stage-${key}` }));
      extra.forEach((part, i) => {
        parts.push({ id: `b${i + 2}`, ...part });
        parts[0].children.push(`b${i + 2}`);
      });
      return panel;
    };
    const two = (key: string) => work(key, null, [null, null]);
    const text = { component: "Text", text: "a-note" };
    // Fewer rows and stages, with one more part, then that part gone again.
    await apply(shape([two("r2"), two("r3")], ["s1", "s2"], [text]));
    expect(titles()).toEqual(["title-r2", "title-r3"]);
    expect(heads()).toEqual(["作業", "担当", "stage-s1", "stage-s2"]);
    expect(states()).toEqual(["— 未着手", "— 未着手"]);
    expect(frame().textContent).toContain("a-note");
    await apply(shape([two("r3"), two("r2")], ["s2", "s1"]));
    expect(titles()).toEqual(["title-r3", "title-r2"]);
    expect(heads()).toEqual(["作業", "担当", "stage-s2", "stage-s1"]);
    expect(frame().textContent).not.toContain("a-note");
    await apply(panel("a", 1));
    expect(frame().textContent).not.toContain("title-r3");
    expect(frame().querySelectorAll(".legend, svg")).toHaveLength(0);
    await apply(assignments([work("r1", null)]));
    expect(titles()).toEqual(["title-r1"]);
    expect(frame().querySelector("ol")).toBeNull();
    await apply(assignments([{ ...work("r1", null), url: "x" }]));
    expect(frame().querySelector("table, .legend")).toBeNull();
    await apply(assignments([work("r1", null)]));
    expect(frame().querySelector(".fallback")).toBeNull();
  });

  it("drops the old mark, time and owner when a cell changes", async () => {
    const done = { state: "done", at: "2026-12-28T01:00:00Z",
      source: "author" };
    const h = await show([assignments(
      [work("r1", "gone", [done, ...empty.slice(1)])])]);
    const cell = () => frame().querySelectorAll("tbody td")[1]!;
    expect(cell().querySelectorAll("svg.done, time")).toHaveLength(2);
    expect(owners()).toEqual(["gone"]);
    h.onPanelChange?.({ room_id: "r1", target: "m1", removed: [],
      row: assignments([work("r1", null, [
        { state: "stopped", reason: "wait" }, ...empty.slice(1),
      ])], { revision: 2 }) });
    await tick();
    expect(squeeze(cell())).toBe("停止中 wait");
    expect(cell().querySelectorAll("svg")).toHaveLength(1);
    expect(cell().querySelector("svg.done, time, .by-author, .dash"))
      .toBeNull();
    expect(owners()).toEqual(["担当未定"]);
    h.onPanelChange?.({ room_id: "r1", target: "m1", removed: [],
      row: assignments([work("r1", null)], { revision: 3 }) });
    await tick();
    expect(squeeze(cell())).toBe("— 未着手");
    expect(cell().querySelector("svg, bdi, time")).toBeNull();
  });

  it("shows a panel it cannot check as its text or a notice", async () => {
    const extra = assignments([{ ...work("r1", null), url: "x" }]);
    const h = await show([extra]);
    expect(frame().querySelector("table")).toBeNull();
    expect([...frame().querySelectorAll(".fallback")].map(squeeze))
      .toEqual(assignmentCase.text.split("\n"));
    for (const [revision, text] of [[2, "a\u202eb"], [3, ""]] as const) {
      h.onPanelChange?.({ room_id: "r1", target: "m1", removed: [],
        row: { ...extra, revision, text } });
      await tick();
      expect(frame().querySelector(".fallback")).toBeNull();
      expect(frame().textContent).toContain("安全に表示できない");
    }
  });
});
