import { spawnSync } from "node:child_process";
import { fstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspect, keyPath, leftovers, publish, readHidden, remove, UnsafeKeyFile,
  usable,
} from "./apikey.mjs";
import { choose, confirm, enter, forgetTyped, interrupted } from "./ask.mjs";
import {
  antigravityMethods, choiceLine, choices, engines, sharedFolder,
} from "./engines.mjs";
import { t } from "./i18n.mjs";
import { heading, question, say, show } from "./screen.mjs";
import { createSteps, stepsDone } from "./steps.mjs";

const entry = fileURLToPath(new URL("./standalone-runner", import.meta.url));
const state = fileURLToPath(new URL("./state.mjs", import.meta.url));

function open(title) {
  say("\n" + heading(title) + "\n");
}

function stop(text) {
  say("\n" + text);
  process.exit(78);
}

// Return only statuses the caller can act on. The child explains the others.
function run(expected, file, args, stdio = "inherit") {
  const child = spawnSync(file, args, { stdio });
  if (child.status === 130 || child.signal === "SIGINT") interrupted();
  if (!expected.includes(child.status)) process.exit(1);
  return child.status;
}

// The entry holds the trial lock on descriptor 9 (issue #1781). Each state
// step gets it too, so a step that outlives a killed wizard still excludes
// another setup. A spawn succeeds even when 9 is closed or names another
// file, so check that it is the lock file before every step.
const lockFd = 9;
function holdsLock() {
  try {
    const held = fstatSync(lockFd);
    const path = statSync(join(process.env.HOME, "trial.lock"));
    return held.dev === path.dev && held.ino === path.ino;
  } catch {
    return false;
  }
}

const withLock = ["inherit", "inherit", "inherit",
  ...Array(lockFd - 3).fill("ignore"), lockFd];
function requireLock() {
  if (!holdsLock()) {
    console.error("standalone-runner: setup does not hold the trial lock. " +
      "Start setup with standalone-runner.");
    process.exit(1);
  }
}

function update(...args) {
  requireLock();
  return run([0], process.execPath, [state, ...args], withLock);
}

// Run an engine's own program, in this terminal unless the options say
// otherwise, and return its status. Ctrl-C reaches this process too. Some
// programs then only report a failure, so let the waiting signal stop setup
// before the status is read. The first turn of the event loop can already be
// past its signals; the second is a whole one.
async function official(args, options = { stdio: "inherit" }) {
  const child = spawnSync(entry, ["cli", ...args], options);
  if (child.status === 130 || child.signal === "SIGINT") interrupted();
  for (let turn = 0; turn < 2; turn += 1) await new Promise(setImmediate);
  return child.status;
}

// Ask an engine's own program for its status. The answer can name the
// account, so it reaches no file or log, and the terminal only in `explain`.
function quiet(...args) {
  const child = spawnSync(entry, ["cli", ...args],
    { stdio: ["ignore", "pipe", "pipe"] });
  if (child.status === 130 || child.signal === "SIGINT") interrupted();
  return child;
}

// The program explains a status that is not one of its answers.
function explain(child) {
  process.stderr.write(Buffer.concat([child.stdout, child.stderr]));
  process.exit(1);
}

// Only the JSON of a successful exit is read.
function answerJson(child) {
  if (child.status !== 0) return undefined;
  try {
    return JSON.parse(String(child.stdout));
  } catch {
    return undefined;
  }
}

// `login --status` prints the account's e-mail address. Only the exit status
// is read.
function antigravityStatus() {
  const { status } = quiet("antigravity", "login", "--status");
  return status === 0 ? "in" : status === 1 ? "out" : "unknown";
}

