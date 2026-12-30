---
status: implemented
last_updated: 2026-12-30
---

# 2. Prepare Docker

[← Previous: 1. Get an account](01-account.md) ·
[Contents](README.md) ·
[Next: 3. Download the trial →](03-download.md)

**Prepare (1, 2)** → Download (3) → Start (4, 5, 6) →
Use (7, 8) → Stop and remove (9, 10)

On this page you open the terminal, a window for typing commands, and install
Docker, which the trial runs in.

## Where you are

![Map of the trial. You work in the terminal and check that the Docker box is ready to use.](../../../images/trial-manual/map/en-docker.svg)

You work in the **terminal**. From there you check that the Docker box, the
dashed box, is ready to use. The trial is not in the box yet.

## Before you begin

- You have an internet connection.
- You have free space: 3 GB is enough to begin with one engine, and 6 GB with
  all five ([the size of each engine](engines.md#the-engines)). Docker needs its
  own space if you do not have it yet.

## 1. Open a terminal

A terminal is a window where you type instructions as text. These instructions
are called commands.

- Mac: click the magnifying glass (Spotlight) in the menu bar, type
  "Terminal" and open it
  ([Apple's explanation](https://support.apple.com/en-us/guide/terminal/apd5265185d-f365-44cb-8b09-71a064a42125/mac)).
- Linux: open "Terminal" from the list of applications.
- Windows: type "PowerShell" in the Start menu and open it.

The commands in this manual are in boxes. You always use them in the same way.

1. Copy what is in the box.
2. Paste it into the terminal. Press Command + V on a Mac. On Linux it is
   usually Ctrl + Shift + V, and on Windows Ctrl + V.
3. Press Enter.

## 2. Install Docker

Docker runs programs in a kind of box that is kept apart from the rest of your
computer. The trial runs in this box. If you already have Docker, go on to
[step 3](#3-check-that-docker-works).

### On a Mac

Use Docker Desktop. The official page explains it with pictures of the screens.

1. Download the version for Apple silicon from the
   [official page](https://docs.docker.com/desktop/setup/install/mac-install/).
2. Open the downloaded file and drag the Docker icon to the Applications
   folder.
3. Open Docker in the Applications folder and follow its instructions.

It is free for personal use, education and small businesses. Companies with
250 or more employees or 10 million US dollars or more in yearly revenue, and
government bodies, need a paid subscription
([official terms](https://docs.docker.com/subscription-billing/desktop-license/)).

### On Linux

Use Docker Engine.

1. Choose your kind of Linux on the
   [official page](https://docs.docker.com/engine/install/) and follow its steps.
2. Follow the [steps after the installation](https://docs.docker.com/engine/install/linux-postinstall/)
   so that you can run `docker` without `sudo`, a word that runs a command as
   the administrator.

Step 2 gives your user the same power as the administrator. That is fine on a
computer of your own, but do not do it on one you share.

### On Windows

Use version 2 of WSL (WSL 2), which runs Linux inside Windows, and Docker Engine
inside it.

1. Follow the [official page](https://learn.microsoft.com/en-us/windows/wsl/install)
   to install WSL and Ubuntu, a kind of Linux. You have to restart the computer
   and choose a name and a password for Ubuntu on the way.
2. Open Ubuntu from the Start menu. This window is the terminal of Linux.
3. In that window, do steps 1 and 2 of "On Linux" above. Your kind of Linux is
   Ubuntu.

If you have just installed WSL in step 1, you have WSL 2. If you already used WSL
before, run `wsl -l -v` in PowerShell before step 2. If the last number in the line
of Ubuntu (VERSION) is `2`, go on. If it is `1`, change it with
`wsl --set-version Ubuntu 2`. For `Ubuntu`, use the name in the list. This can take
a long time or fail, so first back up the important files inside Ubuntu
([official page](https://learn.microsoft.com/en-us/windows/wsl/basic-commands#set-wsl-version-to-1-or-2)).

Instead of step 3, you can use Docker Desktop
([official page](https://docs.docker.com/desktop/setup/install/windows-install/)).
Do not install both.

- In the settings of Docker Desktop, turn on WSL integration for Ubuntu.
- Leave the network setting of WSL as it was at first. With the setting
  `mirrored`, the trial started, but the dashboard did not open. When Windows
  gets no answer from the dashboard, the trial tells you so and does not open
  the browser. We have seen that message on a Windows machine for tests, but not
  yet with Docker Desktop. If you want that setting, choose Docker Engine.
- The terms for free use are the same as in "On a Mac" above.

On Windows, we have checked in both ways that the trial starts, stops and can be
removed. We used the start-up files of version `2026.12.22.1` together with the
programs of `trial-v2026.12.18.1` (Claude Code only).

With version `2026.12.30.2` and Docker Engine, we did everything from the
download to the removal on one Windows computer in everyday use, where the network
setting was `mirrored`. We signed in to all five engines with real accounts, and
an agent of each engine answered. With the network setting as it was at first, we
started and removed the trial on a Windows machine for tests, with a made-up API
key.

On Windows we have not yet signed in with Docker Desktop, or used a real API key
or a Claude Console account.

## 3. Check that Docker works

On Windows, do this in the Ubuntu window, not in PowerShell.
These commands only show the state of Docker and change nothing. Paste them
into the terminal and press Enter.

```sh
docker version --format '{{.Server.Version}}'
docker compose up --help | grep -- '--wait '
```

![An example in the terminal. 29.10.2 below the first command is marked 1. The line below the second command starts with --wait, which is marked 2.](../../../images/trial-manual/terminal/docker-check.png)

## Check that it worked

You are ready if you see both of these.

- a number that starts with `28` or higher (1 in the picture)
- a line that starts with `--wait` (2 in the picture)

## If something goes wrong

- If the number is lower than `28` or there is no `--wait` line, update Docker
  with the steps on the official page above.
- If you see no number, check that Docker is running. On a Mac, open Docker in
  the Applications folder. If you use Docker Desktop on Windows, open it from the
  Start menu, and check that WSL integration is on for Ubuntu.
- If Linux shows `permission denied`, check step 2 of "On Linux". Then log out
  of your computer, log in again and try once more.

---

[← Previous: 1. Get an account](01-account.md) ·
[Contents](README.md) ·
[Next: 3. Download the trial →](03-download.md)
