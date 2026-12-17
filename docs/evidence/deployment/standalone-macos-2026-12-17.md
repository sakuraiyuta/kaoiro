---
title: Live engine acquisition and sign-in on Apple silicon
description: >-
  Reproduce a Linux arm64 runner download and compare CLI and wrapper
  responses across disposable Docker Desktop containers.
status: recorded
last_updated: 2026-12-17
related: [deployment]
---

# Live engine acquisition and sign-in on Apple silicon

Use this baseline for [runner builds](https://github.com/sakuraiyuta/kaoiro/issues/1629)
and [container sign-in](https://github.com/sakuraiyuta/kaoiro/issues/1633)
when the pins change. See the [offline controls](standalone-macos-2026-12-16.md)
for file writes and sandbox behavior. A text reply cannot test either.

## Build and installation

Source `ef7c9b6aa1c4ed87d8d2911b414c04311ce78eb9`. After
`pnpm install --frozen-lockfile`, run
`scripts/build-runner-tarball.sh --image-linux-arm64 --out OUT`.
The private archive matched SHA-256
`f128643dc2488e701d69732d29cf1b43f1dbb7df2188ca7dbe47efed0edf543e`
before and after transfer. No release assets were published.

Use macOS 26.5.2 arm64 with Docker Desktop 4.103.0, Engine 29.10.2,
Compose 5.8.1 and Linux arm64 Node 24.22.2. The Node image reference was
`node@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9`.
In the extracted archive, run
`node deploy/verify-release.mjs . --require-manifest --hash`.
It reported the expected revision. Set `KAOIRO_RUNNER_CONFIG` to a
configuration selecting both engines. Run
`sh deploy/kaoiro-runner-engines.sh install --install-dir /trial/engine`.
The live downloads into a new store succeeded. Check each executable
with `--version` and hash its bytes.

- Claude Code 2.1.347 from Claude Agent SDK 0.3.347:
  `de4bc35db98b4fe09ebfb22ef405aa2f713b6fb51789540b82af90d765c34874`.
- Codex 0.177.4:
  `8258eb0e4ebc1e36afd199f9f043b3b7c81fd3bbd164f497838d5a3c0566c8a5`.

## Sign-in and real turns

Start a new non-root container with `docker run --rm` for each command.
Use default confinement, a read-only root and engine bind, writable
temporary storage and an empty work folder. Bind a separate private
directory at `/state` as `HOME` and use its `.claude` and `.codex`
subdirectories for `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. Keep all
existing installations separate. Use a terminal for direct CLI login.
Check status offline. Substituting an empty memory mount for the state
directory gave a signed-out result for both engines.

With `claude auth login --claudeai` completed by the operator,
`claude auth status --json` reported Claude.ai subscription sign-in.
Run `claude -p --tools "" --no-session-persistence --output-format json`
twice, asking for different literal markers. Both containers returned
successful results with the exact requested text without another login.

For the wrapper, bind the extracted archive read-only. Run
`node dist/kaoiro.mjs wrapper claude-code run CONFIG` with
`engine_executable` set to the installed binary. Use the
[Phoenix loopback fixture](../../../wrapper/claude-code/test/fixtures/phoenix_loopback.ts)
as the server and send a persona prompt after join. Set `initial_prompt`
to request a literal marker without tools. The model service was real.
Require a join and a result envelope with matching text and no error.
Comparing against a different marker failed despite a successful result.
The next container with the correct comparison passed.

## Codex device sign-in

The slim image lacked `/etc/ssl/certs/ca-certificates.crt`.
`codex login --device-auth` failed to send the initial user-code
request before showing sign-in instructions. A GET to that endpoint
from macOS and Node in the container reached HTTP 405. Neither probe
exercised the CLI's trust store.

Compare two runs of the same installed CLI with fresh empty homes.
The original failed at the same request. For the second, join Node's
`node:tls` rootCertificates with newlines into a temporary PEM file
and point both `SSL_CERT_FILE` and `CODEX_CA_CERTIFICATE` at it.
The sign-in instructions appeared. Stop the probe without completing
sign-in. This comparison does not distinguish the two variables.
Keep certificate verification enabled. Check the trust store in
the [runner image](https://github.com/sakuraiyuta/kaoiro/issues/1630).

After the operator completed device sign-in using this configuration,
`codex login status` reported a ChatGPT login offline. Repeat the
wrapper test with `codex`, the app-server backend, the same CA setup
and an empty permission sync. Two newly created containers each
joined once and returned their own distinct expected marker without
a reported error or another sign-in.

This tests a private bind mount across container recreation. It does
not exercise a Compose volume, server authentication, agent exchange,
an API key, a shell command or a downloaded launcher.

## Claude Code exchange on a named volume

Use the [Compose stack](https://github.com/sakuraiyuta/kaoiro/tree/21e35d448ee0857438d68a9534541848376bac6e/standalone)
on the same Mac and Docker versions with the same engine pins.
The runner archive built from `v2026.12.16.2` in this run had SHA-256
`023c8552360c5be48c4337d02b6d1b6502086a4d468966495d6eb3052b688e0a`.
Keep Docker's default restrictions and select only Claude Code.
This experiment supplied the following settings outside the product.

1. In a new project, keep pairing in the default runner directory.
   Use a fresh private home on the runner volume for the CLI and runner
   process. Have the operator sign in directly in the official CLI.
   Status reported `claude.ai` and a personal plan. The operator had
   confirmed that usage credits were off.
2. Mount a read-only `/etc/claude-code/managed-settings.json` after login.
   Set `env.ANTHROPIC_BASE_URL` to `https://api.anthropic.com` and
   `apiKeyHelper` to an empty string. In `env`, set these to empty strings
   as well:
   - `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`,
     `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_PROFILE`, `ANTHROPIC_FEDERATION_RULE_ID`
   - `CLAUDE_CODE_USE_` followed by each of `BEDROCK`, `VERTEX`, `FOUNDRY`,
     `MANTLE`, `ANTHROPIC_AWS` and `ANTHROPIC_GOOGLE_CLOUD`
3. In a disposable Git repository, set a random dummy key and a loopback
   URL in the project's `.claude/settings.local.json`. Count requests
   without recording headers or bodies. An offline container with an
   empty home and no managed settings contacted the receiver three times.
   With the managed settings, ask for a marker and then use `--resume` in
   another container to append a suffix without repeating the marker.
   Both replies matched. Neither run contacted the receiver. The session
   file appeared only in the personal home.
4. Use a clean shared folder. Start the packaged runner launch script
   with the personal home and the original runner configuration directory.
   Git initialization and status succeeded. Spawn two Claude Code agents.
   Ask the first to request a random reply from the second. Approve just
   the two expected sends. The server delivered turns 1 and 2 in the same
   conversation, with the expected sender, recipient and body each time.
   Refusing the first send in a control run yielded a sender result and
   no inter-agent message before that result.
5. Repeat with approval. List both sessions, recreate both services and
   list again. Both IDs survived. Restore the recipient and ask for its
   previous reply without including it in the prompt. The same session
   returned the exact text.

These observations do not establish credential renewal, the charge on
the account, a Codex exchange or release-candidate acceptance.
