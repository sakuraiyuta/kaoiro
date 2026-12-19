// The wizard and the runtime filter both read this list.
export const unavailable = "not supported in this version of the trial";

export const engines = [
  { id: "claude-code", name: "Claude Code", methods: ["manual"],
    record: "manual" },
  { id: "codex", name: "Codex", methods: ["codex"], record: "codex" },
  { id: "antigravity", name: "Antigravity", unavailable },
  { id: "grok", name: "Grok", unavailable },
  { id: "muse", name: "Muse", unavailable },
];
