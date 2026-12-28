// The drawn form of a read-only panel (issue #2094, ADR-0093): the fixed shape
// the server derives from catalog panels/v1. Anything else is shown as text.
import { policyObject } from "./deliveryPolicy";

export const PANEL_CATALOG =
  "https://github.com/sakuraiyuta/kaoiro/catalogs/panels/v1";

export type PanelCell = string | { mark: "plus" | "minus" | "equal"; text: string };
export interface PanelStep {
  state: "done" | "active" | "planned";
  text: string;
  note?: string;
}
export type PanelBlock =
  | { kind: "text"; text: string }
  | { kind: "table"; columns: string[]; rows: PanelCell[][] }
  | { kind: "steps"; items: PanelStep[] };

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

function block(raw: unknown): PanelBlock | null {
  if (!policyObject(raw)) return null;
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
      made.surfaceId !== "panel" || made.catalogId !== PANEL_CATALOG)
    return null;
  const [root, ...rest] = list(made.components, 2, 5) ?? [];
  if (!exactly(root, ["id", "component", "children"]) || root.id !== "root" ||
      root.component !== "Column") return null;
  // b1..bN in order: no missing, duplicate or cyclic reference fits that.
  const ids = rest.map((_, index) => `b${index + 1}`);
  if (!list(root.children, rest.length, rest.length)
    ?.every((id, index) => id === ids[index])) return null;
  const blocks = rest.map((raw, index) =>
    policyObject(raw) && raw.id === ids[index] ? block(raw) : null);
  const kinds = blocks.map((b) => b?.kind).filter((k) => k !== "text");
  return blocks.every((b): b is PanelBlock => !!b) &&
    new Set(kinds).size === kinds.length ? blocks : null;
}
