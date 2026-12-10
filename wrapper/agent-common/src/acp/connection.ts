import { Readable, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as acp from "@agentclientprotocol/sdk";

/** ACP-only wire metadata; an engine adds fields through AcpExtension. */
export interface WireMetadata {
  direction: "in" | "out";
  method?: string;
  variant?: string;
  sdk_diagnostic?: boolean;
  oversized_lines?: number;
}
type Observer = (metadata: WireMetadata) => void;
type VendorFields<M extends WireMetadata> = Partial<
  Omit<M, keyof WireMetadata>
>;

export const openCodeChildUpdateMethod = "opencode/session/child_update";

/**
 * An extra notification beyond the ACP client methods. ACP names extension
 * methods with a leading underscore. OpenCode has one reserved vendor name.
 */
export interface AcpNotification<P = unknown> {
  method: string;
  parse: (params: unknown) => P;
  handle: (params: P) => void;
}

export function notification<P>(
  method: string,
  parse: (params: unknown) => P,
  handle: (params: P) => void,
): AcpNotification {
  return { method, parse, handle } as AcpNotification;
}

export interface AcpWriteResult {
  method?: string;
  id?: string | number | null;
  ok: boolean;
}

/**
 * The form of one non-blank line from the child, without its payload. A
 * request has a `method` and an `id`, a notification a `method` and no `id`,
 * a response an `id` and no `method`. `named` is true when the `method` is a
 * string; `method` is set only when that string is safe to log. Any JSON
 * array is a `batch`; other input is `malformed`.
 */
export type InboundLineSummary =
  | { kind: "request" | "notification"; method?: string; named: boolean }
  | { kind: "response" | "batch" | "oversized" | "malformed" };

/**
 * Everything an engine injects into the ACP client. The default (no
 * extension) registers ACP methods only and adds no vendor metadata.
 */
export interface AcpExtension<M extends WireMetadata = WireMetadata> {
  /**
   * Reports each write attempted on child stdin. A failed write closes
   * the connection. Messages still queued by the SDK receive no report.
   */
  onWrite?: (result: AcpWriteResult) => void;
  /**
   * Reports each write as it begins on child stdin, whatever its size; each
   * one later gets its `onWrite` report. A message still queued by the SDK
   * behind a failed write never begins. Takes effect with `onWrite`.
   */
  onWriteStart?: (identity: Omit<AcpWriteResult, "ok">) => void;
  notifications?: readonly AcpNotification[];
  /** Projects one parsed message before ACP dispatch, in wire order. */
  projectInbound?: (message: acp.AnyMessage) => acp.AnyMessage;
  /**
   * Vendor fields for one parsed JSON-RPC line, merged after `variant`. A
   * throw drops that line's metadata and never interrupts the transport.
   */
  wireFields?: (message: Record<string, unknown>) => VendorFields<M>;
  /**
   * Summarises each non-blank line from the child, a final line without a
   * newline included; a line over the metadata limit is summarised once as
   * `oversized`. A throw is ignored.
   */
  onInboundLine?: (summary: InboundLineSummary) => void;
  /**
   * Sees each non-blank inbound line before the SDK does: the parsed JSON
   * object, or `undefined` when the line is not one (over the metadata
   * limit, not JSON, not an object, or a final line without a newline).
   * A throw is ignored.
   */
  inboundMessage?: (message: Record<string, unknown> | undefined) => void;
  /**
   * Called as the response to a `session/request_permission` is written to
   * child stdin, the last point this client controls; the returned response
   * is the one written. A throw writes `cancelled`. Takes effect with
   * `onWrite`.
   */
  confirmPermissionResponse?: (
    id: unknown,
    response: acp.RequestPermissionResponse,
  ) => acp.RequestPermissionResponse;
}

const CANCELLED_PERMISSION: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

const observers = new Set<Observer>();
let restoreConsole: (() => void) | undefined;

export function safeName(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w./-]{1,120}$/.test(value)
    ? value
    : undefined;
}

function filterSdkConsole(observer: Observer): () => void {
  observers.add(observer);
  if (!restoreConsole) {
    const error = console.error;
    const warn = console.warn;
    console.error = (...args: unknown[]) => {
      const prefix = args[0];
      if (
        typeof prefix === "string" &&
        (prefix === "Invalid message" ||
          prefix === "Error handling notification" ||
          prefix === "Got response to unknown request" ||
          /^ACP connection .* router stopped unexpectedly:/.test(prefix))
      ) {
        for (const onMetadata of observers) {
          onMetadata({ direction: "in", sdk_diagnostic: true });
        }
        return;
      }
      error(...args);
    };
    console.warn = (...args: unknown[]) => {
      if (
        typeof args[0] === "string" &&
        /^Closing ACP connection /.test(args[0])
      ) {
        for (const onMetadata of observers) {
          onMetadata({ direction: "in", sdk_diagnostic: true });
        }
      } else warn(...args);
    };
    restoreConsole = () => {
      console.error = error;
      console.warn = warn;
    };
  }
  return () => {
    observers.delete(observer);
    if (observers.size === 0) {
      restoreConsole?.();
      restoreConsole = undefined;
    }
  };
}

