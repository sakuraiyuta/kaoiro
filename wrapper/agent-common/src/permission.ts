// Permission broker — bridges canUseTool to the client approval UI
// (protocol.md "承認フロー", ADR-0011 / ADR-0022). On engines without a
// canUseTool hook the gated tool handler itself calls decide() from inside
// the MCP call (approval_gate.ts, ADR-0043 issue #347). decide() sends a
// permission_request envelope (initial notification) AND fires
// onPendingChange so the host can stamp the authoritative pending state
// onto state_change.ext.pending_permission. The promise is held until
// a relayed permission_decision resolves it; if a finite timeoutMs is
// configured it denies on no-response (fail-closed), otherwise it waits
// indefinitely matching the SDK's canUseTool default (ADR-0022 F6).

import { randomUUID } from "node:crypto";
import type { PermissionDecisionMessage } from "@kaoiro/wrapper-core";
import { PendingRegistry } from "./pending.js";
import { writeRedactedStderr } from "./redact.js";
import { makePermissionRequest } from "./state.js";
import type { Envelope, PendingPermissionExt, WrapperConfig } from "./types.js";

/** Tool input above this serialized size is dropped from the request
 *  payload (specs/protocol.md, docs/reference/security/enforcement-boundaries.md). Exported so a
 *  caller that wants to fail closed on an oversized input BEFORE it ever
 *  reaches an approval dialog can compare against the same ceiling
 *  {@link fitsApprovalPayload} enforces here. */
export const MAX_INPUT_BYTES = 16_384;

/** Whether a tool `input` would still carry its payload once `decide()`
 *  serializes it — the exact arithmetic below, exported so a caller
 *  outside this class can reuse it instead of re-deriving a ceiling that
 *  could silently drift from the broker's own. Raw byte counts on
 *  individual fields are not a substitute: JSON escaping (quotes,
 *  backslashes, newlines) can inflate the serialized size well past the
 *  sum of the fields' own UTF-8 lengths. */
export function fitsApprovalPayload(input: Record<string, unknown>): boolean {
  return Buffer.byteLength(JSON.stringify(input), "utf8") <= MAX_INPUT_BYTES;
}

/** The broker's answer handed back to the engine host (engine-agnostic;
 *  the Claude adapter forwards it to canUseTool). */
export interface PermissionDecision {
  remember?: string;
  allow: boolean;
  /** Reason returned to the agent when denied. */
  message?: string;
}

/** The broker's settlement. `cause` says what settled the request: only
 *  "operator" is an operator decision; "timeout" is the deadline, "aborted"
 *  the caller's signal and "closed" the broker's close(). */
export interface SettledPermissionDecision extends PermissionDecision {
  cause: "operator" | "timeout" | "aborted" | "closed";
}

export interface PermissionDecideOptions {
  remember?: PendingPermissionExt["remember"];
  /** The caller already dropped an oversized input; `input` has its marks. */
  omitted?: boolean;
  /** This request's deadline in ms; null = none. Omitted = the broker's. */
  deadlineMs?: number | null;
  /** Runs inside the settle, before the slot changes and before the
   *  returned promise resolves, so a caller can act on the outcome before
   *  any external callback can reenter it. Not called when `signal` is
   *  already aborted at decide(). */
  onSettled?: (decision: SettledPermissionDecision) => void;
}

export type { PermissionDecisionMessage } from "@kaoiro/wrapper-core";

export interface PermissionBrokerOptions {
  config: WrapperConfig;
  /** Envelope sink, normally ServerLink#send. */
  send: (envelope: Envelope) => void;
  /** Fires synchronously inside decide() before the Promise is returned,
   *  so the host can stamp ext.pending_permission onto the next
   *  state_change. Fires again with null on resolve / timeout / close.
   *  Omitted = host stamping is opted out (ADR-0022 fallback). */
  onPendingChange?: (pending: PendingPermissionExt | null) => void;
  /** Overrides config.permission_timeout_ms (tests). Pass a finite number
   *  for fail-closed deny after that many ms; undefined inherits config;
   *  config undefined = no timeout (SDK default, ADR-0022 F6). */
  timeoutMs?: number;
  /** ISO-8601 timestamp source; injectable for tests. */
  now?: () => string;
  /** request_id source; injectable for tests. */
  newId?: () => string;
}

export class PermissionBroker {
  readonly #options: PermissionBrokerOptions;
  /** null = no timeout (wait until decision arrives). */
  readonly #timeoutMs: number | null;
  readonly #now: () => string;
  readonly #newId: () => string;
  readonly #registry: PendingRegistry<SettledPermissionDecision>;
  /** Live pending records in arrival order (issue #285 review round 1, M2).
   *  ADR-0022 gives the wrapper ONE authoritative pending slot, so concurrent
   *  tool calls compete for it: the newest request takes the slot, and when
   *  one settles the slot falls back to whatever is still live instead of
   *  going empty. Left empty, a request nobody answered stays hidden from the
   *  operator with no way back — the dialog is its only settle path. */
  readonly #live = new Map<string, PendingPermissionExt>();

