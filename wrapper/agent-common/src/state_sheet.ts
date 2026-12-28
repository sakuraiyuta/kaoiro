import type { ServerLink, StateSheetReply } from "@kaoiro/wrapper-core";
import { z } from "zod";
import type { ToolDescriptor, ToolResult } from "./tooling.js";

// The server measures report bytes after trimming and names the exceeded limit.
// Only describe the byte limits here, never refuse what it accepts.
const step = z.strictObject({
  name: z.string().describe("Max 96 bytes."),
  state: z.enum(["done", "active", "planned"]),
  note: z.string().optional().describe("Max 96 bytes."),
});
const read = z.strictObject({ include_row: z.boolean().optional() });
const panelRead = read.extend({ include_panel: z.boolean().optional() });
const put = z.strictObject({
  target: z.string(),
  panel_revision: z.number().int().min(0),
  title: z.string(),
  // Advertise objects but let the server explain malformed blocks.
  blocks: z.array(z.unknown().meta({ type: "object" })).min(1).max(4),
});
const report = z.strictObject({
  target: z.string(),
  revision: z.number().int().min(0),
  reached: z.string().describe("Max 768 UTF-8 bytes, one line."),
  next: z.string().optional().describe(
    "Max 384 bytes. Omit to clear, or if line 1 of your public status line says it.",
  ),
  course: z.array(step).max(7).optional()
    .describe("Whole list. Omit to keep it, [] to clear it."),
});

export const STATE_SHEET_INPUT_SHAPES = {
  sheet_target: read.shape,
  report_state: report.shape,
  put_panel: put.shape,
};

function guidanceFor(reason: string, panel: boolean): string | undefined {
  const include = panel ? "include_panel" : "include_row";
  switch (reason) {
    case "sheet_change_unconfirmed":
      return "The save outcome is unknown. Do not repeat automatically. " +
        `Read sheet_target with ${include} first.`;
    case "stale_target":
      return panel
        ? "The target changed. Read sheet_target with include_panel again. Never move an old panel there."
        : "The target changed. Read sheet_target again. Never move an old report there.";
    case "stale_revision":
    case "sheet_busy":
    case "check_expired":
      return `Nothing was saved. Read sheet_target with ${include} before a new attempt.`;
    case "panel_unavailable":
      return "No panel was saved. Reports remain available. " +
        "Share the content as text in chat.";
    case "sheet_not_saved":
      return "Nothing was saved. Check the connection and storage before trying again.";
  }
}

