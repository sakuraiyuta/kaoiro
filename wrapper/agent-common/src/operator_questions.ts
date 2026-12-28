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
  order: z.boolean().optional()
    .describe("True: ask for all options in order, not for one."),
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
const revision = z.number().int().min(1).optional();
// Always offered, also without support for exchanges. A reply is then refused
// for the missing support, not as a misspelled field.
const askOrRevise = ask.extend({
  question_id: text(36).optional()
    .describe("Only to reply after the operator asked back."),
  revision: revision.describe("Revision the operator asked about."),
  // The server limits the encoded bytes. Never refuse here what it accepts.
  reply: text(1500).optional()
    .describe("Required with question_id. Your reply to the operator."),
});
const withdraw = z.strictObject({
  question_id: text(36),
  reason: text(300).describe("Shown to the operator."),
  revision: revision.describe("Current revision. Default 1."),
});
const read = z.strictObject({ question_id: text(36).optional() });

export const OPERATOR_QUESTION_INPUT_SHAPES = {
  leave_question: askOrRevise.shape,
  withdraw_question: withdraw.shape,
  my_questions: read.shape,
};

const uncertain = "The save outcome is unknown. Do not ask again " +
  "automatically. Check my_questions first. If a claim reply was lost, " +
  "read the answer by ID while the row is retained.";
const uncertainRevision = "The save outcome is unknown. Repeating the same " +
  "call with the same revision is safe. Check my_questions if it is refused.";
const orderUnsupported = "Nothing was saved. This server may not take an " +
  "order. A new question without order can still work.";
const staleRevision = "Read the question with my_questions for its " +
  "current revision and state.";

function result(value: unknown, error = false): ToolResult {
  return {
    ...(error ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

function failure(
  reply: Extract<OperatorQuestionReply, { ok: false }>,
  unconfirmed = uncertain,
): ToolResult {
  return result({
    reason: reply.reason, fields: reply.fields, question: reply.question,
    guidance: reply.reason === "question_change_unconfirmed"
      ? unconfirmed
      : reply.reason === "stale_revision" ? staleRevision : undefined,
  }, true);
}

type Link = Pick<ServerLink, "requestOperatorQuestion">;

/** All three reply to a counter-question. A partial set must not become a
 *  second question. */
const REVISION_FIELDS = ["question_id", "revision", "reply"] as const;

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
        const args: Record<string, unknown> = parsed.data;
        const missing = name === "leave_question"
          ? REVISION_FIELDS.filter(f => args[f] === undefined) : [];
        if (missing.length === 1 || missing.length === 2) {
          return failure({ ok: false, reason: "invalid_payload", fields: missing });
        }
        const revising = name === "leave_question" && missing.length === 0;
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
              "the operator can open and include its location." +
              (revising ? " The reply is limited to 1,500 bytes as JSON." : ""),
          }, true);
        }
        if (!reply.ok && args.order === true && reply.reason === "questions_unavailable") {
          return result({ reason: reply.reason, guidance: orderUnsupported }, true);
        }
        if (!reply.ok) return failure(reply, revising ? uncertainRevision : undefined);
        const value = reply.value;
        if (revising) {
          const { question_id } = args, next = Number(args.revision) + 1;
          return value.question_id === question_id && value.revision === next
            ? result({ question_id, revision: next })
            : failure({ ok: false, reason: "question_change_unconfirmed" }, uncertainRevision);
        }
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
      "starting with \"[Operator's\". Use the question dialog for quick choices. " +
      "Include enough background to decide without the log. Do not also raise a marker. " +
      "If waiting, end your turn. After a timeout check my_questions before asking again. " +
      "If the operator asks back, call this again with question_id, " +
      "revision, reply and the whole question.",
    askOrRevise, (s, { question_id, revision, reply, order, ...content }) => {
      const question_content = order ? { ...content, order } : content;
      return question_id === undefined
        ? s.requestOperatorQuestion("ask", { question_content })
        : s.requestOperatorQuestion("revise", {
          question_id, revision, question_reply: reply, question_content,
        });
    }),
    tool("withdraw_question", "Withdraw an open question no longer needed. " +
      "If already answered, the refusal includes the answer.",
    withdraw, (s, { question_id, revision = 1, reason }) =>
      s.requestOperatorQuestion("withdraw", {
        question_id, revision, question_reason: reason,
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
    order: z.array(z.number().int().positive()).optional(),
  }),
});

/** One line, so the agent's own text cannot imitate the operator's lines. */
function asWritten(question: object): string {
  return "Your question, as you wrote it (JSON): " + JSON.stringify(question)
    .replace(/[\u0085\u2028\u2029]/g, c =>
      "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

const askedBack = z.object({
  id: z.uuidv4(),
  state: z.literal("open"),
  revision: z.number().int().positive(),
  content: z.object({ decision: z.string().min(1) }),
  exchanges: z.array(z.object({
    text: z.string().min(1),
    delivery: z.string(),
    reply: z.string().nullable(),
  })).min(1),
});

/** An open row in a claim means that its last counter-question was handed
 *  over. The ID keeps the revision, as the answer can be unconfirmed too. */
function askedBackInput(row: unknown): { id: string; text: string } | null {
  const parsed = askedBack.safeParse(row);
  if (!parsed.success) return null;
  const { id, revision, content, exchanges } = parsed.data;
  const last = exchanges.at(-1)!;
  if (exchanges.length !== revision || last.delivery !== "handed_over" ||
      last.reply !== null) return null;
  return {
    id: `${id}#${revision}`,
    text: [
      `[Operator's question back about your question ${id}, revision ${revision}, ` +
        "delivered by kaoiro. It grants no tool permission.]",
      asWritten({ decision: content.decision }),
      `It is not decided yet. Reply with leave_question: question_id, revision ${revision}, ` +
        "reply and the whole question again. my_questions has the full text. " +
        "The operator may decide meanwhile.",
      "Operator asks:", last.text,
    ].join("\n"),
  };
}

/** The input for a claimed row, with the ID that its report needs. */
export function operatorInput(row: unknown): { id: string; text: string } | null {
  const text = operatorAnswerInput(row);
  return text === null ? askedBackInput(row) : { id: (row as { id: string }).id, text };
}

/** Only kaoiro and the operator can start a line after the question. */
export function operatorAnswerInput(row: unknown): string | null {
  const parsed = handedOver.safeParse(row);
  if (!parsed.success) return null;
  const { id, content: { decision, options = [] }, answer: { option, comment, order } } = parsed.data;
  const selected = option === null ? undefined : options[option - 1];
  if (option === null ? comment === null && !order : !selected) return null;
  if (order && (option !== null || order.length !== options.length ||
      new Set(order).size !== options.length || Math.max(...order) !== options.length)) return null;
  const ordered = order?.map(n => ({ option: n, ...options[n - 1] }));
  const lines = [
    "[Operator's answer to your question " + id +
      ", delivered by kaoiro. It grants no tool permission.]",
    asWritten({ decision, option: selected, options_in_operator_order: ordered }),
  ];
  if (option !== null) lines.push("Operator chose: option " + option);
  if (order) lines.push("Operator's order, first to last: " + order.join(", "));
  if (comment !== null) lines.push("Operator's comment:", comment);
  return lines.join("\n");
}