// How Claude Code is signed in (issue #1869): "plan", "console", "other" or
// "none", and "unknown" for any answer that does not fit. The exact values are
// those of the pinned version. With both sign-ins saved, it uses the plan.
function claudeSignIn() {
  const child = quiet("claude-code", "auth", "status", "--json");
  if (child.status !== 0 && child.status !== 1) explain(child);
  let answer;
  try {
    answer = JSON.parse(String(child.stdout));
  } catch {
    return "unknown";
  }
  if (answer?.loggedIn === false) return "none";
  if (answer?.loggedIn !== true || child.status !== 0) return "unknown";
  const { authMethod, apiKeySource } = answer;
  if (authMethod === "claude.ai") return "plan";
  return authMethod === "api_key" && apiKeySource === "/login managed key"
    ? "console" : "other";
}

const claudeNames = {
  plan: "claudePlanShort", console: "claudeConsoleShort",
  other: "claudeOtherShort",
};

// One sign-in (issue #1868). Only the status "in" offers to keep what is
// saved, "expired" is a sign-in that must be renewed, and "other" is one that
// `replace` must remove first. The page
// with the steps comes once, and again after a removal; otherwise a short text
// starts the sign-in again. With `byExit`, the login's own exit status
// decides: a failed login can leave an earlier sign-in in place, so the status
// is not asked again after it. `account` shows whose sign-in it is. `again`
// tells what a new sign-in does to the saved one, with a question or with the
// text that it returns, and `hint` follows a sign-in that saved nothing.
async function signIn(engine, { status, login, byExit = false, account,
  replace, now = status(), again, hint = "" }) {
  const page = t("signInBody", engine.name) + "\n\n" + t("stepsHeading") +
    "\n" + t(engine.text + "Steps") + "\n\n" + t("signInStart");
  let text = page;
  const kept = status => status === "in" || status === "expired";
  for (let current = now; ;) {
    if (current === "other") {
      await replace();
      say("");
      text = page;
    }
    if (current === "in") {
      account?.();
      say(t("signedIn", engine.name));
      if (await confirm(t("useSignIn"), true)) return;
      say("");
    }
    const loss = kept(current) ? await again?.() : undefined;
    await enter((loss ?? "") + text);
    const result = await official([engine.id, ...login]);
    if (byExit && result === 0) return;
    say("");
    current = byExit ? "failed" : status();
    text = (kept(current) ? "" : t("signInFailed") + hint + "\n\n") +
      t("signInAgain");
  }
}

const signIns = {
  "claude-code"(engine, { claudeMethod: wanted }) {
    let now;
    return signIn(engine, {
      status() {
        now = claudeSignIn();
        if (now === wanted) return "in";
        return Object.hasOwn(claudeNames, now) ? "other" : "out";
      },
      account: () => run([0], entry,
        ["cli", "claude-code", "auth", "status", "--text"]),
      login: ["auth", "login",
        wanted === "console" ? "--console" : "--claudeai"],
      async replace() {
        show(t("claudeChange", t(claudeNames[now]), t(claudeNames[wanted])) +
          "\n");
        if (!await confirm(t("claudeRemove"), false)) stop(t("stopped"));
        run([0], entry, ["cli", "claude-code", "auth", "logout"]);
      },
    });
  },
  // The container has no browser, so the usual sign-in page cannot open.
  codex: (engine, answers) =>
    oneMethod(engine, answers, ["login", "--device-auth"]),
  grok: (engine, answers) =>
    oneMethod(engine, answers, ["login", "--device-auth"]),
  muse: (engine, answers) => oneMethod(engine, answers, ["login"]),
  async antigravity(engine, { antigravityMethod }) {
    if (antigravityMethod === "gemini-api-key") return antigravityKey();
    await signIn(engine, {
      status: antigravityStatus, login: ["login", "--no-browser"],
      byExit: true,
    });
    // A saved key stays, but the configuration no longer names it.
    return update("account-set");
  },
};

// The API keys (issues #1781 and #1870 to #1872). A key never reaches argv, a
// log or the screen, and setup gives it to no other engine. Nothing checks it
// with its company.
const home = process.env.HOME;

// Only an engine with one method has a page about a state like this.
function unsafeKey(path, id) {
  stop(t("keyUnsafe", path) + (id ? "\n" + t("fix", id) : ""));
}

