// The drawn form of a read-only panel (issue #2094, ADR-0093; assignments:
// issue #2161, ADR-0095): the fixed shape the server derives from catalog
// panels/v1 or panels/v2. Anything else is shown as text.
import { policyObject } from "./deliveryPolicy";

export const PANEL_CATALOG =
  "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v1";
export const PANEL_CATALOG_V2 =
  "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v2";

export type PanelCell = string | { mark: "plus" | "minus" | "equal"; text: string };
export interface PanelStep {
  state: "done" | "active" | "planned";
  text: string;
  note?: string;
}
export type AssignmentCell =
  | null
  | { state: "done" | "active"; at: string; source: "server" | "author" }
  | { state: "stopped" | "skipped"; reason: string };
export interface AssignmentStage {
  key: string;
  name: string;
}
export interface AssignmentRow {
  key: string;
  title: string;
  agent_id: string | null;
  cells: AssignmentCell[];
}
export interface Assignments {
  stages: AssignmentStage[];
  rows: AssignmentRow[];
}
export type PanelBlock =
  | { kind: "text"; text: string }
  | { kind: "table"; columns: string[]; rows: PanelCell[][] }
  | { kind: "steps"; items: PanelStep[] }
  | ({ kind: "assignments" } & Assignments);

// C0, DEL, C1, line and paragraph separators and the bidi controls.
const UNSAFE =
  /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;

/** The text rendering may break lines; no other string may. */
export const safeText = (value: string): boolean => !UNSAFE.test(value);
const isLine = (value: unknown): value is string =>
  typeof value === "string" && safeText(value) && !value.includes("\n");

