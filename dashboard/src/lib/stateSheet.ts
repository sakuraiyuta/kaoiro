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

/** The rows of one target: a matter, or the time between two matters. */
export interface SheetSnapshot {
  room_id: string;
  request_id: string;
  target: string;
  rows: SheetRow[];
}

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
  return isText(room_id) && isText(request_id) && isText(target) &&
    Array.isArray(rows) && rows.every(isRow)
    ? { rows: { room_id, request_id, target, rows } }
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