// Report what an interrupted save left. Removing it is up to the user.
function reportLeftovers(id) {
  for (const path of leftovers(home, id)) say(t("keyLeftover", path));
}

// Read a confirmed key. A rejected key is asked for again, still hidden,
// so that lines pasted after it are never shown. EOF and Ctrl-C stop like a
// question.
async function enterKey(id, replaces) {
  if (id) forgetTyped();
  show(t("keyPage", id, replaces) + "\n");
  const key = question(t("keyPrompt", id)) + " ";
  process.stdout.write(key);
  const result = await readHidden({
    key, confirm: question(t("keyConfirm")) + " ",
    invalid: t("keyInvalid"), retry: t("keyRetryHidden"),
  });
  say("");
  if (result.status === "line") return result.bytes;
  if (result.status === "stop") stop(t("keyNotSaved"));
  return interrupted();
}

function publishKey(bytes, id) {
  try {
    publish(home, bytes, id);
  } catch (error) {
    if (error instanceof UnsafeKeyFile) unsafeKey(error.message, id);
    stop(t("keySaveFailed", id));
  } finally {
    bytes.fill(0);
  }
}

// Clear the key-mode record and fields, publish the file, then configure.
// The record that completes key mode is written last, by the caller.
function saveKey(bytes) {
  update("key-clear");
  publishKey(bytes);
  update("key-set");
}

// Whether the user keeps the saved key. Otherwise a new one replaces it, or
// setup stops, after `removal` if the user wants the key removed.
async function keepKey(id, removal) {
  // A key pasted too early must not become the answer, which is shown.
  if (id !== "antigravity") forgetTyped();
  say(t("keySaved", id));
  if (await confirm(t("keyKeep"), true)) return true;
  if (!await confirm(t("keyReplace"), true)) {
    if (await confirm(t("keyRemove"), false)) {
      await removal();
      stop(t("keyRemoved", id));
    }
    stop(t("keyUnchanged"));
  }
  say("");
  return false;
}

async function antigravityKey() {
  reportLeftovers();
  const path = keyPath(home);
  const found = inspect(path);
  if (found === "unsafe") unsafeKey(path);
  if (found === "file" &&
      await keepKey("antigravity", () => update("key-remove"))) {
    update("key-set");
    return;
  }
  saveKey(await enterKey());
}

// Setup keeps one method of Codex, Grok and Muse, a sign-in or an API key
// (issues #1870 to #1872). To change it, setup removes what is saved after a
// yes and starts from nothing saved. Grok's program has no place for a key, so
// that file is kaoiro's own, and both can be there.
const savedFile = {
  codex: join(home, ".codex/auth.json"),
  grok: keyPath(home, "grok"),
  muse: join(home, ".config/muse/auth.json"),
};

// The state whose line is in the answer. Two of them are no answer. Other
// lines do not matter, because the entry and the programs add their own.
function named(stderr, states) {
  const lines = String(stderr).split("\n");
  const found = Object.keys(states).filter(name => lines.some(states[name]));
  return found.length === 1 ? found[0] : "unknown";
}

// What is saved, from the answers of the pinned versions: "none", "account",
// "expired" for an account that must sign in again, "key", "broken" for a key
// that cannot be used, or "both". Anything else is "unknown".
const saved = {
  codex({ status, stderr }) {
    const found = named(stderr, {
      none: line => line === "Not logged in",
      account: line => line === "Logged in using ChatGPT",
      key: line => line.startsWith("API key configured - "),
    });
    if (status !== (found === "none" ? 1 : 0)) return "unknown";
    // Codex also says this when its settings forbid the method that is saved.
    return found === "none" && inspect(savedFile.codex) !== "absent"
      ? "unknown" : found;
  },
  // `whoami` knows the sign-in alone, which Grok prefers to a key.
  grok(child) {
    const account = answerJson(child)?.isAuthenticated;
    if (typeof account !== "boolean") return "unknown";
    if (inspect(savedFile.grok) === "absent") {
      return account ? "account" : "none";
    }
    return account ? "both" : usable(savedFile.grok) ? "key" : "broken";
  },
  // Without a network, a sign-in answers "(transient)", which is unknown.
  muse(child) {
    if (child.status === 0) return museAnswer(answerJson(child));
    const refused = "muse usage: usage refresh failed ";
    return child.status !== 1 ? "unknown" : named(child.stderr, {
      none: line => line.startsWith("muse usage: not logged in: "),
      expired: line => line === refused + "(terminal)" ||
        line === refused + "(credential_rejected)",
    });
  },
};

