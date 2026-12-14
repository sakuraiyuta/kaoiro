---
title: Engine pin bump pull requests
status: accepted
last_updated: 2026-12-14
description: What the Dependabot configuration opens for the bundled Codex CLI and Claude Agent SDK pins, what it leaves to a person, and the checks before such a bump lands.
---

# Engine pin bump pull requests

[`.github/dependabot.yml`](../../.github/dependabot.yml) makes Dependabot open
a pull request when a new version of a bundled Node engine pin is published
([issue #1561](https://github.com/sakuraiyuta/kaoiro/issues/1561)). It only
prepares the bump commit. A person lands it after the checks below, and nothing
merges automatically. It adds no script, workflow, secret or workflow
permission; `ci.yml` runs on each pull request with the read-only token.

## What it opens

| Pin | Packages | Shape of the pull request |
|---|---|---|
| Claude Agent SDK | `@anthropic-ai/claude-agent-sdk` in `wrapper/claude-code` | One pull request. `>=0.4.0` is ignored, so the pin stays on `0.3.x` ([ADR-0074](../adr/0074-standing-design-for-engine-pin-bumps.md) X6) |
| Codex CLI | `@openai/codex` and `@openai/codex-sdk` in `wrapper/codex` | One grouped pull request |

- It checks on weekdays (`interval: "daily"`) and proposes the newest version.
  `cooldown.exclude` opts the three packages out of GitHub's default three-day
  cooldown, because X6 wants the `dist-tags.latest` version and the default
  skips a release younger than three days.
- `directory: "/"` is required: the lockfile is at the repository root. A
  manifest directory alone updates `package.json` but not `pnpm-lock.yaml`.
- Only the three packages above are allowed. Pull requests carry no labels
  (`labels: []`), the commit prefix is `chore(deps)`, and at most four stay
  open.
- Dependabot runs from the file on `develop`. Changing the file changes what it
  opens; keep the options above in step with this page.

## Landing a bump pull request

Never merge it on GitHub. Fetch its head commit, start an `issue-NNN-*` branch
there, and follow [CI before landing](ci-before-landing.md); do not push to the
bot's branch. Close the bot's pull request unmerged after landing.

- **Claude Agent SDK.** Follow the [Agent SDK bump checklist](agent-sdk-bump.md)
  from the pull request's commit. The lockfile audit in its step 2 is
  mandatory here: a probe saw the bot add `libc:` lines and refresh unrelated
  packages while CI stayed green.
- **Codex CLI.** Every Codex bump is a full design (ADR-0074 X7). First check
  that `@openai/codex` and `@openai/codex-sdk` have the same version in
  `wrapper/codex/package.json` (`wrapper/codex/test/catalog.test.ts` requires
  it; a probe once opened a group with only the SDK bumped). If they differ,
  comment `@dependabot recreate` or close the pull request. CI then fails at
  `wrapper/codex/test/app_server_rpc_server_request.test.ts` until the capture
  for the new version exists. A landed Codex pin changes the
  native binary, so the release is high risk
  ([High-risk change release](../operations/high-risk-change-release.md)) and a
  runner update or rollback across it needs `--codex-native-change`
  ([Codex native changes](../operations/runner-update-and-rollback.md#codex-native-changes)).

## First run after enabling

Dependabot does not run until the file is on `develop`. After its first run,
the director checks the points below on the real repository and records the
result on the issue; then delete this section.

1. The pull requests target `develop`, carry no labels, and `ci.yml` runs on
   each with the read-only token. This also checks the `wrapper` job's
   user-namespace setup under a Dependabot token, which is unmeasured.
2. Only the allowed packages appear. No Claude SDK `0.4.0` or later is
   proposed, and the version is the newest `0.3.x`.
3. The Codex pull request changes both Codex packages and the lockfile
   together.
4. A newer release while a pull request is open leaves at most one open pull
   request per engine (unmeasured).
5. In the Claude pull request, count the `pnpm-lock.yaml` lines outside
   [ADR-0074](../adr/0074-standing-design-for-engine-pin-bumps.md) Decision 3,
   restore them from the base lockfile, and run
   `pnpm install --offline --frozen-lockfile`.