const metadataLimit = 4 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function observeMessage<M extends WireMetadata>(
  msg: Record<string, unknown>,
  direction: "in" | "out",
  observer: (metadata: M) => void,
  wireFields?: AcpExtension<M>["wireFields"],
) {
  const method = safeName(msg.method);
  const update = isRecord(msg.params) ? msg.params.update : undefined;
  const variant = isRecord(update) ? safeName(update.sessionUpdate) : undefined;
  observer({
    direction,
    ...(method ? { method } : {}),
    ...(variant ? { variant } : {}),
    ...(wireFields?.(msg) ?? {}),
  } as M);
}

function summarize(line: string): InboundLineSummary {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return { kind: "malformed" };
  }
  if (Array.isArray(msg)) return { kind: "batch" };
  if (!isRecord(msg)) return { kind: "malformed" };
  if ("method" in msg) {
    const method = safeName(msg.method);
    return {
      kind: "id" in msg ? "request" : "notification",
      ...(method ? { method } : {}),
      named: typeof msg.method === "string",
    };
  }
  return { kind: "id" in msg ? "response" : "malformed" };
}

export function metadataTee<M extends WireMetadata = WireMetadata>(
  direction: "in" | "out",
  observer: (metadata: M) => void,
  wireFields?: AcpExtension<M>["wireFields"],
  onLine?: AcpExtension<M>["onInboundLine"],
  onMessage?: AcpExtension<M>["inboundMessage"],
) {
  let buffer = "";
  let bytes = 0;
  let oversized = false;
  const decoder = new TextDecoder();
  const report = (summary: () => InboundLineSummary | undefined) => {
    if (!onLine) return;
    try {
      const value = summary();
      if (value) onLine(value);
    } catch {
      /* Diagnostics must not interrupt the protocol transport. */
    }
  };
  const see = (message: Record<string, unknown> | undefined) => {
    if (!onMessage) return;
    try {
      onMessage(message);
    } catch {
      /* The observer cannot interrupt the protocol transport. */
    }
  };
  // The SDK skips a blank line too.
  const reportLine = (line: string) =>
    report(() => (line.trim() === "" ? undefined : summarize(line)));
  // `observe` is false at the end of the stream: the tail decoded there is
  // reported to the summary alone, so the metadata stays as it was.
  const consume = (
    text: string,
    each: (line: string) => void,
    observe = true,
  ) => {
    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf("\n", offset);
      const end = newline < 0 ? text.length : newline;
      if (!oversized) {
        const part = text.slice(offset, end);
        bytes += Buffer.byteLength(part);
        if (bytes > metadataLimit) {
          buffer = "";
          oversized = true;
          if (observe) {
            try {
              observer({ direction, oversized_lines: 1 } as M);
            } catch {
              /* Diagnostics must not interrupt the protocol transport. */
            }
          }
          report(() => ({ kind: "oversized" }));
          see(undefined);
        } else buffer += part;
      }
      if (newline < 0) break;
      const line = oversized ? undefined : buffer;
      buffer = "";
      bytes = 0;
      oversized = false;
      offset = newline + 1;
      if (line !== undefined) each(line);
    }
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      consume(decoder.decode(chunk, { stream: true }), (line) => {
        reportLine(line);
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          /* Invalid JSON is handled by the SDK, without body logging. */
        }
        if (line.trim() !== "") {
          see(isRecord(msg) && !Array.isArray(msg) ? msg : undefined);
        }
        if (!isRecord(msg)) return;
        try {
          observeMessage(msg, direction, observer, wireFields);
        } catch {
          /* A failing extractor drops that line's metadata only. */
        }
      });
      controller.enqueue(chunk);
    },
    // The SDK dispatches a final line without a newline; only the summary
    // sees it.
    flush() {
      consume(decoder.decode(), reportLine, false);
      if (oversized) return;
      reportLine(buffer);
      if (buffer.trim() !== "") see(undefined);
    },
  });
}

