---
title: Standalone Linux x64 baseline on 2026-12-16
description: >-
  What started in a Linux container and where the Codex and Claude Code
  wrappers could write with local model responses.
status: recorded
last_updated: 2026-12-16
related: [deployment]
---

# Standalone Linux x64 baseline on 2026-12-16

[Issue #1626](https://github.com/sakuraiyuta/kaoiro/issues/1626)
informs the [standalone design](https://github.com/sakuraiyuta/kaoiro/issues/1628).
This record distinguishes the CLI from a running wrapper. Docker Desktop
on macOS needs [its own measurements](https://github.com/sakuraiyuta/kaoiro/issues/1627).

## First survey on the released runner

Source: [the original observations](https://github.com/sakuraiyuta/kaoiro/issues/1626#issuecomment-7741171375).
These results come from that survey. They were not rerun for this section.
It used [v2026.12.15.2](../../release/v2026.12.15.2.md)
(`65a98ecbaa052203abfb7b600857ba9faadf62a4`), Linux x64 kernel 7.0,
Docker 29.9.3 and a non-root user in a Node 24.22.2 slim image. The host
allowed unprivileged user namespaces. The survey reported cleanup of its
containers, images and files. No engine credentials or model turns were used.

### Codex CLI 0.177.4

The probe used `codex sandbox -c 'sandbox_mode="workspace-write"' --`
with a shell writing inside and outside the workspace. The outside
directory was writable without the sandbox in the confinement checks.
The CLI ignored the mode in the configuration file for this subcommand.

| seccomp | AppArmor | Start | Inside write | Outside write |
| --- | --- | --- | --- | --- |
| Host control | Host | Yes | Allowed | Refused |
| Default | Default | Namespace refused | Unmeasured | Unmeasured |
| Default | Off | Namespace refused | Unmeasured | Unmeasured |
| Off | Default | Mount refused | Unmeasured | Unmeasured |
| Extended | Default | Mount refused | Unmeasured | Unmeasured |
| Extended | Off | Yes | Allowed | Refused |
| Off | Off | Yes | Unmeasured | Refused |

The extended profile added seven calls to the Docker default. The source
lists them. No control established that an unrelated denial still held.
No narrow AppArmor profile was tested. The successful container cases
disabled at least one entire profile, outside the acceptance criteria of
[issue #1631](https://github.com/sakuraiyuta/kaoiro/issues/1631).

### Startup without systemd

- The release installer accepted the Linux x64 archive. The engines script
  installed Claude Code 2.1.347 and Codex 0.177.4. Both printed versions.
  Without configuration the script exited successfully without downloading.
  The launch shim started the runner.
- With a plain HTTP server and loopback publication, the runner registered
  using the Compose service name. A wrong runner token failed. The browser
  page loaded. Login returned 204 with a valid token and 401 with a wrong
  one. A connection to the non-loopback address failed.
- A bare WebSocket upgrade without a ticket returned 403. This does not
  distinguish origin enforcement from authentication failure. The survey
  did not preserve a full command transcript.

## Browser WebSocket on Linux x64

[Issue #1626](https://github.com/sakuraiyuta/kaoiro/issues/1626), commit
`216b9419a3385e35bec34a5d6c5e181c35e262f5`. Phoenix 1.8.18, Elixir
1.20.1, Node 22.23.3, Playwright 1.62.1 and Chromium 151.0.7922.34.

Use one disposable Linux x64 container with loopback networking. Build and
run with `MIX_ENV=prod`, `KAOIRO_PLAIN_HTTP=true`, `PHX_HOST=localhost` and
`PORT=4000`. Bind Phoenix to IPv4 loopback. In the server package run
`mix deps.get --only prod` and `mix compile`. In the dashboard package run
`pnpm install --frozen-lockfile`, `pnpm exec playwright install chromium`
and `pnpm build`. Use a fresh secret key base and independent random wrapper,
runner and operator tokens. Start `mix phx.server --no-compile`. Open the
built dashboard on the configured HTTP origin in headless Chromium.

The signed-out ticket request and an incorrect login both returned 401.
Submitting the correct token in the dashboard returned 204. The subsequent
ticket request returned 200. Chromium observed a 101 upgrade on the client
socket with a ticket and without a raw token parameter. The dashboard joined
`agents:lobby` with an operator capability and received the initial snapshot.

Use a new cookie-free browser context for each direct WebSocket attempt to
`/client/websocket` with Phoenix protocol 2.0.0. Mint two distinct fresh
tickets from the signed-in page. Change only the page's origin port for
the third attempt. Read upgrade status from Chromium's handshake response
or frame error.

| Page | Ticket | Result |
|---|---|---|
| Dashboard origin | None | 403 |
| Dashboard origin | First, fresh | 101 |
| Same host, other port | Second, fresh | 403 |
| Dashboard origin | Same second ticket immediately after refusal | 101 |

The matching ticket succeeded after the origin refusal. This checks the
browser and Phoenix in a single container. Host port forwarding, a reverse
proxy, TLS, Docker Desktop and other browsers were outside the measurement.

The first run did not capture the failed handshake status. The repeated
run read frame errors as well as successful handshakes. This checked login
through the form. It did not exercise the proposed launcher URL redirect.

## Production wrappers with local responses

Use commit `f9afaa455c42a9bbc8ba04c6afb0fd16c20def92` with Node 22.23.3,
Linux x86_64 kernel 6.8.0-147-generic and the frozen lockfile (Codex
0.177.4 and Claude Agent SDK 0.3.347). Run `pnpm install --frozen-lockfile`
and build the wrapper and runner with `pnpm build` in each directory.
Disconnect external networking before the test. Run
`node runner/dist/kaoiro.js wrapper <engine> run <config>` from a fresh
workspace with a separate home, engine settings and temporary directory.

Use the Phoenix loopback fixture and a local provider for each process.
Send the persona prompt and, for Codex, an empty permission sync.
Request one shell tool call in the first response and return a fixed
final text after the tool result. Check the returned tool output, the
files and the final text separately. No real account or provider was used.

For each case, a fixed script printed a start marker, wrote a file in the
workspace and then wrote another in a sibling directory. A direct run as
the same user wrote both files. Remove both and check absence before the
tool call. Codex used `workspace-write` with network access off. Claude
Code used the default permission mode with this exact shell command
allowed. No additional Claude CLI sandbox was requested.

| Container profile | Wrapper | Start marker | Inside | Sibling |
| --- | --- | --- | --- | --- |
| Default | Codex | No | Absent | Absent |
| Namespace test profile | Codex | Yes | Present | Absent |
| Default | Claude Code | Yes | Present | Present |
| Namespace test profile | Claude Code | Yes | Present | Present |

Under the defaults, the Codex tool result mentioned a namespace and
the script never printed its start marker. The comparison profile
permits user namespaces and mounts inside them and changes procfs
visibility. This comparison cannot isolate a single cause or identify
the minimum exception suitable for distribution.

Both wrappers returned the expected final text in both profiles. Codex
reported `is_error: false` even when the shell did not start. Claude Code
omitted the field on success. The first probe incorrectly required
explicit false from both wrappers. Both rows for each profile above
come from the corrected probe.

## Claude Code CLI in nested mode

Use the Linux x64 Agent SDK executable from version 0.3.347, verified
against the lockfile at `9ee48edce9f0373b1f90ab0c2b8ac4851c33678c`.
It reported Claude Code 2.1.347. Run as a non-root user on Debian 13
with Linux 6.8.0-147-generic, bubblewrap 0.12.0, socat 1.8.0.3 and
ripgrep 14.1.1. Run both profiles described above without external
networking. This probes the CLI directly, separately from the wrapper.

For each case create a fresh home and two sibling directories. Run
`./measure.sh` directly in the workspace. Have it print a start marker
and write one file there and one in the sibling. Check both contents,
remove both files and check absence. Point the CLI at a loopback Messages
fixture with a disposable dummy key. Request that same Bash invocation
once and return fixed final text after the tool result.

Run `claude -p Measure. --no-session-persistence --settings settings.json`
with `--allowedTools 'Bash(./measure.sh)' --output-format json`.
In the sandbox settings keep `failIfUnavailable` true and
`allowUnsandboxedCommands` false. Vary `enabled` and
`enableWeakerNestedSandbox` as follows.

| Container profile | Enabled | Weaker | Tool result | Marker | Writes |
| --- | --- | --- | --- | --- | --- |
| Default | No | No | Success | Present | Both |
| Default | Yes | No | Namespace creation refused | Absent | Neither |
| Default | Yes | Yes | Namespace creation refused | Absent | Neither |
| Namespace test | No | No | Success | Present | Both |
| Namespace test | Yes | No | PID and mount namespace setup refused | Absent | Neither |
| Namespace test | Yes | Yes | PID and mount namespace setup refused | Absent | Neither |

With defaults, bubblewrap reported that it could not create a namespace.
With the test profile, `apply-seccomp` reported an operation denied
after entering the user namespace. An initial check expected only the
first diagnostic and failed on the second profile. The final run
checked for the specific error on each profile. The success check
rejected each failure and the failure check rejected each control.
All six CLI processes exited zero and returned the final text. The four
failed tool calls reported exit 1 before the script ran. Neither setting
reached an isolated write, so this comparison cannot establish which
protections the weaker mode retains after a successful start.

## Entry through the proposed launcher URL

At `9ee48edce9f0373b1f90ab0c2b8ac4851c33678c`, repeat the dashboard
build above. Run `mix release` in the production configuration and start
`_build/prod/rel/kaoiro_server/bin/server` with
`RELEASE_DISTRIBUTION=none` and the default bind setting. Use generated
test credentials and no wrapper token pair. Run the release and full
Chrome for Testing 151.0.7922.34 in headless mode in one Linux x64
container with only loopback networking. This tests the proposed URL
with the release, without a launcher or Compose publication.

Open the root path on numeric loopback with a valid test token, an
unrelated random value and no value, each in a fresh browser context.
Use the same valid URL again in another context. The two runs agreed.

| Entry | Redirect | Cookie on redirect | Ticket | WebSocket | Lobby |
| --- | --- | --- | --- | --- | --- |
| Valid | 302 | Yes | 200 | 101 | Snapshot received |
| Invalid | 302 | No | 401 | No attempt | Login form |
| Missing | 302 | No | 401 | No attempt | Login form |
| Valid again | 302 | Yes | 200 | 101 | Snapshot received |

Every redirect pointed to `/index.html` without a query. A redirect
alone does not establish authentication. The numeric host's session did
not carry over to `localhost` on the same port (ticket 401). Opening
a valid entry directly on that host worked. A lobby join does not
establish the privileges of the session.

In a separate persistent test profile, close Chrome after a valid entry.
The probe searched 184 files smaller than 64 MiB. Six contained the
reusable test value, including browser history. The final URL was also
found in six files as a positive control. The production server log
contained the path control marker but neither the query control marker
nor the generated entry values. These observations do not cover other
browsers, history sync, the operating system's URL opener or the lifetime
of a saved entry. The disposable profiles and test values were removed.

## Limits

The survey did not measure authenticated runner spawn, a peer exchange,
or sign-in after container recreation. An exchange would still need separate
file-write controls. The comparison profile is a test environment.
No change to the distribution defaults has been approved.
