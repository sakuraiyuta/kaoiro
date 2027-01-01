// English setup wizard text, and the fallback for every other language.
// The wizard's diagnostics on stderr stay English and are not listed here.
import { unavailable } from "../engines.mjs";

// The operator approves the exact bytes of every page (issue #1868). Change
// them only with a new approval: the wizard test compares the pages with
// their fixtures and binds those to the lines that setup records.
//
// Lines are broken by hand at 60 columns, and an address stands alone on its
// line. The marks {{...}}, "## " and https: are described in screen.mjs.
const guide =
  "https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/";
const risks = `Details:\n${guide}standalone-trial.md#risks`;
const details = id => `Details:\n${guide}trial-engines/${id}.md`;
const docker = name => `  - For technical reasons, the trial uses Docker, not the
    sandbox of ${name}, to limit what ${name} can
    reach. Files outside the shared folder are not passed to
    the trial.`;

// What the texts about an API key name (issues #1781 and #1870 to #1872).
// `account` is the other way to use the engine, where setup keeps only one of
// the two.
const keys = {
  antigravity: { name: "Antigravity", maker: "Google", key: "Gemini API key",
    url: "https://aistudio.google.com/docs/api-key" },
  codex: { name: "Codex", maker: "OpenAI", key: "OpenAI API key",
    account: "a ChatGPT plan", url: "https://platform.openai.com/api-keys" },
  grok: { name: "Grok", maker: "SpaceXSI", key: "xAI API key",
    account: "a Grok account", url: "https://console.x.ai/" },
  muse: { name: "Muse Code", maker: "Meta", key: "Meta API key",
    account: "a Meta account", url: "https://dev.meta.ai/" },
};
const an = (key, a = "a") => (/^[Ox]/.test(key) ? a + "n " : a + " ") + key;
// Whom the provider's terms for the pay-as-you-go choice address (issue #2203).
// The advice is kaoiro's own, so it names kaoiro and is not one of the terms.
const terms = (maker, text, url) => `${maker}'s terms for 2:
${text}
For personal use, kaoiro recommends 1.
For details, see the terms of use page on the official site.
${url}`;
const method = (account, note, key, conditions) => `## Choose how to use it.
  1. ${account}
     (${note})
  2. ${key}
     ({{the owner of the key pays for what you use}})

${conditions}

If you choose 2 and no key is saved, you enter it after the
download.`;
const museJudgeUse = judge => `Automatic judge: ${judge ? "yes" : "no"}`;
const fix = id => "If it happens again, see:\n" +
  `${guide}trial-engines/${id}.md#if-setup-cannot-check-what-is-saved`;

