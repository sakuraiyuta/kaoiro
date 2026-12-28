import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, vi } from "vitest";
import type { ServerLink } from "@kaoiro/wrapper-core";
import type { ToolResult } from "../src/index.js";

export const SHEET_TOOLS = ["sheet_target", "report_state", "put_panel"];
const target = "aa8156d1-46d8-412f-b168-46ecc37df91c";
const panel = {
  title: "Costs", blocks: [
    { columns: ["A", "B"], rows: [["low", { mark: "plus", text: "high" }]] },
    { items: [{ state: "planned", text: "Build", note: "today" }] },
  ],
};
const row = { revision: 2, reached: "Built", course: [] };

/** Stands in for a link whose initial join did or did not negotiate sheets. */
export const sheetLink = (supported: boolean, panels = supported) => ({
  panelsAvailable: () => panels,
  stateSheetAvailable: () => supported,
  requestStateSheet: vi.fn<ServerLink["requestStateSheet"]>(async (event, payload) => ({
    ok: true,
    value: event === "report_state" ? { version: "0", revision: 3 }
      : event === "put_panel" ? { version: "0", panel_revision: 8, drawn: false }
      : { version: "0", target, revision: 2, ...(payload?.include_row ? { row } : {}),
        ...(payload?.include_panel ? { panel, panel_revision: 5, drawn: true } : {}) },
  })),
});

/** Calls the tools as an agent does. No field may get lost on the way, as an
 *  omitted course or next action has a meaning of its own. */
export async function expectSheetTools(
  link: ReturnType<typeof sheetLink>,
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>,
): Promise<void> {
  const send = async (name: string, args: Record<string, unknown>) => {
    const { isError, content } = await call(name, args);
    expect(isError).not.toBe(true);
    return JSON.parse(content[0]!.text);
  };
  expect(await send("sheet_target", {})).toEqual({ target, revision: 2 });
  expect(await send("sheet_target", { include_row: true })).toEqual({ target, revision: 2, row });
  const base = { target, revision: 2, reached: "Tested" };
  const course = [{ name: "Test", state: "done", note: "Monday" }, { name: "Review", state: "active" }];
  for (const extra of [{}, { next: "Review", course }, { course: [] }]) {
    expect(await send("report_state", { ...base, ...extra })).toEqual({ revision: 3 });
  }
  expect(await send("sheet_target", { include_panel: true, include_row: true }))
    .toEqual({ target, revision: 2, row, panel, panel_revision: 5, drawn: true });
  expect(await send("put_panel", { target, panel_revision: 5, ...panel }))
    .toEqual({ panel_revision: 8, drawn: false });
  expect(link.requestStateSheet.mock.calls.map(([event, payload]) => [event, payload])).toStrictEqual([
    ["sheet_target", {}],
    ["sheet_target", { include_row: true }],
    ...[{}, { next: "Review", course }, { course: [] }].map(extra => [
      "report_state", { target, revision: 2, sheet_content: { reached: "Tested", ...extra } },
    ]),
    ["sheet_target", { include_row: true, include_panel: true }],
    ["put_panel", { target, panel_revision: 5, panel_content: panel }],
  ]);
}
