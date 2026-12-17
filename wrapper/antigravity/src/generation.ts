import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type * as acp from "@agentclientprotocol/sdk";
import {
  connectAcp,
  type AcpWriteResult,
  type InboundLineSummary,
} from "@kaoiro/agent-common/dist/acp/connection.js";
import { AcpSession } from "@kaoiro/agent-common/dist/acp/session.js";
import type { ModelSession } from "./model_selection.js";
import { PermissionEvidence, type Evidence } from "./permission_evidence.js";

/** The `agy acp` child as the host needs it. */
export type AcpAgyChild = Pick<
  ChildProcessWithoutNullStreams,
  "stdin" | "stdout" | "stderr" | "pid" | "exitCode" | "signalCode" | "kill" | "once" | "on" | "off"
>;

export interface GenerationHandlers {
  update: (notification: acp.SessionNotification) => void;
  /** `agy` asked for a permission; `signal` aborts when the SDK drops it.
   *  `evidence` is what the request's own line showed, if anything. */
  permission: (
    request: acp.RequestPermissionRequest,
    signal: AbortSignal,
    requestId: unknown,
    evidence: Evidence | undefined,
  ) => Promise<acp.RequestPermissionResponse>;
  /** The answer to `requestId` is being written to `agy`; returns the one to write. */
  confirmPermission: (requestId: unknown, response: acp.RequestPermissionResponse) => acp.RequestPermissionResponse;
  /** Each JSON-RPC write the connection attempted, with its outcome. */
  write: (result: AcpWriteResult) => void;
  /** The session/prompt line is about to be written. */
  promptAttempted: () => void;
  /** The child process failed (spawn or signal error). */
  error: (error: Error) => void;
  /** An incoming line the host does not serve, by its form only:
   *  `other:<method>`, `other:unnamed`, or `unknown:<batch|oversized|malformed>`.
   *  The SDK answers a request of another method with an error. */
  inbound: (eventKind: string) => void;
}

/** The RPCs a start sends. The host passes a view that sends each only while
 *  the input owns its start; `configOptions` is the session's current value. */
export interface StartSession extends ModelSession {
  initialize(): Promise<unknown>;
  authenticate(methodId: string, meta?: Record<string, unknown>): Promise<unknown>;
  newSession(cwd: string, mcpServers: acp.McpServer[], meta?: Record<string, unknown>): Promise<{ sessionId: string }>;
  resume(sessionId: string, cwd: string, mcpServers: acp.McpServer[]): Promise<unknown>;
  setMode(modeId: string): Promise<unknown>;
}

export interface AttachOptions {
  cwd: string;
  mcpServers: acp.McpServer[];
  resumeSessionId?: string | undefined;
  systemPromptAppend: string;
  geminiApiKey?: string | undefined;
}

export interface Attached {
  /** The session the generation is attached to; hooks carry it as their
   *  conversation ID. */
  sessionId: string;
  /** Set only when the engine itself reported the ID: the `session/new`
   *  response, or the ID a `session/resume` response echoed. */
  observedSessionId: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The record of an inbound line, or undefined for what the client serves:
 *  `session/update` notifications, `session/request_permission` requests and
 *  responses. */
function inboundRecord(line: InboundLineSummary): string | undefined {
  switch (line.kind) {
    case "response":
      return undefined;
    case "notification":
    case "request": {
      const served = line.kind === "notification" ? "session/update" : "session/request_permission";
      return line.method === served ? undefined : `other:${line.method ?? "unnamed"}`;
    }
    default:
      return `unknown:${line.kind}`;
  }
}

/** One `agy acp` process with its ACP connection. It serves one prompt and is
 *  never reused. */
export class Generation {
  readonly serial: number;
  readonly child: AcpAgyChild;
  readonly session: AcpSession;
  readonly connection: acp.ClientConnection;
  /** Resolves once the child exited, or failed without ever running. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  #resumeRequestId: unknown;
  #echoedSessionId: string | undefined;
  #exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;

  constructor(serial: number, child: AcpAgyChild, handlers: GenerationHandlers) {
    this.serial = serial;
    this.child = child;
    this.exited = new Promise((resolve) => {
      const ended = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (this.#exit !== undefined) return;
        this.#exit = { code, signal };
        resolve(this.#exit);
      };
      child.once("exit", ended);
      // A spawn that failed has no PID and emits no `exit` (Node 22).
      child.on("error", () => {
        if (child.pid === undefined) ended(null, null);
      });
    });
    child.on("error", handlers.error);
    // Diagnostics must not fill the pipe; no stderr text is forwarded.
    child.stderr.resume();
    const evidence = new PermissionEvidence();
    this.connection = connectAcp(child as ChildProcessWithoutNullStreams, {
      update: handlers.update,
      // Taken before the host's first await, as the SDK hands the request over.
      permission: (request, signal, requestId) =>
        handlers.permission(request, signal, requestId, evidence.take(requestId, request)),
      metadata: () => {},
    }, {
      inboundMessage: (message) => evidence.see(message),
      onInboundLine: (line) => {
        const record = inboundRecord(line);
        if (record !== undefined) handlers.inbound(record);
      },
      onWrite: handlers.write,
      confirmPermissionResponse: handlers.confirmPermission,
      // Independent of the metadata size limit, unlike `wireFields`.
      onWriteStart: (identity) => {
        if (identity.method === "session/prompt") handlers.promptAttempted();
      },
      // The SDK's resume response type has no session ID, so the echo is read
      // off the wire: the outgoing request names the ID to match.
      wireFields: (message) => {
        // Only the client sends session/resume, so the direction is known.
        // A line over the metadata limit skips this, which leaves the
        // session unobserved: the permission is then `unknown` (design L8).
        if (message.method === "session/resume") this.#resumeRequestId = message.id;
        else if (
          message.method === undefined &&
          this.#resumeRequestId !== undefined &&
          message.id === this.#resumeRequestId &&
          isRecord(message.result) &&
          typeof message.result.sessionId === "string"
        ) {
          this.#echoedSessionId = message.result.sessionId;
        }
        return {};
      },
    });
    this.session = new AcpSession(this.connection);
  }

  get exit(): { code: number | null; signal: NodeJS.Signals | null } | undefined {
    return this.#exit;
  }

  /** Ends this process's input at once: no write still queued in the SDK
   *  reaches `agy` afterwards. */
  closeOutput(): void {
    this.child.stdin.destroy();
  }

  async attach(options: AttachOptions, session: StartSession): Promise<Attached> {
    await session.initialize();
    if (options.geminiApiKey !== undefined) {
      await session.authenticate("gemini-api-key", { apiKey: options.geminiApiKey });
    }
    if (options.resumeSessionId !== undefined) {
      await session.resume(options.resumeSessionId, options.cwd, options.mcpServers);
      return { sessionId: options.resumeSessionId, observedSessionId: this.#echoedSessionId };
    }
    const response = await session.newSession(options.cwd, options.mcpServers, {
      antigravity: { systemPrompt: { append: options.systemPromptAppend } },
    });
    return { sessionId: response.sessionId, observedSessionId: response.sessionId };
  }
}
