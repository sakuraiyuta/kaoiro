---
title: Standalone trial stack
description: Provisioning, startup order and storage for the trial stack.
status: accepted
last_updated: 2026-12-17
related: [deployment]
---

# Standalone trial stack

The [Compose file](../../../standalone/compose.yaml) is the interface for
the trial launcher. A downloaded trial bundle contains `kaoiro-trial` and
`compose.yaml` and uses prebuilt images. The terminal wizard in the matching
runner image guides the first setup. This version supports Claude Code
under your own management. Read the [risks](#risks) before running any agent.
The [publication procedure](../../operations/trial-publication.md) describes
how the release pins its images.

## Risks

Use this trial only on a computer you trust, with a folder you can afford
to expose. See the [trust boundary](../../adr/0085-standalone-trial.md)
for the reasons. The wizard asks you to accept two risks.

**Agents share everything.** They run as one user and can run commands.

- Any agent can read and change the shared folder, the sign-ins, keys,
  settings and conversations of every agent, the runner's files including
  its token, and the downloaded engine programs.
- An agent can impersonate the runner or another agent.
- Settings in the shared folder can start commands as soon as an agent
  opens it, without asking you. Claude Code does this for hooks under
  `.claude/` and for servers in `.mcp.json`. After one bad change, do not
  rely on later approval requests to protect you.
- A change made today can affect a sign-in or key you add later. For a clean
  start, remove the trial and set up a new one with an empty folder.

Do not share a folder that holds anything a link inside a private directory
such as `~/.ssh` points to, for example a dotfiles folder with your SSH
configuration. The launcher checks only the private directories' own paths.

**Agents can use your network.** They can reach the internet, other
devices on your local network and services on this computer. Publishing the
dashboard only on this computer limits who can connect to it. It does not
limit where agents can connect. They could send out anything they can read.

## Start from the release bundle

Keep the two files together outside the shared folder. Keep the file name
`kaoiro-trial` so the launcher can identify another launcher process.
Run `sh ./kaoiro-trial` in a terminal on the computer running Docker.

The first run asks for a shared folder, defaulting to
`~/kaoiro-workspace`, and opens the setup wizard. The launcher checks
the location and write access when you choose a folder. Review the
[risks of a non-empty folder](#risks) before confirming it.

| Command | Effect |
| --- | --- |
| `sh ./kaoiro-trial` | Start the trial and sign in through a single-use link in the browser. |
| `sh ./kaoiro-trial setup` | Choose the shared folder again. Stop the runner and repeat the wizard while retaining credentials. |
| `sh ./kaoiro-trial stop` | Stop the services and retain state. |
| `sh ./kaoiro-trial remove` | List the trial resources and ask before removing them, including stored credentials. Keep the shared folder. |

Start Docker or free port 4000 if the launcher reports a conflict. After
interrupting an operation, run the same command again. The launcher
recovers abandoned setup containers. Run `sh ./kaoiro-trial setup` to
choose another folder if the saved location has moved or points elsewhere.
If the launcher still reports an active operation after all trial launchers
have stopped, remove the lock file named in the message and retry.
If the runner fails to register, use the printed Docker log command to
check its startup error, then run setup again to review the trial settings.
If engine preparation fails, read its error first. For a failed download,
check the network and retry. For damaged saved settings, remove the trial
and start again. Removal deletes saved sign-ins.

To change versions, run the same startup command from the new bundle.
After you confirm in the terminal, the launcher pulls the images, replaces
the engine cache and retains both state volumes. An older image may be unable
to read data updated by a newer release. Restoring an old image alone does not
restore data.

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
created by Docker.
Do not mount a home directory, the Docker socket or a folder containing
credentials. All agents share the workspace and runner account.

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
`run --rm --no-deps -T setup engines` and start the runner again.
Compose orders the containers. Confirm registration separately.
The runner uses `ws://server:4000/runner`.

## Setup wizard

Run it after `provision` with the runner stopped. It asks for consent to
both risks, lets you choose engines, downloads them and opens the official
CLI for sign-in. Without a terminal it exits with code 1 and changes nothing.

**You control billing and the destination.** A key or address in the
shared folder's Claude settings can override the sign-in you just made.
Review them before you accept. The trial checks neither the account nor
where requests go. The wizard shows the CLI's own status and uses only its
exit code, as a sign that a sign-in is saved. It requires one to finish.
Signing out later keeps your choice. Never pass credentials on the
command line.

The wizard clears the completion record before the first question and writes
it after the last one. If you decline, press Ctrl-C or close the terminal,
setup is incomplete and the next run starts from the first question. Saved
sign-ins and downloads are kept. To change one part, repeat setup and keep
the other answers. Run only one setup at a time.

| Exit code | `wizard` | `check` |
| --- | --- | --- |
| 0 | Complete | Complete. Start the stack |
| 78 | You declined, or no engine is ready | Incomplete. Run `provision` and the wizard |
| 130 | Interrupted, or input ended | |
| 1 | Failed. The reason is on the screen | The private files are damaged. Stop and recover |

Start the runner only after 0. `check` reads the private files and writes
nothing. Docker can also return 1 for its own failures. Code 1 from `check`
covers unexpected types, owners, permissions or contents of the private
home, `runner.env` and `runner.config.json`. A damaged completion record
counts as incomplete because the wizard replaces it.

When running Compose directly, remove any setup container left by a
killed launcher or closed terminal before starting another setup.

The CLI opens in an empty temporary directory. It can update its own files
in the existing private home. To open it outside the wizard, for example
to sign out, use `run --rm --no-deps setup cli claude-code auth logout`
with the runner stopped. This does not change the completion record.

If setup reports a damaged or ambiguous
cache, run `docker compose down` for this project **without** `-v` or
`--volumes`. Check which containers still reference the project's
`engine-cache` volume. A stopped one-off setup container can still hold
it. Remove that container only after verifying its project and that setup
has ended. If any other references remain, stop and investigate.
Confirm the exact volume name and remove only the engine cache. Keep
both state volumes. Repeat setup to download again.

## Engine selection

`provision` saves a first selection in `runner.config.json`. The wizard
replaces its choice of the offered engines and keeps every other setting.
Only `claude-code` (legacy alias `claude`) is offered in this version.
`engines`, `cli` and `run` exclude all other bundled and external engines
and print the reason on stderr. Codex also needs a command sandbox that
could not start under Docker's default restrictions. The trial keeps those
restrictions. These commands exit with code 78 if they cannot parse the
JSON, if `capabilities` is missing or not an array, or if no entries remain.

On every start, including upgrades from an earlier trial, the runner
requires the private record in `/state/home/claude-choice` that the wizard
writes. An existing sign-in alone does not count. If the record is missing
or invalid, startup exits with code 78. Repeat setup to recover.

Before acquisition, `engines`, `cli` and `run` replace `runner.effective.json`
in the same private directory. Both deploy scripts use that file. Edit only
the requested selection. Restart the runner for changes to take effect.

## Network and storage

The server uses plain HTTP on the project bridge with Erlang distribution
disabled. Only the server publishes a port, fixed to `127.0.0.1:4000`.
The two browser origins are `http://localhost:4000` and
`http://127.0.0.1:4000`. Use the
[single-use dashboard exchange](../security/authentication-authorization.md#standalone-dashboard-entry).
Neither service has an automatic restart policy.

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
