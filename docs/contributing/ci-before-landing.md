---
title: CI before landing on develop
description: Run and record CI on the exact candidate before a director lands it on develop.
status: accepted
last_updated: 2027-01-01
---

# CI before landing on develop

Use a draft pull request (PR) to run the repository's `CI` workflow against a
candidate before it is landed. The director lands the reviewed commits directly
on `develop`; the PR is a CI entry and evidence record, not a merge path. The
same holds for a pull request Dependabot opens for an engine pin bump: never
merge it on GitHub. Start an `issue-NNN-*` branch at its head commit and use
this procedure on that branch ([Engine pin bump pull requests](engine-pin-bump-prs.md)).

This procedure assumes the operator has approved branch pushes and draft PR
creation and that the active operator policy authorizes candidate CI as the
authoritative full suite. Until both conditions hold, the current reviewer
full-suite procedure remains in force; a PR CI run is supplementary. This page
does not change workflow triggers, required status checks, branch rules, or
deployment behavior.

## Open a draft PR for the candidate

1. Commit the candidate on an `issue-NNN-*` branch and push it to the repository:

   ```sh
   git push --set-upstream origin issue-NNN-short-description
   ```

2. Open a draft PR against `develop`:

   ```sh
   gh pr create \
     --draft \
     --base develop \
     --head issue-NNN-short-description \
     --title "Describe the candidate" \
     --body "Tracks issue #NNN. CI evidence for review; do not merge this PR."
   ```

   `ci.yml` runs on the `pull_request` event for `develop`, including a draft
   PR. Keep the PR open while the candidate is reviewed and landed.

3. Wait for the run and inspect its job results:

   ```sh
   gh pr checks PR_NUMBER --watch
   gh run view RUN_ID --repo sakuraiyuta/kaoiro \
     --json databaseId,headSha,event,conclusion,url,jobs \
     --jq '{runId: .databaseId, headSha, event, conclusion, url,
       jobs: [.jobs[] | {name, conclusion}]}'
   ```

   `RUN_ID` is the Actions run's database ID, not the PR number or the run's
   display name. Select the `pull_request` run for the current PR head; do not
   use an earlier run from the same branch.

## Reviewer evidence

The `test-isolation-node` job runs the canonical Node entries serially in four
lanes, `recovery-property`, `recovery-property-2`, `pre-gate-real` and `rest`,
and checks the explicit exceptions in
`scripts/test-isolation/node-ci-exceptions.mjs`. Reviewers verify that each
exception issue remains open and relevant; CI cannot verify tracker state.
The separate `python-tests` job installs the runner's unpinned `python3-pil`
package and runs every `scripts/test/*.test.py` file with `python3`.
It runs `standalone-launcher.test.py` alongside a serial loop over the
remaining files. The job waits for both, prints the launcher log and exit
status last, and fails if any file fails. The job limit is 20 minutes.
These Python tests run outside the Node isolation guard and must keep external
access hermetic through their own fixtures and fakes.