function result(value: unknown, error = false): ToolResult {
  return {
    ...(error ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

function failure(
  { ok: _, ...refusal }: Extract<StateSheetReply, { ok: false }>,
  panel = false,
): ToolResult {
  const guidance = guidanceFor(refusal.reason, panel);
  return result({ ...refusal, guidance }, true);
}

const revision = z.number().int().min(0);
const target = z.object({ target: z.string().min(1), revision });
const row = z.looseObject({
  revision: revision.min(1), reached: z.string(), course: z.array(z.unknown()),
});
const ownRow = target.extend({ row: row.nullable() })
  .refine(({ row, revision }) => (row?.revision ?? 0) === revision);

const line = z.string().min(1);
const marked = z.strictObject({ mark: z.enum(["plus", "minus", "equal"]), text: line });
const table = z.strictObject({
  columns: z.array(line).min(2).max(6),
  rows: z.array(z.array(z.union([line, marked]))).min(1).max(10),
}).refine(t => t.rows.every(r => r.length === t.columns.length));
const steps = z.strictObject({
  items: z.array(z.strictObject({
    state: z.enum(["done", "active", "planned"]), text: line, note: line.optional(),
  })).min(1).max(12),
});
const panel = z.strictObject({
  title: line,
  blocks: z.array(z.union([z.strictObject({ text: line }), table, steps])).min(1).max(4)
    .refine(blocks => blocks.filter(b => "columns" in b).length <= 1 &&
      blocks.filter(b => "items" in b).length <= 1),
});
const panelResult = z.object({ panel_revision: revision, drawn: z.boolean() });
const ownPanel = panelResult.extend({ panel: panel.nullable() })
  .refine(v => (v.panel_revision === 0) === (v.panel === null));

type Link = Pick<ServerLink, "stateSheetAvailable" | "requestStateSheet" | "panelsAvailable">;

export function stateSheetInputShapes(link: Link | null | undefined) {
  return {
    ...STATE_SHEET_INPUT_SHAPES,
    sheet_target: link?.panelsAvailable?.() ? panelRead.shape : read.shape,
  };
}

/** The private sheet tools, or none without support on the initial join. */
export function stateSheetTools(link: Link | null | undefined): ToolDescriptor[] {
  if (!link?.stateSheetAvailable?.()) return [];

  const panels = link.panelsAvailable?.() === true;

  function tool<T extends z.ZodObject>(
    name: keyof typeof STATE_SHEET_INPUT_SHAPES,
    description: string,
    schema: T,
    run: (data: z.output<T>, signal?: AbortSignal) => Promise<ToolResult>,
  ): ToolDescriptor {
    return {
      name, description,
      inputSchema: z.toJSONSchema(schema, { io: "input" }),
      async handler(input, context) {
        const parsed = schema.safeParse(input);
        if (parsed.success) return run(parsed.data, context?.signal);
        const field = String(parsed.error.issues[0]?.path[0] ?? "unknown_field");
        if (name === "put_panel" && field === "blocks" && Array.isArray(input.blocks) &&
            input.blocks.length > 4) {
          return failure({ ok: false, reason: "too_large", field,
            actual: input.blocks.length, limit: 4, unit: "items" });
        }
        return failure({ ok: false, reason: "invalid_payload", field });
      },
    };
  }

  const tools = [
    tool("sheet_target", "Read your current report target and revision. " +
      "Set include_row for your own report." + (panels
        ? " Set include_panel for your own panel, panel_revision and drawn (last recorded client hint)."
        : ""),
    panels ? panelRead : read, async (data, signal) => {
      const include = "include_panel" in data && data.include_panel === true;
      const reply = await link.requestStateSheet("sheet_target", {
        ...(data.include_row ? { include_row: true } : {}),
        ...(include ? { include_panel: true } : {}),
      }, signal);
      if (!reply.ok) return failure(reply, include);
      const view = (data.include_row ? ownRow : target).safeParse(reply.value);
      const unavailable = () => failure({ ok: false, reason: "sheet_unavailable" });
      if (!view.success) return unavailable();
      if (!include) return result(view.data);
      if ("panel_unavailable" in reply.value) {
        return reply.value.panel_unavailable === true &&
          !["panel", "panel_revision", "drawn"].some(k => k in reply.value)
          ? result({ ...view.data, panel_unavailable: true }) : unavailable();
      }
      const extra = ownPanel.safeParse(reply.value);
      return extra.success ? result({ ...view.data, ...extra.data }) : unavailable();
    }),
    tool("report_state", "Report your progress to the operator at milestones. " +
      "Private, separate from your public status line. " +
      "Read sheet_target first, revision 0 means no report yet. " +
      "Never include secrets or retarget old work.",
    report, async ({ target, revision, ...sheet_content }, signal) => {
      const reply = await link.requestStateSheet("report_state",
        { target, revision, sheet_content }, signal);
      if (!reply.ok) return failure(reply);
      const next = reply.value.revision;
      return Number.isSafeInteger(next) && (next as number) > revision
        ? result({ revision: next })
        : failure({ ok: false, reason: "sheet_change_unconfirmed" });
    }),
  ];
  if (panels) tools.push(tool("put_panel",
    "Replace your private panel for marked comparisons or detailed steps. " +
    "First read sheet_target with include_panel. Prefer Markdown if drawn is false " +
    "or for simple tables. Give the conclusion in chat too. Use report_state for " +
    "overall progress. No secrets or questions. Single lines, UTF-8 bytes: " +
    "title/headers 96, cells/step text/notes 256, compact {title,blocks} 3072. " +
    "Blocks: {text} (384), one {columns:[strings],rows:[[string or {mark,text}]]} " +
    "(2-6 columns, 1-10 rows, mark plus/minus/equal), one {items:[{state,text,note?}]} " +
    "(1-12, done/active/planned).",
  put, async ({ target, panel_revision, ...panel_content }, signal) => {
    const reply = await link.requestStateSheet("put_panel",
      { target, panel_revision, panel_content }, signal);
    if (!reply.ok) return failure(reply, true);
    const saved = panelResult.safeParse(reply.value);
    return saved.success && saved.data.panel_revision > panel_revision
      ? result(saved.data)
      : failure({ ok: false, reason: "sheet_change_unconfirmed" }, true);
  }));
  return tools;
}
