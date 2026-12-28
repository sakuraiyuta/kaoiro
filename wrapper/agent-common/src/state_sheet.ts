import type { ServerLink, StateSheetReply } from "@kaoiro/wrapper-core";
import { z } from "zod";
import type { ToolDescriptor, ToolResult } from "./tooling.js";

// The server measures bytes after trimming and names the exceeded limit.
// Only describe the byte limits here, never refuse what it accepts.
const step = z.strictObject({
  name: z.string().describe("Max 96 bytes."),
  state: z.enum(["done", "active", "planned"]),
  note: z.string().optional().describe("Max 96 bytes."),
});
const read = z.strictObject({ include_row: z.boolean().optional() });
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
};

const REREAD = "Nothing was saved. Read sheet_target with include_row before a new attempt.";
const GUIDANCE: Record<string, string> = {
  sheet_change_unconfirmed: "The save outcome is unknown. Do not repeat automatically. " +
    "Read sheet_target with include_row first.",
  stale_target: "The target changed. Read sheet_target again. Never move an old report there.",
  stale_revision: REREAD,
  sheet_busy: REREAD,
  check_expired: REREAD,
};

function result(value: unknown, error = false): ToolResult {
  return {
    ...(error ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

function failure({ ok: _, ...refusal }: Extract<StateSheetReply, { ok: false }>): ToolResult {
  return result({ ...refusal, guidance: GUIDANCE[refusal.reason] }, true);
}

const revision = z.number().int().min(0);
const target = z.object({ target: z.string().min(1), revision });
const row = z.looseObject({
  revision: revision.min(1), reached: z.string(), course: z.array(z.unknown()),
});
const ownRow = target.extend({ row: row.nullable() })
  .refine(({ row, revision }) => (row?.revision ?? 0) === revision);

type Link = Pick<ServerLink, "stateSheetAvailable" | "requestStateSheet">;

/** The two private report tools, or none without support on the initial join. */
export function stateSheetTools(link: Link | null | undefined): ToolDescriptor[] {
  if (!link?.stateSheetAvailable?.()) return [];

  function tool<T extends z.ZodObject>(
    name: keyof typeof STATE_SHEET_INPUT_SHAPES,
    description: string,
    schema: T,
    run: (data: z.output<T>) => Promise<ToolResult>,
  ): ToolDescriptor {
    return {
      name, description,
      inputSchema: z.toJSONSchema(schema, { io: "input" }),
      async handler(input) {
        const parsed = schema.safeParse(input);
        if (parsed.success) return run(parsed.data);
        const field = String(parsed.error.issues[0]?.path[0] ?? "unknown_field");
        return failure({ ok: false, reason: "invalid_payload", field });
      },
    };
  }

  return [
    tool("sheet_target", "Read your current report target and revision. " +
      "Set include_row for your own report.",
    read, async ({ include_row }) => {
      const reply = await link.requestStateSheet("sheet_target",
        include_row ? { include_row } : {});
      if (!reply.ok) return failure(reply);
      const view = (include_row ? ownRow : target).safeParse(reply.value);
      return view.success ? result(view.data)
        : failure({ ok: false, reason: "sheet_unavailable" });
    }),
    tool("report_state", "Report your progress to the operator at milestones. " +
      "Private, separate from your public status line. " +
      "Read sheet_target first, revision 0 means no report yet. " +
      "Never include secrets or retarget old work.",
    report, async ({ target, revision, ...sheet_content }) => {
      const reply = await link.requestStateSheet("report_state",
        { target, revision, sheet_content });
      if (!reply.ok) return failure(reply);
      const next = reply.value.revision;
      return Number.isSafeInteger(next) && (next as number) > revision
        ? result({ revision: next })
        : failure({ ok: false, reason: "sheet_change_unconfirmed" });
    }),
  ];
}
