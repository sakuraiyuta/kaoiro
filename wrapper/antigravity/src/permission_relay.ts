import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { toolName } from "./acp_events.js";

/** One tool call of a generation, from its first sight on (design r4 §B).
 *  Only a `live` call can be answered other than `cancelled`. */
export interface CallEntry {
  readonly name: string | undefined;
  state: "live" | "foreign" | "retired" | "conflicted";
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
  ownTool(name: string | undefined): boolean;
  beginLease(): string | null;
  endLease(lease: string): void;
  decide(title: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ allow: boolean }>;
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

/** Answers one `session/request_permission` (design r4 §B, r5 §B). The
 *  first step that returns decides, and only step 7 asks the operator. */
export async function answerPermission(
  turn: RelayTurn,
  request: RequestPermissionRequest,
  signal: AbortSignal,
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
  const name = toolName(request.toolCall);
  const entry = turn.calls.get(callId);
  if (entry?.state === "live" && name !== undefined && name !== entry.name) entry.state = "conflicted";
  // 3. Only a live call of the open, unstopped window.
  if (entry === undefined || entry.state !== "live" || !turn.inWindow() || turn.stopped()) return done(cancelled);
  // 4. The case.
  const kind = turn.ownTool(name) && turn.ownTool(entry.name) ? "own" : turn.asks === "reject" ? "reject" : "relay";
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
    const raw = request.toolCall.rawInput;
    const input = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const decision = await turn.decide(request.toolCall.title ?? name ?? "antigravity tool", { ...input, tool_call_id: callId }, live);
    // The answer belongs to this call only while all three still hold.
    if (live.aborted || !turn.inWindow() || entry.state !== "live") return done({ ...cancelled, relayed: true });
    return decision.allow
      ? selected(allow!.optionId, "allow_once", true)
      : selected(reject!.optionId, "reject_once", true);
  } finally {
    turn.endLease(lease);
  }
}
