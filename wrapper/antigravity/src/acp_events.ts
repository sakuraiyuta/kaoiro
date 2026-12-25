import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { AdapterEvent, LogEntry } from "@kaoiro/agent-common";
import type { DirectoryContext } from "@kaoiro/protocol";

/** The input classes of the design (section 4.0) for one `session/update`. */
export type UpdateClass = "control" | "activity" | "other";

const CONTROL = new Set([
  "available_commands_update",
  "usage_update",
  "config_option_update",
  "current_mode_update",
  "session_info_update",
]);
const ACTIVITY = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"]);

export function classifyUpdate(notification: SessionNotification, sessionId: string | undefined): UpdateClass {
  if (sessionId === undefined || notification.sessionId !== sessionId) return "other";
  const kind = notification.update.sessionUpdate;
  if (CONTROL.has(kind)) return "control";
  return ACTIVITY.has(kind) ? "activity" : "other";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The context reading of a `usage_update`, or undefined when a value is not
 *  one the server accepts. `used` is the last model call's whole count, not
 *  the turn's sum; a new session first reports 0, which is no reading. */
export function contextUsage(update: { used: unknown; size: unknown }): DirectoryContext | undefined {
  const used_tokens = update.used as number;
  const max_tokens = update.size as number;
  const context = { used_tokens, max_tokens, used_percentage: (100 * used_tokens) / max_tokens };
  const valid = Object.values(context).every((value) =>
    Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER);
  return valid ? context : undefined;
}

/** The vendor's tool name; `agy` sends it beside the ACP fields. */
export function toolName(update: unknown): string | undefined {
  const name = isRecord(update) ? update.name : undefined;
  return typeof name === "string" ? name : undefined;
}

/** Who a call reaches, as `agy` names it: the tool's name, and in
 *  `rawInput` the MCP server and tool `call_mcp_tool` reaches. A field is
 *  `undefined` when it is not sent as a string, as `server` and `tool` are
 *  whenever `rawInput` is not an object. Tool call updates and permission
 *  requests are read alike. */
export interface CallIdentity {
  name: string | undefined;
  server: string | undefined;
  tool: string | undefined;
}

export function callIdentity(update: unknown): CallIdentity {
  const raw = isRecord(update) ? update.rawInput : undefined;
  const field = (key: string): string | undefined => {
    const value = isRecord(raw) ? raw[key] : undefined;
    return typeof value === "string" ? value : undefined;
  };
  return { name: toolName(update), server: field("ServerName"), tool: field("ToolName") };
}

function outputText(update: Record<string, unknown>): string {
  const content = update.content;
  const parts: string[] = [];
  let hasText = false;
  if (Array.isArray(content)) {
    for (const item of content) {
      const inner = isRecord(item) && isRecord(item.content) ? item.content : undefined;
      if (inner?.type === "text" && typeof inner.text === "string") {
        hasText = true;
        parts.push(inner.text);
      } else if (
        inner?.type === "resource_link" && typeof inner.title === "string"
      ) {
        parts.push(inner.title);
      }
    }
  }
  if (hasText) return parts.join("\n");
  const raw = update.rawOutput;
  if (isRecord(raw) && typeof raw.output === "string" && raw.output.length > 0) {
    return raw.output;
  }
  if (parts.length > 0) return parts.join("\n");
  return "";
}

/** What one activity update projects onto the turn. */
export function activityProjection(notification: SessionNotification): {
  events: AdapterEvent[];
  log?: LogEntry;
  text?: string;
} {
  const update = notification.update;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content.type === "text"
        ? { events: [{ kind: "assistant", blocks: ["text"] }], text: update.content.text }
        : { events: [] };
    case "agent_thought_chunk":
      return { events: [{ kind: "assistant", blocks: ["thinking"] }] };
    case "tool_call": {
      const name = toolName(update) ?? update.title;
      return {
        events: [{ kind: "assistant", blocks: ["tool_use"], toolUseIds: [update.toolCallId] }],
        log: {
          kind: "tool_use",
          tool_use_id: update.toolCallId,
          tool_name: name,
          input: isRecord(update.rawInput) ? update.rawInput : {},
        },
      };
    }
    case "tool_call_update":
      if (update.status === "completed" || update.status === "failed") {
        return {
          events: [{ kind: "tool_result", toolUseIds: [update.toolCallId] }],
          log: { kind: "tool_result", tool_use_id: update.toolCallId, output: outputText(update as Record<string, unknown>) },
        };
      }
      return { events: [] };
    default:
      return { events: [] };
  }
}
