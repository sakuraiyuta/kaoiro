---
title: A standalone trial with a separate server and one shared workspace
status: accepted
date: 2026-12-16
last_updated: 2026-12-30
related_adrs: [11, 13, 18, 23, 24, 64, 75, 86]
---

# ADR-0085 — A standalone trial with one shared workspace

## Context and status

[ADR-0018](0018-runner-distribution.md) rejected containers for a runner
that needed the host's credentials, processes and working directories.
[Issue #1628](https://github.com/sakuraiyuta/kaoiro/issues/1628)
proposed a narrower purpose. One person would try kaoiro
on macOS arm64 or Linux x64 using a fresh installation and one folder.
Host-native tools and regular deployments remain outside this edition.
On 2026-12-21 the operator [added WSL 2](https://github.com/sakuraiyuta/kaoiro/issues/1638#issuecomment-7908522529)
on Windows x64 to the systems, with the same decision.

The operator accepted the shared-state and network risks (OQ3) for this
design.
The operator [authorized implementation](https://github.com/sakuraiyuta/kaoiro/issues/1628#issuecomment-7779656405)
with fresh CLI sign-ins on existing subscriptions. The
[Linux](https://github.com/sakuraiyuta/kaoiro/issues/1626) and
[Apple silicon](https://github.com/sakuraiyuta/kaoiro/issues/1627)
surveys informed the boundary. On the first working Compose stack, test
peer exchange across the two services, real turns and sign-in after
recreation. Claim support only for tested combinations of engine,
sign-in method and operating system.
Publication requires separate approval.

## Decision

Use two long-running Compose services on a project bridge. Require Docker Engine
28.0.0 or later. The launcher checks the server version before setup
and refuses older or unknown versions. Earlier versions can expose a
[loopback publication to network neighbors](https://docs.docker.com/engine/network/port-publishing/).
The server runs the production release and owns its signing material, client
authentication and stores.
The runner image contains the wrappers. Use that image in a separate
[one-off setup service](../reference/deployment/standalone-trial.md#startup-order)
for provisioning and the interactive wizard before normal startup.
Only the HTTP service on TCP 4000 may listen on the
server bridge interface. Disable automatic Erlang distribution in the
trial server with [`RELEASE_DISTRIBUTION=none`](https://hexdocs.pm/mix/Mix.Tasks.Release.html).
An image-baked cookie cannot protect the server's private state.
Recovery procedures using release RPC do not apply to this edition.
Before distribution, verify the bound addresses and ports in both
containers and on the host. Check the actual listening sockets as well
as the Compose publication.

The server, runner and one-off setup service run as non-root with no added
capabilities, Docker socket, privileged mode, host networking or host PID
namespace. Start with Docker's normal
seccomp and AppArmor restrictions. There is no exception to them. Operator
access permits commands in the runner container and writes to shared files.
The host user, Docker administrator, local launcher and browser are trusted.
Do not use this edition on an untrusted shared host.

The launcher alone chooses a new empty folder by default. Resolve symlinks
and reject root, home, its ancestors and any overlap with installation
files. Exclude the user's Docker and SSH settings and the Docker socket.
Exclude a folder that is, contains or sits inside the directory in
`XDG_RUNTIME_DIR`, `/run/user/<uid>` outside macOS, or `/tmp/.X11-unix`.
Other control sockets are not detected. Folder selection cannot detect
arbitrary secrets. Confirm a
nonempty folder with a warning about host access. Mount only that folder
read-write from the host into the runner. Restrict `cwd_allowlist` to it.
Support host user IDs different from the image default. Verify actual
ownership. Require files created there to belong to the host user and
both sides to be able to modify them. Refuse setup on a mismatch without
recursively changing ownership. Never execute launcher code or load Compose
settings from that folder. Treat its contents as agent-writable on the host.

Use separate volumes for server state, runner configuration and credentials,
and disposable engine binaries. Treat full engine homes, including
conversation history, as private persistent state. Persist the full server
store path mapping from the regular Compose deployment.
Keep server state out of every runner
and wizard mount. Recreating containers or deleting the engine cache must
preserve credentials and stores. Confirm removal by resource name and retain
the workspace and unrelated resources. Replacing the image does not
reverse a data migration. Do not promise that an older image can open
state written by a newer one.

## Credentials and startup

1. The launcher serializes setup, replacement and removal. The server
   entry point generates a fresh signing key, random admin client token,
   host ID and distinct random
   runner token on first use. Write a private complete set atomically in
   server-only storage. Reuse it across starts. Refuse partial state or
   mismatches. Resume an interrupted initial transfer from the intact
   server set. For conflicting existing state, stop and require recovery
   of the matching set from the user's own backup. If none exists, the
   user can preserve the old state offline and start fresh with empty
   storage. This does not recover the previous data. The trial provides
   neither automatic backups nor concurrent installations. Never silently
   rotate keys. Feed the server process
   `SECRET_KEY_BASE`, `KAOIRO_CLIENT_TOKENS` (admin) and
   `KAOIRO_RUNNER_TOKENS` (host ID pair) from that storage at runtime.
2. The launcher transfers only host ID and runner token from the server to
   runner setup over private non-logging standard streams. Validate values
   as data. Write the ID in configuration and the token in a private
   `runner.env` (0600). The launch shim sources this file, so only generated
   assignments belong there. Treat runner output as untrusted data. Use no
   shared server mount, image secret, Compose secret value, printed URL
   or agent-visible admin credential.
3. Production [Auth](../../server/lib/kaoiro_server/auth.ex) rejects
   unregistered runners. Keep `KAOIRO_WRAPPER_TOKENS` unset. Production
   still requires the existing server-signed agent token minted on spawn.
   A runner token cannot authorize an operator action. Keep permission
   defaults and tool ceilings unchanged.
4. Verify readiness and ownership of the published port before opening
   the dashboard. Stop on conflict or uncertainty. Use a fresh single-use
   URL for each launch, including a launch against a running server.
   Never give the launcher the reusable admin token.

### Single-use dashboard entry

[Q342 B](https://github.com/sakuraiyuta/kaoiro/issues/1628#issuecomment-7772247158)
keeps automatic sign-in. In the
[Linux browser test](https://github.com/sakuraiyuta/kaoiro/issues/1626#issuecomment-7771679197),
a redirect removed the query from the address bar, but the same URL
worked in a fresh browser context and survived in history. A short
expiry alone would still permit replay during its validity window.

The launcher invokes a private command inside the verified server
container. Only that container can issue a code. Expose no issuance
route on the network. Return only the code on a private, non-logging
stream. The runner and wizard receive neither the code nor the URL.
Enable the exchange only for the single-server trial, off by default.

Generate a fresh unpredictable code from 32 random bytes. Keep at most
one pending code, storing only its digest and expiry. It expires after
180 seconds or upon replacement or server restart, whichever comes first.
Leave the storage and coordination mechanism to the server design.

On 2026-12-24 the operator
[decided](https://github.com/sakuraiyuta/kaoiro/issues/1868#issuecomment-8036895492)
to show the URL on the launcher's terminal at every start and to raise the
expiry from 60 to 180 seconds, because an opener can succeed without a window
([issue #1858](https://github.com/sakuraiyuta/kaoiro/issues/1858)). This has two
effects. An unused, valid code is on the terminal at every start until the
browser redeems it, not only when no browser opens. And a code that is never used
stays valid for up to 180 seconds. Both rest on the trusted terminal, launcher
and browser of this edition.

Open `http://127.0.0.1:4000/?launch_ticket=…` in the trusted browser.
The name matches the existing [log filter](../../server/config/config.exs).
At [RootRedirect](../../server/lib/kaoiro_server_web/root_redirect.ex),
validate and consume the code atomically before issuing any session,
even for a browser with a valid cookie. A wrong guess must not consume
the pending code. Never fall back to token login on a failed exchange.
Keep unrelated login paths unchanged.

Resolve the admin credential only inside the server. Keep the existing
encrypted cookie, identity protections and WebSocket ticket flow.
Redirect to `/index.html` without the query and prevent caching of the
exchange. Rejection grants no session and preserves an existing one.
If signed out, tell the trial user on screen to run the launcher again.
Do not ask for a token the user never received.

**Later decision.** With [ADR-0096](0096-bundle-independent-web-client.md), the
exchange redirects to the configured client, `/web/index.html` by default.

The browser or OS may retain the URL. Anyone who obtains a live code
could use it first. Keep codes and credentials out of logs. The server
[unit](https://github.com/sakuraiyuta/kaoiro/issues/1666) covers the
exchange, sign-in guidance and authentication reference.
Test simultaneous redemption by two fresh clients. Only one may obtain
an admin session. Check replay, expiry, replacement, restart, invalid
inputs, a live session and the default deployment with the feature off.
Verify that the runner cannot issue codes and that codes cannot serve
as client tokens. Removing consumption must fail the replay test.

At acceptance on Linux and macOS, check actual logs, sign-in, reload
and replay in a fresh browser context after logout. Check the ticket
and lobby after the redirect. Keep the history scan as a one-time
observation.

### Network settings

Build and run the server with `KAOIRO_PLAIN_HTTP=true`, `PHX_HOST=localhost`
and `PORT=4000`. Listen on the container interface. Publish only
`127.0.0.1:4000:4000`, with no widening option. Plain HTTP removes forced
TLS and the Secure cookie flag. Cookies are not isolated by port. Preserve
[the origin list](../../server/config/runtime.exs) for exactly
`http://localhost:4000` and `http://127.0.0.1:4000`. Use
`ws://server:4000/runner` internally. The runner derives `/wrapper`.
These clients omit Origin and still need credentials. Do not add the service
name to browser origins or disable checks. The bridge carries plaintext.

## Consequences and open decisions

The [operator accepted OQ3a and OQ3b](https://github.com/sakuraiyuta/kaoiro/issues/1628#issuecomment-7768300935)
(Q340 and Q341) for a trusted single-user trial.
All engines run as one user and may
read or alter each other's credential files and runner state, including
the runner token. A peer may impersonate the runner or another wrapper,
read conversations or alter configuration, shell input and cached engines.
A user can change one key without losing other settings. Credentials
added later are exposed to changes left behind by earlier agents. Warn
before reusing state. For a clean start, set up a fresh installation with
an empty workspace. Agents may reach the internet, the LAN and host
services, even with a loopback publication.
Explain the full shared-state and network risks in the guide and obtain
the user's consent before the first sign-in and when running setup again
over existing state. Ordinary starts do not repeat the wizard.
Stop setup if the user declines. Since 2026-12-24 one page and one answer
cover both risks, and each engine has a page of its own
([issue #1868](https://github.com/sakuraiyuta/kaoiro/issues/1868)).

Use the existing installer, launch shim and engine acquisition without
systemd. Ship no engine binaries. Keep API keys private (0600) and pass
each only to its selected engine and probes. That routing cannot isolate
same-user processes. File layout and key handling belong to
[issue #1633](https://github.com/sakuraiyuta/kaoiro/issues/1633).

For Claude Code use direct sign-in by the user in the official
unmodified CLI. The wizard may start it with the user's terminal and check
success. It must never ask for, capture, copy, relay or display subscription
credentials or collect a setup token. Keep the API key alternative: since
2026-12-24 the wizard also offers the CLI's own Claude Console sign-in, which
is billed by use, and builds no key entry of its own
([issue #1869](https://github.com/sakuraiyuta/kaoiro/issues/1869)).
For Codex the wizard opens the device code sign-in of its official CLI in the
same way. Since 2026-12-30 setup also takes an API key for Codex, Grok and Muse
Code and keeps one method of each, so that nobody pays in a way they did not
choose last. The official CLIs of Codex and Muse Code save the key. Grok's cannot,
so kaoiro keeps that one as it keeps Gemini's ([issue #1870](https://github.com/sakuraiyuta/kaoiro/issues/1870),
[issue #1871](https://github.com/sakuraiyuta/kaoiro/issues/1871),
[issue #1872](https://github.com/sakuraiyuta/kaoiro/issues/1872)).

The [manual setup stage](../reference/deployment/standalone-trial.md#setup-wizard)
uses the existing trial home. Only explicit confirmation authorizes manual
management. The CLI's exit status cannot establish that choice or who
pays. Recheck the choice before every start. A later automatic subscription
mode must use a separate home and history, accept only confirmed personal
plans and never import a manual login or silently fall back to it.

[Anthropic's legal guidance](https://code.claude.com/docs/en/legal-and-compliance)
(read 2026-12-17) distinguishes personal CLI sign-in from a third party
offering login or routing requests with users' plan credentials on
their behalf. It prohibits both third-party practices.
[The SDK guidance](https://code.claude.com/docs/en/agent-sdk/overview)
requires prior approval for offering Claude.ai login or plan limits in
a third-party product. Individual [SDK billing](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
does not settle distribution rights. The implementation assumes the
user can run the local CLI through the SDK after direct sign-in, including
model discovery. Preserve the CLI's built-in authentication choices.
[Before publication](https://github.com/sakuraiyuta/kaoiro/issues/1636),
recheck the SDK and CLI terms, confirm the applicable commercial terms
and obtain any required approval. Hold publication if unresolved.
The implementation decision is not vendor approval.

## Codex without its command sandbox

Codex 0.177.4 runs commands in a bubblewrap sandbox, which did not start
under Docker's default restrictions on
[Linux x64](https://github.com/sakuraiyuta/kaoiro/issues/1626#issuecomment-7741171375)
or [Apple silicon](../evidence/deployment/standalone-macos-sandbox-2026-12-17.md).
Its deprecated Landlock mode refuses file restrictions.
[Q355 A](https://github.com/sakuraiyuta/kaoiro/issues/1631#issuecomment-7798287118)
keeps those restrictions on both platforms and drops the seccomp exception.
The trial therefore runs Codex without that sandbox. This is kaoiro's choice
of packaging, not a defect in Codex. The first published version still
excludes Codex.

The sandbox is `danger-full-access` with network access, and a new agent
starts with approval `untrusted`, as described in
[ADR-0064 D6](0064-codex-app-server-approval-requests.md#d6--the-standalone-trial-2026-12-17).
Codex decides when to ask. kaoiro can show approval requests for the agent's
current turn. Declining a request shown by kaoiro stops only that request.
The operator can select another approval in the dashboard. The trial applies
this by itself after the user accepts it in the wizard. Regular runners have
no such setting.

Under [ADR-0086](0086-engine-responsibility-boundary.md) the trial adds no
Codex restriction to those of the standard wrapper. Codex uses its normal
home, settings, rules, MCP servers and sign-in methods. When
`codex.internal_subagents` is not set, the user's Codex configuration also
decides on sub-agents. In testing, some actions ran without a request. The
wizard says so before the user selects Codex, and the
[guide](../operations/trial-engines/codex.md#observations) gives examples.

A native test runs the pinned CLI in CI and requires that reading a file
raises a request and that the refused command does not run. If it fails for
a new version, exclude Codex from the trial again and continue the update.
Offer Codex only after one sign-in and one full run on the platforms the
trial is published for.

## Alternatives

One container would put server secrets in the agents' trust domain and
need process supervision. A Docker socket would grant host control.
Disabling either entire confinement profile fails the required boundary.

A seccomp exception would keep the Codex sandbox but expose more of the
kernel to every process in the runner, and worked on Apple silicon only.
Locking the Codex settings and home against agents was designed and dropped.
It restricted Codex for safety alone, and an approved command could still
change the runner's other files. A general runner setting for this mode was
also dropped. Switching it on and off for existing agents raised cases that
the trial does not have.

Separate engine users and volumes could narrow credential sharing at the
cost of provisioning and coordinating several identities.
