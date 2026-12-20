import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { engines, sharedFolder } from "./engines.mjs";
import { t } from "./i18n.mjs";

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
function run(expected, file, ...args) {
  const child = spawnSync(file, args, { stdio: "inherit" });
  if (child.status === 130 || child.signal === "SIGINT") process.exit(130);
  if (!expected.includes(child.status)) process.exit(1);
  return child.status;
}

const update = (...args) => run([0], process.execPath, state, ...args);

async function signIn(id, name, hint, statusArgs, loginArgs) {
  say("\n" + t("signInHeading", name) + "\n\n" + t("signInBody", name) +
    "\n" + hint + "\n");
  const status = () => run([0, 1], entry, "cli", id, ...statusArgs) === 0;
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

// Not signIn: an exit status alone cannot tell signed out from unknown.
async function accountSignIn(id, name, hint, status, loginArgs) {
  say("\n" + t("signInHeading", name) + "\n\n" + t("signInBody", name) +
    "\n" + hint + "\n");
  for (;;) {
    const current = status();
    if (current === "in") {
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
  }
}

const grok = () => accountSignIn("grok", "Grok", t("grokSignInHint"),
  grokStatus, ["login", "--device-auth"]);
const muse = () => accountSignIn("muse", "Muse", t("museSignInHint"),
  museStatus, ["login"]);

const methods = { manual, codex, grok, muse };

// Trust covers only the folder path that the launcher passed. Without one,
// the engine cannot be used.
async function trust(engine) {
  const folder = sharedFolder();
  if (!folder) {
    say("\n" + t("trustUnavailable", engine.name));
    return false;
  }
  say("\n" + t("trustTerms", engine.name, folder) + "\n");
  return confirm(t("trustQuestion", engine.name), false);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("standalone-runner: setup needs an interactive terminal");
  process.exit(1);
}
update("begin");

say(t("intro", consents.length));
say("\n" + t("preamble"));
for (const [index, { title, text }] of consents.entries()) {
  const header = t("consentHeader", index + 1, consents.length, title);
  say("\n" + header + "\n\n" + text + "\n");
  if (!await confirm(t("consentQuestion"), false)) {
    stop(t("consentDeclined"));
  }
}

say("\n" + t("enginesHeading") + "\n");
for (const { name, unavailable } of engines) {
  const status = unavailable ? t("engineUnavailable") : t("engineAvailable");
  say("  " + name.padEnd(14) + status);
}
say("");
const chosen = [];
for (const engine of engines.filter(e => !e.unavailable)) {
  if (!await confirm(t("useEngine", engine.name), true)) continue;
  if (engine.consent) {
    say("\n" + t(engine.consent + "Terms") + "\n");
    if (!await confirm(t(engine.consent + "Question"), false)) continue;
  }
  // The terms explain the setting. Declining leaves the engine out, with no
  // other setting in its place.
  if (engine.judge &&
      !await confirm(t(engine.id + "JudgeQuestion"), false)) continue;
  if (engine.trust && !await trust(engine)) continue;
  chosen.push(engine);
}
if (!chosen.length) {
  stop(t("noEngine"));
}
update("select", ...chosen.map(engine => engine.id));
const names = chosen.map(engine => engine.name).join(", ");

say("\n" + t("downloading", names));
while (run([0, 1], entry, "acquire") !== 0) {
  say("\n" + t("downloadFailed"));
  if (!await confirm(t("retry"), true)) {
    stop(t("stopped"));
  }
}

for (const engine of chosen) await methods[engine.methods[0]]();
update("manual", ...chosen.filter(engine => engine.trust).map(e => e.id),
  ...chosen.filter(engine => engine.judge).map(e => e.judge));

say("\n" + t("complete", names));