export const en = {
  // Between the names of engines.
  separator: ", ",
  noticeHeading: "Notes for every engine",
  noticePage: `These notes apply whichever engine you use.

## What agents can do
  - Read, change and delete files in the shared folder
  - {{Read and change the sign-ins, keys and settings}} saved
    in the trial, including those of other engines
  - Run commands
  - Connect to the internet, to devices on the same network
    and to services on this computer

## What you should know first
  - Agents may {{go ahead without asking you}}.
  - They may {{send out information}} that they judge necessary
    for their work. kaoiro does not prompt them to do so.
  - The answers of the AI can be wrong.
  - Whether what you send is used to train AI depends on
    your contract and settings with each company.
  - Your own contract and its prices apply to each engine (a
    service or tool of a company you use).

Use only accounts and information that you are willing to
use here.
${risks}

If you do not accept, setup ends here.`,
  noticeQuestion: "Do you accept and continue?",
  consentDeclined: `You did not accept, so setup stopped. No agent can start.
Start kaoiro again if you change your mind.`,

  enginesHeading: "Choose the engines",
  enginesPage: `Choose the engines that you want to use. The table lists the
programs of other companies that run inside the trial.

  Claude Code   Anthropic   A paid Claude plan, or a Console
                            account (pay as you go)
  Codex         OpenAI      A ChatGPT plan that includes the
                            Codex CLI, or an OpenAI API key
                            (pay as you go)
  Antigravity   Google      A personal Google account, or a
                            Gemini API key (pay as you
                            go; free tier not confirmed)
  Grok          SpaceXSI    A Grok account, or an xAI API
                            key (pay as you go)
  Muse Code     Meta        A Meta account and a Muse Code
                            subscription, or a Meta API key
                            (pay as you go)

kaoiro is not affiliated with any of these companies, and
none of them has endorsed it.

Choose only the ones you want. One is enough to start.
Setup now shows the notes of each engine, one at a time, and
asks whether you want to use it.

Sign-ins and API keys are saved inside the trial only. The
trial neither reads nor changes the settings and sign-ins of
the engines that you normally use.`,
  // The same constant as the runtime filter's diagnostic, never a copy.
  engineUnavailable: unavailable,
  engineHeading: (name, maker) => `${name} (${maker})`,
  engineQuestion: name => `Use ${name}?`,
  engineUsed: name => `${name} will be used.`,
  engineSkipped: name => `${name} will not be used.`,
  noEngineYet: `No engine is selected. Choose at least one.
Back to the choice of engines. (Press Ctrl-C to stop.)`,

  claudePage: `  - If the shared folder holds Claude Code settings, this
    can happen:
      A key or address in them {{overrides your sign-in}}
      Commands in them {{run without asking you}}
    If the folder is not new, check .claude/ and .mcp.json
    first.
  - kaoiro does not check which account you sign in with or
    who pays.

${risks}

If you answer y, setup next asks how you want to sign in.`,
  claudeMethod: `## Choose how to sign in.
  1. Claude plan (Pro, Max and others)
  2. Console account (you pay for what you use)

${terms("Anthropic", `  - The Commercial Terms say that their services are {{not
    for consumer use}}.`,
    "https://www.anthropic.com/legal/commercial-terms")}`,
  chooseNumber: "Enter a number",

  codexPage: `${docker("Codex")}
  - If the shared folder holds Codex settings, commands in
    them may {{run without asking you}}.
    If the folder is not new, check .codex/ first.

${details("codex")}

If you answer y, setup next asks whether to use a ChatGPT
plan or an API key.`,
  codexMethod: method("ChatGPT plan",
    "your plan's limits and fees apply; you change one\n" +
    "     ChatGPT setting before you sign in", keys.codex.key,
    terms("OpenAI", `  - The Services Agreement, which covers the API, is for
    {{businesses and developers}}.`,
    "https://openai.com/policies/services-agreement/")),

  antigravityPage: `${docker("Antigravity")}
  - Only the person who holds an individual plan may use it.
  - We have not yet been able to confirm that a free-tier
    Gemini API key gets a reply.

${details("antigravity")}

If you answer y, setup next asks whether to use a Google
account or an API key.`,
  antigravityMethod: `## Choose how to use it.
  1. Personal Google account
     (your plan's limits and fees apply)
  2. Gemini API key
     ({{the owner of the key may be charged}})

Google's terms for 2:
  - It is for {{professional or business purposes}}, not for
    consumer use.
  - {{Do not send}} sensitive, confidential or personal
    information to the unpaid services (free tier).
  - If you offer an app using this API to users in the
    European Economic Area, Switzerland or the United
    Kingdom, you must use Paid Services.
Use is paid only if the key's Google Cloud project has
active billing.
For details, see the terms of use page on the official site.
https://aistudio.google.com/docs/terms#use-restrictions
https://aistudio.google.com/docs/terms#unpaid-services

If you choose 2, you enter the key after the download.`,

  grokPage: `${docker("Grok")}
  - At the sign-in, you may be asked whether to use a Grok
    or a Cursor account. Their contracts and prices can
    differ.
    {{Cursor is selected at first.}} To use your Grok contract,
    choose "Sign in with Grok".
  - The list of models can include models of other
    companies. Choosing one may {{use prepaid credit}} instead
    of your plan. If you are not sure, keep "Default".

${details("grok")}

If you answer y, setup next asks whether to use a Grok
account or an API key.`,
  grokMethod: method("Grok account", "your plan's limits and fees apply",
    keys.grok.key,
    terms("SpaceXSI",
      `  - The Enterprise Terms allow use {{only for the customer's
    business purposes}}.`,
    "https://spacexsi.com/legal/terms-of-service-enterprise")),

  musePage: `  - Muse Code trusts the shared folder and loads the rules
    and skills in it. If the folder is not new, check its
    contents first.
  - In our tests, shell commands did not work, even when we
    allowed them.

${details("muse")}

If you answer y, setup next asks you:
  1. Whether to use a Meta account or an API key
  2. Whether Meta may use what you send to train its AI
     (only if you choose the account)
  3. Whether to leave permissions to Meta's automatic judge`,
  museMethod: method("Meta account",
    "your Muse Code subscription's limits and fees apply", keys.muse.key,
    terms("Meta", `  - The service is {{intended for your commercial use}},
    except where Meta expressly offers it for personal or
    consumer use, such as through a consumer subscription.`,
    "https://dev.meta.ai/legal/terms-of-service")),
  museTraining: `## May Meta use what you send to train its AI?
(Contributor mode of Muse Code)

  1. No
  2. {{Yes}} (you get a higher usage limit)

If you choose 2, Meta's terms {{do not allow you to send}}:
  - Sensitive or personal information
  - Information or code that you want or have to keep
    confidential
Files and earlier conversations count too when an agent
includes them in a request.
If any such information may be sent, choose 1.
For details, see the terms of use page on the official
site (section 6.2).
https://dev.meta.ai/legal/terms-of-service

Details (Meta's official page):
https://dev.meta.ai/docs/muse-code/subscriptions#contributor-mode`,
  museJudge: `## Leave permissions to Meta's automatic judge?

  1. Yes (you are asked less often; it may {{allow or refuse
     without asking you}})
  2. No (you may be asked many times in a row)

With 1, you cannot know in advance what it allows, and you
cannot refuse an action after it is allowed.
With 2, some reads and writes still happen without asking.`,
  trustUnavailable: name => `kaoiro cannot tell which folder ${name} would trust,
so it does not use ${name}.`,

  yesNoOnly: "Please answer y or n.",
  numberOnly: count => `Please enter a number from 1 to ${count}.`,

  reviewHeading: "Check your choices and download",
  reviewIntro: "Check what you chose.",
  notUsed: "Not used",
  claudePlan: "Sign in with a Claude plan",
  claudeConsole: "Sign in with a Console account",
  codexUse: "Sign in with a ChatGPT plan",
  codexKey: keys.codex.key,
  antigravityAccount: "Sign in with a Google account",
  antigravityKey: "Gemini API key",
  grokUse: "Sign in with a Grok account",
  grokKey: keys.grok.key,
  museAccount: "Sign in with a Meta account",
  museKey: keys.muse.key,
  museJudgeUse,
  museUse: (training, judge) =>
    `Training: ${training ? "yes" : "no"}. ${museJudgeUse(judge)}`,
  reviewPage: `Setup downloads the engines you use from the download sites
of their companies. This can take several minutes. Each
engine needs about 0.3 to 1.1 GB of free space. What is
already there is not downloaded again.

After the download, you sign in or enter an API key for each
engine you use.

If you answer n, you choose the engines again.`,
  reviewQuestion: "Continue with these choices?",
  reviewBack: `Back to the choice of engines. Your earlier answers are
cleared, so please answer them again.`,
  downloadStarted: "Downloading. Please wait.",
  downloadFailed: `The download did not finish. The error above is from the
download. Check your internet connection.`,
  retry: "Try again?",
  stopped: "Setup stopped. Start kaoiro again to continue.",
  interrupted: `Setup was stopped before the end. Finished sign-ins of other
engines are kept. Start kaoiro again to continue.`,

  signInHeading: name => `Sign in to ${name}`,
  signInBody: name => `From here, the official ${name} program guides you.
kaoiro does not read what it shows or what you type.`,
  stepsHeading: "## The steps from here",
  claudeSteps: `  1. Open the address on the screen in your browser.
  2. Follow the steps there to sign in.
  3. If the browser shows a code, copy it, paste it here and
     press Enter.
  4. Back here, setup asks whether to use that sign-in.`,
  codexSteps: `  1. Turn on device code login in your ChatGPT security
     settings. For a company or school account, an
     administrator may have to allow it.
  2. Open the address on the screen in your browser and sign
     in.
  3. Enter the code on the screen in the browser.
  4. Back here, setup asks whether to use that sign-in.`,
  antigravitySteps: `  1. Open the address on the screen in your browser.
  2. Sign in with your own Google account.
  3. If the browser shows a code, copy it, paste it here and
     press Enter.
  4. If you are asked for a plan, choose your own.`,
  grokSteps: `  1. If you see "Choose a sign-in method", choose "Sign in
     with Grok" with the down arrow key and press Enter.
     {{Cursor is selected at first.}}
  2. Open the address on the screen in your browser and sign
     in. The page may show the name Cursor. You can go on.
  3. Back here, setup asks whether to use that sign-in.
     If you chose the wrong one, answer n to try again.`,
  museSteps: `  1. The screen shows an address and a code.
  2. Open the address in your browser, check that it shows
     the same code, and sign in.
  3. Back here, setup asks whether to use that sign-in.`,
  signInStart: `Press Enter to start.
(Press Ctrl-C to stop. Other finished sign-ins are kept.)`,
  signedIn: name => `${name} is signed in.`,
  useSignIn: "Use this sign-in?",
  signInAgain: `Press Enter to start the sign-in again.
(Press Ctrl-C to stop. Other finished sign-ins are kept.)`,
  signInFailed: "The sign-in could not be confirmed.",
  claudePlanShort: "a Claude plan",
  claudeConsoleShort: "a Console account",
  claudeOtherShort: "another method",
  claudeChange: (now, wanted) => `You are signed in with ${now} now.
To use your choice (${wanted}), setup has to
{{remove the current sign-in}} and start a new one.

If you answer n, setup keeps the current sign-in and stops.`,
  claudeRemove: "Remove the current sign-in?",

  // Setup keeps one method of these engines (issue #1870).
  change: (id, now, byKey) => `Saved now:
${[...(["account", "expired", "both"].includes(now)
    ? [`  Sign-in with ${keys[id].account}`] : []),
  ...(["key", "broken", "both"].includes(now) ? ["  " + keys[id].key] : [])]
    .join("\n")}

To change to your choice (${byKey ? an(keys[id].key) : keys[id].account}), setup
{{first removes what is saved now}}. It does not come back, even
if you stop before the new method is ready.

If you answer n, setup keeps it and stops.`,
  changeQuestion: "Remove what is saved now and change?",
  codexAgain: `If you sign in again, the current sign-in is {{removed when
the new one starts, even if you stop halfway}}.

If you answer n, setup keeps the current sign-in and stops.`,
  codexAgainQuestion: "Sign in again?",
  signInReplaces: "Once you are signed in, it replaces the current sign-in.",
  fix,
  unsure: id => `Setup could not check what is saved for ${keys[id].name},
and stopped.

Check your internet connection and start kaoiro again.
${fix(id)}`,

  // These texts are about Antigravity's key unless they get another engine.
  keyHeading: (id = "antigravity") => `${keys[id].key} for ${keys[id].name}`,
  keyPage: (id = "antigravity", replaces = false) =>
    `If you have no key, you can create one on ${keys[id].maker}'s page:
${keys[id].url}

  1. Paste the key and press Enter.
  2. Then type y and press Enter to save it.${replaces ? `
     {{This removes the current key of ${keys[id].name}.}}` : ""}

Nothing you type is shown, not even the y.

The key is saved inside the trial only. Agents in the trial
can read the saved key. Setup does not check whether the key
works.

(Press Ctrl-C to stop. The key is then not saved.)`,
  keyPrompt: (id = "antigravity") => keys[id].key + ":",
  keyConfirm: "Type y and press Enter to save this key:",
  keyInvalid: `This key was not saved. It is whitespace only, contains a
NUL character or is longer than 4096 bytes, or the next line
was not y.`,
  keyRetryHidden: `Type y and press Enter to enter the key again, or n and
press Enter to stop. Nothing you type is shown.`,
  keyNotSaved: `No key was saved, so setup stopped.
Start kaoiro again to continue.`,
  keySaved: (id = "antigravity") =>
    `${an(keys[id].key, "A")} for ${keys[id].name} is saved.`,
  keyKeep: "Keep using the saved key?",
  keyReplace: "Replace it with a new key?",
  keyRemove: "Remove the saved key?",
  keyRemoved: (id = "antigravity") => id === "antigravity"
    ? `The saved key was removed. This does not revoke it at Google
or erase copies, such as backups. Start kaoiro again to set
up Antigravity.`
    : `The saved key was removed. This does not revoke it at
${keys[id].maker} or erase copies, such as backups. Start kaoiro
again to set up ${keys[id].name}.`,
  keyRemovedAccount: `The saved key was removed. This does not revoke it at Google
or erase copies, such as backups. Antigravity still signs in
with your Google account.`,
  keyRemovedUnused: `The saved key was removed. This does not revoke it at Google
or erase copies, such as backups.`,
  keyUnchanged: `The saved key was not changed, and setup stopped.
Start kaoiro again to continue.`,
  keyKept: "The saved key was not changed.",
  keyReplaced: "The new key is saved.",
  keyReplacedAccount: `The new key is saved. It is not used, because Antigravity is
set to sign in with your Google account.`,
  keyReplacedUnused: `The new key is saved. It is not used, because Antigravity is
not set to use a key.`,
  keyNone: `No Gemini API key for Antigravity is saved.
Add one in setup.`,
  keySaveFailed: (id = "antigravity") => id === "antigravity"
    ? `The key could not be saved. A key saved before is unchanged,
and setup stopped.`
    : `The key could not be saved, and setup stopped.
Start kaoiro again to continue.
${fix(id)}`,
  keyUnsafe: path => `kaoiro did not use or change this file, because it is not a
private file of this user:
  ${path}
Check or remove it, then start kaoiro again.`,
  keyLeftover: path => `A temporary key file from an interrupted change remains:
  ${path}
Remove it yourself; it may hold a key.`,

  doneHeading: "Setup is complete",
  // Many names do not fit on the line of the label.
  donePage: (names, many) => `Engines you can use:${many ? "\n  " : " "}${names}

The trial opens its page (kaoiro://agents) in your browser.
If it does not open, open the link that appears in this
terminal {{within 3 minutes}}. {{Do not share}} the link with
anyone.

## Try this first
  1. Select "Start an agent".
  2. Choose a persona and an engine, then select "Start".
     A persona is how an agent looks and talks.
  3. Select the agent, then send "Tell me what you can see
     in the folder."
  4. If the agent asks for permission, select
     "Answer the permission request". Read the request, then
     select "Allow this once" or "Deny".

## Once you are used to it, you can also
  Start two or more agents and let them discuss and share
  work. AIs of different companies, such as Claude Code and
  Codex, can talk to each other too.
  Make one agent the lead. It hands out the work and
  collects the results, and you only need to talk to it.
  Create desks to separate agents by task or team. Agents
  exchange messages only with others at the same desk.
https://sakuraiyuta.github.io/kaoiro/features.html#collaboration

How to use, stop, change and remove the trial:
https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/en/README.md

Enjoy kaoiro!`,

  // Before a start fetches an engine again, and from the fetch itself.
  downloading: names => `Getting ${names}
from their download sites.
The download can take several minutes. Each engine needs
about 0.3 to 1.1 GB of disk space. An existing copy is
reused.`,
  antigravityUpdated: `Antigravity's program has changed since setup downloaded it.
Antigravity can update itself. It is used as it is.`,
};
