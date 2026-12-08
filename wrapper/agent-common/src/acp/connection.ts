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

/**
 * An extra notification beyond the ACP client methods. ACP names extension
 * methods with a leading underscore; connectAcp rejects any other name.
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
   * Called as the response to a `session/request_permission` is written to
   * child stdin, the last point this client controls; the returned response
   * is the one written. A throw writes `cancelled`. While another request
   * with the same ID is unanswered, or was answered with an error, the child
   * cannot tell the responses apart, so each is written `cancelled` without
   * this call. Takes effect with `onWrite`.
   */
  confirmPermissionResponse?: (
    ticket: PermissionTicket,
    response: acp.RequestPermissionResponse,
  ) => acp.RequestPermissionResponse;
  /**
   * Reports once per ticket how its answer reached the child, at the latest
   * when the connection closes. A throw is ignored. Takes effect with
   * `confirmPermissionResponse`.
   */
  permissionDelivered?: (ticket: PermissionTicket, delivery: PermissionDelivery) => void;
}

/** One `session/request_permission` the SDK dispatched on a connection; each
 *  dispatch gets its own, even when the child repeats an ID. */
export interface PermissionTicket {
  /** The JSON-RPC ID the request carried. */
  readonly id: unknown;
}

/**
 * How an answer reached the child: `yes` once the write of its response
 * completed, `unknown` when that write began but did not complete, and `no`
 * when no answer began to be written. An error response is no answer: its
 * request ends `no` when the connection closes.
 */
export type PermissionDelivery =
  | { written: "yes" | "unknown"; response: acp.RequestPermissionResponse }
  | { written: "no" };

const CANCELLED_PERMISSION: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/** The permission requests of one connection, each owned by its ticket from
 *  dispatch until its delivery is reported. The SDK writes each response as
 *  its handler settles, so a response line belongs to the earliest settled
 *  ticket of its ID not yet written. */
function permissionLedger(
  confirm: NonNullable<AcpExtension["confirmPermissionResponse"]>,
  delivered: AcpExtension["permissionDelivered"],
) {
  const unwritten = new Map<unknown, number>();
  const settled = new Map<unknown, PermissionTicket[]>();
  const ambiguous = new Set<unknown>();
  const open = new Set<PermissionTicket>();
  const writing = new Map<PermissionTicket, acp.RequestPermissionResponse>();
  // Each ticket reaches this once: `written` needs its write and `drain`
  // its membership, and each removes both.
  const report = (ticket: PermissionTicket, delivery: PermissionDelivery) => {
    open.delete(ticket);
    writing.delete(ticket);
    try {
      delivered?.(ticket, delivery);
    } catch {
      // A report cannot change the answer.
    }
  };
  return {
    dispatch(id: unknown): PermissionTicket {
      const count = unwritten.get(id) ?? 0;
      if (count > 0) ambiguous.add(id);
      unwritten.set(id, count + 1);
      const ticket: PermissionTicket = Object.freeze({ id });
      open.add(ticket);
      return ticket;
    },
    settle(ticket: PermissionTicket) {
      const queue = settled.get(ticket.id) ?? [];
      queue.push(ticket);
      settled.set(ticket.id, queue);
    },
    /** A response line for `id` is about to be written; returns the ticket
     *  it answers and the answer to write, if it is a permission answer.
     *  Only a result answers: the SDK also answers with an error a request
     *  that never reached a handler, and one sharing the ID of an unanswered
     *  request leaves the two indistinguishable to the child. */
    write(id: unknown, message: Record<string, unknown>) {
      if (!("result" in message)) {
        if (unwritten.has(id)) ambiguous.add(id);
        return undefined;
      }
      const queue = settled.get(id);
      const ticket = queue?.shift();
      if (ticket === undefined) return undefined;
      if (queue!.length === 0) settled.delete(id);
      const repeated = ambiguous.has(id);
      const count = unwritten.get(id)! - 1;
      if (count > 0) unwritten.set(id, count);
      else {
        unwritten.delete(id);
        ambiguous.delete(id);
      }
      let response = CANCELLED_PERMISSION;
      if (!repeated) {
        try {
          response = confirm(ticket, message.result as acp.RequestPermissionResponse);
        } catch {
          response = CANCELLED_PERMISSION;
        }
      }
      writing.set(ticket, response);
      return { ticket, response };
    },
    written(ticket: PermissionTicket, ok: boolean) {
      const response = writing.get(ticket);
      if (response !== undefined) report(ticket, { written: ok ? "yes" : "unknown", response });
    },
    /** The connection closed: every ticket not yet reported ends here. */
    drain() {
      for (const ticket of [...open]) {
        const response = writing.get(ticket);
        report(ticket, response === undefined ? { written: "no" } : { written: "unknown", response });
      }
    },
  };
}

