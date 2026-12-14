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
- Only the three packages above are allowed. The commit prefix is
  `chore(deps)` and at most four pull requests stay open. The pull requests
  carry Dependabot's default labels `dependencies` and `javascript`:
  `labels: []`, which GitHub documents as dropping them, did not in a
  rehearsal on 2026-12-14, so the file does not set `labels`.
- Dependabot runs from the file on `develop`. Changing the file changes what it
  opens; keep the options above in step with this page.
- A run can fail on a transient registry error (`socket hang up`) and open
  nothing, and it can close a pull request it could not refresh
  (`update_no_longer_possible`). The next daily run tries again, so a missing
  or closed bump pull request is not by itself a reason to bump by hand.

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

Dependabot does not run until the file is on `develop`. A rehearsal on a
disposable repository (2026-12-14) used a minimal workflow instead of `ci.yml`
and a copy of the manifests and lockfile. After the first run on the real
repository, the director checks what the rehearsal could not and records the
result on the issue; then delete this section.

1. `ci.yml` runs on each pull request under Dependabot's read-only token. This
   includes the `wrapper` job's user-namespace setup.
2. The versions are the newest published ones, even when younger than three
   days: the Codex pair on the same version, the Claude Agent SDK on the
   newest `0.3.x`, and no `0.4.0` or later (none exists yet).
3. A newer release while a pull request is open leaves at most one open pull
   request per engine.
4. In the first Claude pull request, count the `pnpm-lock.yaml` lines outside
   [ADR-0074](../adr/0074-standing-design-for-engine-pin-bumps.md) Decision 3
   (the rehearsal saw 29 of 103) and restore them as in step 2 of the
   [Agent SDK bump checklist](agent-sdk-bump.md).
