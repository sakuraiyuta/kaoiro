---
title: Claude Agent SDK 0.3.347 bump
status: measured
last_updated: 2026-12-16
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

SDK 0.3.328 to 0.3.347 and CLI 2.1.328 to 2.1.347 read in full. CLI 2.1.338 and
2.1.342 to 2.1.344 have no published section and are unread.

Listed: every entry in the four categories (folded and queued input,
permissions, hooks, model switching) and every change visible through a kaoiro
peer, for kaoiro's composition: an Agent SDK session on Linux x64 with a direct
Anthropic API connection, started by the wrapper. Not listed: entries only for
other surfaces (VS Code, the web, Remote Control, Claude Tag, Code Review,
self-hosted runners, gateways, mods, Code Mode, the browser SDK), other
providers (Bedrock, Vertex, Foundry, Agent Platform, Mantle), other operating
systems, the interactive terminal's interface, and features kaoiro does not
drive (plugins and marketplaces, artifacts, scheduled tasks and `/loop`,
worktrees, computer use, notebooks, LSP, agent teams). Text is verbatim; the
note after an entry names its kaoiro path when the group's path needs narrowing,
or why it does not reach kaoiro.

### Permission broker and permission modes

Path: the SDK and CLI choose which calls reach `host.ts` `canUseTool`; the SDK
0.3.347 entry below sends more Bash commands there. Once called, kaoiro
decides. It denies a `send_to_agent` or `receive_held_input` call without a
live origin, and an MCP call that a director yield retired. Some calls take
their own path, such as the AskUserQuestion dialog or an allow for a
`send_to_agent` to the same conversation and recipient as an earlier approved
send. Otherwise it sends a `permission_request` and returns the broker's
decision, normally the operator's answer; it denies when no decider is wired,
when the wait is abandoned or when the decider's promise rejects.
`setPermissionMode` carries a mode change. The bump adds no permission rule.
Measured: a Bash write reached the broker on both pins (loopback); the vendor
changes themselves are not measured.

