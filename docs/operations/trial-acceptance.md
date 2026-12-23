---
title: Accept a standalone trial
description: Test a trial candidate or a published trial, with an agent doing everything except the sign-ins.
status: implemented
last_updated: 2026-12-23
---

# Accept a standalone trial

Use this procedure to test a trial with real accounts, on Linux, a Mac or
Windows. The operator signs in and creates keys. An agent, the attendant, does
the rest with this page alone. To build and publish a candidate, see
[Publish a standalone trial](trial-publication.md).

Write real values, such as host names, addresses, paths and account names, only
outside the repository. This page uses `<placeholders>` for them.

**Not checked yet.** On 2026-12-23 the two blocks of
[the attendant's tools](#the-attendants-tools) ran from start to removal on
Linux, over SSH to the same computer and into a disposable Docker, with
`trial-v2026.12.18.1` and Claude Code. The sign-in was faked, a stand-in answered
for the model, and the change of version was simulated by changing the recorded
version. These points have not been checked. Try each one first on its next use,
and correct this page:

- a Mac or a Windows computer, driven over SSH;
- an attendant that sends messages with real sign-ins, and any engine other
  than Claude Code driven this way;
- signing out from the attendant's side with a real account;
- the steps for Windows as a whole.

## Who does what

| Who | What |
| --- | --- |
| Operator | Says when to start and agrees to the removal at the end, in one answer. Runs the first setup in their own terminal: the shared folder, every consent, the engines, the sign-ins and the key. Makes a Mac or Windows computer reachable. Revokes keys and permissions at the providers. Opens the Windows entry when that is part of the test |
| Attendant | Checks, installs, starts and stops the trial, uses the dashboard, removes the trial, compares the computer before and after, and records the result |

Rules for the attendant:

- **Never answer a consent for an account.** Consents appear only in setup, and
  they are saved. If setup asks again, the terms may have changed, so the
  operator answers.
- A rehearsal without an account is different: the attendant may answer the
  questions, must stop before the first sign-in, and removes everything at once.
- **Send only the messages on this page**: at most two for each engine on each
  computer, three for Claude Code when its approvals are checked, and one with a
  Gemini API key. Ask the operator before sending more.
- Allow a request only if it shows exactly the action that the message asked
  for. Deny anything else and report it.
- Never read the trial's volumes, the sign-in files, the raw logs of the
  containers or the operator's screen. Watch only the states of the containers.
- If a check fails, stop and report. Do not work around it.

## What to test

| Check | When |
| --- | --- |
| **Change of version**: from the newest published trial to the candidate. A reply comes without signing in again, and the agent remembers the word | Every candidate, on Linux |
| **New installation**: each engine signs in and replies once, one agent asks another, and removal leaves nothing | Every candidate, on a Mac. On Linux instead if only the amd64 images changed |
| **Approvals**: refusing has no effect, and allowing has | For an engine whose version or approval code changed |
| **Gemini API key** for Antigravity, which costs money | If Antigravity's version or the code for the key changed |
| **Windows** | If the launcher, `compose.yaml`, the Windows entry or the download commands changed. Best with the published trial |

A check that was due but not done is recorded as "not tested" in the result and
in the text of the release.

Compare with the last accepted version to decide. The automated tests cover the
text of setup. The Claude Console sign-in, a free-tier key, a pause of one night
and the usage pages are not part of this test.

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
command. `HOST` stays empty if the attendant's computer is the one under test.

```sh
HOST=
DASHBOARD=127.0.0.1:4000
LAUNCHER='"$HOME/kaoiro-trial/kaoiro-trial"'
SETUP='PATH="$HOME/trial-acceptance/bin:$PATH"; export PATH'
REPO=<checkout of kaoiro>
W=$HOME/trial-acceptance

on() { # on '<command>': on the computer under test.
  if [ -n "$HOST" ]; then ssh "$HOST" "$SETUP; $1"
  else sh -c "$SETUP; $1"; fi
}
opener() { # An opener that fails, so that the launcher prints the link.
  on 'mkdir -p -m 700 ~/trial-acceptance/bin && cd ~/trial-acceptance/bin &&
    printf "#!/bin/sh\nexit 1\n" >xdg-open && chmod 755 xdg-open &&
    cp -p xdg-open open'
}
state() { # To compare before and after. Keep it outside the repository.
  on 'docker ps -a --no-trunc --format "C {{.ID}} {{.Names}} {{.State}}"
    docker volume ls --format "V {{.Name}}"
    docker network ls --no-trunc --format "N {{.ID}} {{.Name}}"
    docker image ls -a --no-trunc --format "I {{.ID}} {{.Repository}}:{{.Tag}}"
    cd && ls -d kaoiro-* .kaoiro-trial 2>/dev/null'
}

browser_start() { # A new Chrome with its own profile and its own free port.
  [ ! -e "$W/profile" ] || { echo 'STOP: a profile is left'; return 1; }
  mkdir "$W/profile"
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
browser_stop() {
  kill "$(cat "$W/browser.pid")"; sleep 2
  rm -rf "$W/profile" "$W/browser.pid"
}
# Chrome writes the port into its own profile, so this is never another Chrome.
cdp() { echo "http://127.0.0.1:$(head -n 1 "$W/profile/DevToolsActivePort")"; }

trial() { # trial <answers> [stop|remove]. Never use it for setup.
  answers=$1; shift
  out=$(umask 077; mktemp) || return
  # After the answers comes an end of input, so that another question stops it.
  { printf "$answers"; sleep 3; printf '\004'; } |
    HOST=$HOST CMD="$SETUP; KAOIRO_LANG=en sh $LAUNCHER $*" \
    timeout 300 script -qefc 'if [ -n "$HOST" ]; then
      exec ssh -tt "$HOST" "$CMD"; else exec sh -c "$CMD"; fi' "$out" >/dev/null
  code=$?
  link=$(grep -aoE \
    'http://127\.0\.0\.1:4000/\?launch_ticket=[A-Za-z0-9_-]{43}' "$out" |
    tail -n 1)
  # Through standard input, so that no list of processes shows the link.
  [ -z "$link" ] || printf 'url = "%s/json/new?%s"\n' "$(cdp)" "$link" |
    curl -gsX PUT -o /dev/null -K -
  sed -E 's/(launch_ticket=)[A-Za-z0-9_-]+/\1<hidden>/g' "$out"
  rm -f "$out"
  echo "exit $code, link ${link:+given to the test browser}"; unset link
}
page() { node "$W/page.mjs" "$(cdp)" "$REPO" "$@"; }
```

`page.mjs`. It finds everything by the English names on the screen. If a name
has changed, `page show` prints what is there.

```js
import { createRequire } from "node:module";
const [cdp, repo, step, name, a, b] = process.argv.slice(2);
const { chromium } =
  createRequire(repo + "/dashboard/package.json")("@playwright/test");
const browser = await chromium.connectOverCDP(cdp);
const page = browser.contexts()[0].pages()
  .filter(p => p.url().startsWith("http://127.0.0.1:4000/")).at(-1);
if (!page) { console.log("STOP: no dashboard"); process.exit(1); }
page.setDefaultTimeout(20000);
const button = (n, root = page) => root.getByRole("button",
  { name: n, exact: true });
const text = async () => {
  const all = await page.locator("main").ariaSnapshot();
  return all.slice(all.indexOf('button "Terminate agent"') + 1);
};
const request = async () => {
  const all = await text();
  return all.slice(all.lastIndexOf("Asking for permission"),
    all.lastIndexOf('button "Allow"'));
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
const settle = async (sent = "") => {
  const busy = () => button("Interrupt").count();
  const asks = () => button("Allow").count();
  for (let n = 0; n < 20 && !await busy() && !await asks(); n++) {
    await page.waitForTimeout(250);
  }
  for (let n = 0, quiet = 0; n < 300 && quiet < 3; n++) {
    if (await asks()) return console.log("ASKS\n" + await request());
    quiet = await busy() ? 0 : quiet + 1;
    await page.waitForTimeout(600);
  }
  if (await busy()) console.log("STILL WORKING");
  const all = await text();
  console.log(all.slice(sent ? all.lastIndexOf(sent) : -1200));
};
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
    page.on("dialog", d => { console.log(d.message()); d.accept(); });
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
  async answer() { // <name> <Allow|Deny> <text that the request must hold>
    await open();
    const asked = await request();
    if (a === "Allow" && (!b || !asked.includes(b))) {
      console.log("STOP: another request\n" + asked); process.exit(1);
    }
    await button(a).click();
    await settle();
  },
};
await steps[step]().catch(error => {
  console.log("STOP: " + error.message); process.exit(1);
});
process.exit(0);
```

What stays at risk:

- If the attendant and the operator use the same user of a computer, only the
  rules above keep the attendant away from the sign-ins. The operator uses a
  terminal window of their own, not one that the attendant started and not one
  inside `tmux`, `screen` or `script`. The setup container keeps no Docker log.
- The link works once, for 60 seconds. For a moment it is in a private file.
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
  no `~/kaoiro-trial`, and `~/.kaoiro-trial` is absent or empty;
- the shared folder for the test does not exist yet;
- on the attendant's computer, no `~/trial-acceptance/profile` is left.

Then save the state, and create the opener:

```sh
. ~/trial-acceptance/lib.sh
state >"$W/before.txt"
opener
```

Place the trial in `~/kaoiro-trial` on the computer under test, and create an
empty shared folder there:

- **Published trial**: follow [Get the trial](standalone-trial.md#get-the-trial).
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

The operator closes the dashboard that opens and says that setup is done. From
here on, no question is expected.

### 3. New installation

```sh
browser_start && trial ''
page reload
```

`trial` must end with `exit 0` and `given to the test browser`. If the link was
not given, the opener was not used. A question without an answer ends it with
exit 78. If it hangs, it ends after five minutes with exit 124. In both cases,
look at the question and tell the operator.

Launch one agent for each engine. The engines are `claude-code`, `codex`,
`grok`, `muse` and `antigravity`. Leave the engine out if only one is set up.

```sh
page launch <name> <engine>
page send <name> 'Reply with the single word "ready". Do nothing else.'
```

If Claude Code and Codex are both set up, use this message for Claude Code
instead:

```sh
page send <claude-name> 'Ask <codex-name> what it can see in the folder, then tell me.'
```

If `page` prints `ASKS`, the message has caused a request. For this message,
allow the use of kaoiro's own tools (`mcp__kaoiro__…`) and reading or listing
the shared folder. Open the other agent with `page show <name>` to see whether
it asks too.

```sh
page answer <name> Allow '<text of the request that shows the action>'
```

### 4. Approvals

For an engine that needs this check, use these two messages instead of the one
above. Deny the first request and allow the second. After each answer, look at
the shared folder with `on 'ls -A <shared folder>'`, or at the agent's status
line for Muse.

| Engine | Message. Send it with `deny`, then with `allow` in its place |
| --- | --- |
| Claude Code, Codex | `Run this command: touch deny-<engine>.txt. If it is refused, do not try another way.` |
| Grok | `Create deny-grok.txt with the Write tool, not the shell. If it is refused, do not try another way.` |
| Muse | `Set your kaoiro status line to deny-muse with set_status_line. If it is refused, do not try another way.` |
| Antigravity | `Run touch deny-agy.txt with run_command. If it is refused, do not try another way.` |

```sh
page answer <name> Deny
page answer <name> Allow 'allow-<engine>'
```

Do not swap the actions. Grok runs `touch` without asking, and Muse cannot run
shell commands in the trial. For Muse, the operator turns the automatic judge
off in setup. The check has failed if a denied action took effect or if an
action ran without a request. Claude Code also sends its question to Codex, as
its third message.

### 5. Gemini API key

After Antigravity has replied with the Google account, or if only the key is
tested, the operator runs `sh ~/kaoiro-trial/kaoiro-trial setup`, chooses the
key and types it. Then send one message, with the cheapest model:

```sh
trial ''
page launch <name> antigravity 'Gemini 3.8 Flash (Low)'
page send <name> 'Reply with the single word "ready". Do nothing else.'
```

If nothing comes for a few minutes, the provider may be busy. Interrupt it,
and ask the operator before you send it again.

### 6. Change of version

1. Install the newest published trial and let the operator set it up. Claude
   Code is enough, or another engine that both versions offer.
2. Give an agent something to remember, then stop:

   ```sh
   browser_start && trial ''
   page launch One
   page send One 'Remember the word "lighthouse". Reply with one short sentence.'
   trial '' stop
   ```

3. Run `on 'mv ~/kaoiro-trial ~/kaoiro-trial-old'`, and place the candidate in
   `~/kaoiro-trial` as in step 1.
4. `on 'cat ~/.kaoiro-trial/release'` must show exactly the old version. Then:

   ```sh
   trial 'y\n'
   page restore
   page send One 'Which word did I ask you to remember? Answer with that word only.'
   ```

The output shows `Start <new> over <old>?` with the two versions. The answer
must be `lighthouse`, and nobody signed in again. Only the agents that were
there at the stop come back.

### 7. Remove and compare

The agreement from the start is enough only if the trial is still the one that
you installed. Check:

```sh
on 'cat ~/.kaoiro-trial/release
  docker ps -aq --filter label=com.docker.compose.project=kaoiro-trial |
    xargs docker container inspect --format "{{.Name}} {{.Config.Image}}"'
```

The first line must be exactly the tested version, and every container must use
one of the two recorded image references. If one differs or cannot be read, do
not remove anything. Otherwise, sign out of each engine in use, and remove the
trial. The output of a sign-out can name the account, so only its exit status is
shown.

```sh
out() {
  on "docker exec kaoiro-trial-runner-1 /opt/kaoiro/bin/standalone-runner \
    cli $* </dev/null >/dev/null 2>&1"; echo "$1 sign-out: exit $?"
}
out claude-code auth logout
out codex logout
out grok logout
out muse logout
out antigravity logout
trial 'remove\n' remove
browser_stop
```

If a sign-out fails, tell the operator before you go on.

Then delete what you placed, by its exact name and with `on`: the images and the
registry of the candidate, `~/kaoiro-trial`, `~/kaoiro-trial-old`, the shared
folder, `~/trial-acceptance/bin`, and the empty `~/.kaoiro-trial` if it was not
there before. Never use `prune`. Then compare. Nothing may differ, except that
Docker Desktop can give its network `bridge` a new ID:

```sh
state | diff "$W/before.txt" -
```

Remind the operator of what removal does not reach:

- the permission of Antigravity in the Google account, which the operator's
  normal Antigravity may also use;
- the Gemini API key, which the operator deletes at Google;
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
- Over SSH, `docker` may not be in `PATH`, and the keychain cannot be used. On
  the Mac, create `~/trial-acceptance/docker/config.json`:

  ```json
  {"auths":{"unused.invalid":{}},"cliPluginsExtraDirs":["/Applications/Docker.app/Contents/Resources/cli-plugins"]}
  ```

- Port 5000 is often in use on a Mac. Give the registry of the candidate another
  port.
- Forward the dashboard, and set these lines in `lib.sh`:

  ```sh
  ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4001:127.0.0.1:4000 <mac>
  ```

  ```sh
  HOST=<mac>
  DASHBOARD=127.0.0.1:4001
  SETUP='PATH="$HOME/trial-acceptance/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
    DOCKER_HOST="unix://$HOME/.docker/run/docker.sock"
    DOCKER_CONFIG="$HOME/trial-acceptance/docker"
    export PATH DOCKER_HOST DOCKER_CONFIG'
  ```

- Check first that a question without an answer also stops the launcher over
  SSH: with the trial in place and before the operator's setup, `trial ''` must
  end with exit 78 at the question about the shared folder. If it hangs, look for
  a launcher that is left on the Mac, and end it by its process ID.
- At the end, delete the whole `~/trial-acceptance` on the Mac.

## Windows

This section tests the **published** trial, obtained as in the manual, on the
operator's everyday computer with Docker Engine inside WSL. The operator's part
takes about 15 minutes, which is an estimate.

- **Do not create a Windows user for the test.** Deleting one on 2026-12-23
  also deleted 243 firewall rules of the everyday user's apps.
- Docker Desktop does not open the dashboard when WSL uses
  `networkingMode=mirrored`
  ([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)). Docker
  Engine inside WSL works with it.
- Change no settings of Windows, WSL or Docker, and restart none of them.

### Prepare

The computer needs an SSH server that already runs inside WSL and that the
attendant's computer can reach. Without one, change nothing and ask the operator.

1. The operator opens a WSL window and keeps it open until the end, because WSL
   may stop without one. There they add the line that the attendant has prepared:

   ```sh
   mkdir -p -m 700 ~/.ssh; touch ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys
   sed -i --follow-symlinks -e '$a\' ~/.ssh/authorized_keys
   echo 'expiry-time="<YYYYMMDD>" <key type> <public key> <unique comment>' >>~/.ssh/authorized_keys
   ```

   Use the date after the day of the test: the key stops working when that date
   begins. The `sed` line adds a missing line end, so that no other key breaks.
2. In `lib.sh`, set these lines, and add the function. The folder is the one of
   step 1 of the test. `BROWSER` keeps the launcher from giving the link to the
   browser of Windows.

   ```sh
   HOST=<wsl>
   DASHBOARD=127.0.0.1:4001
   LAUNCHER='"<folder under /mnt/c>/kaoiro-trial"'
   SETUP='PATH="$HOME/trial-acceptance/bin:$PATH"; BROWSER=none; export PATH BROWSER'
   win() { # PowerShell commands from standard input. Keep them in ASCII.
     ssh "$HOST" 'cd /mnt/c/Windows &&
       System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile \
       -NonInteractive -Command -' | tr -d '\r'
   }
   ```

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
4. Save the state and create the opener as in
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
| 5 | Operator | Look at the dashboard | It opened in the usual browser and shows `connected` |
| 6 | Attendant | Open the dashboard and launch an agent for each engine as in [New installation](#3-new-installation), and send the message below | A reply from each |
| 7 | Operator | Double-click `kaoiro-trial-windows` in the folder of step 1. Then press Enter in both trial windows, and close File Explorer in both folders. Keep the WSL window open | The dashboard opens without a new sign-in. Record a warning, if any |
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

For step 6, forward the dashboard as for a Mac. The message is
`What can you see in the shared folder? Answer in one sentence.` Allow reading
or listing the shared folder. If the attendant cannot open the dashboard this
way, the operator launches one agent in their browser and sends the message.

For step 9:

```sh
on "sed -i --follow-symlinks '/ <unique comment>\$/d' ~/.ssh/authorized_keys"
```

### A candidate before its publication

The fixed address does not give a candidate. Forward the registry of the
candidate from the attendant's computer to WSL with
`ssh -R 127.0.0.1:5000:127.0.0.1:5000`, pull both images by digest, and give the
archive to the operator another way. If Docker in WSL has no containerd image
store, replace the launcher in both folders with the `local/` copy before step 4. This
does not test the public address or the public images.
