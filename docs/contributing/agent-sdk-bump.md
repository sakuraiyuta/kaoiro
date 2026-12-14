---
title: Agent SDK bump checklist
status: accepted
last_updated: 2026-12-14
description: The steps for raising @anthropic-ai/claude-agent-sdk in wrapper/claude-code under the standing design, the short evidence form, and the version strings that stay on purpose.
---

# Agent SDK bump checklist

This checklist covers a change to `@anthropic-ai/claude-agent-sdk` in
`wrapper/claude-code`. It is the standing design of
[ADR-0074](../adr/0074-standing-design-for-engine-pin-bumps.md): a bump that
meets none of that ADR's exit conditions needs no design of its own. It gets
one implementation review by a reviewer of another model family, must 0, and
reaches production only through an operator release
([High-risk change release](../operations/high-risk-change-release.md)).
A bump that meets an exit condition goes back to a full design.

## Steps

A Dependabot pull request can supply the starting commit for steps 1 and 2
([Engine pin bump pull requests](engine-pin-bump-prs.md)).

1. **Choose the version.** The default is the latest published version
   (`npm view @anthropic-ai/claude-agent-sdk dist-tags --json`). Record the
   version, its publication time, the `dist-tags.latest` value at the time you
   chose, and every skipped version with its reason (for example, never
   published). For a version a pull request proposes, check `dist-tags.latest`
   when you accept it; if a newer `0.3.x` has been published since, comment
   `@dependabot recreate` or choose that version.
2. **Change the pin.** First, on the base commit, build the wrapper and the
   runner and save the catalog probe's output
   (`node runner/dist/kaoiro.js wrapper claude-code probe`) for step 5. Then
   edit the range in `wrapper/claude-code/package.json` and run
   `pnpm install`, or start from the pull request's commit. Compare the
   dependency shape of the old and new package: `peerDependencies`, `exports`,
   `engines.node` and the set of platform packages. Audit
   `git diff pnpm-lock.yaml` against Decision 3 of the ADR, for a bot's commit
   and for a local `pnpm` run alike, since either can also refresh
   transitive packages or add `libc:` lines. Restore each hunk outside the
   allowed set from the base lockfile and confirm
   `pnpm install --offline --frozen-lockfile` accepts the result; if it refuses,
   or a hunk cannot be attributed, the bump meets X2. Commit the pin and the
   lockfile.
3. **Read the changelogs in full.** The SDK changelog between the old and the
   new version, and the bundled CLI changelog
   ([anthropics/claude-code `CHANGELOG.md`](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md))
   for every CLI version in between. Record the ranges read. Quote verbatim,
   with its version, every entry about folding and queued input, permissions,
   hooks or model switching, and every change the operator can see through a
   kaoiro peer, and name the kaoiro code path it reaches. A version without a published section is
   recorded as unread.
4. **Re-measure E1 to E4** on the pin commit with the
   [fold premise harness](../../wrapper/claude-code/test/fold-premises/README.md).
   Do not carry a verdict forward. If the run fails, run it once on the
   previous pin to tell a harness problem from a premise change.
5. **Run the checks** after building the wrapper and the runner on the
   candidate. Pre-landing CI ([CI before landing](ci-before-landing.md)); in
   `wrapper/claude-code`,
   `KAOIRO_LIVE_CLAUDE=1 pnpm exec vitest run test/haiku55_native.test.ts`;
   and the catalog probe, whose rows that differ from the base output of
   step 2 you record.
6. **Judge the exit conditions** of ADR-0074 one by one. X4 is about
   kaoiro's own behaviour: a vendor change that kaoiro only relays to the
   operator, such as most permission changes, is a release-note candidate.
   When an entry reaches kaoiro only under a condition you did not measure,
   name that condition under Limits for the reviewer.
7. **Write the evidence file** in the form below.
8. **Remove superseded captures.** Search the repository for each
   filename of the four shapes under
   [Superseded captures](#superseded-captures). Put every hit in the
   pull request description. In the same change, retarget or reword
   every hit so no sentence still says the removed file exists. When a
   sentence names a removed capture by hash and not by filename, search
   that hash too, and read each remaining hit. No new checker.
   Pre-landing CI of the claude-code package does not check links
   ([Documentation](documentation.md) says link-check tooling is not a
   prerequisite). Those searches are the only link check, and they do
   not see a link retargeted to the wrong surviving file. Read the
   retargeted sentences once.

## Superseded captures

Step 8 covers four filename shapes only. A file that matches none of
them is out of scope. The issue-517 probe logs (`kogane-*` and
`kohaku-*`) are out of scope: a link to the directory does not pull
those files into the step.

- `wrapper/claude-code/test/fixtures/claude-agent-sdk-<version>*.models.json`
- `wrapper/claude-code/test/fixtures/native-peer-opener-<version>.json`
- `wrapper/claude-code/test/fixtures/claude-cli-<version>-*.json`
- `sdk-<version>-*` under `docs/evidence/claude/`

Remove a matching file when no test and no fixture loader reads it,
unless it is the sole source of a claim that is still in force. A page
link is not enough. It is the sole source only when all three hold: no
test or fixture loader reads it, no capture that stays has the same
fields, and the citing page does not carry the data. Otherwise retarget
the link to the hash, or to a capture that stays and has the fields.

A bump's own evidence writeup (step 7) stays. A dump that writeup cites
stays with it.

## Evidence form

One file under [docs/evidence/claude/](../evidence/claude/), about 60 to 120
lines, bound to the pin commit. Describe how something was measured by
linking the harness README and this page, not in prose.

| Section | Contents |
|---|---|
| Versions | SDK and CLI before and after, the chosen time and `dist-tags.latest`, skipped versions |
| Dependency shape | the four fields of step 2, old and new |
| Changelogs | ranges read, unread versions, the quoted entries with the path each reaches |
| E1 to E4 | the run's identity (its ID, or for a local run its composition: isolation, Node version, uid), the four harness hashes (and, if `probe.mjs` changed, the commit), the summary lines |
| Checks | the CI run URL, the `haiku55_native` result, the catalog rows that differ |
| Exit conditions | each condition of ADR-0074: met or not, in one line |
| Release-note candidates | new, removed or moved catalog rows and other changes the operator can see |
| Limits | what this bump did not measure |

## Version strings that stay

`package.json` and the lockfile are the pin. Outside `docs/` and the lockfile,
an old version string may stay only where it names the version something was
recorded or read on (a capture and its loader, a record, a source
reference) and nothing compares it with the installed version. A string that
a test or guard compares with the installed version, or prose that describes
the current pin, moves with the pin; a search for the outgoing version that
finds one has found a missed pin. A capture whose test requires it to match
the pin, such as the Codex approval capture with its stale-version negative
control, is recaptured with the pin.
