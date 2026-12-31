// The wizard and the runtime filter both read this list. Setup fetches an
// `acquire` engine with acquire.mjs instead of the regular installer. `text`
// starts the names of the engine's messages.
//
// `record` is the line that a yes to the engine's page writes. A page includes
// what else the engine needs: `trust` in the shared folder, and `judge`, the
// line of the trial's one Antigravity setting, without which the runner
// refuses to fill that setting in. A changed page needs a new name for every
// line that stands for it, so that the user is asked again; the wizard test
// binds the names to the texts (issue #1868). In a numbered question, a change
// about one answer alone renames only the line of that answer (issue #2203).
export const unavailable = "not supported in this version of the trial";

// The launcher passes the host path of the shared folder. Setup records
// trust for this exact string, and each start compares it unchanged.
export function sharedFolder(env = process.env) {
  const path = env.KAOIRO_TRIAL_HOST_FOLDER;
  return typeof path === "string" && path.startsWith("/") &&
    !/[\0-\x1f\x7f]/.test(path) ? path : undefined;
}

// The numbered questions whose answer a start needs. `text` names the message
// and `words` are the answers in its order, so the first is the default, with
// the version of each answer's line at the same place in `versions`. The
// record of a selected engine holds exactly one line for each question: a
// missing one is never read as an answer, and any other line with the prefix,
// such as one of an earlier version, is refused. An `accountOnly` question is
// about the account alone: with an API key its first answer holds, unasked.
export const choices = [
  { name: "claude-code-method", engine: "claude-code", text: "claudeMethod",
    words: ["plan", "console"], versions: [1, 2] },
  { name: "codex-method", engine: "codex", text: "codexMethod",
    words: ["plan", "key"], versions: [1, 2] },
  { name: "grok-method", engine: "grok", text: "grokMethod",
    words: ["account", "key"], versions: [1, 2] },
  { name: "muse-method", engine: "muse", text: "museMethod",
    words: ["account", "key"], versions: [1, 2] },
  { name: "muse-contributor-mode", engine: "muse", text: "museTraining",
    words: ["off", "on"], versions: [3, 3], accountOnly: true },
  { name: "muse-approval-judge", engine: "muse", text: "museJudge",
    words: ["enabled", "disabled"], versions: [4, 4] },
];

export const choiceLine = (choice, word) =>
  `${choice.name}-${word}-v${choice.versions[choice.words.indexOf(word)]}`;

// The recorded word, or undefined unless exactly one line has the prefix and
// it is one of the answers.
export function recorded(choice, lines) {
  const found = lines.filter(line => line.startsWith(choice.name + "-"));
  return found.length === 1
    ? choice.words.find(word => choiceLine(choice, word) === found[0])
    : undefined;
}

// Whether the lines record an API key as the way to use the engine (issues
// #1870, #1871 and #1872). Antigravity's method is not a choice of this list.
export function keyRecorded(id, lines) {
  const method = choices.find(({ name }) => name === id + "-method");
  return method !== undefined && recorded(method, lines) === "key";
}

// The two ways to use Antigravity here: `antigravity.auth` in the runner's
// configuration, and the line of the completion record for each. A start
// needs exactly the line that matches the configuration. Both lines stand for
// the question that offers the two (issue #2153).
export const antigravityMethods = {
  "personal-sign-in": "antigravity-personal-sign-in-v2",
  "gemini-api-key": "antigravity-gemini-api-key-v2",
};

export const engines = [
  { id: "claude-code", name: "Claude Code", maker: "Anthropic",
    text: "claude", stored: "claude-agent-sdk", record: "claude-code-v2" },
  { id: "codex", name: "Codex", maker: "OpenAI", text: "codex",
    stored: "codex", record: "codex-v3" },
  { id: "antigravity", name: "Antigravity", maker: "Google",
    text: "antigravity", acquire: true, record: "antigravity-v2",
    judge: "antigravity-dn-consent-v2" },
  { id: "grok", name: "Grok", maker: "SpaceXSI", text: "grok", acquire: true,
    record: "grok-v3" },
  { id: "muse", name: "Muse Code", maker: "Meta", text: "muse", acquire: true,
    record: "muse-v3", trust: true },
];
