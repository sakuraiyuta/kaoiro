import type { OperatorQuestionReply, ServerLink } from "@kaoiro/wrapper-core";
import { z } from "zod";
import type { ToolDescriptor, ToolResult } from "./tooling.js";

const text = (limit: number) => z.string().min(1).max(limit);
const choice = z.strictObject({
  label: text(80),
  description: text(600).describe("Meaning and difference."),
});
const ask = z.strictObject({
  decision: text(300).describe("One sentence, one decision."),
  background: text(4000).describe("Why it is needed now. Markdown."),
  options: z.array(choice).min(2).max(6).optional()
    .describe("Omit for a free text answer."),
  recommendation: text(1000).describe("Which option and why, or why none."),
  waiting: z.boolean().describe("True if nothing can proceed until the answer."),
  meanwhile: text(600).describe(
    "If waiting: what stopped. Otherwise: what you assume and do until the answer.",
  ),
  needed_by: text(100).optional()
    .describe("Required if not waiting. For display only."),
  cost_of_change: text(600).optional().describe(
    "Required if not waiting: what another answer makes you redo.",
  ),
});
const withdraw = z.strictObject({
  question_id: text(36),
  reason: text(300).describe("Shown to the operator."),
});
const read = z.strictObject({ question_id: text(36).optional() });

export const OPERATOR_QUESTION_INPUT_SHAPES = {
  leave_question: ask.shape,
  withdraw_question: withdraw.shape,
  my_questions: read.shape,
};

const uncertain = "The save outcome is unknown. Do not ask again " +
  "automatically. Check my_questions first. If a claim reply was lost, " +
  "read the answer by ID while the row is retained.";

function result(value: unknown, error = false): ToolResult {
  return {
    ...(error ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

function failure(
  reply: Extract<OperatorQuestionReply, { ok: false }>,
): ToolResult {
  return result({
    reason: reply.reason, fields: reply.fields, question: reply.question,
    guidance: reply.reason === "question_change_unconfirmed"
      ? uncertain : undefined,
  }, true);
}

type Link = Pick<ServerLink, "requestOperatorQuestion">;

const withdrawn = z.object({ id: z.uuidv4(), state: z.literal("withdrawn") });

export function operatorQuestionTools(
  link: () => Link | null | undefined,
): ToolDescriptor[] {
  function tool<T extends z.ZodObject>(
    name: keyof typeof OPERATOR_QUESTION_INPUT_SHAPES,
    description: string,
    schema: T,
    run: (server: Link, data: z.output<T>) => Promise<OperatorQuestionReply>,
  ): ToolDescriptor {
    return {
      name, description,
      inputSchema: z.toJSONSchema(schema, { io: "input" }),
      async handler(input) {
        const parsed = schema.safeParse(input);
        if (!parsed.success) {
          const keys = parsed.error.issues.map(i => i.path[0] ?? "unknown_field");
          const fields = [...new Set(keys.map(String))];
          return failure({ ok: false, reason: "invalid_payload", fields });
        }
        const server = link();
        if (!server) {
          return failure({ ok: false, reason: "questions_unavailable" });
        }
        const reply = await run(server, parsed.data);
        if (!reply.ok && name === "leave_question" && reply.reason === "question_too_large") {
          return result({
            reason: reply.reason,
            guidance: "The full question content is limited to 15,000 bytes " +
              "as JSON. Most Japanese characters take 3 bytes each. " +
              "Shorten background first. Put long references in a file " +
              "the operator can open and include its location.",
          }, true);
        }
        if (!reply.ok) return failure(reply);
        const value = reply.value;
        if (name === "leave_question") {
          const id = z.uuidv4().safeParse(value.question_id);
          if (!id.success || value.revision !== 1) {
            return failure({ ok: false, reason: "question_change_unconfirmed" });
          }
          return result({ question_id: value.question_id });
        }
        if (name === "my_questions") {
          return Array.isArray(value.questions)
            ? result({ questions: value.questions })
            : failure({ ok: false, reason: "questions_unavailable" });
        }
        return withdrawn.safeParse(value.question).success
          ? result({ question: value.question })
          : failure({ ok: false, reason: "question_change_unconfirmed" });
      },
    };
  }

  return [
    tool("leave_question", "Leave one decision with the operator and go on. " +
      "Returns question_id immediately. The answer arrives later as a new input " +
      "starting with \"[Operator's answer\". Use the question dialog for quick choices. " +
      "Include enough background to decide without the log. Do not also raise a marker. " +
      "If waiting, end your turn. After a timeout check my_questions before asking again.",
    ask, (s, content) => s.requestOperatorQuestion("ask", { question_content: content })),
    tool("withdraw_question", "Withdraw an open question no longer needed. " +
      "If already answered, the refusal includes the answer.",
    withdraw, (s, { question_id, reason }) => s.requestOperatorQuestion("withdraw", {
      question_id, revision: 1, question_reason: reason,
    })),
    tool("my_questions", "Read your own questions from the authoritative server record. " +
      "Omit the ID for a short list. Give an ID for the full question and answer. " +
      "Check after a new session or a missing delivery. An answer read here can " +
      "still come as an input. Act on it once.",
    read, (s, key) => s.requestOperatorQuestion("read", key)),
  ];
}

const handedOver = z.object({
  id: z.uuidv4(),
  state: z.literal("answered"),
  delivery: z.literal("handed_over"),
  content: z.object({
    decision: z.string().min(1),
    options: z.array(z.object({
      label: z.string(), description: z.string(),
    })).optional(),
  }),
  answer: z.object({
    option: z.number().int().positive().nullable(),
    comment: z.string().min(1).nullable(),
  }),
});

/** Only kaoiro and the operator can start a line after the question. */
export function operatorAnswerInput(row: unknown): string | null {
  const parsed = handedOver.safeParse(row);
  if (!parsed.success) return null;
  const { id, content, answer: { option, comment } } = parsed.data;
  const selected = option === null ? undefined : content.options?.[option - 1];
  if (option === null ? comment === null : !selected) return null;
  const question = JSON.stringify({
    decision: content.decision, option: selected,
  })
    .replace(/[\u0085\u2028\u2029]/g, c =>
      "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const lines = [
    "[Operator's answer to your question " + id +
      ", delivered by kaoiro. It grants no tool permission.]",
    "Your question, as you wrote it (JSON): " + question,
  ];
  if (option !== null) lines.push("Operator chose: option " + option);
  if (comment !== null) lines.push("Operator's comment:", comment);
  return lines.join("\n");
}
