---
title: Runner control and launch
description: The runner:<host_id> control channel (register/spawn/stop/restart/session enumeration/session reset) and the client-facing launch-control routes that feed it.
status: accepted
last_updated: 2027-01-01
related: [protocol, architecture]
---

# Runner control and launch

### Runner control messages (v0 settled, [#66](https://github.com/sakuraiyuta/kaoiro/issues/66))

The runner resident on each host ([ADR-0023](../../adr/0023-host-runner-architecture.md))
connects to the server on the dedicated `runner:<host_id>` topic, separate from the direct
`wrapper:<agent_id>` data path. It registers the host, reports liveness, and controls the
wrapper lifecycle (spawn / stop / restart / session enumeration / session reset), including resume. Messages
use the existing **Channels event** mechanism; no envelope `type` is added.

| Direction | Event | Payload |
|---|---|---|
| runner → server | `register` | `{ host_id, cwd_allowlist, allowed_personas? \| blocked_personas? \| personas?, capabilities?, engines?, build_revision?, build_dirty?, build_version?, build_channel?, build_branch?, antigravity_cli_version? }`. Sent after each successful channel join and on register updates to declare the cwd allowlist and persona trust mode. Exactly one of `allowed_personas`, `blocked_personas`, or none (accept-all) may be set; multiple values are invalid ([ADR-0031](../../adr/0031-runner-persona-trust-mode.md)). Legacy `personas` is deprecated and interpreted as an ID allowlist; `name`/`sprite_set` are ignored because server SoT owns them ([ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md)). `engines` carries per-engine launch catalogs for the LaunchDialog cascade ([ADR-0032](../../adr/0032-codex-adapter.md) F4bc). Bundled capabilities are `claude-code`, `codex`, `antigravity`, and `grok`; a register whose `capabilities` include the pre-rename value `claude` is rejected with `invalid_capabilities` and registers no host, while the runner itself renames a configured `claude` to `claude-code` before sending ([ADR-0032](../../adr/0032-codex-adapter.md) F4a, [ADR-0057](../../adr/0057-antigravity-adapter.md) F1). Each `capabilities` item and `engines[].id` is at most 64 UTF-8 bytes; each `engines[].models[].value` and `engines[].models[].display_name` is at most 256 UTF-8 bytes. `antigravity_cli_version` carries the current `agy --version` output when Antigravity is enabled and the probe returns a valid value: non-empty, single-line UTF-8 text of at most 256 bytes with no ASCII control characters. Invalid values are dropped while the rest of a valid register is accepted. The key is optional for older runners and compatible with protocol version `0`. `build_revision`/`build_dirty` identify the git artifact and `build_version`/`build_channel` identify its CalVer project version and channel (issue #288, [ADR-0056](../../adr/0056-project-calver-build-version.md)); each pair may be omitted for pre-feature compatibility, but a pair must be complete and values must be in-domain. `build_version` is `"unknown"`, `"untagged"`, legacy `YYYY.M.PATCH`, or calendar-valid `YYYY.MM.DD.N` (zero-padded month/day, positive N up to 999999). When the version/channel pair is present with `channel: "release"`, the revision/dirty pair is also required, and it must be a known 40-hex revision with `dirty: false`; the version must be a known CalVer value. Any incomplete, out-of-domain, or contradictory release identity is rejected (`incomplete_build_info`, a field-specific `invalid_build_*`, or `invalid_build_info`). |
| runner → server | `heartbeat` | `{ host_id }`. Liveness notification. |
| runner → server | `sessions` | `{ version, host_id, cwd, sessions: [{ session_id, summary?, mtime? }], engine?, truncated? }`. [Resume candidates](#session-enumeration), **operator-only** (T2, [ADR-0014](../../adr/0014-session-resume-and-restore.md)). Echoes the requested engine so dashboards discard stale results ([ADR-0032](../../adr/0032-codex-adapter.md) F8). |
| runner → server | `spawn_result` | `{ host_id, agent_id, ok, reason?, request_id? }`. Failure reasons are `already_running` / `cwd_not_found` / `session_not_found` (T3 validation under cwd failed, [#101](https://github.com/sakuraiyuta/kaoiro/issues/101)) / `permission_ceiling_conflict` (an Antigravity spawn declared an `antigravity.max_*` ceiling narrower than its own launch value, [ADR-0057](../../adr/0057-antigravity-adapter.md) F4c Stage B0, [#359](https://github.com/sakuraiyuta/kaoiro/issues/359), rejected fail-closed) / `engine_auth_invalid` (unsupported declaration) or `engine_auth_unsupported` (Antigravity authentication declaration or markers refused) / `error`. Echo `request_id` from `spawn`/`switch_session`; the server applies it only when matching the stored transition (phase-27 / [#150](https://github.com/sakuraiyuta/kaoiro/issues/150)). Old runners omit it and the server silently drops correlation. |
| server → runner | `spawn` | `{ agent_id, persona, display_name, cwd, server_url?, token?, initial_prompt?, resume_session_id?, resume_snapshot?, apply_resume_snapshot?, engine?, model?, effort?, permission_mode?, sandbox?, network_access?, approval?, request_id? }`. **Operator-only**. `display_name` is the server-resolved initial display name (the operator's spawn custom name, else `persona.name`'s value at that moment; [ADR-0050](../../adr/0050-principal-model-and-graded-access-control.md) D1, [#219](https://github.com/sakuraiyuta/kaoiro/issues/219) D19/D20). It is required: the runner refuses a spawn without a string `display_name` with `spawn_result` `error` and starts nothing ([#1483](https://github.com/sakuraiyuta/kaoiro/issues/1483)). The runner supplies `server_url` from its config when omitted; `initial_prompt` is the wrapper's first turn. `model`/`effort` are LaunchDialog values ([ADR-0032](../../adr/0032-codex-adapter.md) F4bc). A valid Claude `permission_mode` is persisted after server launch preparation and before broadcast, so the explicit spawn choice wins; Codex/Antigravity `sandbox`/`network_access` are fixed launch permissions, and Antigravity's `approval` is likewise launch-fixed; for a fresh spawn without a resume snapshot, an omitted `approval` key reaches the runner as omitted and resolves to the runner/wrapper launch default `on-request` ([ADR-0033](../../adr/0033-permission-model-dual-axis.md), [ADR-0033](../../adr/0033-permission-model-dual-axis.md) F3, [ADR-0057](../../adr/0057-antigravity-adapter.md) F4c). `request_id` is the server session-transition correlation echoed as wrapper `transition_id`; `resume_session_id` selects resume. `agent_id` and `token` are server-issued, not client input ([ADR-0024](../../adr/0024-agent-instance-identity-and-spawn-auth.md) D3/D4). `engine` selects the registered engine and is checked against registered capabilities ([ADR-0032](../../adr/0032-codex-adapter.md) F1, [ADR-0057](../../adr/0057-antigravity-adapter.md) F1). `apply_resume_snapshot?: true` requests fresh-restore without a resume ID (phase-25, [ADR-0030](../../adr/0030-agent-directory-and-explicit-restore.md) D8 / [ADR-0014](../../adr/0014-session-resume-and-restore.md) F1). |
| server → runner | `stop` | `{ agent_id }`. **Operator-only**. Validate the client host binding before intent mutation; cancel any planned intent and deliver terminal `disconnected` to tracked peers before relay (issue #256). |
| server → runner | `restart` | `{ agent_id, request_id? }`. **Operator-only**. Validate host binding first. New servers assign a non-empty request ID for planned live-agent restarts; new runners map it to wrapper `transition_id` after relaunch, while omission preserves old behavior (issue #256). |
| server → runner | `enumerate_sessions` | `{ agent_id?, cwd, engine? }`. **Operator-only**. The server strips `host_id` and resolves the [engine and directory](#session-enumeration) before requesting resume candidates. The runner defaults to `claude-code` ([ADR-0032](../../adr/0032-codex-adapter.md) F8). |
| server → runner | `switch_session` | `{ agent_id, resume_session_id, request_id?, resume_snapshot? }`. **Operator-only**. Replaces the resume target of a live agent without changing agent_id/cwd. Runner checks T3 and F4, restarts the wrapper, and checks F4 again right before the new one starts; failures use `spawn_result`, with `error` while a session reset waits ([ADR-0014](../../adr/0014-session-resume-and-restore.md)). `request_id` distinguishes the new connection; `resume_snapshot` carries the server's current SessionPointers snapshot (phase-15 D8). |
| server → runner | `reset_session` | `{ version, agent_id, mode, request_id, previous_session_id?, resume_snapshot? }`. **Operator-only** (relayed from client `session_reset` or the agent-self `session_reset_request`). Same-agent fresh relaunch of the wrapper without `resume_session_id`, re-applying `resume_snapshot`; on spawn failure the runner rolls back to `previous_session_id`. Field meaning and ordering: the `reset_session` row in [Channels](channels.md#directional-message-types-v0-settled) ([ADR-0036](../../adr/0036-session-lifecycle-commands.md) F7). |
| runner → server | `session_reset_result` | `{ version, host_id, agent_id, mode, request_id, ok, reason?, ceiling_conflict?, to_session_id?: string \| null }`. Outcome of a `reset_session`; `ok: true` means the fresh spawn succeeded and the server keeps the reset pending until the fresh wrapper joins, `ok: false` carries a closed-vocabulary `reason`. The server rejects a structurally malformed result instead of forwarding it. Field meaning: the `session_reset_result` row in [Channels](channels.md#directional-message-types-v0-settled). |
| server → runner | `refresh_engine_catalog` | `{ engine, request_id, force? }`. **Operator-only** request to re-probe the LaunchDialog engine catalog ([ADR-0039](../../adr/0039-engine-catalog-live-probe.md) Option E). It is keyed by `(host, engine)`, not agent; `force` bypasses TTL. Claude and Codex probe live ([ADR-0083](../../adr/0083-codex-live-model-catalog.md)). Codex probes only under `codex.auth_mode: "chatgpt"`; under other auth modes the runner answers `ok: true` with the curated catalog's size and spawns nothing. |
| runner → server | `catalog_result` | `{ host_id, engine, request_id, ok, reason?, models_count? }`. Completion report for `refresh_engine_catalog`, forwarded to operators. Failure reasons are `auth_failed` / `spawn_failed` / `cli_error` / `invalid_output` / `timeout` / `unsupported_engine` / `upstream_unavailable` (Codex only: `model/list` answered with the catalog bundled in the binary, [ADR-0083](../../adr/0083-codex-live-model-catalog.md)); `models_count` is only a toast signal and the catalog arrives in the runner's normal `hosts` broadcast ([ADR-0039](../../adr/0039-engine-catalog-live-probe.md)). |

Antigravity Restore, disconnected resume, live switch and operator, self or
peer reset use the same agent's snapshot, including a fresh restore with no
session ID. Only Restore and disconnected resume use launch permissions
when the saved axes are incomplete. The server omits `resume_snapshot` on
live switch and reset if only the private launch entry remains, preserving
the running model on switch. Reset still requires confirmation. Standalone
keeps its fixed permissions. The raw network toggle sets the launch value
and ceiling. Live replacements check both raw and effective access before
stopping the current child. Update the server before the runner. If only the
server is rolled back, its full/effective=true snapshot makes a new runner
with raw ceiling false reject live switch, reset new and reset clear. Cold
restore of that unmarked full/true pointer still uses raw ceiling true, the
same as the baseline pairing. Restore
the updated server first, or roll the runner back to the matching server
version. See [permission synchronization](permission-sync-audit.md).

### Launch values kept for a restore

Before broadcasting `spawn`, the server records what the operator picked and
reads it back ([issue #2047](https://github.com/sakuraiyuta/kaoiro/issues/2047)). If the record cannot be confirmed, the launch fails
with `persistence_failed`, its identity and room are removed and nothing
reaches the runner. This now covers Claude Code as well.

| Engine | Recorded at launch |
|---|---|
| Claude Code | model, effort, and the permission mode when either is picked |
| Codex | model, effort, sandbox and network in effect |
| Grok | model, effort, sandbox and the requested network |
| Antigravity | model (the effort is part of its name), and the permissions above |
| Muse | model |
| External | model and effort |

A model or effort that was not picked is not recorded, so the engine default
applies. Permissions left out are recorded with their launch defaults. A report
replaces the recorded model and effort. Muse reports no saved model, so its
restore always uses the launch model. Antigravity uses the launch model until
one is confirmed; a live switch sends it once the permissions are confirmed,
and before that sends nothing, so the running model stays. The standalone trial
records no Grok permissions and nothing for Antigravity.

Grok reports the network access in effect, so the server keeps the requested
value apart and sends it on restore, resume, switch and reset. A report cannot
change that value or the engine of such a record ([issue #2045](https://github.com/sakuraiyuta/kaoiro/issues/2045)).

### Codex restore permission fallback

For a Codex `restore` or disconnected `resume_session`, the server builds the
runner `spawn` payload from SessionPointers. If its snapshot has no usable
`sandbox`, the server adds `sandbox: "read-only"` and
`network_access: false`, preserves other selected snapshot fields, and emits a
warning. Valid saved sandbox values pass through unchanged. Fresh Codex launch
also seeds the pointer with effective launch axes before its `spawn`
broadcast, so a restore before the first wrapper report has those values.

The fallback applies only in the shared server restore-payload builder. A
LaunchDialog resume keeps its explicit launch sandbox, and `switch_session` /
`reset_session` retain their existing snapshot behavior. See
[ADR-0014](../../adr/0014-session-resume-and-restore.md) and
[issue #1716](https://github.com/sakuraiyuta/kaoiro/issues/1716).

### External engine declarations

A runner can add an `operations` object to a catalog row for a host-local
engine. Its ID must match `[a-z][a-z0-9-]{0,63}` in full. Bundled IDs and
the alias `claude` are reserved. Any row carrying operations must have a
unique ID within the catalog. Rows without operations retain their previous
metadata meaning. An invalid registration leaves the previous one in effect.

Version 1 accepts optional boolean `spawn`, `resume`, `enumerate_sessions`,
and `refresh_engine_catalog` flags. Missing flags grant no operation. An
unknown positive integer version is retained as metadata. Version 1 model
values must be nonempty and unique. An optional `effort_levels` must be a
nonempty list of nonempty strings. Malformed declarations return
`invalid_engines`. External boolean `in_flight_defaults` require both the
capability and a v1 spawn declaration in the same registration.

An external operation requires a matching capability and flag on the addressed
host. A missing host returns `unknown_host`, a missing capability or operation
returns `engine_not_supported`. Resuming an existing session, including a live
switch, requires both spawn and resume on its original host. Detail enumeration
uses the saved host and engine. Refresh requires only its own operation.
A supplied model must occur in the row and effort must belong to that model.
External launches accept the usual delivery policy and reject permission axes.
The server saves the launch identity before notifying the runner and retains it
across reconnects. External permission synchronization has empty control and
next values. Only model and effort settings and their sources can be replayed.

The dashboard offers external launch and history actions from the current
host declaration. Removing a selected engine or model requires a new choice.
The detail picker uses the launch directory reported in the session list and
shows it alongside the candidates. This operator broadcast has no request or
agent ID, so simultaneous requests from other tabs are indistinguishable
when the host and engine match. A disconnected agent's detail restore
requires both spawn and resume. Grid and bulk restore still ask the server,
which can perform a fresh restore with spawn alone when no session is stored.

### Wrapper-exit session recovery

The direct dist launcher gives each child a private version-1 recovery
checkpoint. It collects the final record and raw wrapper exit status before
cleanup. The server's session pointer is not the recovery authority, because
its last update may still be in transit when the wrapper exits
([issue #524](https://github.com/sakuraiyuta/kaoiro/issues/524)).

| Checkpoint | Unexpected-exit selection |
| --- | --- |
| `initial` | Retry the same launch target/kind, or fresh if none |
| `unbound {candidate_id}` | Attempt that candidate before fresh, including a crash in its first turn |
| `unbound` without candidate | Preserve a strict expected target; a candidate-marked launch that explicitly cleared its candidate falls back fresh |
| `live {session_id}` | Resume that confirmed id strictly |
| `blocked`, unreadable or invalid | Leave down with a diagnostic |

An observed new native id is immediately a candidate. A successful native
terminal or successful matching attach confirms live. A candidate launch's
classified attach refusal or native id substitution clears the candidate,
closes that epoch and permits fresh fallback. Confirmed live and explicit
resume never silently fall back fresh. New/clear reset and explicit session
switch own their selected fresh/target intent; reset rollback is strict.
A checkpoint write failure exits the wrapper with code 79, which outranks a
readable stale record. The original prompt and interrupted/queued instructions
are never replayed. All automatic attempts/fallbacks share the existing five
relaunches per 60-second window. A quiet interval can reset that window.

Plain restart reads before kill and leaves the child running if recovery is
already prohibited/unreadable. A refusal discovered after kill removes the
entry and returns a matching request-id failure to close planned downtime.
Use restore, including offline `resume_session` to select another session;
offline reset/direct runner switch needs an existing entry and is unavailable.

| Engine | Native recovery boundary |
| --- | --- |
| Claude | Native init/observed id records candidate; matching requested init or successful terminal confirms live. Candidate launch refusal is raw error result `is_error=true`, subtype `error_during_execution`, before any `system/init` in that query. Another pre-init failure of the same shape also falls back fresh; normalized error subtype and message text are not classifiers. |
| Codex app-server | `startThread` records candidate; successful `resumeThread` checks identity/confirms live in shared runtime open, including startup history. RPC resume refusal selects candidate fallback or strict block. Successful native terminal confirms a fresh candidate. |
| Grok | `newSession` records candidate before MCP readiness. Resume/load response success confirms attachment; those responses contain no id to compare. Only startup resume refusal classifies candidate fallback/strict block; same-wrapper lane load refusal preserves `restart_failed` retry and its checkpoint. |
| Antigravity | Each input starts an ACP process. The first fresh input creates a session; later inputs resume it. A different echoed ID fails the start. The host records the attached session and confirms it after a successful input. See [Antigravity session recovery](../engines/antigravity-events.md#session--conversation-resume-and-enumeration). |
| Muse | `session/new` records the returned ID as a candidate. A successful prompt or resume confirms it live; a resume failure preserves the target for retry. The wrapper supplies the persona at each process start, including cold resume. New sessions leave the legacy persona-delivery flag false for rollback. See [Muse recovery](../engines/muse-acp.md#session-recovery). |

Watchdog and contradictory session/native binding prohibit automatic recovery;
recoverable wrapper-local attribution failures retain the latest candidate/live
record for a new host. Rate/API/context-overflow turn results alone do not block.
A new engine-originated id is a candidate without stopping otherwise permitted
work. If live S rebinds to candidate T and T refuses, fallback is fresh rather
than an implicit rollback to S.

Candidate refusal does not prove absent/corrupt context. Fallback can lose
unpersisted/rejected context; matching resume preserves only what the engine
stored. Native effects preceding an observed mismatch cannot be undone. A crash
before block rename or fatal-status delivery can still retry from the old
record. Fatal teardown bounds wrapper exit to ten seconds (disconnect flush
one second); an unresponsive native child can outlive it. Operator recovery
must check for remaining owned work. Guarantees exclude `tsx watch`, host
power loss and restoration after runner restart; the last belongs to
[issue #530](https://github.com/sakuraiyuta/kaoiro/issues/530).

The runner reconnects after every socket close it did not start, whatever the
close code. It uses the same [shared transport](../../architecture/system-overview.md#reconnecting-to-the-server)
and retry schedule as the wrappers, and registers its latest payload after each
successful channel join. It does not reconnect after its own `close()`, and
does not join again after a wire `phx_close`.

This also covers a paused runner that receives a channel error and close 1000
after a server VM restart. It does not clear the old VM's Registry refusal,
replay missed lifecycle broadcasts, or establish a successful observation.
The manual VM recovery procedure and its registration/observation checks
still apply.

**Authentication**: The runner connects with per-host tokens (a server-configured
`host_id:token` list, extending ADR-0011's per-entity token principle). host_id is fixed in
configuration and is not server-assigned; this is separate from per-agent wrapper tokens
([ADR-0011](../../adr/0011-phase3-reliability-and-auth.md)).

**Version**: Runner messages also carry flat outer `version` (currently `"0"`)
([ADR-0015](../../adr/0015-protocol-version-stamping.md)); adding message types keeps the same
version for forward compatibility.

There are two `version` stamping authorities. Messages whose payload is **assembled** by
server or runner (`register` / `heartbeat` / `sessions` / `spawn` / `spawn_result` /
`switch_session` / `reset_session` / `session_reset_result` / `catalog_result`) are stamped
at assembly. In pass-through routes where the server strips only `host_id` from client
payload (`enumerate_sessions` / `refresh_engine_catalog` / `stop` / `restart`),
`relay_to_runner/4` warns about the client value and normalizes `version` to `"0"`.
Dashboard pushes also all carry `version` through the single `pushVersioned` funnel
(issue #208 onward). Runners warn on mismatch, including omission, and accept
best-effort (ADR-0015).

See "[Version inventory](versioning.md#version-inventory-issue-208)" for coverage.

**Safety** (spawn is effectively remote code execution): accepting spawn / resume /
resume_session / stop / restart is **operator-only**. Runner T3 verifies that the resume
session exists under the agent-bound cwd; `switch_session` rechecks the target in the same
immutable cwd. The cwd is restricted to the runner `cwd_allowlist` (#22, T1).

Antigravity session metadata comes from the runner user's
`~/.gemini/antigravity-cli/conversation_summaries.db` index. The runner opens it
read-only with a 100 ms lock timeout and fails closed (`[]` / `false`) when the
database is missing, locked, unreadable, unsupported, or has an unknown schema.
It matches decoded `file:` workspace URIs to the exact requested cwd. The picker
lists top-level conversations only (`nesting_depth = 0`), retains killed rows,
and returns at most 500 entries from the newest 10,000 candidate rows. A session
outside that candidate window may not appear. A mixed UTC-offset warning means
the candidate selection and display order may be incorrect until timestamp
ordering is remeasured. Schema and bounded source measurements are recorded in
[the Antigravity session-index evidence](../../evidence/antigravity/conversation-summaries-schema.md).

### Duplicate-start prevention

This uses two layers: existing server-owner fencing plus a
runner-local lock ([ADR-0014](../../adr/0014-session-resume-and-restore.md) F4). The runner
rejects a spawn race with `spawn_result.reason = already_running`. A wrapper join for an
`agent_id` that already has a live owner is also explicitly rejected, making accidental
double starts visible instead of silently applying last-write-wins ([ADR-0024](../../adr/0024-agent-instance-identity-and-spawn-auth.md) D5).

Right before each launch that resumes a session, and before a session switch stops the old
process, the runner compares the ID with every other agent that it runs. The ID is in use when
that agent's process was started with it, when that agent is about to relaunch on it, or when
its current [recovery checkpoint](#wrapper-exit-session-recovery) names it, even if the agent
was started fresh ([#2219](https://github.com/sakuraiyuta/kaoiro/issues/2219)).

An ID that comes from neither of the first two is known only from the checkpoint, so the lock
cannot see it while it is missing there: not recorded yet, reported by Claude Code only in an
error result, or a stale or unreadable record. The lock also cannot see a record that changes
after the check, an old process that a session reset could not signal, or a process that the
runner does not manage, including an engine process that outlives its wrapper.

### Operator restart of one agent

The dashboard sends `restart` from an agent's detail view, after a confirmation
([#176](https://github.com/sakuraiyuta/kaoiro/issues/176)). It cycles that
agent's wrapper, not the runner. Unlike a session reset it is accepted while the
agent is busy. The relaunch uses the runner's stored launch settings, so a model
or effort changed during the session can return to its earlier value.

The server reserves the planned downtime and broadcasts to the runner **before**
it replies:

| Result at the client | Meaning |
|---|---|
| `ok` | Relayed. Not proof of a restart: the agent going offline and coming back shows that |
| Error reason | Refused; nothing was relayed |
| No reply | Unknown. The request may have been relayed, so a client must not report a refusal or resend by itself |

A client must also not push while its channel is not joined: Phoenix buffers
the push and sends it after the rejoin.

The route does not recover every agent:

- When the runner is offline, or does not supervise the agent, nothing restarts
  although the reply is `ok`. Until the planned window ends, at most 60 seconds,
  the server refuses messages to the live agent: from peers with
  `peer_reconnecting`, from the operator with `agent_unavailable`.
- A wrapper that does not exit on SIGTERM stays up, because restart
  [does not escalate](launch-contract.md).
- When the runner refuses before it stops the wrapper (recovery prohibited or
  unreadable, or the launch refused), the running wrapper stays up.
- When recovery or the launch is refused after the old wrapper has exited, or
  starting the new one fails at once, the agent stays down. Use restore.

In the last two cases the runner reports `spawn_result` with `ok: false` and a
reason, which closes the planned window. See
[Wrapper-exit session recovery](#wrapper-exit-session-recovery) for when
recovery is refused.

### Recovering an offline agent whose process is still held

A wrapper can lose its connection and keep running. The runner still holds it,
so a restore answers `already_running`. The dashboard then offers Terminate in
place of Restore for that agent, on its offline tile and in its detail view,
and asks before it sends the ordinary `stop`
([#1880](https://github.com/sakuraiyuta/kaoiro/issues/1880)). The runner ends
the process and does not relaunch it; Restore then works.

While disconnected, ending takes about 10 seconds: the wrapper first tells the
server why it is closing and waits for a reply that cannot arrive, until the
push times out (the Phoenix default of 10 seconds).

Limits:

- A session id that had not reached the server when the connection dropped is
  not carried over.
- A wrapper that does not exit on SIGTERM stays up, because `stop` does not
  escalate ([launch contract](launch-contract.md)).
- If another agent holds the same session, the runner holds no process for
  this one and Terminate does nothing.
- `already_running` also covers a launch still in progress; the confirmation
  says the agent may still come back.
- An agent that reconnects while the confirmation is open is still stopped if
  the operator confirms.

### Client → server launch control (#22, [ADR-0024](../../adr/0024-agent-instance-identity-and-spawn-auth.md))

Launch-UI requests from the dashboard operator are relayed by the server to
`runner:<host_id>` (see the runner control table). **Persona is a type; agent_id is an
instance**. Multiple spawns with the same character are represented by one persona and
different agent IDs (D1).

`version` follows the directional-message rules above: in stage-1 client → server rows it is
a common outer key, and appears in a payload column only for producer-specific notes. The
version inventory below is normative for all routes.

| Direction | Event | Payload |
|---|---|---|
| client → server | `spawn` | `{ host_id, persona, cwd, name?, initial_prompt?, resume_session_id?, engine?, model?, effort?, permission_mode?, sandbox?, network_access?, approval?, room_id? }`. **Operator-only**. LaunchDialog values are passed through to runner after validation. `permission_mode` applies to Claude launches, including the omitted-engine default. The server drops invalid Claude mode values and refuses a mode key for other bundled engines with `unsupported_permission_switch` before persisting or broadcasting the spawn. External launches use their own field validator. `persona` is an ID resolved against the host declaration. `room_id` is the exception: it is consumed by the server and **never reaches the runner** ([ADR-0073](../../adr/0073-initial-room-at-launch.md)). An absent `room_id`, or one naming the lobby, touches no room store; a present but unusable value is `invalid_payload`; an unknown room is `unknown_room`, checked before anything is recorded. The membership is saved before the runner is told, so the wrapper's first registration never reads the lobby. The ok reply therefore carries `{ agent_id, room_id }`, `room_id` being a plain string (`"lobby"` when none was named) rather than the `{ id, name }` wire room — a name would mean reading the store on a lobby launch. A server without this support answers no `room_id`, which is how a client detects that its choice was dropped; the bundled dashboard does not compare it, since it always runs its server's version. The server allocates `agent_id` and issues the per-agent token (plan A, D3/D4; [ADR-0024](../../adr/0024-agent-instance-identity-and-spawn-auth.md)); runner supplies `server_url` from config. Optional `name` overrides the per-instance display name (agent_id/persona.id unchanged, at most 64 grapheme clusters and 256 UTF-8 bytes, with no control characters). `resume_session_id` selects resume and seeds cwd in SessionPointers. For an Antigravity fresh spawn, an entirely absent `approval` key is forwarded absent and resolves to the runner/wrapper `on-request` launch default; an explicit `null` or an invalid value is rejected as `invalid_approval` before broadcast. On the standalone trial's server, a Codex spawn may omit `sandbox` and `network_access` or name the fixed `danger-full-access` and `true`; any other value, `null` included, is rejected as `invalid value: sandbox` or `invalid value: network_access` before an `agent_id` is allocated ([ADR-0064 D6](../../adr/0064-codex-app-server-approval-requests.md#d6--the-standalone-trial-2026-12-17)). `engine` must be advertised by the host ([ADR-0032](../../adr/0032-codex-adapter.md) F1, [ADR-0032](../../adr/0032-codex-adapter.md) F1, [phase-14-codex-adapter](../../plans/phase-14-codex-adapter.md)). |
| client → server | `launch_defaults` | `{ version }`. **Operator-only** request for LaunchDialog's per-persona previous effort ([issue #88](https://github.com/sakuraiyuta/kaoiro/issues/88)); it is computed synchronously by the server and never relayed to runner. ADR-0015 still requires the version stamp, with mismatch/absence warned and accepted best-effort. Reply status is Phoenix `ok`, body `{ defaults: { "<persona_id>": "<effort>" } }`. The server joins AgentDirectory and SessionPointers at read time; for each persona choose the highest `effort_revision`, the sole candidate, or one common value, and omit conflicting preferences. An effort picked at launch counts once a report confirms it. Invalid entries are dropped fail-closed; LaunchDialog falls back silently to `default_effort`. |
| client → server | `stop` / `restart` | `{ version, host_id, agent_id }`. **Operator-only**. Verify exact host binding and reject mismatches as `agent_not_owned`; both come from the dashboard, which derives host_id from agent_id. See [Operator restart of one agent](#operator-restart-of-one-agent) for what the `restart` reply means. |
| client → server | `restore` | `{ agent_id }`. **Operator-only**. Re-spawn a disconnected agent with the same ID and resume pointer (ADR-0014). Missing pointer/cwd returns `no_session`; a live agent returns `not_disconnected`. |
| client → server | `resume_session` | `{ agent_id, session_id }`. **Operator-only**. Select a resume target while retaining agent_id/cwd (ADR-0014 resume-swap). Live agents use runner `switch_session` (kill → relaunch); disconnected agents use `spawn`. Session IDs match `[A-Za-z0-9-]{1,128}`; missing/invalid values return `missing_session_id` / `invalid_session_id`, and missing cwd returns `no_session`. |
| client → server | `enumerate_sessions` | `{ version, host_id, cwd?, agent_id?, engine? }`. **Operator-only** request for [resume candidates](#session-enumeration). Supply at least one of `cwd` and `agent_id`. |
| client → server | `refresh_engine_catalog` | `{ version, host_id, engine, request_id, force? }`. **Operator-only** LaunchDialog refresh. The server checks role, host ID, payload size, and engine eligibility, then relays the remaining fields to `runner:<host_id>`; runner validates engine/request_id/force ([ADR-0039](../../adr/0039-engine-catalog-live-probe.md)). |
| server → client | `hosts` | `{ hosts: { "<host_id>": { personas, cwd_allowlist, capabilities?, engines?, build_revision?, build_dirty?, build_version?, build_channel?, build_branch?, antigravity_cli_version?, registered_at } }, hosts_incomplete?: true, ingest_warnings?: string[] }`. `ingest_warnings` holds at most one bounded diagnostic (an ellipsis indicates truncation); absence means unknown on older servers. `hosts` is a **map keyed by host_id**, pushed on host changes and immediately after join. `personas` is the host trust policy applied to the server persona pool, not raw runner IDs ([ADR-0031](../../adr/0031-runner-persona-trust-mode.md)). `hosts_incomplete: true` means complete host entries were omitted to fit the transport frame budget. Build identity fields pass through runner `register` (issues #218/#288, [ADR-0053](../../adr/0053-build-identity.md), [ADR-0056](../../adr/0056-project-calver-build-version.md)); `build_version` uses the same legacy and landing-version domain. `antigravity_cli_version` is carried only when valid; dashboards drop malformed values and show the selected Antigravity host's version or “not reported”. The dashboard shows version/branch/short SHA in the host selector. **Operator-only** ([ADR-0021](../../adr/0021-role-information-disclosure-policy.md)). |
| server → client | `runner_sessions` | Forwarded runner `sessions` response to `enumerate_sessions`. **Operator-only**. |
| server → client | `spawn_result` | Forwarded `{ host_id, agent_id, ok, reason?, request_id? }`. **Operator-only**. |
| server → client | `catalog_result` | Forwarded runner result. **Operator-only**; the successful catalog itself arrives in the runner's subsequent `hosts` broadcast. |

**Spawn authentication path**: Spawn is unified through the runner (resident or one-shot
`kaoiro-runner spawn …`). Trust starts with the per-host runner token
([ADR-0023](../../adr/0023-host-runner-architecture.md)) plus the per-agent token issued and
injected by the server at spawn; pre-registering per-agent tokens is unnecessary
([ADR-0024](../../adr/0024-agent-instance-identity-and-spawn-auth.md) D2/D4). Token issuance
and lifetime are defined by ADR-0024. Full runner-less direct `node wrapper` support is [#71](https://github.com/sakuraiyuta/kaoiro/issues/71).

## Launch delivery metadata

`register.in_flight_defaults` maps every advertised canonical engine ID to an
explicit boolean. The server uses it only when creating a new policy row with
no explicit launch choice. Re-register never rewrites existing rows.

`engines[].launch_delivery_policy` has `version: "v1"`, boolean `ceiling`,
and complete `mechanisms` (`operator_early`, `inter_agent_early`,
`inter_agent_yield`). Early values are `none`, `fold`, `steer`, `hook`; yield
values are `none`, `tool_boundary`. Optional `persona_overrides` maps exact
canonical persona IDs to complete mechanism objects. False ceiling means all
modes are `none`. This describes launch capability, not current per-agent policy
or proof of delivery. Older runners may omit it.

Each engine object is bounded at 8,192 UTF-8 JSON bytes and 64 overrides.
Overflow omits the whole metadata object. Before sending, the runner estimates
the complete register as `ceil(JSON bytes * 1.5 * 2) + 4096` against 65,536
external-term bytes. Under pressure it removes all remaining metadata while
preserving catalogs, defaults and other fields. The ratio allowance exceeds the
measured maximum 1.332 across the acceptance fixtures (including 3 engines,
32 short models each, UTF-8 model names, maximum metadata, and a near-limit base register).
This guard cannot repair a base register that already exceeds the server limit.
A size omission produces one warning per register build containing only engine,
reason, size and limit. No persona IDs, model strings or paths appear in it.

The public client's independent mirror and protocol types share the data-only
`protocol/fixtures/launch-delivery-policy.json` contract fixture. It is a required
test input; type checks verify both enum sets without a dashboard production
dependency on `@kaoiro/protocol` (ADR-0007).

## Session enumeration

The relay always includes `cwd` and keeps `agent_id` only for detail requests.
For an existing agent, send its `host_id` and `agent_id`. The server uses the
engine recorded in SessionPointers even with an explicit `cwd`. A different
host or engine returns `engine_not_supported`, as does a non-empty host
capability list that omits the recorded engine. A live switch of a bundled
engine can still work after the list shrinks because it skips this check.

Older runners report no capabilities. With an empty list, only a detail
request with a saved bundled engine can bypass the check for a named engine.
It still applies to external engines, launch-dialog lists, spawn, restore
and disconnected resume.

For a pointer without a recorded engine, only `claude-code` matches. If the
client also omits the engine, the server skips the capability check and
leaves the engine absent for the runner to default to Claude Code, as on resume.

An explicit `cwd` takes precedence over the saved directory. Without a
pointer, an explicit directory works like a launch request, using the
requested engine or the runner default. With no directory, an agent
without a saved directory returns `no_session`. Omitting both `agent_id`
and `cwd` returns `invalid_cwd`.

The server accepts up to 65,536 bytes per report, measured by
`:erlang.external_size` on the decoded map before it stamps `host_id`.
The bundled runner preserves the contents and order of a list that fits.
On overflow it sets `truncated: true` and sends the longest prefix that fits
in descending order of parsed `mtime`. Missing or invalid times come last.
Ties keep their original order. If the first row alone is too large, the
runner tries it without the summary, then without the timestamp as well.
In that case it sends only the first row, even if more rows would now fit.
It never shortens an ID. If the first ID alone cannot fit, the runner sends
an empty marked list.
If even the envelope cannot fit, the runner logs the problem and skips
the push. It also logs a server rejection without retrying.

The server forwards the flag in `runner_sessions`. Clients can use it to
indicate a partial list. The legacy dashboard ignores it. An absent flag
does not guarantee a complete history. Antigravity limits the list to
500 candidates before this step. If ACP reaches its page limit with more
pages to read, the runner returns an empty list without the flag.
Listing does not change which sessions the runner can resume.

## Launch cwd and execution cwd

`SessionPointers.cwd` is the seeded launch directory. Session-bearing envelope
reports retain it while updating the latest session ID and engine (the engine of
an external launch, or of a Grok record with a saved launch network, stays); an
unseeded
pointer takes its first reported cwd. Restore, disconnected `resume_session`,
and `enumerate_sessions` without an explicit cwd use this launch directory.
An explicit enumeration cwd takes precedence. Runner authorization still uses
exact `cwd_allowlist` membership and engine-specific session-existence checks.

In agent details, operators and admins see **execution cwd** from the latest
`ext.cwd` report and **restore cwd** from the
[saved launch directory](channels.md#restore-directory), when available.
Entering a worktree changes the reported path. The runner still receives
the saved launch directory on restore. Existing contaminated pointers require
[audit and explicit repair](../../operations/session-pointer-recovery.md).
The pointer format and runner wire fields are unchanged.

## Related protocol topics

See [Protocol documentation](../../README.md#protocol-documentation) for the
full topic index.

- [Envelope contract](envelope.md).
- [Launch contract between the runner and a wrapper](launch-contract.md).
- [Wrapper configuration](../configuration/wrapper.md).
- [Session capabilities](capabilities.md).

## Build branch compatibility

`build_branch` is optional for legacy builds and required for the landing-version
and `untagged` forms. It is a non-empty, control-free Git ref of at most 256
UTF-8 bytes. New builds report it in runner register/hosts, wrapper build info
and peer build snapshots. Keep `build_channel` and the full revision/dirty pair;
protocol version remains 0. Install the reader bridge before a new-format
runner or wrapper connects. Health advertises `build_identity_formats`; the
deploy compatibility guard reads a fresh bounded connected-fleet snapshot before
STOPPING and before either rollback path. See
[ADR-0066](../../adr/0066-tag-derived-lockstep-build-identity.md).
