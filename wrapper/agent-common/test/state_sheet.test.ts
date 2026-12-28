import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it } from "vitest";
import { STATE_SHEET_INPUT_SHAPES, stateSheetTools } from "../src/index.js";
import { expectSheetTools, SHEET_TOOLS, sheetLink } from "./state_sheet_contract.js";

const target = "none:room:lobby";
const report = { target, revision: 1, reached: "Built" };

function setup() {
  const link = sheetLink(true);
  const tools = stateSheetTools(link);
  const send = async (name: string, args: Record<string, unknown>) => {
    const { isError, content } = await tools.find(t => t.name === name)!.handler(args);
    return { failed: isError === true, ...JSON.parse(content[0]!.text) };
  };
  return { link, tools, send };
}

it("defines two tools within the description and schema budget", () => {
  const { tools } = setup();
  expect(tools.map(t => t.name)).toEqual(SHEET_TOOLS);
  expect(Object.keys(STATE_SHEET_INPUT_SHAPES)).toEqual(SHEET_TOOLS);
  for (const { name, inputSchema } of tools) {
    expect(Object.keys(inputSchema.properties as object))
      .toEqual(Object.keys(STATE_SHEET_INPUT_SHAPES[name as keyof typeof STATE_SHEET_INPUT_SHAPES]));
  }
  expect(JSON.stringify(tools).length).toBeLessThanOrEqual(1400);
  expect(tools[1]!.description).toMatch(/milestones.*public status line.*sheet_target first/);
});

it("offers nothing without a link that negotiated the state sheet", () => {
  expect(stateSheetTools(null)).toEqual([]);
  expect(stateSheetTools(sheetLink(false))).toEqual([]);
});

it("sends every field as given", async () => {
  const { link, tools } = setup();
  await expectSheetTools(link, (name, args) => tools.find(t => t.name === name)!.handler(args));
});

it("names an invalid field and sends nothing", async () => {
  const { link, send } = setup();
  const step = { name: "Test", state: "done" };
  for (const [change, field] of [
    [{ target: undefined }, "target"], [{ revision: -1 }, "revision"],
    [{ revision: 2 ** 53 }, "revision"], [{ reached: undefined }, "reached"],
    [{ next: null }, "next"], [{ course: Array(8).fill(step) }, "course"],
    [{ course: [{ ...step, state: "waiting" }] }, "course"],
    [{ course: [{ ...step, stage: "x" }] }, "course"], [{ status: "x" }, "unknown_field"],
  ] as const) {
    expect(await send("report_state", { ...report, ...change }))
      .toEqual({ failed: true, reason: "invalid_payload", field });
  }
  expect((await send("sheet_target", { include_row: "yes" })).field).toBe("include_row");
  expect(link.requestStateSheet).not.toHaveBeenCalled();
});

it("leaves the byte limits to the server", async () => {
  const { link, send } = setup();
  const refusal = { reason: "too_large", field: "reached", actual: 900, limit: 768, unit: "bytes" };
  link.requestStateSheet.mockResolvedValueOnce({ ok: false, ...refusal });
  expect(await send("report_state", { ...report, reached: "a".repeat(900) }))
    .toEqual({ failed: true, ...refusal });
});

it("explains a refusal without resending", async () => {
  const { link, send } = setup();
  for (const [reason, guidance] of [
    ["stale_target", /Never move an old report/], ["stale_revision", /include_row/],
    ["sheet_busy", /Nothing was saved/], ["check_expired", /Nothing was saved/],
    ["sheet_change_unconfirmed", /unknown.*not repeat.*include_row/],
  ] as const) {
    link.requestStateSheet.mockResolvedValueOnce({ ok: false, reason, target, revision: 4 });
    expect(await send("report_state", report)).toEqual({
      failed: true, reason, target, revision: 4, guidance: expect.stringMatching(guidance),
    });
  }
  expect(link.requestStateSheet).toHaveBeenCalledTimes(5);
});

it("never takes a malformed reply for a target or a saved report", async () => {
  const { link, send } = setup();
  const reply = (value: Record<string, unknown>) =>
    link.requestStateSheet.mockResolvedValueOnce({ ok: true, value });
  for (const revision of [undefined, "2", 1, 0, 2.5, 2 ** 53]) {
    reply({ revision });
    expect(await send("report_state", report))
      .toMatchObject({ failed: true, reason: "sheet_change_unconfirmed" });
  }
  for (const value of [{}, { target }, { target: "", revision: 0 }, { target, revision: -1 }]) {
    reply(value);
    expect(await send("sheet_target", {})).toEqual({ failed: true, reason: "sheet_unavailable" });
  }
  const own = { revision: 1, reached: "Built", course: [] };
  for (const row of [undefined, null, "row", { ...own, revision: 2 }, { revision: 1 },
    { ...own, reached: 1 }, { ...own, course: "Test" }, { ...own, course: undefined }]) {
    reply({ target, revision: 1, row });
    expect(await send("sheet_target", { include_row: true }))
      .toEqual({ failed: true, reason: "sheet_unavailable" });
  }
  reply({ target, revision: 0, row: { ...own, revision: 0 } });
  expect((await send("sheet_target", { include_row: true })).reason).toBe("sheet_unavailable");
  reply({ target, revision: 1, row: own });
  expect((await send("sheet_target", { include_row: true })).row).toEqual(own);
  reply({ target, revision: 0, row: null });
  expect(await send("sheet_target", { include_row: true }))
    .toEqual({ failed: false, target, revision: 0, row: null });
});
