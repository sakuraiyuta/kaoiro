---
title: Standalone trial stack
description: Provisioning, startup order and storage for the trial stack.
status: accepted
last_updated: 2026-12-31
related: [deployment]
---

# Standalone trial stack

To run the trial, follow the
[trial guide](../../operations/standalone-trial.md). This page describes how
the trial is built.

The [Compose file](../../../standalone/compose.yaml) is the interface for
the trial launcher. A downloaded trial bundle contains `kaoiro-trial`,
`compose.yaml` and the [Windows entry](#windows-entry)
`kaoiro-trial-windows.cmd`, and uses prebuilt images. The terminal wizard in
the matching runner image guides the first setup and lists each engine as
available or not supported in this version. The launcher recovers abandoned
setup containers.
The [publication procedure](../../operations/trial-publication.md) describes
how the release pins its images.

## Download addresses

The newest trial is at
`https://github.com/sakuraiyuta/kaoiro/releases/latest/download/kaoiro-trial.tar.gz`,
with its checksum at the same address plus `.sha256`. A fixed version is at
`https://github.com/sakuraiyuta/kaoiro/releases/download/trial-v<version>/`
under the same two names. Up to `trial-v2026.12.18.1` the names carry the
version, as in `kaoiro-trial-<version>.tar.gz`.

## Risks

Read the [risks in the trial guide](../../operations/standalone-trial.md#risks)
before running any agent.

## Compose inputs for development

Require Docker Engine 28.0.0 or later and Docker Compose. The project name
defaults to `kaoiro-trial`. Supply all five variables to Compose.

| Variable | Value |
| --- | --- |
| `KAOIRO_SERVER_IMAGE` | [Trial server](../../../standalone/server/README.md) built from a release with `KAOIRO_PLAIN_HTTP=true` |
| `KAOIRO_RUNNER_IMAGE` | [Trial runner](../../../standalone/runner/README.md) with a verified, tagged bundle for the target architecture |
| `KAOIRO_UID`, `KAOIRO_GID` | Numeric uid and gid of the non-root workspace owner |
| `KAOIRO_WORKSPACE` | Absolute path of an existing, dedicated, writable directory |

The launcher checks the Docker version before starting the server and the
folder's owner when you choose it, then verifies the published address. A
missing variable fails interpolation. A missing host directory must not be
created by Docker. Compose also passes the unchanged `KAOIRO_WORKSPACE`
string to the setup and runner containers as `KAOIRO_TRIAL_HOST_FOLDER`,
the folder that [Muse's trust](#engine-selection) is bound to.
Do not mount a home directory, the Docker socket or a folder containing
credentials. All agents share the workspace and runner account.

## WSL 2

The launcher recognizes WSL by `microsoft`, `Microsoft` or `WSL` in the
kernel release (`uname -r`). It then differs from Linux in three ways:

- **Browser**: it opens the default browser of Windows if `powershell.exe` is
  in `PATH` and `BROWSER` is empty. The link goes through standard input,
  because the Windows event log keeps the arguments of PowerShell. Windows can
  report success without showing the page, for example while it asks for an app.
  The link is then still [on the terminal](#dashboard-link).
- **Reachability**: on the same path, before it issues the link, the launcher
  has Windows PowerShell ask for `/api/health` on `127.0.0.1:4000`, up to three
  times, 5 seconds each, 1 second apart. The script turns the default proxy
  off. It reports "unreachable" only when all three requests fail to connect or
  to get an answer in time, and only an exit code of 0 with that word counts
  ([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)). The launcher then
  says so, shows the link on the terminal if there is one, opens no browser and
  exits with code 69. Any other outcome goes on as before. The request carries
  no link. It did not report "unreachable" on a real Windows computer with
  mirrored networking and Docker Engine in the distribution. It did on a
  disposable Windows machine with `localhostForwarding=false` in `.wslconfig`.
- **Shared folder**: a folder that comes from Windows must not overlap the
  user's Windows profile either. The launcher refuses the profile, every
  folder above it, and its `.ssh` and `.docker`, also where these are links.
  `wslpath -w` tells whether a folder comes from Windows, and PowerShell
  reports the profile (`USERPROFILE`). The launcher asks when you choose the
  folder and on every start with it. Without a usable answer it refuses the
  folder; with WSL interop turned off, that takes about 10 seconds. A folder
  inside the distribution needs no answer from Windows.

With Docker inside the distribution, the trial stops about 15 seconds after
the last WSL session ends, because WSL then stops the distribution. The
[measurements](https://github.com/sakuraiyuta/kaoiro/issues/1638#issuecomment-7914137993)
list what was tried and what was not.

### Windows entry

`kaoiro-trial-windows.cmd` calls the launcher beside it in the default WSL
distribution and passes its arguments on. It takes the language from
`KAOIRO_LANG` or, if that is empty, from the regional format of Windows.

- After a start or a setup that worked, it calls `kaoiro-trial window`, which
  exists only for the entry. It asks to keep the window open and waits for
  Enter, so that a WSL session remains. It uses neither Docker nor the lock,
  so `stop` and `remove` work from another window.
- After a start without an argument that failed, it waits for a key. After
  `stop`, `remove` and a failed `setup` it does not wait. Without the launcher,
  or if WSL cannot open its folder, it waits even with an argument.
- It ends with the exit code of the launcher or of `wsl.exe`, or with 69 if the
  launcher is missing. Once the trial has started, it ends with 0.

## Startup order

Serialize setup and start the server first. It commits the complete
identity before opening the stores. Wait for the server's health response.
Stop the runner before repeating setup. Pipe the server command's stdout
directly to the one-off setup command's stdin without a terminal.
Check **both** exit statuses. Do not print, persist or log the stream.

| Service | Compose arguments after selection of the project and file |
| --- | --- |
| Start server | `up -d server` |
| Is setup complete? | `run --rm --no-deps -T setup check` |
| Before any setup | `stop runner` |
| Server | `exec -T server /app/bin/standalone-server runner-identity` |
| Setup | `run --rm --no-deps -T setup provision` |
| [Wizard](#setup-wizard) on the terminal | `run --rm --no-deps setup wizard` |
| Start the runner after setup | `up -d --no-deps runner` |

The `setup` profile keeps setup out of ordinary startup. Target the service
by name for each command. It runs the runner image without the workspace
or server volume. Its `none` logging driver disables Docker log collection
for that container. Output still reaches the caller. The official CLI can show
your account name. Do not record the terminal or redirect the pairing stream to a file. The driver does not
control what a CLI writes to its own files.

Only the host ID and runner token cross this pipe. Setup can resume
after either provisional file was lost. A conflict requires the matching
state. Follow [identity recovery](../../adr/0085-standalone-trial.md#credentials-and-startup)
if the server detects incomplete or conflicting storage.

The runner starts with `run`. It checks its private files and the writable
mount, installs the selected available engines, checks setup completion
and starts the launch shim.
To retry a failed download, stop the runner, use
`run --rm --no-deps -T setup engines` and start the runner again. The
launcher runs this step before every start of the runner. It takes the trial
lock first and, for a selected Grok, Muse or Antigravity that has no directory
in the engine cache, fetches it again without asking, as
[below](#engine-selection) describes.
Compose orders the containers. Confirm registration separately.
The runner uses `ws://server:4000/runner`.

## Setup wizard

Run it after `provision` with the runner stopped. Without a terminal it exits
with code 1 and changes nothing. It goes through these steps
([issue #1868](https://github.com/sakuraiyuta/kaoiro/issues/1868)):

| Step | What it shows | Question, with the answer of Enter |
| --- | --- | --- |
| `notice` | The notes that hold for every engine, the same as the trial's section of the [security policy](../../../SECURITY.md#trying-kaoiro-on-your-own-machine) | Accept? No, which stops setup |
| `engines` | What each engine needs, then the notes of each offered engine on its own page | Use it? No. After a yes, the engine's [numbered questions](#numbered-questions): the first choice |
| `review` | The choices, and what the download needs | Go on? Yes. A no goes back to `engines` |
| `signin:<engine>`, once for each chosen engine | The steps of the [sign-in](#sign-in-in-the-wizard), or of entering an [API key](#gemini-api-key-for-antigravity) | Use this sign-in, or keep the saved key? Yes. Before setup [removes another method](#one-method-of-codex-grok-and-muse-code): no |
| `done` | The engines that can be used and what to try first | None |

Until the user goes on at `review`, the wizard saves no choice, fetches no
engine and opens no sign-in. Going back forgets every answer about the engines,
and a choice of none goes back as well. What comes before is not part of
this: the wizard has removed the earlier completion record, and the launcher
has created and recorded the shared folder, fetched the images, handled a
version change, started the server and paired the runner.

A question takes `y`, `yes`, `n` or `no`, in either case, or a listed number,
also in full-width digits. Any other input is asked again. Ctrl-C and the end
of the input stop setup at every question. So does Ctrl-C while an engine's own
program runs, unless the program reads the key itself and goes on or fails. The
wizard says that setup stopped and exits with code 130. Before a question whose
default is no, the wizard drops what was typed earlier: a `y` typed during the
download accepts nothing and removes nothing. A Ctrl-C among it stops setup.

The wizard shows its text in Japanese when `KAOIRO_LANG` starts with `ja`
and in English otherwise; it does not read the container's locale. The
launcher chooses the value from the user's locale and passes it to the
wizard's run only ([language](../../operations/standalone-trial.md#language)).
A message missing from the Japanese catalog is shown in English. The
diagnostics on stderr stay English.

The launcher also decides about color and passes the answer as `KAOIRO_COLOR`:
`1` if its stderr is a terminal, `NO_COLOR` is empty and `TERM` is neither empty
nor `dumb`. With any other value the wizard shows the same text without color.
The container could not decide this itself, because `docker compose run` passes
neither variable of the host.

Each step starts with its number and the total in parentheses
([issue #1806](https://github.com/sakuraiyuta/kaoiro/issues/1806)).
[`steps.mjs`](../../../standalone/runner/steps.mjs) holds the list of steps, and
a number is the place in it. The total assumes that every offered engine is
chosen until the user goes on at `review`; then the sign-ins of the others are
dropped. Going back to the engines shows their number again. The pages of single
engines and a repeated download or sign-in have no number of their own.
The launcher passes `KAOIRO_STEPS_DONE` to the wizard's run. Only `1`, which
says that the launcher numbered its folder question already, starts at the
second number. Any other value, or none, is `0`. The key operation
(`antigravity-key`) prints no number.

The launcher numbers its own folder question `(1/N)`, where `N` is its fixed
`setup_steps`: 1 plus the steps of the wizard when every offered engine is
chosen. The launcher test requires the two to agree. It asks for the folder when
none is saved, when the saved one cannot be used, and on `setup`, and it always
numbers the question and then passes `KAOIRO_STEPS_DONE=1`. When the check then
finds setup complete, no wizard follows and only the start is left: the
launcher prints `Setup is already complete.` and `(2/2) Starting kaoiro`, then
starts as usual. A start that does not ask for the folder numbers nothing
itself, and a wizard that follows begins at `(1/N-1)`. The question about a
version change, the image download, the server start and the pairing carry no
number.

Before the folder question, or before the wizard if the folder is not asked
for, the launcher shows once what kaoiro, the engines and the user each take
care of. This page has no number. A wizard started with Compose directly does
not show it.

### Numbered questions

| Engine | Question | Choices |
| --- | --- | --- |
| Claude Code | How to sign in ([issue #1869](https://github.com/sakuraiyuta/kaoiro/issues/1869)) | A Claude plan, or a Console account, which is billed by use |
| Codex | How to use it ([issue #1870](https://github.com/sakuraiyuta/kaoiro/issues/1870)) | A ChatGPT plan, or an OpenAI API key |
| Antigravity | How to use it ([issue #1803](https://github.com/sakuraiyuta/kaoiro/issues/1803), [issue #1781](https://github.com/sakuraiyuta/kaoiro/issues/1781)) | The user's own Google account, or a Gemini API key |
| Grok | How to use it ([issue #1871](https://github.com/sakuraiyuta/kaoiro/issues/1871)) | A Grok account, or an xAI API key |
| Muse Code | How to use it ([issue #1872](https://github.com/sakuraiyuta/kaoiro/issues/1872)) | A Meta account, or a Meta API key |
| Muse Code, only with the account | Whether Meta may train on the content, Muse Code's Contributor mode ([issue #1873](https://github.com/sakuraiyuta/kaoiro/issues/1873)) | No, or yes |
| Muse Code | Whether Meta's automatic judge may decide on permissions ([issue #1782](https://github.com/sakuraiyuta/kaoiro/issues/1782)) | Yes, or no |

The answers are part of the [completion record](#engine-selection).

Three pages include a further acceptance. A yes to Codex accepts running it
[without its command sandbox](../../adr/0085-standalone-trial.md#codex-without-its-command-sandbox).
A yes to Antigravity accepts its [one setting](#antigravitys-one-setting). A yes
to Muse Code lets it trust the shared folder at its current host path. Muse then
gets `--trust-workspace` on each start, so it loads the rules and skills saved
in the folder and turns on its tools, including kaoiro's
([Muse engine](../engines/muse-acp.md)). Without a usable host path the wizard
leaves Muse Code out. The trust that Muse saves when you open it yourself is
described on
[its page](../../operations/trial-engines/muse.md#trial-settings-and-trust).

### Sign-in in the wizard

For each engine the wizard first asks the official CLI for its status, without
showing the answer. A saved sign-in is used only after a yes. Otherwise the
wizard shows the steps, waits for Enter and opens the CLI on the terminal, then
asks for the status again. Setup cannot finish until the status is one that
counts as signed in:

| Engine | Status command | Signed in | Sign-in command |
| --- | --- | --- | --- |
| Claude Code | `auth status --json` | The kind that the user chose, see below | `auth login --claudeai` or `--console` |
| Codex | `login status` | [See below](#one-method-of-codex-grok-and-muse-code) | `login --device-auth`, because the container has no browser |
| Antigravity | `login --status` | Exit code 0 ([details](#google-account-for-antigravity)) | `login --no-browser` |
| Grok | `whoami --format json` | See below ([issue #1774](https://github.com/sakuraiyuta/kaoiro/issues/1774)) | `login --device-auth` |
| Muse Code | `usage --json` | See below ([issue #1778](https://github.com/sakuraiyuta/kaoiro/issues/1778)) | `login` |

For Claude Code, a status command that ends with a code other than 0 or 1 stops
setup and shows the reason. The status output, account names and token fields
reach no file or log. Only for a saved Claude Code sign-in does the wizard also
show the CLI's own `auth status --text`, so that the user can recognize the
account.

For Claude Code the kind of the sign-in has to match the choice:

| `loggedIn` | `authMethod` | `apiKeySource` | Kind |
| --- | --- | --- | --- |
| `true` | `claude.ai` | Any | Plan |
| `true` | `api_key` | `/login managed key` | Console |
| `true` | Any other combination | | Another method |
| `false` | | | None |

These values were measured with Claude Code 2.1.354 and made-up credentials. No
real Console sign-in has been measured. Anything that does not fit the table
counts as not confirmed. Both kinds can be saved at once, and Claude Code then
uses the plan. A sign-in of another kind therefore has to go first: the wizard
names it and asks whether to remove it, with no as the default. A yes runs
`auth logout`, which removes both kinds. A no keeps the sign-in and stops setup.

The user controls
[billing and the destination](../../operations/standalone-trial.md#risks).
Signing out later keeps the user's choice, and a start does not check the kind
of the sign-in again. Never pass credentials on the command line.

### One method of Codex, Grok and Muse Code

Setup keeps a sign-in or an API key of these three, never both. Of Antigravity
both stay, and the configuration names the one in use.

The wizard looks at what is saved when the engine's page starts and after every
change. If the file in the last row exists but is not a regular file with one
link, mode `0600` and the trial's user as owner, it runs no program, changes
nothing, names the file and stops with code 78. Otherwise it reads the program's
answer:

| Saved | Codex, `login status` on standard error | Grok, `isAuthenticated` of `whoami --format json` | Muse Code, `usage --json` |
| --- | --- | --- | --- |
| Nothing | Exit 1, `Not logged in`, and no file | `false`, and no file | Exit 1, `muse usage: not logged in: …` |
| A sign-in | Exit 0, `Logged in using ChatGPT` | `true`, and no file | Exit 0, an allowance without a reason, or none with `no_allowance` or `server_sent_no_usage` |
| A sign-in to renew | Not told apart | Not told apart | Exit 1, `usage refresh failed (terminal)` or `(credential_rejected)` |
| A key | Exit 0, `API key configured - …` | `false`, and the file | Exit 0, no allowance with the reason `api_key` |
| Both | Cannot happen | `true`, and the file | Cannot happen |
| File in `/state/home` | `.codex/auth.json` | `grok-api-key`, which kaoiro keeps | `.config/muse/auth.json` |

Any other answer is unknown, also two of these at once and a Muse sign-in without
a network. The wizard compares the answer with the user's choice:

| Saved | What follows |
| --- | --- |
| Nothing | The chosen method starts |
| Only the chosen method | A key: keep it (the default), replace it or remove it. A sign-in: use it (the default) or sign in again. Codex's program drops the old sign-in as soon as a new one starts, so there the wizard asks first, with no as the default. For the others it says that the new one replaces the old one. A sign-in of Muse Code to renew skips the first question and starts again |
| Anything else that is known | The wizard names all of it and asks whether to remove it, with no as the default. A no changes nothing and stops setup. A yes removes it: what the engine's program keeps with its official `logout`, and Grok's key, which kaoiro keeps, by deleting the file. So a Grok key alone runs no `logout`. The chosen method starts only when nothing is left |
| Unknown | Nothing changes and setup stops with code 78 |

After a key was saved or kept, only a usable key goes on. After a sign-in, a
sign-in goes on to the question above, and nothing saved or a sign-in to renew to
another try. Any other state stops setup, so an unclear answer never opens a
second sign-in. What a yes removed does not come back when the new method fails or
is stopped. If Grok's key file cannot be deleted, setup stops like after a failed
`logout`.

The key is entered as the [Gemini key](#gemini-api-key-for-antigravity) is. In
the whole step only the questions show what is typed, and what is typed before the
prompt for the key, or before the question about a saved one, is dropped. The
wizard gives it on standard input to `codex login --with-api-key` or
`muse auth set --api-key-stdin`; the installer that `cli` runs first cannot read
it. Grok has no such command, so kaoiro saves its key by the rules for the Gemini
key file. The output of these commands and of `logout` can name the account or a
part of the key and is never shown. Of a failure, also of the status in the first
table, setup shows only the exit status, in a line such as
`standalone-runner: codex login ended with 1`, before its own page.

At a start the programs of Codex and Muse Code read their own file; kaoiro does
not look at it, nor at any sign-in. Grok would also take a key from `XAI_API_KEY`,
`GROK_CODE_XAI_API_KEY` or `CURSOR_API_KEY`, and Muse Code from `META_API_KEY`, so
every start and setup drop these variables when they come from outside. With
Grok's key, `check` and `run` require a usable key file, with the exit codes of
[Antigravity's key](#engine-selection), and `run` passes only its path to
[Grok's wrapper and probes](../engines/grok-acp.md#api-key-in-the-standalone-trial).

The words are those of Codex 0.180.0, Grok 2.0.21 and Muse Code 1.5.0-R11039.1,
measured on 2026-12-29 with stand-ins for the companies. CI compares Codex's with
the wizard. The programs of Grok and Muse Code are not in CI, so measure theirs
again by hand when their pin changes. If the words changed, setup stops.

### Completion

The wizard clears the completion record before the first question and writes
it after the last one. If you decline, press Ctrl-C or close the terminal,
setup is incomplete and the next run starts from the first question. Downloads
and what is saved for each engine are kept, except a sign-in or a key that was
already removed: after your yes to that, or with Codex once a new sign-in started.
To change one part, repeat setup and keep the other answers.

The wizard, the runner and `antigravity-key` take one lock,
`/state/home/trial.lock` in the shared `runner-state` volume, before they
read any state. It excludes only its holders from each other: the runner's
main process, a wizard, a key change, and the setup steps that a wizard
passes the lock to, so a step that outlives a killed wizard still keeps
another setup out until it ends. A second one does not wait: it exits with
code 75 and changes nothing, including the completion record. Stop the
other one and retry. The lock file stays in place; removing it does not
release a lock that a process still holds.

The runner's main process is its node process, started by `exec` as the
direct child of the container's init. Node passes the lock to none of the
processes it starts, so the Antigravity wrapper, agy and their children do
not hold it. The lock is free as soon as the main process ends; those
processes end when the container's init exits right after. In that short
gap they can still run while the lock is free, and a wrapper that starts a
session then reads the key file as it is at that moment, so a key replaced
in the gap can be used. A free lock therefore does not mean that every
process able to use the key has stopped, and kaoiro does not claim that a
running agy forgets a key. Supported runner starts are the Compose `runner`
service and `standalone-runner run` as a container's command; running
`standalone-runner run` with `docker exec` in an existing container is not
supported.

| Exit code | `wizard` | `check` |
| --- | --- | --- |
| 0 | Complete | Complete. Start the stack |
| 78 | You declined the notes or a repeated download, kept what was saved for another method, entered no key, or setup could not tell what is saved | Incomplete. Run `provision` and the wizard |
| 130 | Interrupted, or input ended. The wizard says so | |
| 75 | Another setup, key change or runner holds the lock. Nothing changed | |
| 1 | Failed. The reason is on the screen | The private files are damaged. Stop and recover |

Start the runner only after 0. `check` reads the private files and writes
nothing. Docker can also return 1 for its own failures. Code 1 from `check`
covers unexpected types, owners, permissions or contents of the private
home, `runner.env` and `runner.config.json`. A damaged completion record
counts as incomplete because the wizard replaces it.

When running Compose directly, remove any setup container left by a
killed launcher or closed terminal before starting another setup.

The CLI opens in an empty temporary directory. It can update its own files
in the existing private home.

### Sign-in outside the wizard

Stop the runner, then use the one-off setup service. These commands do not
change the completion record.

| To | Compose arguments |
| --- | --- |
| Sign out of Claude Code | `run --rm --no-deps setup cli claude-code auth logout` |
| Sign out of Codex | `run --rm --no-deps setup cli codex logout` |
| See which Codex sign-in is saved | `run --rm --no-deps setup cli codex login status` |
| Sign out of Grok, which keeps an API key | `run --rm --no-deps setup cli grok logout` |
| Sign out of Muse Code | `run --rm --no-deps setup cli muse logout` |
| Sign out of Antigravity | `run --rm --no-deps setup cli antigravity logout` |

A trial started with `kaoiro-trial` has the same command in its running
container. End the agents of that engine first. For example, to sign out of
Codex:

```sh
docker exec -it kaoiro-trial-runner-1 \
  /opt/kaoiro/bin/standalone-runner cli codex logout
```

### Google account for Antigravity

In this method the unmodified program does the sign-in
([issue #1803](https://github.com/sakuraiyuta/kaoiro/issues/1803)). The wizard first runs
`agy login --status` and reads only its exit code: 0 is signed in, and anything
else opens the page with the steps. Its output contains the account's e-mail
address, so the wizard discards it. A saved sign-in is used only after a yes.
Otherwise the wizard opens `agy login --no-browser` on the terminal.

Only exit code 0 of that login counts as a new sign-in. A failed or cancelled
login exits with 1 and keeps an earlier sign-in, so the wizard does not ask
the status again: it offers to start the login again.
Ctrl-C either ends setup or counts as a failed login, depending on how the
program reads it. Neither completes setup.

After the sign-in, setup sets `antigravity.auth` to `personal-sign-in` in
`runner.config.json` and removes `antigravity.api_key_file`. The program keeps
its sign-in in `/state/home/.gemini/antigravity-cli/` in the `runner-state`
volume, where every agent in the trial can read it. Setup never changes it.
Changing the method means repeating setup; a saved key and a saved sign-in
both stay, and only the configured one is used.

Setup and a start do not prove who pays, or that the sign-in still works. When
it is missing or expired, the runner starts, and an agent's first turn fails
after 30 seconds with `antigravity_hooks_refused:timeout`. Repeat setup and
sign in. `agy logout` removes the saved sign-in from the volume and does not
contact Google. The user withdraws Antigravity's access in the Google
account's own settings. Antigravity 1.5.32 also writes the account's address to
its own files in `/state/home/.gemini/antigravity-cli/log/`, which stay after
`agy logout`; kaoiro neither reads nor removes them.

### Gemini API key for Antigravity

After the download, the wizard reads one Gemini API key from the terminal with echo off and saves
it only after a line that is exactly `y`.
Empty lines are ignored; any other line, or a whitespace-only, NUL or
over-4096-byte key, is refused, and echo stays off: `y` asks again, `n` stops
(78). Echo returns only on that `n`, on the confirming `y` before the save, on
Ctrl-C or end of input (130), and on SIGINT, SIGTERM or SIGHUP. Nothing typed
reaches the screen, a log, argv, the environment or the shell history. The
bytes are saved as is, with no newline. Google never checks the key, so a saved
key may not work. Limit: pasting a line, `y` and more saves the line and can
show the rest; a LF read after `y` or `n` can take a later question's default.

The key file is `/state/home/antigravity-gemini-api-key` in the
`runner-state` volume: a regular file with one link, owned by the setup and
runner user (`KAOIRO_UID`), mode `0600`, in the `0700` home. The wizard writes
a private temporary file in the same directory, syncs it and renames it over
the saved key, so a failed save keeps the previous key. A symlink, directory,
FIFO, second link, other owner or other mode is never used, replaced or
removed; the wizard stops with code 78 and names the file. A temporary file
left by an interrupted save, `.antigravity-gemini-api-key.*`, is reported
and kept. It can hold a key; remove it yourself when no setup is running.

Setup sets `antigravity.auth` to `gemini-api-key` and
`antigravity.api_key_file` to that path in `runner.config.json`, keeping
every other key, and does not set `cli_path`. The runner then reads the key
for each turn as described in the
[runner configuration](../configuration/runner.md#antigravity-configuration). When a key is
already saved, setup asks whether to keep it (the default), replace it, or
remove it (no is the default). Removing stops setup. Leaving Antigravity out
keeps a saved key.

To replace or remove the key without repeating setup, stop the runner and
use the one-off setup service with the Compose arguments
`run --rm --no-deps setup antigravity-key`, as for
[sign-in outside the wizard](#sign-in-outside-the-wizard). It never clears the
other answers. When Antigravity is set to sign in with the Google account, is
not selected or has no method set, it changes only the key file and says that
the key is not used. When the start uses the key, it first removes only the
key-mode line of the completion record and the two key fields, then saves or
removes the file, and after a save sets the fields and the line again last.

When the key is configured but the key-mode line is not the only current method
line of the record, or there is no record, a new key changes only the file: only
setup, which asks the question, writes the line. Removing the key then still
clears the two key fields. An interrupted change can leave key mode incomplete,
but never complete with another engine's answer missing. In these cases, or
after a configured key is removed, the next start asks for setup again.

Before it looks at the key file, it reads the configuration and, when the key is
configured, the record. It exits with code 1 when it cannot read the
configuration, or when a record that it reads is not a regular file of this user
with one link and mode `0600`. A missing record does not stop it. After that it
exits with code 78 when no key is saved. None of these exits changes anything.

Removing the key unlinks the file only. It does not revoke the key at Google
or erase copies, such as volume backups. Revoke a key you no longer use.

What the user must know: Google bills the key's owner for Antigravity's use,
within the limits set for the key. Use a key with usage limits that you can
revoke. Every agent in the trial runs as the same user and can read the file.
agy passes the key to the commands, hooks and MCP servers it starts, whose
output or the model can reveal it
([Antigravity events](../engines/antigravity-events.md)). agy can also update
itself in the writable engine cache, so the version that runs can differ from
the one setup verified; kaoiro documents this and does not turn the updater
off ([ADR-0086](../../adr/0086-engine-responsibility-boundary.md)). Repeating
setup then keeps the updated program and says that it has changed.

If both the `docker` client and the Compose plugin are killed while the
wizard waits for the key, the host terminal can stay without echo. Run
`stty sane` in that terminal to restore it. A setup container left behind is
removed by the next launcher run.

### Antigravity's one setting

agy cannot start its inner sandbox under Docker's default protection, and then
does not offer the session mode `auto`. The trial therefore runs Antigravity
in one setting: the sandbox `danger-full-access`, the approval `on-request`
and network access on, which starts agy without `--sandbox` in its `default`
mode ([permission mapping](../engines/antigravity-tools-permissions.md#the-standalone-trial)).
The runner fills an omitted axis with this setting only when the start found
the user's acceptance of it, the yes to Antigravity's page
([engine selection](#engine-selection)), and refuses the launch otherwise. A value other than this setting is refused,
never rewritten: at a new launch, in a restore record, a session switch or a
reset, before an agent is started or the running one is stopped. A record
is checked as it arrived, so an unknown value or a record that is not an
object is refused as well. The ceiling relayed to the wrapper is this setting, whatever `antigravity.max_*`
allows; a narrower configured maximum refuses the launch.

The dashboard offers no permission choice for Antigravity here. If another
client names a different value at launch, the server answers
`invalid value: sandbox`, `invalid value: approval` or
`invalid value: network_access` and creates no agent. The wrapper advertises
no switchable axis, so the server refuses a permission change with
`unsupported_permission_switch`; the wrapper itself refuses any other setting
that reaches it and keeps running this one.

### Grok's one setting

Grok's inner sandbox cannot start in the trial container either, and Grok
then refuses to start. The trial therefore runs Grok in one setting: the
sandbox `danger-full-access`, the approval `on-request` and network access
on, which starts Grok with `GROK_SANDBOX=off`. Grok's permission mode stays
at its default, `ask`; the wrapper answers its
[requests for kaoiro's own tools](../engines/grok-acp.md#requests-for-kaoiros-own-tools).
The runner fills an omitted axis with this setting. It
refuses any other value, and a record it cannot read, at the same points as
for [Antigravity](#antigravitys-one-setting), before an agent is started or
the running one is stopped. There is no separate acceptance to record: the
runner does not start unless the setup record holds the `grok-v3` line for a
selected Grok.

The dashboard offers no permission choice for Grok here, and the server
answers a launch that names another value as it does for Antigravity. The
wrapper asks for no permission synchronization, so it offers no switchable
axis, refuses a change that reaches it, and accepts the next instruction
after a failed turn without a new selection
([permission switching](../engines/grok-acp.md#permission-switching)).

### Damaged engine cache

If setup reports a damaged or ambiguous
cache, run `docker compose down` for this project **without** `-v` or
`--volumes`. Check which containers still reference the project's
`engine-cache` volume. A stopped one-off setup container can still hold
it. Remove that container only after verifying its project and that setup
has ended. If any other references remain, stop and investigate.
Confirm the exact volume name and remove only the engine cache. Keep
both state volumes. Start the trial again to download again: the step before
the runner fetches each selected engine that has no directory.

An Antigravity that updated itself is not damage. Setup keeps it and says that
its program has changed. It cannot tell an update from another change of the
same form, so it keeps that too. If setup runs during the update and reports that
placed files differ, run setup again later before you replace the cache
([what setup accepts](../../../standalone/runner/README.md)).

## Engine selection

`provision` saves a first selection in `runner.config.json`. The wizard
replaces its choice of the available engines and keeps every other setting.
[`engines.mjs`](../../../standalone/runner/engines.mjs) marks the engines that
this version does not support. `claude` is a legacy alias of `claude-code`.
`engines`, `cli` and `run` exclude all other bundled and external engines
and print the reason on stderr. These commands exit with code 78 if they
cannot parse the JSON, if `capabilities` is missing or not an array, or if no
entries remain.

On every start, including upgrades from an earlier trial, the runner
requires the private record in `/state/home/claude-choice` that the wizard
writes. It holds one line for each engine that the user accepted:

| Engine | ID in `capabilities` | Line |
| --- | --- | --- |
| Claude Code | `claude-code` | `claude-code-v2` |
| Codex | `codex` | `codex-v3` |
| Antigravity | `antigravity` | `antigravity-v2` |
| Grok | `grok` | `grok-v3` |
| Muse Code | `muse` | `muse-v3` |

An existing sign-in alone does not
count. If the record is missing, invalid or lacks a selected engine, startup
exits with code 78. Repeat setup to recover. Each line stands for the pages
that the user accepted with it: the notes for every engine, the engine's own
page and, for an answer, its question. A changed text does not make the check
stop by itself, so the line's name in `engines.mjs` changes with the text. A
change to a question that is about one answer alone renames only the line of that
answer, so the users with another answer are not asked again. The
wizard test binds the names to the texts and fails if only one of them changes.
A record with the names of an earlier version, such as `manual` or `codex`,
therefore exits with code 78, and setup asks again. Saved sign-ins and keys
stay.

The record also holds the answer to each [numbered
question](#numbered-questions) of a selected engine, as exactly one of these
lines:

| Line | Answer | What the start passes on |
| --- | --- | --- |
| `claude-code-method-plan-v1` | A Claude plan | Nothing |
| `claude-code-method-console-v2` | A Console account | Nothing |
| `codex-method-plan-v1` | A ChatGPT plan | `codex.auth_mode` `chatgpt`, see below |
| `codex-method-key-v2` | An OpenAI API key | `codex.auth_mode` `apikey` |
| `grok-method-account-v1` | A Grok account | Nothing |
| `grok-method-key-v2` | An xAI API key | `KAOIRO_GROK_API_KEY_FILE` |
| `muse-method-account-v1` | A Meta account | Nothing |
| `muse-method-key-v2` | A Meta API key | `MUSE_CONTRIBUTOR_MODE=0`, whatever the next line says |
| `muse-contributor-mode-off-v3` | Meta may not train on the content | `MUSE_CONTRIBUTOR_MODE=0` |
| `muse-contributor-mode-on-v3` | Meta may train on it | `MUSE_CONTRIBUTOR_MODE=1` |
| `muse-approval-judge-enabled-v4` | Leave the judge on | Nothing, which leaves Muse's own default |
| `muse-approval-judge-disabled-v4` | Turn it off | `MUSE_DISABLE_APPROVAL_JUDGE=1` |

The wizard writes them in the same replacement as the others. No line, more
than one, or any other line with the same beginning, such as the former
`muse-approval-judge-disabled-v2`, exits with code 78 and setup asks again. A
missing answer is never read as either one. Every command first removes the
variables from its environment. Only `run`, with the engine selected, reads the
answers again after the check (`state.mjs answer <question>`). If it cannot
read one, the runner does not start. The runner passes its environment on
unchanged, so every engine's process in that start, not only Muse's, sees the
values. The Claude Code, Codex and Grok programs measured for this trial do not
contain the name of the judge's variable.

A start with Muse Code always sets `MUSE_CONTRIBUTOR_MODE`. In a measurement with
the pinned Muse Code 1.5.0-R11039.1 and a stand-in for Meta, `muse acp` followed
`0` and `1` and ignored every other value that was tried. `0` also won against a
saved setting that turned the mode on. Without the variable it turned the mode on by itself once a settings file without an answer
existed. The measurement ends at the requests that Muse sends; how Meta treats
them was not measured. Muse opened by hand in the container follows its own
settings.

With Antigravity the record also holds the line of the chosen method, and
startup requires that the configuration agrees with it:

| Line | `antigravity.auth` | `antigravity.api_key_file` |
| --- | --- | --- |
| `antigravity-personal-sign-in-v2` | `personal-sign-in` | Absent |
| `antigravity-gemini-api-key-v2` | `gemini-api-key` | The fixed key file, which must be usable |

The record must hold exactly one of these two lines, the one that agrees with
the configuration. Otherwise startup exits with code 78 and setup asks again. A
line with an earlier name, such as `antigravity-gemini-api-key`, counts as
neither: alone it is not enough, and next to the right line it changes nothing.
In key mode an unexpected type, owner, mode or link count of the key file exits
with 1. The wizard writes the line in the same replacement as the others, after
it has checked the configuration and, for the key, the file.

With Muse Code the record also holds `muse-v3-trust=` and the exact host path that
the user trusted. Startup compares it with `KAOIRO_TRIAL_HOST_FOLDER` as a
string, without resolving either path. A missing, malformed, older or
different entry exits with code 78, and setup asks again. Only then does
`run` set `KAOIRO_MUSE_TRUST_WORKSPACE=on` for that start. Otherwise it is
`off`, whatever was inherited. It does not pass the host path on to the runner.
Changes to the folder's contents at the same path are not detected.

With Antigravity the record must also hold the exact line
`antigravity-dn-consent-v2`. The wizard writes it, in the same replacement
as the other lines, for a yes to Antigravity's page, which accepts
[its one setting](#antigravitys-one-setting). A missing line, or
any other text, exits with code 78 and setup asks again. A changed notice gets
a new version of the line. Every command first removes an inherited
`KAOIRO_TRIAL_ANTIGRAVITY_DN`. Only `run`, after that check, with Antigravity
selected and the line present, sets it to `1`; without that value the runner
refuses every Antigravity launch.

After that check, `run` sets `KAOIRO_STANDALONE=true` for the runner. It
selects the trial's fixed form of Codex
([ADR-0064 D6](../../adr/0064-codex-app-server-approval-requests.md#d6--the-standalone-trial-2026-12-17))
and of Antigravity and Grok.

The wizard downloads with `acquire`. It runs the same installation as
`engines`, then fetches and verifies each selected Grok, Muse or Antigravity
build, and stops at the first failure with the engine and the recovery.

`engines` also fetches a selected one of the three that has no directory in the
engine cache, as a version change leaves it. It takes the trial lock first and
keeps it to the end (exit code 75 if another setup, key change or runner holds
it). Only when it finds such an engine, it runs the check of a start before the
installation or any fetch: a record that setup would refuse fetches and
installs nothing, and the message says to repeat setup. Before the
installation, which can take minutes and prints nothing, it names every
selected engine that is not in the engine cache, Claude Code and Codex
included, in the language that the launcher passes in `KAOIRO_LANG`. The names
are for display only. After the installation it fetches the missing ones of the
three with the same acquisition as `acquire`. The first failure
stops it with exit code 1, and the launcher does not start the runner. The
engines placed before it stay, so the next start fetches only what is missing.
An engine that has any entry of the name the runtime looks for is left alone,
whatever the entry is or holds: starting does not reacquire or check it, so an
engine that updated itself still starts. A broken or half-written directory is
not repaired; replace the engine cache as described under
[damaged engine cache](#damaged-engine-cache). `cli` and `run` fetch none of
the three engines; they start only the one directory that setup placed for the
container's architecture and never look on `PATH`
([standalone runner image](../../../standalone/runner/README.md)).

Before acquisition, `engines`, `acquire`, `cli` and `run` replace
`runner.effective.json` in the same private directory. Both deploy scripts
use that file. With Codex selected, `run` declares `codex.auth_mode` from the
recorded method, whatever your configuration says: it tells kaoiro which models
to list, and does not choose who is billed. The other commands also run during
setup, without a record, and keep the configured value, or `chatgpt`. Edit only
the requested configuration.
Restart the runner for changes to take effect.

## Network and storage

The server uses plain HTTP on the project bridge with Erlang distribution
disabled. Only the server publishes a port, fixed to `127.0.0.1:4000`.
The two browser origins are `http://localhost:4000` and
`http://127.0.0.1:4000`. Use the
[single-use dashboard exchange](../security/authentication-authorization.md#standalone-dashboard-entry).
Neither service has an automatic restart policy.

### Dashboard link

At the end of every start, the launcher gets a new single-use link, shows it on
its terminal and then opens it in the browser. It shows the link first and
always, because an opener can succeed without a window
([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)). The link
goes to `/dev/tty` and to the opener, never to the launcher's standard output or
error, a log, the runner or the wizard. If there is no terminal and the browser
does not open, the launcher exits with code 69. In WSL, when Windows
[cannot reach the dashboard](#wsl-2), it opens no browser and exits with code
69 even with a terminal, and the terminal shows the link.

| Source | Destination | Lifetime |
| --- | --- | --- |
| `server-state` | Server only, `/var/lib/kaoiro` | Private identity, persistent stores and persona cache |
| `runner-state` | Runner and setup, `/state` | Private home under `/state/home`, including pairing and engine state |
| `engine-cache` | Runner and setup, `/opt/kaoiro/engines` | Downloaded executables, replaceable while both are stopped |
| Selected directory | Runner only, `/workspace` | Host files, retained independently |

Recreating the containers must preserve both state volumes. Deleting them
can lose data or invalidate the pairing. The
[stack measurements](../../evidence/deployment/standalone-stack-2026-12-17.md)
describe which recovery and isolation properties were exercised.
