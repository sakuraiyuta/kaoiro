// State sheets (issue #2092): each agent's latest report, per room. The wire
// contract is docs/reference/protocol/channels.md#state-sheets.
import { policyObject } from "./deliveryPolicy";

export interface SheetStep {
  name: string;
  state: "done" | "active" | "planned";
  note?: string;
}

export interface SheetRow {
  agent_id: string;
  display_name: string;
  reported_at: string;
  revision: number;
  reached: string;
  next?: string;
  course: SheetStep[];
}

/** One author's read-only panel (issue #2094). */
export interface SheetPanel {
  agent_id: string;
  reported_at: string;
  revision: number;
  title: string;
  /** Checked where it is drawn; see panel.ts. */
  surface: unknown;
  text: string;
}

/** The rows of one target: a matter, or the time between two matters. */
export interface SheetSnapshot {
  room_id: string;
  request_id: string;
  target: string;
  rows: SheetRow[];
  /** `null` when the panels cannot be read; absent from a server without them. */
  panels?: SheetPanel[] | null;
}

export type PanelChange =
  | { room_id: string; target: string; row: SheetPanel; removed: string[] }
  | { room_id: string; target: string; unavailable: true };

export interface SheetChange {
  room_id: string;
  target: string;
  row: SheetRow;
  removed: string[];
}

/** What a failure covers: one read, one sheet, or every sheet. */
export type SheetFailure =
  | { room_id: string; request_id: string }
  | { room_id: string; target: string }
  | { room_id?: undefined };

export interface SheetMatter {
  id: string;
  room_id: string;
  title: string;
}

const isText = (value: unknown): value is string => typeof value === "string";
const isOptionalText = (value: unknown) => value === undefined || isText(value);

function isStep(step: unknown): step is SheetStep {
  return policyObject(step) && isText(step.name) && isOptionalText(step.note) &&
    (step.state === "done" || step.state === "active" ||
      step.state === "planned");
}

function isRow(row: unknown): row is SheetRow {
  return policyObject(row) && isText(row.agent_id) &&
    isText(row.display_name) && isText(row.reported_at) &&
    Number.isSafeInteger(row.revision) && isText(row.reached) &&
    isOptionalText(row.next) && Array.isArray(row.course) &&
    row.course.every(isStep);
}

function isPanel(row: unknown): row is SheetPanel {
  return policyObject(row) && isText(row.agent_id) &&
    isText(row.reported_at) && Number.isSafeInteger(row.revision) &&
    isText(row.title) && isText(row.text) && "surface" in row;
}

// A broken list says nothing about the reports, so only the panels fail. One
// panel per author is what the dialog can key its frames by.
const panelsOf = (raw: unknown) =>
  raw === undefined ? undefined
    : Array.isArray(raw) && raw.every(isPanel) &&
      new Set(raw.map((panel) => panel.agent_id)).size === raw.length
      ? raw : null;

export function parsePanelChange(raw: unknown): PanelChange | null {
  if (!policyObject(raw) || !isText(raw.room_id) || !isText(raw.target))
    return null;
  const { room_id, target, row, removed } = raw;
  if (raw.unavailable === true) return { room_id, target, unavailable: true };
  return isPanel(row) && Array.isArray(removed) && removed.every(isText)
    ? { room_id, target, row, removed } : null;
}

function isMatter(row: unknown): row is SheetMatter {
  return policyObject(row) && isText(row.id) && isText(row.room_id) &&
    isText(row.title);
}

export function parseSheetSnapshot(
  raw: unknown,
): { rows: SheetSnapshot } | { failure: SheetFailure } | null {
  if (!policyObject(raw)) return null;
  if (raw.unavailable === true) {
    const { room_id, request_id, target } = raw;
    if (isText(room_id) && isText(request_id))
      return { failure: { room_id, request_id } };
    if (isText(room_id) && isText(target))
      return { failure: { room_id, target } };
    return { failure: {} };
  }
  const { room_id, request_id, target, rows } = raw;
  const panels = panelsOf(raw.panels);
  return isText(room_id) && isText(request_id) && isText(target) &&
    Array.isArray(rows) && rows.every(isRow)
    ? { rows: { room_id, request_id, target, rows,
      ...(panels === undefined ? {} : { panels }) } }
    : null;
}

export function parseSheetChange(raw: unknown): SheetChange | null {
  return policyObject(raw) && isText(raw.room_id) && isText(raw.target) &&
    isRow(raw.row) && Array.isArray(raw.removed) && raw.removed.every(isText)
    ? { room_id: raw.room_id, target: raw.target, row: raw.row,
      removed: raw.removed }
    : null;
}

/** The open matters, `null` when the server cannot read them, `undefined`
 *  for a frame that says neither. */
export function parseMattersSnapshot(
  raw: unknown,
): SheetMatter[] | null | undefined {
  if (!policyObject(raw)) return undefined;
  if (raw.unavailable === true) return null;
  return Array.isArray(raw.matters) && raw.matters.every(isMatter)
    ? raw.matters : undefined;
}
