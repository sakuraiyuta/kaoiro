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

// The operator approved this wording. Change it only with a new approval.
const codexTerms = `Codex runs without its own command sandbox here

kaoiro keeps Docker's default protection. In our tests, Codex's command
sandbox did not start under it, so this trial runs Codex without that
sandbox. Commands that Codex runs can read, change or delete files in your
shared folder and in the trial's agent storage, including saved sign-ins
and settings, and can use the network.

kaoiro starts new Codex agents with the approval setting "untrusted". Codex
decides when to ask, and in our tests some actions ran without a request.
kaoiro can show you approval requests for the agent's current turn.
Declining a request shown by kaoiro stops only that request.

If you choose "never" for an agent in the dashboard, kaoiro tells Codex not
to ask, and there is still no sandbox. Your choice stays with that agent
when you restore it.

The guide lists examples of what ran without a request.`;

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
  say(`
Sign in to ${name}

The official ${name} program handles sign-in in this terminal.
kaoiro does not read what it shows or what you type into it.
${hint}
`);
  const status = () => run([0, 1], entry, "cli", id, ...statusArgs) === 0;
  for (;;) {
    if (status()) {
      if (await confirm("Use this sign-in?", true)) return;
    } else if (!await confirm(`Open the ${name} sign-in now?`, true)) {
      stop(`${name} is not signed in, so setup stopped. ` +
        "Start kaoiro again to continue.");
    }
    // Its own status cannot tell whether a sign-in was saved.
    const login = spawnSync(entry, ["cli", id, ...loginArgs],
      { stdio: "inherit" });
    if (login.status === 130 || login.signal === "SIGINT") process.exit(130);
  }
}

// The container has no browser, so the usual sign-in page cannot open.
const codex = () => signIn("codex", "Codex",
  `Open the address it shows in your browser, sign in and enter the code.
Device code login must first be turned on in your ChatGPT security settings,
or in the workspace permissions if an administrator manages your account.`,
  ["login", "status"], ["login", "--device-auth"]);

async function manual() {
  await signIn("claude-code", "Claude Code",
    `If no browser opens, open the address it shows. If it gives you a code,
paste the code here.`,
    ["auth", "status", "--text"], ["auth", "login"]);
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

const methods = { manual, codex };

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
  if (!await confirm(`Use ${engine.name}?`, true)) continue;
  if (engine.id === "codex") {
    say("\n" + codexTerms + "\n");
    if (!await confirm("Use Codex on these terms?", false)) continue;
  }
  chosen.push(engine);
}
if (!chosen.length) {
  stop("No engine selected, so setup stopped. " +
    "Start kaoiro again to choose one.");
}
update("select", ...chosen.map(engine => engine.id));
const names = chosen.map(engine => engine.name).join(", ");

say(`
Getting ${names} from the npm registry.
The first download can take several minutes. Each engine needs 300 to 450 MB
of disk space. An existing copy is reused.`);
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
Setup is complete. Ready to use: ${names}.

Try a first exchange between two agents when the dashboard opens:
  1. Select "+ Launch" ("+ 起動" in Japanese) and start an agent named One.
  2. Start a second agent named Two.
  3. Tell One: "Ask Two what it can see in the folder, then tell me."
  4. Approve the requests that appear.`);
