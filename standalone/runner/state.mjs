import { randomUUID } from "node:crypto";
import {
  linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { engines, sharedFolder } from "./engines.mjs";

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

function checkChoice(usable) {
  // An answer for an engine that is no longer selected does no harm.
  const answers = readAnswers();
  if (!records(usable).every(record => answers.includes(record))) {
    refuse("the setup answers do not cover every engine. Repeat setup.");
  }
  if (!trusted(usable, answers)) {
    refuse("the shared folder is not the one trusted in setup. " +
      "Repeat setup.");
  }
  if (!judging(usable).every(engine => answers.includes(engine.judge))) {
    refuse("the setup answers lack the approval setting you chose. " +
      "Repeat setup.");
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
    // This only tells the runner which models to list. A saved value wins.
    config.codex ??= {};
    config.codex.auth_mode ??= "chatgpt";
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
  const { usable } = readSelection();
  requireUsable(usable);
  checkChoice(usable);
} else if (command === "begin") {
  clearChoice();
} else if (command === "select") {
  selectEngines(args);
} else if (command === "acquired") {
  // Only setup acquires these. The runner just finds their directory.
  const { usable } = readSelection();
  for (const { id, acquire } of engines) {
    if (acquire && usable.includes(id)) process.stdout.write(id + "\n");
  }
} else if (command === "trusted") {
  // Tells the start whether to turn on workspace trust. It writes nothing.
  // Only Muse asks for trust, so after `check` this also means a selected
  // Muse whose setting the user chose.
  const { usable } = readSelection();
  const answers = trusting(usable).length ? readAnswers() : [];
  process.exit(answers.length && trusted(usable, answers) ? 0 : 1);
} else if (command === "manual") {
  // The wizard names each engine whose trust the user accepted and the line
  // of each setting the user chose. Every line is written in this one
  // replacement.
  const { usable } = readSelection();
  requireUsable(usable);
  const path = sharedFolder();
  const granted = trusting(usable).filter(engine => args.includes(engine.id));
  const chosen = judging(usable).filter(engine => args.includes(engine.judge));
  if (args.length !== granted.length + chosen.length ||
      (granted.length && !path)) {
    refuse("expected trust for a selected engine and the shared folder, " +
      "or the line of a selected engine's setting");
  }
  const lines = [...records(usable),
    ...granted.map(engine => trustLine(engine, path)),
    ...chosen.map(engine => engine.judge)];
  replace(choice, lines.map(line => line + "\n").join(""));
} else {
  prepareEngines();
}
