---
title: Claude Agent SDK 0.3.354 bump
status: measured
last_updated: 2026-12-22
description: The record for raising @anthropic-ai/claude-agent-sdk from 0.3.347 to 0.3.354 in wrapper/claude-code, which brings Opus 5.6 and Sonnet 5.6 as the default models, with the lockfile scope, the changelog entries that reach kaoiro, the fold premises, the time-limit note and the catalog rows.
---

# Claude Agent SDK 0.3.354 bump

[PR #1848](https://github.com/sakuraiyuta/kaoiro/pull/1848) (Dependabot),
following the [Agent SDK bump checklist](../../../contributing/agent-sdk-bump.md).
No exit condition of
[ADR-0074](../../../adr/0074-standing-design-for-engine-pin-bumps.md) is met,
so the bump stays in the standing design. Pin commit `69f62473` on base
`70e583d8`.

## Versions

| Item | Before | After |
|---|---|---|
| `@anthropic-ai/claude-agent-sdk` range | `^0.3.347` | `^0.3.354` |
| Bundled CLI | 2.1.347 | 2.1.354 |
| Native self-report | `2.1.347 (Claude Code)` | `2.1.354 (Claude Code)` |

0.3.354 was published 2026-12-21T18:19:03Z and chosen 2026-12-22T02:38Z with
`dist-tags.latest` and `next` at `0.3.354`. 0.3.348 to 0.3.353 were all
published; none was skipped. Native sha256 after the bump:
`90de4f327e39b750d9592f5c5254b398f43b5dbc6faa91dc688b7006966ed7e5`.

## Dependency shape

`peerDependencies` (`zod ^4.0.0`, `@anthropic-ai/sdk >=0.93.0`,
`@modelcontextprotocol/sdk ^1.29.0`), `exports` (eight entries),
`engines.node` (`>=18.14.0`) and the eight platform packages are unchanged;
only the platform versions move. The Dependabot commit `79a8e429` changed 103
lockfile lines, 29 outside ADR-0074 Decision 3: a refresh of `@babel/runtime`
and `standardwebhooks`, which drops `@stablelib/base64` and `fast-sha256`. The
pin commit takes only the 74 lines inside the set and the manifest line. The
resolved peers in the snapshot key are unchanged. `pnpm install
--frozen-lockfile` and `--offline --frozen-lockfile` accept it and leave the
tree clean.

## Changelogs

SDK 0.3.348 to 0.3.354 and CLI 2.1.348 to 2.1.354 read in full, from the
[SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)
and the CLI changelog. Every version has a section; SDK 0.3.350 and 0.3.351
say only "Updated to parity", and CLI 2.1.350 and 2.1.351 only "Bug fixes and
reliability improvements".

Listed: entries in the four categories and changes visible through a kaoiro
peer, for kaoiro's composition (an Agent SDK session on Linux x64 with a direct
Anthropic API connection, started by the wrapper). Not listed: entries only for
other surfaces, other providers and gateways, other operating systems, the
interactive terminal, and features kaoiro does not drive. Text is verbatim; the
note names the kaoiro path, or why it does not reach kaoiro.

### Model and effort

Path: the `model` and `effort` options and `host.ts` `setModel`. A pick whose
source is `default` is not passed, so the CLI chooses; the wrapper then shows
the model the engine reports.

- CLI 2.1.354: "Added Claude Opus 5.6 (`claude-opus-5-6`), now the default Opus model on most plans and providers — 1M context, $4/$20 per Mtok" (catalog: `default` and `opus`)
- CLI 2.1.354: "Added Claude Sonnet 5.6 (`claude-sonnet-5-6`), now the default Sonnet model on most plans and providers — 1M context, $2/$10 per Mtok" (catalog: `sonnet`)
- CLI 2.1.354: "Changed Opus 5.5 and Sonnet 5.5 picks saved to your account to move to 5.6 (on Enterprise, once an admin allows it); model IDs in settings stay. To go back, use `/model claude-opus-5-5`" (an alias pick follows the alias; a full model ID stays)
- CLI 2.1.354: "Changed effort to start at medium on Opus 5.6 and Sonnet 5.6: a level or auto-compact window you saved for Opus 5.5 or Sonnet 5.5 doesn't carry over. Set it again with `/effort` or `/autocompact`" (an effort whose source is `default` is not passed)
- CLI 2.1.354: "Changed the default Opus to one that requires data retention, unless your organization is confirmed for zero data retention with it; to stay on Opus 5.5, set `ANTHROPIC_DEFAULT_OPUS_MODEL`" (account condition; not measured)
- CLI 2.1.354: "Fixed a session staying on a skill's or command's `model`, meant for one turn, after you move it to the background or use `--continue` or `--resume`" (the wrapper resumes)
- CLI 2.1.354: "Fixed conversations on the default model sometimes switching models when the login expired partway through and was renewed with `/login`"
- SDK 0.3.354: "Fixed `/fast on` after `setModel()` reporting a model switch but staying on the picked model at standard speed" (the wrapper calls `setModel`; it sends no `/fast`)
- CLI 2.1.354: "Changed (breaking) `sonnet`: Sonnet 5.6 gives an error if `CLAUDE_CODE_EXTRA_BODY` sets thinking to `disabled` or `between_tools`; drop that setting, or pin Sonnet 5.5, which accepts `between_tools`" (the wrapper does not set it)

