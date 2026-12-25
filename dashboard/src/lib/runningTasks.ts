// Rows of the list of running work in AgentDetail (issue #805).

import type { RunningTask } from "./protocol";

/** A command is listed only after it has run this long, so that short
 *  foreground ones do not flicker. */
const COMMAND_DELAY_MS = 10_000;

export interface RunningTaskRow {
  /** Unique across agents, so one agent's rows are never taken for another's. */
  id: string;
  kind: "subagent" | "workflow" | "command" | "other";
  description: string;
  /** Agent type or workflow name. */
  name: string;
  /** ms since the epoch; NaN when it cannot be read. */
  start: number;
  lastTool: string;
}

const KINDS: ReadonlyMap<string, RunningTaskRow["kind"]> = new Map([
  ["local_agent", "subagent"],
  ["local_workflow", "workflow"],
  ["local_bash", "command"],
]);

/** The optional fields arrive unchecked. */
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** An update replaces the message that announced the start, so the start is
 *  read back from how long the task has run. */
function startOf({ envelope, task }: RunningTask): number {
  const sent = Date.parse(envelope.ts);
  const ran: unknown = task.kind === "updated" ? task.usage?.duration_ms : 0;
  const start = typeof ran === "number" && Number.isFinite(ran) && ran >= 0 ? sent - ran : sent;
  return new Date(start).getTime(); // NaN outside the range of Date
}

/** The rows to show at `now`, oldest first. `shown` is what is on screen: a row
 *  keeps its start there, because the one read back from an update differs by a
 *  few ms and would swap rows started together, and it stays once it is shown,
 *  even when the wrapper's clock runs ahead of this one. */
export function runningTaskRows(
  tasks: readonly RunningTask[],
  now: number,
  shown: readonly RunningTaskRow[],
): RunningTaskRow[] {
  const known = new Map(shown.map((row) => [row.id, row.start]));
  return tasks
    .map((running): RunningTaskRow => {
      const { task } = running;
      const id = `${task.agent_id}/${task.task_id}`;
      const kind = KINDS.get(task.task_type) ?? "other";
      const names = { subagent: task.subagent_type, workflow: task.workflow_name, command: "", other: "" };
      return {
        id,
        kind,
        description: text(task.description),
        name: text(names[kind]),
        // A second start of the same task (a resumed subagent) counts anew.
        start: (task.kind === "started" ? undefined : known.get(id)) ?? startOf(running),
        // A workflow's last tool is the name of one of its children.
        lastTool: kind === "subagent" ? text(task.last_tool_name) : "",
      };
    })
    .filter((row) => {
      const age = now - row.start;
      return row.kind !== "command" || known.has(row.id) || !(age >= 0 && age < COMMAND_DELAY_MS);
    })
    .sort((a, b) => (a.start || 0) - (b.start || 0));
}
