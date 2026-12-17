import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { engines } from "./engines.mjs";

const entry = fileURLToPath(new URL("./standalone-runner", import.meta.url));
const state = fileURLToPath(new URL("./state.mjs", import.meta.url));

const consents = [
  {
    title: "Agents share everything in this trial",
    text: `All agents run as the same user and can run commands.
Any agent can read and change:
  - the files in your shared folder, on this computer
  - the sign-ins, keys, settings and conversations of every agent
  - kaoiro's own runner files, including its access token
  - the programs that other agents run

Settings in the shared folder can start commands as soon as an agent opens
it, without asking you. After one bad change, do not rely on later approval
requests to protect you.

A change made by an agent today can also affect a sign-in or key that you
add later. For a clean start, remove this trial and set up a new one with
an empty folder.

More about these risks: https://github.com/sakuraiyuta/kaoiro/blob/` +
      "develop/docs/operations/standalone-trial.md#risks",
  },
  {
    title: "Agents can use your network",
    text: `Agents can reach the internet, other devices on your local
network and services running on this computer. kaoiro does not limit this.
An agent could send out anything it can read.`,
  },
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

async function manual() {
  say(`
Sign in to Claude Code

The official Claude Code program handles sign-in in this terminal.
kaoiro does not read what it shows or what you type into it.
If no browser opens, open the address it shows. If it gives you a code,
paste the code here.
`);
  const status = () =>
    run([0, 1], entry, "cli", "claude-code", "auth", "status", "--text") === 0;
  for (;;) {
    if (status()) {
      if (await confirm("Use this sign-in?", true)) break;
    } else if (!await confirm("Open the Claude Code sign-in now?", true)) {
      stop("Claude Code is not signed in, so setup stopped. " +
        "Start kaoiro again to continue.");
    }
    // Its own status cannot tell whether a sign-in was saved.
    const login = spawnSync(entry, ["cli", "claude-code", "auth", "login"],
      { stdio: "inherit" });
    if (login.status === 130 || login.signal === "SIGINT") process.exit(130);
  }
  say(`
You manage Claude Code yourself

kaoiro does not check which account is used, who pays or where requests go.
A key or address in the Claude settings inside your shared folder can
override this sign-in. Check those settings first if the folder is not new.
`);
  if (!await confirm("Use Claude Code on these terms?", false)) {
    stop("You did not accept, so setup stopped. Your sign-in is kept.");
  }
}

const methods = { manual };

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("standalone-runner: setup needs an interactive terminal");
  process.exit(1);
}
update("begin");

say(`kaoiro trial setup

Before you start, please read and accept ${consents.length} risks.
Press Ctrl-C at any time to stop. Setup then starts again from here,
and sign-ins you already completed are kept.`);
for (const [index, { title, text }] of consents.entries()) {
  say(`\n${index + 1} of ${consents.length}: ${title}\n\n${text}\n`);
  if (!await confirm("Do you accept this?", false)) {
    stop("You did not accept, so setup stopped. No agent can start.\n" +
      "Start kaoiro again if you change your mind.");
  }
}

say("\nEngines\n");
for (const { name, unavailable } of engines) {
  say("  " + name.padEnd(14) + (unavailable ?? "available"));
}
say("");
const chosen = [];
for (const engine of engines.filter(e => !e.unavailable)) {
  if (await confirm(`Use ${engine.name}?`, true)) chosen.push(engine);
}
if (!chosen.length) {
  stop("No engine selected, so setup stopped. " +
    "Start kaoiro again to choose one.");
}
update("select", ...chosen.map(engine => engine.id));

say(`
Getting ${chosen.map(engine => engine.name).join(", ")} from the npm registry.
The first download can take several minutes and needs about 300 MB of disk
space. An existing copy is reused.`);
while (run([0, 1], entry, "engines") !== 0) {
  say(`
The download did not finish. The error above is from the download.
Check your internet connection.`);
  if (!await confirm("Try again?", true)) {
    stop("Setup stopped. Start kaoiro again to continue.");
  }
}

for (const engine of chosen) await methods[engine.methods[0]]();
update("manual");

say(`
Setup is complete. ${chosen.map(engine => engine.name).join(", ")} is ready.

Try a first exchange between two agents when the dashboard opens:
  1. Select "+ Launch" ("+ 起動" in Japanese) and start an agent named One.
  2. Start a second agent named Two.
  3. Tell One: "Ask Two what it can see in the folder, then tell me."
  4. Approve the requests that appear.`);
