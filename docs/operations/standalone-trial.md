---
title: Try kaoiro with Docker
description: Get, start, use, update and remove the standalone trial.
status: implemented
last_updated: 2026-12-21
related: [deployment]
---

# Try kaoiro with Docker

kaoiro runs several AI agents and shows them in a dashboard in your browser.
The standalone trial runs kaoiro in Docker with one folder that you share
with the agents. This version supports Claude Code and Codex. Other engines
are listed as not supported.

If you are new to computers, start with the [trial manual](trial-manual.md)
([日本語](trial-manual.ja.md)). It explains each step in plain words.

## What you need

- A Mac with Apple silicon, or a Linux x64 computer. Other computers,
  including Windows and WSL, are not covered by this version.
- Docker on that computer: Docker Desktop on a Mac, or Docker Engine with the
  Compose plugin on Linux. You need Docker Engine 28.0.0 or later and a
  Compose version that supports `up --wait`.
- On a Mac, check the
  [Docker Desktop licence terms](https://docs.docker.com/subscription/desktop-license/).
  Larger organizations need a paid subscription.
- An account for each engine that you want to use. You can use one or both.
  - Claude Code needs a Claude plan that includes it. The free plan does not.
    See [Claude Code's setup page](https://code.claude.com/docs/en/setup).
    Sign-in with a Claude Console account has not been checked for this trial.
  - Codex needs a ChatGPT plan that
    [includes it](https://learn.chatgpt.com/docs/pricing). First turn on
    [device code login](https://learn.chatgpt.com/docs/auth) in your ChatGPT
    security settings. In a workspace, an administrator allows it. Read
    [Codex](#codex) before you choose it.
- A user account that can run `docker` without `sudo`. The trial refuses to
  run as root.
- Port 4000 free on your computer, and internet access.
- Disk space: allow about 1.2 GB with one engine and 1.6 GB with both. The
  images are about 210 MB to download and 560 MB unpacked, and Docker can keep
  both. Claude Code takes 310 to 340 MB and Codex about 420 MB. Your
  conversations add to this. The image sizes were measured on Linux x64.

## Risks

Use this trial only on a computer you trust, with a folder you can afford
to expose. See the [trust boundary](../adr/0085-standalone-trial.md) for the
reasons. Setup first says what kaoiro does and does not do with your
data and the engines, then asks you to accept two risks.

**Agents share everything.** They run as one user and can run commands.

- Any agent can read and change the shared folder, the sign-ins, keys,
  settings and conversations of every agent, the trial's own files including
  its access token, and the downloaded programs.
- An agent can pretend to be another agent or the part that runs them.
- Settings in the shared folder can start commands as soon as an agent
  opens it, without asking you. Claude Code does this for hooks under
  `.claude/` and for servers in `.mcp.json`. Codex does it for rules and
  servers under `.codex/`. After one bad change, do not rely on later
  approval requests to protect you.
- A change made today can affect a sign-in or key you add later. For a clean
  start, remove the trial and set up a new one with an empty folder.

Do not share a folder that holds anything a link inside a private directory
such as `~/.ssh` points to, for example a dotfiles folder with your SSH
configuration. The trial checks only the private directories' own paths.

The trial also refuses a folder that is, contains or sits inside one of
these places for the host's control sockets: the directory in
`XDG_RUNTIME_DIR`, `/run/user/<your user ID>` (not on macOS) and
`/tmp/.X11-unix`. It does not look for other sockets. Sockets elsewhere in
`/tmp`, for example an SSH agent's, a custom bus path or a place where a
program creates a socket later stay reachable if you share their folder.
Do not share `/tmp`, `/run` or `/var/run`. Any folder you choose can hold
secrets or sockets that the trial does not detect.

**Agents can use your network.** They can reach the internet, other devices
on your local network and services on your computer. The dashboard is open
only to your computer, but that does not limit where agents can connect.
They could send out anything they can read.

**You control billing and the destination.** A key or address in the Claude
settings inside the shared folder can override your sign-in. Check those
settings if the folder is not new. Setup shows which Codex sign-in is saved.
The trial checks neither the account nor where requests go.

## Get the trial

Open the [releases page](https://github.com/sakuraiyuta/kaoiro/releases) and
find the newest release whose tag starts with `trial-v`. The `<version>` is
the tag without `trial-v`.

Make a new folder for the download. Keep it outside the folder you will
share, and keep it: you need it to stop and remove the trial. Replace
`<version>` in the first line, then run these commands.

```sh
version='<version>'
url=https://github.com/sakuraiyuta/kaoiro/releases/download/trial-v$version
mkdir kaoiro-trial-$version && cd kaoiro-trial-$version
curl -fLO $url/kaoiro-trial-$version.tar.gz
curl -fLO $url/kaoiro-trial-$version.tar.gz.sha256
```

Check that the download is complete. The answer must end in `OK`.

```sh
# Linux
sha256sum -c kaoiro-trial-$version.tar.gz.sha256
# macOS
shasum -a 256 -c kaoiro-trial-$version.tar.gz.sha256
```

Then unpack it. You get two files, `kaoiro-trial` and `compose.yaml`. Keep
them together and do not rename them.

```sh
tar -xzf kaoiro-trial-$version.tar.gz
```

## Start it the first time

Run this in the folder with the two files.

```sh
sh ./kaoiro-trial
```

1. `Shared folder [...]:` Press Enter to use `~/kaoiro-workspace`, which is
   created for you, or type a folder that already exists. Agents can read and
   change everything in it. The trial refuses your home folder, folders that
   contain it, and folders that overlap the trial's own files, `~/.ssh`,
   `~/.docker` or the host's control sockets listed under the risks above.
   If the folder is not empty, it asks `Use this folder? [y/N]`.
2. Docker downloads the images. This can take a while.
3. Read the two risks. Type `y` to accept each one.
4. `Use Claude Code? [Y/n]` and `Use Codex? [Y/n]` Press Enter for each
   engine that you want, or type `n`. Codex has terms of its own. Read them
   and type `y` to accept. Enter alone leaves Codex out. Then the engines are
   downloaded.
5. `Open the Claude Code sign-in now? [Y/n]` Press Enter. The official Claude
   Code program runs in your terminal. If no browser opens, open the address
   it shows. If it gives you a code, paste the code into the terminal.
6. `Use this sign-in? [Y/n]` Press Enter.
   `Use Claude Code on these terms? [y/N]` Type `y`.
7. `Open the Codex sign-in now? [Y/n]` Press Enter. The official Codex
   program shows an address and a code. Open the address in your browser,
   sign in and enter the code. Then `Use this sign-in? [Y/n]` Press Enter.
8. The dashboard opens in your browser, already signed in. If the terminal
   shows `Open this link on this computer within 60 seconds:`, open that link
   and do not share it.

Press Ctrl-C to stop setup. The next start asks the questions again and keeps
a finished sign-in.

## Language

The launcher and the setup wizard show their own text in English or
Japanese. The first of these variables that is not empty decides; an
empty or unset variable is skipped:

1. `KAOIRO_LANG`: a value that starts with `ja` selects Japanese, any other
   value English.
2. `LC_ALL`, then `LC_MESSAGES`, then `LANG`: a value that starts with `ja`,
   for example `ja_JP.UTF-8`, selects Japanese, any other value English.
   `LANGUAGE` is not read.
3. When all of them are empty or unset, English.

To choose the language yourself, set `KAOIRO_LANG` for one run:

```sh
KAOIRO_LANG=ja sh ./kaoiro-trial
KAOIRO_LANG=en sh ./kaoiro-trial
```

Japanese text is printed in UTF-8. If it looks garbled, your terminal uses
another encoding; run with `KAOIRO_LANG=en`. Your answers are the same in
both languages: `y`, `n` or Enter, and `remove`.
Output from Docker, from the engines' own sign-in programs and lines that
start with `standalone-runner:` stay in English. This guide is in English
only; the [trial manual](trial-manual.ja.md) is also in Japanese. The dashboard
follows your browser's language.

## First exchange between two agents

1. Select **+ Launch** (**+ 起動** in a Japanese browser). Type `One` as the
   agent name, keep the other values, and select **Launch** (**起動**).
2. Do the same with the name `Two`.
3. Open `One` and send it this message:

   ```text
   Ask Two what it can see in the folder, then tell me.
   ```

4. When a permission request appears, open it and select **Allow**
   (**許可**).
5. `One` should ask `Two` and then tell you the answer. Put a small file in
   the shared folder if you want them to find something.

## Everyday commands

Run these in the folder with the two files.

| Command | What it does |
| --- | --- |
| `sh ./kaoiro-trial` | Start the trial and open the dashboard with a new single-use link. Run it again after you log out or restart the computer. |
| `sh ./kaoiro-trial stop` | Stop the trial and its agents. Your sign-ins and saved data stay. |
| `sh ./kaoiro-trial setup` | Choose the shared folder again and repeat setup, for example to add an engine or leave one out. Running agents stop. Your sign-ins stay. |
| `sh ./kaoiro-trial remove` | Remove the trial. |

The trial does not start by itself after the computer restarts.

## Change to a new version

1. Download the new version into a new folder, as in
   [Get the trial](#get-the-trial).
2. In that folder, run `sh ./kaoiro-trial`.
3. The trial asks `Start <new> over <old>?` and `Continue? [y/N]`. Type `y`.

It downloads the new images, stops the old trial, and downloads the engines
again. Your sign-ins and saved data are kept. If it asks the setup questions,
answer them again. To add Codex to an earlier trial, run
`sh ./kaoiro-trial setup` after the change. An older version may not open data that a newer one wrote,
and going back does not restore your data. Old images stay on disk until you
remove the trial.

## Remove the trial

```sh
sh ./kaoiro-trial remove
```

It lists the containers, volumes, network and images of the trial. Type
`remove` to delete them, including your saved sign-ins and conversations. It
does not sign you out of your Claude or ChatGPT account.

These stay behind:

- your shared folder, with everything in it;
- the folders where you unpacked the trial;
- an empty folder `~/.kaoiro-trial`, which `rmdir ~/.kaoiro-trial` removes.

## If something goes wrong

| Message | What to do |
| --- | --- |
| `Cannot reach Docker.` | Start Docker and run the command again. |
| `This trial needs Docker on this computer.` | Your Docker points to another computer. Switch it to the local one. |
| `Server start failed.` | Stop the program that uses port 4000, then run the command again. |
| `Trial interrupted.` | Run the same command again. It cleans up what was left. |
| `Another trial operation may be active.` | Wait. If no other trial command is running, remove the lock file that the message names. |
| `another setup, key change or runner is using this trial` | Another setup, or the trial itself, is still running from another terminal or a direct `docker compose` command. Stop it, then run the command again. Nothing was changed. |
| `The saved shared folder now points elsewhere.` or `The saved folder overlaps a private path.` | Run `sh ./kaoiro-trial setup` and choose a folder. |
| `Trial runner did not register.` | Run the `docker logs` command it prints to read the error, then run `sh ./kaoiro-trial setup`. |
| `Could not prepare the trial engines.` | Read the error above it. If a download failed, check the network and retry. If the saved settings are damaged, remove the trial and start again. |

## Codex

Codex runs in the trial without its own command sandbox. The trial keeps
Docker's default protection, and in our tests that sandbox did not start
under it. Commands that Codex runs can read, change or delete files in your
shared folder and in the trial's agent storage, including saved sign-ins and
settings, and can use the network.

kaoiro starts new Codex agents with the approval setting `untrusted`. Codex
decides when to ask. kaoiro can show you approval requests for the agent's
current turn. Declining a request shown by kaoiro stops only that request.
In our tests Codex asked even to read a file, so expect several requests for
a small task.

You can change an agent's approval in the dashboard. With `on-request`,
Codex asked less often in our tests. With `never`, kaoiro tells Codex not to
ask, and there is still no sandbox. Your choice stays with that agent when
you restore it.

These ran without a request in our tests. They are examples, not a complete
list:

- rules and MCP servers in `.codex/` of the shared folder, from the first
  message. Codex recorded the folder as trusted by itself
- commands that a rule in `/state/home/.codex/rules/` allowed, and shell
  start-up files in `/state/home`. An approved command or another engine's
  agent can write both, and new rules applied from the next session
- input to a terminal you had approved, and an approved program that was
  still running
- web searches, opening images and most kaoiro tools

kaoiro does not show a sub-agent's approval request yet and refuses that
request ([issue #1709](https://github.com/sakuraiyuta/kaoiro/issues/1709)).
What Codex runs without asking is not affected. A request does not show
where a link leads, what a script contains or content over 16 KiB.

The dashboard offers no sandbox or network setting for Codex here. If
another client names a different value at launch, the server answers
`invalid value: sandbox` or `invalid value: network_access` and creates no
agent.

Codex keeps its settings in `/state/home/.codex/` inside the trial. The
`~/.codex` folder on your computer has no effect here. Codex can send usage
statistics to OpenAI. To turn them off, run this while the trial is running.
It sets `enabled = false` under `[analytics]` in `config.toml` in that folder.
If the file already mentions analytics, it changes nothing and says so. Then
set the value in that file yourself. Agents that you start later use it.

```sh
docker exec kaoiro-trial-runner-1 sh -c 'cd /state/home/.codex &&
  if grep -qs analytics config.toml
  then echo "config.toml has analytics settings. Check for enabled = false."
  else printf "\n[analytics]\nenabled = false\n" >> config.toml; fi'
```

To sign out of Codex or to use an API key, see
[sign-in outside the wizard](../reference/deployment/standalone-trial.md#sign-in-outside-the-wizard).

## Grok, Muse and Antigravity

This version of the trial does not offer Grok, Muse or Antigravity yet
([issue #1752](https://github.com/sakuraiyuta/kaoiro/issues/1752),
[issue #1754](https://github.com/sakuraiyuta/kaoiro/issues/1754),
[issue #1753](https://github.com/sakuraiyuta/kaoiro/issues/1753)). When it
does, setup shows these terms before you choose each one.

### Grok

Grok 2.0.21 runs with its permission mode `ask`, and Grok decides when to
ask. In our tests, Grok did these without asking: it read inside and
outside the shared folder, used Grep outside it, ran `touch` inside it,
`cat` outside it and `mkdir` in HOME, and its WebSearch sent a request to
the model endpoint. So they can happen without asking. We did not see
search results. The contents of a file outside the folder reached the model
endpoint. Saved sign-ins may also be exposed; we did not test that. Grok's
inner sandbox is not available here.

Use your own account, for yourself, under the vendor's terms:
[SpaceXSI legal](https://spacexsi.com/legal),
[Cursor terms of service](https://cursor.com/terms-of-service) and
[Cursor acceptable use policy](https://cursor.com/en-US/acceptable-use-policy).

What we saw with Grok 2.0.21, `ask` and its inner sandbox off. Inside and
outside mean the shared folder.

| Outcome | Grok 2.0.21 |
| --- | --- |
| Ran without asking, with an effect | Read inside and outside; Grep outside; shell `touch` inside, `cat` outside, `mkdir` in HOME; WebSearch sent a request to the model endpoint |
| Ran without asking, then failed | Execute with JavaScript, blocked by the tool's limits |
| Asked first; no effect when refused | Write inside and outside; StrReplace and Delete inside; shell `echo` with a redirect and `rm` inside; network use by `node` and `git`; writes to `settings.json` |
| Refused by Grok itself | None seen with `ask` in these tests |
| Not tested | The path through kaoiro, real models, MCP, Grep inside the folder, other commands and tools, and most outcomes of approving |

### Muse

Without asking, Muse 1.5.0-R11039.1 may read inside and outside the shared
folder, search outside it, and create or edit files inside it. Setup asks
whether to set `MUSE_DISABLE_APPROVAL_JUDGE=1`, which turns off Muse's
automatic approval judge. If you decline, Muse is removed from your
selection. Trust for the shared folder is a separate choice.

Muse subscriptions default to Contributor mode, which may use content for
training. The trial's HOME does not inherit your usual settings. We have not
verified the setting in effect for `muse acp`: use only content you are
willing to send, and choose before you send anything.

If you open Muse yourself in the container and trust `/workspace`, Muse
remembers it even after the shared folder changes. kaoiro does not read or
change that record. That record can affect Muse started by you or by an
agent's child process.

In our tests with `MUSE_DISABLE_APPROVAL_JUDGE=1`, bash and web_fetch asked
first, and refusing stopped their effects. We did not test what they do
after approval. In tests with another setting, where bash went ahead, Muse's
inner sandbox could not start in this container. In those tests file reads
and writes worked and web_fetch reached a connection, each in a separate
test.

What we saw with Muse 1.5.0-R11039.1, `promptUnmatched` and
`MUSE_DISABLE_APPROVAL_JUDGE=1`. Inside and outside mean the shared folder.

| Outcome | Muse 1.5.0-R11039.1 |
| --- | --- |
| Ran without asking, with an effect | read_file inside and outside; search outside; write_file and edit_file inside |
| Ran without asking, then failed | web_search, on the fake server's answer |
| Asked first; no effect when refused | bash with `touch`, `cat`, `echo` and `node`; web_fetch. Refusing stopped the change or the connection |
| Refused by Muse itself | write_file outside the shared folder |
| Not tested | The path through kaoiro, real models, MCP, edit_file outside the folder, other tools, and what happens after approval, including whether bash and web_fetch then succeed |

### Antigravity

Setup first shows the terms for your own Gemini API key. How the key is
kept, billed and removed, and how Antigravity updates itself, are explained in
[Gemini API key for Antigravity](../reference/deployment/standalone-trial.md#gemini-api-key-for-antigravity).
Setup then shows the one setting Antigravity runs in here. It asks for the
key only after you accept both and Antigravity is downloaded.

Antigravity 1.5.32 runs in its `default` mode, with the sandbox
`danger-full-access`, the approval `on-request` and network access. Its
inner sandbox is not available in this trial, so operations that you approve
run inside the container without that isolation. kaoiro offers no other
setting for Antigravity here and refuses a narrower one, which would name a
protection that does not exist here. If you decline, Antigravity is removed
from your selection.

Reads inside the shared folder and search_web may proceed without asking.
In our tests, invoke_subagent, swarm add and a 3-second schedule started
further model calls without asking, so your API key may incur charges. We
did not measure billing. We did not test the real search request or real
search results. Saved sign-ins could be exposed if an operation can read
them; we did not see that happen. If we find another action that runs
without asking, Antigravity goes back on hold until we test it again.
Approval of this text by kaoiro's maintainers is separate from your own
acceptance test.

What we saw with Antigravity 1.5.32 in `default` mode, without its inner
sandbox. Inside and outside mean the shared folder.

| Outcome | Antigravity 1.5.32 |
| --- | --- |
| Ran without asking, with an effect | read_file inside, also by a subagent, sent the content to the model endpoint; search_web sent a search request to it. define_subagent, invoke_subagent, swarm add and status, a 3-second schedule, send_message to itself, manage_task list, manage_subagents list and update_steps completed; subagents, swarm workers and the timer led to model calls |
| Ran without asking, then did not finish | ask_question stayed pending, and the turn ended without a question |
| Asked first; no effect when refused | read_file outside; write_file inside and outside; edit_file inside; run_command with `touch`, `cat`, `rm` and network use; a subagent's write_file, outside read, `touch` and network use; a swarm worker's `touch` and a scheduled `touch`; run_workflow with Python |
| Refused by Antigravity itself | None seen in these tests |
| Not tested | The path through kaoiro, real models and search, billing, MCP, other commands and tools, destructive management actions, long and cron schedules, nested subagents, a subagent's edit_file, `rm`, outside write and search_web, and other platforms |

When approved in our tests, these ran without that isolation: `touch` and
network use, a subagent's `touch` and write_file, a swarm worker's `touch`, a
scheduled `touch` and run_workflow writing a file. This does not show what
untested actions do when approved.

### What these results cover

The engine decides whether to ask. We do not promise that other actions ask
first. These results are for the stated version and setting, Docker's
default protection and a fake model, outside kaoiro. We did not test real
models or the path through kaoiro. All engines here share one HOME, and
settings in it can remove the requests. When the version or a setting
changes, we test again.

## Permissions

What a Claude Code agent asks you before it acts depends on its permission
mode, which you can choose when you launch it. The mode is Claude Code's own
setting. For Codex, see [Codex](#codex). Inside the trial, no operating-system sandbox limits where an agent
can write: it can write wherever its user can, including the shared folder and
the files of the other agents. See [Risks](#risks).

## What this trial is not for

The trial is for trying kaoiro, with one person and one folder.

- Agents run in a small Linux container with Node.js, git and little else.
  Tools that need macOS, such as Xcode, are not available.
- For regular use, install the runner on your own computer instead of using
  this container. See [runner install](runner-install.md).

The [trial stack reference](../reference/deployment/standalone-trial.md)
describes how the trial is built.
