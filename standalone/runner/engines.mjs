// The wizard and the runtime filter both read this list. Setup fetches an
// `acquire` engine with acquire.mjs instead of the regular installer.
export const unavailable = "not supported in this version of the trial";

export const engines = [
  { id: "claude-code", name: "Claude Code", methods: ["manual"],
    record: "manual" },
  { id: "codex", name: "Codex", methods: ["codex"], record: "codex" },
  { id: "antigravity", name: "Antigravity", acquire: true, unavailable },
  { id: "grok", name: "Grok", acquire: true, unavailable },
  { id: "muse", name: "Muse", acquire: true, unavailable },
];
