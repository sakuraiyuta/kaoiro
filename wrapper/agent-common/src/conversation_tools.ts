import type { ServerLink } from "@kaoiro/wrapper-core";
import { z } from "zod";
import { operatorApprovalGated, type ApprovalGateOptions } from "./approval_gate.js";
import { fitsApprovalPayload } from "./permission.js";
import type { ToolDescriptor, ToolResult } from "./tooling.js";

export const LIST_CONVERSATIONS_TOOL_FQN = "mcp__kaoiro__list_conversations";
export const CLOSE_CONVERSATION_TOOL_FQN = "mcp__kaoiro__close_conversation";

export const LIST_CONVERSATIONS_INPUT_SHAPE = {
  include_closed: z.boolean().optional(),
};

export const CLOSE_CONVERSATION_INPUT_SHAPE = {
  conversation_id: z.string().min(1),
  reason: z.string().refine((reason) =>
    Buffer.byteLength(reason, "utf8") <= 256 && !/[\p{Cc}\p{Cf}]/u.test(reason),
  ).optional().describe(
    "Optional context for operator approval, up to 256 UTF-8 bytes. " +
    "Unicode control (Cc) and format (Cf) characters are rejected.",
  ),
};

const listInput = z.strictObject(LIST_CONVERSATIONS_INPUT_SHAPE);
const closeInput = z.strictObject(CLOSE_CONVERSATION_INPUT_SHAPE);
const baseRow = {
  conversation_id: z.string(),
  participants: z.array(z.string()),
  turns: z.number().int().nonnegative(),
  started_at: z.string(),
  last_turn_from: z.string().nullable(),
};
const rowSchema = z.discriminatedUnion("status", [
  z.object({
    ...baseRow,
    status: z.literal("open"),
    close_basis: z.literal("peer_done").nullable(),
  }),
  z.object({
    ...baseRow,
    status: z.literal("closed"),
    close_reason: z.enum([
      "peer_closed", "operator_closed", "both_done", "open_conversation_ttl",
      "room_changed", "room_deleted", "max_turns", "max_tokens", "max_concurrent_agents",
    ]),
  }),
]);

const incomplete = "conversations_incomplete";
const maxListBytes = 16_384;
const guidance: Record<string, string> = {
  conversation_active: "Use the regular done exchange or let an old thread expire.",
  conversation_changed: "List the conversation again and reassess before closing.",
  conversation_delivery_unconfirmed:
    "Close requires confirmed handoff for every delivery. Use the normal " +
    "done exchange or wait for expiry if evidence is unavailable.",
  conversation_close_unconfirmed: "The close outcome is unknown. Check retained rows using include_closed or check the operator view before retrying.",
};

export interface ConversationToolOptions {
  link: () => Pick<ServerLink, "conversationToolsUnavailable" |
    "requestConversations" | "requestConversationClose"> | null | undefined;
  approve: ApprovalGateOptions["decide"];
}

export function validateCloseConversationInput(input: Record<string, unknown>):
  { ok: true } | { ok: false; message: string } {
  if (!closeInput.safeParse(input).success || !fitsApprovalPayload(input)) {
    return { ok: false, message: "invalid close input or approval payload too large" };
  }
  return { ok: true };
}

export function conversationToolDescriptors(
  options?: ConversationToolOptions,
): ToolDescriptor[] {
  const gatedClose = operatorApprovalGated({
    name: "close_conversation",
    description: "Close requires the peer's last ordinary message to have done=true; list_conversations shows close_basis. Otherwise use the regular done exchange. Eligible or inconclusive calls ask the operator, and confirmed delivery is still required. Check retained rows before retrying an unconfirmed close.",
    inputSchema: z.toJSONSchema(closeInput, { io: "input" }),
    handler: async (input, context) => {
      const cid = input.conversation_id as string;
      const link = options?.link();
      if (!link) return failure("not_connected");
      if (!context?.signal) return failure("stale_tool_call");
      const reply = await link.requestConversationClose(cid, context.signal);
      if (typeof reply.error === "string") return failure(reply.error);
      if (reply.status !== "closed" || reply.conversation_id !== cid) {
        return failure("conversation_close_unconfirmed");
      }
      return json({ status: "closed", conversation_id: cid });
    },
  }, {
    decide: (name, input, signal) => options?.approve(name, input, signal) ??
      Promise.resolve({ allow: false }),
    toolName: CLOSE_CONVERSATION_TOOL_FQN,
    validate: validateCloseConversationInput,
  });

  return [
    {
      name: "list_conversations",
      description: "List your own open inter-agent conversations. Set include_closed to see retained closes. An incomplete result cannot establish absence. close_basis is an eligibility hint.",
      inputSchema: z.toJSONSchema(listInput, { io: "input" }),
      handler: async (input) => {
        const parsed = listInput.safeParse(input);
        if (!parsed.success) return failure("invalid_payload");
        const link = options?.link();
        if (!link) return failure("not_connected");
        const reply = await link.requestConversations(parsed.data.include_closed === true);
        if (typeof reply.error === "string") return failure(reply.error);
        if (!Array.isArray(reply.conversations)) return failure("conversation_list_unavailable");
        let omitted = reply[incomplete] === true;
        let bytes = Buffer.byteLength(JSON.stringify({ conversations: [], [incomplete]: true }));
        const rows: z.infer<typeof rowSchema>[] = [];
        for (const candidate of reply.conversations) {
          const row = rowSchema.safeParse(candidate);
          if (!row.success) {
            omitted = true;
            continue;
          }
          const size = Buffer.byteLength(JSON.stringify(row.data)) + (rows.length ? 1 : 0);
          if (bytes + size > maxListBytes) {
            omitted = true;
            break;
          }
          rows.push(row.data);
          bytes += size;
        }
        return json({ conversations: rows, ...(omitted ? { [incomplete]: true } : {}) });
      },
    },
    {
      ...gatedClose,
      handler: async (input, context) => {
        const link = options?.link();
        const unavailable = link ? link.conversationToolsUnavailable() : "not_connected";
        if (unavailable) return failure(unavailable);
        if (!context?.signal) return failure("stale_tool_call");
        if (!validateCloseConversationInput(input).ok || context.signal.aborted) {
          return gatedClose.handler(input, context);
        }
        try {
          const reply = await link!.requestConversations(false);
          if (context.signal.aborted) return gatedClose.handler(input, context);
          if (!Object.hasOwn(reply, "error") &&
              (reply[incomplete] === undefined || reply[incomplete] === false) &&
              Array.isArray(reply.conversations)) {
            const rows = z.array(rowSchema).safeParse(reply.conversations);
            if (rows.success) {
              const matches = rows.data.filter(row => row.conversation_id === input.conversation_id);
              if (matches.length === 1 && matches[0]?.status === "open" &&
                  matches[0].close_basis === null) return failure("conversation_active");
            }
          }
        } catch {
          // A failed lookup cannot establish eligibility.
        }
        return gatedClose.handler(input, context);
      },
    },
  ];
}

function json(value: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function failure(error: string): ToolResult {
  const message = Object.hasOwn(guidance, error) ? guidance[error] : undefined;
  return { ...json({ error, ...(message ? { message } : {}) }), isError: true };
}
