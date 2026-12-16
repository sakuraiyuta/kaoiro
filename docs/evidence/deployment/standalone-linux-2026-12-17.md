---
title: Offline peer exchange in a Linux x64 container
description: >-
  Reproduction notes and controls for the standalone authentication and
  message delivery survey.
status: recorded
last_updated: 2026-12-17
related: [deployment]
---

# Offline peer exchange in a Linux x64 container

[Issue #1626](https://github.com/sakuraiyuta/kaoiro/issues/1626)
needs a baseline for distinguishing launch and delivery failures from
provider sign-in failures. This supplements the
[earlier Linux measurements](standalone-linux-2026-12-16.md).
Use these controls again when testing separate Compose services.

## Setup

At `ef7c9b6aa1c4ed87d8d2911b414c04311ce78eb9`, build the server with
`MIX_ENV=prod` and `KAOIRO_PLAIN_HTTP=true` using
`mix deps.get --only prod` and `mix release` in the server directory.
Run `pnpm install --frozen-lockfile` at the root and `pnpm build` in the
wrapper and runner directories. The lockfile selects Claude Agent SDK
0.3.347 and Codex 0.177.4. Use Node 22.23.3 as a non-root user on Linux
x64 (kernel 6.8.0-147-generic). Run all processes in one disposable
container with loopback networking only.

Start `_build/prod/rel/kaoiro_server/bin/server` with the same HTTP
setting, `PHX_HOST=localhost`, port 4000, default bind address and
`RELEASE_DISTRIBUTION=none`. Generate independent random signing material,
admin and viewer tokens and one runner token. Leave
`KAOIRO_WRAPPER_TOKENS` unset. Start `node runner/dist/kaoiro.js runner`
with a configuration file naming the loopback runner endpoint, one
temporary workspace and the two engines. Give the runner its own token
and fresh home. Use local Messages and Responses fixtures for the two
CLIs, with a disposable dummy key for Messages. No real provider session
or external model request was involved.

## Launch and controls

- With no provider fixture listening, the network namespace had no TCP
  listener before startup. The only TCP listener sampled after server
  startup, runner registration and each wrapper join was port 4000 on
  the IPv6 wildcard address. IPv4 loopback worked. The exchange runs
  also had the fixture on an ephemeral IPv4 loopback port. These are
  snapshots of the kernel TCP tables, not a host publication test.
- POST JSON to `/session/new`. The runner token returned 401. Admin and
  viewer tokens each returned 204. Each cookie yielded a ticket and
  admitted the client to `agents:lobby`.
- Send `spawn` as viewer and then as admin outside the allowed workspace.
  The server returned `forbidden` and `cwd_not_allowed`, respectively.
  Admin launches in the workspace returned distinct agent IDs. Wait for
  a non-clear `wrapper_build_info` event for each ID. Both wrappers joined.

## Delivery through the real wrappers

Launch the recipient first. Start Claude Code with an initial marker.
Have the Messages fixture request the kaoiro send tool once. Approve it
through the admin client. Send a marked request with `done=false`.
On seeing it in the recipient's input, return a tool call that replies
with a different marker and `done=true` in that conversation. For Codex,
use the Responses custom tool call for `exec` and match the conversation
ID in the input against the request event. Approve the second Claude
Code send when using two Claude Code agents.

| Recipient | Request, turn 1 | Reply, turn 2 | Reply in sender input |
| --- | --- | --- | --- |
| Claude Code | Yes | Yes | Yes |
| Codex | Yes | Yes | Yes |
| Codex, first send denied | No | No | No |

Check both message bodies, turn numbers and the shared conversation ID
in the server events. Require the reply marker alongside the initial
marker in a subsequent sender request. With Codex, the final check also
saw two completed sender results and one completed recipient result.
Denying the first send instead produced one sender result and zero
inter-agent events in the observation window (105 polls at 100 ms).
The exchange check failed as expected. Restoring approval passed.

Early probes missed input before the last message or selected an unrelated
UUID. A separate run with both sends marked done observed both events
but did not confirm the reply in a subsequent sender input. That case
remains inconclusive. The passing cases cover an open request.

This tests scripted delivery. It does not show that a model will choose
the tool, that the Codex shell can start, or that the setup isolates
credentials. Separate services, real provider turns and persistence across
recreation still need their own measurements.
