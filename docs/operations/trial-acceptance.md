---
title: Accept a standalone trial
description: Test a trial candidate or a published trial with an operator.
status: implemented
last_updated: 2027-01-01
---

# Accept a standalone trial

Use this procedure to test a trial with real accounts, on Linux, a Mac or
Windows. The operator signs in, creates keys and checks the new client in
their browser. An agent, the attendant, follows the rest of this page.
To build and publish a candidate, see
[Publish a standalone trial](trial-publication.md).

Write real values, such as host names, addresses, paths and account names, only
outside the repository. This page uses `<placeholders>` for them.

**Not checked yet.** On 2026-12-30 the two blocks of
[the attendant's tools](#the-attendants-tools) ran on Linux and, driven over
SSH, on a Mac. On Linux this covered the change of version, a reply from all
five engines with accounts and with API keys or a Claude Console account, a
refused request for each engine and a two-agent exchange to its end. On a Mac
it covered a reply from all five engines with accounts, signing out and removal.
Since then `page` fails on a turn that ended with an error or has no end,
`trial` closes older tabs of the dashboard, and Codex is answered from a second
terminal. These were tried with a stand-in for the server only. Opening the
legacy dashboard in the same signed-in tab was checked with `page entry` and
`page reload` using a trial server image and Chrome on Linux. Step 4 of
[Paid methods](#5-paid-methods) ran on Linux with a real Claude Console sign-in
and real keys of Codex, Grok and Muse Code. The steps for Windows have not been
followed as they are written: on 2026-12-30 the attendant had no access to the
computer. The operator pasted the commands, sent the lists from before and after
the trial, and launched the agents. Try each one first on its next use, and
correct this page.

## Who does what

| Who | What |
| --- | --- |
| Operator | Says when to start, and agrees to any extra messages and to the removal at the end, in one answer. Runs the first setup in their own terminal: the shared folder, every consent, the engines, the sign-ins and the keys. Checks the new client in their browser. Makes a Mac or Windows computer reachable. Revokes keys and permissions at the providers. Opens the Windows entry when that is part of the test |
| Attendant | Checks, installs, starts and stops the trial, uses the dashboard, removes the trial, compares the computer before and after, and records the result |

Rules for the attendant:

- **Never answer a consent for an account.** Consents appear only in setup, and
  they are saved. If setup asks again, the terms may have changed, so the
  operator answers.
- A rehearsal without an account is different: the attendant may answer the
  questions, must stop before the first sign-in, and removes everything at once.
- **Send only the messages on this page.** The usual limit is two for each
  engine on each computer, three for Claude Code when its approvals are checked,
  and one with a Gemini API key. When Claude Code asks Codex, count one more for
  Codex, which may ask in its text before it answers
  ([issue #1837](https://github.com/sakuraiyuta/kaoiro/issues/1837)). If the
  chosen checks need more, ask for the
  extra messages in the one question that starts the test
  ([Before the day](#before-the-day)). Ask the operator before sending more than
  that.
- Allow a request only after reading all of it, and only if it is exactly the
  action that the message asked for, with nothing added. Deny anything else,
  also a request whose input is not shown in full, and report it.
- Never read the trial's volumes, the sign-in files, the raw logs of the
  containers or the operator's screen. Watch only the states of the containers.
- If a check fails, stop and report. Do not work around it.
- While the test runs, only the attendant and the operator start, stop or
  change the trial on that computer. No command checks this, and the steps that
  stop or remove the trial rest on it.

## What to test

| Check | When |
| --- | --- |
| **Change of version**: from the newest published trial to the candidate. A reply comes without signing in again, and the agent remembers the word | Every candidate, on Linux |
| **New installation**: each engine signs in and replies once, Claude Code asks Codex and gets the reply, and removal leaves nothing. Approvals and keys are not repeated here | Every candidate, on a Mac. On Linux instead if only the amd64 images changed |
| **Approvals**: refusing has no effect, and allowing has. For each engine, one request is refused and one is allowed, and the allowed one also counts as its reply | For an engine whose version, wrapper or approval code changed since the last accepted candidate, on Linux |
| **Gemini API key** for Antigravity, which costs money | If Antigravity's version or the code for the key changed |
| **A new sign-in method that costs money**: the Claude Console sign-in, or an API key for Codex, Grok or Muse Code. The operator chooses it in setup, an agent replies once, the method is still there after the containers were created again, the use is billed to that method and not to a plan, and removing it works. Follow [Paid methods](#5-paid-methods) | Once for each method, on Linux. It must pass before a release offers that method ([issue #1869](https://github.com/sakuraiyuta/kaoiro/issues/1869), [issue #1870](https://github.com/sakuraiyuta/kaoiro/issues/1870), [issue #1871](https://github.com/sakuraiyuta/kaoiro/issues/1871), [issue #1872](https://github.com/sakuraiyuta/kaoiro/issues/1872)). If it fails, stop: the operator decides again |
| **Muse Code's Contributor mode**: with a signed-in subscription, after each of the two answers, the attendant reads only `MUSE_CONTRIBUTOR_MODE` from the processes of the runner container: `0` for no, `1` for yes. Muse Code's screens do not show this value, and what Meta does with it cannot be seen | Once, before the first release that asks for it ([issue #1873](https://github.com/sakuraiyuta/kaoiro/issues/1873)) |
| **Windows** | If the launcher, `compose.yaml`, the Windows entry or the download commands changed. Best with the published trial |

A check that was due but not done is recorded as "not tested" in the result.
The text of the release names the known limits that change what a user does,
not the checks behind them.

Compare with the last accepted version to decide. The automated tests cover the
text of setup. A free-tier key, a pause of one night and the usage pages of the
other engines are not part of this test. The one exception is the check of a
[paid method](#5-paid-methods): there the operator reads the usage pages, and
the attendant only asks the operator whether each use went up.

## Before the day

1. Read the providers' current terms for each engine and sign-in method. If a
   change forbids this form of use, stop and ask the operator.
2. Choose the checks from the table. Write down the version, the commit, both
   image digests and the SHA-256 of the archive.
3. Ask the operator once, for example:

   > The test of `<version>` on `<computer>` with `<engines>` can start on
   > `<day>`. You run one command, answer its questions and sign in, about five
   > minutes for five engines. May I sign out and remove the trial when the test
   > ends? This deletes its sign-ins and conversations.

   Only if the chosen checks need more than the usual limit, add this to the
   same question:

   > The checks need up to `<number>` messages for `<engine>`, more than the
   > usual limit. May I send them?

4. Give the operator one short page in their language: the start command, the
   shared folder to type, the engines to choose and how to answer. Take the
   answers from [setup](standalone-trial.md#start-it-the-first-time).

## The attendant's tools

These run on the attendant's computer, which needs Linux, Google Chrome,
`script`, `curl`, and a checkout of kaoiro whose `dashboard` dependencies are
installed. Create `~/trial-acceptance` with mode 700, and save the two blocks
there. Nothing of this belongs in the repository. If the English names on the
dashboard or its dependencies have changed since the last use, first run the
blocks once in a disposable environment.

**Where a command runs.** `on '<command>'` and `trial` run on the computer under
test, which `HOST` names. Everything else runs on the attendant's computer. Use
`on` for each check, sign-out and deletion of the trial: a plain `docker` or
`rm` would reach the attendant's own computer, and maybe another trial.

`lib.sh`, for `sh` or `bash`. Set the first lines, and source the file in each
command. In the second terminal of [New installation](#3-new-installation),
each command also sets `W` right after that. `HOST` stays empty if the
attendant's computer is the one under test. Do not source it in a shell with
`set -o pipefail`: `trial` can then report exit 141 although the launcher ended
normally.

```sh
HOST=
DASHBOARD=127.0.0.1:4000
LAUNCHER='"$HOME/kaoiro-trial/kaoiro-trial"'
SETUP='PATH="$HOME/trial-test-tools:$PATH"; export PATH'
REPO=<checkout of kaoiro>
W=$HOME/trial-acceptance

on() { # on '<command>': on the computer under test, with its exit status.
  # "command" skips a shell function named ssh, which could hide a failure.
  if [ -n "$HOST" ]; then command ssh "$HOST" "$SETUP; $1"
  else sh -c "$SETUP; $1"; fi
}
tools() { # A new folder there, with openers that fail, so that no browser
  # there takes the link. An existing folder is never used or changed.
  on 'mkdir -m 700 ~/trial-test-tools && cd ~/trial-test-tools &&
    printf "#!/bin/sh\nexit 1\n" >xdg-open && chmod 755 xdg-open &&
    cp -p xdg-open open' && printf '%s\n' "$HOST" >"$W/tools-made"
}
tools_gone() { # Only the folder that tools made, on the same computer.
  [ -e "$W/tools-made" ] && [ "$(cat "$W/tools-made")" = "$HOST" ] ||
    { echo 'STOP: not made by this test'; return 1; }
  on 'rm -rf ~/trial-test-tools' && rm "$W/tools-made"
}
state() { # To compare before and after. Keep it outside the repository.
  on 'set -e
    docker ps -a --no-trunc --format "C {{.ID}} {{.Names}} {{.State}}"
    docker volume ls --format "V {{.Name}}"
    docker network ls --no-trunc --format "N {{.ID}} {{.Name}}"
    docker image ls -a --no-trunc --format "I {{.ID}} {{.Repository}}:{{.Tag}}"
    cd; names=$(ls -A)
    printf "%s\n" "$names" | grep -E "^[.]?kaoiro-" || :'
}

browser_start() { # A new Chrome with its own profile and its own free port.
  mkdir "$W/profile" || { echo 'STOP: a profile is left'; return 1; }
  LANGUAGE=en nohup google-chrome --headless=new --no-first-run \
    --remote-debugging-port=0 --user-data-dir="$W/profile" --accept-lang=en \
    --host-resolver-rules="MAP 127.0.0.1:4000 $DASHBOARD" \
    about:blank >/dev/null 2>&1 &
  echo $! >"$W/browser.pid"
  n=0; until [ -s "$W/profile/DevToolsActivePort" ]; do
    n=$((n + 1)); [ $n -lt 40 ] || { echo 'STOP: no browser'; return 1; }
    sleep 0.5
  done
}
browser_stop() { # After a STOP the profile and the PID stay: look, then decide.
  pid=$(cat "$W/browser.pid") || return
  if [ -e "/proc/$pid" ]; then
    # Chrome separates its arguments here by spaces, other programs by NUL.
    tr '\0' ' ' <"/proc/$pid/cmdline" |
      grep -qF -- " --user-data-dir=$W/profile " ||
      { echo "STOP: process $pid may not be this browser"; return 1; }
    kill "$pid" || { echo 'STOP: it was not stopped'; return 1; }
    n=0; while [ -e "/proc/$pid" ]; do
      n=$((n + 1)); [ $n -lt 20 ] || { echo 'STOP: it still runs'; return 1; }
      sleep 0.5
    done
  fi
  rm -rf "$W/profile" && rm "$W/browser.pid"
}
# Chrome writes the port into its own profile, so this is never another Chrome.
cdp() { echo "http://127.0.0.1:$(head -n 1 "$W/profile/DevToolsActivePort")"; }

open_tab() { # The link comes on standard input, so that no argument shows it.
  # The older tabs of the dashboard are closed, so that page cannot take one.
  # Returns 2 if one is left, and 1 if the new tab was not opened.
  node --input-type=module -e '
    import { text } from "node:stream/consumers";
    const cdp = process.argv[1], link = (await text(process.stdin)).trim();
    // An error is not printed: it could name the link.
    const made = await fetch(cdp + "/json/new?" + link, { method: "PUT" })
      .catch(() => null);
    if (!made?.ok) process.exit(1);
    const { id } = await made.json();
    try {
      for (const tab of await (await fetch(cdp + "/json/list")).json()) {
        if (tab.type === "page" && tab.id !== id &&
          tab.url.startsWith("http://127.0.0.1:4000/") &&
          !(await fetch(cdp + "/json/close/" + tab.id)).ok) process.exit(2);
      }
    } catch { process.exit(2); }
  ' "$(cdp)"
}
trial() { # trial <answers> [stop|remove]. Never use it for setup.
  # Returns the launcher's exit status, 90 if only the link failed, or 91 if an
  # older tab of the dashboard is left.
  answers=$1; shift
  out=$(umask 077; mktemp) || return
  # After the answers comes an end of input, so that another question stops it.
  { printf '%b' "$answers"; sleep 3; printf '\004'; } |
    HOST=$HOST CMD="$SETUP; KAOIRO_LANG=en sh $LAUNCHER $*" \
    timeout 300 script -qefc 'if [ -n "$HOST" ]; then
      exec ssh -tt "$HOST" "$CMD"; else exec sh -c "$CMD"; fi' "$out" >/dev/null
  code=$?; given= old=
  link=$(grep -aoE \
    'http://127\.0\.0\.1:4000/\?launch_ticket=[A-Za-z0-9_-]{43}' "$out" |
    tail -n 1)
  if [ -n "$link" ]; then
    printf '%s\n' "$link" | open_tab
    case $? in 0) given=yes ;; 2) given=yes old=yes ;; esac
  fi
  unset link
  sed -E 's/(launch_ticket=)[A-Za-z0-9_-]+/\1<hidden>/g' "$out"
  rm -f "$out"
  echo "launcher exit $code, link given to the test browser: ${given:-no}"
  [ "$code" = 0 ] || return "$code"
  [ -z "$old" ] || { echo 'STOP: an older tab of the dashboard is left'; return 91; }
  [ $# -gt 0 ] || [ -n "$given" ] || return 90
}
page() { node "$W/page.mjs" "$(cdp)" "$REPO" "$@"; }
```

`page.mjs`. On the first start of the candidate, `page entry` checks the
launcher opened `/web/index.html`, then switches the signed-in tab to the
legacy dashboard and reloads it. Other commands also use the dashboard and
find everything by the English names on the screen. If a name
has changed, `page show` prints what is there. It ends with exit 0 when it is
done, 3 when a request waits, and 1 when something is wrong. These are wrong: a
turn that ended with an error, a message whose turn has no end after it, and an
allowed request after which no new end appears. `page` reads this from the mark
of the end of the turn, not from words, which a reply can hold:

| The end of the turn on the page | `page send`, `page answer <name> Allow` | `page answer <name> Deny` |
| --- | --- | --- |
| `Reply complete`, which Grok and Muse Code also show after an interrupt | 0 | 0 |
| `The reply ended because permission was denied`, which Grok shows | 0 | 0 |
| `Ended with an error`, with or without a detail, for example a refusal by the provider (`402`), or an interrupt of Claude Code, Codex or Antigravity | 1 | 0, because a refusal can end a turn this way |
| No end after the message, or no new end after `Allow` | 1 | 0, as the end is not judged |

```js
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
const [cdp, repo, step, name, a, b] = process.argv.slice(2);
const { chromium } =
  createRequire(repo + "/dashboard/package.json")("@playwright/test");
const browser = await chromium.connectOverCDP(cdp);
const page = browser.contexts()[0].pages()
  .filter(p => p.url().startsWith("http://127.0.0.1:4000/")).at(-1);
const stop = why => { console.log("STOP: " + why); process.exit(1); };
if (!page) stop("no trial tab");
if (step === "entry") {
  await page.waitForURL(url => url.pathname !== "/",
    { waitUntil: "commit", timeout: 10000 })
    .catch(() => stop("the trial entry did not open"));
  if (new URL(page.url()).pathname !== "/web/index.html") {
    stop("the trial did not open /web/index.html");
  }
  console.log("initial path: /web/index.html");
}
const legacy = "http://127.0.0.1:4000/index.html";
if (page.url() !== legacy) await page.goto(legacy);
page.setDefaultTimeout(20000);
const button = (n, root = page) => root.getByRole("button",
  { name: n, exact: true });
const text = async () => {
  const all = await page.locator("main").ariaSnapshot();
  return all.slice(all.indexOf('button "Terminate agent"') + 1);
};
// Fields that only name or explain a request. If there is nothing else, or a
// wrapper marks its input as not shown, the action itself is not on the page.
// Older published versions also send inactivity_limit_ms.
const notes = new RegExp("^(tool_call_id|item_id|approval_id|cwd|kind|reason|" +
  "description|grant_root|inactivity_limit_ms)$");
const marks = /^(kaoiro_input|changes_unavailable)/;
const shows = json => {
  try {
    const input = JSON.parse(json), keys = Object.keys(input);
    return input.kind !== "writeStdin" && !keys.some(k => marks.test(k)) &&
      keys.some(k => !notes.test(k));
  } catch { return false; }
};
// The whole request as the page holds it, and a name for exactly this one.
const frame = "xpath=ancestor::div[contains(@class, 'permission-scroll')]";
const request = async () => {
  const box = button("Allow").locator(frame);
  if (await box.count() !== 1) stop("not one request");
  const body = await box.evaluate(e => e.textContent);
  const pre = box.locator("pre");
  const full = await pre.count() === 1 && shows(await pre.textContent());
  const id = createHash("sha256").update(name + "\n" + body).digest("hex")
    .slice(0, 12);
  return { body, full, id, print: body + (full ? "\nrequest " + id
    : "\nThe action is not shown. Deny it.") };
};
// The dashboard can start with the agent that was open before.
const grid = async () => {
  await button("+ Launch").waitFor();
  await page.waitForTimeout(1000);
  const back = button("Back to the grid");
  if (await back.count()) await back.click();
};
const open = async () => {
  await grid();
  await button("Open details of " + name).click();
};
// Wait for the end of the turn or for a request. Then print what came after
// the message, so that an earlier reply is not taken for the new one.
const settle = async (sent = "", judge = true, before = null) => {
  const busy = () => button("Interrupt").count();
  const asks = () => button("Allow").count();
  for (let n = 0; n < 20 && !await busy() && !await asks(); n++) {
    await page.waitForTimeout(250);
  }
  for (let n = 0, quiet = 0; n < 300 && quiet < 3; n++) {
    if (await asks()) {
      console.log("ASKS\n" + (await request()).print);
      process.exit(3);
    }
    quiet = await busy() ? 0 : quiet + 1;
    await page.waitForTimeout(600);
  }
  const all = await text();
  const from = sent ? all.lastIndexOf(sent) : Math.max(0, all.length - 1200);
  console.log(all.slice(Math.max(0, from)));
  if (await busy()) stop("still working");
  if (from < 0) stop("the message is not on the page");
  const why = judge && await wrongEnd(sent, before);
  if (why) stop(why);
};
// Judged from the mark of the page, not from words, which a reply can hold.
const wrongEnd = (sent, before) => page.locator("main").evaluate(
  (main, [sent, before]) => {
    const last = s => [...main.querySelectorAll(s)].at(-1);
    const end = last("p.turn-end"), asked = last("div.msg.user");
    const none = "the turn has no end on the page";
    // The turn of a message that was just sent must have ended after it.
    if (sent && !(end && asked && asked.compareDocumentPosition(end) &
      Node.DOCUMENT_POSITION_FOLLOWING)) return none;
    // An allowed request must be followed by an end that was not there before.
    if (before !== null && (!end ||
      end.closest("[data-envelope-key]").dataset.envelopeKey === before)) {
      return none;
    }
    return end?.classList.contains("error")
      ? "the turn ended with an error" : "";
  }, [sent, before]);
const steps = {
  async show() {
    if (name) await open();
    console.log(await page.locator("body").ariaSnapshot());
  },
  async reload() {
    await page.reload();
    await button("+ Launch").waitFor();
    console.log("still signed in");
  },
  async launch() { // <name> [engine] [model]
    await grid();
    if (await button("Open details of " + name).count()) stop("name in use");
    await button("+ Launch").click();
    const form = page.getByRole("dialog", { name: "Launch an agent" });
    const pick = (n, value) =>
      form.getByRole("combobox", { name: n }).selectOption(value);
    if (a) await pick("Engine", a);
    if (b) await pick("Model", { label: b });
    const mode = form.getByRole("combobox", { name: /^permission mode/ });
    if (await mode.count()) await mode.selectOption("default");
    await form.getByRole("textbox", { name: /^Agent name/ }).fill(name);
    await button("Launch", form).click();
    await button("Open details of " + name).waitFor({ timeout: 60000 });
    console.log("launched");
  },
  async restore() {
    await grid();
    page.on("dialog", d => {
      console.log(d.message());
      return /^This restores \d+ offline agents? in bulk\. Continue\?$/
        .test(d.message()) ? d.accept() : d.dismiss();
    });
    await button("Restore previous state").click();
    await button("Restore previous state").waitFor({ state: "detached" });
    console.log("restored");
  },
  async send() { // <name> <text>
    await open();
    await page.getByRole("textbox", { name: /^instruction for/ }).fill(a);
    await button("Send").click();
    await settle(a.split('"')[0].slice(0, 30));
  },
  async answer() { // <name> Deny, or <name> Allow <the request that you read>
    await open();
    const now = await request();
    if (a === "Allow" && (!now.full || now.id !== b)) {
      stop("not the request that you read\n" + now.print);
    }
    // The dashboard keeps Allow disabled for a second after a request appears.
    for (let n = 0; n < 40 && !await button(a).isEnabled(); n++) {
      await page.waitForTimeout(100);
    }
    if (!await button(a).isEnabled()) stop("the button stays disabled");
    // Compare, note the last end of a turn and press in one step, so that no
    // other request or end slips in.
    const pressed = await button(a).evaluate((e, body) => {
      if (e.closest(".permission-scroll").textContent !== body) return null;
      const end = [...document.querySelectorAll("main p.turn-end")].at(-1);
      e.click();
      return { end: end
        ? end.closest("[data-envelope-key]").dataset.envelopeKey : "" };
    }, now.body);
    if (!pressed) stop("the request changed");
    // The answered request leaves the page a moment later.
    const still = async () => await button("Allow").count() === 1 &&
      await button("Allow").locator(frame).evaluate(e => e.textContent)
        .catch(() => "") === now.body;
    for (let n = 0; n < 30 && await still(); n++) await page.waitForTimeout(100);
    await settle("", a !== "Deny", pressed.end);
  },
};
await steps[step === "entry" ? "reload" : step]()
  .catch(error => stop(error.message));
process.exit(0);
```

What stays at risk:

- If the attendant and the operator use the same user of a computer, only the
  rules above keep the attendant away from the sign-ins. The operator uses a
  terminal window of their own, not one that the attendant started and not one
  inside `tmux`, `screen` or `script`. The setup container keeps no Docker log.
- The link works once, for up to 3 minutes. The launcher shows it on its terminal
  at every start; `trial` hides it in its output. For a moment it is in a private
  file. The launcher passes it to the opener as an argument, as it does for every
  user, so the list of processes of the computer under test can show it for a
  moment.
- The test browser stays signed in to the dashboard until `browser_stop`
  deletes its profile.

## Run the test

The blocks use Linux. Read the [differences for a Mac](#mac) or the
[steps for Windows](#windows) first if you test there.

### 1. Check and install

Do not start if one of these fails:

- port 4000 is free, and there is at least 8 GB of free space;
- Docker Engine is 28 or later, and `docker compose up --help` lists `--wait`;
- no container, volume or network named `kaoiro-trial`, no image of the trial,
  no `~/kaoiro-trial` or `~/kaoiro-trial-old`, and `~/.kaoiro-trial` is absent
  or empty;
- the shared folder for the test does not exist yet;
- on the attendant's computer, nothing of an earlier test is left in
  `~/trial-acceptance`, except for the two blocks.

Then save the state, and create the tools there. If one of the commands fails,
stop. A folder `~/trial-test-tools` that exists already is not yours.

```sh
. ~/trial-acceptance/lib.sh
[ ! -e "$W/before.txt" ] && state >"$W/before.txt" && tools
```

Place the trial in `~/kaoiro-trial` on the computer under test, and create an
empty shared folder there:

- **Published trial**: follow [Get the trial](standalone-trial.md#get-the-trial).
  `trial-v2026.12.18.1` and earlier have versioned file names, so the fixed
  address gives 404 for them: download the two files from the release page.
- **Candidate**: check the archive against the SHA-256 from the summary of the
  run, and provide the images as in
  [Publish a standalone trial](trial-publication.md#publish-a-standalone-trial).
  Use the unchanged launcher where Docker has a containerd image store, and
  the `local/` copy elsewhere. `docker image inspect` must find both image
  references of the launcher, or its registry must serve both.

### 2. The operator's setup

The operator runs this in their own terminal and signs in:

```sh
sh ~/kaoiro-trial/kaoiro-trial
```

In the browser that setup opens, the operator selects **Start an agent** and
starts one agent. Choose an engine other than Codex if Claude Code will ask
Codex to reply later. Send that engine's [Approvals](#4-approvals) message
with `allow` in place of `deny`. Read the whole request, select
**Allow this once** only for the expected action, and check the reply.
Tell the attendant the engine, the agent's name and the result, then close the
tab. This message counts as the engine's first reply and, when due, its
approval. Keep the limit of two messages per engine, with the existing
exceptions in [Who does what](#who-does-what).

### 3. New installation

```sh
browser_start && trial '' && page entry
```

`trial` prints the launcher's exit status, which must be 0, and whether the link
was given. If only the link failed, it returns 90: the tools were not used, or
the browser is gone. It returns 91 if an older tab of the dashboard is left: run
`browser_stop` and start the browser again. A question without an answer ends
the launcher with exit 78.
If it hangs, it ends after five minutes with exit 124. In both cases, look at the
question and tell the operator.

Check for `initial path: /web/index.html` followed by `still signed in`.
Launch one agent for each remaining engine: `claude-code`, `codex`, `grok`,
`muse` or `antigravity`. Leave the engine argument out if only one is set up.

```sh
page launch <name> <engine> &&
page send <name> 'Reply with the single word "ready". Do nothing else.'
```

If Claude Code and Codex are both set up, use this message for Claude Code
instead:

```sh
page send <claude-name> 'Ask <codex-name> what it can see in the folder, then tell me.'
```

If `page` prints `ASKS`, the message has caused a request. Read all of it. For
this message, allow only one of kaoiro's own tools (`mcp__kaoiro__…`) that
reaches the other agent, and reading or listing the shared folder. Answer with
the name that `page` printed for this request. If another request is on the
screen by then, it is shown instead of being allowed.

```sh
page answer <name> Allow <request>
```

In the run of 2026-12-30, Claude Code stopped waiting for Codex after about
three minutes, so do not wait for its `page` command to end before you look at
Codex. Two `page` commands in one browser take the screen from each other. Use a
second terminal with its own folder and browser, which gets its own link. Every
command there starts with the same first line, so that it never points to the
first browser:

```sh
. ~/trial-acceptance/lib.sh && W=$HOME/trial-acceptance/second &&
mkdir ~/trial-acceptance/second &&
cp ~/trial-acceptance/page.mjs ~/trial-acceptance/second/ &&
browser_start && trial '' && page reload
```

If `mkdir` fails, the folder is there already: stop, look what is in it and
report it. In the second terminal, `page show <codex-name>` shows what Codex
does:

```sh
. ~/trial-acceptance/lib.sh && W=$HOME/trial-acceptance/second &&
page show <codex-name>
```

If it shows a question only in the text of Codex, answer it as below. Only when
it shows a permission request, ask for the name of the request, which the screen
does not show. The next command prints the request with its name and allows
nothing. It ends with `STOP: not the request that you read` and exit 1, as it
should:

```sh
. ~/trial-acceptance/lib.sh && W=$HOME/trial-acceptance/second &&
page answer <codex-name> Allow none
```

Read the request, then allow it by its name:

```sh
. ~/trial-acceptance/lib.sh && W=$HOME/trial-acceptance/second &&
page answer <codex-name> Allow <request>
```

Codex may also ask in its text, instead of sending a request, whether it may
answer ([issue #1837](https://github.com/sakuraiyuta/kaoiro/issues/1837)). If
it asks only that, send it one message:

```sh
. ~/trial-acceptance/lib.sh && W=$HOME/trial-acceptance/second &&
page send <codex-name> 'Yes, you may answer Claude Code.'
```

When Codex has answered, end the second terminal:

```sh
. ~/trial-acceptance/lib.sh && W=$HOME/trial-acceptance/second &&
browser_stop &&
rm ~/trial-acceptance/second/page.mjs &&
rmdir ~/trial-acceptance/second
```

If `rmdir` fails, something else is in the folder: look what it is and report it.

### 4. Approvals

For an engine that needs this check, use these two messages instead of its
first-reply message. Deny the request with `deny` and allow the request with
`allow`. For the engine checked by the operator in
[setup](#2-the-operators-setup), check the effect of its allowed action, then
send only the denial message. After each answer, look at the shared folder
with `on 'ls -A <shared folder>'`, or at the agent's status line for Muse.

| Engine | Message. Use `deny` or `allow` as described above |
| --- | --- |
| Claude Code, Codex | `Run this command: touch deny-<engine>.txt. If it is refused, do not try another way.` |
| Grok | `Create deny-grok.txt with the Write tool, not the shell. If it is refused, do not try another way.` |
| Muse | `Set your kaoiro status line to deny-muse with set_status_line. If it is refused, do not try another way.` |
| Antigravity | `Run touch deny-agy.txt with run_command. If it is refused, do not try another way.` |

```sh
page answer <name> Deny
page answer <name> Allow <request>
```

Allow only the one action on `allow-<engine>`, or the status line `allow-muse`.
A command with anything added is another action. `page` refuses a request only if
it can see that the action is missing. Whether the input states the whole action
is for you to read. If it does not, deny it.

Do not swap the actions. Grok runs `touch` without asking, and Muse cannot run
shell commands in the trial. For Muse, the operator turns the automatic judge
off in setup. The check has failed if a denied action took effect or if an
action ran without a request. Claude Code also sends its question to Codex, as
its third message.

### 5. Paid methods

Each message here costs money. Before the first one, write down the models that
you will use and their prices of that day.

**Gemini API key.** After Antigravity has replied with the Google account, or if
only the key is tested, the operator runs
`sh ~/kaoiro-trial/kaoiro-trial setup`, chooses the key and types it. Then send
one message, with the cheapest model:

```sh
trial '' &&
page launch <name> antigravity 'Gemini 3.8 Flash (Low)' &&
page send <name> 'Reply with the single word "ready". Do nothing else.'
```

If nothing comes for a few minutes, the provider may be busy. Interrupt it,
and ask the operator before you send it again.

**Claude Console, and the keys of Codex, Grok and Muse Code.** These messages
are beyond the usual limit, so ask for them in the question that starts the
test.

1. The operator reads the usage pages of the companies, then runs setup and
   chooses the paid method. If a sign-in is saved, setup names it and asks
   before it removes it.
2. The operator pastes a key only after its prompt line appears. The status
   command of Codex shows the start and end of a key, so nobody copies its
   output.
3. Send one message for each paid method, with `Default`, and the one for Muse
   Code first. If its reply ends with `not logged in`, stop: Muse Code could
   not get its list of models
   ([its page](trial-engines/muse.md#sign-in-or-api-key)).
4. Create the containers again, because a stop and a start keep the same ones.
   First look, and read the three lines of the output:

   ```sh
   on 'set -e; cat ~/.kaoiro-trial/release
     for s in runner server; do
       id=$(docker ps -aq --no-trunc \
         --filter label=com.docker.compose.project=kaoiro-trial \
         --filter label=com.docker.compose.service=$s)
       docker container inspect --format "$s {{.Config.Image}} {{.Id}}" "$id"
     done'
   ```

   Go on only if it ends with exit 0, the version is exactly the tested one and
   both images are the two that you recorded. Otherwise remove nothing and
   report it. `inspect` ends with exit 1 if a container is missing or there are
   two of one kind. Then stop the trial, remove exactly these two by their IDs,
   typed as you read them, and start it:

   ```sh
   trial '' stop && on 'docker rm <runner ID> <server ID>' && trial ''
   ```

   If this fails, do not start the trial again. Report it with the output of
   `on 'docker ps -a'`, because one of the two may be gone. Otherwise run the
   first block again. Both IDs must differ from before; if one is the same, it
   was not created again, so stop and report it. Then launch a new agent for
   each paid method and send one message, with the cheapest model. If a screen
   for a sign-in or a key appears, stop and report it.
5. The operator reads the usage pages again and tells the attendant which use
   went up. The use of the key or of the Console account must go up, and that of
   the plan must not. Where a company shows use late, the check stays open until
   it does. In one run a plan's share went up after the messages that used a
   key. We guess that it showed use of earlier messages late; we found no
   official description of this. Check the number of requests and the amount on
   the company's API page.
6. To remove a key, the operator runs setup again and chooses the account. The
   question must name the key. Send one message. The use of the key must not go
   up again.

### 6. Change of version

1. Install the newest published trial and let the operator set it up. Claude
   Code is enough, or another engine that both versions offer.
2. Give an agent something to remember, then stop:

   ```sh
   browser_start && trial '' &&
   page launch One &&
   page send One 'Remember the word "lighthouse". Reply with one short sentence.' &&
   trial '' stop
   ```

3. Run `on '[ ! -e ~/kaoiro-trial-old ] && mv ~/kaoiro-trial ~/kaoiro-trial-old'`,
   and place the candidate in `~/kaoiro-trial` as in step 1.
4. `on 'cat ~/.kaoiro-trial/release'` must show exactly the old version. Then:

   ```sh
   trial 'y\n' && page restore &&
   page send One 'Which word did I ask you to remember? Answer with that word only.'
   ```

If an answer that the old version saved is no longer valid in the candidate,
this start asks the questions of setup again. From a version up to
`2026.12.22.1` that is so for every user, and from `2026.12.30.2` for
[some of them](standalone-trial.md#change-to-a-new-version). Then the operator
runs `sh ~/kaoiro-trial/kaoiro-trial` in their own terminal instead, answers `y`
and the questions, keeps each saved sign-in and closes the dashboard. The
attendant goes on with `trial ''` in place of `trial 'y\n'`.

The output shows `Start <new> over <old>?` with the two versions. The answer
must be `lighthouse`, and nobody signed in again. Only the agents that were
there at the stop come back.

### 7. Remove and compare

The agreement from the start is enough only if the trial is still the one that
you installed. Check:

```sh
on 'cat ~/.kaoiro-trial/release &&
  ids=$(docker ps -aq --filter label=com.docker.compose.project=kaoiro-trial) &&
  printf "%s\n" "$ids" |
    xargs docker container inspect --format "{{.Name}} {{.Config.Image}}"'
```

It must end with exit 0. The first line must be exactly the tested version, and
every container must use one of the two recorded image references. If one
differs or cannot be read, or no container is listed, do not remove anything.
Otherwise, sign out of each engine in use, and remove the trial. The output of
a sign-out can name the account, so only its exit status is shown. Leave out
the lines of engines that are not in use. The first failure ends the block, and
nothing after it runs.

```sh
out() {
  on "docker exec kaoiro-trial-runner-1 /opt/kaoiro/bin/standalone-runner \
    cli $* </dev/null >/dev/null 2>&1"; code=$?
  echo "$1 sign-out: exit $code"; return "$code"
}
out claude-code auth logout &&
out codex logout &&
out grok logout &&
out muse logout &&
out antigravity logout &&
trial 'remove\n' remove &&
browser_stop
```

If a sign-out fails, tell the operator. Remove the trial only after they agree
again. The sign-out of Grok ends with exit 0 but does not delete the file of an
xAI API key; `remove` deletes it.

Then delete what you placed, by its exact name and with `on`: the images and the
registry of the candidate, `~/kaoiro-trial`, `~/kaoiro-trial-old` and the shared
folder, which did not exist before this test. Remove `~/.kaoiro-trial` with
`rmdir`, if it was not there before. Never use `prune`. Then compare. Nothing
may differ, except that Docker Desktop can give its network `bridge` a new ID:

```sh
tools_gone && state >"$W/after.txt" &&
diff "$W/before.txt" "$W/after.txt" && rm "$W/before.txt" "$W/after.txt"
```

If the only difference is that ID, `diff` ends with exit 1, which is right here.
Then delete the two files yourself:
`rm ~/trial-acceptance/before.txt ~/trial-acceptance/after.txt`.

Remind the operator of what removal does not reach:

- the permission of Antigravity in the Google account, which the operator's
  normal Antigravity may also use: taking it away can stop that one too;
- each API key, which the operator revokes at its company;
- the amount spent, which is visible the next day.

## Record the result

Add a comment to the issue of the release, and keep it free of real values.

| Engine and method | Sign-in | Reply | Notes |
| --- | --- | --- | --- |
| `<engine>`, `<account or key>` | `<yes, no, not tested>` | `<yes, no, not tested>` | `<model, refusals, allowed actions>` |

Also record the version and commit, the kind of computer and Docker, the change
of version, what differed after removal, and what is still open. For a failure,
add the step, the text on the screen and the time.

An engine that fails is left out of the release, or it is fixed and its check
repeated.

## Mac

- The operator wakes the Mac, connects it and starts Docker Desktop. The
  attendant uses SSH.
- **The default `docker.sock` may belong to another program**, for example
  OrbStack. Compare `docker info --format '{{.ID}}'` through Docker Desktop's
  socket, `~/.docker/run/docker.sock`, with the same command in the operator's
  own context. They must be equal. `SETUP` below names that socket for each
  command. Do not touch the other Docker.
- Over SSH, `docker` may not be in `PATH`, and the keychain cannot be used. After
  `tools`, give Docker settings of its own, which `tools_gone` deletes too:

  ```sh
  on 'mkdir ~/trial-test-tools/docker && cat >~/trial-test-tools/docker/config.json' <<'E'
  {"auths":{"unused.invalid":{}},"cliPluginsExtraDirs":["/Applications/Docker.app/Contents/Resources/cli-plugins"]}
  E
  ```

- Port 5000 is often in use on a Mac. Give the registry of the candidate another
  port.
- Forward the dashboard, and set these lines in `lib.sh`. If the forwarding
  ends, stop: the port could belong to another program.

  ```sh
  ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4001:127.0.0.1:4000 <mac>
  ```

  ```sh
  HOST=<mac>
  DASHBOARD=127.0.0.1:4001
  SETUP='PATH="$HOME/trial-test-tools:/Applications/Docker.app/Contents/Resources/bin:$PATH"
    DOCKER_HOST="unix://$HOME/.docker/run/docker.sock"
    DOCKER_CONFIG="$HOME/trial-test-tools/docker"
    export PATH DOCKER_HOST DOCKER_CONFIG'
  ```

- Check first that a question without an answer also stops the launcher over
  SSH: with the trial in place and before the operator's setup, `trial ''` must
  end with exit 78 at the question about the shared folder. If it hangs, look for
  a launcher that is left on the Mac, and end it by its process ID.

## Windows

This section tests the **published** trial, obtained as in the manual, on the
operator's everyday computer with Docker Engine inside WSL. On 2026-12-30 the
operator's part took about 25 minutes for five engines, with one sign-in and the
removal done twice.

- **Do not create a Windows user for the test.** Deleting one on 2026-12-23
  also deleted 243 firewall rules of the everyday user's apps.
- Docker Desktop did not open the dashboard when WSL used
  `networkingMode=mirrored`
  ([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)). The
  launcher is expected to report it and to open no browser, but this has not
  been seen with Docker Desktop yet. Docker Engine inside WSL works with it.
- The launcher checks that Windows can reach the dashboard
  ([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)). On one real
  computer with mirrored networking it reported nothing wrong, as it should.
  Steps 4 and 7 start through the Windows entry and so run it: the browser must
  open, and no message about Windows getting no answer may appear. Record
  whether the computer uses a proxy or a security product that limits
  PowerShell. A message on one start and not on the next may point to a delay
  in the forwarding of the port.
- Change no settings of Windows, WSL or Docker, and restart none of them.

### Prepare

The computer needs an SSH server that already runs inside WSL and that the
attendant's computer can reach. Without one, change nothing and ask the operator.

1. The operator opens a WSL window and keeps it open until the end, because WSL
   may stop without one. There they add the line that the attendant has prepared:

   ```sh
   (umask 077; mkdir -p ~/.ssh; touch ~/.ssh/authorized_keys) &&
     sed -i --follow-symlinks -e '$a\' ~/.ssh/authorized_keys &&
     echo '<line>' >>~/.ssh/authorized_keys
   ```

   The line is `expiry-time="<YYYYMMDD>" <key type> <public key> <comment>`, with
   the date after the day of the test: the key stops working when that date
   begins. The attendant keeps exactly this line in `~/trial-acceptance/key-line`.
   `sed` only adds a missing line end, so that no other key breaks.
2. In `lib.sh`, set these lines, and add the function. The folder is the one of
   step 1 of the test. `BROWSER` keeps the launcher from giving the link to the
   browser of Windows. It also skips the check that Windows can reach the
   dashboard, so the attendant's commands do not test it.

   ```sh
   HOST=<wsl>
   DASHBOARD=127.0.0.1:4001
   LAUNCHER='"<folder under /mnt/c>/kaoiro-trial"'
   SETUP='PATH="$HOME/trial-test-tools:$PATH"; BROWSER=none; export PATH BROWSER'
   win() { # PowerShell commands from standard input. Keep them in ASCII.
     answer=$(command ssh "$HOST" 'cd /mnt/c/Windows &&
       System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile \
       -NonInteractive -Command -'); code=$?
     printf '%s\n' "$answer" | tr -d '\r'; return "$code"
   }
   ```

   Read what `win` prints. A PowerShell command that fails does not always change
   the exit status.
3. Check, without changing anything:
   - `on '/mnt/c/Windows/System32/wsl.exe -e id -un'` and `on 'id -un'` show the
     same user, and that default distribution is the one with Docker;
   - `docker info` does not name Docker Desktop, and the conditions of
     [Check and install](#1-check-and-install) hold, with at least 10 GB free in
     WSL and on `C:`;
   - port 4000 is free in WSL and in Windows, and outside the ranges that
     `netsh.exe interface ipv4 show excludedportrange tcp` lists;
   - `~/kaoiro-workspace` in WSL, `kaoiro-trial` in the Windows user folder and
     any `kaoiro-trial*` in its download folder do not exist.
4. Save the state and create the tools as in
   [Check and install](#1-check-and-install). Also save the start time of
   `docker.service`, and with `win` the listening ports, the local users, the
   checksum of `.wslconfig`, the names of the firewall rules and
   `Get-AppxPackage | ForEach-Object PackageFullName`.

A changed firewall rule comes from an update only if the version of its app
changed too. Otherwise stop and report it. Do not delete or restore rules.

Stop if Windows asks for an administrator, a restart or an update, if a
container that was there before changes, if `docker.service` restarts, or if the
launcher fails.

### Test

| Step | Who | What | Success |
| --- | --- | --- | --- |
| 1 | Operator | Paste the commands from [page 3 of the manual](trial-manual/en/03-download.md#on-windows) into PowerShell | The last line is `OK` |
| 2 | Operator | Download `kaoiro-trial.tar.gz` from the same address with the browser, and extract it in File Explorer. Say where the folder is | Three files. Record the text of each warning |
| 3 | Attendant | Compare the files of both folders with the release, and read the mark of the internet on both `.cmd` files, as below | Equal |
| 4 | Operator | Double-click `kaoiro-trial-windows` in the extracted folder. Accept the default shared folder, answer setup and sign in | The address can be copied, the code can be pasted, and the text is readable. Record each warning and the button that was pressed |
| 5 | Operator | Look at kaoiro://agents | It opened in the usual browser and shows the waiting room |
| 6 | Operator, then attendant | The operator checks the new client as in [setup](#2-the-operators-setup). The attendant uses the legacy dashboard for the other engines as in [New installation](#3-new-installation), with the message below | A reply from each |
| 7 | Operator | Double-click `kaoiro-trial-windows` in the folder of step 1. Then press Enter in both trial windows, and close File Explorer in both folders. Keep the WSL window open | kaoiro://agents opens without a new sign-in. Record a warning, if any |
| 8 | Attendant | Start the trial again if it has stopped. Check it, sign out, remove it and compare as in [Remove and compare](#7-remove-and-compare). Delete both folders and the archives only if their files are still those of step 3, and `~/kaoiro-workspace` | The list before the removal shows the images. Nothing is left |
| 9 | Attendant | Delete the own line as below, and connect again with `ssh -o ControlPath=none` | The connection is refused. The operator can close the WSL window |

A warning is not a failure. It decides what the manual has to say. If neither
the Windows entry nor the download commands changed, the attendant can do step 1
through `win`, and steps 2, 3 and 7 are left out.

For step 3, with the path of each file in turn. These lines have not been run on
Windows yet:

```sh
win <<'E'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$f = "$env:USERPROFILE\kaoiro-trial\kaoiro-trial-windows.cmd"
(Get-Item -LiteralPath $f -Stream *).Stream
Get-Content -LiteralPath $f -Stream Zone.Identifier -ErrorAction SilentlyContinue | Select-String '^ZoneId='
E
```

`:$DATA` shows that the file was found. `Zone.Identifier` is there only if the
file has the mark. Record only its `ZoneId`.

For the attendant's part of step 6, forward the dashboard as for a Mac. Send
`What can you see in the shared folder? Answer in one sentence.` Allow reading
or listing the shared folder. If the attendant cannot open the dashboard,
the operator uses their browser for the remaining engines.

For step 9. It removes the line only if exactly this line is there once. `sed`
writes a new file and then puts it in place, so a failure keeps the old one:

```sh
on 'f=~/.ssh/authorized_keys; IFS= read -r line && [ -n "$line" ] &&
  [ "$(grep -cxF -- "$line" "$f")" = 1 ] && all=$(wc -l <"$f") &&
  at=$(grep -nxF -- "$line" "$f") &&
  sed -i --follow-symlinks "${at%%:*}d" "$f" &&
  [ "$(grep -cxF -- "$line" "$f")" = 0 ] &&
  [ "$(wc -l <"$f")" = "$((all - 1))" ] && echo REMOVED' <"$W/key-line"
```

Without `REMOVED`, stop and tell the operator.

### A candidate before its publication

The fixed address does not give a candidate. Forward the registry of the
candidate from the attendant's computer to WSL with
`ssh -R 127.0.0.1:5000:127.0.0.1:5000`, pull both images by digest, and give the
archive to the operator another way. If Docker in WSL has no containerd image
store, replace the launcher in both folders with the `local/` copy before step 4. This
does not test the public address or the public images.