type PermissionLedger = ReturnType<typeof permissionLedger>;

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
        try {
          const msg: unknown = JSON.parse(line);
          if (!isRecord(msg)) return;
          observeMessage(msg, direction, observer, wireFields);
        } catch {
          /* Invalid JSON is handled by the SDK, without body logging. */
        }
      });
      controller.enqueue(chunk);
    },
    // The SDK dispatches a final line without a newline; only the summary
    // sees it.
    flush() {
      consume(decoder.decode(), reportLine, false);
      if (!oversized) reportLine(buffer);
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
  ledger?: PermissionLedger,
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
      const answer = ledger !== undefined && msg.method === undefined ? ledger.write(msg.id, msg) : undefined;
      if (answer !== undefined && answer.response !== msg.result) {
        msg = { ...msg, result: answer.response };
        chunk = new TextEncoder().encode(`${JSON.stringify(msg)}\n`);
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
          if (answer !== undefined) ledger!.written(answer.ticket, !error);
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
    /** This request's own ticket, while the extension confirms answers. */
    ticket?: PermissionTicket,
  ) => Promise<acp.RequestPermissionResponse>;
  metadata: (metadata: M) => void;
}

export function connectAcp<M extends WireMetadata = WireMetadata>(
  child: ChildProcessWithoutNullStreams,
  handlers: AcpHandlers<M>,
  extension: AcpExtension<M> = {},
) {
  for (const { method } of extension.notifications ?? []) {
    if (!method.startsWith("_")) {
      throw new Error(
        `ACP extension notification "${method}" must start with "_"`,
      );
    }
  }
  const observer = handlers.metadata as Observer;
  const release = filterSdkConsole(observer);
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  let output: WritableStream<Uint8Array>;
  const ledger = extension.onWrite && extension.confirmPermissionResponse
    ? permissionLedger(extension.confirmPermissionResponse, extension.permissionDelivered)
    : undefined;
  if (extension.onWrite) {
    output = callbackOutput(child, handlers.metadata, extension.wireFields,
      extension.onWrite, extension.onWriteStart,
      (error) => connection.close(error), ledger);
  } else {
    const tee = metadataTee("out", handlers.metadata, extension.wireFields);
    void tee.readable.pipeTo(Writable.toWeb(child.stdin)).catch(() => {});
    output = tee.writable;
  }
  const stream = acp.ndJsonStream(
    output,
    input.pipeThrough(
      metadataTee("in", handlers.metadata, extension.wireFields,
        extension.onInboundLine),
    ),
  );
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
      const ticket = ledger?.dispatch(ctx.requestId);
      const answer = handlers.permission(ctx.params, ctx.signal, ticket);
      // Settled before the SDK resumes to write the response.
      return ticket === undefined ? answer : answer.finally(() => ledger!.settle(ticket));
    })
    .connect(stream);
  void connection.closed.finally(release).catch(() => {});
  // Registered before any caller can await `closed`, so it runs first.
  if (ledger !== undefined) void connection.closed.finally(() => ledger.drain()).catch(() => {});
  return connection;
}
