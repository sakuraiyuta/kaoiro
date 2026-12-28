import "./isolation.setup";
// Issue #2092: which rows the dashboard holds, and when it asks again.
import { describe, expect, it, vi } from "vitest";
import {
  parseSheetSnapshot, type SheetMatter, type SheetPanel, type SheetRow,
} from "../src/lib/stateSheet";
import { StateSheets } from "../src/lib/stateSheetStore.svelte";

const matter = (
  id: string, room: string, title = id,
): SheetMatter => ({ id, room_id: room, title });

const row = (agent: string, over: Partial<SheetRow> = {}): SheetRow => ({
  agent_id: agent, display_name: agent.toUpperCase(),
  reported_at: "2026-12-29T00:00:00Z", revision: 1, reached: `${agent} ok`,
  course: [], ...over,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setup() {
  const reads: { room: string; id: string; reply: ReturnType<typeof deferred<void>> }[] = [];
  const wire = {
    readStateSheet: vi.fn((room: string, id: string) => {
      const reply = deferred<void>();
      reads.push({ room, id, reply });
      return reply.promise;
    }),
  };
  const store = new StateSheets(() => wire);
  store.join(true);
  const last = (room: string) =>
    reads.filter((read) => read.room === room).at(-1)!;
  const rows = (room: string) =>
    store.sections.find((s) => s.roomId === room)!.rows.map((r) => r.agent_id);
  const status = (room: string) =>
    store.sections.find((s) => s.roomId === room)!.status;
  const baseline = (room: string, agents: string[], target?: string) =>
    store.applySnapshot({
      room_id: room, request_id: last(room).id,
      target: target ?? store.matters?.get(room)?.id ?? `none:room:${room}`,
      rows: agents.map((agent) => row(agent)),
    });
  return { store, wire, reads, last, rows, status, baseline };
}

// Two rooms with a live list each.
function live() {
  const env = setup();
  env.store.setRooms(["lobby", "r1"]);
  env.store.applyMatters([matter("m-lobby", "lobby")]);
  env.baseline("lobby", ["a"]);
  env.baseline("r1", ["b"]);
  env.wire.readStateSheet.mockClear();
  return env;
}

describe("loading", () => {
  it("waits for the first matters snapshot, then reads shown rooms once", () => {
    const { store, wire, reads } = setup();
    store.setRooms(["lobby", "r1"]);
    expect(wire.readStateSheet).not.toHaveBeenCalled();
    store.applyMatters([]);
    expect(reads.map((read) => read.room)).toEqual(["lobby", "r1"]);
    store.setRooms(["lobby", "r1", "r2"]);
    expect(reads.map((read) => read.room)).toEqual(["lobby", "r1", "r2"]);
  });

  it("shows the lobby and listed rooms, not a room only a matter names",
    () => {
      const { store, reads } = setup();
      store.applyMatters([matter("m-gone", "gone")]);
      expect(reads.map((read) => read.room)).toEqual(["lobby"]);
    });

  it("drops a room that is no longer listed", () => {
    const { store } = live();
    store.setRooms(["lobby"]);
    expect(store.sections.map((s) => s.roomId)).toEqual(["lobby"]);
  });
});

describe("baselines", () => {
  it("shows rows by name, then by agent id", () => {
    const { store, last } = setup();
    store.applyMatters([]);
    store.applySnapshot({
      room_id: "lobby", request_id: last("lobby").id,
      target: "none:room:lobby",
      rows: [
        row("z", { display_name: "Ann" }), row("b", { display_name: "Bo" }),
        row("a", { display_name: "Ann" }),
      ],
    });
    expect(store.sections[0]!.rows.map((r) => r.agent_id))
      .toEqual(["a", "z", "b"]);
  });

  it("takes only the latest read of a room", () => {
    const { store, baseline, last, rows } = live();
    const old = last("lobby").id;
    store.applyMatters([matter("m-new", "lobby")]);
    store.applySnapshot({
      room_id: "lobby", request_id: old, target: "m-new", rows: [row("x")],
    });
    expect(rows("lobby")).toEqual([]);
    baseline("lobby", ["y"]);
    expect(rows("lobby")).toEqual(["y"]);
  });

  it("leaves a list for the wrong target unconfirmed, with no retry", () => {
    const { store, wire, baseline, status } = setup();
    store.applyMatters([matter("m", "lobby")]);
    wire.readStateSheet.mockClear();
    baseline("lobby", ["a"], "none:room:lobby");
    expect(status("lobby")).toBe("unconfirmed");
    expect(wire.readStateSheet).not.toHaveBeenCalled();
    store.applyMatters([]);
    baseline("lobby", ["a"], "m");
    expect(status("lobby")).toBe("unconfirmed");
    baseline("lobby", ["a"], "none:closed:m");
    expect(status("lobby")).toBe("ready");
  });

  it("rejects the gap read before a matter was opened and closed", () => {
    const { store, baseline, last, status } = setup();
    store.applyMatters([]);
    const gap = last("lobby").id;
    store.applyMatters([matter("m", "lobby")]);
    store.applyMatters([]);
    store.applySnapshot({
      room_id: "lobby", request_id: gap, target: "none:room:lobby", rows: [],
    });
    expect(status("lobby")).toBe("unconfirmed");
    baseline("lobby", [], "none:closed:m");
    expect(status("lobby")).toBe("ready");
  });
});

describe("matter changes", () => {
  it("reads again only the room whose open matter changed", () => {
    const { store, wire, rows } = live();
    store.applyMatters([matter("m2", "lobby")]);
    expect(wire.readStateSheet.mock.calls.map(([room]) => room))
      .toEqual(["lobby"]);
    expect(rows("lobby")).toEqual([]);
    expect(rows("r1")).toEqual(["b"]);
  });

  it("keeps the lists through a title or goal edit", () => {
    const { store, wire, rows } = live();
    store.applyMatters([matter("m-lobby", "lobby", "new")]);
    expect(wire.readStateSheet).not.toHaveBeenCalled();
    expect(rows("lobby")).toEqual(["a"]);
    expect(store.sections[0]!.matter!.title).toBe("new");
  });

  it("clears the views when matters cannot be read, and reads on recovery",
    () => {
      const { store, wire } = live();
      store.applyMatters(null);
      expect(store.sections).toEqual([]);
      expect(store.mattersUnavailable).toBe(true);
      store.applyMatters([]);
      expect(wire.readStateSheet.mock.calls.map(([room]) => room))
        .toEqual(["lobby", "r1"]);
    });
});

describe("changes", () => {
  const change = (
    room: string, target: string, agent: string, removed: string[] = [],
  ) => ({
    room_id: room, target,
    row: row(agent, { reached: "new" }), removed,
  });

  it("removes the listed ids, then replaces the author's row", () => {
    const { store, rows } = live();
    store.applyChange(change("lobby", "m-lobby", "c"));
    store.applyChange(change("lobby", "m-lobby", "a", ["c"]));
    expect(rows("lobby")).toEqual(["a"]);
    expect(store.sections[0]!.rows[0]!.reached).toBe("new");
  });

  it("waits for the baseline", () => {
    const { store, rows, status } = setup();
    store.applyMatters([matter("m", "lobby")]);
    store.applyChange(change("lobby", "m", "a"));
    expect(status("lobby")).toBe("unconfirmed");
    expect(rows("lobby")).toEqual([]);
  });

  it("reads again only the room a change for another target names", () => {
    const { store, wire, rows, status } = live();
    store.applyChange(change("lobby", "m-other", "c"));
    expect(wire.readStateSheet.mock.calls.map(([room]) => room))
      .toEqual(["lobby"]);
    expect(status("lobby")).toBe("unconfirmed");
    expect(rows("r1")).toEqual(["b"]);
    store.applyChange(change("lobby", "m-other", "d"));
    expect(wire.readStateSheet).toHaveBeenCalledTimes(1);
  });
});

describe("panels", () => {
  const panel = (agent: string, revision = 1): SheetPanel => ({
    agent_id: agent, reported_at: "2026-12-29T00:00:00Z", revision,
    title: "t", surface: {}, text: "t",
  });
  const held = (store: StateSheets) =>
    store.sections[0]!.panels?.map((p) => [p.agent_id, p.revision]);
  const change = (target: string, agent: string, removed: string[] = []) =>
    ({ room_id: "lobby", target, row: panel(agent, 2), removed });
  function withPanels(panels?: SheetPanel[] | null) {
    const env = live();
    env.store.applyMatters([matter("m2", "lobby")]);
    env.store.applySnapshot({
      room_id: "lobby", request_id: env.last("lobby").id, target: "m2",
      rows: [row("a")], ...(panels === undefined ? {} : { panels }),
    });
    env.wire.readStateSheet.mockClear();
    return env;
  }

  it("removes the listed ids, then replaces the author's panel", () => {
    const { store } = withPanels([panel("a"), panel("b")]);
    store.applyPanelChange(change("m2", "a", ["b"]));
    expect(held(store)).toEqual([["a", 2]]);
    store.applyChange({ room_id: "lobby", target: "m2", row: row("c"),
      removed: [] });
    expect(held(store)).toEqual([["a", 2]]);
  });

  it("waits for a baseline and reads again for another target", () => {
    const { store, wire } = withPanels([panel("a")]);
    store.applyPanelChange(change("m-other", "a"));
    expect(wire.readStateSheet.mock.calls.map(([room]) => room))
      .toEqual(["lobby"]);
    store.applyPanelChange(change("m2", "b"));
    expect(store.sections[0]!.panels).toBeUndefined();
  });

  it("keeps the reports when only the panels become unavailable", () => {
    const { store, rows } = withPanels([panel("a")]);
    store.applyPanelChange(
      { room_id: "lobby", target: "m2", unavailable: true });
    expect(store.sections[0]!.panels).toBeNull();
    expect(rows("lobby")).toEqual(["a"]);
    // One later row must not pose as the whole list.
    store.applyPanelChange(change("m2", "a"));
    expect(store.sections[0]!.panels).toBeNull();
  });

  it("shows nothing for a server without panels", () => {
    const { store } = withPanels();
    store.applyPanelChange(change("m2", "a"));
    expect(store.sections[0]!.panels).toBeUndefined();
  });

  it.each([
    ["a list", [panel("a")], [panel("a")]],
    ["unavailable", "unavailable", null],
    ["a broken row", [{ agent_id: "a" }], null],
    ["one author twice", [panel("a"), panel("a", 2)], null],
    ["no key", undefined, undefined],
  ])("reads the snapshot panels as %s", (_, panels, expected) => {
    const frame = parseSheetSnapshot({ room_id: "lobby", request_id: "r",
      target: "t", rows: [], ...(panels === undefined ? {} : { panels }) });
    expect((frame as { rows: { panels?: unknown } }).rows.panels)
      .toEqual(expected);
  });
});

describe("failures", () => {
  it("marks the read that failed, not an older one", async () => {
    const { store, last, status } = live();
    store.applyMatters([matter("m2", "lobby")]);
    const older = last("lobby");
    store.applyMatters([]);
    older.reply.reject(new Error("timeout"));
    await Promise.resolve();
    expect(status("lobby")).toBe("unconfirmed");
    last("lobby").reply.reject(new Error("forbidden"));
    await Promise.resolve();
    expect(status("lobby")).toBe("unavailable");
  });

  it("applies each unavailable form to what it covers", () => {
    const { store, baseline, last, rows, status } = live();
    store.applyFailure({ room_id: "lobby", request_id: "other" });
    expect(rows("lobby")).toEqual(["a"]);
    store.applyFailure({ room_id: "lobby", target: "m-other" });
    expect(rows("lobby")).toEqual(["a"]);
    store.applyFailure({ room_id: "lobby", target: "m-lobby" });
    expect(status("lobby")).toBe("unavailable");
    baseline("lobby", ["late"]);
    expect(rows("lobby")).toEqual([]);
    expect(rows("r1")).toEqual(["b"]);

    store.applyFailure({});
    expect(status("r1")).toBe("unavailable");
    store.applySnapshot({
      room_id: "r1", request_id: last("r1").id, target: "none:room:r1",
      rows: [row("late")],
    });
    expect(rows("r1")).toEqual([]);
  });

  it.each(["before", "after"])(
    "asks for nothing once all sheets are unavailable %s the first matters",
    (when) => {
      const { store, wire, status } = setup();
      const quiet = (...rooms: string[]) => {
        expect(wire.readStateSheet).not.toHaveBeenCalled();
        expect(rooms.map(status)).toEqual(rooms.map(() => "unavailable"));
      };
      store.setRooms(["r1"]);
      if (when === "before") store.applyFailure({});
      store.applyMatters([]);
      // Checked before the clear below, which would hide the first reads.
      if (when === "before") quiet("lobby", "r1");
      if (when === "after") store.applyFailure({});
      wire.readStateSheet.mockClear();
      store.applyMatters([matter("m", "r1")]);
      quiet("lobby", "r1");
      store.applyMatters(null);
      store.applyMatters([matter("m", "r1")]);
      store.setRooms(["r1", "r2"]);
      quiet("lobby", "r1", "r2");
      store.applyReset();
      expect(wire.readStateSheet.mock.calls.map(([room]) => room))
        .toEqual(["lobby", "r1", "r2"]);
      store.applyFailure({});
      store.join(true);
      wire.readStateSheet.mockClear();
      store.setRooms(["r1"]);
      store.applyMatters([]);
      expect(wire.readStateSheet.mock.calls.map(([room]) => room))
        .toEqual(["lobby", "r1"]);
    });

  it("clears every held list on a reset and reads again", () => {
    const { store, wire, rows, status } = live();
    store.applyReset();
    expect(wire.readStateSheet.mock.calls.map(([room]) => room))
      .toEqual(["lobby", "r1"]);
    expect(rows("lobby")).toEqual([]);
    expect(status("r1")).toBe("unconfirmed");
  });

  it("holds nothing after a new join or an ended one", () => {
    const { store } = live();
    store.reset();
    expect(store.sections).toEqual([]);
    expect(store.matters).toBeNull();
    expect(store.supported).toBe(false);
  });
});
