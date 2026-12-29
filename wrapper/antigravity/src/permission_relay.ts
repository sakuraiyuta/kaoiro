import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { fitsApprovalPayload } from "@kaoiro/agent-common";
import { callIdentity, type CallIdentity } from "./acp_events.js";
import type { Evidence } from "./permission_evidence.js";

/** One tool call of a generation, from its first sight on (design r4 §B):
 *  each identity field holds its first explicit value. Only a `live` call
 *  can be answered other than `cancelled`. */
export interface CallEntry extends CallIdentity {
  state: "live" | "foreign" | "retired" | "conflicted";
}

const IDENTITY_FIELDS = ["name", "server", "tool"] as const;

/** The MCP server name kaoiro's tools are served under. */
export const KAOIRO_MCP_SERVER = "kaoiro";
/** How `agy` 1.5.25 names a kaoiro tool (N): the server name, then the tool's. */
const KAOIRO_MCP_PREFIX = `mcp_${KAOIRO_MCP_SERVER}_`;
/** The tool through which `agy` 1.5.26 calls an MCP tool (L), naming the
 *  server and the tool in its input. */
const CALL_MCP_TOOL = "call_mcp_tool";

/** Whether a call has the form of a registered kaoiro tool, (N) or (L). */
function kaoiroTool(call: CallIdentity, registered: (tool: string) => boolean): boolean {
  if (call.name === CALL_MCP_TOOL) {
    return call.server === KAOIRO_MCP_SERVER && call.tool !== undefined && registered(call.tool);
  }
  return call.name !== undefined && call.name.startsWith(KAOIRO_MCP_PREFIX) &&
    registered(call.name.slice(KAOIRO_MCP_PREFIX.length));
}

/** Whether `call` states a field otherwise than the record does. */
function contradicts(entry: CallEntry, call: CallIdentity): boolean {
  return IDENTITY_FIELDS.some((field) => call[field] !== undefined && call[field] !== entry[field]);
}

/** A tool call update seen again: an empty field takes its first explicit
 *  value, and a live call stated otherwise turns `conflicted`, one way. */
