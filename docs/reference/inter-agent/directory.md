---
title: Peer directory
status: provisional
last_updated: 2027-01-02
---

# Peer directory

The structural types `DirectoryEntry`, `DirectoryResult`, `UserDirectoryEntry`,
`DirectoryContext`, `DirectoryRateLimitWindow`, and `WrapperBuildIdentity` are defined in
[@kaoiro/protocol](../../../protocol/src/index.ts). Shared tool definitions
are in [agent-common](../../../wrapper/agent-common/src/inter_agent.ts).

### Channel event additions

The `inter_agent_message` body continues to use the existing `envelope` event;
the companion feature adds **`directory_request`**.

#### Peer-directory information boundary (#99 / #150)

Phase 8 limited directory entries to `agent_id / persona / state` for name
resolution. Once the cross-engine state-envelope schema was fixed in phase 15,
[#99](https://github.com/sakuraiyuta/kaoiro/issues/99) expanded that minimal
read-only directory so agents could choose a delegate by peer execution
characteristics, exposing `engine / model / effort`.

Issue #150 (phase 27) expands it again into a directory that can judge whether
delegation is appropriate from peer liveness. Without operator involvement an
agent must be able to avoid heavy work for a peer near its context limit, avoid
peers at their usage limit, avoid interrupting a peer in conversation, and
report peers that have been inactive for a long time.

##### Exposed fields

| field | type | meaning | omitted when |
|---|---|---|---|
| `agent_id` | string | destination identifier | MUST (always present) |
| `persona` | `{id?: string, name?: string, sprite_set?: string}` | canonical identity when resolved; directory-only unresolved entries use `{id: persona_id}` (below); `name`, when available, is stable within a session (issue #209 D19) | MUST (object always present; individual fields may be absent) |
| `display_name` | string | mutable runtime name used for display (issue #209 D19/D26, ADR-0021 F6-3) | no valid authoritative name, or no directory row and no valid envelope name |
| `state` | string | current state | MUST |
| `engine` / `model` / `effort` | string | execution characteristics (#99) | not a non-empty string |
| `context` | `{used_tokens, max_tokens, used_percentage}` | context usage | capability gate fails, unreported, malformed, or disconnected |
| `session_started_at` | ISO8601 (UTC) | **server-observed** activity boundary; not necessarily engine session creation | server did not observe or recover the start; also omitted for uncorrelated joins even when `SessionStarts` has a value |
| `session_origin` | `"new"` or `"resumed"` | origin of the observed boundary | origin unknown or connection uncorrelated |
| `turns` | non-negative integer | live result envelopes since the observed activity boundary | server did not observe that session start, or the join is uncorrelated |
| `last_activity_at` | ISO8601 (UTC) | time the server last accepted an envelope | no envelope accepted yet |
| `conversation` | `{active, peers[]}` | whether an IA conversation is active and its peers | **never omitted** (below) |
| `rate_limits` | `{<window>: {status?, utilization?, resets_at?}}` | latest reported usage-limit snapshot, including an account read before the first turn | no usable source, all windows dropped in projection, or disconnected |
| `inter_agent_reply_basis` | `"v1"` or `"legacy"` | negotiated server mode; see [reply basis](reply-basis.md#negotiation-and-comparison) | no current negotiation report; absence means unknown, not v1 |
| `delivery_modes` | `{early, yield, stage_reports}` | mechanisms negotiated by the current connection; `early` is `fold`, `steer`, `hook`, or `none`, and `yield` is `tool_boundary` or `none` | not negotiated; absence means unknown and callers request only `normal` |
| `build` | `WrapperBuildIdentity` | validated wrapper artifact identity reported on the live connection | no report is available or the entry is `directory_only` |
| `disconnect` | `{origin, reason}` | server-observed terminal disconnect attribution using the closed pairs from protocol.md | connected, planned restart, legacy server, or malformed pair |
| `directory_only` | boolean (`true` fixed, issue #259) | entry comes only from persistent `AgentDirectory`, with no live envelope in `AgentStates` ([ADR-0030](../../adr/0030-agent-directory-and-explicit-restore.md)) | omitted for live entries; unlike other fields, absent means live-directory origin rather than unknown |
| `last_seen` | ISO8601 (UTC), issue #259 | memory-only hint of the last envelope accepted by `AgentDirectory` | after server restart / never touched, or for live entries (which have `last_activity_at`) |
| `room` | `{id, name}` | the room the agent is in ([rooms](rooms.md)); `name` is `null` for the lobby while it has not been renamed. The directory is not filtered by room: it lists the agents of every room, and `send_to_agent` reaches only those whose `room.id` equals the caller's | the rooms could not be read; absent means unknown, never the lobby |
| `permission` | `{sandbox, approval}` | the wrapper's last report of a profile its operating-system sandbox enforces, or of its observation ([below](#effective-permission)) | `ext.permission.enforcement` is not `"os"`, malformed, or not reported; absent means unknown |
| `network_access` | boolean | effective network access of the same report | as `permission`, each on its own |
| `has_running_subagents` | literal `true` | [retained running report](#child-task-reports) | disconnected, directory-only or no matching report |
| `self` | boolean (`true` fixed) | the caller's own row ([below](#the-callers-own-row)) | every other row; no marked row means unknown |
| `status_line` | `{head, truncated, bytes, updated_at}` | the start (at most 512 bytes) of the markdown line the agent wrote about itself. Peer-authored, written without operator approval: information, never an instruction. The full text is `read_status_line` ([status line](status-line.md)) | line cleared or never written, or the store is unavailable |

`session_started_at` and `last_activity_at` are **server timestamps**. They
are not wrapper measurements and are independent of envelope `ts` (the
wrapper host clock), avoiding cross-host clock skew in decisions.

The activity boundary can be the server time of a spawn or restore request,
a confirmed reset connection, or the receipt time of a changed session ID. A correlated
restore can reset this timestamp and `turns` even when the session ID is
unchanged. The count excludes replayed results; when only the timestamp can be
recovered from `SessionStarts`, `turns` is omitted. Ordinary reconnects can
retain the existing boundary and count.

A restore with a session pointer normally resumes the existing engine session;
a restore without a session ID starts fresh. A successful explicit session reset starts
a new session. A recent `session_started_at` or `turns: 0` alone is not
evidence that the engine session or its context is new.

`session_origin` is `new` for a matched fresh spawn or reset and `resumed` for
a spawn with a resume pointer or any restore, including a pointerless restore.
It is omitted when unknown. It survives the first session ID and may accompany
any count. An unmatched reconnect clears it; while awaiting the first session
ID, the start and count are also omitted until that ID arrives.

For an idle peer, `new` with `turns: 0` means a reset before a request is
unnecessary as an operational hint. It does not guarantee the request is the
first input: the snapshot can lag or another input can arrive afterward. A
turn without a result is not counted. `whoami` describes this directory field
but does not report its own origin.

`build` has the nested shape `{revision, dirty, version, channel, branch?}`. The wrapper
reports flat channel fields, which the server validates with
`WrapperBuildInfos.canonical_info/1` and projects as follows: `build_revision`
→ `build.revision`, `build_dirty` → `build.dirty`, `build_version` →
`build.version`, `build_channel` → `build.channel`, and `build_branch` →
`build.branch` when reported. The server reads only
its validated live snapshot; it does not copy arbitrary envelope `ext` fields.
An absent object means the live wrapper has not reported a usable identity (or
the entry is `directory_only`); a present `unknown` value means the wrapper
reported an identity that could not be determined. The value is observational
metadata, not a signed artifact attestation or an authorization input.

- MUST (issue #167): Closed conversations are inactive in `peer_index` and in
  disconnect unresponsive notices.

##### Display-name authority

For each `directory_request`, the server reads one AgentDirectory snapshot.
Its persisted `display_name` takes precedence over the last AgentStates
envelope, including for a disconnected agent still present in AgentStates.
A completed rename is visible on the next directory read without waiting for
the wrapper's state echo. A delayed old envelope cannot replace that name.
Canonical `persona` fields and the other live fields still come from the
live projection.

Only an agent without an AgentDirectory row falls back to the envelope's
validated name. If the authoritative row contains an invalid name, omit
`display_name`; do not substitute an old envelope name for authoritative
state. This intentionally differs from dashboard presentation, which may
fall back to a live label when a directory label is unusable. The directory
API omits an invalid field rather than asserting a stale name as current.

The wrapper receives the persisted name through `display_name_sync` on join
and rename. All engine CLIs retain the newest
sync received before host construction, then apply it through the same
revision guard as a live rename. Equal or older revisions cannot roll back
the synchronized config. `whoami` reads its `display_name` from a self-only
server directory view on each call, so a committed rename is visible even
before the wrapper applies its sync. Canonical `persona.name` remains local
persona identity and does not change on rename. If `display_name` is absent,
the current name is unknown; do not substitute `persona.name` or a cached
config label.

The wrapper sends `directory_request` with `{scope: "self"}` (and the usual
protocol version). The server replies with `{self: {agent_id, display_name?, room?}}`,
using the authenticated socket id, never a requested id. `room` is the
caller's own room in the peer-entry shape, omitted when the rooms could not
be read. This view uses the
same name authority and validation as peer entries, including the
absent-row fallback and invalid-row omission above; it works before the
first state envelope and returns no peers or users. An oversized reply
fails with `self_identity_too_large`. An explicit scope other than `"self"`
fails with `unsupported_scope`; omitting scope retains the peer directory. For either scope, `directory_unavailable` means a directory store did not answer. The server log identifies the store, but the reply does not; the request can be retried.

An older server ignores scope and returns the ordinary directory. The new
wrapper treats that response, a mismatched caller id, transport errors,
timeouts, and unavailable names as unknown, retaining other whoami fields
and omitting `display_name`. A disconnected wrapper does not enqueue a self
lookup. No previous name is cached for fallback. The name and delivery-status
reads run independently in parallel; local context/rate-limit fields remain
cached and are not refreshed. The result is not an atomic snapshot of all
fields: its name reflects the directory when the server handled that read.

##### The caller's own row

A request with `include_self: true` also returns the caller's own row, marked
`self: true`. The server takes the identity from the authenticated socket and
reads no id from the payload. Any other value, or no key, returns peers only, so
a wrapper that does not know the key sees no change; a server that does not know
it returns no marked row. The bundled wrappers always send it for `list_agents`.

The row is present only while the stored envelope is one that this connection
itself reported, with a state other than `disconnected`. A wrapper that has
reconnected and not yet reported gets no own row, even when the envelope of its
previous connection is still stored. It is the row a peer reads, built by the same
projection: the [self allow-list](../../adr/0021-role-information-disclosure-policy.md)
of `whoami` does not apply to it. It does not count toward the directory-only cap.

The wrapper keeps `self` only when it is literally `true` and `agent_id` is its
own id. Leave the marked row out when you resolve a persona name
([peer routing](../../contributing/peer-routing.md)).

##### Child task reports

`has_running_subagents: true` means the server retains at least one
`running` report for a `local_agent` or `local_workflow` under this agent ID.
Housekeeping reports count even with `skip_transcript`. Bash, Monitor,
checklists and unknown types do not qualify. This applies to the caller's
own row too. The server ignores any such field supplied by a wrapper.

Absence means unknown. Never infer that the agent is idle. A positive report
can also be stale. Completion may go unreported during a process or session
replacement, a rejoin can replay a report, and an unclean disconnect can
leave a report behind. The field clears on the last observed completion or
an orderly parent departure. If the task store does not answer, the request
fails with `directory_unavailable`. See
[ADR-0084](../../adr/0084-directory-child-presence.md) for the disclosure limit.

##### Effective permission

`permission` and `network_access` help a caller avoid handing a peer work it
cannot do. They are a bounded wrapper report, not an attestation, and they grant
nothing: the server's permission gate stays the authority.

- Published only for `ext.permission.enforcement == "os"`: `permission` from
  `ext.permission`, `network_access` from `ext.effective.network_access`. `mode`
  (Claude Code) and `advisory` (Antigravity) are approximations or configured
  values, and an engine may send no `enforcement` at all; none of them gives a
  value. `enforcement` itself is not disclosed.
- Either can be present or absent while the peer runs a turn, depending on when
  its engine can observe the value. The server does not filter by state.
- A report without them withdraws both. The server never fills them from
  `permission_control`, so a requested switch is not shown until the wrapper
  reports it as running or observed.

##### Directory-only entry (issue #259)

The `agents` array in a `directory_request` response merges live entries built
from the in-memory `AgentStates` snapshot with `AgentDirectory` entries that
have no envelope in `AgentStates`. A single array keeps persona-name
resolution and the existing `send_to_agent` flow identical for live and
directory-only entries. Merge rules:

- **Deduplication**: when an `agent_id` exists in both, prefer the live
  `AgentStates` entry and do not create a `directory_only` entry.
- **Merged entry**: `agent_id`, fixed `state: "disconnected"`,
  `directory_only: true`, always-present `persona` (including typed unresolved,
  below), resolved `display_name` when available, always-present
  `conversation` (`{active, peers[]}` like live entries), and `last_seen` when
  available.
- **Omitted fields**: `engine`, `model`, `effort`, `context`, `rate_limits`,
  `session_started_at`, `session_origin`, `turns`, and `last_activity_at` are
  always omitted because `AgentDirectory` has no values for them (the normal
  absent = unknown rule).
- **Typed-unresolved persona** (same rule as [#209](https://github.com/sakuraiyuta/kaoiro/issues/209)
  D21): when `persona_id` resolves in `PersonaAssets`, return canonical
  `{id, name, sprite_set}`; otherwise return only `{id: persona_id}`.
  **The `persona` key itself is always present**; omitting it would make the
  wrapper's narrow (which requires `persona`) drop the whole entry.
- **Count cap**: `AgentDirectory` grows until an operator explicitly deletes
  entries, so keep at most **N=32** directory-only entries ordered by descending
  `last_seen` (unknown last, ties by ascending `agent_id`). Warn once per
  agent/request about truncation, following the same aggregation as rate-limit
  window-drop logs.
- **Charset / display_name validation**: drop an entry whose `agent_id` fails
  `AgentId.valid?/1` (the first gate before DETS-loaded IDs reach an agent).
  If `display_name` validation fails, omit only that field and keep the entry,
  as for live entries.
- **Handle the requester** once, after live and directory-only entries have been
  merged and before the cap: drop it, or keep [its own
  row](#the-callers-own-row).

##### `context` capability gate

Do not decide from the presence of `ext.context`. Project it only when
`ext.session_capabilities.supports_context_usage == true` and
`used_tokens`, `max_tokens`, and `used_percentage` are all numeric. If the
capability is absent (old wrapper, or a rejected upload or instruction until the
next `state_change`) or explicitly `false` (Codex), **omit the field** and emit neither `null` nor an inferred value
([ADR-0040](../../adr/0040-context-usage-capability.md) D1's three-state decision,
aligned with the dashboard). Do not disclose the
capability field itself to peers.

##### Projection from `ext`

`ext` is an open schema that wrappers may extend freely, so **never pass it
through raw**. Build a new map containing only canonical keys, applying the
allow-list recursively
([ADR-0021](../../adr/0021-role-information-disclosure-policy.md) F6-2).

| target | allowed keys | validation |
|---|---|---|
| `context` | only `used_tokens` / `max_tokens` / `used_percentage` | all **finite with `\|x\| <= 2^53-1`**; omit `context` if any is missing or invalid |
| `rate_limits` window value | only `status` / `utilization` / `resets_at` (all optional) | `status` is a string ≤64 UTF-8 bytes; `utilization` is **finite with `\|x\| <= 2^53-1`**; `resets_at` is a non-negative safe integer |
| `rate_limits` window key | open string | ≤32 UTF-8 bytes, charset `[A-Za-z0-9_-]` |
| `rate_limits` window count | — | at most 8 |

- **Only a missing key is absent**: if a key exists but its value is invalid
  (including `null`), drop that window. Dropping one value while returning the
  rest would make an incomplete window look complete.
- Drop an **empty window** when projection leaves no values.
- When more than eight windows remain, consider only windows that passed
  validation and empty-drop; always prefer canonical windows (`five_hour` then
  `seven_day`) and fill the rest in lexical order. Canonical windows that fail
  validation are not retained.
- Drop malformed data at the top-level field and retain valid siblings (a bad
  `context` does not remove `rate_limits`).
- Do not convert numbers. Projection only narrows keys; it does not transform
  values. Do not enforce a 0..1 range for `utilization` (defer until real data
  is checked for [#154](https://github.com/sakuraiyuta/kaoiro/issues/154)).
- Aggregate drop logs per agent/request rather than warning without bound per
  window (`list_agents` is auto-allowed and must not amplify logs).
- Apply the same rules and limits to wrapper-side narrowing; a looser side
  would let the client reopen data the server closed.

The other nested fields follow the same rule on both sides:

| target | allowed keys | validation |
|---|---|---|
| `persona` | only `id` / `name` / `sprite_set` | each kept only when a string; the wrapper drops an entry whose `persona` is not a JSON object |
| `delivery_modes` | only `early` / `yield` / `stage_reports` | the join's domains; the join's `version` and any other join key are not disclosed |
| `permission` | only `sandbox` / `approval` | both in the `PermissionAxesExt` enums; otherwise the field is dropped |
| `disconnect` | only `origin` / `reason` | a closed pair from protocol.md, taken only from the server's own terminal disconnect; the server drops `ext.disconnect` from wrapper envelopes at ingress |
| `inter_agent_delivery.last_loss` | only `at` / `first_seq` / `last_seq` / `count` / `reason` | strings and non-negative integers; a malformed child is dropped and the ledger kept |
| `inter_agent_delivery.last_uncertain` | only `at` / `incarnation` / `generation` / `delivery_seq` / `reason` | strings and a positive `delivery_seq`; a malformed child is dropped and the ledger kept |

The wrapper keeps `session_started_at`, `last_activity_at` and `last_seen` only
in the form the server emits: `YYYY-MM-DDTHH:MM:SS`, an optional 1-6 digit
fraction, then `Z`, naming a real calendar date and time. Any other value
omits the field and keeps the entry.

##### Always include `conversation`

Unlike other fields, the server can determine this engine-independent value
every time. Return `{"active": false, "peers": []}` even with no conversation.
An old server may omit the field entirely, so consumers can distinguish
**absent (unknown)** from `active: false` (no conversation). Never disclose
`conversation_id` (ADR-0021 F6-5).

##### Omit session fields for uncorrelated connections

On every spawn, restore, or reset the server issues a transition correlator and
matches the resulting wrapper connection at join (implementation details:
[phase-27](../../plans/phase-27-list-agents-metadata.md) D3). For an uncorrelated
connection—an old wrapper that returns no correlator, or a join belonging to a
different transition—**omit** `session_started_at`, `session_origin` and `turns` for that
connection.

**This omission takes precedence over restoration from `SessionStarts`.** If
it were applied later, a legacy restore that reuses a session_id could expose
the pre-restore start time and turn count. Without correlation those values
cannot be asserted to describe the current session, so omission follows the
spec-wide “omitted = unknown” rule.

An observed session ID change without a matched transition also clears
`session_origin`.

`last_activity_at` and `conversation` are not session-bound and are not
omitted here.

##### Persistent exclusions

This change does not expose all of `ext` to peers. Continue excluding `cwd`,
`permission_mode / fast_mode`, `session_id`, model catalog, pending state, resume
snapshot/drift, `model_source / effort_source`, `session_capabilities`, and
`cost` from the directory. ADR-0021 F6-4 is the canonical exclusion set.

##### Exposed user fields (issue #187 phase 2, ADR-0021 F6-8)

The `directory_request` reply always includes **`users`** alongside `agents`,
including an empty array. Its contents follow the operator setting
`KAOIRO_EXPOSE_USERS_TO_AGENTS`: **the config default is `true`** (unset means
expose, implementing the issue #187 “visible by default” constraint), and an
explicit `false`, or any value other than `true`, opts out. Only an abnormal case where the config key cannot
be read (for example `config/runtime.exs` did not run) uses a closed fallback.
This is a separate allow-list from the `agents` list (F6-2/F6-3); ADR-0021
F6-8 is authoritative.

| field | type | meaning | omitted when |
|---|---|---|---|
| `id` | string | user_id, using the same charset as agent_id (`[A-Za-z0-9._-]`, issue #61); ADR-0050 D1 defines one ID space | MUST (always present) |
| `kind` | string | always the literal `"user"` | MUST |
| `display_name` | string | display name (contract below) | MUST |
| `role` | string | `"admin"` \| `"operator"` \| `"viewer"` | MUST |

**If a user's role cannot be resolved** (revoked from the allow-list or made
unknown by a config change), omit the entire entry rather than only the field.
`role` is a required wire field like the other three fields and has no
per-field “unknown” representation; this differs from the agents' normal
absent = unknown rule.

**`display_name` contract (issue #187 phase 2, Fujino MF-1 review):** after
trimming, the wire value must be non-empty, at most **64 grapheme clusters**,
and contain no control characters (C0 `\x00`–`\x1f` or DEL `\x7f`), enforced
by the server (`WrapperChannel.valid_display_name/1`). “Grapheme cluster” is
exactly the unit counted by Elixir `String.length/1`; JavaScript UTF-16
`.length` or Unicode-code-point `[...s].length` overcounts combining marks and
ZWJ emoji (measured example `"👨‍👩‍👧‍👦é́"`: `String.length/1` = 2,
`.length` = 13, `[...s].length` = 9). Wrapper narrowing
(`userDirectoryEntryFrom`, `wrapper/core/src/transport.ts`) enforces the same
contract and drops only violating entries. Matching both sides of the double
projection (D7) keeps rolling upgrades, malformed payloads, and future server
regressions consistent.

- MUST (issue #187 phase 2): Apply the same allow-list discipline to `users`
  ([ADR-0021](../../adr/0021-role-information-disclosure-policy.md) F6-8). Build literal maps with per-value validation; do not use a
  `Map.take/2`-style key-only filter that bypasses shape checks. Omit an entire
  user entry when its role cannot be resolved.

##### Meaning of a live role join

For every response, resolve the user's source (`{:oauth, provider, uid}` or
`{:token, token_hash}`, server-internal only) against the authorization source
of truth (`OAuthAllowlist` allow-list text or the `client_tokens` setting).

“Live” guarantees only that a repeated `directory_request` on the same wrapper
socket sees the role at that moment. It is neither revocation of a previous
response nor push invalidation: `directory_request` is a pull API and the
server has no proactive change notification to wrappers. Until the next call,
an old role may remain visible or a new entry may be absent.

Within one response, read each authorization source once
(`OAuthAllowlist.snapshot/1` or the `client_tokens` token_hash→role map), so
users from one source type cannot mix old and new roles. The two sources are
read sequentially, however, so **cross-source atomicity is not guaranteed**:
`client_tokens` may change after OAuth users are resolved and before token users
are read.

##### User backward compatibility (issue #187 phase 2)

From phase 2 onward the server always returns `users` (an empty `[]` when
opted out). A missing key indicates only a pre-phase-2 server. A server with
`KAOIRO_EXPOSE_USERS_TO_AGENTS` disabled still returns the key with an empty
array; the wrapper narrows both cases to `users: []` because consumers
(`list_agents`) have no useful distinction.

### Event contracts

| event (direction) | shape | server behavior |
|---|---|---|
| `envelope` (W→S, type=inter_agent_message) | [Inner envelope](messages.md#inner-envelopepayload-schema) | Preserve causal order ([ADR-0051](../../adr/0051-history-restart-resilience.md) D3-1): (1) **validate / preflight** participants, hard limits, planned intents (`peer_reconnecting` / `peer_reconnecting_capacity`), an unexpectedly disconnected target (`disconnected`, issue #257), and conversation quota. `ConversationStates.record_message/8` checks and atomically updates turn/token counters in one call, so **counter updates happen here** (splitting them opens a TOCTOU gap; fixed at implementation, 2026-08-08). Complete every check that could determine rejection before proceeding; return a planned reject before ConversationStates, pane, or delivery ledger. (2) **Allocate ingress stamp** (globally unique ingress-order domain, wire form `[us, seq]`). (3) Upsert sender and receiver panes with the same stamp (`identity = ingress_stamp\|pane_agent_id`). (4) Push the stamped envelope to `wrapper:<to>` and broadcast to `agents:lobby` (operator-only). (5) Return `{ingress_stamp}` to the sender wrapper as the **acceptance ack**, which triggers sender-side sidecar recording. Routing after upsert is only the peer push; rejected IA must not remain in a pane. |
| synthesized `envelope` (S→W) | hard-limit exceeded | Push to both `wrapper:<id>` and `agents:lobby`. |
| synthesized `envelope` (S→W) | wrapper disconnect / recovery | Push the bounded set of conversation peers an `inform` with `error.code=reconnecting` for a planned disconnect or `error.code=disconnected` for a terminal disconnect. A matching planned join or qualifying first live state after an ordinary disconnect can produce an error-free return notice (see [Unresponsive notices](errors.md#unresponsive-notices-payloaderror)). |
| `directory_request` (W→S) | `{include_self?: true}` | wrapper-A receives all peer entries in `{:ok, %{agents: [...], users: [...]}}`, and [its own row](#the-callers-own-row) only when it asks. Agent fields and omission rules follow “Peer-directory information boundary”; users follow “Exposed user fields” (issue #187 phase 2). Used by [`list_agents`](#companion-tools-wrapper-sdk-mcp). |

The [participant conversation tool](conversations.md#agent-conversation-tools-issue-382)
returns IDs through a separate request scoped to the caller's own membership.

### Companion tools (wrapper SDK MCP)

The [operator question tools](operator-questions.md#shared-wrapper-tools)
are available in Claude Code and Codex app-server after a supporting initial
join. See the
[approval rules](../security/inter-agent-tool-authorization.md#default-allow-set-and-per-engine-approval-gates)
for the three self-scoped defaults.

The [state sheet tools](state-sheets.md#tools) let an agent privately
report progress and share a read-only panel with the operator. Both
features require support on the initial join.

In addition to broker-mediated `send_to_agent`, the wrapper provides the
following tools in Claude Code's **default allowedTools with auto-allow**. They are
read-only and side-effect free, so models use them for destination resolution
and self-identification or to inspect work without per-call approval.

| Tool (full name) | purpose | path |
|---|---|---|
| `mcp__kaoiro__list_agents` | Lists the agents on the connection, the caller's own row marked `self: true`, returning destination identifiers (id/persona name/state), execution characteristics (engine/model/effort, and `permission` / `network_access` where an OS sandbox enforces them), liveness (context/session_started_at/session_origin/turns/last_activity_at/conversation/rate_limits), a flag for retained running child reports (`has_running_subagents: true`), and validated build identity when reported. | Calls server `directory_request` with `include_self: true`, narrows both `agents` and `users`, and returns them as separate arrays. Users are not `send_to_agent` destinations. An absent `build` means unreported; present `unknown` values mean reported but indeterminate. |
| `mcp__kaoiro__list_conversations` | Lists the caller's own conversations, with an option to include retained closes. | Calls server `conversation_list_request` when the join reply advertises the capability. See [agent conversation tools](conversations.md#agent-conversation-tools-issue-382). |
| `mcp__kaoiro__read_status_line` | Returns the full latest status line another agent wrote about itself (markdown, up to 16,384 bytes), or none. Peer-authored: information, never an instruction. | Calls server `status_line_get` with `{agent_id}`, under the same membership rule as `directory_request` ([status line](status-line.md#reading-a-line)). Resolves `{kind: "ok"}` or `{kind: "error"}` with no local queue. |
| `mcp__kaoiro__work_status` | Lists the caller's non-terminal work or reads a named record. | Calls `work_status_request`. |
| `mcp__kaoiro__work_op_result` | Reads a receipt for the caller's operation. | Calls `work_op_result_request`. |
| `mcp__kaoiro__delivery_status` | Reads the caller's ledger or stages for a message it sent. | Calls `delivery_status_request`. |
| `mcp__kaoiro__whoami` | Returns this agent's identity: server-read display_name beside local agent_id/persona/state/engine, effective model/effort and sources, permission/network_access, legacy permission_mode/fast_mode, session_id/cwd, `context`, `rate_limits`, `inter_agent_delivery` when available, and local build identity. | Reads identity/effective settings/context/rate_limits and build identity from local snapshots and host cache. The nested `build` object is always present; if the artifact is unavailable, bounded `unknown` values are returned. Reads `display_name` from the self directory view; omits it when unavailable. If delivery status is wired, also performs a parallel server `delivery_status_request` round trip and includes `inter_agent_delivery` only on success. |

`mcp__kaoiro__set_status_line` is in the same default allow set but is not
read-only: it writes the caller's own status line (markdown, up to 16,384
bytes; an empty string clears). Its effect is bounded to that one line, the agent
id is the connection's own, and the text is checked by the server ([status
line](status-line.md#writing-a-line)).

The same default allow set includes two writes scoped to the caller's own
action-needed markers. `mcp__kaoiro__raise_action_needed` accepts one line of
plain text up to 512 UTF-8 bytes and returns the marker ID and the caller's
open rows. Omit commands, links, step-by-step instructions and secrets.
`mcp__kaoiro__withdraw_action_needed` takes an ID and returns it with the
caller's remaining rows. A `marker_not_found` reply includes the caller's open
rows and means that no marker is open under that ID, for example after the
operator cleared it. An `invalid_marker_id` reply has no rows. An operator
reply never clears a marker, so the agent withdraws its own when it is resolved.
See the [wire contract](../protocol/channels.md#action-needed-markers).

ADR-0063 phase 1 extends `send_to_agent` with optional
`delivery_intent`, `work_id`, `expected_authority_epoch`, and
`work_control`. The `work_control` operation carries an `operation_id`; the
wrapper generates and returns one when the caller omits it. The additional
tools are `work_op_result({operation_id})`, `work_status({work_id?})`, and
`delivery_status({conversation_id, turn_number})`. `work_control` sends only
`assign`, `accept_assignment`, `decline`, `complete`, and `cancel`, without
manual artifact hashes or revisions. Normal/early messages may use `work_id`
to continue active work in a declared new conversation.

`work_status` and `work_op_result` require negotiated `work_control`.
`delivery_status` requires `inter_agent_delivery_modes` independently. Without
the corresponding capability the tool returns `work_control_unavailable`
without sending a request. Calling `delivery_status()` with no arguments
reads the caller's ledger. A message lookup requires both fields together.

Use the exact argument names above. The Claude SDK strips unknown keys before
the shared handler validates the remaining fields. For example, `workId`
instead of `work_id` turns a lookup into a list. Misspelling both delivery
keys similarly requests the ledger. A single recognized delivery key fails
validation, as does a missing `operation_id`.

`work_status()` returns `pending_transfers: []`. Named records are available
only to the director, assignee or operator. The wrapper exposes neither
`work_check` nor `work_transfer_ack`. For ordinary linking failures, tool
output preserves `error`, `send_not_attempted` and any work/conversation IDs.
An unknown link outcome directs the caller to inspect `work_status` and its
links; no operation ID or receipt exists for an ordinary message.

Build `whoami` local fields from the shared host `EffectiveStatusSnapshot` and
cache rather than a separate state envelope. Return model/effort/source and
network_access only when known; permission is engine-neutral `{sandbox,
approval}`, while permission_mode/fast_mode are included only when available as
Claude-compatible fields. Omit fields the SDK or rollout has not reported
instead of filling stale or inferred values. Unlike these local fields,
`display_name` observes the server directory and `inter_agent_delivery` observes
a server ledger; neither is guaranteed on every call.

The result passes through the self allow-list of
[ADR-0021](../../adr/0021-role-information-disclosure-policy.md) F6-9; any
other key, at any level, is omitted. `display_name`, `room`,
`inter_agent_delivery`, `inter_agent_reply_basis` and `delivery_modes` come only
from their providers: when a provider is missing or fails, the key is omitted,
never filled from a local value. `delivery_modes` is `{early, yield,
stage_reports}`, `legacy` or `pending`. Antigravity omits `model` while it is the
engine default, and reports `permission` / `network_access` only from the
observation applied to its current session.

`context` (phase-28 A2, [#158](https://github.com/sakuraiyuta/kaoiro/issues/158))
returns `{used_tokens, max_tokens, used_percentage}`. Its `DirectoryContext`
shape and semantics are **identical** to what peers read through
`list_agents`, so self and peer views are comparable, though transport delay
can make their timestamps differ.

- **Cached last successful measurement**: `whoami` never refreshes. It returns
  the host's latest successful measurement, which may lag the current turn;
  no on-demand refresh is provided because a control request on every call
  would encourage constant polling.
- Engines with `supports_context_usage: false` (Codex) omit each key.
  **Absent = unknown**, not zero or “plenty of room”.
- Context compaction and conversation reset start a new epoch; omit each key
  until a measurement succeeds in that epoch and withdraw the old value.
  Absent therefore means either never measured or no longer valid.
- Tool descriptions say to inspect values when needed and do not encourage
  constant viewing (avoid context anxiety; #158 comment-5384365227, P3).

`inter_agent_delivery` (issue #237 addendum) exposes the server's
recipient-local delivery ledger
`{issued_seq, acked_seq, pending_since?, lost_count?, last_loss?}`. With
`skip-v1`, `acked_seq` includes explicit losses: equal watermarks mean no
unresolved deliveries, not proof that every message started an SDK turn. The
same fields and interpretation apply to each `list_agents` entry. It is not a
local snapshot. The wrapper sends `delivery_status_request` and adds
the field only when a reply arrives. Omit each key—and treat **absent as
unknown**—for an old or incapable server, a disconnect, or a failed query.
This ledger observes delivery unconfirmed before SDK turn start; it is not a
delivery guarantee, resend queue, or failure inference.

`rate_limits` (addendum [#244](https://github.com/sakuraiyuta/kaoiro/issues/244))
returns this agent's windows as `{<window>: {status?, utilization?, resets_at?}}`.
Its `DirectoryRateLimitWindow` shape and semantics are **identical** to the
value peers read through `list_agents`.

- **This is for self-observation.** An agent told to stop work at a 7-day
  utilization threshold reads its own number here, from its host. The caller's
  own `list_agents` row carries the copy its peers see, and can be missing.
- Read values from the **host's latest snapshot**, not a server copy. The
  wrapper produces them, so the host map is at least as fresh as the directory;
  any mismatch with a peer is temporary transport delay. Keep one implementation
  path and pin **equal values** in tests (matching shape alone cannot detect a
  split).
- Reading `rate_limits` itself does **not** cause a server round trip; `whoami`
  uses host cache. Its name lookup and optional delivery-status lookup use the
  independent server requests described above; cached rate limits do not imply
  that the whole tool avoids network requests.
- A fresh Codex or Claude Code wrapper announces idle immediately, then sends
  another `state_change` when its optional account probe returns usable windows.
  An idle Codex resume first reads its rollout and uses the same probe when
  the rollout supplies no windows. Thus a zero-turn peer can have a snapshot.
  There is no idle refresh timer. Compare `resets_at` with current Unix time
  in seconds and stop trusting
  `utilization`/`status` after expiry, as specified by the `list_agents` tool
  description.
- Omit each key until the engine has reported it once. **Absent = unknown**, not
  unlimited (including a source-free or unavailable startup probe).
- Claude Code reports each per-model weekly meter the account lists as
  `seven_day_<name>` (for example `seven_day_fable`), next to the all-models
  `seven_day`. `<name>` is the meter's one-word name, lower-cased. A meter
  whose name is not one word of ASCII letters and digits is not reported.
  The value is the last observed one; it can be older than `seven_day`, so
  check `resets_at`. These windows count toward the cap of eight, after the
  canonical windows. See
  [rate-limit windows](../engines/claude-events.md#rate-limit-windows-and-per-model-weekly-meters).
- Grok attempts one [weekly account read](../engines/grok-acp.md#account-rate-limits)
  before the first `waiting_input`, even with a launch prompt. A failed read
  leaves the window absent.
- Muse reports the subscription's weekly allowance from the official no-turn
  CLI read. See [Muse weekly allowance](../engines/muse-acp.md#weekly-allowance).
- Antigravity reports an observed individual quota exhaustion in the canonical
  `seven_day` window: its terminal reset delay can span about 149 hours, which
  matches the weekly window, and using a canonical key keeps existing consumers
  interoperable. The current `result.error` shape is inferred from the CLI's
  internal log output; it has not been measured in a raw terminal stream event.
  Only the observed compact `h`/`m`/`s` reset format is accepted. If a raw event
  demonstrates another format, replace this grammar using that evidence.

## Compaction hint

Live directory rows may carry literal `compacting: true`, following the
[envelope marker contract](../protocol/envelope.md#advisory-compaction-marker).
`list_agents` preserves only literal true on live rows; malformed values,
disconnected rows and directory-only rows omit it. Absence means unknown.
Use it as an observation, never as an admission or availability decision.

## Related topics

- [Agent status line](status-line.md).
- [Send acceptance, rejection, and waiting](send-and-wait.md).
- [Delivery ledger](delivery.md).
- [Peer-routing rules](../../contributing/peer-routing.md).
- [Approval flow](../security/inter-agent-tool-authorization.md#approval-flow-permission_broker-integration).

## Input-bound reply contract

See [negotiation and comparison](reply-basis.md#negotiation-and-comparison).
