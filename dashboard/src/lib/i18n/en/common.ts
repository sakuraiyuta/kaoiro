import type { Messages } from "../ja";

export const common = {
  compacting: "Compacting",
  permissionModeNote:
    "Permission mode sets the baseline for what runs, what asks first and " +
    "what is refused. It is not an OS limit on where an allowed action can write.",
  permissionModes: {
    default: "asks before edits and most commands",
    acceptEdits: "edits in the working directory run without asking",
    plan: "for planning; edits are usually blocked until approved",
    dontAsk: "refuses anything that would need a prompt",
    auto: "a classifier blocks actions it judges risky",
    bypassPermissions: "runs almost everything unasked (dangerous)",
  },
  permissionDanger: "(dangerous)",
  close: "Close",
  cancel: "Cancel",
  loading: "Loading…",
  noHistory: "No history",
  historyFetchFailed: ({ reason }) => `Cannot load the history (${reason})`,
} satisfies Messages["common"];
