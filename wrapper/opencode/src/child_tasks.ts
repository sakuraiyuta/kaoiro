import type { AnyMessage } from "@agentclientprotocol/sdk";
import type { Envelope, TaskPayload } from "@kaoiro/protocol";
import {
  openCodeChildUpdateMethod,
} from "@kaoiro/agent-common/dist/acp/connection.js";

export const childCapability = "opencode/child-session-updates";

const maxChildren = 64;
const maxTaskBytes = 16 * 1024;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function sessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    Buffer.byteLength(value) <= 256;
}

function childEvent(params: unknown) {
  const data = record(params);
  if (!data) return;
  const { rootSessionId: root, parentSessionId: parent,
    childSessionId: child, depth } = data;
  if (!sessionId(root) || !sessionId(parent) || !sessionId(child) ||
      child === root || child === parent ||
      typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 1 ||
      (depth === 1) !== (root === parent)) return;
  return { root, parent, child, depth, data };
}

export class OpenCodeChildTasks {
  #root: string | undefined;
  readonly #seen = new Set<string>();
  readonly #active = new Map<string, string>();
  #admissionWarned = false;
  #publicationWarned = false;
  #prompt: { id: string | number; root: string } | undefined;

  constructor(
    private readonly make: (task: Omit<TaskPayload, "agent_id">) => Envelope,
    private readonly send: (envelope: Envelope) => void,
  ) {}

  bind(root?: string): void {
    this.#root = root;
    this.#seen.clear();
    this.#admissionWarned = false;
  }

  close(): void {
    this.bind();
    this.#active.clear();
    this.#prompt = undefined;
  }

  promptWritten(id: unknown, root: string): void {
    if (typeof id === "string" || typeof id === "number") {
      this.#prompt = { id, root };
    }
  }

  project(message: AnyMessage): AnyMessage {
    const prompt = this.#prompt;
    if (!prompt || message.jsonrpc !== "2.0") return message;
    if (!("method" in message)) {
      if (message.id === prompt.id &&
          ("result" in message || "error" in message)) this.#prompt = undefined;
      return message;
    }
    if (message.method !== openCodeChildUpdateMethod || "id" in message) {
      return message;
    }
    const event = childEvent(message.params);
    if (!event || event.root !== prompt.root ||
        event.data.type !== "update") return message;
    const update = record(event.data.update);
    const meta = record(record(update?._meta)?.["opencode/child-session"]);
    if (!update || meta?.id !== event.child || meta.parentID !== event.parent ||
        meta.depth !== event.depth) return message;
    return {
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: event.root, update },
    };
  }

  observe(params: unknown): void {
    try {
      const event = childEvent(params);
      if (!event || event.depth !== 1 || event.data.type !== "status") return;
      const { child, root, data: { status } } = event;
      const identity = { task_id: child, task_type: "local_agent" };
      if (status === "created") {
        if (root !== this.#root || this.#seen.has(child) ||
            this.#active.has(child) || child === "tasklist") return;
        const start = this.make({
          ...identity, kind: "started", status: "running",
        });
        if (this.#seen.size >= maxChildren ||
            this.#active.size >= maxChildren ||
            Buffer.byteLength(JSON.stringify(start)) > maxTaskBytes) {
          if (!this.#admissionWarned) {
            this.#admissionWarned = true;
            this.#warn("OpenCode child task admission limit reached");
          }
          return;
        }
        // A send can fail after caching the start. Keep its terminal routable.
        this.#seen.add(child);
        this.#active.set(child, root);
        this.send(start);
      } else if (this.#active.get(child) === root) {
        if (status !== "completed" && status !== "failed" &&
            status !== "interrupted") return;
        const terminal = status === "interrupted" ? "stopped" : status;
        this.send(this.make({
          ...identity, kind: "completed", status: terminal,
        }));
        this.#active.delete(child);
      }
    } catch {
      if (!this.#publicationWarned) {
        this.#publicationWarned = true;
        this.#warn("OpenCode child task publication failed");
      }
    }
  }

  #warn(message: string): void {
    try {
      console.error(message);
    } catch {
      // Diagnostics must not interrupt ACP dispatch.
    }
  }
}