  constructor(options: PermissionBrokerOptions) {
    this.#options = options;
    const configured =
      options.timeoutMs ?? options.config.permission_timeout_ms;
    this.#timeoutMs = configured === undefined ? null : configured;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#newId = options.newId ?? randomUUID;
    this.#registry = new PendingRegistry<SettledPermissionDecision>(this.#timeoutMs);
  }

  /** The no-response window in effect; null means no timeout. */
  get timeoutMs(): number | null {
    return this.#timeoutMs;
  }

  /** The Claude adapter passes its optional offer in `options`.
   *
   *  `signal` binds the request to the lifetime of the tool call that asked
   *  (issue #347): an already-aborted signal denies without ever showing the
   *  operator a dialog for a call that cannot receive the answer, and an
   *  abort while pending settles it as a deny — so a late operator "allow"
   *  finds nothing to resolve. Callers without such a lifetime (the Claude
   *  canUseTool path, which has its own turn-bound wait) omit it. */
  decide(
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    options: PermissionDecideOptions = {},
  ): Promise<SettledPermissionDecision> {
    if (signal?.aborted) {
      return Promise.resolve({
        allow: false,
        message: "kaoiro: tool call is no longer live",
        cause: "aborted",
      });
    }
    const requestId = this.#newId();
    const ts = this.#now();
    const payload: Record<string, unknown> = {
      request_id: requestId,
      tool_name: toolName,
    };
    const pending: PendingPermissionExt = {
      request_id: requestId,
      tool_name: toolName,
      ts,
    };
    // Oversized input is dropped rather than partially serialized: a
    // cut JSON string would be unparseable and may split a secret.
    if (fitsApprovalPayload(input)) {
      payload.input = input;
      pending.input = input;
      if (options.remember && !options.omitted) {
        payload.remember = pending.remember = options.remember;
      }
    }
    if (options.omitted || !payload.input) {
      payload.truncated = true;
      pending.truncated = true;
    }

    // Send the legacy permission_request notification FIRST, then notify
    // the host synchronously so its state_change(waiting_permission) —
    // carrying ext.pending_permission (ADR-0022 F3) — is the LAST non-reply
    // envelope the dashboard renders. Same ordering rule as QuestionBroker:
    // the codex host emits that state_change inside onPendingChange, so an
    // ext-less permission_request sent after it would replace the rendered
    // state and hide the dialog. The Claude host calls decide()
    // synchronously and applies its own state transition afterwards, so
    // for it the two orders are equivalent.
    this.#options.send(
      makePermissionRequest(this.#options.config, ts, payload),
    );
    this.#live.set(requestId, pending);
    this.#options.onPendingChange?.(this.#slot());

    return new Promise((resolve) => {
      const onAbort = (): void => {
        this.#registry.resolve(requestId, {
          allow: false,
          message: "kaoiro: tool call cancelled",
          cause: "aborted",
        });
      };
      // settle clears the ext pending-record before resolving; the registry
      // owns the pending map, timeout, and shutdown drain (ADR-0027 F5).
      const settle = (decision: SettledPermissionDecision): void => {
        signal?.removeEventListener("abort", onAbort);
        options.onSettled?.(decision);
        this.#live.delete(requestId);
        this.#options.onPendingChange?.(this.#slot());
        resolve(decision);
      };
      this.#registry.add(requestId, settle, () => ({
        allow: false,
        message: "kaoiro: permission request timed out",
        cause: "timeout",
      }), options.deadlineMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** The record the single authoritative slot should currently show: the
   *  newest live request, or null when none is left. */
  #slot(): PendingPermissionExt | null {
    let newest: PendingPermissionExt | null = null;
    for (const pending of this.#live.values()) newest = pending;
    return newest;
  }

  /** Resolves a pending request; late/unknown request_ids are ignored
   *  (already timed out or never ours). */
  resolve(decision: PermissionDecisionMessage): void {
    const resolved: SettledPermissionDecision = {
      allow: decision.allow === true,
      cause: "operator",
    };
    if (resolved.allow && decision.remember !== undefined) {
      const pending = this.#live.get(decision.request_id);
      if (!pending) return;
      if (pending.remember?.id !== decision.remember) {
        writeRedactedStderr("Ignored permission decision: offer mismatch\n");
        return;
      }
      resolved.remember = decision.remember;
    }
    if (decision.message !== undefined) resolved.message = decision.message;
    this.#registry.resolve(decision.request_id, resolved);
  }

  /** Denies all in-flight requests (wrapper shutdown). */
  close(): void {
    this.#registry.closeAll({
      allow: false,
      message: "kaoiro: wrapper closed",
      cause: "closed",
    });
  }
}
