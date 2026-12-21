import { spawnSync } from "node:child_process";
import { fstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  inspect, keyPath, leftovers, publish, readHidden, remove, UnsafeKeyFile,
} from "./apikey.mjs";
import {
  antigravityMethods, engines, museJudge, sharedFolder,
} from "./engines.mjs";
import { t } from "./i18n.mjs";
import { createSteps, stepsDone } from "./steps.mjs";

const entry = fileURLToPath(new URL("./standalone-runner", import.meta.url));
const state = fileURLToPath(new URL("./state.mjs", import.meta.url));

const consents = [
  { title: t("consentSharedTitle"), text: t("consentSharedText") },
  { title: t("consentNetworkTitle"), text: t("consentNetworkText") },
];

function say(text) {
  process.stdout.write(text + "\n");
}

function stop(text) {
  say("\n" + text);
  process.exit(78);
}

// Close the interface after each answer so that a child owns the terminal.
async function confirm(question, fallback) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const interrupted = () => {
    say("");
    process.exit(130);
  };
  rl.once("close", interrupted);
  for (;;) {
    const hint = fallback ? " [Y/n] " : " [y/N] ";
    const answer = (await rl.question(question + hint)).trim().toLowerCase();
    if (!["", "y", "yes", "n", "no"].includes(answer)) continue;
    rl.off("close", interrupted);
    rl.close();
    return answer ? answer.startsWith("y") : fallback;
  }
}

