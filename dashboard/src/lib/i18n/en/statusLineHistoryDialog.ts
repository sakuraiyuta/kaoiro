import type { Messages } from "../ja";

export const statusLineHistoryDialog = {
  emptyFirstLine: "(empty first line)",
  agentGone: "The history of this agent cannot be shown now",
  temporarilyUnavailable: "The history is temporarily unavailable",
  ariaLabel: ({ label }) => `Status line history of ${label}`,
  title: ({ label }) => `Status line of ${label}`,
  cleared: "(cleared)",
  collapse: "Collapse",
  expand: "Expand",
  clearButton: "Clear",
  clearing: "Clearing...",
  clearConfirm: ({ label }) => `Clear the current status line and erase the change log of ${label}. This cannot be undone.\nCopies remain in the conversation log and in what other agents have read. If a secret was written, revoke or rotate it.`,
  clearUnconfirmed: "Could not confirm the erase. The old text may still be there. Reload to check, and erase again if it remains. If this continues, recover the status line storage on the server.",
  clearFailed: ({ reason }) => `Not cleared (${reason})`,
} satisfies Messages["statusLineHistoryDialog"];
