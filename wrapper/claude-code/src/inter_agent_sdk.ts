// Claude-side translation of the common inter-agent tools (ADR-0032 F5):
// wraps the shared InterAgentTool handlers in the SDK's `tool()` helper and
// an in-process MCP server. The definitions + handlers live in
// @kaoiro/agent-common; this file only owns the SDK registration, so a tool
// change never touches two implementations.

import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import {
  CLOSE_CONVERSATION_INPUT_SHAPE,
  DELIVERY_STATUS_INPUT_SHAPE,
  WORK_OP_RESULT_INPUT_SHAPE,
  WORK_STATUS_INPUT_SHAPE,
  LIST_CONVERSATIONS_INPUT_SHAPE,
  RAISE_ACTION_NEEDED_INPUT_SHAPE,
  READ_STATUS_LINE_INPUT_SHAPE,
  SEND_TO_AGENT_INPUT_SHAPE,
  SET_STATUS_LINE_INPUT_SHAPE,
  WITHDRAW_ACTION_NEEDED_INPUT_SHAPE,
  handoffToolResult,
  retireToolResult,
  type ReplyOrigin,
  type InterAgentTool,
  type ToolDescriptor,
} from "@kaoiro/agent-common";
import { z, type ZodRawShape } from "zod";

/** A tool that exists only on the Claude side (phase-28 B2 / C2). Carried as
 *  descriptor + Zod shape together because `tool()` wants a Zod raw shape
 *  while the descriptor's `inputSchema` is JSON Schema for the codex bridge;
 *  keeping the pair with the tool beats restating every new tool's fields
 *  inside this file. Passed in rather than read off InterAgentTool because
 *  codex spreads that same list into its stdio bridge (codex/src/cli.ts). */
export interface ClaudeOnlyTool {
  descriptor: ToolDescriptor;
  inputShape: ZodRawShape;
  /** Refuse unknown fields. Otherwise the SDK drops them silently. */
  strict?: true;
}

const workReads: Record<string, ZodRawShape> = {
  work_status: WORK_STATUS_INPUT_SHAPE,
  work_op_result: WORK_OP_RESULT_INPUT_SHAPE,
  delivery_status: DELIVERY_STATUS_INPUT_SHAPE,
};

/** The exact tool set the kaoiro MCP server exposes, in registration order.
 *  Split out from `buildKaoiroMcpServer` so the composition — in particular
 *  "a Claude-only tool appears only when the caller passes it" — is
 *  assertable without reaching into the SDK server's private registry. */
export function kaoiroToolDescriptors(
  interAgent: InterAgentTool,
  claudeOnly: ClaudeOnlyTool[] = [],
): [
  ToolDescriptor, ToolDescriptor, ToolDescriptor, ToolDescriptor, ToolDescriptor,
  ToolDescriptor, ToolDescriptor, ToolDescriptor, ToolDescriptor, ...ToolDescriptor[],
] {
  const byName = new Map(
    interAgent.descriptors().map((d) => [d.name, d] as const),
  );
  const send = byName.get("send_to_agent");
  const list = byName.get("list_agents");
  const whoami = byName.get("whoami");
  const setStatusLine = byName.get("set_status_line");
  const readStatusLine = byName.get("read_status_line");
  const raise = byName.get("raise_action_needed");
  const withdraw = byName.get("withdraw_action_needed");
  const listConversations = byName.get("list_conversations");
  const closeConversation = byName.get("close_conversation");
  if (!send || !list || !whoami || !setStatusLine || !readStatusLine ||
      !raise || !withdraw || !listConversations || !closeConversation) {
    throw new Error("inter-agent descriptors missing a required tool");
  }
  return [
    send,
    list,
    whoami,
    setStatusLine,
    readStatusLine,
    raise,
    withdraw,
    listConversations,
    closeConversation,
    ...["receive_held_input", ...Object.keys(workReads)].flatMap(
      (name) => byName.get(name) ?? [],
    ),
    ...claudeOnly.map((t) => t.descriptor),
  ];
}

/** Builds the SDK MCP server config to pass via Options.mcpServers.
 *  Registers shared tools, including optional held input and work reads,
 *  then the supplied Claude-only tools. Permission defaults live in
 *  read_only_tools.ts.
 *  ask_user_question is NOT registered here — Claude keeps its native tool
 *  (ADR-0032 F6). */
