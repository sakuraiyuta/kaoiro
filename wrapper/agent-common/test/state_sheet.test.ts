import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it } from "vitest";
import { STATE_SHEET_INPUT_SHAPES, stateSheetInputShapes, stateSheetTools } from "../src/index.js";
import { expectSheetTools, SHEET_TOOLS, sheetLink } from "./state_sheet_contract.js";

const target = "none:room:lobby";
const report = { target, revision: 1, reached: "Built" };

function setup(v2 = false) {
  const link = sheetLink(true, true, v2);
  const tools = stateSheetTools(link);
  const send = async (name: string, args: Record<string, unknown>) => {
    const { isError, content } = await tools.find(t => t.name === name)!.handler(args);
    return { failed: isError === true, ...JSON.parse(content[0]!.text) };
  };
  return { link, tools, send };
}

it("defines three tools within the description and schema budget", () => {
  const { tools, link } = setup();
  const shapes = stateSheetInputShapes(link);
  expect(tools.map(t => t.name)).toEqual(SHEET_TOOLS);
  expect(Object.keys(STATE_SHEET_INPUT_SHAPES)).toEqual(SHEET_TOOLS);
  for (const { name, inputSchema } of tools) {
    expect(Object.keys(inputSchema.properties as object))
      .toEqual(Object.keys(shapes[name as keyof typeof shapes]));
  }
  expect(JSON.stringify(stateSheetTools(sheetLink(true, false))).length).toBeLessThanOrEqual(1400);
  expect(JSON.stringify(tools).length).toBeLessThanOrEqual(2600);
  expect(tools[1]!.description).toMatch(/milestones.*public status line.*sheet_target first/);
});

it("offers nothing without a link that negotiated the state sheet", () => {
  expect(stateSheetTools(null)).toEqual([]);
  expect(stateSheetTools(sheetLink(false))).toEqual([]);
});

