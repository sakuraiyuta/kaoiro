import type { TaskPayload } from "@kaoiro/agent-common";
import { rpcObject, type AppServerNotification } from "./app_server_rpc.js";

export type ChildTask = Pick<TaskPayload,
  "task_id" | "task_type" | "kind" | "status">;

export class AppServerChildTasks {
  readonly #active = new Map<string, string | undefined>();
  readonly #launched = new Set<string>();
  #parentTurn: string | undefined;

  constructor(
    private readonly publish: (task: ChildTask) => void,
    private readonly limit = 5_000,
  ) {}

  observe(parent: string, { method, params }: AppServerNotification): void {
    const { threadId, turn, item } = params;
    if (typeof threadId !== "string") return;
    const turnId = rpcObject(turn) ? turn.id : undefined;
    if (threadId === parent) {
      if (method === "turn/started" && typeof turnId === "string" && turnId &&
          this.#parentTurn !== turnId) {
        this.#parentTurn = turnId;
        this.#launched.clear();
      } else if (method === "turn/completed" && turnId === this.#parentTurn) {
        this.#parentTurn = undefined;
        this.#launched.clear();
      } else if (method === "item/started" && this.#parentTurn &&
          params.turnId === this.#parentTurn && rpcObject(item) &&
          item.type === "subAgentActivity" && item.kind === "started") {
        const id = item.agentThreadId;
        if (typeof id !== "string" || !id || id === parent ||
            id === "tasklist" || Buffer.byteLength(id) > 256 ||
            this.#active.has(id) || this.#launched.has(id) ||
            this.#active.size >= this.limit || this.#launched.size >= this.limit) return;
        this.#launched.add(id);
        this.#active.set(id, undefined);
        this.publish({ task_id: id, task_type: "local_agent",
          kind: "started", status: "running" });
      }
      return;
    }
    if (!this.#active.has(threadId) || typeof turnId !== "string" || !turnId ||
        !rpcObject(turn)) return;
    const first = this.#active.get(threadId);
    if (method === "turn/started" && first === undefined) {
      this.#active.set(threadId, turnId);
    } else if (method === "turn/completed" &&
        (first === undefined || first === turnId)) {
      const outcome = turn.status;
      if (outcome !== "interrupted" && outcome !== "completed" &&
          outcome !== "failed") return;
      this.#active.delete(threadId);
      this.publish({ task_id: threadId, task_type: "local_agent",
        kind: "completed", status: outcome === "interrupted" ? "stopped" : outcome });
    }
  }
}
