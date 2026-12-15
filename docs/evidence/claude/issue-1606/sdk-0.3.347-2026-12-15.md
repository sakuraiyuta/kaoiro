---
title: Claude Agent SDK 0.3.347 bump
status: measured
last_updated: 2026-12-15
description: The record for raising @anthropic-ai/claude-agent-sdk from 0.3.327 to 0.3.347 in wrapper/claude-code, with the time-limit note, the hand-back framing, the context limit, auto mode, folded input, the compact/resume fixture and the lockfile scope that the bump needed.
---

# Claude Agent SDK 0.3.347 bump

[PR #1606](https://github.com/sakuraiyuta/kaoiro/pull/1606) (Dependabot),
following the [Agent SDK bump checklist](../../../contributing/agent-sdk-bump.md).
X1, X2 and X4 are met, so the bump went through a full design and three
design-review rounds. Adoption and landing follow the decision recorded in
[issue #1614](https://github.com/sakuraiyuta/kaoiro/issues/1614). Candidate
commits on base `29985dcb`: pin `cb617ed8`, fixes `91905c14`, compact/resume
fixture `3401fcca`.

## Versions

| Item | Before | After |
|---|---|---|
| `@anthropic-ai/claude-agent-sdk` range | `^0.3.327` | `^0.3.347` |
| Bundled CLI | 2.1.327 | 2.1.347 |
| Native self-report | `2.1.327 (Claude Code)` | `2.1.347 (Claude Code)` |

0.3.347 was published 2026-12-14T17:04:06Z and chosen 2026-12-15 with
`dist-tags.latest` and `next` at `0.3.347`. 0.3.338 and 0.3.342 to 0.3.344
were never published; their SDK changelog sections say only "Updated to
parity".

## Dependency shape

`exports` gains `./testing`; `peerDependencies`, `engines.node` and the eight
platform packages are unchanged. The Dependabot commit changed 103 lockfile
lines, 29 outside ADR-0074 Decision 3 (a refresh of `@babel/runtime` and
`standardwebhooks`). The pin commit takes only the 74 lines inside the set and
the manifest line, on the Codex 0.177.4 base; `pnpm install --frozen-lockfile`
and `--offline --frozen-lockfile` accept it and leave the tree clean.

## Changelogs

SDK 0.3.328 to 0.3.347 and CLI 2.1.328 to 2.1.347 read in full. CLI 2.1.338
and 2.1.342 to 2.1.344 have no published section and are unread.

| Version | Entry (verbatim) | kaoiro path |
|---|---|---|
| CLI 2.1.337 | "Changed `claude -p` and SDK runs to end with `is_error: true` and exit 1 when auto mode could not check an action; set `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1` to opt out" | result handling; measured below |
| SDK 0.3.337 | "Changed a run with an action that auto mode could not check to end with `is_error: true` and throw; `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1` opts out" | same |
| CLI 2.1.339 | "Changed auto mode to ask you in more cases, instead of refusing, when its safety check can't run: about actions, and about new hosts that sandboxed commands try to reach" | `canUseTool` broker |
| CLI 2.1.339 | "Added a warning about what will change for hooks that edit tool input after auto mode's built-in safety check ends, for sessions that connect to Anthropic directly or through a gateway" | the PreToolUse rewrite of `Agent`, `Monitor` and `SendMessage` |
| CLI 2.1.340 | "Fixed auto mode refusing many actions that one of your hooks had changed" | same |
| CLI 2.1.332 | "Changed SDK and `claude -p` mid-turn messages to count as the user's where feature flags aren't fetched, as on clouds or with telemetry off, from Opus 4.8 on; mark relayed text `isSynthetic: true`" | folded input; measured below |
| CLI 2.1.334 | "Changed auto-compact's per-model auto setting to near 400K on most current 1M models, `-p` and SDK runs too (rolling out; on now with third-party providers or telemetry off); see `/autocompact`" | context projection; measured below |
| CLI 2.1.345 | "Added automatic model switching for messages that safeguards flag as cryptanalysis: Fable 5.2 switches to Fable 5.1, and Opus 5.5 to Opus 5" | model display |
| CLI 2.1.345 | "Added `model` and `context_window.context_window_size` to what tool, permission and Stop hooks receive" | hook input (unused) |
| CLI 2.1.335 | "Added an `Interrupt` hook event that fires when a turn is interrupted and says whether a person, another session or the system stopped it" | not registered by kaoiro |
| CLI 2.1.336 | "Added `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` to lengthen the default time limit of background shell commands in Agent SDK and cloud sessions, leaving foreground timeouts alone" | time-limit notification |
| CLI 2.1.339 | "Changed the binaries for every platform to be compiled ahead of time; they ignore `BUN_INSPECT` and most `BUN_OPTIONS` flags, and on Linux and macOS need a stack limit of at least 540 KB" | the native binary text test; runner start |
| SDK 0.3.347 | "Changed (breaking) read-only or `acceptEdits` Bash commands with `$`, brackets, comments, assignments, newlines or non-ASCII letters to go to `canUseTool`; `dontAsk` or no callback denies them" | `canUseTool` broker |
| CLI 2.1.340 | "Changed accept edits mode to ask before every `mv`; headless, background and scheduled runs in that mode now need an allow rule such as `Bash(mv *)`" | `canUseTool` broker |
| CLI 2.1.345 | "Changed what happens after Claude asks you a question: other actions that it had planned in the same reply no longer run, and Claude decides again with your answer" | AskUserQuestion broker |
| CLI 2.1.333 | "Changed compaction so that uploaded files, downloads and saved tool results are no longer re-attached afterwards; Claude can read them again when it needs them" | uploads |

Further permission entries in 2.1.328 to 2.1.347 (more prompts or denials for
shell, path, sandbox and MCP actions, and auto mode checks) are not quoted one
by one; kaoiro relays them through `canUseTool`.

## Measurements

All runs used the production composition (`runClaudeCli` and the real
`AgentHost`, the installed SDK and CLI) in an isolated, networkless test
container with a scripted loopback model, a loopback kaoiro server and no
account. Where the SDK terminal was observed, a forwarding wrapper around the
SDK `query` only recorded frames.

- Time-limit note: the block's fields, order, `killed` status and summary, and
  the SDK frame's `stopped`, are as on 2.1.327. 2.1.347 appends "The user can
  raise the longest `timeout` allowed with BASH_MAX_TIMEOUT_MS in Claude Code's
  environment or settings; exporting it in a shell command has no effect." The
  note was identical with `BASH_MAX_TIMEOUT_MS` unset, 600000 and equal to the
  `timeout`. With the 2.1.327 constant, the notification turn's send was
  refused (`native_notification_malformed`); on the candidate each environment
  sent once, to the reply turn of the request. Capture:
  `wrapper/claude-code/test/fixtures/claude-cli-2.1.347-bash-time-limit.json`.
- Hand-back framing: in auto mode with the CLI's own classifier requests
  answered by the loopback model, the peer root, with sender id and
  continuation marker normalized, is byte-identical on both pins, and its turn
  sent on both. The golden stays. 2.1.347 keeps the warning only as UTF-16LE
  in its executable; the presence test looks in UTF-8 and UTF-16LE.
- Context limit: a 1M Haiku 5.5 session reports `maxTokens` and
  `rawMaxTokens` 400000 on 2.1.347 (1000000 on 2.1.327) under a loopback base
  URL with nonessential traffic off; the 200K sessions report 200000 on both.
  The wrapper shows the reported value, as the operator decided on the PR.
- Auto mode: with the classifier reached (local requests or the gateway
  fallback), a background Agent that kaoiro's hook rewrites ran on both pins,
  ended `success` with `is_error: false`, and the next input completed in the
  same session. When the classifier failed for a Bash call, both pins denied
  it; 2.1.327 ended the turn with `is_error: false` and kaoiro sent nothing,
  while 2.1.347 ended it with `is_error: true` and
  `auto_mode_unchecked: "no_verdict"`, and kaoiro returned an error to the
  sender through its existing path. The next input completed on both.
- Folded input: with feature flags unavailable, a folded input reaches the
  model as `system` on 2.1.327 and as `user` with `hostsOwnTurn: true` on
  2.1.347, for peer and operator input alike. In the CLI's built-in
  classifier, peer text is a user line on both versions. kaoiro does not
  change its input attributes in this bump.
- Compact/resume fixture: CI on 0.3.347 failed with
  `compact before Monitor barrier` in two runs and three attempts (`native
  text` and `legacy two` in one run, `legacy root` in both attempts of the
  other); an isolated container ran the 15 cases in each of three repetitions
  per pin and all passed (45 per pin). The fixture asked
  for compaction before the Monitor command had connected; compaction during a
  Monitor still starting was never a measured case. `3401fcca` waits for the
  real `/task` connection before the fixture emits `request_compact`; deadlines
  and assertions are unchanged. With a 2-second connection delay, removing the
  wait reproduced the failure and keeping it passed; with no connection,
  `request_compact` was never emitted and the test failed at its existing
  wait. Why 0.3.347 hit the ordering more often in CI is not measured.

## E1 to E4

Run on `91905c14` in an isolated, networkless container with a read-only
checkout (Node v22.23.3, uid 1001). Harness hashes, unchanged (SHA-256):

| File | SHA-256 |
|---|---|
| `probe.mjs` | `a7ca9892470987e44c49c69680f9d518fd13594cfa33fb5fde2ee9ed983e6969` |
| `seam.mjs` | `bbf7827080ff04116423b8789b374a719d353ff309a75dcffb6fd671ce4d7c54` |
| `checker.mjs` | `da79901013d581bcd85c2d56140684467835e21f321ff4aadf09a7ff589de1d8` |
| `judge.mjs` | `919e0ef3d863b0179d60cce22c9b0592ab709458147bf71335a33d386ee42807` |

Native `2.1.347 (Claude Code)`, sha256
`4e4eea994ca6eb684ac161b897e1871aa286d900b57cd7a0a813c96cdc394fb9`.
`PASS 55, FAIL 0`; `ALL NEGATIVE CONTROLS BIT`.

## Checks

| Check | Result |
|---|---|
| Pre-landing CI on `3401fcca` | [run 49476371746](https://github.com/sakuraiyuta/kaoiro/actions/runs/49476371746): 12 of 12 jobs `success` |
| `haiku55_native` (loopback) | 4 of 4: 400000, 400000, 200000, 200000 |
| Catalog probe without a login, base and candidate | 5 rows each with the same values, efforts and resolved models; the descriptions of `fable`, `opus` and `sonnet` and the order of the 48 commands differ |
| Negative controls | the old and a one-byte-changed note, no-op selectors, UTF-8-only search, an altered binary piece in each encoding, a shifted projection and changed pins each turned their tests red |

## Exit conditions

| Condition | Met | Basis |
|---|---|---|
| X1 | yes | time-limit constant; binary presence test; Haiku expectations; compact/resume fixture order |
| X2 | yes | `./testing` export; lockfile reduced to the allowed set |
| X3 | no | 55 PASS, controls bit, harness unchanged |
| X4 | yes | unchecked actions now end the turn with an error; folded input changes role where flags are unavailable |
| X6 | no | `latest` when chosen |
| X7 | no | Claude |

## Release-note candidates

- On 2.1.347 only, a turn with an action auto mode could not check ends with
  an error, and kaoiro returns that error to the sender through its existing
  path; on 2.1.327 such a turn ended without an error.
- 1M Claude sessions can show a 400K context limit, the CLI's auto-compact
  window.
- Vendor permission changes: more commands with shell syntax ask in `default`
  and `acceptEdits` and are refused in `dontAsk`; `mv` asks in `acceptEdits`.

## Limits

- No account was used: the server-side auto mode review, how it treats
  rewritten tool calls and folded peer input, the authenticated catalog rows
  and the production rollout of the 400K window are unmeasured.
- The catalog comparison covers the five rows returned without a login.
- The compact/resume ordering cause is a hypothesis.