The `wrapper` job runs the packages that `pnpm test` in `wrapper/` runs in two
matrix lanes. `wrapper (grok)` runs `@kaoiro/grok`, and `wrapper (rest)` runs
every other workspace package directly under `wrapper/`. The typecheck of all
eight packages runs once, in `wrapper (grok)`, before the build; the step is
skipped in `wrapper (rest)`. The union of the two lanes equals the local set
only under the conditions in
[adding an engine](adding-an-engine.md#workspace-build-and-release).

The real pre-gate entry has no exception and must run six gate cases
and one cleanup case. Its shared
runtime copies Node because a symlink resolves outside the owned bin, and its
single-signal teardown removes the owned clones and gate scratch (see
[fixture lifecycle](pre-gate.md#real-suite-fixture-lifecycle)). For changes to
this integration, verify activation/obsolete-exception negative controls and
time the `test-isolation-node (pre-gate-real)` job twice; record both runs and the maximum
against the 15-minute budget (observed range 319 to 620 seconds across runs as of 2026-10-31; the 620-second maximum is run 41049746924; the 2026-11-01 baseline run 41290855615 took 688 seconds from its first step to its last; these figures predate the lane splits of [issue #1455](https://github.com/sakuraiyuta/kaoiro/issues/1455)), with `PNPM_MAX_WORKERS` unset.

The implementation reviewer records this evidence for the reviewed candidate:

- PR URL and Actions run ID / URL.
- Full 40-character PR head SHA and reviewed commit SHA, with an explicit
  equality check.
- Workflow event and overall conclusion.
- Every job of the approved inventory and its conclusion, by the job names the
  jobs API reports. The inventory is twelve names: `wrapper (grok)`,
  `wrapper (rest)`, `runner`, `test-isolation`,
  `test-isolation-node (recovery-property)`,
  `test-isolation-node (recovery-property-2)`,
  `test-isolation-node (pre-gate-real)`, `test-isolation-node (rest)`,
  `python-tests`, `server`, `dashboard`, and `server-image`. Each name needs
  exactly one `success` record. This list is the expectation, not what the
  candidate's `ci.yml` declares: compare the run with the list as written on
  `develop` at the candidate's base. A candidate that adds, removes, or renames
  a job changes the list only in the same diff and only with the operator's
  recorded approval of the new job set; the reviewer then compares with the
  approved list.
- For `wrapper`, the step `Typecheck all eight packages once`: `success` in
  `wrapper (grok)` with a step number lower than that of `Run pnpm build`, and
  `skipped` in `wrapper (rest)`, read from the same run attempt.
- Any native check required by the change, with its target SHA and result.

Check that the run belongs to the reviewed commit before accepting its result:

```sh
REVIEWED_SHA="$(gh pr view PR_NUMBER --repo sakuraiyuta/kaoiro \
  --json headRefOid --jq .headRefOid)"
RUN_HEAD_SHA="$(gh run view RUN_ID --repo sakuraiyuta/kaoiro \
  --json headSha --jq .headSha)"
test "$RUN_HEAD_SHA" = "$REVIEWED_SHA"
```

Compare the run attempt under review with the approved inventory
(`RUN_ID` and `ATTEMPT` identify the attempt):

```sh
ok="$(gh api "repos/sakuraiyuta/kaoiro/actions/runs/RUN_ID/attempts/ATTEMPT/jobs?per_page=100" --jq '
  (.total_count == (.jobs | length)) and
  ([.jobs[] | [.name, .conclusion]] | sort) == ([
    "dashboard", "python-tests", "runner", "server", "server-image",
    "test-isolation", "test-isolation-node (recovery-property)",
    "test-isolation-node (recovery-property-2)",
    "test-isolation-node (pre-gate-real)",
    "test-isolation-node (rest)", "wrapper (grok)", "wrapper (rest)"
  ] | map([., "success"]) | sort)')" &&
  test "$ok" = true
```

Exit 0 means one complete response for that attempt holds exactly the twelve
names, each once, each `success`. Any other job; a missing, duplicated, failed,
cancelled, skipped, or running job; a truncated page; or a failed call exits
non-zero.

Read the typecheck step of the two `wrapper` lanes from the same attempt:

```sh
gh api "repos/sakuraiyuta/kaoiro/actions/runs/RUN_ID/attempts/ATTEMPT/jobs?per_page=100" --jq '
  .jobs[] | select(.name | startswith("wrapper")) | {name, steps: [
    .steps[] | select(.name == "Typecheck all eight packages once"
      or .name == "Run pnpm build") | {number, name, conclusion}]}'
```

Every job must conclude `success`. A missing, queued, cancelled, skipped, or
failed job is incomplete evidence; investigate it and obtain a successful run
for the candidate before landing. A later commit changes the PR head SHA, so
reviewers use the new run for that new head.

Record the results in the review note or PR discussion, for example:

| Job from `ci.yml` | Conclusion |
| --- | --- |
| `wrapper (grok)` | `success` |
| `wrapper (rest)` | `success` |
| `runner` | `success` |
| `test-isolation` | `success` |
| `test-isolation-node (recovery-property)` | `success` |
| `test-isolation-node (recovery-property-2)` | `success` |
| `test-isolation-node (pre-gate-real)` | `success` |
| `test-isolation-node (rest)` | `success` |
| `python-tests` | `success` |
| `server` | `success` |
| `dashboard` | `success` |
| `server-image` | `success` |

Include the run ID and both matching SHAs with the table.

## Carry evidence across the landing rebase

The director rebases the candidate onto `develop` and compares
`git patch-id --stable` for each original and rebased commit, in order. Record
the landed commit SHA and the matching original/rebased patch IDs alongside the
CI run ID, so the landed commits can be traced to the candidate run. CI
evidence may carry to the landed commits only when every patch ID matches and
the rebase has not changed the effective inputs used by `ci.yml`.

If a patch ID differs, a conflict resolution changes the candidate, or newer
`develop` commits change a workflow, dependency, source, test, fixture, or build
input used by a CI job, the previous run does not cover the rebased candidate.
Push the rebased candidate to the same draft PR, wait for every job to succeed
on its new head SHA, and record a new run ID, head SHA, and job table before
landing. This includes a newer `develop` commit that changes the same tests.
Do not use the post-landing `develop` run as a substitute for pre-landing
evidence.

## Native checks outside CI

All jobs except `python-tests` in `ci.yml` run on the `ubuntu-26.04` runner
label; `python-tests` runs on `ubuntu-24.04`. `scripts/generate-icons.py:43`
declares Python 3.12.3, Pillow 10.2.0 and zlib 1.3 as its supported
environment; `scripts/generate-icons.py:51-52` rejects other Pillow major
versions. Ubuntu 26.04 ships Pillow 12.1.1; Noble's `python3-pil` supplies
10.2.0. Each label pins the OS release, while image versions and kernels
continue to change; moving a label is a deliberate change with its own CI run.
Each `wrapper` lane job unloads
the image's two bwrap AppArmor profiles before the tests, because the confined
system `bwrap` of that image orphans the codex sandbox after SIGTERM
([issue #949](https://github.com/sakuraiyuta/kaoiro/issues/949)); the stock
environment with the profiles loaded is covered by
[issue #957](https://github.com/sakuraiyuta/kaoiro/issues/957).
The `server-image` job builds and
probes the image, including booting it and probing the device authorization
entry over loopback with and without `x-forwarded-proto: https` (G56,
[issue #801](https://github.com/sakuraiyuta/kaoiro/issues/801)). It also checks the
approval HTML and its script in the image. Its claim cells fail the job,
and the rest is written to the job summary as observations.
CI does not validate behavior that depends on a live host
service manager, host kernel, installed native CLI, or deployment daemon.

The reviewer also runs and records the relevant native check when a change
depends on:

- `systemd`, `launchd`, or Linux unified cgroup behavior, including service
  lifecycle and process isolation;
- resolution or version reporting of a CLI installed on the actual runner host;
- a supported operating system or native runtime that the Ubuntu jobs do not
  exercise; or
- live Docker Compose / daemon behavior beyond the image build and probes in
  `server-image`.

Use the corresponding documented native procedure, such as
[runner service verification](../operations/runner-service-verification.md),
in a disposable or otherwise approved environment. Record the platform,
command, result, and tested commit. Do not use production state as a test
fixture. A native check supplements the CI run; it does not replace the workflow
jobs.

## Close after landing

After the director lands the candidate on `develop`, close the draft PR without
merging it through GitHub. Include the landed commit SHA in the close note:

```sh
gh pr close PR_NUMBER --repo sakuraiyuta/kaoiro \
  --comment "Landed on develop as LANDED_SHA; CI run RUN_ID covers it by matching patch IDs; closed without merging."
```
