import "./isolation.setup";
// Issue #2094: only the fixed shapes of catalogs panels/v1 and v2 are drawn.
import { describe, expect, it } from "vitest";
import cases from "../../protocol/fixtures/panels-v1.json" with { type: "json" };
import assignmentCase from "../../protocol/fixtures/panels-v2.json" with
  { type: "json" };
import {
  drawnBlocks, PANEL_CATALOG, panelBlocks, safeText,
} from "../src/lib/panel";

const surface = () => structuredClone(cases[1]!.surface) as any;
const made = (s: any) => s.createSurface;
const block = (s: any, index: number) => made(s).components[index];

describe("panel surfaces", () => {
  it("draws the shared examples", () => {
    expect(panelBlocks(cases[0]!.surface)).toEqual(
      [{ kind: "text", text: "One" }]);
    expect(panelBlocks(cases[1]!.surface)!.map((b) => b.kind))
      .toEqual(["text", "table", "steps", "text"]);
  });

  it.each<[string, (s: any) => void]>([
    ["another version", (s) => { s.version = "1.1"; }],
    ["an extra key", (s) => { s.action = {}; }],
    ["another catalog", (s) => { made(s).catalogId += "x"; }],
    ["a data model", (s) => { made(s).dataModel = {}; }],
    ["another surface id", (s) => { made(s).surfaceId = "other"; }],
    ["a call", (s) => { block(s, 1)["@call"] = "x"; }],
    ["an unknown component", (s) => { block(s, 1).component = "Button"; }],
    ["a root that is not first", (s) => { made(s).components.reverse(); }],
    ["a missing reference", (s) => { block(s, 0).children.pop(); }],
    ["a repeated reference", (s) => { block(s, 0).children[1] = "b1"; }],
    ["a child that is the root", (s) => { block(s, 0).children[0] = "root"; }],
    ["a block out of order", (s) => { block(s, 1).id = "b2"; }],
    ["five blocks", (s) => {
      made(s).components.push({ id: "b5", component: "Text", text: "x" });
      block(s, 0).children.push("b5");
    }],
    ["a second table", (s) => {
      Object.assign(block(s, 1), block(s, 2), { id: "b1" });
      delete block(s, 1).text;
    }],
    ["a short row", (s) => { block(s, 2).rows[0].pop(); }],
    ["an unknown mark", (s) => { block(s, 2).rows[0][1].mark = "best"; }],
    ["an unknown state", (s) => { block(s, 3).items[0].state = "failed"; }],
    ["a bidi control", (s) => { block(s, 2).columns[0] = "a\u202eb"; }],
    ["a line break", (s) => { block(s, 3).items[0].text = "a\nb"; }],
    ["a control", (s) => { block(s, 1).text = "a\u0007"; }],
  ])("falls back to text for %s", (_, change) => {
    const changed = surface();
    change(changed);
    expect(panelBlocks(changed)).toBeNull();
  });

  // This page declares panels.v1, so it must draw the catalog at its limits.
  it("draws six columns, ten rows and twelve steps", () => {
    const full = surface();
    const range = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
    block(full, 2).columns = range(6);
    block(full, 2).rows = range(10).map(() => range(6));
    block(full, 3).items = range(12).map((text) => ({ state: "done", text }));
    const [, table, steps] = panelBlocks(full)! as any;
    expect([table.columns.length, table.rows.length, steps.items.length])
      .toEqual([6, 10, 12]);
  });

  it("lets only generated line breaks into the text rendering", () => {
    expect(safeText(cases[1]!.text)).toBe(true);
    for (const bad of ["a\u2028b", "a\u200fb", "a\tb", "a\u0085b"])
      expect(safeText(bad)).toBe(false);
  });
});

describe("assignment surfaces", () => {
  const surface = () => structuredClone(assignmentCase.surface) as any;
  const parts = (s: any) => s.createSurface.components;
  const table = (s: any) => parts(s)[1];
  // The example: row 0 is done, active, null; row 1 left out, stopped, null.
  const row = (s: any, index = 0) => table(s).rows[index];
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  // 32 three-byte characters fill 96 bytes.
  const wide = (chars: number) => "あ".repeat(chars);
  const addPart = (s: any, part: object) => {
    const id = `b${parts(s).length}`;
    parts(s).push({ id, ...part });
    parts(s)[0].children.push(id);
  };

  it("draws the example and the largest table beside basic parts", () => {
    expect(drawnBlocks(assignmentCase.title, surface())).toEqual([{
      kind: "assignments", stages: table(surface()).stages,
      rows: table(surface()).rows,
    }]);
    const full = surface();
    table(full).stages = range(6).map((i) =>
      ({ key: `s${i}`, name: `${i}`.padEnd(48, "x") }));
    table(full).rows = range(20).map((r) => ({
      key: `${r}`.padEnd(32, "k"), title: wide(32),
      agent_id: "a".repeat(256),
      cells: range(6).map(() => ({ state: "stopped", reason: wide(32) })),
    }));
    addPart(full, { component: "Text", text: "t".repeat(384) });
    addPart(full, { component: "Table", columns: ["c".repeat(96), "d"],
      rows: [["r".repeat(256), { mark: "plus", text: "m".repeat(256) }]] });
    addPart(full, { component: "Steps", items: [
      { state: "done", text: "s".repeat(256), note: "n".repeat(256) }] });
    expect(drawnBlocks(wide(32), full)!.map((b) => b.kind))
      .toEqual(["assignments", "text", "table", "steps"]);
  });

  // One case for each kind of fault that turns a panel into its text.
  it.each<[string, (s: any) => void]>([
    ["an extra key", (s) => { row(s).url = "x"; }],
    ["a later catalog", (s) => { s.createSurface.catalogId += "0"; }],
    ["assignments under v1",
      (s) => { s.createSurface.catalogId = PANEL_CATALOG; }],
    ["no assignments",
      (s) => { parts(s)[1] = { id: "b1", component: "Text", text: "x" }; }],
    ["an unknown state", (s) => { row(s).cells[0].state = "failed"; }],
    ["a date that does not exist",
      (s) => { row(s).cells[0].at = "2026-02-30T01:00:00Z"; }],
    ["a missing cell", (s) => { row(s).cells.pop(); }],
    ["a repeated row key", (s) => { row(s, 1).key = row(s).key; }],
    ["an assignee that is no ID", (s) => { row(s).agent_id = "a/b"; }],
    ["too many rows", (s) => {
      table(s).rows = range(21).map((i) => ({ ...row(s), key: `r${i}` }));
    }],
    ["a long reason", (s) => { row(s, 1).cells[0].reason = wide(33); }],
    ["a bidi control", (s) => { row(s).title = "a\u202eb"; }],
    ["a long basic part",
      (s) => { addPart(s, { component: "Text", text: "t".repeat(385) }); }],
  ])("falls back to text for %s", (_, change) => {
    const changed = surface();
    change(changed);
    expect(panelBlocks(changed)).toBeNull();
  });

  it("limits the title of an assignment panel only", () => {
    expect(drawnBlocks(wide(33), surface())).toBeNull();
    // Catalog v1 keeps the checks it had.
    expect(drawnBlocks(wide(33), cases[0]!.surface)).not.toBeNull();
  });
});
