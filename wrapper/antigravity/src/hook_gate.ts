import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StopRequest } from "./stop_answer.js";

export interface HookGateHandlers {
  stop: (request: StopRequest) => { decision: "continue"; reason: string } | { decision: "stop" };
}

export interface HookGateServerOptions {
  nonce?: string;
  handlers: HookGateHandlers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The unix socket the Stop hook of one generation reaches, one JSON line per
 *  connection, answered at once. */
export class HookGateServer {
  readonly #server: Server;
  readonly #dir: string;
  readonly nonce: string;
  readonly socketPath: string;
  readonly #handlers: HookGateHandlers;
  readonly #sockets = new Set<Socket>();

  private constructor(server: Server, dir: string, options: HookGateServerOptions) {
    this.#server = server;
    this.#dir = dir;
    this.nonce = options.nonce ?? randomUUID();
    this.socketPath = join(dir, "gate.sock");
    this.#handlers = options.handlers;
  }

  static async listen(options: HookGateServerOptions): Promise<HookGateServer> {
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-agy-gate-"));
    const server = createServer();
    const gate = new HookGateServer(server, dir, options);
    server.on("connection", (socket) => gate.#serve(socket));
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(gate.socketPath, () => {
        server.removeListener("error", reject);
        resolveListen();
      });
    });
    return gate;
  }

  /** Closes every connection; a pending hook fails closed in its client. */
  close(): void {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    this.#server.close();
    rmSync(this.#dir, { recursive: true, force: true });
  }

  #serve(socket: Socket): void {
    let buffer = "";
    let handled = false;
    this.#sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("close", () => {
      this.#sockets.delete(socket);
    });
    socket.on("data", (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      handled = true;
      this.#handleLine(socket, buffer.slice(0, newline));
    });
  }

  #handleLine(socket: Socket, line: string): void {
    let request: unknown;
    try { request = JSON.parse(line); } catch { request = undefined; }
    if (
      !isRecord(request) ||
      request.nonce !== this.nonce ||
      typeof request.conversationId !== "string" ||
      request.hookEventName !== "Stop"
    ) {
      reply(socket, { decision: "deny", reason: "kaoiro: invalid gate request" });
      return;
    }
    reply(socket, this.#handlers.stop({
      conversationId: request.conversationId,
      terminationReason: request.terminationReason,
      fullyIdle: request.fullyIdle,
      error: request.error,
    }));
  }
}

function reply(socket: Socket, answer: unknown): void {
  if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`);
}
