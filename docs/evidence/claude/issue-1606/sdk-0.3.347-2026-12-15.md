---
title: Claude Agent SDK 0.3.347 bump
status: measured
last_updated: 2026-12-15
description: The record for raising @anthropic-ai/claude-agent-sdk from 0.3.327 to 0.3.347 in wrapper/claude-code, with the time-limit note, the hand-back framing, the context limit, auto mode and the lockfile scope that the bump needed.
---

# Claude Agent SDK 0.3.347 bump

[PR #1606](https://github.com/sakuraiyuta/kaoiro/pull/1606) (Dependabot),
following the [Agent SDK bump checklist](../../../contributing/agent-sdk-bump.md).
Exit conditions X1, X2 and X4 are met, so the bump went through a full design
and two design-review rounds. Landing on `develop` waits for the separate
decision in [issue #1614](https://github.com/sakuraiyuta/kaoiro/issues/1614).

## Versions

| Item | Before | After |
|---|---|---|
| `@anthropic-ai/claude-agent-sdk` range | `^0.3.327` | `^0.3.347` |
| Bundled CLI | 2.1.327 | 2.1.347 |

Chosen 2026-12-15 with `dist-tags.latest` and `next` at `0.3.347`. 0.3.338 and
0.3.342 to 0.3.344 were never published.

## Dependency shape

`exports` gains `./testing`; `peerDependencies`, `engines.node` and the eight
platform packages are unchanged. The Dependabot commit changed 103 lockfile
lines, 29 of them outside ADR-0074 Decision 3 (a refresh of `@babel/runtime`
and `standardwebhooks`). The bump takes only the 74 lines inside the set and
the manifest line, applied to the Codex 0.177.4 base; `pnpm install
--frozen-lockfile` and `--offline --frozen-lockfile` accept the result.

## Changelogs

SDK 0.3.328 to 0.3.347 and CLI 2.1.328 to 2.1.347 read in full; CLI 2.1.338
and 2.1.342 to 2.1.344 have no published section.

| Version | Entry (verbatim) | kaoiro path |
|---|---|---|
| CLI 2.1.337 | "Changed `claude -p` and SDK runs to end with `is_error: true` and exit 1 when auto mode could not check an action; set `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1` to opt out" | result handling; measured below |
| CLI 2.1.332 | "Changed SDK and `claude -p` mid-turn messages to count as the user's where feature flags aren't fetched, as on clouds or with telemetry off, from Opus 4.8 on; mark relayed text `isSynthetic: true`" | folded input; measured below |
| CLI 2.1.334 | "Changed auto-compact's per-model auto setting to near 400K on most current 1M models, `-p` and SDK runs too (rolling out; on now with third-party providers or telemetry off); see `/autocompact`" | context projection; measured below |
| SDK 0.3.347 | "Changed (breaking) read-only or `acceptEdits` Bash commands with `$`, brackets, comments, assignments, newlines or non-ASCII letters to go to `canUseTool`; `dontAsk` or no callback denies them" | relayed by `canUseTool` |
| CLI 2.1.340 | "Changed accept edits mode to ask before every `mv`; headless, background and scheduled runs in that mode now need an allow rule such as `Bash(mv *)`" | relayed by `canUseTool` |
| CLI 2.1.345 | "Changed what happens after Claude asks you a question: other actions that it had planned in the same reply no longer run, and Claude decides again with your answer" | AskUserQuestion broker |
| CLI 2.1.333 | "Changed compaction so that uploaded files, downloads and saved tool results are no longer re-attached afterwards; Claude can read them again when it needs them" | uploads |

## Measurements

All runs used the production composition (`runClaudeCli` and the real
`AgentHost`, the installed SDK and CLI) in an isolated, networkless test
container, with a scripted loopback model, a loopback kaoiro server and no
account. Where the SDK terminal was observed, a forwarding wrapper around the
SDK `query` only recorded frames.

### Time-limit note

A background Bash stopped at its `timeout` gives a block whose fields, order,
`killed` status and summary are as on 2.1.327; the SDK frame still says
`stopped`. Only the note changed: 2.1.347 appends "The user can raise the
longest `timeout` allowed with BASH_MAX_TIMEOUT_MS in Claude Code's environment
or settings; exporting it in a shell command has no effect." The note was the
same with `BASH_MAX_TIMEOUT_MS` unset, set to 600000, and equal to the
`timeout`. With the 2.1.327 constant, the send from the notification turn was
refused (`native_notification_malformed`); with the new constant it was sent
once. The capture is
`wrapper/claude-code/test/fixtures/claude-cli-2.1.347-bash-time-limit.json`.

### Hand-back framing

In auto mode, with the CLI's own classifier requests answered by the loopback
model, a background Agent's report reached the session as a peer root. With
only the sender id and the continuation marker normalized, the root's content
is byte-identical on 2.1.327 and 2.1.347, and the send from that turn was
delivered once on both. The recorded golden stays. 2.1.347 holds the warning
text only as UTF-16LE in its executable, so the presence test looks in UTF-8
and UTF-16LE.

### Context limit

For a 1M Haiku 5.5 session, `getContextUsage().maxTokens` and
`rawMaxTokens` are 400000 on 2.1.347 and 1000000 on 2.1.327, under a loopback
base URL with nonessential traffic off. The 200K sessions report 200000 on
both. The wrapper shows the value the CLI reports (operator decision on the
PR).

### Auto mode

With the classifier reached (local requests, or the gateway fallback), a
background Agent whose input kaoiro rewrites ran on both pins, the SDK
terminal was `success` with `is_error: false`, and the next input completed in
the same session. When the classifier failed for a Bash call, both pins denied
it; 2.1.327 ended the turn `is_error: false`, 2.1.347 ended it `is_error:
true` with `auto_mode_unchecked: "no_verdict"`, and kaoiro then sent its
existing peer error. The next input completed on both. The server-side review
of a direct API connection was not measured.

### Folded input

With feature flags unavailable, a folded input reaches the model as `system`
on 2.1.327 and as `user` with `hostsOwnTurn: true` on 2.1.347, for peer and
operator input alike. The CLI's own classifier labels it the same on both.
kaoiro does not change its input attributes in this bump.

## E1 to E4

Pending on the candidate commit.

## Checks

Pending on the candidate commit.

## Exit conditions

| Condition | Met | Basis |
|---|---|---|
| X1 | yes | time-limit constant; binary presence test; Haiku expectations |
| X2 | yes | `./testing` export; lockfile reduced to the allowed set |
| X3 | pending | E1 to E4 |
| X4 | yes | unchecked actions now end the turn with an error; folded input changes role where flags are unavailable |
| X6 | no | `latest` when chosen |
| X7 | no | Claude |

## Release-note candidates

- A turn that has an action auto mode could not check now ends with an error,
  and kaoiro reports it to the sender as before.
- 1M Claude sessions can show a 400K context limit, the CLI's auto-compact
  window.
- Vendor permission changes: more shell commands with shell syntax ask in
  `default` and `acceptEdits` and are refused in `dontAsk`; `mv` asks in
  `acceptEdits`.

## Limits

- No account was used: the server-side auto mode review, the rows of an
  authenticated catalog and the production rollout of the 400K window are
  unmeasured.
- The catalog comparison covers the five rows returned without a login.
- The compact/resume ordering failure seen once in CI stays a fixture-order
  hypothesis.