function exactly(
  value: unknown, keys: string[],
): value is Record<string, unknown> {
  return policyObject(value) && Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

const list = (value: unknown, min: number, max: number): unknown[] | null =>
  Array.isArray(value) && value.length >= min && value.length <= max
    ? value : null;

function isCell(cell: unknown): cell is PanelCell {
  return isLine(cell) || (exactly(cell, ["mark", "text"]) &&
    ["plus", "minus", "equal"].includes(cell.mark as string) &&
    isLine(cell.text));
}

function isStep(step: unknown): step is PanelStep {
  const keys = policyObject(step) && Object.hasOwn(step, "note")
    ? ["state", "text", "note"] : ["state", "text"];
  return exactly(step, keys) &&
    ["done", "active", "planned"].includes(step.state as string) &&
    isLine(step.text) && (keys.length === 2 || isLine(step.note));
}

// Catalog v2 states its limits in UTF-8 bytes and refuses empty strings. The
// v1 checks above stay as they were.
const encoder = new TextEncoder();
const bounded = (value: unknown, max: number): value is string =>
  isLine(value) && value !== "" && encoder.encode(value).length <= max;
const distinct = (values: string[]) => new Set(values).size === values.length;

// Matched over the whole string: no trailing line break gets through.
const KEY = /^[A-Za-z0-9_-]{1,32}$/;
const ASSIGNEE = /^[A-Za-z0-9._-]{1,256}$/;
const UTC_SECOND = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const isKey = (value: unknown): value is string =>
  typeof value === "string" && KEY.test(value);

function isUtcSecond(value: unknown): value is string {
  if (typeof value !== "string" || !UTC_SECOND.test(value)) return false;
  const at = new Date(value);
  // Date rolls 30 February and hour 24 over instead of refusing them.
  return !Number.isNaN(at.getTime()) &&
    at.toISOString() === value.replace("Z", ".000Z");
}

function isAssignmentCell(cell: unknown): cell is AssignmentCell {
  if (cell === null) return true;
  if (exactly(cell, ["state", "at", "source"])) {
    return (cell.state === "done" || cell.state === "active") &&
      (cell.source === "server" || cell.source === "author") &&
      isUtcSecond(cell.at);
  }
  return exactly(cell, ["state", "reason"]) &&
    (cell.state === "stopped" || cell.state === "skipped") &&
    bounded(cell.reason, 96);
}

function isStage(stage: unknown): stage is AssignmentStage {
  return exactly(stage, ["key", "name"]) && isKey(stage.key) &&
    bounded(stage.name, 48);
}

function assignments(raw: Record<string, unknown>): PanelBlock | null {
  const stages = list(raw.stages, 1, 6);
  const rows = list(raw.rows, 1, 20);
  if (!stages?.every(isStage)) return null;
  const isRow = (row: unknown): row is AssignmentRow =>
    exactly(row, ["key", "title", "agent_id", "cells"]) && isKey(row.key) &&
    bounded(row.title, 96) && (row.agent_id === null ||
      (typeof row.agent_id === "string" && ASSIGNEE.test(row.agent_id))) &&
    !!list(row.cells, stages.length, stages.length)?.every(isAssignmentCell);
  if (!rows?.every(isRow)) return null;
  // The keys also identify the drawn rows and columns.
  if (!distinct(stages.map((s) => s.key)) ||
      !distinct(stages.map((s) => s.name)) ||
      !distinct(rows.map((r) => r.key))) return null;
  return { kind: "assignments", stages, rows };
}

/** The catalog v2 limits of the parts it shares with v1. */
function withinV2Limits(b: PanelBlock): boolean {
  switch (b.kind) {
    case "text":
      return bounded(b.text, 384);
    case "table":
      return b.columns.every((c) => bounded(c, 96)) && b.rows.every((row) =>
        row.every((c) => bounded(typeof c === "string" ? c : c.text, 256)));
    case "steps":
      return b.items.every((s) => bounded(s.text, 256) &&
        (s.note === undefined || bounded(s.note, 256)));
    default:
      return true;
  }
}

function block(raw: unknown, v2: boolean): PanelBlock | null {
  if (!policyObject(raw)) return null;
  if (v2 && exactly(raw, ["id", "component", "stages", "rows"]) &&
      raw.component === "Assignments") return assignments(raw);
  if (exactly(raw, ["id", "component", "text"]) && raw.component === "Text") {
    return isLine(raw.text) ? { kind: "text", text: raw.text } : null;
  }
  if (exactly(raw, ["id", "component", "items"]) && raw.component === "Steps") {
    const items = list(raw.items, 1, 12);
    return items?.every(isStep) ? { kind: "steps", items } : null;
  }
  if (!exactly(raw, ["id", "component", "columns", "rows"]) ||
      raw.component !== "Table") return null;
  const columns = list(raw.columns, 2, 6);
  const rows = list(raw.rows, 1, 10);
  if (!columns?.every(isLine) || !rows?.every((row): row is PanelCell[] =>
    !!list(row, columns.length, columns.length)?.every(isCell))) return null;
  return { kind: "table", columns, rows };
}

/** The blocks of a surface of exactly the catalog's shape, else `null`. */
export function panelBlocks(surface: unknown): PanelBlock[] | null {
  if (!exactly(surface, ["version", "createSurface"]) ||
      surface.version !== "1.0") return null;
  const made = surface.createSurface;
  if (!exactly(made, ["surfaceId", "catalogId", "components"]) ||
      made.surfaceId !== "panel" || (made.catalogId !== PANEL_CATALOG &&
        made.catalogId !== PANEL_CATALOG_V2))
    return null;
  const v2 = made.catalogId === PANEL_CATALOG_V2;
  const [root, ...rest] = list(made.components, 2, 5) ?? [];
  if (!exactly(root, ["id", "component", "children"]) || root.id !== "root" ||
      root.component !== "Column") return null;
  // b1..bN in order: no missing, duplicate or cyclic reference fits that.
  const ids = rest.map((_, index) => `b${index + 1}`);
  if (!list(root.children, rest.length, rest.length)
    ?.every((id, index) => id === ids[index])) return null;
  const blocks = rest.map((raw, index) =>
    policyObject(raw) && raw.id === ids[index] ? block(raw, v2) : null);
  const kinds = blocks.map((b) => b?.kind).filter((k) => k !== "text");
  if (!blocks.every((b): b is PanelBlock => !!b) ||
      new Set(kinds).size !== kinds.length) return null;
  return !v2 || (kinds.includes("assignments") &&
    blocks.every(withinV2Limits)) ? blocks : null;
}

/** The blocks to draw for a whole panel, `null` for its text instead. */
export function drawnBlocks(
  title: string, surface: unknown,
): PanelBlock[] | null {
  if (!isLine(title)) return null;
  const blocks = panelBlocks(surface);
  // Only catalog v2 limits the title here.
  return blocks?.some((b) => b.kind === "assignments") && !bounded(title, 96)
    ? null : blocks;
}
