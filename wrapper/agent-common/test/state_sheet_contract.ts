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
const matter = { title: "Release", goal: "Ship on Friday" };

/** Stands in for a link whose initial join did or did not negotiate sheets. */
export const sheetLink = (supported: boolean, panels = supported, v2 = false, matters = v2) => ({
  assignmentsAvailable: () => v2,
  sheetMatterAvailable: () => matters,
  panelsAvailable: () => panels,
  stateSheetAvailable: () => supported,
  requestStateSheet: vi.fn<ServerLink["requestStateSheet"]>(async (event, payload) => ({
    ok: true,
    value: event === "report_state" ? { version: "0", revision: 3 }
      : event === "put_panel" ? { version: "0", panel_revision: 8, drawn: false }
      : { version: "0", target, revision: 2, ...(payload?.include_row ? { row } : {}),
        ...(payload?.include_panel ? { panel, panel_revision: 5, drawn: true } : {}),
        ...(payload?.include_matter ? { matter } : {}) },
  })),
});

type ListedTool = { name: string; inputSchema: unknown };

export function expectPanelSchema(tools: readonly ListedTool[]) {
  const put = tools.find(t => t.name === "put_panel");
  expect(put?.inputSchema).toHaveProperty("properties.blocks.items", { type: "object" });
}

/** Calls the tools as an agent does. No field may get lost on the way, as an
 *  omitted course or next action has a meaning of its own. */
export async function expectSheetTools(
  link: ReturnType<typeof sheetLink>,
  tools: readonly (ListedTool & { description?: string | undefined })[],
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>,
): Promise<void> {
  expectPanelSchema(tools);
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

  // A bad block still reaches the server for field-specific advice.
  const refusal = {
    reason: "invalid_payload", field: "blocks[0]", expected: "{text}, {columns,rows} or {items}",
  };
  link.requestStateSheet.mockResolvedValueOnce({ ok: false, ...refusal });
  const bad = { title: "Test", blocks: ["text"] };
  const error = await call("put_panel", { target, panel_revision: 8, ...bad });
  expect(error.isError).toBe(true);
  expect(JSON.parse(error.content[0]!.text)).toEqual(refusal);
  expect(link.requestStateSheet.mock.calls.at(-1)?.[1]).toEqual({
    target, panel_revision: 8, panel_content: bad,
  });

  const read = tools.find(t => t.name === "sheet_target");
  if (!link.sheetMatterAvailable()) {
    expect(JSON.stringify(read)).not.toContain("matter");
    return;
  }
  expect(read).toHaveProperty("inputSchema.properties.include_matter");
  expect(read!.description).toMatch(/not an instruction.*Chat comes first.*never copy/);
  expect(await send("sheet_target", { include_matter: true })).toEqual({
    target, revision: 2, matter, matter_note: expect.stringContaining("not an instruction"),
  });
  expect(link.requestStateSheet.mock.calls.at(-1)?.[1]).toStrictEqual({ include_matter: true });
  const peers = tools.find(t => t.name === "list_agents");
  if (peers) expect(peers.description).toContain("`include_matter: true`");
}

/** Check the published MCP schema and the values after the SDK parses them. */
export async function expectAssignments(
  link: ReturnType<typeof sheetLink>,
  tools: readonly (ListedTool & { description?: string | undefined })[],
  put: (args: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  expectPanelSchema(tools);
  const help = tools.find(t => t.name === "put_panel")!.description;
  expect(help).toContain("{state:done|active,since:ISO time with zone}");
  expect(help).toContain("stages, not columns");
  expect(help).toContain('even a null one, refuses since: send only "done" or "active"');
  const since = "2026-12-28T10:00:00+09:00";
  expect(help).toContain(since);
  const timed = { state: "done", since };
  const cells = [timed, null, { state: "stopped", reason: "Waiting" },
    { state: "skipped", reason: "Manual" }];
  const stages = cells.map((_, i) => ({ key: String(i), name: "Step " + i }));
  const task = { key: "app", title: "App", agent_id: null, cells };
  const block = { stages, rows: [task] };
  const base = { target: "none:room:lobby", panel_revision: 0 };
  const content = (b: unknown) => ({ title: "Work", blocks: [{ text: "Jobs" }, b] });
  const write = link.requestStateSheet;
  write.mockClear();
  expect((await put({ ...base, ...content(block), extra: 1 })).isError).toBe(true);
  expect(write).not.toHaveBeenCalled();
  for (const bad of [
    { ...block, extra: 1 },
    { ...block, stages: [{ ...stages[0], extra: 1 }, ...stages.slice(1)] },
    { ...block, rows: [{ ...task, extra: 1 }] },
    { ...block, rows: [{ ...task, cells: [{ ...timed, extra: 1 }, ...cells.slice(1)] }] },
  ]) {
    write.mockResolvedValueOnce({ ok: false, reason: "invalid_payload" });
    expect((await put({ ...base, ...content(bad) })).isError).toBe(true);
    expect(write.mock.calls.at(-1)?.[1]).toStrictEqual({ ...base, panel_content: content(bad) });
  }
  expect((await put({ ...base, ...content(block) })).isError).not.toBe(true);
  expect(write).toHaveBeenCalledTimes(5);
  expect(write.mock.calls.at(-1)?.[1]).toStrictEqual({ ...base, panel_content: content(block) });
}

export async function expectHttpAssignments(
  link: ReturnType<typeof sheetLink>,
  descriptors: import("../src/index.js").ToolDescriptor[],
) {
  const { ToolHost } = await import("../src/toolhost.js");
  const host = await ToolHost.listen(descriptors);
  try {
    const { url, headers } = host.mcpServer();
    const request = async (method: string, params: Record<string, unknown>) => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          ...Object.fromEntries(headers.map(h => [h.name, h.value])),
          "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(response.status).toBe(200);
      return JSON.parse(await response.text()).result;
    };
    const { tools } = await request("tools/list", {});
    await expectAssignments(link, tools, args =>
      request("tools/call", { name: "put_panel", arguments: args }));
  } finally {
    host.close();
  }
}
