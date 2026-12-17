---
title: A standalone trial with a separate server and one shared workspace
status: accepted
date: 2026-12-16
last_updated: 2026-12-17
related_adrs: [11, 13, 18, 23, 24, 75]
---

# ADR-0085 — A standalone trial with one shared workspace

## Context and status

[ADR-0018](0018-runner-distribution.md) rejected containers for a runner
that needed the host's credentials, processes and working directories.
[Issue #1628](https://github.com/sakuraiyuta/kaoiro/issues/1628)
proposed a narrower purpose. One person would try kaoiro
on macOS arm64 or Linux x64 using a fresh installation and one folder.
Host-native tools and regular deployments remain outside this edition.

The operator chose the scope of the optional Mac policy (OQ2) and
accepted the shared-state and network risks (OQ3) for this design.
The operator [authorized implementation](https://github.com/sakuraiyuta/kaoiro/issues/1628#issuecomment-7779656405)
with fresh CLI sign-ins on existing subscriptions. The
[Linux](https://github.com/sakuraiyuta/kaoiro/issues/1626) and
[Apple silicon](https://github.com/sakuraiyuta/kaoiro/issues/1627)
surveys informed the boundary. On the first working Compose stack, test
peer exchange across the two services, real turns and sign-in after
recreation. Claim support only for tested combinations of engine,
sign-in method and operating system.
Publication and any specific policy exception require separate approval.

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
seccomp and AppArmor restrictions. The only proposed exception is the
optional runner policy under [Sandbox limits](#sandbox-limits). Operator
access permits commands in the runner container and writes to shared files.
The host user, Docker administrator, local launcher and browser are trusted.
Do not use this edition on an untrusted shared host.

The launcher alone chooses a new empty folder by default. Resolve symlinks
and reject root, home, its ancestors and any overlap with installation
files. Exclude paths exposing control sockets and the user's Docker and
SSH settings. Folder selection cannot detect arbitrary secrets. Confirm a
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
60 seconds or upon replacement or server restart, whichever comes first.
Leave the storage and coordination mechanism to the server design.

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
Stop setup if the user declines either risk.

Use the existing installer, launch shim and engine acquisition without
systemd. Ship no engine binaries. Keep API keys private (0600) and pass
each only to its selected engine and probes. That routing cannot isolate
same-user processes. File layout and key handling belong to
[issue #1633](https://github.com/sakuraiyuta/kaoiro/issues/1633).

For Claude Code use direct sign-in by the user in the official
unmodified CLI. The wizard may start it with the user's terminal and check
success. It must never ask for, capture, copy, relay or display subscription
credentials or collect a setup token. Keep the API key alternative.

The [manual setup stage](../reference/deployment/standalone-trial.md#manual-setup)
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

## Sandbox limits

Under the
[operator decision](https://github.com/sakuraiyuta/kaoiro/issues/1628#issuecomment-7767316565)
(Q338), the first trial can ship without Codex. Keep it disabled with
an explanation wherever the two protections cannot coexist. With Docker
defaults this leaves only Claude Code in scope on both measured systems.
Q336 and Q337 authorized offline comparisons
on Apple silicon only. Do not silently disable a protection, offer an
unsandboxed fallback or display a restriction that is not enforced.

[Q339 option B](https://github.com/sakuraiyuta/kaoiro/issues/1628#issuecomment-7768450518)
includes an explicit opt-in for verified Docker Desktop versions on
Apple silicon in the first trial design. Explain before consent that
the exception lets processes create user namespaces. This exposes more
of the [Docker Desktop Linux VM](https://docs.docker.com/desktop/setup/install/mac-permission-requirements/)
kernel to every process in the shared runner, including Claude Code.
It does not grant administrator rights on macOS.

Limit the exception to the runner's [seccomp filter](https://docs.docker.com/engine/security/seccomp/).
The five allowances in the Mac measurement below are the upper bound.
Their intended roles in sandbox setup are as follows.

- `clone` and `unshare` create separate namespaces for the sandbox.
- `mount` builds its filesystem view, `pivot_root` switches to the new
  root and `umount2` detaches mounts no longer needed.

Preserve all other rules, including the handling of `clone3` and
`setns`. Leave capabilities, AppArmor, procfs masking and the
`no-new-privileges` setting unchanged. Keep server and host policy intact.
[Issue #1631](https://github.com/sakuraiyuta/kaoiro/issues/1631) may
narrow these allowances, including by argument. Widening them requires
revising this ADR and renewed operator approval.

Pin the reviewed profile and tested versions. Check them before every
runner start, including reuse after a Desktop update. Do not configure
automatic restarts that bypass this check. If declined, unsupported or
unverified, use Docker defaults and explain why Codex is disabled.
Recreate a runner that would retain the exception before starting it
under defaults. Revalidate changes against upstream before reuse.

Before offering the option, obtain independent permission review.
Verify through the wrapper that the command starts, a workspace write
succeeds and a write to a directly writable sibling is refused. Choose
an unrelated harmless operation denied under both default and candidate
profiles. In an isolated control, it must succeed when only its seccomp
restriction is lifted. A failure due to missing privileges proves nothing
about that rule. The experiment below is evidence for review only.

Keep existing engine settings and approval behavior. The opt-in never
selects `danger-full-access` or changes the operator's permission ceiling.

The [Linux CLI probe](https://github.com/sakuraiyuta/kaoiro/issues/1626#issuecomment-7741171375)
found Codex 0.177.4 failed under defaults. Allowing seven more calls for
namespace and mount setup worked only with AppArmor unconfined on that
host. This conflicts with
[issue #1631](https://github.com/sakuraiyuta/kaoiro/issues/1631).
Keep Linux on the default policy. Do not disable an entire profile.

The [Linux wrapper](https://github.com/sakuraiyuta/kaoiro/issues/1626#issuecomment-7766980702)
could not start the Codex shell under the standard test profile.
The separate namespace test profile let the script write the workspace
file but not its sibling. That profile also changed procfs visibility,
so the test does not identify sufficient changes to Docker defaults.

On [Docker Desktop on Apple silicon](https://github.com/sakuraiyuta/kaoiro/blob/aeffcf8aca78cc5705d8ad4070d50481a1595d82/docs/evidence/deployment/standalone-macos-2026-12-16.md#codex-with-a-narrower-container-policy),
the wrapper could not start the shell under Docker defaults. With five
extra calls allowed the script wrote one file in the workspace and
could not write one sibling file. Removing any one of the five stopped
the script before it printed its start marker. Without
the inner sandbox, the script wrote both inside and outside the workspace
in container memory. These results alone cannot establish a portable
policy or justify changing runner confinement. Check the command
and the writes directly. Both the applied settings and the successful
final response were observed even when the shell could not start.

Claude Code's wrapper ignores the Codex sandbox field and reports
permission mode. It promises no independent OS sandbox. A relaxation for
Codex would affect Claude Code too. Test any separate Claude CLI sandbox
as a probe only. Measure Muse separately. Promise no protection for other
engines based on a Codex result.

## Alternatives

One container would put server secrets in the agents' trust domain and
need process supervision. A Docker socket would grant host control.
Disabling either entire confinement profile fails the required boundary.
Relying on Docker alone remains under discussion and is outside the
proposed trial. It avoids exposing more kernel operations to the runner,
but permits writes to other writable state, as the sibling control shows.
The Codex app-server [approval policy](../reference/configuration/wrapper.md#codex-approval-axis-controls)
defaults to `never`, so removing the sandbox does not prompt the operator.
With `danger-full-access`, the [command network setting](../../wrapper/codex/src/network_access.ts)
is effectively on even if the workspace network toggle is off.
External effects can outlive the container.

Separate engine users and volumes could narrow credential sharing at the
cost of provisioning and coordinating several identities.