- SDK 0.3.347: "Changed (breaking) read-only or `acceptEdits` Bash commands with `$`, brackets, comments, assignments, newlines or non-ASCII letters to go to `canUseTool`; `dontAsk` or no callback denies them"
- CLI 2.1.347: "Changed (breaking) Agent SDK apps and Claude Code GitHub Actions: read-only Bash commands with shell syntax, such as `$` or brackets, now need the app's permission or a `Bash` allow rule"
- CLI 2.1.347: "Changed (breaking) Bash allow rules such as `Bash(rm *)` and `Bash(sed *)` to no longer cover those commands when `xargs` runs them: they now ask, or are refused in `claude -p`" (allow rules come from the operator's settings)
- CLI 2.1.347: "Added a check on macOS, Linux and WSL that refuses to `rm` your home folder, the whole disk or a top-level system folder, even in a script; not on self-hosted runners or with a temporary config folder" (refused inside the CLI, before `canUseTool`)
- CLI 2.1.330: "Changed more `rm` commands aimed at the root, home, a top-level folder or the working folder to ask for approval; where nobody can answer, they're refused"
- SDK 0.3.340: "Changed the `acceptEdits` permission mode to no longer cover `mv`: it goes to `canUseTool` unless a rule such as `Bash(mv *)` allows it"
- CLI 2.1.340: "Changed accept edits mode to ask before every `mv`; headless, background and scheduled runs in that mode now need an allow rule such as `Bash(mv *)`"
- CLI 2.1.347: "Changed plan mode to ask you more often before it plans, where what you want is unclear"
- CLI 2.1.345: "Changed plan mode: Claude now decides whether to use Explore and Plan agents, and suggests plan mode only when the right approach is unclear"
- CLI 2.1.347: "Fixed plan mode in `claude -p` spending turns looking for a tool that isn't there before it gives the plan"
- CLI 2.1.336: "Fixed a finished tool call running again when its permission answer was repeated in a session whose transcript is over 5 MB"
- CLI 2.1.333: "Fixed tool descriptions sent to the model (like Bash's auto mode wording) staying stale after a mode or settings change; they now refresh when the main conversation compacts and on `/clear`" (reaches a `setPermissionMode` during a session)
- CLI 2.1.341: "Fixed sessions starting in auto mode when `"defaultMode": "default"` is at the top level of your managed or user settings; they now start in manual mode" (operator settings only; kaoiro passes the mode explicitly)
- SDK 0.3.331: "Fixed the Edit and Write tool results not reporting that `canUseTool` changed the text through `updatedInput`" (no effect: kaoiro allows with the input unchanged, except AskUserQuestion answers)
- SDK 0.3.333: "Fixed hosts not being told when some permission rules in their answer could not be saved to their settings file" (not used: kaoiro returns no rules)
- SDK 0.3.336: "Added `config` to `PermissionDecisionClassification`, so a host can report a permission answer that it made without asking anyone" (not used)
- SDK 0.3.332: "Changed `Query.setPermissionMode()` to resolve with `{ mode }`, the mode now in effect, or `undefined`; code that holds its promise as `Promise<void>` no longer compiles" (awaited by `host.ts` `setPermissionMode`; the resolved value is not read)
- SDK 0.3.329: "Added `permissions.workingDirectoriesExclude` to the `Settings` type: paths, read only from `--settings` and settings the host sends, that the working-directory read and write blocks treat as outside" (not used: kaoiro sends no settings)
- SDK 0.3.345: "Added `permissions.webFetchAllowRulesSkipAsk` and `sandbox.allowManagedExcludedCommandsOnly` to the `Settings` type" (not used)
- SDK 0.3.330: "Changed the TypeScript SDK's `query()` to fail with an error when `settings` is a JSON string that doesn't parse" (not used)
- SDK 0.3.330: "Added a `system/informational` warning, tagged `settings_not_in_effect`, when `settings` or a user, project or local settings file fails validation and is not in effect" (settings files can trigger it; kaoiro has no handler for `system/informational`)
- CLI 2.1.330: "Fixed text and images added when approving a permission prompt being dropped when the approved command or tool then failed" (not used: kaoiro adds nothing to an approval)

### Sandbox (only when the operator's settings enable it)

Path: none in kaoiro, which passes no `sandbox` option; these reach a peer only
through settings the session loads, which depends on its configuration. Not
measured.

- CLI 2.1.346: "Changed the sandbox on macOS and Linux to keep Claude Code's own program read-only; if your project installs Claude Code or the Agent SDK, run `npm ci` or update that package outside the sandbox" (a peer that installs the Agent SDK inside a sandboxed command)
- CLI 2.1.346: "Linux: Changed (breaking) the sandbox to start your system's `bwrap` and `socat` even if others come first on `PATH`; managed `sandbox.bwrapPath` and `sandbox.socatPath` pick others"
- CLI 2.1.341: "Changed sandboxed commands to no longer read saved SSH, cloud and similar logins by default; allow one with `sandbox.filesystem.allowRead`, or all with `sandbox.credentials.preset` set to `"none"`"
- CLI 2.1.345: "Changed (breaking, since 2.1.283) managed `sandbox` settings that hold an invalid value: they're no longer ignored, and can restrict commands or stop startup. `claude doctor` lists most such values"
- CLI 2.1.328: "Changed how a sandbox that can't start is reported, unless `sandbox.failIfUnavailable` is set: the next sandboxed Bash command is refused and says that the sandbox is off for the session"
- SDK 0.3.341: "Added a warning when the sandbox is turned on but can't start on Linux or WSL: a message in the conversation with `stream-json` output, and a line on stderr otherwise"
- SDK 0.3.345: "Added `settingsDelivery: 'initialize'`, which sends inline `settings` and `sandbox` to Claude Code once it has started, and not on its command line; needs Claude Code 2.1.327 or newer" (not used: kaoiro passes no inline `settings` or `sandbox`)
- SDK 0.3.345: "Deprecated leaving `settingsDelivery` unset: a future release defaults to `'initialize'`; apps on an older Claude Code must update or set `'argv'`" (no warning, for the same reason)
- SDK 0.3.345: "Changed the `sandbox` option: an inline `settings` `allowRead` inside the option's `denyRead` no longer applies; list it in the option's `allowRead` instead" (not used)
- SDK 0.3.346: "Changed the `sandbox` option: an inline `settings` `filesystem.disabled: true` no longer applies if the option lists any `credentials.files`; set it in the option instead" (not used)
- SDK 0.3.346: "Added `sandbox.allowNewRepositories` to the `Settings` type: on macOS, it lets sandboxed commands clone or create git repositories in the working directory" (not used)

### Auto mode review

Path: `permission_mode: auto`. Its denial path is measured only for an action
auto mode could not check: both pins denied a Bash call when the classifier
failed, and on 2.1.347 the turn ended with `is_error: true` and
`auto_mode_unchecked: "no_verdict"`, which kaoiro returned to the sender as an
error through its existing path (Measurements). The classifier requests were
the CLI's own (local and gateway fallback) on loopback; other denials and the
server-side review of a direct API connection are not measured.

- CLI 2.1.337: "Changed `claude -p` and SDK runs to end with `is_error: true` and exit 1 when auto mode could not check an action; set `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1` to opt out" (measured: error result on 2.1.347 only)
- SDK 0.3.337: "Changed a run with an action that auto mode could not check to end with `is_error: true` and throw; `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1` opts out" (same)
- SDK 0.3.337: "Added `auto_mode_unchecked` to `permission_denials` entries for actions auto mode could not check" (measured: `no_verdict`)
- CLI 2.1.339: "Added a warning that auto mode's built-in safety check is ending, in sessions that connect to Anthropic directly or through a gateway and don't get the server-side check that replaces it" (the measured local path is this built-in check)
- CLI 2.1.339: "Added a warning about what will change for hooks that edit tool input after auto mode's built-in safety check ends, for sessions that connect to Anthropic directly or through a gateway" (kaoiro's PreToolUse rewrite of `Agent`, `Monitor` and `SendMessage`)
- CLI 2.1.340: "Fixed auto mode refusing many actions that one of your hooks had changed" (same rewrite; not reproduced on the local path on either pin)
- CLI 2.1.346: "Changed auto mode to check Claude's edits to scripts that your `PreToolUse` and `PermissionRequest` hooks run" (operator hooks only; kaoiro's hooks are callbacks)
- CLI 2.1.345: "Changed auto mode to ignore approvals from hooks of skills, commands and agents; hooks in your settings and plugins can still approve" (kaoiro's hooks never approve)
- CLI 2.1.339: "Changed auto mode to ask you in more cases, instead of refusing, when its safety check can't run: about actions, and about new hosts that sandboxed commands try to reach" (an ask goes to `canUseTool`)
- CLI 2.1.337: "Fixed auto mode refusing actions in VS Code, the desktop app's Code tab and background agents when its safety check can't run: Claude now asks you to approve most of them"
- CLI 2.1.341: "Fixed auto mode denying some actions on models such as Sonnet 5.5 and Haiku 5.5; its notice about billed safety checks now waits for your answer" (the measured model was `claude-sonnet-5-5`)
- CLI 2.1.341: "Changed auto mode to tell Claude to stop only the programs it started, unless you ask it to stop another"
- CLI 2.1.341: "Improved managed settings: turning auto mode off for your organization now also applies to running sessions, soon after they next enter auto mode"
- CLI 2.1.340: "Changed auto mode to block browser and simulator actions from MCP servers, such as Playwright clicks, when its safety check flags them, even if a rule allows them"
- CLI 2.1.339: "Removed auto mode's one-time question before its first read outside the working directories; `permissions.blockReadsOutsideWorkingDirectories` still blocks such reads"
- CLI 2.1.339: "Improved switching to auto mode during a reply when connected to Anthropic directly: fewer of its remaining edits and commands ask for approval" (a `setPermissionMode` into auto during a turn)
- CLI 2.1.336: "Changed auto mode to review more Bash and PowerShell commands"
- CLI 2.1.345: "Changed auto mode to check sandboxed Bash commands like any other: `sandbox.autoAllowBashIfSandboxed` no longer approves them, and an ask rule on all of `Bash` asks for them too"
- CLI 2.1.345: "Fixed auto mode blocking ordinary work as if it were a way around tools that Claude Code itself had turned off, such as PowerShell on Windows"
- CLI 2.1.329: "Changed auto mode to run `git status` less often so most requests wait less in large repositories; a git command that discards changes may be blocked until the working tree is checked"
- CLI 2.1.329: "Fixed auto mode asking for manual approval to `rm` a symlink that points outside the working directory or at itself"
- CLI 2.1.347: "Fixed `WebFetch` allow rules not covering pages that Claude reads through a subagent: auto mode reviewed each one, and an `ask` rule for `Agent` made them ask, or fail in `claude -p`"
- CLI 2.1.347: "Fixed auto mode ignoring what you say when it decides what to allow: to a running subagent, in the terminal when you decline a prompt or plan, and, behind gateways, in answer to Claude's questions"
- SDK 0.3.347: "Fixed auto mode not seeing a user's message when the app put a note in front of it" (kaoiro prefixes peer input with its own header; not measured)
- SDK 0.3.347: "Updated the `classifierContext` description: the API's own auto mode check doesn't receive it, so send a person's typed words as a user message" (not used)
- SDK 0.3.337: "Changed auto mode to read a message sent with `origin: { kind: 'human' }` together with the question from Claude that it answers; set it only on text that a person typed" (not used: kaoiro sets no `origin`)
- SDK 0.3.339: "Added the `askWhenAutoModeCannotCheck` option: where auto mode's safety check isn't available, actions go to `canUseTool` instead of being refused. Set it only if a person answers" (not used)
- CLI 2.1.329: "Improved auto mode's handling of a short reply such as "yes" to Claude's question when telemetry is off, behind a gateway to the Anthropic API, or on Microsoft Foundry" (telemetry off only)
- CLI 2.1.337: "Improved auto mode on gateways, cloud providers and self-hosted runners: when its safety check is refused or may be blocked, Claude or the session's error says so and who can fix it" (the measured loopback base URL takes this path; the fallback to the CLI's own classifier requests was observed, the error text was not)

### Hooks

Path: kaoiro registers SDK callbacks for `UserPromptSubmit`, `PreToolUse`,
`PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, `PermissionDenied`
and `CwdChanged` (`host.ts`); hooks from settings files can also run, depending
on which settings the session loads; that is not measured here. Measured: the
`PreToolUse` rewrite and `UserPromptSubmit` admission on both pins
(Measurements); the rest not measured.

- CLI 2.1.346: "Fixed built-in commands such as `/plan` and `/goal` running twice when a new message interrupts a `UserPromptSubmit` hook" (kaoiro's `UserPromptSubmit` with folded input)
- SDK 0.3.345: "Added optional `model` and `context_window` fields to `BaseHookInput`" (kaoiro does not read them)
- CLI 2.1.345: "Added `model` and `context_window.context_window_size` to what tool, permission and Stop hooks receive" (same)
- CLI 2.1.339: "Fixed Stop hooks receiving an earlier turn's reply in `last_assistant_message` when a turn ended with no text" (kaoiro's `Stop` callback does not read it)
- CLI 2.1.329: "Changed Stop and SubagentStop hooks to list a Monitor's script as `monitor`, not `shell`, in `background_tasks`" (kaoiro's `Stop` callback does not read `background_tasks`)
- CLI 2.1.331: "Changed what a `PermissionDenied` hook's `retry: true` tells Claude: make the refused call again only if you asked for that call" (kaoiro's callback returns no `retry`)
- CLI 2.1.334: "Fixed `CwdChanged` and `FileChanged` hooks: `watchPaths` from HTTP hooks being ignored, and a slower hook from an earlier `cd` replacing the paths of a later one" (HTTP hooks only)
- SDK 0.3.335: "Added the `Interrupt` hook event and `InterruptHookInput` type" (not registered)
- CLI 2.1.335: "Added an `Interrupt` hook event that fires when a turn is interrupted and says whether a person, another session or the system stopped it" (not registered)
- SDK 0.3.332: "Added the `PreSkillShellCommand` hook event with its input and output types" (not registered)
- CLI 2.1.334: "Fixed the reason being left out when an Agent SDK `PreCompact` callback hook blocks a compaction" (not registered)
- SDK 0.3.328: "Changed a shell command rewritten by a `PermissionRequest` hook: the rewrite's own permission check now decides the sandbox, so a sandbox-excluded rewrite runs outside it; `canUseTool` is unchanged" (not registered)
- SDK 0.3.328: "Added `CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME`: set it in the `env` option to stop `resume` and `continue` from running a tool call that a hook deferred; settings can't set it" (kaoiro's hooks never defer)
- SDK 0.3.328: "Added `onFailure` to `mcp_tool` hooks in the `Settings` type: with `"block"`, a hook whose call fails blocks the action it guards" (settings hooks only)
- CLI 2.1.345: "Fixed background hooks failing silently: you now see when one fails, and Claude gets the message of an `async` hook that exits with code 2" (settings hooks only)
- CLI 2.1.334: "Changed managed `PostToolUse` hooks so that when a tool can't use a rewrite, Claude gets an error that says so; return the tool's own output shape to keep the rewrite" (managed hooks only)
- CLI 2.1.328: "Changed managed `PostToolUse` hooks to no longer fire for calls refused before they ran: no log entry, rewrite, block or stop there; `PostToolBatch` gets most, not marked as refused" (managed hooks only)
- CLI 2.1.332: "Fixed a freeze and context overflow when a hook blocks or fails during a turn, or after `/compact`, with a very large log; text over about 50,000 characters is now shortened"
- CLI 2.1.333: "Fixed subagents reporting the main conversation's effort level to hooks and shell commands after a model fallback"
- CLI 2.1.347: "Fixed `SessionStart` hooks that append to `CLAUDE_ENV_FILE` adding the same lines at every resume and compaction, which could make every Bash command fail" (settings hooks only)
- SDK 0.3.335: "Changed Read's PDF page results: read the images from `tool_result`, or in a `PostToolUse` hook the call waits for, not from `file.outputDir` afterwards" (kaoiro's `PostToolUse` callback does not read PDF images)
- CLI 2.1.335: "Changed Read's PDF page images: hooks and scripts should read them while the call and the `PostToolUse` hooks it waits for run, not later" (same)
- SDK 0.3.329: "Added a `system/informational` warning, tagged `managed_hooks_not_loaded`, when hooks in managed settings fail to load" (managed settings only; kaoiro has no handler for `system/informational`)
- CLI 2.1.329: "Added a warning in the conversation, in Claude Desktop and other non-interactive hosts, when hooks in managed settings fail to load" (same)
- SDK 0.3.330: "Fixed variables that a `SessionStart` hook writes to `CLAUDE_ENV_FILE` not reaching the Bash tool with the `continue` option" (not registered; kaoiro resumes and does not use `continue`)
- SDK 0.3.328: "Fixed the `agent` option: an inline definition in `agents` now wins over a user, project, plugin or built-in agent of the same name for model, prompt and hooks" (the session passes no `agents`; the catalog probe passes an empty one)
- SDK 0.3.328: "Fixed the `agent` option: an agent from an agents directory now keeps its system prompt when `systemPrompt` is not set" (same)

### Model, effort and context

Path: `host.ts` `setModel` and the effort switch through `applyFlagSettings`;
the context projection from `getContextUsage()`. Measured: the context limit
(Measurements) and `haiku55_native` (4 of 4); model switching itself not
re-measured.

- CLI 2.1.334: "Changed auto-compact's per-model auto setting to near 400K on most current 1M models, `-p` and SDK runs too (rolling out; on now with third-party providers or telemetry off); see `/autocompact`" (measured: 400000 under loopback)
- SDK 0.3.334: "Changed auto-compact's per-model default to near 400K on most current 1M models (rolling out; on now with third-party providers); to keep 1M, set a model's `autoCompactWindow` under `modelSettings`" (same)
- SDK 0.3.345: "Fixed `setModel()` being ignored for a whole turn when it arrived just as the turn started"
- SDK 0.3.347: "Fixed `/model` not switching back to the session's first model after `setModel()` had changed it" (only if a peer is sent `/model` as text)
- CLI 2.1.333: "Fixed `/model` and SDK model switches failing at the first "overloaded" answer from the API: the model check now retries for up to 2.5 seconds"
- CLI 2.1.330: "Fixed Claude sometimes replying to its commit attribution reminder and ending the turn early after the model changed mid-turn; it can still happen where managed settings set the PR attribution line"
- CLI 2.1.345: "Added automatic model switching for messages that safeguards flag as cryptanalysis: Fable 5.2 switches to Fable 5.1, and Opus 5.5 to Opus 5" (the reported model can change for such a message)
- CLI 2.1.332: "Changed `--model default` and a Default pick to move to an older model when that model isn't available, instead of stopping with an error; in auto mode, only to a model auto mode accepts" (kaoiro sends `default` only when the operator picks it)
- CLI 2.1.332: "Fixed a family name such as `sonnet` in `--fallback-model` being dropped when `availableModels` allows only an older version of it"
- CLI 2.1.346: "Fixed an organization's effort cap of `low` or `medium` not applying when `CLAUDE_CODE_EFFORT_LEVEL` is `auto` or `unset`, or effort is a number"
- SDK 0.3.340: "Added `lockedEffortLevel` to the `Settings` type: a managed setting for an effort level that people can't change" (managed settings only)
- CLI 2.1.339: "Improved subagent launches: Claude is now less likely to pick a costlier model than your session's without being asked"
- CLI 2.1.330: "Changed skills that Claude runs with a `model` setting, other than `context: fork` skills, to leave subagents, forks, compaction and `/recap` on the session's model"
- SDK 0.3.330: "Fixed the initialize response's `fast_mode_state` describing the default model instead of the model the session runs" (kaoiro reads `fast_mode_state` (`adapter.ts`); not measured)
- SDK 0.3.329: "Fixed `rewind_conversation` removing history under a message sent right after a model change: the request is now refused with "commands queued", and callers can send it again" (not used)
- SDK 0.3.329: "Fixed sessions bound with `SpareProcess.claim()` ignoring `autoCompactWindow` from the folder's settings or the claim's `settings`" (not used)

### Folded input and background tasks

Path: the wrapper's prompt stream (`host.ts` `#input`), folds, task
notifications and their native proof (`continuation_proof.ts`), Monitor and
background Agent. Measured: the time-limit note, the hand-back framing,
folded-input roles with flags unavailable, background Agent and Monitor runs
(Measurements, E1 to E4); the rest not measured.

- CLI 2.1.332: "Changed SDK and `claude -p` mid-turn messages to count as the user's where feature flags aren't fetched, as on clouds or with telemetry off, from Opus 4.8 on; mark relayed text `isSynthetic: true`" (measured with flags unavailable)
- SDK 0.3.332: "Fixed auto mode missing mid-turn user messages where feature flags aren't fetched, as on clouds or with telemetry off, from Opus 4.8 on. They count as the user's: mark other text `isSynthetic: true`" (same)
- SDK 0.3.346: "Changed prompt streams and `Query.streamInput()` to refuse control messages with a `TypeError`, which ends a `query()`; `update_environment_variables` items are skipped with a process warning" (kaoiro sends only `user` messages)
- SDK 0.3.345: "Deprecated passing `assistant` or `compact_boundary` messages to a `query()` prompt stream or `streamInput()`: they now warn, and a later release will refuse them. Use `resume` to continue a chat" (kaoiro sends neither)
- CLI 2.1.336: "Added `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` to lengthen the default time limit of background shell commands in Agent SDK and cloud sessions, leaving foreground timeouts alone" (the time-limit path; not set by kaoiro)
- SDK 0.3.346: "Fixed shell commands with a `timeout` over `BASH_MAX_TIMEOUT_MS` being stopped early after they moved to the background"
- CLI 2.1.346: "Fixed commands with a `timeout` over 10 minutes being stopped early in `claude -p`, the Agent SDK and cloud sessions"
- SDK 0.3.337: "Added `reason: "unfinished_at_resume"` and `task_type` to the `task_notification` message that closes a task left unfinished by an earlier process" (the proof reads the block, not these fields)
- SDK 0.3.334: "Added `duration_ms` to `task_notification` for shell commands: how long the command ran" (observed in the frame; not read)
- SDK 0.3.331: "Changed `task_notification.output_file` to name a foreground subagent's output file, as it already does for background subagents"
- SDK 0.3.333: "Added `description` to `tool_progress` heartbeat messages of Bash, PowerShell, Agent and Monitor calls, so a host that connects mid-call can say what is running" (every SDK frame counts as turn progress)
- SDK 0.3.335: "Changed the Agent tool's `tool_use_result` so `content` no longer opens with the list of tools a subagent called"
- SDK 0.3.336: "Fixed `query()` throwing only an exit code, without the error's text, when a background agent reported back after a failed turn"
- SDK 0.3.330: "Fixed Claude still waiting for a background agent that `stopTask()` stopped just as it finished" (kaoiro calls `stopTask`)
- CLI 2.1.328: "Fixed the model saying background agents were still running after an SDK interrupt had stopped them" (kaoiro calls `interrupt`)
- CLI 2.1.333: "Changed SDK sessions to end background commands, monitors and wakeups once the host is gone and no subagent runs; `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` opts out; stream-json adds `keep_alive` lines" (kaoiro's wrapper is the host and ends its CLI child itself (`bounded_spawn.ts`))
- CLI 2.1.346: "Fixed subagents ending early, without a result, after they start a Monitor, and sometimes losing their task when they're resumed"
- CLI 2.1.337: "Fixed background subagents that had stopped to wait on a Monitor watch not waking in the terminal when the watch ended"
- CLI 2.1.347: "Fixed subagents and tools being unable to open images that you send while Claude is working" (folded attachments)
- SDK 0.3.340: "Added `CLAUDE_CODE_ENABLE_BG_SHELL_PRESSURE_REAP`: with it set, an idle headless session stops its background commands when memory runs critically low" (not set)
- SDK 0.3.347: "Changed a claimed `prewarm()` session to deliver messages from other sessions after its first turn begins, not ahead of its prompt" (not used)
- SDK 0.3.346: "Fixed `SpareProcess.claim()` failing as busy when another session had sent a message to the `prewarm()` process" (not used)
- SDK 0.3.328: "Fixed the model saying background agents were still running after an SDK interrupt had stopped them" (kaoiro calls `interrupt`)
- SDK 0.3.328: "Changed subagents to wait for their own subagents by default when `CLAUDE_CODE_FORK_SUBAGENT=0` is set" (not set)
- SDK 0.3.347: "Added `task_id` to the `get_task_output` control response, so that clients sharing a session can tell which task a reply is for" (not used)
- SDK 0.3.347: "Added MCP tasks for subagents, and on Bedrock, Vertex and Foundry or with telemetry off, in sessions with `CLAUDE_AUTO_BACKGROUND_TASKS=1` and streaming input" (`CLAUDE_AUTO_BACKGROUND_TASKS` not set)
- SDK 0.3.340: "Fixed forked sessions telling Claude that background tasks still running in the original session had stopped" (not used: no `forkSession`)
- SDK 0.3.337: "Fixed `--replay-user-messages` never echoing a message whose turn was interrupted by a follow-up before any output" (not used)

### Compaction, resume and account

Path: `request_compact`, `compact_boundary` and the resume note (`host.ts`);
`resume` when the runner restarts a wrapper. Measured: compact/resume cases (15
per run) on both pins; resume across an account change not measured.

- CLI 2.1.347: "Fixed Claude being told to carry on with its last task and ask you nothing after `/compact`, or when a compaction runs just before your new prompt" (the text Claude gets after a kaoiro-requested compaction)
- CLI 2.1.341: "Changed `claude -p` to stop before continuing another account's or API key's session (rolling out). `--allow-account-switch` or `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` lets it continue" (kaoiro's resume after the operator changes accounts; not measured)
- CLI 2.1.333: "Changed compaction so that uploaded files, downloads and saved tool results are no longer re-attached afterwards; Claude can read them again when it needs them" (kaoiro uploads)
- CLI 2.1.336: "Added a line that says when automatic compaction gives up"
- CLI 2.1.341: "Fixed compaction failing in conversations with many large images, and some turns that read many large files ending with "Autocompact is thrashing""
- CLI 2.1.332: "Fixed compaction failing when a summary kept running past the output limit: after three cut-off replies, the last try now asks for a shorter summary"
- CLI 2.1.331: "Fixed /compact and auto-compact sometimes losing part of the conversation summary when the summary quoted certain XML tags"
- CLI 2.1.328: "Fixed automatic compaction reusing the session's earlier system prompt instead of rebuilding it the way `/compact` does"
- CLI 2.1.341: "Fixed resumed sessions sometimes missing earlier messages in `claude -p`, and refusing edits to files that hadn't changed"
- CLI 2.1.340: "Fixed messages sometimes missing from a resumed conversation after Claude Code was killed in the middle of a response"
- CLI 2.1.336: "Fixed a resumed conversation sometimes missing its last messages after a crash or kill in Anthropic API sessions with no feature flags loaded, such as with telemetry off" (flags unavailable only)
- SDK 0.3.334: "Added `resume_target_not_found` to `startup_failure_reason`, for the result Claude Code writes when `--resume` finds no conversation to load" (kaoiro has no handler for `startup_failure_reason`)

### MCP tools, results and other visible output

Path: kaoiro's in-process MCP server (`createSdkMcpServer`), `AskUserQuestion`
(`host.ts`), the result and error relay, the custom spawn (`bounded_spawn.ts`)
and the catalog probe. Measured: the catalog without a login; sends through the
MCP server on both pins; the rest not measured.

- CLI 2.1.345: "Changed what happens after Claude asks you a question: other actions that it had planned in the same reply no longer run, and Claude decides again with your answer" (kaoiro's AskUserQuestion broker)
- SDK 0.3.345: "Changed tool calls written after `AskUserQuestion` in the same reply: those that have not started get a skipped result once it is answered, and only read-only tools start before" (same)
- CLI 2.1.328: "Changed Claude Desktop and Agent SDK sessions on third-party providers or with telemetry or feature flags off to end the turn when closed with a question open, instead of continuing without an answer" (flags unavailable only)
- SDK 0.3.334: "Fixed a tool call to an in-process MCP server ending early when the server sent a request of its own with the same id"
- SDK 0.3.330: "Fixed a lost or swapped tool result from an SDK MCP server when a call overlapped a reconnect; while an earlier request is unanswered, a new one can carry an `id` of 1,048,576 or more"
- SDK 0.3.340: "Deprecated the peer dependency `@modelcontextprotocol/sdk` (MCP SDK v1): a 0.3.x release, 7 days or more after this one, replaces it with `@modelcontextprotocol/server` `^2.3.0` (MCP SDK v2)" (a later 0.3.x meets X2)
- SDK 0.3.347: "Changed the SDK to ignore a last line of Claude Code's output that has no newline; a custom `spawnClaudeCodeProcess` must end every line with one" (kaoiro's custom spawn passes the CLI's output unchanged)
- SDK 0.3.346: "Changed the order of `supportedCommands()` and of `slash_commands` in the init message: among Claude Code's own commands, the most used, such as `/compact`, now come first" (measured: the probe's 48 commands reordered)
- CLI 2.1.337: "Changed most warnings, errors and notices in the conversation to start with a ∷ mark, so they are easier to tell apart from Claude's replies" (text the model sees)
- CLI 2.1.332: "Fixed a usage limit being reported as reached to Remote Control, IDE and SDK clients after it had already reset" (kaoiro's rate-limit display)
- SDK 0.3.347: "Fixed a firewall's or proxy's 403 starting with "Failed to authenticate"; `error` is still `authentication_failed`"
- SDK 0.3.339: "Fixed a reply's partly streamed text being lost when the connection broke off and no retry finished it; the text is now kept as an assistant message marked `aborted: true`" (assistant messages reach the adapter; not measured)
- SDK 0.3.346: "Fixed MCP tools not updating when a server sends `tools/list_changed` without declaring `tools.listChanged`" (kaoiro's in-process server does not change its tools)
- SDK 0.3.333: "**Breaking:** Changed the `mcpServersDelivery` default to `'initialize'`: apps that start their own Claude Code older than 2.1.326 with stdio, HTTP or SSE `mcpServers` must update it or set `'argv'`" (kaoiro's server is in-process; not affected)
- SDK 0.3.335: "Added `utilization_precise` to the `get_usage` response's rate-limit windows and `model_scoped` rows: the same percentage to one decimal place, when the server sends it" (kaoiro reads `utilization` only)
- SDK 0.3.334: "Added `consumer_terms_review_in_terminal` and `consumer_terms_accept_on_web` to `startup_failure_reason`, for a start that ends because the updated Consumer Terms wait for an answer" (kaoiro has no handler for `startup_failure_reason`)
- SDK 0.3.331: "Added `sideload_flags_disabled` to `startup_failure_reason`, for a start that managed `disableSideloadFlags` refuses over a flag or launch option" (same)

## Measurements

All runs used the product's composition (`runClaudeCli` and the real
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
  other). In an isolated container the 15 cases ran in each of three
  repetitions per pin and all passed (45 per pin). The fixture asked
  for compaction before the Monitor command had connected; compaction during a
  Monitor still starting was never a measured case. `3401fcca` waits for the
  real `/task` connection before the fixture emits `request_compact`; deadlines
  and assertions are unchanged. With a 2-second connection delay, removing the
  wait reproduced the failure and keeping it passed; with no connection,
  `request_compact` was never emitted and the test failed at its existing
  wait. No CI frequency is compared: the record holds these attempts and
  repetitions only, and the cause of the CI failures is not measured.

### Default background Bash deadline

For [issue #520](https://github.com/sakuraiyuta/kaoiro/issues/520), a Linux
probe used the real wrapper through `runClaudeCli`, SDK 0.3.347 and bundled
CLI 2.1.347 at `65a98ecbaa052203abfb7b600857ba9faadf62a4`. It used an
isolated environment with loopback model and kaoiro fixtures, no account,
and no timeout overrides. It started an identifiable child with
`run_in_background: true` and omitted the Bash `timeout`.

The SDK terminal notification arrived 1,800.006 seconds after
`task_started` (monotonic clock). The child was gone and its natural-exit
marker was absent. The SDK frame reported `stopped` and the model saw
`killed` with the time-limit reason. The wrapper sent one reply bound to
the initiating request and completed the next instruction. The
natural-completion control left the marker and reported `completed`.
With an explicit two-second timeout, the child stopped and the model saw
the same time-limit note as in the default case.

A short foreground comparison returned exit code 124 when the external
timeout fired first. When the Bash tool's deadline fired first, the child
continued in the background until the external timeout and a separate
notification followed. In one overlap trial, the time-limit notification
folded into the active prompt. A distinct competing prompt and production
runner settings were outside this probe's scope.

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
  and the vendor's rollout of the 400K window are unmeasured.
- The catalog comparison covers the five rows returned without a login.
- The cause of the compact/resume CI failures is not measured; the fixture
  order is a hypothesis.