function callbackOutput<M extends WireMetadata>(
  child: ChildProcessWithoutNullStreams,
  metadata: (metadata: M) => void,
  wireFields: AcpExtension<M>["wireFields"],
  onWrite: (result: AcpWriteResult) => void,
  onWriteStart: AcpExtension<M>["onWriteStart"],
  closeConnection: (error: Error) => void,
  confirm?: { ids: Set<unknown>; response: NonNullable<AcpExtension<M>["confirmPermissionResponse"]> },
) {
  const { stdin } = child;
  let pending: ((error?: Error | null) => void) | undefined;
  let failure: Error | undefined;
  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    pending?.(error);
    closeConnection(error);
  };
  const closed = () => fail(new Error("ACP output closed"));
  const cleanup = () => {
    closed();
    stdin.off("error", fail);
    child.off("close", closed);
  };
  stdin.on("error", fail);
  stdin.once("close", cleanup);
  child.once("close", closed);

  return new WritableStream<Uint8Array>({
    write(chunk) {
      if (failure) throw failure;
      // The pinned SDK encodes one complete JSON-RPC message per write.
      let msg: Record<string, unknown> & Pick<AcpWriteResult, "id"> =
        JSON.parse(new TextDecoder().decode(chunk));
      if (confirm !== undefined && msg.method === undefined && confirm.ids.delete(msg.id) && "result" in msg) {
        let result: acp.RequestPermissionResponse;
        try {
          result = confirm.response(msg.id, msg.result as acp.RequestPermissionResponse);
        } catch {
          result = CANCELLED_PERMISSION;
        }
        if (result !== msg.result) {
          msg = { ...msg, result };
          chunk = new TextEncoder().encode(`${JSON.stringify(msg)}\n`);
        }
      }
      const method = safeName(msg.method);
      const identity = {
        ...(method !== undefined ? { method } : {}),
        ...(msg.id !== undefined ? { id: msg.id } : {}),
      };
      try {
        if (chunk.byteLength - 1 > metadataLimit) {
          metadata({ direction: "out", oversized_lines: 1 } as M);
        } else {
          observeMessage(msg, "out", metadata, wireFields);
        }
      } catch {
        // Diagnostic observers cannot block transport.
      }
      try {
        onWriteStart?.(identity);
      } catch {
        // A notification cannot change the native write.
      }
      return new Promise<void>((resolve, reject) => {
        const finish = (error?: Error | null) => {
          if (pending !== finish) return;
          pending = undefined;
          try {
            onWrite({ ...identity, ok: !error });
          } catch {
            // A notification cannot change the native write outcome.
          }
          if (error) {
            reject(error);
            fail(error);
          } else resolve();
        };
        pending = finish;
        try {
          stdin.write(chunk, finish);
        } catch (error) {
          finish(error instanceof Error ? error : new Error("ACP write failed"));
        }
      });
    },
    close() { stdin.end(); },
    abort() { stdin.destroy(); },
  });
}

export interface AcpHandlers<M extends WireMetadata = WireMetadata> {
  update: (notification: acp.SessionNotification) => void;
  permission: (
    request: acp.RequestPermissionRequest,
    signal: AbortSignal,
    /** The JSON-RPC ID the response will carry. */
    id?: unknown,
  ) => Promise<acp.RequestPermissionResponse>;
  metadata: (metadata: M) => void;
}

export function connectAcp<M extends WireMetadata = WireMetadata>(
  child: ChildProcessWithoutNullStreams,
  handlers: AcpHandlers<M>,
  extension: AcpExtension<M> = {},
) {
  for (const { method } of extension.notifications ?? []) {
    if (!method.startsWith("_") && method !== openCodeChildUpdateMethod) {
      throw new Error(
        `ACP extension notification "${method}" must start with "_"`,
      );
    }
  }
  const observer = handlers.metadata as Observer;
  const release = filterSdkConsole(observer);
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  let output: WritableStream<Uint8Array>;
  const permissionIds = new Set<unknown>();
  const confirm = extension.onWrite && extension.confirmPermissionResponse
    ? { ids: permissionIds, response: extension.confirmPermissionResponse }
    : undefined;
  if (extension.onWrite) {
    output = callbackOutput(child, handlers.metadata, extension.wireFields,
      extension.onWrite, extension.onWriteStart,
      (error) => connection.close(error), confirm);
  } else {
    const tee = metadataTee("out", handlers.metadata, extension.wireFields);
    void tee.readable.pipeTo(Writable.toWeb(child.stdin)).catch(() => {});
    output = tee.writable;
  }
  const stream = acp.ndJsonStream(
    output,
    input.pipeThrough(
      metadataTee("in", handlers.metadata, extension.wireFields,
        extension.onInboundLine, extension.inboundMessage),
    ),
  );
  const project = extension.projectInbound;
  if (project) {
    stream.readable = stream.readable.pipeThrough(
      new TransformStream<acp.AnyMessage, acp.AnyMessage>({
        transform(message, controller) {
          try {
            message = project(message);
          } catch {
            // Leave ordinary ACP dispatch in service if a projection fails.
          }
          controller.enqueue(message);
        },
      }),
    );
  }
  const app = acp
    .client({ name: "kaoiro" })
    .onNotification(acp.methods.client.session.update, (ctx) =>
      handlers.update(ctx.params),
    );
  for (const extra of extension.notifications ?? []) {
    app.onNotification(extra.method, extra.parse, (ctx) =>
      extra.handle(ctx.params),
    );
  }
  const connection = app
    .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
      if (confirm !== undefined) permissionIds.add(ctx.requestId);
      return handlers.permission(ctx.params, ctx.signal, ctx.requestId);
    })
    .connect(stream);
  void connection.closed.finally(release).catch(() => {});
  return connection;
}