### Folded input and background tasks

Path: the wrapper's prompt stream (`host.ts` `#input`), folds, task
notifications and `continuation_proof.ts`.

- SDK 0.3.354: "Fixed `@`-mentions and `ultrathink` being ignored in all but the last of several queued messages when one of them was sent as content blocks, for example with an image" (folded input with attachments)
- SDK 0.3.354: "Added `stoppedByMessage` to Grep and Glob output when a new message stops the search; `timedOut` is now also true for an interrupted search" (a fold can stop a search; the wrapper does not read that output)
- SDK 0.3.354: "Fixed `query()` ending before a background subagent that had just been woken could report, which lost its answer"
- SDK 0.3.353: "Fixed `interrupt()` not ending a running Bash command after a message had interrupted the turn, or an MCP tool call that waits for its server to restart" (the wrapper calls `interrupt`)
- SDK 0.3.352: "Fixed background subagents not resuming after their command or Monitor finished until the main conversation's first turn ended"
- SDK 0.3.349: "Changed commands that start with a long `sleep` to run instead of being blocked, and to move to the background at their timeout instead of being stopped"; CLI 2.1.349: "Changed commands with a long `sleep` to run instead of being blocked, now on every provider; they move to the background at their timeout, or when you send a message" (a fold is such a message; not measured, see Limits)
- CLI 2.1.349: "Improved cloud, `-p` and Agent SDK sessions: when a background command reaches its two-hour limit, Claude can now keep waiting for a long job, or resume it" (the time-limit path; the note is unchanged, see Measurements)
- CLI 2.1.349: "Improved background commands that are stopped because memory runs low: Claude can now restart one to keep waiting for something or to resume a job" (a stop other than the time limit; not measured)
- CLI 2.1.348: "Fixed Claude restarting a background command, agent, monitor or MCP call that you had stopped, after the app restarts or you reopen the session" (the runner restarts wrappers)

### Permissions

Path: the SDK and CLI choose which calls reach `host.ts` `canUseTool`; once
called, kaoiro decides as before. The bump adds no permission rule.

