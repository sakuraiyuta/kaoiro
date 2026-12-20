// The wizard and the runtime filter both read this list. Setup fetches an
// `acquire` engine with acquire.mjs instead of the regular installer. The
// wizard asks for `consent`, the prefix of a message pair, before an engine
// is selected.
export const unavailable = "not supported in this version of the trial";

export const engines = [
  { id: "claude-code", name: "Claude Code", methods: ["manual"],
    record: "manual" },
  { id: "codex", name: "Codex", methods: ["codex"], record: "codex",
    consent: "codex" },
  { id: "antigravity", name: "Antigravity", acquire: true, unavailable },
  // Offering Grok needs its own approved consent: `consent: "grok"` with
  // grokTerms and grokQuestion in both message catalogs.
  { id: "grok", name: "Grok", acquire: true, methods: ["grok"],
    record: "grok", unavailable },
  { id: "muse", name: "Muse", acquire: true, unavailable },
];