// An API key also passes `muse usage`, and then reports the reason "api_key"
// (issue #1778). An account reports an allowance, or none for one of these
// reasons.
const museAccount = ["no_allowance", "server_sent_no_usage"];
function museAnswer(usage) {
  if (usage?.schemaVersion !== 1) return "unknown";
  const { allowance, reason } = usage;
  if (allowance === null) {
    return reason === "api_key" ? "key"
      : museAccount.includes(reason) ? "account" : "unknown";
  }
  return reason === null && typeof allowance === "object" &&
    !Array.isArray(allowance) ? "account" : "unknown";
}

const statusArgs = {
  codex: ["login", "status"], grok: ["whoami", "--format", "json"],
  muse: ["usage", "--json"],
};

// Whether the program succeeded. Of a failure only the status is shown.
function succeeded(id, [command], status) {
  if (status === 0) return true;
  console.error(`standalone-runner: ${id} ${command} ended with ${status}`);
  return false;
}

// The program would follow a link and write to its target, so a file that is
// not a private one stops setup before the program runs.
function look({ id }) {
  if (inspect(savedFile[id]) === "unsafe") unsafeKey(savedFile[id], id);
  const child = quiet(id, ...statusArgs[id]);
  const found = saved[id](child);
  if (found === "unknown") succeeded(id, statusArgs[id], child.status);
  return found;
}

const unsure = ({ id }) => stop(t("unsure", id));

// Run the program's command that saves or removes, without showing its output:
// it can name the account or a part of the key.
async function silent(id, args, input = "") {
  return succeeded(id, args,
    await official([id, ...args], { input, stdio: "pipe" }));
}

// Remove what is saved. Setup goes on only when nothing is left.
async function clear(engine, now) {
  const own = engine.id === "grok";
  if ((!own || ["account", "both"].includes(now)) &&
      !await silent(engine.id, ["logout"])) unsure(engine);
  try {
    if (own) remove(home, "grok");
  } catch {
    unsure(engine);
  }
  if (look(engine) !== "none") unsure(engine);
}

// The programs can take seconds before the prompt for a key and after it. A
// key pasted meanwhile must not show, so only the questions show what is
// typed. The terminal still turns a Ctrl-C into a signal, which raw mode would
// not. Node restores the terminal when setup ends early.
const echo = on => run([0], "stty", [on ? "echo" : "-echo"]);

const saveArgs = {
  codex: ["login", "--with-api-key"],
  muse: ["auth", "set", "--api-key-stdin"],
};

async function useKey(engine, now) {
  const { id } = engine;
  if (now === "none" || !await keepKey(id, () => clear(engine, now))) {
    const bytes = await enterKey(id, now !== "none");
    if (id === "grok") {
      publishKey(bytes, id);
    } else {
      const done = await silent(id, saveArgs[id], bytes);
      bytes.fill(0);
      if (!done) stop(t("keySaveFailed", id));
    }
  }
  if (look(engine) !== "key") unsure(engine);
}

// What a sign-in goes on from. After one, any other state stops setup.
const signInStates = { none: "out", account: "in", expired: "expired" };

