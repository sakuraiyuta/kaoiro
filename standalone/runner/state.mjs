import { randomUUID } from "node:crypto";
import {
  linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync,
  rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  inspect, keyPath, keyRecord, remove, usable as usableKey,
} from "./apikey.mjs";
import {
  antigravityMethods, choiceLine, choices, engines, keyRecorded, recorded,
  sharedFolder,
} from "./engines.mjs";

const [command, ...args] = process.argv.slice(2);
const home = process.env.HOME;
const envPath = join(home, "runner.env");
const configPath = join(home, "runner.config.json");
const choice = join(home, "claude-choice");
const warning = "standalone-runner: You manage Claude Code yourself. " +
  "kaoiro does not check sign-in, billing or destination. A key or address " +
  "in the shared folder's Claude settings can override your sign-in.";

// The launcher repeats setup on 78. Repeating cannot repair these files.
const damaged = command === "check" ? 1 : 78;

function refuse(reason, status = 78) {
  console.error("standalone-runner:", reason);
  process.exit(status);
}

function owned(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.uid !== process.getuid() ||
      (directory ? !stat.isDirectory() : !stat.isFile()) ||
      (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)) {
    refuse("check owner, type and private permissions of " + path, damaged);
  }
  return true;
}

// Publish only a complete file. Never replace a previously paired identity.
function create(path, data) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, path);
  } finally {
    unlinkSync(temp);
  }
}

function readConfig() {
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    refuse("cannot read runner.config.json", damaged);
  }
}

// One line for each engine that the user accepted in the wizard.
const records = ids => engines.filter(engine => ids.includes(engine.id))
  .map(engine => engine.record);

// Trust holds only for the exact folder path string that setup recorded.
// A missing or different path, or an older record, needs setup again.
const trusting = ids => engines.filter(e => e.trust && ids.includes(e.id));
const trustLine = (engine, path) => engine.record + "-trust=" + path;

function readAnswers() {
  const stat = lstatSync(choice, { throwIfNoEntry: false });
  if (!stat) {
    refuse("setup is incomplete. Start kaoiro again.");
  }
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600) {
    refuse("cannot use the setup answers. Repeat setup.");
  }
  return readFileSync(choice, "utf8").split("\n");
}

function trusted(usable, answers) {
  const path = sharedFolder();
  return trusting(usable).every(engine =>
    path !== undefined && answers.includes(trustLine(engine, path)));
}

// The fixed line of a setting that the user chose, never a value from them.
const judging = ids => engines.filter(e => e.judge && ids.includes(e.id));

// The numbered questions of the engines in use.
const asked = ids => choices.filter(choice => ids.includes(choice.engine));

// Never use, replace or remove a key file that is not a private file.
function refuseUnsafeKey(path) {
  if (inspect(path) === "unsafe") {
    refuse("check owner, type and private permissions of " + path, damaged);
  }
}

// Antigravity needs one of its two methods (issues #1781 and #1803). The
// generic record only selects the engine.
const keyMode = config => config.antigravity?.auth === "gemini-api-key";

// Key mode needs the fixed path and a usable key file. The account needs a
// configuration that names no key file. A saved sign-in is not checked.
function methodReady(config) {
  if (keyMode(config)) {
    const path = keyPath(home);
    refuseUnsafeKey(path);
    return config.antigravity.api_key_file === path && usableKey(path);
  }
  return config.antigravity?.auth === "personal-sign-in" &&
    !Object.hasOwn(config.antigravity, "api_key_file");
}

// Whether the lines hold the record of the configured method and not that of
// the other one.
function methodRecorded(config, lines) {
  const found = Object.values(antigravityMethods)
    .filter(record => lines.includes(record));
  return found.length === 1 &&
    found[0] === antigravityMethods[config.antigravity?.auth];
}