- CLI 2.1.353: "Fixed Claude being told you refused every queued tool call when you said No to one, and, in the desktop app and VS Code, that you refused a running call when you denied another" (an operator's deny through the broker)
- SDK 0.3.353: "Fixed Claude being told that the user refused its tool calls when a `PreToolUse` callback couldn't run because the app had closed Claude Code's input"
- SDK 0.3.353: "Changed `auto` permission mode to show Claude the block rules from settings and `disallowedTools` patterns, on every provider, so it runs into them less often"
- CLI 2.1.349: "Changed Claude's `git status`, `diff` and `log` to ask first, except in auto mode, where you trust only a folder inside the repository; trust its top folder, or use `--add-dir ~` if it's your home" (more requests may reach the broker; not measured)
- CLI 2.1.353: "Fixed `find` commands in the Bash tool that use both `-prune` and `-delete` deleting files in the pruned folder (macOS and Linux); such commands are now refused"
- CLI 2.1.352: "Changed auto mode to block a recursive delete that its safety check flags even if an ask rule covers it, where you can allow a blocked command; the rule's prompt opens once you allow a retry"
- CLI 2.1.353: "Fixed auto mode refusing a tool call once, so that Claude had to send it again, after a hook changed that call or an earlier one in the same reply" (the wrapper's `PreToolUse` callback returns `updatedInput` for a call that `#nativePreTool` prepares; kaoiro has no handling for that refusal, so the call takes the path it takes when auto mode allows it; not measured)
- CLI 2.1.349: "Improved auto mode, when connected to Anthropic directly, to also ask you about a command it blocked in a subagent, once the subagent has finished" (whether that question reaches `canUseTool` was not measured)

### Subagents and automatic memory

Path: the wrapper enables the built-in tools (`cli.ts`, the `claude_code`
tools preset) and passes its own environment to the CLI (`host.ts`). It sets
neither `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` nor any option or variable
that turns automatic memory off, so whether a peer loads automatic memory is
left to the CLI and its settings.

- CLI 2.1.349: "Changed the default limit on subagents running at once in a session from 20 to 64, or 32 with 4 GB of memory or less; set `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` to choose another" (a peer can start more native subagents at once, so its memory and usage at a time can rise; the variable reaches the CLI only when the wrapper's own environment carries it)
- CLI 2.1.354: "Fixed Claude stopping partway to ask what to do when you request more subagents than can run at once: it now starts the rest as others finish"
- CLI 2.1.348: "Changed auto memory so that `MEMORY.md` is no longer presented to Claude as instructions it must follow exactly; put strict rules in `CLAUDE.md`" (a peer that has automatic memory; how a model weighs it was not measured)

### Hooks

Path: the SDK callbacks that `host.ts` registers (`UserPromptSubmit`,
`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`,
`PermissionDenied`, `CwdChanged`).

- SDK 0.3.348: "Added `attachments` to `UserPromptSubmitHookInput`: the images and documents sent with the prompt, with a file path for each image" (not read; the attachment prompt test passes on 2.1.354)
- CLI 2.1.349: "Changed `PostToolUse` hooks to get little or no output from a command with `sleep` that moves to the background; `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` avoids this but turns off all background tasks" (the wrapper's `PostToolUse` callback reads a response only for Agent, Monitor and SendMessage)
- CLI 2.1.352: "Changed `PostToolUse` hooks to see an empty success, with no output, for a command moved this way; `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` avoids this but turns off all background tasks" (same)
- SDK 0.3.353: "Fixed a prompt sent after a `PreToolUse` hook deferred a new tool call telling Claude that the result was missing; the call now gets a `tool_result` saying it wasn't run" (the wrapper's hooks never defer)

### Results, resume and account

- SDK 0.3.352: "Fixed `result` holding only the last text block of Claude's final reply, or nothing when the reply ended in thinking" and SDK 0.3.353: "Fixed `result` being empty when a reply switched to a fallback model partway through" (`adapter.ts` shows `result` as the turn's text)
- SDK 0.3.352: "Fixed resumed sessions losing their earlier conversation, for example after an empty message or a background job's report" (the runner's resume)
- SDK 0.3.352: "Fixed hosts that end the Claude Code process right after its first control response signing the user out when a login token refresh was still in progress" (the catalog probe ends its process early)
- CLI 2.1.352: "Fixed very long sessions' transcripts growing by gigabytes, and resuming slowly, because every compaction saved another list of all tool calls"
- CLI 2.1.354: "Fixed prompt cache misses after a restart in `claude -p` and Agent SDK sessions, caused by a hint about charts in the system prompt that came and went" (the runner restarts and resumes wrappers; usage only)
- CLI 2.1.348: "Changed VS Code and `claude -p` to stop before a Claude plan's chat continues on a Console API key. To go on, use `/fork` in VS Code, or `--fork-session` or `--allow-account-switch` with `claude -p`" (reaches a resumed peer only when the runner's sign-in moves from a plan to a Console API key; whether an SDK resume stops the same way was not checked)
- SDK 0.3.349: "Changed `query()`, `startup()` and `prewarm()` to copy the options a session is sent, such as `mcpServers`, `agents`, settings and tool lists: later changes to those objects are not sent" (the wrapper builds the options for each query and does not change them afterwards)
- CLI 2.1.349: "Removed `/design-login`, `/design consent` and `/design revoke`, now that standalone Claude Design has closed" (`design`, `design-consent` and `design-revoke` leave the command list)

## Measurements

The runs below used an isolated, networkless test container (Node v22.23.3,
uid 1001) with a scripted loopback model and no account.

- Time-limit note: a throwaway probe started `sleep 25` as a background Bash
  with a two-second `timeout` through the SDK `query` and read the
  notification block from the next model request. On 0.3.347 and on 0.3.354
  the block holds `task-id`, `tool-use-id`, `output-file`, `status` `killed`,
  `summary` and `note`, in that order; the note equals the wrapper's
  `BASH_TIME_LIMIT_NOTE` and `parseContinuationBlocks` takes it as the
  time-limit form. The SDK frame says `stopped` on both. Run locally on the
  captured block, the parser refuses it once one character of the note
  changes.
- Catalog probe (`node runner/dist/kaoiro.js wrapper claude-code probe`), base
  and candidate. Without a login (an empty home): five rows each with the same
  values and effort levels. With the operator account's login: 13 rows on the
  base and 15 on the candidate. The rows that differ are below. On both, the
  command list loses `design`, `design-consent` and `design-revoke` (48 to 45
  without a login, 113 to 110 with one) and keeps its order.

| Row | Before | After |
|---|---|---|
| `default` | `claude-opus-5-5` | `claude-opus-5-6` |
| `opus` | `claude-opus-5-5` | `claude-opus-5-6` |
| `sonnet` | `claude-sonnet-5-5` | `claude-sonnet-5-6` |
| `claude-opus-5-5` (login only) | absent | `claude-opus-5-5` |
| `claude-sonnet-5-5` (login only) | absent | `claude-sonnet-5-5` |

## E1 to E4

Run on `69f62473` in the container above, with the checkout at `/w/repo`.
Harness hashes, unchanged (SHA-256):

| File | SHA-256 |
|---|---|
| `probe.mjs` | `a7ca9892470987e44c49c69680f9d518fd13594cfa33fb5fde2ee9ed983e6969` |
| `seam.mjs` | `bbf7827080ff04116423b8789b374a719d353ff309a75dcffb6fd671ce4d7c54` |
| `checker.mjs` | `da79901013d581bcd85c2d56140684467835e21f321ff4aadf09a7ff589de1d8` |
| `judge.mjs` | `919e0ef3d863b0179d60cce22c9b0592ab709458147bf71335a33d386ee42807` |

Native `2.1.354 (Claude Code)`. `PASS 55, FAIL 0`, no `SKIP`;
`ALL NEGATIVE CONTROLS BIT`.

## Checks

| Check | Result |
|---|---|
| `wrapper/claude-code` suite on `69f62473` (same container) | 71 files and 1590 tests passed, 4 skipped (the live native file without its variable), no failure |
| `haiku55_native` (loopback) | 4 of 4: 400000, 400000, 200000, 200000 |
| Pre-landing CI | recorded in the pull request |

## Exit conditions

| Condition | Met | Basis |
|---|---|---|
| X1 | no | the suite passes without a source or test change; the pin moves only in the version strings that describe it |
| X2 | no | shape unchanged; lockfile reduced to the allowed set |
| X3 | no | 55 PASS, controls bit, harness unchanged |
| X4 | no | the time-limit note and the hook prompt are unchanged on 2.1.354; the other entries are vendor changes that kaoiro relays |
| X6 | no | `latest` when chosen |
| X7 | no | Claude |

## Release-note candidates

- `default` and `opus` now resolve to Opus 5.6, and `sonnet` to Sonnet 5.6.
  An agent whose model was left at the default, or picked as `opus` or
  `sonnet`, runs the 5.6 model after the update, including when the runner
  resumes it. To stay on 5.5, pick the new `claude-opus-5-5` or
  `claude-sonnet-5-5` row. On 5.6 an effort left at the default starts at
  `medium` (vendor changelog).
- Vendor notes: the default Opus requires data retention unless the
  organization is confirmed for zero data retention with it; Opus 5.6 and
  Sonnet 5.6 are priced as listed above.
- A turn's text can now hold the whole final reply, not only its last block.
- Denying one of several queued tool calls no longer tells Claude that all were
  refused.
- `design`, `design-consent` and `design-revoke` leave the command list.
- A peer can run up to 64 subagents at once, or 32 on a machine with 4 GB of
  memory or less, up from 20, so one peer can take more memory and usage at a
  time. The vendor's `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` sets another
  limit; kaoiro does not set it.
- Automatic memory's `MEMORY.md` is no longer presented to the model as
  instructions it must follow exactly; the vendor's advice is to put strict
  rules in `CLAUDE.md`.
- In auto mode, a command blocked inside a subagent may come back as a
  question once the subagent finishes, and a call that kaoiro's hook rewrites
  may no longer be refused once first (vendor changes; not measured through
  kaoiro).

## Limits

- No real model turn: that a resumed production agent runs 5.6, and the effort
  it then uses, are read from the catalog and the vendor changelog. With an
  effort whose source is `default`, the dashboard can show the earlier
  session's value as a hint while the CLI uses its own default.
- A fold while a long `sleep` runs, and the `git status` prompts where trust
  covers only part of a repository, were not measured.
- Many subagents running at once, how a model weighs automatic memory, a
  restart after a memory-low stop, whether auto mode still refuses a call
  that the wrapper's hook rewrote, and whether auto mode's question after a
  subagent reaches the broker were not measured.
- The authenticated catalog comes from one account.