export function buildKaoiroMcpServer(
  interAgent: InterAgentTool,
  claudeOnly: ClaudeOnlyTool[] = [],
  resolveOrigin?: (id: unknown) => Promise<ReplyOrigin | undefined>,
  takeSendApprovalEpoch?: (id: unknown) => symbol | undefined,
): McpSdkServerConfigWithInstance {
  const [send, list, whoami, setStatusLine, readStatusLine, raise, withdraw,
    listConversations, closeConversation, ...optional] = kaoiroToolDescriptors(interAgent);
  const receive = optional.find((d) => d.name === "receive_held_input");
  // Both tools take reply authority from the owning turn: resolve the call's
  // origin, then commit the result only at the SDK write boundary.
  const handOff = async (descriptor: ToolDescriptor, args: Record<string, unknown>, extra: unknown) => {
    const call = extra as { signal?: AbortSignal; _meta?: Record<string, unknown> };
    const id = call._meta?.["claudecode/toolUseId"];
    const epoch = descriptor === send ? takeSendApprovalEpoch?.(id) : undefined;
    const origin = await resolveOrigin?.(id);
    const result = await descriptor.handler(args, {
      ...(epoch ? { sendApprovalEpoch: epoch } : {}),
      ...(origin ? { origin: { ...origin, signal: AbortSignal.any([...(origin.signal ? [origin.signal] : []), ...(call.signal ? [call.signal] : [])]) } } : {}),
      ...(call.signal ? { signal: call.signal } : {}),
    });
    // A result whose turn ended: the receipt of a send the server accepted, else a stale call.
    const retired = () => retireToolResult(result) ?? { content: [{ type: "text" as const, text: "stale_tool_call" }], isError: true };
    if (call.signal?.aborted) return retired();
    if (!handoffToolResult(result, () => { JSON.stringify(result); })) return retired();
    return result;
  };
  const server = createSdkMcpServer({
    name: "kaoiro",
    tools: [
      // The SDK drops unknown keys. Handlers check the remaining fields,
      // including the requirement to supply both delivery keys together.
      tool(send.name, send.description, SEND_TO_AGENT_INPUT_SHAPE, async (args, extra) => handOff(send, args, extra)),
      tool(list.name, list.description, {}, () => list.handler({})),
      tool(whoami.name, whoami.description, {}, () => whoami.handler({})),
      tool(
        setStatusLine.name,
        setStatusLine.description,
        SET_STATUS_LINE_INPUT_SHAPE,
        (args) => setStatusLine.handler(args),
      ),
      tool(
        readStatusLine.name,
        readStatusLine.description,
        READ_STATUS_LINE_INPUT_SHAPE,
        (args) => readStatusLine.handler(args),
      ),
      tool(
        raise.name, raise.description, RAISE_ACTION_NEEDED_INPUT_SHAPE,
        (args) => raise.handler(args),
      ),
      tool(
        withdraw.name, withdraw.description, WITHDRAW_ACTION_NEEDED_INPUT_SHAPE,
        (args) => withdraw.handler(args),
      ),
      tool(
        listConversations.name, listConversations.description,
        LIST_CONVERSATIONS_INPUT_SHAPE, (args) => listConversations.handler(args),
      ),
      tool(
        closeConversation.name, closeConversation.description,
        CLOSE_CONVERSATION_INPUT_SHAPE, (args, extra) => {
          const signal = (extra as { signal?: AbortSignal }).signal;
          return closeConversation.handler(args, signal ? { signal } : {});
        },
      ),
      // receive_held_input (issue #971) is optional: a separate spread, never
      // an element of the required tuple or the throw list above.
      ...(receive === undefined ? [] : [
        tool(receive.name, receive.description, {}, async (args, extra) => handOff(receive, args, extra)),
      ]),
      ...Object.entries(workReads).flatMap(([name, shape]) => {
        const read = optional.find((d) => d.name === name);
        return read === undefined ? [] : [
          tool(name, read.description, shape, (args) => read.handler(args)),
        ];
      }),
      ...claudeOnly.filter((t) => !t.strict).map((t) =>
        tool(
          t.descriptor.name,
          t.descriptor.description,
          t.inputShape,
          (args) => t.descriptor.handler(args),
        ),
      ),
    ],
  });
  // `tool` takes only a raw shape, so strict tools go to the MCP server
  // itself. Without a usable `instance` this throws at startup.
  for (const { descriptor, inputShape } of claudeOnly.filter((t) => t.strict)) {
    server.instance.registerTool(
      descriptor.name,
      { description: descriptor.description, inputSchema: z.strictObject(inputShape) },
      (args, extra) => descriptor.handler(args, { signal: extra.signal }),
    );
  }
  return server;
}
