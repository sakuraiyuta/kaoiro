import type { Messages } from "../ja";

export const runningTasks = {
  title: ({ n }) => `Running now (${n})`,
  subagent: "subagent",
  workflow: "workflow",
  command: "command",
  other: "other",
  noDescription: "(no description)",
} satisfies Messages["runningTasks"];
