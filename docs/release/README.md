---
title: Release notes
description: One page per production release, listing what changed since the previous production release.
status: accepted
last_updated: 2027-01-03
---

# Release notes

Each page records one **production release**: the changes between the
previous production release and this one, the operator steps the upgrade
needs, and the issues found during or right after it.

Until cutover C of the [issue 709 plan](../plans/issue-709-release-reduction.md),
a version tag was created on every develop landing, so most of those tags never
reached production on their own. Cutover C completed on 2026-10-24: landings no
longer create tags (C3), and [v2026.10.24.1](v2026.10.24.1.md) at
`d0c43ed3c54016df8f5cb520aa6c286890922c16` is the first release tag (C4). Tags
before it mean "landed"; tags from it on mean "released". The release operator
creates one release tag per production release with
`scripts/release-tag.mjs plan`
([Release tags](../operations/build-identity-and-release-tags.md#release-tags)). A release note covers the
whole range of tags that went to production together and is named after the
tag that was deployed: `docs/release/<tag>.md`.

There is one exception. A release can be published only so that a
[standalone trial](../operations/trial-publication.md) candidate can be built
from it, without being deployed to production. It has its own tag, and its note
is named after that tag and says so before anything else. The note says that a
regular installation does not need to update only when a check of the changes
since the last deployed release shows that such an installation behaves as
before. The note of the next production release still counts its changes from
the last release that was deployed.

Release notes are historical by nature. Like ADRs, they are exempt from the
rule that documentation describes only the current state: do not rewrite an
old note to match later behaviour, and link to the current contract instead.

## Writing a note

Whoever prepares a production release writes the note and lands it on
develop **before** creating the release tag, and creates the tag on the commit
that contains the note. Checking out a release tag therefore includes the
note that describes it.

The [v2026.11.19.1 record](v2026.11.19.1.md#tag-and-note-location)
documents the operator-approved placement of that release's note.

1. Plan the tag name with `scripts/release-tag.mjs plan` on the code that will
   be released, and name the note after it. The name depends on the UTC date:
   if the date changes before the tag is created, plan again and rename the
   note.
2. Collect the range with
   `git log --reverse --format='%h %s' <previous tag>..HEAD` and the issues
   the commits reference.
3. Group user-visible changes by area and give each its issue number. Leave
   out test-only and plan-only commits unless they change how the project is
   operated.
4. List the operator steps the upgrade needs (configuration changes, new
   runner capabilities, the release class from
   [High-risk change release](../operations/high-risk-change-release.md)).
   If `runner/deploy/kaoiro-runner.service` changed in the range, list
   re-rendering the unit on existing hosts with
   [4.6.4](../operations/runner-update-and-rollback.md#464-re-render-the-unit-by-hand)
   as a step: the runner update does not rewrite an installed unit.
5. Add a line to the index below, newest first.
6. Land the note on develop, then plan the tag again on that commit and create
   it there. The note names the tag and the previous release; it does not
   record its own commit SHA, which is only known after the note is committed.
   Read the commit from the tag. Check that `plan` found the note and validated
   its links before creating the tag.

Use inline Markdown links or reference definitions for repository files and
headings. Write paths relative to the note, with an optional `#heading`.
GitHub publication rewrites these destinations at the tag and preserves
absolute HTTP(S) URLs. Use absolute URLs for images and links to PNG, JPG,
JPEG, GIF, SVG, or WebP files. Keep link markup out of HTML and omit the
literal `](` sequence inside code examples.

What is only known after the release (the deployment date and times, results
on the operator's hosts) stays in the production run record outside the
repository. Known issues found after the release are added to the note on
develop later; the tagged copy keeps the note as released.

The repository is public. Do not write host names, deployment layout,
per-host results or other details of an operator's environment; keep
production run records outside the repository.

## Releases

| Release | Date | Previous | Highlights |
|---|---|---|---|
| [v2027.01.03.1](v2027.01.03.1.md) | 2027-01-03 | v2027.01.02.1 | Codex questions and operator instructions no longer get lost, an idle Grok Build agent stays running after an interrupt, agents can read the open matter of their room, and kaoiro://agents shows less at first. |
| [v2027.01.02.1](v2027.01.02.1.md) | 2027-01-02 | v2026.12.31.1 | The bundled web client opens by default, with new notification choices and earlier-session fixes. |
| [v2026.12.31.2](v2026.12.31.2.md) | 2026-12-31 | v2026.12.31.1 | No change for regular installations. Published to build a standalone trial candidate, whose setup shows who the terms of a Claude Console account and of an OpenAI, xAI or Meta API key are for. |
| [v2026.12.31.1](v2026.12.31.1.md) | 2026-12-31 | v2026.12.30.1 | Assignment and stage tables in state sheets, easier-to-read sheets, connections that survive invalid Unicode text, Mint 1.12.2 and working document links in new release notes. |
| [v2026.12.30.2](v2026.12.30.2.md) | 2026-12-30 | v2026.12.30.1 | No change for regular installations. Published to build a standalone trial candidate, whose setup shows the providers' conditions before Muse Code's Contributor mode and a Gemini API key. |
| [v2026.12.30.1](v2026.12.30.1.md) | 2026-12-30 | v2026.12.29.1 | Codex 0.180.0 (native change), Claude Code 2.1.358, permission answers bound to the request shown, AI agent labels, milestone guidance in the footer and reasons when Grok is refused. |
| [v2026.12.29.1](v2026.12.29.1.md) | 2026-12-29 | v2026.12.28.1 | Question exchanges, state sheets, room representatives, read-only panels, session tool approvals and fixes for startup choices and ending work. |
| [v2026.12.28.1](v2026.12.28.1.md) | 2026-12-28 | v2026.12.27.1 | Questions an agent can leave for you, a device approval page, Web Push for other web clients and fixes for permissions and models after a restore. |
| [v2026.12.27.1](v2026.12.27.1.md) | 2026-12-27 | v2026.12.26.1 | Room matters, connected clients, trusted web origins, a cutoff for device tokens and a fix for missing peer messages after restore. |
| [v2026.12.26.1](v2026.12.26.1.md) | 2026-12-26 | v2026.12.22.1 | Thirty-day browser logins, Muse trusts its start folder by default, open conversations shown to every role, a list of running work, background notifications and many fixes. |
| [v2026.12.22.1](v2026.12.22.1.md) | 2026-12-22 | v2026.12.18.1 | Claude Code on Opus and Sonnet 5.6 by default, Grok follows models without effort levels and answers requests for kaoiro's own tools on 2.0.21, Muse hands a reply to the waiting call, Claude Code keeps late-approved sends, lost-notice warnings reach the waiting agent and the standalone trial offers five engines. |
| [v2026.12.18.1](v2026.12.18.1.md) | 2026-12-18 | v2026.12.17.1 | Fewer connection notices after restore, Codex analytics and sub-agent settings, Grok compatibility variables and interruption notices, Claude Code permission descriptions and a standalone trial guide. |
| [v2026.12.17.1](v2026.12.17.1.md) | 2026-12-17 | v2026.12.16.2 | Codex goals disabled, Codex sub-agent setting fixed, optional Gemini API key for Antigravity and third-party notices. |
| [v2026.12.16.2](v2026.12.16.2.md) | 2026-12-16 | v2026.12.16.1 | Action needed lists pending requests and peer markers. Sending an instruction preserves markers. Operators can clear one marker. |
| [v2026.12.16.1](v2026.12.16.1.md) | 2026-12-16 | v2026.12.15.2 | Server security updates, per-agent alerts, execution and restore paths, delivery decisions and peer selection. |
| [v2026.12.15.2](v2026.12.15.2.md) | 2026-12-15 | v2026.12.15.1 | Fewer disconnect notices after mutual work completion and a dashboard restart action for one agent. |
| [v2026.12.15.1](v2026.12.15.1.md) | 2026-12-15 | v2026.12.13.1 | Codex 0.177.4 (native change), Claude Code 2.1.347, a manual runner unit update for OOM kills, input-bound Antigravity replies, peer return notices and optional room controls. |
| [v2026.12.13.1](v2026.12.13.1.md) | 2026-12-13 | v2026.12.11.1 | Codex CLI and SDK 0.177.3 with GPT-6.3-Astra, a Codex native change that migrates the Codex home forward only; the Codex launch catalog comes from the account's `model/list`; agents list and close their own conversations and take held input into the current turn; the runner waits for its wrappers when it stops; Claude per-model weekly meters in the dashboard. |
| [v2026.12.11.1](v2026.12.11.1.md) | 2026-12-11 | v2026.12.09.2 | Codex, Grok and OpenCode peers show their running direct child subagents in the task ring; Phoenix 1.8.18 security update; the server deploy CLI no longer reads v1 environment observations saved by older deploy tools. |
| [v2026.12.09.2](v2026.12.09.2.md) | 2026-12-10 | v2026.12.09.1 | The runner and the wrappers take behaviour settings only from `runner.config.json` or a launch file and ignore the 18 retired variables, including `KAOIRO_RUNNER_SERVER_URL`; the server refuses a wrapper join without delivery negotiation; the dashboard merges history per pane as sent. |
| [v2026.12.09.1](v2026.12.09.1.md) | 2026-12-09 | v2026.12.08.2 | Antigravity peers on personal sign-in show their usage and reset times from `agy usage --json`; compatibility paths only older components used are retired, so a runner registering the capability `claude` and a spawn without `display_name` are refused; Codex and Muse share one history-replay controller. |
| [v2026.12.08.2](v2026.12.08.2.md) | 2026-12-08 | v2026.12.08.1 | In the Antigravity cells that ask, kaoiro's tools are allowed without a dialog in both forms agy uses when the ask's own line shows the input to run equals the input shown; asks without that evidence follow the cell and mismatches are marked; a server named kaoiro in agy's own MCP settings refuses the start. |
| [v2026.12.08.1](v2026.12.08.1.md) | 2026-12-08 | v2026.12.07.1 | Antigravity decides tool calls with agy's own permission controls and kaoiro relays agy's permission asks, so kaoiro's tools work again on agy 1.5.26; the PreToolUse gate, call verification and operator-guard delegation are removed; CI runs twelve required jobs. |
| [v2026.12.07.1](v2026.12.07.1.md) | 2026-12-07 | v2026.12.06.1 | kaoiro runs the operator's Antigravity PreToolUse guards from its own hook, and Antigravity refuses to start beside an unlisted PreToolUse hook; server notices and Grok's inbound messages are coalesced; the default footer is in English; CI splits the isolation check into three jobs. |
| [v2026.12.06.1](v2026.12.06.1.md) | 2026-12-07 | v2026.12.03.2 | A send accepted before its turn ended returns a receipt and a reply wait ends with its own call; wrappers check the server's status line capability; Antigravity `local` approval asks for six Git commands; the dashboard withholds Resend after a failed turn that sent messages; an opt-in OpenCode external engine. |
| [v2026.12.03.2](v2026.12.03.2.md) | 2026-12-04 | v2026.12.03.1 | Room cleanup keeps working after an agent is deleted; Codex peers report account rate limits before the first turn on fresh and resumed starts. |
| [v2026.12.03.1](v2026.12.03.1.md) | 2026-12-03 | v2026.12.02.1 | Antigravity question dialogs, model and permission controls, and session reset with model and permission retention; the default footer prompts peers to raise action-needed markers; Claude Code accepts attachment-only instructions. |
| [v2026.12.02.1](v2026.12.02.1.md) | 2026-12-02 | v2026.12.01.1 | Peers can raise action-needed markers for the operator; Antigravity peers keep their confirmed launch permissions across restore; the gate denies the native swarm tool; Muse reports its weekly allowance; new persona ruri. |
| [v2026.12.01.1](v2026.12.01.1.md) | 2026-12-01 | v2026.11.30.1 | Opt-in Antigravity personal sign-in; the gate denies run_command requests that ask to bypass the workspace sandbox. |
| [v2026.11.30.1](v2026.11.30.1.md) | 2026-11-30 | v2026.11.28.1 | Muse launch model and effort, launch-time persona, attachments, session reset and history on resume; Claude Code sends from time-limit Bash and attachment turns; Codex peer session resets no longer block on a raw-only permission difference; turn-failure notices stop bouncing. |
| [v2026.11.28.1](v2026.11.28.1.md) | 2026-11-28 | v2026.11.26.1 | Runner configuration applies at startup only, the per-agent checklist view is removed, and Phoenix and Plug security updates. |
| [v2026.11.26.1](v2026.11.26.1.md) | 2026-11-26 | v2026.11.25.1 | Experimental Muse engine and collapsible rooms in the agent grid. |
| [v2026.11.25.1](v2026.11.25.1.md) | 2026-11-25 | v2026.11.23.1 | Removed the Codex work query and backend switching tools, the launch dialog build warning, rally and stall monitoring, per-principal work limits, and the runner's Codex state backup and restore. |
| [v2026.11.23.1](v2026.11.23.1.md) | 2026-11-23 | v2026.11.21.1 | Antigravity requires a declared Google Cloud authentication and runs over ACP with one `agy` process per prompt, without a rate limit gauge; Grok and Antigravity share the ACP client and the HTTP tool host. |
| [v2026.11.21.1](v2026.11.21.1.md) | 2026-11-21 | v2026.11.16.1 (server/dashboard) and v2026.11.20.1 (runner/wrappers) | Published runner archives, host-scoped engine declarations and controls, and optional local external engines. |
| [v2026.11.20.1](v2026.11.20.1.md) | 2026-11-20 | v2026.11.19.2 | Bundled runner and wrappers; Claude Code fail-stop recovery; explicit Codex authentication mode; Antigravity catalog refresh guidance. |
| [v2026.11.19.2](v2026.11.19.2.md) | 2026-11-19 | v2026.11.19.1 | Shared engine acquisition and executable selection; bridge and hook subcommands; Claude Agent SDK 0.3.327; Codex 0.170.0 with GPT-6.2 and state-aware update and rollback. |
| [v2026.11.19.1](v2026.11.19.1.md) | 2026-11-19 | v2026.11.18.1 | One kaoiro entry for the runner and all wrappers; prompts and resume targets in launch files; wrapper hot reload retired. |
| [v2026.11.18.1](v2026.11.18.1.md) | 2026-11-18 | v2026.11.16.1 | The runner removes its own server credential from its environment right after reading it, so no wrapper, engine probe, engine or agent tool inherits it. |
| [v2026.11.16.1](v2026.11.16.1.md) | 2026-11-17 | v2026.11.15.1 | The dashboard formats Markdown bodies in a Web Worker and judges tail follow by scroll position, Grok peers accept attachments, a Claude Code resume note after compaction gets a 30-second idle floor, a director's yield waits for a running MCP call, and the runner reconnects after a channel error followed by close 1000. |
| [v2026.11.15.1](v2026.11.15.1.md) | 2026-11-15 | v2026.11.14.2 | Grok peers gain work tools, session reset, ownership of the turns Grok starts on its own and background-task kill on interrupt; a stopping wrapper releases pending reply waits on every engine. |
| [v2026.11.14.2](v2026.11.14.2.md) | 2026-11-14 | v2026.11.14.1 | Browser caching, composer send feedback, supervised Claude probes, Codex reply guidance, and pinned rollback archives. |
| [v2026.11.14.1](v2026.11.14.1.md) | 2026-11-14 | v2026.11.10.3 | Room cleanup, collapsible room groups in the detail strip, browser-local room ordering, and dashboard layout fixes. |
| [v2026.11.10.3](v2026.11.10.3.md) | 2026-11-11 | v2026.11.10.2 | The operator picks a new agent's room at launch, a director's peer session reset stays within its room, and the dashboard pins the gauges and status line, splits agent details into engine and kaoiro tabs and groups the settings drawer into tabs. |
| [v2026.11.10.2](v2026.11.10.2.md) | 2026-11-10 | v2026.11.10.1 | Rooms: agents message only within their room and the operator manages rooms on the dashboard (new server store), and a long background-command label keeps the Claude Code continuation proof. |
| [v2026.11.10.1](v2026.11.10.1.md) | 2026-11-10 | v2026.11.08.1 | Claude Code peers on Agent SDK 0.3.321 (Claude Code 2.1.321) with the alias `fable` on Claude Fable 5.2, the dashboard in Japanese or English, and a known regression on long background-command labels. |
| [v2026.11.08.1](v2026.11.08.1.md) | 2026-11-08 | v2026.11.07.1 | Claude Code peers on Agent SDK 0.3.319 (Claude Code 2.1.319), an omitted `done` follows `kind=done`, a directory store failure answers `directory_unavailable` instead of dropping the wrapper channel, and exec-era Codex helpers are removed. |
| [v2026.11.07.1](v2026.11.07.1.md) | 2026-11-07 | v2026.11.06.2 | The Codex exec backend is retired, wrappers recover through launch-owned checkpoints, retired delivery inputs are removed, and dashboard notifications reach Android. |
| [v2026.11.06.2](v2026.11.06.2.md) | 2026-11-06 | v2026.11.06.1 | An Antigravity input written after agy exits on its own is delivered on one new epoch, and an unconfirmed write is reported as `receipt_unknown`. |
| [v2026.11.06.1](v2026.11.06.1.md) | 2026-11-06 | v2026.11.05.1 | Codex launches default to app-server, the Claude delivery opt-in is retired, compaction no longer fail-stops a busy Claude peer, a deadline on the permission-sync wait |
| [v2026.11.05.1](v2026.11.05.1.md) | 2026-11-05 | v2026.11.04.1 | Work items reduced to five operations, release canary and Codex recovery table retired |
| [v2026.11.04.1](v2026.11.04.1.md) | 2026-11-04 | v2026.11.01.1 | Dashboard controls follow the design by default; no server, runner or wrapper product change |
| [v2026.11.01.1](v2026.11.01.1.md) | 2026-11-01 | v2026.10.28.2 | OAuth device authorization grant for native clients, environment-consistency checks in the server deploy CLI, read-only observation of runner Codex work, live grid order and grid card faces in the dashboard |
| [v2026.10.28.2](v2026.10.28.2.md) | 2026-10-28 | v2026.10.28.1 | New persona anzu, readable status-line links in the dashboard, a Service column in the Codex state recovery table of the runner runbook |
| [v2026.10.28.1](v2026.10.28.1.md) | 2026-10-28 | v2026.10.26.1 | Codex CLI and SDK 0.164.0 with GPT-6.1 Terra, Codex state classification that recognizes external daemon home entries, preparation tool for the Codex backend default change, pending dialogs kept across later envelopes, delivery binding that survives a ledger restart (v2026.10.27.1 was tagged but never deployed) |
| [v2026.10.26.1](v2026.10.26.1.md) | 2026-10-26 | v2026.10.25.1 | Configurable work-item admission limits with operator controls, Bandit 1.14.0 |
| [v2026.10.25.1](v2026.10.25.1.md) | 2026-10-25 | v2026.10.24.1 | Minimized native Codex state, Codex recovery hints from one table, retired landing tags and release publication, Bandit 1.13.1 and xmldom 0.9.12 |
| [v2026.10.24.1](v2026.10.24.1.md) | 2026-10-24 | v2026.10.22.11 | First schema-2 release tag, Antigravity weekly rate limit and result size, surrogate-safe text cuts, directory names in the remaining dashboard places |
| [v2026.10.22.11](v2026.10.22.11.md) | 2026-10-23 | v2026.10.21.1 | Deploy CLI binds the Compose override to its transactions, build identity reads schema-2 release tags |
| [v2026.10.21.1](v2026.10.21.1.md) | 2026-10-22 | v2026.10.20.5 | Claude Code peers on Agent SDK 0.3.306 (Claude Code 2.1.306) |
| [v2026.10.20.5](v2026.10.20.5.md) | 2026-10-20 | v2026.10.18.1 | Sends from turns started by Monitor notifications, Codex operator steer by delivery policy, a recovery command for every server deploy phase |
| [v2026.10.18.1](v2026.10.18.1.md) | 2026-10-18 | v2026.10.17.1 | Directors reset the session of their assigned peer, operator session lifecycle history in the agent detail view, follow-up sends after an inline-recovery reply |
| [v2026.10.17.1](v2026.10.17.1.md) | 2026-10-17 | v2026.10.15.22 | Claude Code peers own native continuations by default, replies from subagent hand-backs and Monitor or background-task notifications |
| [v2026.10.15.22](v2026.10.15.22.md) | 2026-10-16 | v2026.10.15.17 | Grok peers resumed from a full-access history run again, `whoami` reports the agent's display name |
| [v2026.10.15.17](v2026.10.15.17.md) | 2026-10-16 | v2026.10.15.9 | HTTP/2 off pending a Bandit fix, display names and persona faces in the timeline, personas shirogane and moegi, `list_agents` names that follow renames |
| [v2026.10.15.9](v2026.10.15.9.md) | 2026-10-15 | v2026.10.15.4 | `KAOIRO_AGENT` marker for managed engines, Codex session reset without a dialog under autonomous approval, Antigravity startup and Grok weekly rate limits |
| [v2026.10.15.4](v2026.10.15.4.md) | 2026-10-15 | v2026.10.14.13 | Grok Build work units 3 and 4: cold resume, session discovery, history replay, launch catalog, live model and effort switching, context usage |
| [v2026.10.14.13](v2026.10.14.13.md) | 2026-10-14 | v2026.10.10.2 | Grok Build engine (work units 1 and 2), authenticated HTTP MCP for Grok, permission gate stop in the dashboard |
