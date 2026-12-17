---
title: Standalone trial stack
description: Provisioning, startup order and storage for the trial stack.
status: accepted
last_updated: 2026-12-17
related: [deployment]
---

# Standalone trial stack

The [Compose file](../../../standalone/compose.yaml) is the interface for
the trial launcher. It uses prebuilt images. This stage provides provisional
configuration. Provider sign-in and the interactive wizard are separate.
See the [trust boundary and consent requirements](../../adr/0085-standalone-trial.md)
before running any agent.

## Inputs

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
| Server | `exec -T server /app/bin/standalone-server runner-identity` |
| Setup | `run --rm --no-deps -T setup provision claude-code` |
| Start both after provisioning | `up -d` |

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
mount, installs the selected available engines and starts the launch shim.
To retry a failed download, stop the runner, use
`run --rm --no-deps -T setup engines` and start the runner again.
Compose orders the containers. Confirm registration separately.
The runner uses `ws://server:4000/runner`.

## Engine selection

`provision` saves the requested engines in `runner.config.json`. On every
`engines` or `run`, the trial reads that file and excludes Codex before
installation and registration. Its command sandbox could not start under
Docker's default restrictions. The trial keeps those restrictions and prints
the reason on stderr when it excludes Codex. The command exits with code 78
if it cannot parse the JSON, if `capabilities` is missing or not an array,
or if no entries remain. Include `claude-code` to run the trial.

Both deploy scripts use the resulting `runner.effective.json` in the same
private directory. The trial replaces that file on each invocation. Edit
only the requested selection. Restart the runner for changes to take effect.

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
