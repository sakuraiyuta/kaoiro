// The dashboard's copy of the state sheets (issue #2092): the current list of
// each listed room, for its open matter or for the time without one.
import { LOBBY_ID } from "./rooms";
import { randomUUID } from "./uuid";
import type {
  PanelChange, SheetChange, SheetFailure, SheetMatter, SheetPanel, SheetRow,
  SheetSnapshot,
} from "./stateSheet";

export interface SheetWire {
  readStateSheet: (roomId: string, requestId: string) => Promise<void>;
}

type Baseline = {
  target: string;
  rows: SheetRow[];
  panels: SheetPanel[] | null | undefined;
};
// One read of one room. A later read replaces it, so a reply or a snapshot
// of an older one finds another object and changes nothing.
type Read = { readonly id: string };

class RoomSheet {
  read: Read | null = null;
  // Rows confirmed for `read`. Only a matching baseline sets it.
  baseline = $state.raw<Baseline | null>(null);
  failed = $state(false);

  drop(failed: boolean): void {
    this.baseline = null;
    this.failed = failed;
  }
}

export interface RoomSection {
  roomId: string;
  matter: SheetMatter | null;
  status: "ready" | "unconfirmed" | "unavailable";
  rows: SheetRow[];
  /** `null` when the panels cannot be read; absent from a server without them. */
  panels: SheetPanel[] | null | undefined;
}

const byName = (a: SheetRow, b: SheetRow) =>
  a.display_name.localeCompare(b.display_name) ||
  a.agent_id.localeCompare(b.agent_id);

export class StateSheets {
  supported = $state(false);
  // The open matter of each room; null until this join has said.
  matters = $state.raw<ReadonlyMap<string, SheetMatter> | null>(null);
  mattersUnavailable = $state(false);
  #rooms = $state.raw<string[]>([]);
  #sheets = $state.raw<ReadonlyMap<string, RoomSheet>>(new Map());
  // The server said every sheet is unavailable on this join. It can say so
  // before any room is held, and only a reset or a new join takes it back.
  #allUnavailable = false;

  readonly #wire: () => SheetWire | null;

  constructor(wire: () => SheetWire | null) {
    this.#wire = wire;
  }

  sections = $derived.by((): RoomSection[] =>
    [...this.#sheets].map(([roomId, sheet]) => ({
      roomId,
      matter: this.matters?.get(roomId) ?? null,
      status: sheet.baseline ? "ready"
        : sheet.failed ? "unavailable" : "unconfirmed",
      rows: sheet.baseline ? [...sheet.baseline.rows].sort(byName) : [],
      panels: sheet.baseline?.panels,
    })));

  /** A join replaced the previous one, or ended: nothing held carries over. */
  reset(): void {
    this.supported = false;
    this.matters = null;
    this.mattersUnavailable = false;
    this.#rooms = [];
    this.#sheets = new Map();
    this.#allUnavailable = false;
  }

  join(supported: boolean): void {
    this.reset();
    this.supported = supported;
  }

  setRooms(ids: string[]): void {
    this.#rooms = ids;
    this.#sync();
  }

  applyMatters(rows: SheetMatter[] | null): void {
    if (rows === null) {
      this.matters = null;
      this.mattersUnavailable = true;
      this.#sheets = new Map();
      return;
    }
    const before = this.matters;
    const after = new Map(rows.map((matter) => [matter.room_id, matter]));
    this.matters = after;
    this.mattersUnavailable = false;
    // Only a new or ended matter invalidates a room, never a title edit.
    for (const [roomId, sheet] of this.#sheets) {
      if (before?.get(roomId)?.id !== after.get(roomId)?.id)
        this.#readRoom(roomId, sheet);
    }
    this.#sync();
  }

  applySnapshot(snapshot: SheetSnapshot): void {
    const { room_id, request_id, target, rows, panels } = snapshot;
    const sheet = this.#sheets.get(room_id);
    if (!sheet || sheet.read?.id !== request_id) return;
    // A baseline for another target stays unconfirmed; no retry loop.
    if (!this.#expects(room_id, target)) return;
    sheet.baseline = { target, rows, panels };
    sheet.failed = false;
  }

  applyChange({ room_id, target, row, removed }: SheetChange): void {
    const sheet = this.#sheets.get(room_id);
    const held = sheet?.baseline;
    if (!sheet || !held) return;
    if (held.target !== target) {
      this.#readRoom(room_id, sheet);
      return;
    }
    const gone = new Set([...removed, row.agent_id]);
    sheet.baseline = {
      ...held,
      rows: [...held.rows.filter((r) => !gone.has(r.agent_id)), row],
    };
  }

  applyPanelChange(change: PanelChange): void {
    const sheet = this.#sheets.get(change.room_id);
    const held = sheet?.baseline;
    if (!sheet || !held) return;
    if (held.target !== change.target) {
      this.#readRoom(change.room_id, sheet);
      return;
    }
    if ("unavailable" in change) {
      sheet.baseline = { ...held, panels: null };
      return;
    }
    // Without a readable list, one row would pose as all of them.
    if (!held.panels) return;
    const gone = new Set([...change.removed, change.row.agent_id]);
    sheet.baseline = { ...held,
      panels: [...held.panels.filter((p) => !gone.has(p.agent_id)), change.row] };
  }

  applyFailure(failure: SheetFailure): void {
    if (failure.room_id === undefined) {
      this.#allUnavailable = true;
      for (const sheet of this.#sheets.values()) {
        sheet.read = null;
        sheet.drop(true);
      }
      return;
    }
    const sheet = this.#sheets.get(failure.room_id);
    if (!sheet) return;
    if ("request_id" in failure) {
      if (sheet.read?.id === failure.request_id) sheet.drop(true);
    } else if (sheet.baseline?.target === failure.target) {
      sheet.read = null;
      sheet.drop(true);
    }
  }

  /** The sheet owner restarted: every held report may be out of date. */
  applyReset(): void {
    this.#allUnavailable = false;
    for (const [roomId, sheet] of this.#sheets) this.#readRoom(roomId, sheet);
  }

  // Only current rooms; the lobby exists before the rooms snapshot arrives.
  #sync(): void {
    if (!this.supported || !this.matters) return;
    const ids = new Set([LOBBY_ID, ...this.#rooms]);
    const sheets = new Map<string, RoomSheet>();
    for (const id of ids) {
      const held = this.#sheets.get(id);
      const sheet = held ?? new RoomSheet();
      sheets.set(id, sheet);
      if (!held) this.#readRoom(id, sheet);
    }
    this.#sheets = sheets;
  }

  #readRoom(roomId: string, sheet: RoomSheet): void {
    const read = { id: randomUUID() };
    sheet.read = read;
    sheet.drop(false);
    const wire = this.#allUnavailable ? null : this.#wire();
    if (!wire) {
      sheet.failed = true;
      return;
    }
    wire.readStateSheet(roomId, read.id).catch(() => {
      if (sheet.read === read) sheet.drop(true);
    });
  }

  #expects(roomId: string, target: string): boolean {
    const open = this.matters?.get(roomId);
    return open ? target === open.id : target.startsWith("none:");
  }
}
