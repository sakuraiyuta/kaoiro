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
permission; `ci.yml` runs on each pull request, and GitHub gives a workflow
that Dependabot triggers a read-only token (first-run check 1).

## What it opens

| Pin | Packages | Shape of the pull request |
|---|---|---|
| Claude Agent SDK | `@anthropic-ai/claude-agent-sdk` in `wrapper/claude-code` | One pull request. `>=0.4.0` is ignored, so the pin stays on `0.3.x` ([ADR-0074](../adr/0074-standing-design-for-engine-pin-bumps.md) X6) |
| Codex CLI | `@openai/codex` and `@openai/codex-sdk` in `wrapper/codex` | One grouped pull request |

- It checks on weekdays (`interval: "daily"`) and proposes the newest version.
  `cooldown.exclude` opts the three packages out of GitHub's default three-day
  cooldown, because X6 wants the `dist-tags.latest` version and the default
  skips a release younger than three days.
- `directory: "/"` because the lockfile is at the repository root. A design
  probe that listed only the manifest directories updated `package.json` and
  not `pnpm-lock.yaml`.
- Only the three packages above are allowed. The commit prefix is
  `chore(deps)` and at most four pull requests stay open. The pull requests
  carry Dependabot's default labels `dependencies` and `javascript`:
  `labels: []`, which GitHub documents as dropping them, did not in a
  rehearsal on 2026-12-14, so the file does not set `labels`.
- Dependabot runs from the file on `develop`. Changing the file changes what it
  opens; keep the options above in step with this page.
- Retry and closure are separate observations. In the two update jobs of the
  2026-12-14 rehearsal that failed on a transient registry error
  (`socket hang up`, two of eight jobs), no pull request was created. The
  schedule checks again on the next weekday run (GitHub's schedule reference;
  the rehearsal did not wait for one). In one job, after such errors,
  Dependabot closed the open Codex pull request (`update_no_longer_possible`);
  whether a later run recreated it is unobserved.
- A closed pull request may not be recreated for the same version. In one
  rehearsal repository, Dependabot closed the Claude pull request for `0.3.346`
  seconds after a configuration change that excluded that version. After the
  configuration was restored, a later job reported that a pull request already
  existed for `0.3.346` and created none, while the pull request list still
  showed it closed. The final rehearsal used a fresh repository, so it did not
  exercise this, and no run exercised `@dependabot recreate`, GitHub's
  documented command for recreating a pull request, so whether it works on a
  closed one is unmeasured. After a closure, try that comment or bump by hand;
  do not wait for the schedule.

## Landing a bump pull request

Never merge it on GitHub. Fetch its head commit, start an `issue-NNN-*` branch
there, and follow [CI before landing](ci-before-landing.md); do not push to the
bot's branch. Close the bot's pull request unmerged after landing.

- **Claude Agent SDK.** Follow the [Agent SDK bump checklist](agent-sdk-bump.md)
  from the pull request's commit. The lockfile audit in its step 2 is
  mandatory here: the rehearsal's Claude pull request changed 29 of 103
  lockfile lines outside Decision 3 (refreshed unrelated packages), and
  `ci.yml` has no lockfile scope check ([ADR-0074](../adr/0074-standing-design-for-engine-pin-bumps.md)
  Decision 5). A design probe also saw `libc:` lines added; the rehearsal did
  not.
- **Codex CLI.** Every Codex bump is a full design (ADR-0074 X7). First check
  that `@openai/codex` and `@openai/codex-sdk` have the same version in
  `wrapper/codex/package.json` (`wrapper/codex/test/catalog.test.ts` requires
  it; a design probe once opened a group with only the SDK bumped, the
  rehearsal did not). If they differ, comment `@dependabot recreate` or close
  the pull request. CI is expected to fail at
  `wrapper/codex/test/app_server_rpc_server_request.test.ts` until the capture
  for the new version exists (first-run check 1). A landed Codex pin changes the
  native binary, so the release is high risk
  ([High-risk change release](../operations/high-risk-change-release.md)) and a
  runner update or rollback across it needs `--codex-native-change`
  ([Codex native changes](../operations/runner-update-and-rollback.md#codex-native-changes)).

## First run after enabling

Dependabot does not run until the file is on `develop`. A rehearsal on a
disposable repository (2026-12-14) used a minimal workflow instead of `ci.yml`
and a copy of the manifests and lockfile, so two checks wait for the first run
on the real repository. Land no bump pull request before both pass; if either
fails, revert `.github/dependabot.yml` to disable Dependabot first.

1. A Codex bump pull request runs the real `ci.yml` under Dependabot's
   read-only token, including the `wrapper` job's user-namespace setup. The
   `wrapper (rest)` job fails in
   `wrapper/codex/test/app_server_rpc_server_request.test.ts` with the message
   "Capture version differs from the installed pin". A failure for another
   reason, or a `ci.yml` that does not start, fails the check. Codex `0.177.4`
   is already published, so the first daily run after landing should open this
   pull request.
2. A newer eligible version is published while an older bump pull request for
   the same engine is open. After the next weekday run, exactly one pull
   request for that engine is open and it proposes the newer version. The old
   pull request still open fails the check, and so does no pull request open
   after the following weekday run (the extra run allows for a registry
   error). Until a newer version is published, this check is pending.

A run that fails on a registry error (see above) is not itself a failed check;
wait for the next weekday run.

The director also records, on the issue, whether the versions are the newest
published ones even when younger than three days (the Codex pair on the same
version, the Claude Agent SDK on the newest `0.3.x`, no `0.4.0` or later; none
exists yet), and the count of `pnpm-lock.yaml` lines outside
[ADR-0074](../adr/0074-standing-design-for-engine-pin-bumps.md) Decision 3 in
the first Claude pull request (the rehearsal saw 29 of 103), restored as in
step 2 of the [Agent SDK bump checklist](agent-sdk-bump.md). Then delete this
section.