export function observeCall(entry: CallEntry, call: CallIdentity): void {
  for (const field of IDENTITY_FIELDS) {
    if (entry[field] === undefined) entry[field] = call[field];
  }
  if (entry.state === "live" && contradicts(entry, call)) entry.state = "conflicted";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Top-level input names only the wrapper writes, on the nested path. */
const RESERVED_PREFIX = "kaoiro_input";
const MISMATCH_MARK = "agy displays a different input from the one it will run; kaoiro_input, when present, is the input it runs";
const UNAVAILABLE_MARK = "the tool input is not a JSON object, so it is not shown";
const OMITTED_MARK = "the input is too large to show";

/** The input the relay shows the operator (design stage 2, section 2.5).
 *  The body is the line's `args` when the evidence shows they differ from
 *  `rawInput`, else `rawInput`. With no mark due and no reserved name in
 *  it, the body goes at the top level as before, and the broker drops an
 *  oversized one. Otherwise the top level holds only the marks and
 *  `tool_call_id`, the body intact under `kaoiro_input`; for size, a present
 *  `kaoiro_input` goes, marked as omitted, and then `tool_call_id`. */
export function relayInput(rawInput: unknown, evidence: Evidence | undefined, callId: string): Record<string, unknown> {
  const mismatch = evidence?.result === "mismatch";
  const body = mismatch ? evidence.args : rawInput;
  const object = isRecord(body) ? body : undefined;
  if (!mismatch && object !== undefined && !Object.keys(object).some((key) => key.startsWith(RESERVED_PREFIX))) {
    return { ...object, tool_call_id: callId };
  }
  const input: Record<string, unknown> = { tool_call_id: callId };
  if (mismatch) input.kaoiro_input_mismatch = MISMATCH_MARK;
  if (object === undefined) input.kaoiro_input_unavailable = UNAVAILABLE_MARK;
  else input.kaoiro_input = object;
  if (object !== undefined && !fitsApprovalPayload(input)) {
    delete input.kaoiro_input;
    input.kaoiro_input_omitted = OMITTED_MARK;
  }
  if (!fitsApprovalPayload(input)) delete input.tool_call_id;
  return input;
}

/** The turn as the relay reads it, at the moment it reads it. */
export interface RelayTurn {
  sessionId: string | undefined;
  calls: ReadonlyMap<string, CallEntry>;
  /** How the captured cell answers an ask that names no kaoiro tool. */
  asks: "relay" | "reject";
  /** Aborted by the turn's first stop and by its settlement. */
  ownerSignal: AbortSignal;
  inWindow(): boolean;
  stopped(): boolean;
  /** Whether `tool` is one of kaoiro's registered tools. */
  registered(tool: string): boolean;
  beginLease(): string | null;
  endLease(lease: string): void;
  /** `omitted`: `input` holds only marks, its body was too large. */
  decide(title: string, input: Record<string, unknown>, signal: AbortSignal, omitted: boolean): Promise<{ allow: boolean }>;
  /** Runs at the moment the relay decides, before it returns. The answer
   *  is final only as it is written to `agy` (the host confirms it there). */
  answered?(result: RelayResult): void;
}

export type RelayAnswer = "cancelled" | "allow_once" | "reject_once";

export interface RelayResult {
  response: RequestPermissionResponse;
  answer: RelayAnswer;
  relayed: boolean;
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/** Answers one `session/request_permission` (design r4 §B, r5 §B, stage 2
 *  §3.3). The first step that returns decides, and only step 7 asks the
 *  operator. `evidence` is what the request's own line showed. */
export async function answerPermission(
  turn: RelayTurn,
  request: RequestPermissionRequest,
  signal: AbortSignal,
  evidence: Evidence | undefined,
): Promise<RelayResult> {
  const done = (result: RelayResult): RelayResult => {
    turn.answered?.(result);
    return result;
  };
  const cancelled: RelayResult = { response: CANCELLED, answer: "cancelled", relayed: false };
  // 1. Another session.
  if (turn.sessionId === undefined || request.sessionId !== turn.sessionId) return done(cancelled);
  // 2. Identity bookkeeping, before any return that reads the options.
  const callId = request.toolCall.toolCallId;
  const call = callIdentity(request.toolCall);
  const entry = turn.calls.get(callId);
  if (entry?.state === "live" && contradicts(entry, call)) entry.state = "conflicted";
  // 3. Only a live call of the open, unstopped window.
  if (entry === undefined || entry.state !== "live" || !turn.inWindow() || turn.stopped()) return done(cancelled);
  // 4. The case: own only for a registered kaoiro tool the record names
  // alike, whose shown input is an object its own line runs (A2 to A4).
  const raw = request.toolCall.rawInput;
  const own = kaoiroTool(call, (tool) => turn.registered(tool)) && IDENTITY_FIELDS.every((field) => entry[field] === call[field]) &&
    isRecord(raw) && evidence?.result === "match";
  const kind = own ? "own" : turn.asks === "reject" ? "reject" : "relay";
  // 5. The options the answer needs; no other kind is ever chosen.
  const allow = request.options.find((option) => option.kind === "allow_once");
  const reject = request.options.find((option) => option.kind === "reject_once");
  if ((kind !== "reject" && allow === undefined) || (kind !== "own" && reject === undefined)) return done(cancelled);
  const selected = (optionId: string, answer: RelayAnswer, relayed: boolean): RelayResult =>
    done({ response: { outcome: { outcome: "selected", optionId } }, answer, relayed });
  // 6. Answered without the operator.
  if (kind === "own") return selected(allow!.optionId, "allow_once", false);
  if (kind === "reject") return selected(reject!.optionId, "reject_once", false);
  // 7. The relay.
  const lease = turn.beginLease();
  if (lease === null) return done(cancelled);
  const live = AbortSignal.any([signal, turn.ownerSignal]);
  try {
    const input = relayInput(raw, evidence, callId);
    const decision = await turn.decide(request.toolCall.title ?? call.name ?? "antigravity tool", input, live, "kaoiro_input_omitted" in input);
    // The answer belongs to this call only while all three still hold.
    if (live.aborted || !turn.inWindow() || entry.state !== "live") return done({ ...cancelled, relayed: true });
    return decision.allow
      ? selected(allow!.optionId, "allow_once", true)
      : selected(reject!.optionId, "reject_once", true);
  } finally {
    turn.endLease(lease);
  }
}