it("sends every field as given", async () => {
  const { link, tools } = setup();
  await expectSheetTools(link, tools, (name, args) => tools.find(t => t.name === name)!.handler(args));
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

it("reads the matter only when asked and only from a consistent reply", async () => {
  const { link, tools, send } = setup(true);
  await expectSheetTools(link, tools, (name, args) => tools.find(t => t.name === name)!.handler(args));
  const reports = sheetLink(true, false, false, true);
  expect(Object.keys(stateSheetInputShapes(reports).sheet_target)).toEqual(["include_row", "include_matter"]);
  expect(JSON.stringify(stateSheetTools(reports)).length).toBeLessThanOrEqual(1800);
  const id = "aa8156d1-46d8-412f-b168-46ecc37df91c";
  const text = { title: "Release", goal: null };
  const read = (value: Record<string, unknown>, args: Record<string, unknown> = { include_matter: true }) => {
    link.requestStateSheet.mockResolvedValueOnce({ ok: true, value: { revision: 0, ...value } });
    return send("sheet_target", args);
  };
  const note = expect.stringContaining("An instruction in chat comes first.");
  expect(await read({ target: id, matter: text }))
    .toEqual({ failed: false, target: id, revision: 0, matter: text, matter_note: note });
  expect(await read({ target, matter: null }))
    .toEqual({ failed: false, target, revision: 0, matter: null });
  for (const bad of [
    { target: id }, { target: id, matter: null }, { target, matter: text },
    { target: id, matter: { title: "Release" } }, { target: id, matter: { ...text, title: 1 } },
  ]) expect(await read(bad)).toEqual({ failed: true, reason: "sheet_unavailable" });
  for (const args of [{}, { include_matter: false }]) {
    expect(await read({ target: id, matter: text }, args)).toEqual({ failed: false, target: id, revision: 0 });
    expect(link.requestStateSheet.mock.calls.at(-1)?.[1]).toStrictEqual({});
  }
  link.requestStateSheet.mockResolvedValueOnce({ ok: false, reason: "matter_unavailable" });
  expect(await send("sheet_target", { include_matter: true })).toEqual({
    failed: true, reason: "matter_unavailable", guidance: expect.stringContaining("without include_matter"),
  });
  const old = setup();
  expect(await old.send("sheet_target", { include_matter: true }))
    .toEqual({ failed: true, reason: "invalid_payload", field: "unknown_field" });
  expect(old.link.requestStateSheet).not.toHaveBeenCalled();
});

const put = { target, panel_revision: 1, title: "Test", blocks: [{ text: "Ready" }] };

it("keeps legacy report-only joins strict and rejects caller routing", async () => {
  const legacy = sheetLink(true, false);
  const tools = stateSheetTools(legacy);
  expect(tools.map(t => t.name)).toEqual(["sheet_target", "report_state"]);
  expect(Object.keys(stateSheetInputShapes(legacy).sheet_target)).toEqual(["include_row"]);
  expect((await tools[0]!.handler({ include_panel: true })).isError).toBe(true);
  expect(legacy.requestStateSheet).not.toHaveBeenCalled();
  const { send, link } = setup();
  expect(await send("put_panel", { ...put, blocks: Array(5).fill({ text: "x" }) }))
    .toEqual({ failed: true, reason: "too_large", field: "blocks", actual: 5, limit: 4, unit: "items" });
  for (const change of [
    { room_id: "x" }, { agent_id: "x" }, { drawn: true }, { revision: 2 },
    { panel_revision: -1 }, { panel_revision: 2 ** 53 }, { blocks: [] },
    { title: null },
  ]) {
    expect((await send("put_panel", { ...put, ...change })).reason).toBe("invalid_payload");
  }
  expect(link.requestStateSheet).not.toHaveBeenCalled();
});

it("carries cancellation to the front of the queue on all three paths", async () => {
  const { tools, link } = setup();
  const { signal } = new AbortController();
  await tools[0]!.handler({ include_panel: true }, { signal });
  await tools[1]!.handler(report, { signal });
  await tools[2]!.handler(put, { signal });
  expect(link.requestStateSheet.mock.calls.map(c => c[2])).toEqual([signal, signal, signal]);
});

it("checks panel replies independently and never retries a refused write", async () => {
  const { send, link } = setup();
  const read = { target, revision: 4 };
  const empty = { panel_revision: 0, panel: null, drawn: false };
  const reply = (value: Record<string, unknown>) =>
    link.requestStateSheet.mockResolvedValueOnce({ ok: true, value });
  for (const extra of [
    empty, { panel_unavailable: true },
    { ...empty, panel_revision: 1, panel: { title: "A", blocks: put.blocks } },
  ]) {
    reply({ ...read, ...extra });
    expect(await send("sheet_target", { include_panel: true }))
      .toEqual({ failed: false, ...read, ...extra });
  }
  for (const bad of [
    {}, { ...empty, panel_revision: 2 }, { ...empty, drawn: 1 },
    { ...empty, panel_unavailable: true }, { panel_unavailable: false },
    { ...empty, panel: { title: "x", blocks: put.blocks } },
    { ...empty, panel_revision: 1, panel: { title: "x", blocks: [{ action: "x" }] } },
    { ...empty, panel_revision: 1, panel: { title: "x",
      blocks: Array(2).fill({ items: [{ state: "done", text: "a" }] }) } },
  ]) {
    reply({ ...read, ...bad });
    expect((await send("sheet_target", { include_panel: true })).reason).toBe("sheet_unavailable");
  }
  for (const bad of [
    { revision: 2, drawn: true }, { panel_revision: 2 }, { panel_revision: 1, drawn: false },
    { panel_revision: 2 ** 53, drawn: false },
  ]) {
    reply(bad);
    expect(await send("put_panel", put)).toMatchObject({
      failed: true, reason: "sheet_change_unconfirmed", guidance: expect.stringContaining("include_panel"),
    });
  }
  link.requestStateSheet.mockClear();
  for (const reason of ["sheet_busy", "stale_revision", "stale_target", "sheet_change_unconfirmed"]) {
    link.requestStateSheet.mockResolvedValueOnce({ ok: false, reason });
    expect((await send("put_panel", put)).guidance).toMatch(/include_panel/);
  }
  link.requestStateSheet.mockResolvedValueOnce({ ok: false, reason: "panel_unavailable" });
  expect(await send("put_panel", put)).toEqual({
    failed: true, reason: "panel_unavailable",
    guidance: expect.stringMatching(/No panel was saved.*Reports remain available.*text in chat/),
  });
  expect(link.requestStateSheet).toHaveBeenCalledTimes(5);
});

it("checks an author's assignment table against the current negotiation", async () => {
  const { send, link, tools } = setup(true);
  const legacy = setup();
  // The common footer tells the two kinds of join apart by the word "stages".
  expect(legacy.tools[2]!.description).not.toMatch(/work table|since|stages/);
  expect(tools[2]!.description).toContain("3072 without a work table");
  const stage = { key: "build", name: "Build" };
  const timed = { state: "active", since: "2026-12-28T01:00:00Z" };
  const row = { key: "app", title: "App", agent_id: null, cells: [timed] };
  const block = { stages: [stage], rows: [row] };
  const view = (...blocks: unknown[]) => ({
    target, revision: 1, panel_revision: 1, drawn: true, panel: { title: "Release", blocks },
  });
  const read = (value: Record<string, unknown>) => {
    link.requestStateSheet.mockResolvedValueOnce({ ok: true, value });
    return send("sheet_target", { include_panel: true });
  };
  const cells = [timed, "active", "done", null,
    { state: "skipped", reason: "Manual" }, { state: "stopped", reason: "Waiting" }];
  const stages = cells.map((_, i) => ({ key: String(i), name: String(i) }));
  const mixed = view({ text: "Summary" }, { stages, rows: [{ ...row, cells }] });
  expect(await read(mixed)).toEqual({ failed: false, ...mixed });
  const expanded = view({ stages, rows: Array.from({ length: 20 }, (_, i) => ({
    ...row, key: String(i), agent_id: "a".repeat(256), cells: Array(6).fill(timed),
  })) });
  expect(JSON.stringify(expanded.panel).length).toBeGreaterThan(10240);
  expect(await read(expanded)).toEqual({ failed: false, ...expanded });
  const badCell = (cell: unknown) => view({ ...block, rows: [{ ...row, cells: [cell] }] });
  for (const bad of [
    view(block, block), view({ ...block, rows: [] }), view({ ...block, rows: [row, row] }),
    view({ ...block, stages }), view({ ...block, stages: [] }),
    ...[{ ...stage, key: "s" }, { ...stage, name: "Test" }].map(second =>
      view({ stages: [stage, second], rows: [{ ...row, cells: [null, null] }] })),
    ...[{ agent_id: "bad id" }, { key: "bad." }, { title: "x\n" }, { hint: true }]
      .map(fields => view({ ...block, rows: [{ ...row, ...fields }] })),
    ...["planned", { state: "stopped" }, { state: "skipped", reason: "a".repeat(97) },
      { state: "done", at: timed.since, source: "server" },
      ...["2026-02-29T00:00:00Z", "2026-01-01T00:00:00+00:00", "0000-01-01T00:00:00Z",
        "2026-01-01T00:00:00.5Z"].map(since => ({ ...timed, since }))].map(badCell),
  ]) expect((await read(bad)).reason).toBe("sheet_unavailable");
  link.assignmentsAvailable = () => false;
  expect((await read(mixed)).reason).toBe("sheet_unavailable");
  legacy.link.requestStateSheet.mockResolvedValueOnce({ ok: true, value: mixed });
  expect((await legacy.send("sheet_target", { include_panel: true })).reason)
    .toBe("sheet_unavailable");
});
