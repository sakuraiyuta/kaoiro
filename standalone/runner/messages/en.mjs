// English setup wizard text, and the fallback for every other language.
// The wizard's diagnostics on stderr stay English and are not listed here.
import { unavailable } from "../engines.mjs";

export const en = {
  intro: count => `kaoiro trial setup

Before you start, please read and accept ${count} risks.
Press Ctrl-C at any time to stop. Setup then starts again from here,
and sign-ins you already completed are kept.`,

  // The operator approved the preamble (Q381).
  preamble: `What kaoiro does and does not do

kaoiro keeps its data only on this computer. It sends nothing about you to
its developers, and its only connections off this computer are the
downloads below. To run, the trial downloads its images from GitHub's
container registry and the engines from the npm registry. Like any
download, these show your network address to the registry; they send
nothing else about you.

Claude Code and Codex are programs of their providers, Anthropic and
OpenAI. They talk to their providers on their own, when you sign in and
whenever your agents work. How an engine handles and protects the
information you give it is the responsibility of that engine and its
provider.

kaoiro shows the engines' approval requests in the dashboard. Apart from
that and the trial settings that the following consents describe, such as
running Codex without its command sandbox, kaoiro does not remove or
replace the engines' own features or protections.`,

  // The operator approved the consent texts, the header and the questions.
  // Change them only with a new approval; the wizard test compares the
  // screen with the approved bytes.
  consentHeader: (index, count, title) => `${index} of ${count}: ${title}`,
  consentSharedTitle: "Agents share everything in this trial",
  consentSharedText: `All agents run as the same user and can run commands.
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
  consentNetworkTitle: "Agents can use your network",
  consentNetworkText: `Agents can reach the internet, other devices on your local
network and services running on this computer. kaoiro does not limit this.
An agent could send out anything it can read.`,
  consentQuestion: "Do you accept this?",
  codexTerms: `Codex runs without its own command sandbox here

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

The guide lists examples of what ran without a request.`,
  codexQuestion: "Use Codex on these terms?",

  consentDeclined: `You did not accept, so setup stopped. No agent can start.
Start kaoiro again if you change your mind.`,
  enginesHeading: "Engines",
  engineAvailable: "available",
  // The same constant as the runtime filter's diagnostic, never a copy.
  engineUnavailable: unavailable,
  useEngine: name => `Use ${name}?`,
  noEngine: "No engine selected, so setup stopped. " +
    "Start kaoiro again to choose one.",
  downloading: names => `Getting ${names} from the npm registry.
The first download can take several minutes. Each engine needs 300 to 450 MB
of disk space. An existing copy is reused.`,
  downloadFailed: `The download did not finish. The error above is from the download.
Check your internet connection.`,
  retry: "Try again?",
  stopped: "Setup stopped. Start kaoiro again to continue.",

  signInHeading: name => `Sign in to ${name}`,
  signInBody: name => `The official ${name} program handles sign-in in this terminal.
kaoiro does not read what it shows or what you type into it.`,
  useSignIn: "Use this sign-in?",
  openSignIn: name => `Open the ${name} sign-in now?`,
  notSignedIn: name => `${name} is not signed in, so setup stopped. ` +
    "Start kaoiro again to continue.",
  codexSignInHint: `Open the address it shows in your browser, sign in and enter the code.
Device code login must first be turned on in your ChatGPT security settings,
or in the workspace permissions if an administrator manages your account.`,
  claudeSignInHint: `If no browser opens, open the address it shows. If it gives you a code,
paste the code here.`,
  grokSignInHint: "Open the address it shows in your browser and follow " +
    "the steps there.",
  signedIn: name => `${name} is signed in.`,
  signedOut: name => `${name} is not signed in.`,
  statusUnknown: name => `kaoiro could not tell whether ${name} is signed in.`,
  signInUnknown: name => `kaoiro could not confirm the ${name} sign-in, ` +
    "so setup stopped. Start kaoiro again to continue.",
  museSignInHint: "Open the page it shows in your browser and check that " +
    "the code there matches.",
  // Final wording is approved together with the engine's consent.
  trustTerms: (name, folder) => `${name} trusts your shared folder

kaoiro starts ${name} trusting this folder, and only this folder:
  ${folder}
${name} then loads the rules and skills saved in it and turns on its
tools, including kaoiro's. kaoiro does not check what the folder holds,
now or later. If you choose another folder, setup asks again.

If you decline, kaoiro does not use ${name}.`,
  trustQuestion: name => `Let ${name} trust this folder?`,
  trustUnavailable: name => `kaoiro cannot tell which folder ${name} ` +
    `would trust, so it does not use ${name}.`,
  // A draft for operator approval. Antigravity is not offered until the
  // operator approves this consent (issue #1781).
  antigravityTerms: `Antigravity uses your own Gemini API key here

Setup asks for a Gemini API key and saves it in the trial's private
storage. Google bills the key's owner for what Antigravity uses, within the
limits set for the key. kaoiro does not check the key with Google, so
setup can complete with a key that does not work.

Every agent in this trial can read the saved key. Antigravity also passes
it to the commands, hooks and MCP servers it starts, and their output or
the model can reveal it. Use a key with usage limits that you can revoke.

Antigravity can update itself in the trial's engine storage, so the
version that runs can differ from the one setup downloaded.

Removing the key in setup deletes the saved file only. It does not revoke
the key or erase copies, such as backups.`,
  antigravityQuestion: "Use Antigravity on these terms?",
  keyHeading: "Gemini API key for Antigravity",
  keyBody: `Paste or type the key and press Enter. Nothing is shown as you type.
kaoiro saves it in the trial's private storage only.`,
  keyPrompt: "Gemini API key: ",
  keyInvalid: "This key cannot be used. It is empty, has more than one " +
    "line or is longer than 4096 bytes. It was not saved.",
  keyNotSaved: "No key was saved, so setup stopped. " +
    "Start kaoiro again to continue.",
  keySaved: "A Gemini API key for Antigravity is saved.",
  keyKeep: "Keep using the saved key?",
  keyReplace: "Replace it with a new key?",
  keyRemove: "Remove the saved key?",
  keyRemoved: `The saved key was removed. This does not revoke it at Google
or erase copies, such as backups. Start kaoiro again to set up Antigravity.`,
  keyUnchanged: "The saved key was not changed, and setup stopped. " +
    "Start kaoiro again to continue.",
  keyKept: "The saved key was not changed.",
  keyReplaced: "The new key is saved.",
  keyNone: "No Gemini API key for Antigravity is saved. " +
    "Add one in setup.",
  keySaveFailed: "The key could not be saved. A key saved before is " +
    "unchanged, and setup stopped.",
  keyUnsafe: path => `kaoiro did not use or change this file, because it is
not a private file of this user:
  ${path}
Check or remove it, then start kaoiro again.`,
  keyLeftover: path => `A temporary key file from an interrupted change remains:
  ${path}
Remove it yourself; it may hold a key.`,
  manualTerms: `You manage Claude Code yourself

kaoiro does not check which account is used, who pays or where requests go.
A key or address in the Claude settings inside your shared folder can
override this sign-in. Check those settings first if the folder is not new.`,
  manualQuestion: "Use Claude Code on these terms?",
  manualDeclined: "You did not accept, so setup stopped. Your sign-in is kept.",

  complete: names => `Setup is complete. Ready to use: ${names}.

Try a first exchange between two agents when the dashboard opens:
  1. Select "+ Launch" ("+ 起動" in Japanese) and start an agent named One.
  2. Start a second agent named Two.
  3. Tell One: "Ask Two what it can see in the folder, then tell me."
  4. Approve the requests that appear.`,
};