// Return only statuses the caller can act on. The child explains the others.
function run(expected, file, args, stdio = "inherit") {
  const child = spawnSync(file, args, { stdio });
  if (child.status === 130 || child.signal === "SIGINT") process.exit(130);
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

async function signIn(id, name, hint, statusArgs, loginArgs) {
  say("\n" + t("signInBody", name) + "\n" + hint + "\n");
  const status = () => run([0, 1], entry, ["cli", id, ...statusArgs]) === 0;
  for (;;) {
    if (status()) {
      if (await confirm(t("useSignIn"), true)) return;
    } else if (!await confirm(t("openSignIn", name), true)) {
      stop(t("notSignedIn", name));
    }
    // Its own status cannot tell whether a sign-in was saved.
    const login = spawnSync(entry, ["cli", id, ...loginArgs],
      { stdio: "inherit" });
    if (login.status === 130 || login.signal === "SIGINT") process.exit(130);
  }
}

// The container has no browser, so the usual sign-in page cannot open.
const codex = () => signIn("codex", "Codex", t("codexSignInHint"),
  ["login", "status"], ["login", "--device-auth"]);

async function manual() {
  await signIn("claude-code", "Claude Code", t("claudeSignInHint"),
    ["auth", "status", "--text"], ["auth", "login"]);
  say("\n" + t("manualTerms") + "\n");
  if (!await confirm(t("manualQuestion"), false)) {
    stop(t("manualDeclined"));
  }
}

// The output can name the account, so it never reaches the terminal, a file
// or a log. Only the JSON of a successful exit is read.
function quietJson(id, ...args) {
  const child = spawnSync(entry, ["cli", id, ...args],
    { stdio: ["ignore", "pipe", "pipe"] });
  if (child.status === 130 || child.signal === "SIGINT") process.exit(130);
  if (child.status !== 0) return undefined;
  try {
    return JSON.parse(String(child.stdout));
  } catch {
    return undefined;
  }
}

// Only a boolean true is a sign-in, and a valid false is signed out.
function grokStatus() {
  const value = quietJson("grok", "whoami", "--format", "json")
    ?.isAuthenticated;
  return value === true ? "in" : value === false ? "out" : "unknown";
}

// An API key also passes `muse usage`, and then reports the reason
// "api_key" (issue #1778). Only an account's answer counts: an allowance, or
// none for one of these reasons. Muse has no answer that means signed out.
const museAccount = ["no_allowance", "server_sent_no_usage"];
function museStatus() {
  const usage = quietJson("muse", "usage", "--json");
  if (usage?.schemaVersion !== 1) return "unknown";
  const { allowance, reason } = usage;
  const quota = typeof allowance === "object" && allowance !== null &&
    !Array.isArray(allowance);
  return (reason === null && quota) ||
    (museAccount.includes(reason) && allowance === null) ? "in" : "unknown";
}

// `login --status` prints the account's e-mail address, so its output goes
// nowhere. Only the exit status is read.
function antigravityStatus() {
  const child = spawnSync(entry, ["cli", "antigravity", "login", "--status"],
    { stdio: "ignore" });
  if (child.status === 130 || child.signal === "SIGINT") process.exit(130);
  return child.status === 0 ? "in" : child.status === 1 ? "out" : "unknown";
}

// Not signIn: an exit status alone cannot tell signed out from unknown.
// With `byExit`, the login's own exit status decides. A failed login can leave
// an earlier sign-in in place, so the status is not asked again after it.
async function accountSignIn(id, name, hint, status, loginArgs,
  byExit = false) {
  say("\n" + t("signInBody", name) + "\n" + hint + "\n");
  for (let failed = false; ;) {
    const current = failed ? "failed" : status();
    if (current === "failed") {
      say(t("signInFailed"));
      if (!await confirm(t("openSignIn", name), true)) {
        stop(t("signInFailedStop"));
      }
    } else if (current === "in") {
      say(t("signedIn", name));
      if (await confirm(t("useSignIn"), true)) return;
    } else {
      const out = current === "out";
      say(t(out ? "signedOut" : "statusUnknown", name));
      if (!await confirm(t("openSignIn", name), true)) {
        stop(t(out ? "notSignedIn" : "signInUnknown", name));
      }
    }
    const login = spawnSync(entry, ["cli", id, ...loginArgs],
      { stdio: "inherit" });
    if (login.status === 130 || login.signal === "SIGINT") process.exit(130);
    if (byExit && login.status === 0) return;
    failed = byExit;
  }
}

const grok = () => accountSignIn("grok", "Grok", t("grokSignInHint"),
  grokStatus, ["login", "--device-auth"]);
const muse = () => accountSignIn("muse", "Muse", t("museSignInHint"),
  museStatus, ["login"]);

// A saved key stays, but the configuration no longer names it.
async function antigravityAccount() {
  await accountSignIn("antigravity", "Antigravity",
    t("antigravitySignInHint"), antigravityStatus,
    ["login", "--no-browser"], true);
  update("account-set");
}

// The Gemini API key for Antigravity (issue #1781). The key never reaches
// argv, the environment, a log or the screen. Nothing checks it with Google.
const home = process.env.HOME;

function unsafeKey(path) {
  stop(t("keyUnsafe", path));
}

// Report what an interrupted save left. Removing it is up to the user.
function reportLeftovers() {
  for (const path of leftovers(home)) say(t("keyLeftover", path));
}

// Read a confirmed key. A rejected key is asked for again, still hidden,
// so that lines pasted after it are never shown. EOF and Ctrl-C stop like a
// question. In setup the step's numbered heading is already on the screen
// (issue #1806); the key operation prints its own, without a number.
async function enterKey(inSetup = false) {
  const heading = inSetup ? "" : "\n" + t("keyHeading") + "\n";
  say(heading + "\n" + t("keyBody"));
  process.stdout.write(t("keyPrompt"));
  const result = await readHidden({
    key: t("keyPrompt"), confirm: t("keyConfirm"),
    invalid: t("keyInvalid"), retry: t("keyRetryHidden"),
  });
  say("");
  if (result.status === "line") return result.bytes;
  if (result.status === "stop") stop(t("keyNotSaved"));
  process.exit(130);
}

function publishKey(bytes) {
  try {
    publish(home, bytes);
  } catch (error) {
    if (error instanceof UnsafeKeyFile) unsafeKey(error.message);
    stop(t("keySaveFailed"));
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

async function antigravity() {
  reportLeftovers();
  const path = keyPath(home);
  const found = inspect(path);
  if (found === "unsafe") unsafeKey(path);
  if (found === "file") {
    say("\n" + t("keySaved"));
    if (await confirm(t("keyKeep"), true)) {
      update("key-set");
      return;
    }
    if (!await confirm(t("keyReplace"), true)) {
      if (await confirm(t("keyRemove"), false)) {
        update("key-remove");
        stop(t("keyRemoved"));
      }
      stop(t("keyUnchanged"));
    }
  }
  saveKey(await enterKey(true));
}

const methods = { manual, codex, grok, muse, antigravity, antigravityAccount };

// What the saved key is for now: "key", "account" or "none".
function keyUse() {
  requireLock();
  const child = spawnSync(process.execPath, [state, "key-use"],
    { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  const use = child.stdout?.trim();
  if (child.status !== 0 || !["key", "account", "none"].includes(use)) {
    process.exit(1);
  }
  return use;
}

// Replace or remove the saved key without the rest of setup. Every other
// record and setting stays as it is. Unless the start uses the key, only the
// key file changes.
async function keyOperation() {
  const use = keyUse();
  reportLeftovers();
  const path = keyPath(home);
  const found = inspect(path);
  if (found === "unsafe") unsafeKey(path);
  if (found === "absent") stop(t("keyNone"));
  say(t("keySaved"));
  if (await confirm(t("keyReplace"), false)) {
    const bytes = await enterKey();
    if (use === "key") {
      saveKey(bytes);
      update("key-done");
      say("\n" + t("keyReplaced"));
    } else {
      publishKey(bytes);
      say("\n" + t(use === "account" ? "keyReplacedAccount"
        : "keyReplacedUnused"));
    }
  } else if (await confirm(t("keyRemove"), false)) {
    if (use === "key") {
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

// Trust covers only the folder path that the launcher passed. Without one,
// the engine cannot be used.
async function trust(engine) {
  const folder = sharedFolder();
  if (!folder) {
    say("\n" + t("trustUnavailable", engine.name));
    return false;
  }
  say("\n" + t("trustTerms", engine.name, folder));
  return confirm(t("trustQuestion", engine.name), false);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("standalone-runner: setup needs an interactive terminal");
  process.exit(1);
}
if (process.argv[2] === "antigravity-key") await keyOperation();
update("begin");

// Each step starts with its number (issue #1806). The launcher numbers its
// folder question and passes the count; without it, numbering starts at 1 and
// the intro says what the total means.
const offered = engines.filter(engine => !engine.unavailable);
const done = stepsDone();
const steps = createSteps(done, offered);

say(t("intro", consents.length) + (done ? "" : "\n" + t("stepsNote")));
say("\n" + t("preamble"));
for (const [index, { title, text }] of consents.entries()) {
  const header = steps.next(index ? "risk-network" : "risk-shared") + " " +
    title;
  say("\n" + header + "\n\n" + text + "\n");
  if (!await confirm(t("consentQuestion"), false)) {
    stop(t("consentDeclined"));
  }
}

say("\n" + steps.next("engines") + " " + t("enginesHeading") + "\n");
for (const { name, unavailable } of engines) {
  const status = unavailable ? t("engineUnavailable") : t("engineAvailable");
  say("  " + name.padEnd(14) + status);
}
say("");
const chosen = [];
let museAnswer;
let antigravityAuth;
for (const engine of offered) {
  if (!await confirm(t("useEngine", engine.name), true)) continue;
  let terms = engine.consent + "Terms";
  if (engine.id === "antigravity") {
    if (await confirm(t("antigravityAccountQuestion"), true)) {
      antigravityAuth = "personal-sign-in";
      terms = "antigravityAccountTerms";
    } else if (await confirm(t("antigravityKeyQuestion"), true)) {
      antigravityAuth = "gemini-api-key";
    } else {
      continue;
    }
  }
  if (engine.consent) {
    say("\n" + t(terms));
    if (!await confirm(t(engine.consent + "Question"), false)) continue;
  }
  // The terms explain the setting. Declining leaves the engine out, with no
  // other setting in its place.
  if (engine.setting) say("\n" + t(engine.id + "SettingTerms"));
  if (engine.judge &&
      !await confirm(t(engine.id + "JudgeQuestion"), false)) continue;
  // Either answer keeps Muse.
  if (engine.id === "muse") {
    say("\n" + t("museJudgeTerms") + "\n");
    museAnswer = await confirm(t("museJudgeQuestion"), false)
      ? museJudge.disabled : museJudge.enabled;
  }
  if (engine.trust && !await trust(engine)) continue;
  chosen.push(engine);
}
if (!chosen.length) {
  stop(t("noEngine"));
}
update("select", ...chosen.map(engine => engine.id));
// Whatever path left an engine out, only the engines chosen keep a sign-in.
steps.keep(chosen.map(engine => engine.id));
const names = chosen.map(engine => engine.name).join(", ");

say("\n" + steps.next("download") + " " + t("downloadHeading") + "\n\n" +
  t("downloading", names));
while (run([0, 1], entry, ["acquire"]) !== 0) {
  say("\n" + t("downloadFailed"));
  if (!await confirm(t("retry"), true)) {
    stop(t("stopped"));
  }
}

// The heading and number come from here, so every path of an engine's step
// shows them once, including a saved key that is kept.
for (const engine of chosen) {
  const byKey = engine.id === "antigravity" &&
    antigravityAuth === "gemini-api-key";
  const byAccount = engine.id === "antigravity" && !byKey;
  const heading = byKey ? t("keyHeading") : t("signInHeading", engine.name);
  say("\n" + steps.next("signin:" + engine.id) + " " + heading);
  await methods[byAccount ? "antigravityAccount" : engine.methods[0]]();
}
update("manual", ...chosen.filter(engine => engine.trust).map(e => e.id),
  ...chosen.filter(engine => engine.judge).map(e => e.judge),
  ...chosen.filter(engine => engine.id === "muse").map(() => museAnswer),
  ...chosen.filter(engine => engine.id === "antigravity")
    .map(() => antigravityMethods[antigravityAuth]));

say("\n" + steps.next("start") + " " + t("startHeading") + "\n\n" +
  t("complete", names));
