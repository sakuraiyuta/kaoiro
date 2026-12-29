import type * as acp from "@agentclientprotocol/sdk";
import { fitsApprovalPayload } from "@kaoiro/agent-common";

// What the operator's permission request shows for a Muse tool call.
// Muse's `session/request_permission` names the call by `toolCallId` only;
// the title and `rawInput` arrive earlier in the `tool_call` update with the
// same id. This module keeps the live calls of the active turn and builds
// the shown name and input from them. It is display only: nothing here
// decides, delays or skips a permission, and it never throws.

interface Live {
  state: "live";
  title: string | undefined;
  rawInput: Record<string, unknown> | undefined;
}
/** A mark keeps no body. A marked id never becomes live again in the turn,
 *  and the first mark stays (only a re-announced `tool_call` raises it to
 *  `conflicted`). They differ only in the reason shown. */
type Mark = { state: "retired" | "conflicted" | "unreported" | "oversized" };
type Entry = Live | Mark;

const RETIRED: Mark = { state: "retired" };
const CONFLICTED: Mark = { state: "conflicted" };
const UNREPORTED: Mark = { state: "unreported" };
const OVERSIZED: Mark = { state: "oversized" };

const REASON: Record<Mark["state"], string> = {
  retired: "no live call",
  conflicted: "conflicting records",
  unreported: "input not reported",
  oversized: "too large",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finished(status: unknown): boolean {
  return status === "completed" || status === "failed";
}

/** Whether the title and the finished input fit the broker's limit, each on
 *  its own: the title is judged apart so no `rawInput` key can overwrite it,
 *  and the input is judged as the operator will receive it, with the id. */
function fits(id: string, title: string | undefined,
  input: Record<string, unknown> | undefined): boolean {
  return (title === undefined || fitsApprovalPayload({ tool_name: title })) &&
    (input === undefined || fitsApprovalPayload({ ...input, tool_call_id: id }));
}

function usable(title: unknown, input: unknown): Pick<Live, "title" | "rawInput"> {
  return {
    title: typeof title === "string" ? title : undefined,
    rawInput: isRecord(input) ? input : undefined,
  };
}

function same(a: Live, b: Live): boolean {
  return a.title === b.title &&
    JSON.stringify(a.rawInput) === JSON.stringify(b.rawInput);
}

export class CallRecords {
  // Entries are replaced, never changed in place, so a value handed to a
  // pending request cannot move under it.
  readonly #entries = new Map<string, Entry>();
  /** Every id that ever stated an oversized title or input. */
  readonly oversized = new Set<string>();

  /** Starts a turn with no records. The only place records are dropped. */
  clear(): void {
    this.#entries.clear();
    this.oversized.clear();
  }

  observe(update: acp.SessionNotification["update"]): void {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const { title, rawInput } = usable(update.title, update.rawInput);
      if (!fits(update.toolCallId, title, rawInput)) this.oversized.add(update.toolCallId);
    }
    if (update.sessionUpdate === "tool_call") this.#announce(update);
    else if (update.sessionUpdate === "tool_call_update") this.#change(update);
  }

  #announce(call: acp.ToolCall): void {
    const id = call.toolCallId;
    const fields = usable(call.title, call.rawInput);
    let next: Entry = finished(call.status) ? RETIRED
      : fits(id, fields.title, fields.rawInput)
        ? { state: "live", ...fields } : OVERSIZED;
    const current = this.#entries.get(id);
    if (current !== undefined) {
      if (current.state === "live" && next.state === "live" &&
        same(current, next)) return;
      next = CONFLICTED;
    }
    this.#entries.set(id, next);
  }

  #change(update: acp.ToolCallUpdate): void {
    const id = update.toolCallId;
    const current = this.#entries.get(id);
    if (current?.state !== "live") return;
    if (finished(update.status)) {
      this.#entries.set(id, RETIRED);
      return;
    }
    // Omitted keeps the value. A null is not read as either: the display
    // is limited to what Muse stated outright.
    if (update.title === null || update.rawInput === null) {
      this.#entries.set(id, UNREPORTED);
      return;
    }
    if (update.title === undefined && update.rawInput === undefined) return;
    const fields = usable(
      update.title === undefined ? current.title : update.title,
      update.rawInput === undefined ? current.rawInput : update.rawInput,
    );
    this.#entries.set(id, fits(id, fields.title, fields.rawInput)
      ? { state: "live", ...fields } : OVERSIZED);
  }

  /** The name and input to show for a request about `id`. */
  display(id: string): { toolName: string; input: Record<string, unknown> } {
    const entry = this.#entries.get(id);
    if (entry === undefined) return notShown(id, REASON.retired);
    if (entry.state !== "live") return notShown(id, REASON[entry.state]);
    if (entry.title === undefined || entry.rawInput === undefined) {
      return notShown(id, REASON.unreported);
    }
    return { toolName: entry.title, input: { ...entry.rawInput, tool_call_id: id } };
  }
}

function notShown(id: string, reason: string) {
  return {
    toolName: `muse tool (operation not shown: ${reason})`,
    input: { tool_call_id: id },
  };
}

/** The name and input handed to the operator's permission request. A request
 *  that states its own title or input is shown as it states them, never
 *  mixed with the records; one that names only the id takes the records. */
export function permissionDisplay(
  records: CallRecords,
  toolCall: acp.RequestPermissionRequest["toolCall"],
): { toolName: string; input: Record<string, unknown>; omitted?: boolean } {
  // The broker judges the size of an input the request itself states.
  const omitted = !isRecord(toolCall.rawInput) &&
    records.oversized.has(toolCall.toolCallId) ? { omitted: true } : {};
  if (toolCall.title == null && toolCall.rawInput == null) {
    return { ...records.display(toolCall.toolCallId), ...omitted };
  }
  return {
    ...omitted,
    toolName: toolCall.title ?? "muse tool",
    input: {
      ...(isRecord(toolCall.rawInput) ? toolCall.rawInput : {}),
      tool_call_id: toolCall.toolCallId,
    },
  };
}