function checkChoice(config, usable) {
  // An answer for an engine that is no longer selected does no harm.
  const answers = readAnswers();
  if (!records(usable).every(record => answers.includes(record))) {
    refuse("the setup answers do not cover every engine. Repeat setup.");
  }
  if (!trusted(usable, answers)) {
    refuse("the shared folder is not the one trusted in setup. " +
      "Repeat setup.");
  }
  if (!judging(usable).every(engine => answers.includes(engine.judge)) ||
      !asked(usable).every(choice => recorded(choice, answers))) {
    refuse("the setup answers lack a setting you chose. Repeat setup.");
  }
  if (usable.includes("antigravity") &&
      !(methodReady(config) && methodRecorded(config, answers))) {
    refuse(keyMode(config)
      ? "the Gemini API key for Antigravity is not set up. Repeat setup."
      : "how to sign in to Antigravity is not set up. Repeat setup.");
  }
  if (usable.includes("grok") && keyRecorded("grok", answers)) {
    const path = keyPath(home, "grok");
    refuseUnsafeKey(path);
    if (!usableKey(path)) {
      refuse("the xAI API key for Grok is not set up. Repeat setup.");
    }
  }
  if (usable.includes("claude-code")) console.error(warning);
}

const offered = engines.filter(engine => !engine.unavailable);

function readSelection() {
  const config = readConfig();
  if (!Array.isArray(config?.capabilities)) {
    refuse("set capabilities in runner.config.json", damaged);
  }
  // Older configurations can still use the legacy name.
  const requested = new Set(config.capabilities.map(
    value => value === "claude" ? "claude-code" : value));
  const usable = offered.map(engine => engine.id)
    .filter(id => requested.has(id));
  return { config, requested, usable };
}

function requireUsable(usable) {
  if (!usable.length) {
    refuse("no available engine is selected. Start kaoiro again and " +
      "choose one in setup.");
  }
}

function prepareEngines() {
  const { config, requested, usable } = readSelection();
  for (const { id, name, unavailable } of engines) {
    if (unavailable && requested.has(id)) {
      console.error(`standalone-runner: ${name} is ${unavailable}. ` +
        "Your engine selection was kept.");
    }
  }
  if (config.capabilities.includes("claude")) {
    console.error('standalone-runner: use "claude-code" for "claude"');
  }
  if ([...requested].some(id => !engines.some(engine => engine.id === id))) {
    console.error("standalone-runner: other engines are not supported in " +
      "this version of the trial. Your engine selection was kept.");
  }
  requireUsable(usable);
  config.capabilities = usable;
  if (usable.includes("codex")) {
    // This only tells the runner which models to list. At a start, the
    // recorded method decides. The other commands also run during setup, which
    // has no record yet, and a start without one ends at `check`.
    config.codex ??= {};
    config.codex.auth_mode ??= "chatgpt";
    if (command === "run" && lstatSync(choice, { throwIfNoEntry: false })) {
      config.codex.auth_mode = keyRecorded("codex", readAnswers())
        ? "apikey" : "chatgpt";
    }
  }
  replace(join(home, "runner.effective.json"), JSON.stringify(config) + "\n");
}

// Change only the offered engines. Keep requests for the others.
function selectEngines(ids) {
  const { config, requested } = readSelection();
  if (!ids.length || !ids.every(id => offered.some(e => e.id === id))) {
    refuse("expected available engines");
  }
  const kept = [...requested].filter(id => !offered.some(e => e.id === id));
  config.capabilities = [...new Set(ids), ...kept];
  replace(configPath, JSON.stringify(config, null, 2) + "\n");
}

function clearChoice() {
  if (lstatSync(choice, { throwIfNoEntry: false })?.isDirectory()) {
    refuse("expected a file at " + choice + " but found a directory. " +
      "Nothing was removed. Check it before you repeat setup.", 1);
  }
  rmSync(choice, { force: true });
}

// Remove only the key-mode record and the two key-mode fields. Every other
// record, selection and setting stays.
function clearKey() {
  const config = readConfig();
  if (config.antigravity && typeof config.antigravity === "object") {
    delete config.antigravity.auth;
    delete config.antigravity.api_key_file;
    if (!Object.keys(config.antigravity).length) delete config.antigravity;
    replace(configPath, JSON.stringify(config, null, 2) + "\n");
  }
  if (lstatSync(choice, { throwIfNoEntry: false })) {
    const lines = readAnswers().filter(line => line && line !== keyRecord);
    replace(choice, lines.map(line => line + "\n").join(""));
  }
}

function requireKey() {
  const path = keyPath(home);
  refuseUnsafeKey(path);
  if (!usableKey(path)) refuse("the saved Gemini API key cannot be used");
  return path;
}

