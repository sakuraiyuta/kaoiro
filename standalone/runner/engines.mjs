// The wizard and the runtime filter both read this list. Setup fetches an
// `acquire` engine with acquire.mjs instead of the regular installer. The
// wizard asks for `consent`, the prefix of a message pair, before an engine
// is selected, and then for `trust` in the shared folder.
export const unavailable = "not supported in this version of the trial";

// The launcher passes the host path of the shared folder. Setup records
// trust for this exact string, and each start compares it unchanged.
export function sharedFolder(env = process.env) {
  const path = env.KAOIRO_TRIAL_HOST_FOLDER;
  return typeof path === "string" && path.startsWith("/") &&
    !/[\0-\x1f\x7f]/.test(path) ? path : undefined;
}

export const engines = [
  { id: "claude-code", name: "Claude Code", methods: ["manual"],
    record: "manual" },
  { id: "codex", name: "Codex", methods: ["codex"], record: "codex",
    consent: "codex" },
  // Offering Antigravity needs operator approval of its consent text,
  // antigravityTerms in both message catalogs (issue #1781).
  { id: "antigravity", name: "Antigravity", acquire: true,
    methods: ["antigravity"], record: "antigravity", consent: "antigravity",
    unavailable },
  // Offering Grok needs its own approved consent: `consent: "grok"` with
  // grokTerms and grokQuestion in both message catalogs.
  { id: "grok", name: "Grok", acquire: true, methods: ["grok"],
    record: "grok", unavailable },
  // Offering Muse needs its own approved consent, `consent: "muse"`, and
  // approved trust wording in both message catalogs.
  { id: "muse", name: "Muse", acquire: true, methods: ["muse"],
    record: "muse", trust: true, unavailable },
];
