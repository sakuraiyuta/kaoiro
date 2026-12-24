// English setup wizard text, and the fallback for every other language.
// The wizard's diagnostics on stderr stay English and are not listed here.
import { unavailable } from "../engines.mjs";

// The operator approves the exact bytes of the preamble, both consents and
// each engine's screens (issue #1788). Change them only with a new approval:
// the wizard test compares every screen with its fixture and says which
// bytes are approved.
const develop = "https://github.com/sakuraiyuta/kaoiro/blob/develop/";
const risks = develop + "docs/operations/standalone-trial.md#risks";
const engineDocs = develop + "docs/operations/trial-engines/";

export const en = {
  intro: count => `kaoiro trial setup

Before you start, please read and accept ${count} risks.
Press Ctrl-C at any time to stop. Setup then starts again from here,
and sign-ins you already completed are kept.`,

  // What the total in "(n/N)" means. The launcher prints the same sentence
  // when it numbers the folder question; the intro prints it otherwise.
  stepsNote: "The step total assumes you use every engine; fewer engines " +
    "mean fewer steps.",

  // The same text as this section of SECURITY.md; the wizard test
  // compares the two.
  preamble: `Trying kaoiro on your own machine

In the trial, agents share access to the shared folder and the trial's
stored sign-ins, keys and settings. They can run commands and use the
network. An agent may send information it can read to an external service
when it decides this is needed for its work. kaoiro does not encourage
sending it. Review the choices in setup and use accounts and information
that you are willing to use in this environment.`,

  consentSharedTitle: "Agents share access in this trial",
  consentSharedText: `Agents run as the same user and can read and change the shared folder,
trial sign-ins, keys, settings and runner files. They can run commands.
If you decline, setup stops.
Details: ${risks}`,
  consentNetworkTitle: "Agents can use your network",
  consentNetworkText: `Agents can reach the internet, other devices on your local network and services
on this computer. An agent may send information it can read to an external
service when it judges this necessary for its work. kaoiro does not encourage
sending it. If you decline, setup stops.
Details: ${risks}`,
  consentQuestion: "Do you accept this?",
  codexTerms: `Codex runs without its command sandbox in this trial.
Codex decides when to ask; some actions may run without asking.
If you decline, Codex is not selected.
Details: ${engineDocs}codex.md`,
  codexQuestion: "Use Codex on these terms?",
  grokTerms: `Grok's own sandbox is not available in this trial. Grok uses its "ask" setting.
Grok decides when to ask; some actions may run without asking. Use follows
your plan's limits and fees. If you decline, Grok is not selected.
Details: ${engineDocs}grok.md`,
  grokQuestion: "Use Grok on these terms?",
  museTerms: `Muse decides when to ask; some actions may run without asking. In our test,
Muse could not run a shell command here, even when allowed. Use follows your
plan's limits and fees. Declining leaves Muse out.
Details: ${engineDocs}muse.md`,
  museQuestion: "Use Muse on these terms?",
  museJudgeTerms: `The provider's automatic judge may allow or refuse without asking you.
What it allows is not known in advance; an approved action cannot be refused.
Even with it off, some reads and writes happen without asking.
You can use Muse either way.
No or Enter leaves the automatic judge on.`,
  museJudgeQuestion: "Turn off the automatic judge?",

  yesNoOnly: "Please answer y or n.",
  chooseNumber: "Enter a number",
  numberOnly: count => `Please enter a number from 1 to ${count}.`,
  interrupted: `Setup was stopped before the end. Finished sign-ins are
kept. Start kaoiro again to continue.`,
  consentDeclined: `You did not accept, so setup stopped. No agent can start.
Start kaoiro again if you change your mind.`,
  enginesHeading: "Engines",
  engineAvailable: "available",
  // The same constant as the runtime filter's diagnostic, never a copy.
  engineUnavailable: unavailable,
  useEngine: name => `Use ${name}?`,
  noEngine: "No engine selected, so setup stopped. " +
    "Start kaoiro again to choose one.",
  downloadHeading: "Download the engines",
  downloading: names => `Getting ${names} from their download sites.
The download can take several minutes. Each engine needs about 0.3 to
1.1 GB of disk space. An existing copy is reused.`,
  antigravityUpdated:
    `Antigravity's program has changed since setup downloaded it.
Antigravity can update itself. It is used as it is.`,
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
  antigravitySignInHint: `Open the address it shows in your browser and follow the steps there.
If it asks for a code, enter it here.
If nothing happens, press Ctrl-C to stop.`,
  // After a login that failed, was cancelled or ended unexpectedly.
  signInFailed: "The sign-in could not be confirmed.",
  signInFailedStop: "The sign-in could not be confirmed, so setup stopped.",
  // Only Muse asks for trust.
  trustTerms: (name, folder) => `${name} will trust this shared folder and load its rules and skills:
  ${folder}
If you decline, ${name} is not selected.
Details: ${engineDocs}muse.md`,
  trustQuestion: name => `Let ${name} trust this folder?`,
  trustUnavailable: name => `kaoiro cannot tell which folder ${name} ` +
    `would trust, so it does not use ${name}.`,
  antigravityAccountQuestion: "Sign in to Antigravity with your own " +
    "Google account?",
  antigravityKeyQuestion: "Use a Gemini API key instead?",
  antigravityAccountTerms: `Sign in to Antigravity with your own Google account.
An individual plan is for its holder only.
Use follows your plan's limits and fees.
Agents in this trial can read the saved sign-in credentials.
If you decline, Antigravity is not selected.
Details: ${engineDocs}antigravity.md`,
  antigravityTerms: `Antigravity uses your Gemini API key; Google may charge its owner.
Setup hides key input. After entering it, type y at the save prompt to save.
Agents in this trial can read the saved key.
If you decline, Antigravity is not selected.
Details: ${engineDocs}antigravity.md`,
  antigravityQuestion: "Use Antigravity on these terms?",
  // Shown after the terms above.
  antigravitySettingTerms: `Antigravity runs in "default" mode with "danger-full-access",
"on-request" approval and network access. It decides when to ask; some
actions may run without asking. Model calls may incur charges.
If you decline, Antigravity is not selected.
Details: ${engineDocs}antigravity.md`,
  antigravityJudgeQuestion: "Run Antigravity in this setting?",
  keyHeading: "Gemini API key for Antigravity",
  keyBody: `Paste or type the key and press Enter. Nothing you type is shown,
not even the confirmation. Then type y and press Enter to save it.
kaoiro saves it in the trial's private storage only.`,
  keyPrompt: "Gemini API key: ",
  keyConfirm: "Type y and press Enter to save this key: ",
  keyInvalid: "This key was not saved. It is whitespace only, contains a " +
    "NUL character or is longer than 4096 bytes, or the next line was not y.",
  keyRetryHidden: "Type y and press Enter to enter the key again, or n " +
    "and press Enter to stop. Nothing you type is shown.",
  keyNotSaved: "No key was saved, so setup stopped. " +
    "Start kaoiro again to continue.",
  keySaved: "A Gemini API key for Antigravity is saved.",
  keyKeep: "Keep using the saved key?",
  keyReplace: "Replace it with a new key?",
  keyRemove: "Remove the saved key?",
  keyRemoved: `The saved key was removed. This does not revoke it at Google
or erase copies, such as backups. Start kaoiro again to set up Antigravity.`,
  // The key operation, when the start does not use the saved key.
  keyRemovedAccount: `The saved key was removed. This does not revoke it at Google
or erase copies, such as backups. Antigravity still signs in with your
Google account.`,
  keyRemovedUnused: `The saved key was removed. This does not revoke it at Google
or erase copies, such as backups.`,
  keyUnchanged: "The saved key was not changed, and setup stopped. " +
    "Start kaoiro again to continue.",
  keyKept: "The saved key was not changed.",
  keyReplaced: "The new key is saved.",
  keyReplacedAccount: `The new key is saved. It is not used, because Antigravity is set to sign in
with your Google account.`,
  keyReplacedUnused: `The new key is saved. It is not used, because Antigravity is not set to use
a key.`,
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

  startHeading: "Starting kaoiro",
  complete: names => `Setup is complete. Ready to use: ${names}.

Try a first exchange between two agents when the dashboard opens:
  1. Select "+ Launch" ("+ 起動" in Japanese) and start an agent named One.
  2. Start a second agent named Two.
  3. Tell One: "Ask Two what it can see in the folder, then tell me."
  4. Approve the requests that appear.`,
};
