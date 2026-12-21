// The wizard and the runtime filter both read this list. Setup fetches an
// `acquire` engine with acquire.mjs instead of the regular installer. The
// wizard asks for `consent`, the prefix of a message pair, before an engine
// is selected, then for the `judge` setting, after its own terms when the
// engine has `setting`, and for `trust` in the shared folder. Declining any of
// them leaves the engine out. Muse's judge question below is different.
export const unavailable = "not supported in this version of the trial";

// The launcher passes the host path of the shared folder. Setup records
// trust for this exact string, and each start compares it unchanged.
export function sharedFolder(env = process.env) {
  const path = env.KAOIRO_TRIAL_HOST_FOLDER;
  return typeof path === "string" && path.startsWith("/") &&
    !/[\0-\x1f\x7f]/.test(path) ? path : undefined;
}

// Whether the user turned off Muse's automatic approval judge. Either answer
// keeps Muse, and the record always holds one of the two lines: a missing one
// is never read as an answer. Any other line with the prefix, such as the
// former muse-approval-judge-disabled-v1, is refused. A changed notice needs a
// new version of both, so that the user chooses again.
export const museJudge = {
  prefix: "muse-approval-judge-",
  enabled: "muse-approval-judge-enabled-v2",
  disabled: "muse-approval-judge-disabled-v2",
};

// The two ways to use Antigravity here: `antigravity.auth` in the runner's
// configuration, and the line of the completion record for each. A start
// needs exactly the line that matches the configuration.
export const antigravityMethods = {
  "personal-sign-in": "antigravity-personal-sign-in",
  "gemini-api-key": "antigravity-gemini-api-key",
};

export const engines = [
  { id: "claude-code", name: "Claude Code", methods: ["manual"],
    record: "manual" },
  { id: "codex", name: "Codex", methods: ["codex"], record: "codex",
    consent: "codex" },
  // The operator approved the exact bytes of the Antigravity texts in both
  // message catalogs (issues #1788 and #1803). A changed byte needs a new
  // approval, and offering the engine is a separate decision. The wizard
  // shows the terms of the chosen method. `judge` records acceptance of the
  // trial's one Antigravity setting; without it the runner refuses to fill
  // that setting in. A changed notice needs a new version.
  { id: "antigravity", name: "Antigravity", acquire: true,
    methods: ["antigravity"], record: "antigravity", consent: "antigravity",
    setting: true, judge: "antigravity-dn-consent-v1", unavailable },
  // The operator approved the exact bytes of the Grok and Muse texts in both
  // message catalogs (issues #1788 and #1805). A changed byte needs a new
  // approval, and offering either engine is a separate decision.
  { id: "grok", name: "Grok", acquire: true, methods: ["grok"],
    record: "grok", consent: "grok", unavailable },
  { id: "muse", name: "Muse", acquire: true, methods: ["muse"],
    record: "muse", trust: true, consent: "muse", unavailable },
];
