// MCP bridge — the stdio MCP server codex spawns per turn (ADR-0032 F5). It
// does so twice: `kaoiro__ask` offers the question, `kaoiro` all other tools.
// It owns NO tool logic: tools/list and tools/call are forwarded over the
// wrapper's unix socket (KAOIRO_BRIDGE_SOCKET, see toolhost.ts) so the
// common ToolDescriptor handlers run inside the wrapper process. A blocking
// call (ask_user_question awaiting the operator) simply keeps the MCP
// request pending, which blocks the codex turn — that is what makes
// waiting_question hold on codex (ADR-0032 F6).

import { appendFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { writeRedactedStderr } from "@kaoiro/agent-common";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { QUESTION_TOOL } from "./bridge_policy.js";

interface BridgeResponse {
  id: number;
  tools?: unknown[];
  result?: { content: unknown[]; isError?: boolean };
  error?: string;
}

/** Keep bridge-side startup/socket failures with the local host trace. This
 * does not alter MCP stdout; it only mirrors wrapper-owned stderr locally. */
export function reportStderr(text: string): void {
  const safeText = writeRedactedStderr(text);
  const path = process.env.KAOIRO_BRIDGE_STDERR_PATH;
  if (path !== undefined) {
    try {
      appendFileSync(path, safeText, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Diagnostics must never make the bridge unusable.
    }
  }
}

/** Line-buffered request/response client over the wrapper's unix socket. */
class ToolHostClient {
  #socket: Socket | null = null;
  #buffer = "";
  #nextId = 1;
  readonly #pending = new Map<
    number,
    { resolve: (r: BridgeResponse) => void; reject: (e: Error) => void }
  >();
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  async #connect(): Promise<Socket> {
    if (this.#socket && !this.#socket.destroyed) return this.#socket;
    const socket = createConnection(this.#path);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let newline = this.#buffer.indexOf("\n");
      while (newline !== -1) {
        const line = this.#buffer.slice(0, newline);
        this.#buffer = this.#buffer.slice(newline + 1);
        if (line.trim() !== "") this.#dispatch(line);
        newline = this.#buffer.indexOf("\n");
      }
    });
    const fail = (err: Error): void => {
      for (const { reject } of this.#pending.values()) reject(err);
      this.#pending.clear();
    };
    socket.on("error", (err) => fail(err));
    socket.on("close", () => fail(new Error("tool host connection closed")));
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    this.#socket = socket;
    return socket;
  }

  #dispatch(line: string): void {
    let response: BridgeResponse;
    try {
      response = JSON.parse(line) as BridgeResponse;
    } catch {
      return;
    }
    const pending = this.#pending.get(response.id);
    if (!pending) return;
    this.#pending.delete(response.id);
    pending.resolve(response);
  }

  async request(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BridgeResponse> {
    const socket = await this.#connect();
    const id = this.#nextId++;
    const promise = new Promise<BridgeResponse>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    socket.write(`${JSON.stringify({ id, ...payload })}\n`);
    const cancel = (): void => {
      socket.write(`${JSON.stringify({ id, method: "cancel" })}\n`);
    };
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    const response = await promise;
    if (response.error !== undefined) throw new Error(response.error);
    return response;
  }
}

export async function main(transport: Transport = new StdioServerTransport()): Promise<void> {
  try {
    const socketPath = process.env.KAOIRO_BRIDGE_SOCKET;
    if (!socketPath) {
      reportStderr("KAOIRO_BRIDGE_SOCKET is not set\n");
      process.exitCode = 1;
      return;
    }
    const client = new ToolHostClient(socketPath);
    // Two bridges share the socket: one offers the question, one the rest.
    const asks = process.env.KAOIRO_BRIDGE_ASKS === "1";
    const server = new Server(
      { name: "kaoiro", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const response = await client.request({ method: "list_tools" });
      const tools = (response.tools ?? []) as { name: string }[];
      return { tools: tools.filter(tool => (tool.name === QUESTION_TOOL) === asks) as never };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
      const response = await client.request({
        method: "call_tool",
        name: request.params.name,
        input: request.params.arguments ?? {},
        metadata: request.params._meta,
      }, signal);
      return (response.result ?? {
        content: [{ type: "text", text: "tool host returned no result" }],
        isError: true,
      }) as never;
    });
    await server.connect(transport);
  } catch (error: unknown) {
    reportStderr(`${String(error)}\n`);
    process.exitCode = 1;
  }
}
