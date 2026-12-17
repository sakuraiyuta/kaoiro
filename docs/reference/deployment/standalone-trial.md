---
title: Standalone trial stack
description: Provisioning, startup order and storage for the trial stack.
status: accepted
last_updated: 2026-12-17
related: [deployment]
---

# Standalone trial stack

The [Compose file](../../../standalone/compose.yaml) is the interface for
the trial launcher. It uses prebuilt images. A downloaded trial bundle contains
`kaoiro-trial` and `compose.yaml`. The launcher requires the wizard
commands in the matching runner image.
See the [trust boundary and consent requirements](../../adr/0085-standalone-trial.md)
before running any agent.

## Start from the release bundle

Keep the two files together outside the shared folder. Keep the file name
`kaoiro-trial` so the launcher can identify another launcher process.
Run `sh ./kaoiro-trial` in a terminal on the computer running Docker.

The first run asks for a shared folder, defaulting to
`~/kaoiro-workspace`, and opens the setup wizard. Agents can read and
change files in a non-empty shared folder. Settings such as `.claude/`
and `.mcp.json` can run commands without confirmation when an agent
opens that folder. Review it before confirming. The launcher checks
the location and write access during initial selection.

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

The launcher must check the Docker version, folder ownership and port
availability first. A missing variable fails interpolation. A missing
host directory must not be created by Docker. Do not mount a home directory,
the Docker socket or a folder containing credentials. All agents share
the workspace and runner account.

## Startup order

Serialize setup and start the server first. It commits the complete
identity before opening the stores. Wait for the server's health response.
Stop the runner before repeating setup. Pipe the server command's stdout
directly to the one-off setup command's stdin without a terminal.
Check **both** exit statuses. Do not print, persist or log the stream.

| Service | Compose arguments after selection of the project and file |
| --- | --- |
| Start server | `up -d server` |
| Before repeat setup | `stop runner` |
| Server | `exec -T server /app/bin/standalone-server runner-identity` |
| Setup | `run --rm --no-deps -T setup provision claude-code` |
| Open the official CLI on the terminal | `run --rm --no-deps setup cli claude-code auth login` |
| Only if you accept [manual management](#manual-setup) | `run --rm --no-deps -T setup manual claude-code` |
| Start both after setup | `up -d` |

The `setup` profile keeps setup out of ordinary startup. Target the service
by name for each command. It runs the runner image without the workspace
or server volume. Its `none` logging driver disables Docker log collection
for that container. Output still reaches the caller. Do not record the
terminal or redirect the pairing stream to a file. The driver does not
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

## Manual setup

**You control billing and the destination.** A key or address in the
shared folder's Claude settings can override the sign-in you just made.
Review them before accepting manual management. The trial checks neither
the account nor where requests go. Agents share one user and can read
each other's files. Observe the [consent requirements](../../adr/0085-standalone-trial.md#consequences-and-open-decisions)
before first sign-in and repeat setup.

Use the setup service with the runner stopped. Complete sign-in directly
in the official CLI. Never pass credentials on the command line. Opening
the CLI, even successfully, does not enable the engine. If interrupted,
repeat the CLI step. With an existing sign-in you can skip opening it.
Run `manual claude-code` only when you accept responsibility for these
settings. It records this choice even if you are signed out. Reopening
the CLI or signing out later keeps this choice.

The CLI opens in an empty temporary directory. It can update its own files
in the existing private home. If setup reports a damaged or ambiguous
cache, run `docker compose down` for this project **without** `-v` or
`--volumes`. Check which containers still reference the project's
`engine-cache` volume. A stopped one-off setup container can still hold
it. Remove that container only after verifying its project and that setup
has ended. If any other references remain, stop and investigate.
Confirm the exact volume name and remove only the engine cache. Keep
both state volumes. Retry the CLI step to download again.

## Engine selection

`provision` saves the requested engines in `runner.config.json`. Each of
`engines`, `cli`, `manual` and `run` reads that file and excludes Codex.
Its command sandbox could not start under
Docker's default restrictions. The trial keeps those restrictions and prints
the reason on stderr when it excludes Codex. The command exits with code 78
if it cannot parse the JSON, if `capabilities` is missing or not an array,
or if no entries remain. Only `claude-code` (legacy alias `claude`) is
eligible. Other bundled and external engines are excluded.

On every start, including upgrades from an earlier trial, the runner
requires a private, valid manual choice in `/state/home/claude-choice`.
An existing sign-in alone does not count. If the record is missing or
invalid, startup exits with code 78. Repeat manual setup to recover.
The acquisition and CLI steps can run before confirmation.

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
