import type { TaskPayload } from "@kaoiro/protocol";
import { writeRedactedStderr } from "@kaoiro/agent-common";

export const SUBAGENT_LIMIT = 800;

function identifier(value: unknown): value is string {
  if (typeof value !== "string" || value === "" ||
      Buffer.byteLength(value, "utf8") > 256) return false;
  return Buffer.from(value, "utf8").toString("utf8") === value;
}

type Entry = { child: string; attempt: string; finished: boolean };

export class SubagentObserver {
  readonly #entries = new Map<string, Entry>();
  readonly #limit: number;

  constructor(limit = SUBAGENT_LIMIT) {
    this.#limit = limit;
  }

  observe(notification: Record<string, unknown>, parent: string | undefined,
    send: (payload: Omit<TaskPayload, "agent_id">) => void): void {
    if (parent === undefined ||
        (notification.sessionId ?? notification.session_id) !== parent) return;
    const value = notification.update;
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const update = value as Record<string, unknown>;
    if (update.sessionUpdate !== "subagent_spawned" &&
        update.sessionUpdate !== "subagent_finished") return;
    const id = update.subagent_id;
    const child = update.child_session_id;
    const attempt = update.attempt_id;
    if (!identifier(id) || id === "tasklist" || !identifier(child) ||
        !identifier(attempt) || child === parent) {
      writeRedactedStderr("[kaoiro] grok subagent notification has invalid identifiers\n");
      return;
    }
    if (update.sessionUpdate === "subagent_spawned") {
      if (update.parent_session_id !== parent) return;
      if (this.#entries.has(id)) return;
      if (this.#entries.size >= this.#limit) {
        writeRedactedStderr("[kaoiro] grok subagent observation limit reached\n");
        return;
      }
      this.#entries.set(id, { child, attempt, finished: false });
      send({ kind: "started", status: "running", task_id: id, task_type: "local_agent" });
      return;
    }
    const entry = this.#entries.get(id);
    if (!entry || entry.finished || entry.child !== child || entry.attempt !== attempt) {
      writeRedactedStderr("[kaoiro] grok subagent finish did not match a start\n");
      return;
    }
    let status: TaskPayload["status"];
    if (update.status === "completed") status = "completed";
    else if (update.status === "cancelled") status = "stopped";
    else {
      status = "failed";
      writeRedactedStderr("[kaoiro] grok subagent ended with an unknown status\n");
    }
    entry.finished = true;
    send({ kind: "completed", status, task_id: id, task_type: "local_agent" });
  }
}
