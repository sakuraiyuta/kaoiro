---
title: kaoiro trial manual
description: How to prepare, start, stop and remove the trial, for people who are new to computers.
status: implemented
last_updated: 2026-12-21
related: [deployment]
---

# kaoiro trial manual

日本語: [kaoiro お試し版マニュアル](trial-manual.ja.md)

Covers: versions after `trial-v2026.12.18.1` (up to that version, only Claude Code works and the screens are in English only). Checked on 2026-12-21.

You do not need to know much about computers. Work through this page from the
top. New words are explained where they first appear.

## 1. Introduction

kaoiro runs several AI agents at the same time and shows how each one is doing
as the expression of a character. Three words are enough to begin.

- Agent: an AI that takes your request and writes text, makes files or gives
  commands to the computer.
- Engine: the program that an agent runs on, such as Claude Code from
  Anthropic or Codex from OpenAI.
- Dashboard: the screen where you watch the agents and talk to them. It opens
  in the browser you normally use.

The trial runs all of kaoiro inside one computer, yours. If you do not like
it, one command removes it. It is made for one person who wants to try kaoiro
before using it seriously. For daily work, look at the
[regular version](#6-how-the-trial-differs-from-the-other-versions).

## 2. Getting started

1. Check in the table below that your computer can run the trial.
2. [Get an account](#3-sign-in-and-api-keys-for-each-engine) for the engine you
   want to use.
3. [Prepare Docker and the rest](#4-what-to-prepare-before-the-setup).
4. [Download the trial, start it and answer its questions](#5-the-setup-step-by-step).
5. [Talk to the agents](#54-your-first-conversation) in the dashboard.

| Computer | Can it run the trial? |
| --- | --- |
| Mac with Apple silicon | Yes |
| Mac with an Intel processor | No |
| Linux (x64) | Yes |
| Windows, including WSL | No |

To see which Mac you have, open the Apple menu in the corner of the screen and
choose About This Mac. "Chip" means Apple silicon and "Processor" means Intel
([Apple's explanation](https://support.apple.com/en-us/116943)).

When we tried it on a Mac, it took about 15 minutes from the first start until
two agents had finished their first exchange. That does not include the
download.

## 3. Sign-in and API keys for each engine

To use an engine, you have to show the company behind it that you are allowed
to. There are two ways.

- Signing in: you use your own account, within the plan you pay for.
- An API key: you save a long string of characters that works like a spare
  key. You usually pay for what you use. Anyone who knows the key can use it,
  so do not show it to others.

| Engine | Status | How you get access | What you need |
| --- | --- | --- | --- |
| Claude Code | Available | Sign in | A paid Claude plan |
| Codex | Available | Sign in | A ChatGPT plan that includes the Codex CLI |
| Grok | Not yet available | Sign in (planned) | Nothing yet |
| Muse | Not yet available | Sign in (planned) | Nothing yet |
| Antigravity | Not yet available | A Gemini API key (planned) | Nothing yet |

You can start with only Claude Code or only Codex. The setup screen also names
the engines that are not yet available, but you cannot choose them.
Prices and plans change. Check the official pages before you pay for anything.

### Claude Code

- You need a Pro, Max, Ultra, Team or Enterprise plan. The free plan does not
  include it ([official page](https://code.claude.com/docs/en/setup)).
- You sign in with the official program, which opens during the setup. The
  setup has no place to enter an API key.
- We have not checked whether you can sign in with a Claude Console account.

### Codex

- You need a plan that includes the Codex CLI, the form of Codex used in a
  text window. The official table lists Plus, Pro, Business, Enterprise and
  Education ([official table](https://learn.chatgpt.com/docs/pricing)).
- You sign in by typing a code from the terminal into your browser. This needs a
  [ChatGPT setting](#only-if-you-use-codex) first.
- An API key also works, but not from the setup screen. There are
  [steps for experienced users](../reference/deployment/standalone-trial.md#sign-in-outside-the-wizard).

Your sign-ins are saved only inside the trial. If you already use Claude Code
or Codex, the trial does not read or change those settings and sign-ins.

## 4. What to prepare before the setup

- A [computer that can run the trial](#2-getting-started) and an internet
  connection.
- An [account](#3-sign-in-and-api-keys-for-each-engine) for the engine you want
  to use.
- Free space: about 1.2 GB for one engine or 1.6 GB for two. Docker needs its
  own space if you do not have it yet.
- Docker (see below for how to install it).

### Open a terminal

A terminal is a window where you type instructions as text. These instructions
are called commands.

- Mac: click the magnifying glass (Spotlight) in the menu bar, type
  "Terminal" and open it.
- Linux: open "Terminal" from the list of applications.

The commands in this manual are in boxes. Copy what is in the box, paste it
into the terminal and press Enter. To paste, press Command + V on a Mac. On
Linux it is usually Ctrl + Shift + V.

### Install Docker

Docker runs programs in a kind of box that is kept apart from the rest of your
computer. The trial runs in this box.

On a Mac, use Docker Desktop.

1. Download the version for Apple silicon from the
   [official page](https://docs.docker.com/desktop/setup/install/mac-install/).
2. Open the downloaded file and drag the Docker icon to the Applications
   folder.
3. Open Docker in the Applications folder and follow its instructions.

It is free for personal use, education and small businesses. Companies with
250 or more employees or 10 million US dollars or more in yearly revenue, and
government bodies, need a paid subscription
([official terms](https://docs.docker.com/subscription-billing/desktop-license/)).

On Linux, use Docker Engine.

1. Choose your kind of Linux on the
   [official page](https://docs.docker.com/engine/install/) and follow its steps.
2. Follow the [steps after the installation](https://docs.docker.com/engine/install/linux-postinstall/)
   so that you can run `docker` without `sudo`, a word that runs a command as
   the administrator. This gives your user the same power as the administrator.
   That is fine on a computer of your own, but not on one you share.

### Check that Docker works

These commands only show the state of Docker and change nothing.

```sh
docker version --format '{{.Server.Version}}'
docker compose up --help | grep -- '--wait '
```

You are ready if you see a number that starts with `28` or higher and a line
that starts with `--wait`. If the number is lower or there is no `--wait` line,
update Docker with the steps on the official page above. If you see no number,
check that Docker is running.

### Only if you use Codex

In the security settings of ChatGPT, turn on signing in with a device code.
For a company or school account, an administrator has to allow it
([official page](https://learn.chatgpt.com/docs/auth)).

### Think about the folder you will share

The trial shares one of your folders with the agents. They can read, change and
delete the files in it. We suggest a new, empty folder. If you type nothing
during the setup, the trial makes an empty folder named `kaoiro-workspace` in
your home folder, the one with your user name. If you choose a folder yourself,
first read
[Points to note](#the-shared-folder).

## 5. The setup step by step

### 5.1 Download the trial

Do these steps in the terminal, from top to bottom.

1. Open the [releases page](https://github.com/sakuraiyuta/kaoiro/releases) and
   find the newest entry whose name starts with `trial-v`. What follows
   `trial-v` is the version (`2026.12.18.1` for `trial-v2026.12.18.1`).
2. Tell the terminal the version. Before you press Enter, replace `<version>`
   with the version. Keep the `'` at both ends. It worked if nothing is shown.

   ```sh
   version='<version>'
   ```

3. Make a new folder in your home folder and download the trial into it. Paste
   these commands as they are.

   ```sh
   url=https://github.com/sakuraiyuta/kaoiro/releases/download/trial-v$version
   mkdir ~/kaoiro-trial-$version && cd ~/kaoiro-trial-$version
   curl -fLO $url/kaoiro-trial-$version.tar.gz
   curl -fLO $url/kaoiro-trial-$version.tar.gz.sha256
   ```

4. Check that the download is not damaged. The answer should end in `OK`. If it
   does not, run the two lines of step 3 that start with `curl` again.

   On a Mac:

   ```sh
   shasum -a 256 -c kaoiro-trial-$version.tar.gz.sha256
   ```

   On Linux:

   ```sh
   sha256sum -c kaoiro-trial-$version.tar.gz.sha256
   ```

5. Unpack it. It worked if nothing is shown. You now have two files,
   `kaoiro-trial` and `compose.yaml`.

   ```sh
   tar -xzf kaoiro-trial-$version.tar.gz
   ```

You also need this folder to stop or remove the trial. Keep the two files
together and do not rename them.

### 5.2 Start it

In the same terminal, run this command.

```sh
sh ./kaoiro-trial
```

The text is in English or Japanese, depending on your computer's language. To
choose English yourself, put `KAOIRO_LANG=en` and a space in front of the
command.

### 5.3 Answer the questions

Questions end in `[Y/n]` or `[y/N]`. The capital letter is the answer you give
by pressing only Enter.

- `[Y/n]`: Enter means yes. To say no, type `n` and press Enter.
- `[y/N]`: Enter means no. To go on, type `y` and press Enter.

Setup is divided into steps. The first line of each step shows its number and
the total, such as `(2/8)`. The questions inside the same step do not show it
again. The 1 to 6 in the list below only give the order of the explanations;
they are not the numbers on the screen. The first total is the one for using
both engines. If you leave one out, the total gets smaller. It never gets
larger. The download in item 2 has no number.

The questions come in this order.

1. Choose the shared folder. We suggest pressing Enter without typing anything,
   which uses `kaoiro-workspace`. To use another folder, make it first and type
   `~/name-of-the-folder`. If it is not empty, you are asked again whether to
   use it.
2. The trial downloads what it needs. This can take a while.
3. After a short explanation of the trial, you are asked twice whether you
   accept something. The first time it is that agents share access to the shared
   folder and the sign-ins, the second time that agents can use your network.
   Read each one and choose `y` if you agree. If you choose `n`, the setup stops
   and no agent can start. The address after "Details:" is a page for people who
   want to know more.
4. Choose the engines. If you choose Codex, the terms for using it follow. Read
   them and choose `y` if you agree. If you choose `n`, Codex is not selected.
   Then the engines you chose are downloaded.
5. Sign in to each engine you chose. Press Enter when you are asked whether to
   open the sign-in. When you have signed in and are asked whether to use it,
   press Enter again.
   - Claude Code: if no browser opens, open the address in the terminal in your
     browser. If the browser shows a code, copy it and paste it into the
     terminal. Then the terms of use are explained. Read them and choose `y`
     if you agree.
   - Codex: open the address in the terminal in your browser and sign in. Then
     type the code from the terminal into the browser.
6. The dashboard opens in your browser, already signed in. If it does not, open
   the link in the terminal within 60 seconds, on the same computer. If you are
   too late, run the start command again for a new link. Do not share the link.

To stop at any time, hold Ctrl and press C. The next start asks the questions
from the beginning, but keeps the sign-ins you finished.

### 5.4 Your first conversation

Start two agents and let them talk to each other.

1. Choose **+ Launch** in the dashboard.
2. Type `One` as the agent name, leave the rest as it is and choose **Launch**.
3. Start another agent named `Two` in the same way.
4. Open `One` and send it this message.

   ```text
   Ask Two what it can see in the folder, then tell me.
   ```

5. When an agent asks for permission, open the request and read it. Choose
   **Allow** to let it go on or **Deny** to stop it. If you are not sure, choose
   Deny. It stops only that action.
6. `One` asks `Two` and tells you the answer.

Put a short note in the shared folder if you want them to find something.

### 5.5 Everyday use

When you open a new terminal, first go to the folder with the two files.
`~` means your home folder. Before you press Enter, replace `<version>` with the
version.

```sh
cd ~/kaoiro-trial-<version>
```

| What you want to do | Command |
| --- | --- |
| Start it, or open the dashboard again | `sh ./kaoiro-trial` |
| Stop it | `sh ./kaoiro-trial stop` |
| Choose the folder or engines again | `sh ./kaoiro-trial setup` |
| Remove it | `sh ./kaoiro-trial remove` |

- Stopping the trial or choosing again keeps your sign-ins. Running agents stop.
- Stopping and removing are done when you can type the next command and no error
  is shown.
- The trial does not start by itself after you restart the computer. Start
  Docker, then run the start command.
- To change to a new version, download it as in [5.1](#51-download-the-trial)
  and run the start command in the new folder. Choose `y` when you are asked
  whether to continue. The old version stops by itself. Your sign-ins and
  conversations are kept. If you go back to an older version, it may not be able
  to open them.

### 5.6 Remove the trial

Go to the folder as in [5.5](#55-everyday-use) and run the remove command. You do
not have to stop the trial first.

```sh
sh ./kaoiro-trial remove
```

It lists what it will delete. Type `remove` to delete it. The sign-ins, settings and conversations inside the trial are deleted too, and you
cannot get them back.

These stay. Delete them yourself if you do not need them.

- the shared folder and the files in it
- the folder where you unpacked the trial
- an empty folder named `.kaoiro-trial` in your home folder, which is normally
  hidden and does no harm if you leave it

Your Claude and ChatGPT accounts and plans do not change.

## 6. How the trial differs from the other versions

- Regular version: for daily work. You set up two parts separately: the
  server, which provides the dashboard, and the runner, which runs the agents.
- Development version: for people who change kaoiro itself. It runs directly
  from the source code.

| | Trial | Regular version | Development version |
| --- | --- | --- | --- |
| Purpose | One person tries it | Daily work | Changing kaoiro |
| What you need to install | Docker | Docker, Node.js, Elixir and more | Node.js, pnpm, Elixir |
| Where it runs | In a Docker box on one computer | One server, and any number of computers that run agents | Directly on one computer |
| Engines | Claude Code, Codex | All five | All five |
| Engine sign-ins | Saved separately, inside the trial | Your usual settings on that computer | Same as the regular version |
| Tools the agents can use | What the small Linux in the box has. No Xcode, for example | What is installed on that computer | Same as the regular version |
| Where you can open it | Only on the same computer | Also on other devices, if you set it up | Only on the same computer |
| Starts by itself | No | Yes, if you set it up | No |

There are no steps yet for moving conversations or settings from the trial to
the regular version. For the regular version, read
[server install](server-install.md) and [runner install](runner-install.md).
For the development version, read the
[README](../../README.md#install--quick-start).

## 7. Points to note

Run the trial on a computer that you use yourself and trust.

### The shared folder

- Agents can read, change and delete the files in it. Leave important files
  out, or keep a copy somewhere else.
- Do not choose a folder that holds passwords or keys. Avoid `/tmp` and `/run`
  too. The trial refuses some places, such as your home folder, but it does not
  check what a folder contains.
- A folder from someone else can contain settings for agents, and these can run
  commands as soon as an agent opens the folder. Do not use a folder if you do
  not know what is in it.

### Agents and each other

- The agents in the trial use the same place together. Every agent can also
  read and change the sign-ins, settings and conversations inside the trial.
- If you notice a strange change, [remove the trial](#56-remove-the-trial) and
  set it up again with an empty folder. That gives you a clean start.

### The network

- Agents can connect to the internet, to devices on the same network and to
  other services that run on this computer.
- An agent may send information it can read to an outside service when it
  judges that its work needs this. kaoiro does not encourage sending it. Keep
  information that must not leave your computer out of the shared folder.
- Only this computer can open the dashboard.

### Requests for permission

- The engine decides whether to ask before it acts. Some actions go ahead
  without asking.
- Codex has its own way of limiting where commands can act, called a sandbox.
  In the trial, Codex runs without it. Its commands can change or delete files
  in the shared folder and inside the trial. Use a new, empty folder and leave
  important files out of it.
- There is a page with more detail for each engine:
  [Codex](trial-engines/codex.md), and [Grok](trial-engines/grok.md),
  [Muse](trial-engines/muse.md) and [Antigravity](trial-engines/antigravity.md),
  which are not yet available.

### Costs

- What the agents use counts against your own account and plan. The more agents
  you run, the faster it is used up.
- If the shared folder contains Claude settings, a key or address in them can be
  used instead of your sign-in. A new, empty folder has no such settings.

For more, read [Risks in the guide](standalone-trial.md#risks) and
[SECURITY.md](../../SECURITY.md#trying-kaoiro-on-your-own-machine).

## 8. If something goes wrong

| What you see | What to do |
| --- | --- |
| `Cannot reach Docker.` | Start Docker and try again. On Linux, also [check](#install-docker) that you can run `docker` without `sudo` |
| `No such file` | [Go to the trial's folder](#55-everyday-use) and try again |
| `Server start failed.` | Another program may be using port 4000, a numbered entrance for connections. Stop that program and try again. If you do not know which one it is, restart the computer and then try |
| `Trial interrupted.` | Run the same command again |
| A download does not finish | Check your internet connection and try again |
| You cannot sign in to Codex | Check that [signing in with a device code](#only-if-you-use-codex) is turned on |
| The dashboard asks you to sign in | Run the start command in the terminal again |

If you see something else, or the screen does not match this manual, read the
[trial guide](standalone-trial.md). It covers the finer conditions and has a
[longer list of messages](standalone-trial.md#if-something-goes-wrong).

If that does not help, tell us in a
[GitHub issue](https://github.com/sakuraiyuta/kaoiro/issues). Anyone can read
it, so leave out passwords, keys and personal information. For a security
problem, do not open an issue. Follow
[SECURITY.md](../../SECURITY.md#reporting-a-vulnerability) instead.
