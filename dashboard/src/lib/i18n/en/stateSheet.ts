import type { Messages } from "../ja";

export const stateSheet = {
  title: "State sheet",
  close: "Close",
  noMatter: "No matter",
  agentReport: "Agent report",
  left: "Left this room",
  reached: "Reached",
  next: "Next",
  course: "Course",
  step: { done: "Done", active: "Active", planned: "Planned" },
  publicStatus: "Public status",
  unconfirmed: "Checking…",
  unavailable: "The state sheet cannot be read",
  mattersUnavailable: "Matter information cannot be read",
  empty: "No reports yet",
  readOnly: "Read only",
  panelsUnavailable: "The panels cannot be read",
  panelUnsafe: "This panel is not shown because it cannot be drawn safely",
} satisfies Messages["stateSheet"];
