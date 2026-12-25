import "./isolation.setup";
import { describe, expect, it } from "vitest";
import { filterModels } from "../src/lib/modelFilter";

const models = [
  { value: "default", display_name: "Auto" },
  { value: "grok-big", display_name: "Big", resolved_model: "grok-big-2" },
  { value: "grok-Mini", display_name: "mini" },
];

// One table for the matching rule (issue 1853).
describe("filterModels (issue 1853)", () => {
  it.each([
    ["auto", ["default"]],
    ["AUTO", ["default"]],
    ["DEFAULT", ["default"]],
    ["  big  ", ["grok-big"]],
    ["big-2", ["grok-big"]],
    ["MINI", ["grok-Mini"]],
    ["", ["default", "grok-big", "grok-Mini"]],
    ["   ", ["default", "grok-big", "grok-Mini"]],
    ["zzz", []],
  ])("query %j keeps the matching values", (query, values) => {
    expect(filterModels(models, query).map((m) => m.value)).toEqual(values);
  });
});
