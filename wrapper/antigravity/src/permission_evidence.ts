import { isDeepStrictEqual } from "node:util";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";

/** Whether a permission request's line carried `args` equal to its
 *  `rawInput`: the input `agy` runs against the one it shows. */
export type EvidenceResult = "match" | "mismatch" | "absent";

/** What one request's own line showed; `args` only for a mismatch, where
 *  the relay shows the input that runs. */
export interface Evidence {
  result: EvidenceResult;
  args?: unknown;
}

interface Deposit extends Evidence {
  sessionId: unknown;
  toolCallId: unknown;
  rawInput: unknown;
}

/** Deposits plus poisoned IDs held at most, against a malformed stream. */
const MAX_HELD = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The evidence of one connection (design stage 2, section 2.3): the inbound
 *  tee deposits each permission request's evidence by its raw JSON-RPC ID
 *  before the SDK reads the line, and the handler takes it once. Whenever
 *  the lines the tee and the SDK read may no longer pair up, a take finds
 *  no evidence; nothing here ends an input. */
export class PermissionEvidence {
  readonly #deposits = new Map<unknown, Deposit>();
  readonly #poisoned = new Set<unknown>();
  /** E3 and E5: no later take finds evidence on this connection. */
  #broken = false;

  /** The `inboundMessage` hook; `undefined` is a line it could not read. */
  see(message: Record<string, unknown> | undefined): void {
    if (this.#broken) return;
    try {
      if (message === undefined) {
        this.#broken = true;
        return;
      }
      const params = message.params;
      const id = message.id;
      if (message.method !== "session/request_permission" || (typeof id !== "string" && typeof id !== "number") ||
        !isRecord(params) || !isRecord(params.toolCall)) return;
      // A poisoned ID never holds a deposit again, so its takes find none.
      if (this.#poisoned.has(id)) return;
      if (this.#deposits.delete(id)) {
        this.#poisoned.add(id);
      } else {
        const call = params.toolCall;
        const args = call.args;
        const rawInput = call.rawInput;
        const result: EvidenceResult = args === undefined ? "absent" : isDeepStrictEqual(args, rawInput) ? "match" : "mismatch";
        this.#deposits.set(id, {
          sessionId: params.sessionId,
          toolCallId: call.toolCallId,
          rawInput,
          result,
          ...(result === "mismatch" ? { args } : {}),
        });
      }
      if (this.#deposits.size + this.#poisoned.size > MAX_HELD) this.#broken = true;
    } catch {
      this.#broken = true;
    }
  }

  /** The evidence of the request the SDK handed over as `requestId`, taken
   *  once; `undefined` when there is none for that very request. */
  take(requestId: unknown, request: RequestPermissionRequest): Evidence | undefined {
    const deposit = this.#deposits.get(requestId);
    this.#deposits.delete(requestId);
    if (this.#broken || deposit === undefined) return undefined;
    const call = request.toolCall;
    if (deposit.sessionId !== request.sessionId || deposit.toolCallId !== call.toolCallId ||
      !isDeepStrictEqual(deposit.rawInput, call.rawInput)) return undefined;
    return deposit.result === "mismatch" ? { result: "mismatch", args: deposit.args } : { result: deposit.result };
  }
}
