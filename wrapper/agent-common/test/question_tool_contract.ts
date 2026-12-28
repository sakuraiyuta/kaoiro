import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect } from "vitest";
import type { ServerLink } from "@kaoiro/wrapper-core";

type Reply = Awaited<ReturnType<ServerLink["requestOperatorQuestion"]>>;

/** Stands in for a link whose initial join did or did not negotiate
 *  exchanges. The transport tests pin that it sends no such revision or order. */
export const questionLink = (exchanges: boolean) => async (
  action: string, args: Record<string, unknown> = {},
): Promise<Reply> => {
  if (action === "read") return { ok: true, value: { questions: [] } };
  const ordered = (args.question_content as { order?: unknown } | undefined)?.order !== undefined;
  if ((action === "revise" || ordered) && !exchanges) {
    return { ok: false, reason: "questions_unavailable" };
  }
  const id = args.question_id ?? "ed9db22f-1413-43ad-b11d-fb9ed8c5a116";
  return { ok: true, value: {
    question_id: id, revision: action === "revise" ? Number(args.revision) + 1 : 1,
    question: { id, state: "withdrawn" },
  } };
};

/** Calls the tools as an agent does. Only the plain question may become one. */
export async function expectRevisionsKeptApart(
  send: (name: string, args: Record<string, unknown>) => Promise<{
    sent: unknown[]; reason?: string; fields?: string[];
  }>,
  exchanges: boolean,
): Promise<void> {
  const content = {
    decision: "d", background: "b", recommendation: "r", waiting: true, meanwhile: "m",
  };
  const question_id = "ee8da41d-0a96-4a56-b3e2-4b416bb95a3c";
  expect(await send("leave_question", content))
    .toEqual({ sent: [["ask", { question_content: content }]] });
  for (const [given, fields] of [
    [{ question_id }, ["revision", "reply"]],
    [{ revision: 1 }, ["question_id", "reply"]],
    [{ question_id, revision: 1 }, ["reply"]],
    [{ revision: 1, reply: "yes" }, ["question_id"]],
  ] as const) {
    expect(await send("leave_question", { ...content, ...given }))
      .toEqual({ sent: [], reason: "invalid_payload", fields });
  }
  expect(await send("leave_question", { ...content, question_id, revision: 1, reply: "yes" }))
    .toEqual({
      sent: [["revise", {
        question_id, revision: 1, question_reply: "yes", question_content: content,
      }]],
      ...(exchanges ? {} : { reason: "questions_unavailable" }),
    });
  // An order reaches the server as true or not at all.
  const options = [{ label: "A", description: "a" }, { label: "B", description: "b" }];
  const refused = exchanges ? {} : { reason: "questions_unavailable" };
  expect(await send("leave_question", { ...content, options, order: false }))
    .toEqual({ sent: [["ask", { question_content: { ...content, options } }]] });
  expect(await send("leave_question", { ...content, options, order: true }))
    .toEqual({ sent: [["ask", { question_content: { ...content, options, order: true } }]], ...refused });
  expect(await send("leave_question", {
    ...content, options, order: true, question_id, revision: 1, reply: "yes",
  })).toEqual({
    sent: [["revise", {
      question_id, revision: 1, question_reply: "yes",
      question_content: { ...content, options, order: true },
    }]],
    ...refused,
  });
  expect(await send("withdraw_question", { question_id, reason: "Done", revision: 2 }))
    .toEqual({ sent: [["withdraw", { question_id, revision: 2, question_reason: "Done" }]] });
}
