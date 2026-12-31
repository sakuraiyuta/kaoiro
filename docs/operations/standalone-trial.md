---
title: Try kaoiro with Docker
description: Get, start, use, update and remove the standalone trial.
status: implemented
last_updated: 2026-12-31
related: [deployment]
---

# Try kaoiro with Docker

kaoiro runs several AI agents and shows them in a dashboard in your browser.
The standalone trial runs kaoiro in Docker with one folder that you share
with the agents. Setup lists each engine as available or not supported in
this version.

The trial is an early version that we plan to keep improving based on feedback;
send yours in a [new GitHub issue](https://github.com/sakuraiyuta/kaoiro/issues/new).

If you are new to computers, start with the
[trial manual](trial-manual/en/README.md) ([日本語](trial-manual/ja/README.md)).
It explains each step in plain words.

## What you need

- A Mac with Apple silicon, a Linux x64 computer, or a Windows x64 computer
  with WSL 2. Other computers are not covered by this version. On Windows,
  read [Windows and WSL](#windows-and-wsl) before you start.
- Docker on that computer: Docker Desktop on a Mac, or Docker Engine with the
  Compose plugin on Linux. You need Docker Engine 28.0.0 or later and a
  Compose version that supports `up --wait`.
- If you use Docker Desktop, check its
  [licence terms](https://docs.docker.com/subscription/desktop-license/).
  Larger organizations need a paid subscription.
- An account for each engine that you want to use. You can use
  any engine that setup lists as available.
  - Claude Code needs a Claude plan that includes it, which the free plan does
    not ([Claude Code's setup page](https://code.claude.com/docs/en/setup)), or
    a Claude Console account, which is billed by use. With version
    `2026.12.30.2` on Linux, an agent replied with a real Console account
    ([issue #1869](https://github.com/sakuraiyuta/kaoiro/issues/1869)).
  - Codex needs a ChatGPT plan that
    [includes it](https://learn.chatgpt.com/docs/pricing). First turn on
    [device code login](https://learn.chatgpt.com/docs/auth) in your ChatGPT
    security settings. In a workspace, an administrator allows it. Read
    [Codex in the trial](trial-engines/codex.md) before you choose it.
  - For the others, see [Grok, Muse and Antigravity](#grok-muse-and-antigravity).
- A user account that can run `docker` without `sudo`. The trial refuses to
  run as root.
- Port 4000 free on your computer, and internet access.
- Disk space for the images and for each engine that you choose. The images
  are about 210 MB to download and 560 MB unpacked, and Docker can keep both.
  Your conversations add to this. We measured the size of each engine after
  one start, on Linux x64:

  | Engine | About |
  | --- | --- |
  | Claude Code | 0.3 GB |
  | Codex | 0.6 GB |
  | Antigravity | 0.5 GB |
  | Grok | 1.1 GB |
  | Muse Code | 1.1 GB |

## Risks

Use this trial only on a computer you trust, with a folder you can afford
to expose. See the [trust boundary](../adr/0085-standalone-trial.md) for the
reasons. Setup shows the notes of the section
[Trying kaoiro on your own machine](../../SECURITY.md#trying-kaoiro-on-your-own-machine)
of the security policy on one page and goes on only if you accept them. What
concerns only one engine is on that engine's own page.

**Agents share access.** They run as one user and can run commands.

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
An agent may send information it can read to an external service when it
judges this necessary for its work. kaoiro does not encourage sending it.

**You control billing and the destination.** A key or address in the Claude
settings inside the shared folder can override your sign-in. Check those
settings if the folder is not new. For Claude Code, setup shows the saved
sign-in and checks only that it is of the kind you chose, a plan or a Console
account. The trial checks neither the account, nor who pays, nor where requests
go.

**The checksum does not prove who published the download.** The `.sha256` file
comes from the same address as the archive. It finds a damaged download. It
does not prove who published the file, and the download has no signature.

### Also keep in mind

- **The answers of the AI can be wrong**, with every engine. Do not rely on
  facts in them without checking them yourself.
- **Your own agreement with an engine's provider applies** when you use that
  engine, together with the provider's terms. kaoiro does not pay for your use,
  and it is not affiliated with or endorsed by any provider.

### What the trial sends and stores

- **Storage.** The trial keeps its data on this computer, in its Docker
  containers and volumes and in your shared folder. The launcher also keeps
  the path of that folder and the trial's version in `~/.kaoiro-trial`, and
  the dashboard keeps its display settings in your browser.
- **kaoiro's developers.** kaoiro has no function that sends information
  about you to its developers.
- **Downloads.** Docker downloads the images from GitHub's container
  registry. The trial downloads only the engines you choose, from where their
  providers publish them: Claude Code and Codex from the npm registry, and
  the other engines from the hosts named on their pages. Each of these sees
  your network address. kaoiro's own programs make only the engine
  downloads; otherwise they connect to each other on this computer.
- **Engines and their providers.** The engines connect to their providers on
  their own, for example when you sign in, when your agents work and when
  kaoiro starts an engine to read its list of models. The engine and its
  provider are responsible for the information you give them.
- **Approval requests and settings.** kaoiro shows the engines' approval
  requests in the dashboard, apart from some that it answers itself, such as
  Antigravity's requests for kaoiro's own tools. Setup and the page of each
  engine describe the settings that the trial fixes for it. kaoiro's engine
  adapters also limit some functions of the engines, in and outside the trial
  ([ADR-0086](../adr/0086-engine-responsibility-boundary.md)).

## Windows and WSL

On Windows, the trial runs in WSL 2, and you start it from Windows. If you
prefer a terminal of your WSL distribution, use the commands for Linux there.

1. [Install WSL](https://learn.microsoft.com/windows/wsl/install) with a
   distribution, for example Ubuntu.
2. Set up Docker in one of these ways, not both, because the two
   [can conflict](https://docs.docker.com/desktop/features/wsl/):
   - Docker Engine with the Compose plugin inside the distribution.
   - Docker Desktop with its WSL 2 based engine, and with its WSL integration
     turned on for your distribution. Keep the default network of WSL: with
     `networkingMode=mirrored` in `.wslconfig`, the trial started without an
     error, but the dashboard did not open in Windows. When Windows gets no
     answer from the dashboard, the launcher says so and does not open the
     browser ([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)).
     We have seen that message on a disposable Windows machine whose WSL did not
     forward its ports to Windows, but not yet with Docker Desktop.
     To use mirrored networking, choose Docker Engine inside the distribution.

   Starting, stopping and removing were checked in both ways, with the launcher,
   `compose.yaml` and Windows entry of version `2026.12.22.1` and the images of
   `trial-v2026.12.18.1`, which offer only Claude Code.

   With version `2026.12.30.2`, Docker Engine in the distribution and
   `networkingMode=mirrored`, we went from the download to the removal on one
   everyday Windows computer. All five engines signed in with accounts, and an
   agent of each replied. With the default network of WSL, we started and removed
   this version on a disposable Windows machine, with a made-up API key for Codex
   and without launching an agent.

   On Windows we have not signed in with Docker Desktop, or used a real API key
   or a Claude Console account. We also have not checked there, with real
   sign-ins, a new start after a stop, a change of version, or one agent that
   asks another.
3. Paste these commands into PowerShell. They get, check and unpack the newest
   trial, and also change an earlier one to it. The last line must be `OK`.

   ```powershell
   & {
     $ErrorActionPreference = 'Stop'
     $f = 'kaoiro-trial.tar.gz'
     $u = 'https://github.com/sakuraiyuta/kaoiro/releases/latest/download/' + $f
     mkdir ~\kaoiro-trial -Force > $null
     cd ~\kaoiro-trial
     $f, "$f.sha256" | ? { Test-Path $_ } | del
     curl.exe --fail-early -fL -O $u -O "$u.sha256"
     if ($LASTEXITCODE) { throw 'NG' }
     if ((Get-FileHash $f).Hash -ne (-split (gc "$f.sha256"))[0]) { throw 'NG' }
     tar.exe -xzf $f
     if ($LASTEXITCODE) { throw 'NG' }
     'OK'
   }
   ```
4. Run `.\kaoiro-trial-windows.cmd`, or double-click that file in the folder
   `kaoiro-trial` of your Windows user folder. Then answer the questions in
   [Start it the first time](#start-it-the-first-time).

Wherever this guide says `sh ./kaoiro-trial`, run `.\kaoiro-trial-windows.cmd`
in that folder, for example `.\kaoiro-trial-windows.cmd stop`. To choose the
[language](#language) yourself, first run `$env:KAOIRO_LANG = 'en'`, or `'ja'`.

These points differ from Linux:

- **Keep the window open while you use the trial.** With Docker Engine in the
  distribution, WSL stops it about 15 seconds after its last session ends, and
  the trial stops too. To go on, start the trial again. When you are done,
  press Enter in the window. To be sure that the trial stops, run `stop`.
- **The dashboard opens in the default browser of Windows.** This needs
  `powershell.exe`, which WSL normally offers; without it, the trial opens a
  browser as on Linux. To use a browser inside WSL, start the trial in a
  terminal there and name it, for example `BROWSER=firefox sh ./kaoiro-trial`.
  Before it opens the browser of Windows, the launcher asks Windows to reach
  the dashboard. If Windows cannot connect to it, or gets no answer in time,
  the launcher says so, shows the link on the terminal if there is one, and
  ends with an error. With Docker Engine in the distribution, WSL then stops
  the trial about 15 seconds later, so the link can stop working before its
  3 minutes are over.
- **Share a folder inside WSL.** The default, `~/kaoiro-workspace`, is one. To
  find it in File Explorer, enter `\\wsl$` in the address bar. You can also
  share a folder on a Windows drive, such as one under `/mnt/c`, but programs
  that wait for file changes may miss those made from Windows. There the trial
  also refuses your Windows user folder, the folders that contain it, and
  folders that overlap its `.ssh` or `.docker`.
- **Use the trial from one distribution.** Another one has its own home folder
  and does not know the shared folder and the version that you used. Started
  from Windows, the trial uses the default distribution, which
  `wsl --set-default <name>` changes.

## Get the trial

The newest trial is always at the same address, so you do not look up a
version. Run these commands. They make the folder `~/kaoiro-trial`, which you
keep: you need it to stop and remove the trial. It is outside the folder you
will share. They also delete the files of an earlier download, if any.

```sh
mkdir -p ~/kaoiro-trial && cd ~/kaoiro-trial &&
rm -f kaoiro-trial.tar.gz kaoiro-trial.tar.gz.sha256 &&
curl -fLO https://github.com/sakuraiyuta/kaoiro/releases/latest/download/kaoiro-trial.tar.gz &&
curl -fLO https://github.com/sakuraiyuta/kaoiro/releases/latest/download/kaoiro-trial.tar.gz.sha256
```

Check that the download is complete and, only if it is, unpack it. The answer
must end in `OK`. You get `kaoiro-trial`, `compose.yaml` and, for Windows,
`kaoiro-trial-windows.cmd`. Keep them together and do not rename them.

On Linux:

```sh
sha256sum -c kaoiro-trial.tar.gz.sha256 && tar -xzf kaoiro-trial.tar.gz
```

On macOS:

```sh
shasum -a 256 -c kaoiro-trial.tar.gz.sha256 && tar -xzf kaoiro-trial.tar.gz
```

To get a fixed version, see the
[download addresses](../reference/deployment/standalone-trial.md#download-addresses).

## Start it the first time

On Linux and macOS, run this in `~/kaoiro-trial`.

```sh
sh ./kaoiro-trial
```

A short introduction says what kaoiro, the engines and you each take care of.
Then each step starts with its number and the total in parentheses
([issue #1806](https://github.com/sakuraiyuta/kaoiro/issues/1806)). The total
depends on how many engines you use, so the list below names the steps without
the numbers. At first it assumes every engine; when you confirm your choices, it
goes down by those you left out. The download of the images, the question about a
version change and the start of the server have no number.

1. `Shared folder`: Press Enter to use `~/kaoiro-workspace`, which is
   created for you, or type a folder that already exists. Agents can read and
   change everything in it. The trial refuses your home folder, folders that
   contain it, and folders that overlap the trial's own files, `~/.ssh`,
   `~/.docker` or the host's control sockets listed under the risks above.
   If the folder is not empty, it asks `Use this folder? [y/N]`.
2. Docker downloads the images. This can take a while.
3. `Notes for every engine`: Read them and type `y` to accept. Enter alone
   stops setup.
4. `Choose the engines`: Setup lists the engines and what each one needs. Then
   it shows the notes of one engine at a time and asks, for example,
   `Use Claude Code? [y/N]`. Type `y` for each engine that you want. Enter alone
   leaves it out. After a `y`, some engines ask for a number. Enter alone
   takes 1.

   | Engine | Question | Choices |
   | --- | --- | --- |
   | Claude Code | How to sign in | 1. Claude plan, 2. Console account |
   | Codex | How to use it | 1. ChatGPT plan, 2. OpenAI API key |
   | Antigravity | How to use it | 1. Personal Google account, 2. Gemini API key |
   | Grok | How to use it | 1. Grok account, 2. xAI API key |
   | Muse Code | How to use it | 1. Meta account, 2. Meta API key |
   | Muse Code, with the account | May Meta use what you send to train its AI? | 1. No, 2. Yes |
   | Muse Code | Leave permissions to Meta's automatic judge? | 1. Yes, 2. No |

5. `Check your choices and download`: Press Enter to go on, and the engines are
   downloaded. An `n` goes back to the engines and forgets your answers about
   them. Until you go on, setup saves none of these choices.
6. `Sign in to ...`, once for each engine: Setup shows the steps. Press Enter,
   and the official program of the engine runs in your terminal and guides you.
   Then `Use this sign-in? [Y/n]` Press Enter. If you chose an [API
   key](#api-keys), setup asks for the key instead. If Claude Code, Codex, Grok
   or Muse Code is already set up in the other way, setup asks whether to remove
   what is saved. Enter alone keeps it and stops setup.
7. `Setup is complete`: The dashboard opens in your browser, already signed in.
   The terminal shows the link as well. If the browser does not open, open the
   link on the same computer within 3 minutes. It works once. Do not share it.

Press Ctrl-C to stop setup. The next start asks the questions again and keeps
a finished sign-in. The folder is already saved then, so the start does not ask
for it again and its total is one lower. If the start does ask for the
folder, for example because you deleted it, and setup is already complete, it
prints `Setup is already complete.` and `(2/2) Starting kaoiro` and starts the
trial.

## API keys

Codex, Antigravity, Grok and Muse Code can use an API key instead of a plan or
an account. First read [who the terms are for](#who-the-terms-are-for).

- **Before you create a Meta or xAI key.** For Meta, register a payment method
  and create your own key ([Muse Code in the
  trial](trial-engines/muse.md#sign-in-or-api-key)). If xAI offers more than one
  kind of key, take a `Grok API` key; we have not tried a `Grok Build` key
  ([Grok in the trial](trial-engines/grok.md#sign-in-or-api-key)).
- **Cost.** The company bills the owner of the key for what the agents use.
  kaoiro shows no amount and sets no limit; set one at the company if it offers
  that. One message to an agent can lead to many requests, because the agent
  works in steps and the engine sends some of its own. In our test with a
  stand-in for the company, a message of two words led to 1 request from Codex,
  3 from Grok and 5 from Muse Code.

  | Engine | Where to create a key | Prices |
  | --- | --- | --- |
  | Codex | [OpenAI](https://platform.openai.com/api-keys) | [OpenAI](https://developers.openai.com/api/docs/pricing) |
  | Grok | [xAI](https://console.x.ai/) | [xAI](https://docs.x.ai/developers/pricing) |
  | Muse Code | [Meta](https://dev.meta.ai/) | [Meta](https://dev.meta.ai/docs/pricing-rate-limits) |
  | Antigravity | [Google](https://aistudio.google.com/docs/api-key) | [Google](https://aistudio.google.com/docs/pricing), and see [its page](trial-engines/antigravity.md#sign-in-or-api-key) about Google's conditions and the free tier |

- **Who can read it.** The key is saved in the trial's private storage, where
  every agent in the trial can read it, whichever engine it runs on. Grok and
  Antigravity also pass it to the commands that their agents run. If an agent
  prints the key, it stays in the conversation, and an engine's own log can keep
  one that the company refused. Use a separate key that you can revoke.
- **Change the method.** Run `sh ./kaoiro-trial setup` and choose the other one.
  Setup keeps only one method of Codex, Grok and Muse Code. It asks before it
  removes the other, which does not come back, even if you stop before the new
  one is ready.
- **Replace or remove the key.** Run setup again, choose the API key and answer
  `n` to `Keep using the saved key?`. Removing it here does not revoke it. Do
  that at the company when you no longer use it. kaoiro itself saves the keys of
  Grok and Antigravity. If that is cut off, a temporary file with the key can stay.
  Setup names it but never removes it.
- **What kaoiro does not check.** Setup does not check whether a key works. After
  setup the trial does not notice when you sign in or out yourself inside its
  container, when the file of Codex or Muse Code is lost or damaged, or when you
  write another provider or sign-in into an engine's settings, which Grok can
  prefer to the key. In our tests agents with a lost file got no reply, and no
  other way to pay was used.

With version `2026.12.30.2` on Linux x64, agents replied with real keys of
Codex, Grok and Muse Code and with a Gemini API key. After we stopped and
started the trial, the saved keys of the first three were still there and their
agents replied. The same was true after we removed the containers of the trial
and its start created new ones, also for a saved Claude Console sign-in. Codex,
Grok and Muse Code also replied after we changed them back to the account. We
have not tried API keys on a Mac or on Windows.

### Who the terms are for

The providers wrote the terms for these choices mainly for business use. For
personal use, we recommend the plan or the account. Setup shows the condition of
each choice before you choose. It does not check whether your use meets it, so
read the terms yourself. We read them on 2026-12-31.

| Choice | What the terms say |
| --- | --- |
| Claude Console account | Anthropic's [Commercial Terms](https://www.anthropic.com/legal/commercial-terms): the services under them are not for consumer use. The [Consumer Terms for the UK](https://assets.claude.com/cd099a54334ea9929bbd4747c17a95fdfe654021.pdf) do include Console use by consumers who live there |
| OpenAI API key | OpenAI's [Services Agreement](https://openai.com/policies/services-agreement/) covers the API. It is for customers who are businesses and developers |
| xAI API key | SpaceXSI's [Enterprise Terms](https://spacexsi.com/legal/terms-of-service-enterprise), 1.1(a): use only for the customer's business purposes |
| Meta API key | Meta's [Model API Terms](https://dev.meta.ai/legal/terms-of-service), 1: intended for your commercial use, except where Meta expressly offers the service for personal or consumer use, such as through a consumer subscription |
| Gemini API key | See [Google's conditions](trial-engines/antigravity.md#sign-in-or-api-key) |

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
both languages: `y`, `n`, a number or Enter, and `remove`.
Output from Docker, from the engines' own sign-in programs and lines that
start with `standalone-runner:` stay in English. This guide is in English
only; the [trial manual](trial-manual/ja/README.md) is also in Japanese. The
dashboard follows your browser's language.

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

- With some engines, denying a request also ends the turn. Send the next message
  to go on ([Grok](trial-engines/grok.md#when-you-deny-a-request)).
- A Codex agent may ask in its text, for example whether it may share something
  with the other agent, instead of sending a request. Answer it to go on
  ([issue #1837](https://github.com/sakuraiyuta/kaoiro/issues/1837)).

## Everyday commands

Run these in `~/kaoiro-trial`.

| Command | What it does |
| --- | --- |
| `sh ./kaoiro-trial` | Start the trial and open the dashboard with a new single-use link. Run it again after you log out or restart the computer. |
| `sh ./kaoiro-trial stop` | Stop the trial and its agents. Your sign-ins and saved data stay. |
| `sh ./kaoiro-trial setup` | Choose the shared folder again and repeat setup, for example to add an engine or leave one out. Running agents stop. Your sign-ins stay. |
| `sh ./kaoiro-trial remove` | Remove the trial. |

The trial does not start by itself after the computer or WSL restarts.

## Change to a new version

1. Run the commands of [Get the trial](#get-the-trial) again. They replace the
   files in `~/kaoiro-trial` with the newest version. Do this when the
   command you ran before has finished. If a trial command is running in
   another terminal, wait until it is done.
2. In that folder, run `sh ./kaoiro-trial`. On Windows, repeat steps 3 and 4 of
   [Windows and WSL](#windows-and-wsl) instead of these two.
3. The trial asks `Start <new> over <old>?` and `Continue? [y/N]`. Type `y`.

It downloads the new images, stops the old trial, and downloads the engines
again. Your sign-ins and saved data are kept.

If one of your answers in setup is no longer valid in the new version, setup
asks its questions again. From `2026.12.30.2` this happens if you use an API key
of Codex, Grok or Muse Code or a Claude Console account, because setup now shows
[who the terms are for](#who-the-terms-are-for). Choose the same way and keep
what is saved, and your sign-ins and keys stay.

A later start also downloads an engine again, without asking you again, when its
files are missing: after a download that failed part way, or after the engine
cache was removed. The screen names the engines before the download starts. The
download is about 0.33 GB for Grok, 0.50 GB for Muse and 0.13 GB for Antigravity
on x64, and a little less on arm64. To add an engine to an earlier
trial, run `sh ./kaoiro-trial setup` after the change. An older version may not
open data that a newer one wrote, and going back does not restore your data.
Old images stay on disk until you remove the trial.

## Remove the trial

```sh
sh ./kaoiro-trial remove
```

It lists the containers, volumes, network and images of the trial. Type
`remove` to delete them, including your saved sign-ins and conversations. When
that is done, it says `The removal of the trial is complete.` Any other answer
removes nothing, and it says `Nothing was removed.` An extra Enter that you
press before the question appears is such an answer. Without a terminal it asks
nothing and removes nothing. Up to version `2026.12.30.2`, it ends in each of
these cases without a message. The removal does not sign you out of your
accounts at the engines' providers.

These stay behind:

- your shared folder, with everything in it;
- the folders where you unpacked the trial;
- an empty folder `~/.kaoiro-trial`, which `rmdir ~/.kaoiro-trial` removes.

## If setup cannot check what is saved

Setup links here when it cannot tell what is saved for Codex, Grok or Muse Code,
when it could not save a key, or when a sign-in saved nothing.

First check your internet connection and run setup again. If this began right
after a change of version, remove nothing and
[tell us](https://github.com/sakuraiyuta/kaoiro/issues): the engine may answer in
new words. If it happens again, these steps remove the saved sign-in or key of
that engine.

Run them in one terminal, in the folder where you unpacked the trial. That is
`~/kaoiro-trial`, but see below for Windows. If you close the terminal, begin
with step 1 again.

We ran them with made-up keys on Linux, on macOS with Docker Desktop (in zsh
and in sh), and in WSL 2 with Docker Engine inside the distribution. We did not
run them with the WSL integration of Docker Desktop.

**On Windows**, use a terminal of your WSL distribution. PowerShell cannot run
these lines. If you start the trial with `.\kaoiro-trial-windows.cmd`, use the
folder that holds this file, and not another `~/kaoiro-trial` inside the
distribution. Open it like this:

- In PowerShell, go to that folder, normally with `cd ~\kaoiro-trial`, and run
  `wsl -e pwd`. This prints its path in WSL, which usually starts with `/mnt/`.
- Then run `wsl -e bash -li`. In the shell that opens, run `pwd`. Go on only if
  it prints the same path. If it prints another one, stop here and
  [tell us](https://github.com/sakuraiyuta/kaoiro/issues).

There, run the lines as they are written, also `sh ./kaoiro-trial`.

1. Stop the trial and prepare the terminal.

   ```sh
   sh ./kaoiro-trial stop
   export $(grep '^KAOIRO_[A-Z]*_IMAGE=' kaoiro-trial | tr -d "'")
   export KAOIRO_UID=$(id -u) KAOIRO_GID=$(id -g) KAOIRO_WORKSPACE="$PWD"
   ```

2. Did setup show one of these two lines, in English or in Japanese?

   - `kaoiro did not use or change this file`
   - `kaoiro は使わず、変えていません`

   Only they count. Another message can name a path too.

   **If it showed one of them**, use only the commands here and never the sign-out
   below: the engine's program would follow a link and change the file that it
   leads to. Put the path from the screen in the first line. Look at the file,
   then remove it and go on with step 3.

   ```sh
   file=/state/home/.codex/auth.json
   docker compose run --rm --no-deps --entrypoint ls setup -la "$file"
   docker compose run --rm --no-deps --entrypoint rm setup -ri "$file"
   ```

   `rm` asks before it removes anything. Of a link it removes only the link. If it
   says `Permission denied`, add `--user 0` after `--no-deps` in that line.

   **If it showed neither**, sign out with the engine's own program. Write `grok`
   or `muse` in place of `codex` for the others.

   ```sh
   docker compose run --rm --no-deps setup cli codex logout
   ```

   If Muse Code answers `malformed auth file`, remove
   `/state/home/.config/muse/auth.json` with the commands above. This does not
   remove a key of Grok that cannot be used: choose to replace it in setup.
3. Run `sh ./kaoiro-trial setup` and choose the engine again.

## If something goes wrong

| Message | What to do |
| --- | --- |
| `Cannot reach Docker.` | Start Docker and run the command again. |
| `Cannot determine the Docker endpoint.` | Check that `docker version` works in this terminal. In WSL with Docker Desktop, check that Docker Desktop is running and that its WSL integration is turned on for your distribution. Otherwise, set up Docker as described in [Windows and WSL](#windows-and-wsl). |
| `This trial needs Docker on this computer.` | Your Docker points to another computer. Switch it to the local one. |
| `Server start failed.` | If another program uses port 4000, stop it. Then run the command again. |
| `The trial started, but Windows got no answer from the dashboard` | The trial is still running, so run `stop` first. Then use the default network of WSL, or Docker Engine inside the distribution ([Windows and WSL](#windows-and-wsl)). The link that it shows is for the case that the check is wrong. |
| `Could not prepare the trial. The download may have failed.` | Read any message from Docker above it and check your network, then run the same command again. |
| `Trial interrupted.` | Run the same command again. It cleans up what was left. |
| `Another trial operation may be active.` | Wait. If no other trial command is running, remove the lock file that the message names. |
| `another setup, key change or runner is using this trial` | Another setup, or the trial itself, is still running from another terminal or a direct `docker compose` command. Stop it, then run the command again. Nothing was changed. |
| `The saved shared folder now points elsewhere.` or `The saved folder overlaps a private path.` | Run `sh ./kaoiro-trial setup` and choose a folder. |
| `Cannot resolve a private path for the shared folder check.` | The trial could not find out where a private folder is, so it refuses the shared folder. If you chose a folder on a Windows drive in WSL, run `sh ./kaoiro-trial setup` and choose one inside WSL, such as `~/kaoiro-workspace`. |
| `Start <new> over an unknown version?` | This Docker has data of a trial, but there is no record of its version here. If you set it up in another WSL distribution, type `n` and start the trial there. |
| `The trial could not start in WSL.` | Read the message above it and check the steps in [Windows and WSL](#windows-and-wsl). WSL needs a distribution and must be able to open this folder. |
| The dashboard does not open on Windows | Windows may be asking which app to use. Open the link in the terminal, or choose a default browser in the Windows settings and run `sh ./kaoiro-trial` again. If the browser opens but cannot connect, and you use Docker Desktop, check the network of WSL as described in [Windows and WSL](#windows-and-wsl). |
| `Setup could not check what is saved` or `The key could not be saved` | See [the section above](#if-setup-cannot-check-what-is-saved). |
| `Trial runner did not register.` | Run the `docker logs` command it prints to read the error, then run `sh ./kaoiro-trial setup`. |
| `Could not prepare the trial engines.` | Read the error above it. If a download failed, check the network and retry. If it says to repeat setup, or you want to drop an engine that cannot be downloaded, run `sh ./kaoiro-trial setup`. If the saved settings are damaged, remove the trial and start again. |

## Codex

The trial settings, limitations and measurements of Codex are described in
[Codex](trial-engines/codex.md).

## Grok, Muse and Antigravity

Their trial settings, limitations and measurements are described in the
following files. Setup lists each engine as available or not supported in
this version, and an engine listed as not supported cannot be selected.

- [Grok](trial-engines/grok.md)
- [Muse](trial-engines/muse.md)
- [Antigravity](trial-engines/antigravity.md)

## Permissions

What a Claude Code agent asks you before it acts depends on its permission
mode, which you can choose when you launch it. The mode is Claude Code's own
setting. For the other engines, see [Codex](#codex) and
[Grok, Muse and Antigravity](#grok-muse-and-antigravity). Inside the trial,
no operating-system sandbox limits where an agent can write: it can write
wherever its user can, including the shared folder and the files of the other
agents. See [Risks](#risks).

## What this trial is not for

The trial is for trying kaoiro, with one person and one folder.

- Agents run in a small Linux container with Node.js, git and little else.
  Tools that need macOS, such as Xcode, are not available.
- For regular use, install the runner on your own computer instead of using
  this container. See [runner install](runner-install.md).

The [trial stack reference](../reference/deployment/standalone-trial.md)
describes how the trial is built.