async function oneMethod(engine, answers, login) {
  const byKey = keyed(engine, answers);
  if (engine.id === "grok") reportLeftovers("grok");
  let now = look(engine);
  if (now === "unknown") unsure(engine);
  if (now !== "none" &&
      (now === "both" || ["key", "broken"].includes(now) !== byKey)) {
    show(t("change", engine.id, now, byKey) + "\n");
    if (!await confirm(t("changeQuestion"), false)) stop(t("stopped"));
    await clear(engine, now);
    say("");
    now = "none";
  }
  if (byKey) return useKey(engine, now);
  await signIn(engine, {
    status: () => signInStates[look(engine)] ?? unsure(engine), login,
    now: signInStates[now], hint: "\n" + t("fix", engine.id),
    // Codex removes the saved sign-in as soon as a new one starts. The others
    // replace it when the new one is done.
    async again() {
      if (engine.id !== "codex") return t("signInReplaces") + "\n\n";
      show(t("codexAgain") + "\n");
      if (!await confirm(t("codexAgainQuestion"), false)) stop(t("stopped"));
      say("");
      return "";
    },
  });
}

// What the saved key is for now: "key", "setup", "account" or "none".
function keyUse() {
  requireLock();
  const child = spawnSync(process.execPath, [state, "key-use"],
    { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  const use = child.stdout?.trim();
  if (child.status !== 0 ||
      !["key", "setup", "account", "none"].includes(use)) {
    process.exit(1);
  }
  return use;
}

// Replace or remove the saved key without the rest of setup. Every other
// record and setting stays as it is. Unless the start uses the key, only the
// key file changes. With "setup" a new key changes only the file too, so the
// next start still asks for setup.
async function keyOperation() {
  const use = keyUse();
  reportLeftovers();
  const path = keyPath(home);
  const found = inspect(path);
  if (found === "unsafe") unsafeKey(path);
  if (found === "absent") stop(t("keyNone"));
  say(t("keySaved"));
  if (await confirm(t("keyReplace"), false)) {
    // In setup the heading has the number of the step.
    open(t("keyHeading"));
    const bytes = await enterKey();
    if (use === "key") {
      saveKey(bytes);
      update("key-done");
      say("\n" + t("keyReplaced"));
    } else {
      publishKey(bytes);
      say("\n" + t(use === "account" ? "keyReplacedAccount"
        : use === "setup" ? "keyReplaced" : "keyReplacedUnused"));
    }
  } else if (await confirm(t("keyRemove"), false)) {
    if (use === "key" || use === "setup") {
      update("key-remove");
      say("\n" + t("keyRemoved"));
    } else {
      try {
        remove(home);
      } catch (error) {
        if (error instanceof UnsafeKeyFile) unsafeKey(error.message);
        throw error;
      }
      say("\n" + t(use === "account" ? "keyRemovedAccount"
        : "keyRemovedUnused"));
    }
  } else {
    say("\n" + t("keyKept"));
  }
  process.exit(0);
}

// The numbered questions that follow a yes. The method of Antigravity is not
// in `choices`, because its record must also match the configuration.
const numbered = engine => [
  ...choices.filter(choice => choice.engine === engine.id),
  ...(engine.id === "antigravity" ? [{ text: "antigravityMethod",
    words: Object.keys(antigravityMethods) }] : []),
];

// Show each engine's page and ask whether to use it. The answers live only in
// the returned list, so going back forgets them.
async function chooseEngines(offered) {
  const chosen = [];
  for (const engine of offered) {
    // The page asks for trust in the folder that the launcher passed.
    if (engine.trust && !sharedFolder()) {
      say("\n" + t("trustUnavailable", engine.name));
      continue;
    }
    open(t("engineHeading", engine.name, engine.maker));
    show(t(engine.text + "Page") + "\n");
    const use = await confirm(t("engineQuestion", engine.name), false);
    say(t(use ? "engineUsed" : "engineSkipped", engine.name));
    if (!use) continue;
    const answers = {};
    for (const { text, words, accountOnly } of numbered(engine)) {
      if (accountOnly && keyed(engine, answers)) {
        answers[text] = words[0];
        continue;
      }
      show("\n" + t(text) + "\n");
      answers[text] = words[await choose(words.length) - 1];
    }
    chosen.push({ engine, answers });
  }
  return chosen;
}

// Whether the user chose an API key for the engine.
const keyed = ({ text }, answers) =>
  ["key", "gemini-api-key"].includes(answers[text + "Method"]);

// How the last check names each choice.
const summary = {
  "claude-code": ({ claudeMethod }) => t(
    claudeMethod === "console" ? "claudeConsole" : "claudePlan"),
  codex: ({ codexMethod }) => t(
    codexMethod === "key" ? "codexKey" : "codexUse"),
  antigravity: ({ antigravityMethod }) => t(
    antigravityMethod === "gemini-api-key" ? "antigravityKey"
      : "antigravityAccount"),
  grok: ({ grokMethod }) => t(grokMethod === "key" ? "grokKey" : "grokUse"),
  muse: ({ museMethod, museTraining, museJudge }) => (museMethod === "key"
    ? [t("museKey"), t("museJudgeUse", museJudge === "enabled")]
    : [t("museAccount"), t("museUse",
      museTraining === "on", museJudge === "enabled")])
    .join("\n" + " ".repeat(16)),
};

// Repeat the choice until at least one engine is chosen and the user goes on
// with it. Nothing about the choice is saved before that (issue #1868).
async function decide(steps, offered) {
  for (;;) {
    open(steps.label("engines") + " " + t("enginesHeading"));
    show(t("enginesPage"));
    for (const { name, unavailable } of engines) {
      if (unavailable) say(`\n${name}: ${t("engineUnavailable")}`);
    }
    const chosen = await chooseEngines(offered);
    if (!chosen.length) {
      say("\n" + t("noEngineYet"));
      continue;
    }
    open(steps.label("review") + " " + t("reviewHeading"));
    say(t("reviewIntro") + "\n");
    for (const { id, name } of offered) {
      const found = chosen.find(({ engine }) => engine.id === id);
      say("  " + name.padEnd(14) +
        (found ? summary[id](found.answers) : t("notUsed")));
    }
    show("\n" + t("reviewPage") + "\n");
    if (await confirm(t("reviewQuestion"), true)) return chosen;
    say("\n" + t("reviewBack"));
  }
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("standalone-runner: setup needs an interactive terminal");
  process.exit(1);
}
process.on("SIGINT", interrupted);
if (process.argv[2] === "antigravity-key") await keyOperation();
update("begin");

const offered = engines.filter(engine => !engine.unavailable);
const steps = createSteps(stepsDone(), offered);

open(steps.label("notice") + " " + t("noticeHeading"));
show(t("noticePage"));
if (!await confirm(t("noticeQuestion"), false)) stop(t("consentDeclined"));

const chosen = await decide(steps, offered);
const ids = chosen.map(({ engine }) => engine.id);
update("select", ...ids);
steps.keep(ids);
say("\n" + t("downloadStarted"));
while (run([0, 1], entry, ["acquire"]) !== 0) {
  say("\n" + t("downloadFailed"));
  if (!await confirm(t("retry"), true)) stop(t("stopped"));
}

// The heading and number come from here, so every path of an engine's step
// shows them once, including a saved key that is kept.
for (const { engine, answers } of chosen) {
  const byKey = keyed(engine, answers);
  const unseen = byKey && engine.id !== "antigravity";
  if (unseen) echo(false);
  open(steps.label("signin:" + engine.id) + " " +
    (byKey ? t("keyHeading", engine.id)
      : t("signInHeading", engine.name)));
  await signIns[engine.id](engine, answers);
  if (unseen) {
    forgetTyped();
    echo(true);
  }
}

// The names of what each yes and each answer stands for, in one replacement.
update("manual", ...chosen.flatMap(({ engine, answers }) => [
  ...(engine.trust ? [engine.id] : []),
  ...(engine.judge ? [engine.judge] : []),
  ...choices.filter(choice => choice.engine === engine.id)
    .map(choice => choiceLine(choice, answers[choice.text])),
  ...(engine.id === "antigravity"
    ? [antigravityMethods[answers.antigravityMethod]] : []),
]));

open(steps.label("done") + " " + t("doneHeading"));
show(t("donePage", chosen.map(({ engine }) => engine.name)
  .join(t("separator")), chosen.length > 3));
