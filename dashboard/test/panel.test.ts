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
  const row = (s: any, index = 0) => table(s).rows[index];
  // The example's cells: row 0 is done, active, null; row 1 is left out,
  // stopped, null.
  const cell = (s: any, r: number, c: number) => row(s, r).cells[c];
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  // 32 three-byte characters fill 96 bytes; one more is over.
  const wide = (chars: number) => "あ".repeat(chars);
  const addPart = (s: any, part: object) => {
    const id = `b${parts(s).length}`;
    parts(s).push({ id, ...part });
    parts(s)[0].children.push(id);
  };

  it("draws the shared example", () => {
    expect(drawnBlocks(assignmentCase.title, surface())).toEqual([{
      kind: "assignments", stages: table(surface()).stages,
      rows: table(surface()).rows,
    }]);
  });

  it("draws the largest table beside every basic part", () => {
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

  it("keeps keys that differ only in case", () => {
    const changed = surface();
    row(changed, 1).key = "APP";
    expect(panelBlocks(changed)).not.toBeNull();
  });

  it.each<[string, (s: any) => void]>([
    ["an extra key on the part", (s) => { table(s).title = "x"; }],
    ["an extra key on a stage", (s) => { table(s).stages[0].color = "red"; }],
    ["an extra key on a row", (s) => { row(s).url = "x"; }],
    ["an extra key on a timed cell", (s) => { cell(s, 0, 0).reason = "x"; }],
    ["an extra key on a reason cell",
      (s) => { cell(s, 1, 0).source = "author"; }],
    ["a timed cell without a source", (s) => { delete cell(s, 0, 0).source; }],
    ["another source", (s) => { cell(s, 0, 0).source = "client"; }],
    ["another state", (s) => { cell(s, 0, 0).state = "failed"; }],
    ["a stop without a reason", (s) => { delete cell(s, 1, 1).reason; }],
    ["a cell that is a word", (s) => { row(s).cells[0] = "done"; }],
    ["a date that does not exist",
      (s) => { cell(s, 0, 0).at = "2026-02-30T01:00:00Z"; }],
    ["hour 24", (s) => { cell(s, 0, 0).at = "2026-12-28T24:00:00Z"; }],
    ["year zero", (s) => { cell(s, 0, 0).at = "0000-12-28T01:00:00Z"; }],
    ["a fraction", (s) => { cell(s, 0, 0).at = "2026-12-28T01:00:00.5Z"; }],
    ["an offset", (s) => { cell(s, 0, 0).at = "2026-12-28T01:00:00+00:00"; }],
    ["a time with a line break",
      (s) => { cell(s, 0, 0).at = "2026-12-28T01:00:00Z\n"; }],
    ["a short row", (s) => { row(s).cells.pop(); }],
    ["a long row", (s) => { row(s).cells.push(null); }],
    ["no stages", (s) => {
      table(s).stages = [];
      table(s).rows.forEach((r: any) => { r.cells = []; });
    }],
    ["seven stages", (s) => {
      table(s).stages = range(7).map((i) => ({ key: `s${i}`, name: `n${i}` }));
      for (const r of table(s).rows) r.cells = range(7).map(() => null);
    }],
    ["no rows", (s) => { table(s).rows = []; }],
    ["21 rows", (s) => {
      table(s).rows = range(21).map((i) => ({ ...row(s), key: `r${i}` }));
    }],
    ["a repeated stage key",
      (s) => { table(s).stages[1].key = table(s).stages[0].key; }],
    ["a repeated stage name",
      (s) => { table(s).stages[1].name = table(s).stages[0].name; }],
    ["a repeated row key", (s) => { row(s, 1).key = row(s).key; }],
    ["a key with a space", (s) => { table(s).stages[0].key = "a b"; }],
    ["a long key", (s) => { row(s).key = "k".repeat(33); }],
    ["an assignee with a slash", (s) => { row(s).agent_id = "a/b"; }],
    ["an assignee with a line break", (s) => { row(s).agent_id = "a\n"; }],
    ["a long assignee", (s) => { row(s).agent_id = "a".repeat(257); }],
    ["an empty assignee", (s) => { row(s).agent_id = ""; }],
    ["a numeric assignee", (s) => { row(s).agent_id = 1; }],
    ["an empty title", (s) => { row(s).title = ""; }],
    ["a long row title", (s) => { row(s).title = wide(33); }],
    ["a long stage name", (s) => { table(s).stages[0].name = wide(17); }],
    ["a long reason", (s) => { cell(s, 1, 0).reason = wide(33); }],
    ["a bidi control", (s) => { cell(s, 1, 0).reason = "a\u202eb"; }],
    ["a line break", (s) => { row(s).title = "a\nb"; }],
    ["a second table of assignments",
      (s) => { addPart(s, { ...table(s), id: "b2" }); }],
    ["no assignments", (s) => {
      parts(s)[1] = { id: "b1", component: "Text", text: "x" };
    }],
    ["assignments under v1",
      (s) => { s.createSurface.catalogId = PANEL_CATALOG; }],
    ["a later catalog", (s) => { s.createSurface.catalogId += "0"; }],
    ["a long text part",
      (s) => { addPart(s, { component: "Text", text: "t".repeat(385) }); }],
    ["an empty text part",
      (s) => { addPart(s, { component: "Text", text: "" }); }],
    ["a long table cell", (s) => {
      addPart(s, { component: "Table", columns: ["a", "b"],
        rows: [["c", { mark: "plus", text: "t".repeat(257) }]] });
    }],
    ["a long step note", (s) => {
      addPart(s, { component: "Steps", items: [
        { state: "done", text: "t", note: "n".repeat(257) }] });
    }],
  ])("falls back to text for %s", (_, change) => {
    const changed = surface();
    change(changed);
    expect(panelBlocks(changed)).toBeNull();
  });

  it("limits the title of an assignment panel only", () => {
    expect(drawnBlocks(wide(33), surface())).toBeNull();
    expect(drawnBlocks("", surface())).toBeNull();
    expect(drawnBlocks("a\nb", surface())).toBeNull();
    // Catalog v1 keeps the checks it had.
    expect(drawnBlocks(wide(33), cases[0]!.surface)).not.toBeNull();
    const long = structuredClone(cases[0]!.surface) as any;
    parts(long)[1].text = "t".repeat(385);
    expect(drawnBlocks("t", long)).not.toBeNull();
  });
});
