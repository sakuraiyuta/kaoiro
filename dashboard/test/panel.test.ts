import "./isolation.setup";
// Issue #2094: only the fixed shape of catalog panels/v1 is drawn.
import { describe, expect, it } from "vitest";
import cases from "../../protocol/fixtures/panels-v1.json" with { type: "json" };
import { panelBlocks, safeText } from "../src/lib/panel";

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