// Never write through a stale link to the requested configuration.
function replace(path, data) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

if (!owned(home, true)) {
  if (command === "check") refuse("setup has not started");
  mkdirSync(home, { mode: 0o700 });
}
const env = owned(envPath) ? readFileSync(envPath, "utf8") : undefined;
const configured = owned(configPath);

// The unchanged deploy scripts source this file as shell input.
if (env !== undefined && !/^KAOIRO_RUNNER_TOKEN=[0-9a-f]{64}\n$/.test(env)) {
  refuse("invalid runner.env", damaged);
}

if (command === "provision") {
  const input = readFileSync(0, "utf8");
  const pair = /^(trial-[0-9a-f]{16})\n([0-9a-f]{64})\n$/.exec(input);
  if (!pair) refuse("expected a host ID and runner token on separate lines");
  const [, host, token] = pair;
  const assignment = "KAOIRO_RUNNER_TOKEN=" + token + "\n";
  if (env !== undefined && env !== assignment) refuse("runner token mismatch");
  if (configured && readConfig()?.host_id !== host) refuse("host ID mismatch");

  const capabilities = args.length ? args : ["claude-code"];
  if (!capabilities.every(e => e === "claude-code" || e === "codex")) {
    refuse("expected claude-code or codex");
  }
  if (env === undefined) create(envPath, assignment);
  if (!configured) {
    const config = {
      host_id: host,
      server_url: "ws://server:4000/runner",
      cwd_allowlist: ["/workspace"],
      capabilities,
    };
    create(configPath, JSON.stringify(config, null, 2) + "\n");
  }
} else if (!configured || env === undefined) {
  refuse("configuration missing, run provision first");
} else if (command === "check") {
  const { config, usable } = readSelection();
  requireUsable(usable);
  checkChoice(config, usable);
} else if (command === "begin") {
  clearChoice();
} else if (command === "key-clear") {
  clearKey();
} else if (command === "key-remove") {
  // Check the file first, so an unexpected one changes nothing.
  const path = keyPath(home);
  refuseUnsafeKey(path);
  clearKey();
  remove(home);
} else if (command === "key-use") {
  // Tells the key operation whether the start uses the saved key: "key",
  // "account", or "none" also when Antigravity is not selected. It is "setup"
  // when the key is configured but its line is missing or has an earlier name:
  // only setup, which asks the question, may write the line then.
  const { config, usable } = readSelection();
  const auth = usable.includes("antigravity") && config.antigravity?.auth;
  const answered = () => lstatSync(choice, { throwIfNoEntry: false }) &&
    methodRecorded(config, readAnswers());
  process.stdout.write(auth === "gemini-api-key"
    ? (answered() ? "key\n" : "setup\n")
    : auth === "personal-sign-in" ? "account\n" : "none\n");
} else if (command === "account-set") {
  // After the sign-in. The saved key file stays, but nothing names it.
  const config = readConfig();
  const antigravity = { ...(config.antigravity && typeof config.antigravity ===
    "object" && !Array.isArray(config.antigravity) ? config.antigravity : {}),
    auth: "personal-sign-in" };
  delete antigravity.api_key_file;
  config.antigravity = antigravity;
  replace(configPath, JSON.stringify(config, null, 2) + "\n");
} else if (command === "key-set") {
  // After the file is in place. Other settings are kept unchanged.
  const path = requireKey();
  const config = readConfig();
  const antigravity = config.antigravity && typeof config.antigravity ===
    "object" && !Array.isArray(config.antigravity) ? config.antigravity : {};
  config.antigravity = { ...antigravity, auth: "gemini-api-key",
    api_key_file: path };
  replace(configPath, JSON.stringify(config, null, 2) + "\n");
} else if (command === "key-done") {
  // The last step of a key change: the record that completes key mode again.
  // Setup itself records the method in "manual".
  const config = readConfig();
  const path = requireKey();
  if (!keyMode(config) || config.antigravity.api_key_file !== path) {
    refuse("the Gemini API key for Antigravity is not configured");
  }
  const lines = readAnswers().filter(line => line && line !== keyRecord);
  replace(choice, [...lines, keyRecord].map(line => line + "\n").join(""));
} else if (command === "select") {
  selectEngines(args);
} else if (command === "acquired") {
  // Only setup acquires these. The runner just finds their directory.
  const { usable } = readSelection();
  for (const { id, acquire } of engines) {
    if (acquire && usable.includes(id)) process.stdout.write(id + "\n");
  }
} else if (command === "missing" || command === "fetching") {
  // The `acquired` engines that have no directory in the store yet. It writes
  // nothing. The name is the one the runtime looks for: runner/src/engines.ts
  // `acquiredEngineExecutable`. Any entry counts, whatever it is or holds, so
  // an empty, old or broken one is never fetched over.
  // `fetching` adds the two engines of the common installer, for the notice of
  // a start only. That installer decides by itself what it fetches.
  const { usable } = readSelection();
  const wanted = engines.filter(e => usable.includes(e.id) &&
    (e.acquire || command === "fetching"));
  let names = [];
  try {
    if (wanted.length) names = readdirSync(args[0]);
  } catch (error) {
    if (error.code !== "ENOENT") {
      refuse("cannot read the engine store: " + error.code, 1);
    }
  }
  const suffix = "-linux-" + process.arch;
  for (const { id, stored } of wanted) {
    const prefix = id + "-";
    if (!names.some(name => stored ? name.startsWith(stored + suffix + "@") :
        name.startsWith(prefix) && name.endsWith(suffix) &&
        name.length >= prefix.length + suffix.length)) {
      process.stdout.write(id + "\n");
    }
  }
} else if (command === "trusted") {
  // Tells the start whether to turn on workspace trust. It writes nothing.
  const { usable } = readSelection();
  const answers = trusting(usable).length ? readAnswers() : [];
  process.exit(answers.length && trusted(usable, answers) ? 0 : 1);
} else if (command === "judged") {
  // Tells the start whether the user chose the named engine's setting. It
  // writes nothing. The start asks only after `check` passed.
  const { usable } = readSelection();
  const engine = judging(usable).find(e => e.id === args[0]);
  process.exit(args.length === 1 && engine &&
    readAnswers().includes(engine.judge) ? 0 : 1);
} else if (command === "answer") {
  // Prints the recorded answer to one numbered question. It writes nothing.
  // Success always comes with one of the question's words or "unselected", so
  // that the start cannot take a failure or an unusable record for an answer.
  const choice = choices.find(({ name }) => name === args[0]);
  if (args.length !== 1 || !choice) refuse("expected the name of a question");
  const { usable } = readSelection();
  const lines = usable.includes(choice.engine) ? readAnswers() : undefined;
  let answer = lines ? recorded(choice, lines) : "unselected";
  if (!answer) {
    refuse("the setup answers lack a setting you chose. Repeat setup.");
  }
  // Whatever the line says, the first answer holds with an API key.
  if (lines && choice.accountOnly && keyRecorded(choice.engine, lines)) {
    answer = choice.words[0];
  }
  process.stdout.write(answer + "\n");
} else if (command === "manual") {
  // The wizard names each engine whose trust the user accepted, the line of
  // each setting the user chose, the line of the answer to each numbered
  // question and, with Antigravity, the line of its configured method. Every
  // line is written in this one replacement.
  const { config, usable } = readSelection();
  requireUsable(usable);
  const path = sharedFolder();
  const granted = trusting(usable).filter(engine => args.includes(engine.id));
  const chosen = judging(usable).filter(engine => args.includes(engine.judge));
  const answered = asked(usable).map(choice => {
    const word = recorded(choice, args);
    if (!word) refuse("expected one answer to " + choice.name);
    return choiceLine(choice, word);
  });
  const method = args.filter(arg => usable.includes("antigravity") &&
    Object.values(antigravityMethods).includes(arg));
  if (usable.includes("antigravity") && !(method.length === 1 &&
      methodReady(config) && methodRecorded(config, method))) {
    refuse("expected the method that Antigravity is configured for");
  }
  if (args.length !== granted.length + chosen.length + answered.length +
      method.length ||
      (granted.length && !path)) {
    refuse("expected trust for a selected engine and the shared folder, " +
      "or the line of a selected engine's setting");
  }
  const lines = [...records(usable),
    ...granted.map(engine => trustLine(engine, path)),
    ...chosen.map(engine => engine.judge), ...answered, ...method];
  replace(choice, lines.map(line => line + "\n").join(""));
} else {
  prepareEngines();
}
