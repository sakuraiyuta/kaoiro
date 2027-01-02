---
title: Security enforcement boundaries
status: accepted
last_updated: 2027-01-02
---

# Security enforcement boundaries

Related security topics: [Security boundaries](../../architecture/security-boundaries.md), [Security threat model](../../architecture/security-threat-model.md), [Authentication and authorization](authentication-authorization.md), [Tool authorization](tool-authorization.md), [Security release audit](../../operations/security-release-audit.md).

## Constraints

- MUST: Accept instructions and approvals only from the operator role
  ([operator-only
  inbound](authentication-authorization.md#operator-only-inbound-handle_in)).
- MUST: Deliver response logs (`log`/`result`) only to the operator role
  ([ADR-0012](../../adr/0012-response-display-and-dashboard-scope.md)).
- MUST: Deliver envelope `ext` (statusline metadata: cwd / model / context /
  rate_limits / slash_commands / future additions) only to the operator role
  (#46; remove it for viewers on every type). The one exception is the fixed
  safe projection of `ext.delivery_policy` (policy, revision, applied
  revision, confirmed, pending, wrapper support and the three mechanism
  enums; `ViewerAgentProjection.policy_only/1`), which viewers see without
  action controls ([delivery controls](../ui/delivery-controls.md)).
- MUST: Send a viewer only the listed outer envelope keys
  ([output gate](authentication-authorization.md#role-based-output-gate-adr-0021)).
  `session_id` is not one of them, and a new outer key is operator-only until it
  is added to the list
  ([issue #2013](https://github.com/sakuraiyuta/kaoiro/issues/2013)).
- MUST: Treat [client declarations](../protocol/channels.md#connected-clients)
  as untrusted. Filter them from join logs. Only an operator or admin may
  read the list. Never broadcast it or use declarations for authorization,
  routing or agent instructions. The one approved exception
  ([issue #2026](https://github.com/sakuraiyuta/kaoiro/issues/2026)): a
  successful panel tool reply may carry one boolean the server computed from
  the last instructing client of the caller's room
  ([contract](../inter-agent/rooms.md#what-the-operators-client-draws)).
  Anything else a declaration could tell an agent needs a new decision.
- MUST: Viewer delivery uses an **allow-list model**. Of `agents:lobby` events
  / envelope.types, only those explicitly declared for viewer delivery reach
  viewers. Undeclared types are removed completely for viewers (fail closed;
  [ADR-0021](../../adr/0021-role-information-disclosure-policy.md)).
- MUST: Send a viewer an open conversation only when every participant is an
  agent it may see (the set `rooms_snapshot` is built from, before the frame
  budget cuts it), and only as `participants`, `turns`, `tokens` and
  `started_at`: never the text, title, `conversation_id`, work, end
  reason or last speaker ([issue #536](https://github.com/sakuraiyuta/kaoiro/issues/536)).
  An unchanged view sends nothing. That an agent or a conversation exists is not
  treated as a secret: a viewer may infer hidden activity from exact timing or
  from a delay during a fault. Hiding rooms from viewers
  ([issue #1073](https://github.com/sakuraiyuta/kaoiro/issues/1073)) has to
  decide this again.
- MUST: Remove the `permission_request` envelope completely for viewers.
  Deliver a synthetic `state_change(waiting_permission)` (`payload={}`, no
  `ext` beyond that delivery-policy projection) to viewers in its place for
  grid consistency
  ([ADR-0021](../../adr/0021-role-information-disclosure-policy.md)).
- MUST: **Agent-to-agent disclosure also uses an allow-list model**. The peer
  directory (`directory_request`) is a **separate implementation and path**
  from viewer delivery; one allow list does not protect the other. Expose only
  explicitly enumerated fields in `directory_entry`; drop unknown nested `ext`
  keys by projecting to canonical keys (ADR-0021 F6, #150). When adding a peer
  directory field, explicitly decide whether **agent disclosure is needed**, as
  is done for viewer delivery.
- MUST: Only `AgentsChannel` may subscribe directly to `agents:lobby` (#27).
  `WrapperChannel` broadcasts every envelope, including log/result tool I/O,
  in plaintext to that topic; `AgentsChannel.handle_out`
  (`sanitize_envelope_for/2`) applies role filtering per subscriber. Therefore,
  a process newly subscribing to that topic (a monitoring hook, future feature,
  or test) must apply an equivalent role gate at the subscriber. #27 evaluated
  a separate operator-only PubSub topic but rejected it because the current
  sole subscriber is `AgentsChannel` and there is no practical harm; this
  invariant substitutes for defense in depth.
- MUST: A wrapper does not change its `allowedTools` / `canUseTool` settings in
  response to a server instruction (the execution-capability ceiling is local
  configuration).
- MUST: Mid-session `set_permission` is an explicit operator-only control
  (operator decision, 2026-09-06), including widening sandbox/network access.
  Derive its audit actor from the authenticated client socket and record both
  requested and observed changes in the ADR-0055 best-effort lifecycle timeline.
  No confirmation UI or audit-fsync acknowledgement is implied.
  Codex enforces the selected policy through its OS sandbox where enabled;
  changing that policy is explicitly authorized operator control, not
  preservation of the launch-time ceiling. An opted-in Codex app-server
  persona may also run with approval `untrusted` or `on-request`
  ([ADR-0064](../../adr/0064-codex-app-server-approval-requests.md)); each
  escalation Codex asks for is an operator-only approval through the broker,
  and a request that is not shown to the operator is answered `-32601` or
  left unanswered, never accepted. In particular, selecting
  `danger-full-access` does not retain the preceding sandbox restriction.
  This does not authorize changing `allowedTools` / `canUseTool` through the
  server. Antigravity Stage B0 switching was implemented on 2026-09-18
  (`f1356d96`, permission sync in `9e1d9960`, reconnect ceiling check in
  `15cfd94a`). It requires all three launch ceilings and permission-sync
  support; the server and wrapper clamp selections before the next turn
  captures its policy (ADR-0057 F4c). Legacy configurations without the
  capability remain launch-fixed. Enforcement of a selected policy and an
  immutable ceiling are separate guarantees.
  An accepted widening request survives a wrapper crash: the runner may restart
  with a narrower launch configuration, then permission_sync supplies the saved
  operator selection before the first exec. This is delayed application of an
  authenticated operator request, not an autonomous choice to widen. The launch
  configuration is not a rollback or revocation of that saved request.
  On Antigravity, `reset_session` and `switch_session` compare resume snapshots
  with the pinned `entry.permissionCeiling`; an over-ceiling snapshot is
  refused outright, never silently clamped or relaunched at a narrowed value.
  The runner reports `permission_ceiling_conflict` with the offending axis
  (current value vs. ceiling) instead (issue #397). For `network_access`, both
  the snapshot value and ceiling are first mapped through the sandbox's
  effective rule: full access forces true, and read-only and workspace-write
  force false, since workspace-write with network is a refused cell. The raw pinned
  `max_*` values remain stored and relayed, and spawn-time validation continues
  to check the raw launch values. This keeps resume validation on the same
  effective basis the wrapper reports without changing operator configuration.
- MUST: Permission display and resume snapshots distinguish requested/submitted
  configuration from observed effective policy. Unknown execution outcomes do
  not establish rollback, even to a narrower value. A failure after policy
  confirmation must not undo it; no automatic transition may widen permissions.
- MUST: Limit resume target session_id to one that exists beneath the cwd bound
  to that agent (reject resume to another cwd/arbitrary path,
  [ADR-0014](../../adr/0014-session-resume-and-restore.md)).
- MUST: Deliver JSONL metadata when summoning a session only to the operator
  role.
- SHOULD: Separate operator tokens from viewer tokens and minimize their
  distribution.

### Matter records

Only operators and admins may list or change [matters](../inter-agent/matters.md).
The channel resolves the live role for requests. Both baseline and
intercepted live pushes check the joined role, with disconnect on
revocation. Viewers receive no capability, contents or availability.
Matter data never affects routing.

An agent may read the title and goal of the open matter in its own room on a
join that negotiated `sheet_matter: "v1"`. The server takes the room from its
own membership record and checks the binding, revocation and room again
before the reply. Requests cannot name a room or matter.

### Rooms

- MUST: Decide the same-room rule on the server, from the server's own
  membership record. A room named by a **wrapper** — in a payload or in
  `ext` — is never read
  ([rooms](../inter-agent/rooms.md#the-same-room-rule)). It governs
  inter-agent messages and the director-requested peer session reset
  ([issue #1078](https://github.com/sakuraiyuta/kaoiro/issues/1078)); for the
  reset it is checked once, after authority, as the reset paragraph below
  states.
- MUST: Gate room management (`create_room`, `rename_room`, `delete_room`,
  `set_room_representative`, `move_agent` and the two previews) on the operator role at the channel
  entry, and likewise the `room_id` of a launch — the one request whose room
  the server does read, because it comes from the operator rather than from
  an agent ([ADR-0073](../../adr/0073-initial-room-at-launch.md),
  [issue #1081](https://github.com/sakuraiyuta/kaoiro/issues/1081)). It is
  consumed by the server and never forwarded to the runner or the wrapper.
- MUST: Check the live role again before sending the choice in a reply.
  Send room snapshots only while the live and joined roles match.
  Representatives are display metadata. They grant no authority over
  messages, resets or work and never appear on viewer or agent routes.
- Rooms prevent a message from reaching the wrong team. They are not a
  boundary against a hostile agent: when the store cannot be read at start,
  every agent is in the lobby.
- Per-pair permissions
  ([issue #189](https://github.com/sakuraiyuta/kaoiro/issues/189)) combine
  with rooms by AND. A pair permission never allows a send across rooms, and
  a shared room grants no pair permission. Operator and admin controls are
  not subject to rooms.
- A viewer reads every room's name, and memberships only for the agents in
  its own snapshot. It never receives message bodies or directory-only
  identities through rooms.

### Session-reset control (`/new` / `/clear` / `/reset`, phase-17)

`session_reset` is a high-privilege operation through which an operator, or an
agent itself after per-request permission_broker approval, can forcibly restart
an agent's execution environment (fresh wrapper spawn + discarding the old
session; reapply model / effort / permission_mode / sandbox / network_access at
their final effective values from phase-15 D8). Because overuse can lose work
in progress or amount to DoS, **six layers of defense** protect the authority
boundary ([ADR-0036](../../adr/0036-session-lifecycle-commands.md)).

- **Origin and approval verification**: An operator-originated
  `AgentsChannel.handle_in("session_reset", ...)` begins, as before, with
  `require_operator/1`, so a viewer is forbidden. An agent's own
  `WrapperChannel.handle_in("session_reset_request", ...)` affects only that
  agent bound to the wrapper topic and is sent only at completion of that turn,
  after per-request permission_broker approval of the `request_session_reset`
  tool — reached through canUseTool on Claude, and through the wrapper-side
  `operatorApprovalGated` handler inside the bridge tool call on Codex
  ([ADR-0043](../../adr/0043-agent-initiated-session-reset.md), 2026-09-14
  amendment). Both routes end in the same broker and the same operator-only
  `permission_decision` relay. The one path originated by another agent is
  the director-requested reset ([ADR-0068](../../adr/0068-director-requested-peer-session-reset.md)):
  `WrapperChannel.handle_in("peer_session_reset_request", ...)` is accepted
  only on a `work_control` connection, authorized solely from the
  server-owned work record (active grant, requester = director, target =
  assignee, requester ≠ target, authority epoch match; every **authority**
  failure is the single word `reset_not_authorized`), and then runs the same
  capability / state / cooldown / pending-lock gates as the operator path
  through the same per-agent `AgentAcceptance` choke point, plus
  `agent_in_conversation`, plus the same-room rule. Rooms are checked after
  authority and immediately before the acceptance lock, so the state /
  cooldown / pending-reset gates inside that lock run after them: a target
  that is both busy and in another room answers `room_mismatch`. They answer
  `room_mismatch` or `rooms_unavailable` - never `reset_not_authorized`,
  because the grant is still valid
  ([rooms](../inter-agent/rooms.md#the-director-requested-peer-session-reset),
  [issue #1078](https://github.com/sakuraiyuta/kaoiro/issues/1078)). The
  requester's own tool approval follows the same class as
  `request_session_reset`.
- **Capability advertisement**: The wrapper adapter stamps
  `ext.session_capabilities.supports_session_reset` - `session_reset_modes`
  directly after spawn. An unstamped / false / true+empty modes value fails
  closed: the dashboard Composer intercept does not fire, and the server relay
  rejects with `unsupported_session_reset`. Engine-name testing is forbidden;
  the adapter's advertisement is SoT (inheriting
  [ADR-0034](../../adr/0034-session-capabilities-advertisement.md) F2).
- **Host binding (exact match)**: In `RunnerChannel.session_reset_result`,
  require exact `AgentId.host_id_from(agent_id) == host_id`. This strictly
  inverse-computes ADR-0024 D3's `<host_id>.<rand>` allocation and prevents a
  **nested-prefix spoof** where a host_id containing a dot lets a different
  host's agent_id impersonate it through naïve `starts_with?`.
- **reserved_session_command rejection**: If an old / external client sends
  text whose first whitespace-delimited token is `/new`, `/clear` or `/reset` to
  `send_instruction` (with or without arguments, and with or without
  attachments), the server handler rejects it
  loudly as `reserved_session_command` at its start and never passes it to the
  engine (defense in depth rather than relying only on client-side
  interception). The token match is exact and case-sensitive, and the
  whitespace is the JavaScript `\s` set: the Claude Code CLI runs a slash
  command from that first token and reads the rest as arguments (`/reset now`
  is `/clear` with an argument), so the token alone decides. `/resetx` and
  `/Reset` pass as ordinary text. Attachments do not exempt an instruction:
  the wrapper puts the text after them and the CLI reads the last text block
  as the command. The dashboard's intercept drops the arguments, and refuses
  such a token while files are staged instead of dropping the files.
- **Reserved-token vocabulary (where the copies live)**: the dashboard's check
  is `reservedSessionResetMode` in `dashboard/src/lib/protocol.ts`, called by
  both `shouldInterceptAsSessionReset` and the `AgentDetail` capability guard.
  The server keeps its own `@reserved_session_commands`
  (`agents_channel.ex`) as the independent enforcement boundary above. A drift
  between the two shows up as a reserved token reaching the engine, or as a
  dashboard guard that never fires — change them together.
- **SessionResets pending lock**: `check_and_acquire/5` atomically verifies
  lock existence + KaoiroState (`idle`/`waiting_input`) - dispatch-cooldown in
  one `handle_call` (the TOCTOU core of ADR-0036 F6). While a reset is pending,
  reject instruction / set_model / set_effort / refresh_models /
  set_permission_mode / set_permission /
  **resume_session** all with `session_reset_pending` (`resume_session` was
  added after race analysis during the 2026-07-12 ε implementation found it
  omitted from ADR-0036 F2's list). The two-second dispatch cooldown protects
  against asynchronous state-report lag (closing the race from instruction
  dispatch to the arrival of wrapper state_change).
- **Viewer information boundary**: Broadcasts of `session_reset_started` /
  `session_reset_completed` / `session_reset_failed` are operator-only through
  `intercept` + `handle_out` (the origin / reason of `session_reset_started`
  also does not reach viewers). On the viewer side, sanitize the
  `session_boundary` envelope payload to `{"mode"}` only (request_id /
  previous_session_id / to_session_id are invisible to viewers, inheriting
  [ADR-0021](../../adr/0021-role-information-disclosure-policy.md) + ADR-0036 F3).

### Antigravity engine — agy's own controls decide

The `antigravity` engine runs one `agy acp` process per prompt with `agy`'s
own permission controls on: a session mode and `--sandbox` chosen from the
kaoiro cell, and `session/request_permission` asks that the wrapper relays
to the operator ([ADR-0080](../../adr/0080-antigravity-native-permissions.md)).
Threat 1 (instruction = remote tool execution) keeps its blast radius, and
what bounds it is `agy`'s own decision for each call. The cell mapping and
the relay are in
[antigravity tools and permissions](../engines/antigravity-tools-permissions.md).

- **The mode and the sandbox are not a boundary against the model.** In
  `auto`, `agy` approved a `BypassSandbox` command by itself in 2 of 3
  measured attempts, and some tools ran without asks. A defect in `agy` that
  runs a tool without its own checks is not detected by kaoiro, as for the
  other engines. The envelope carries `ext.permission.enforcement =
  "advisory"` and the dashboard badges it, so an identical-looking two-axis
  badge never implies the Codex guarantee
  ([ADR-0033](../../adr/0033-permission-model-dual-axis.md) F1).
- **Only live asks are answered.** The relay answers an ask only for a call
  first seen in the open prompt window, before a stop, and still live; an
  answer that arrives after the call or the turn moved on is `cancelled`. A
  denial ends `agy`'s turn. Under `never` every ask except kaoiro's own
  tools is rejected without the operator.
- **Refused cells never run.** `read-only` with `never`, `workspace-write`
  with network, `local` and `on-failure` have no native counterpart; an
  input captured on one fails before any process starts, and the server
  keeps the operator's selection instead of falling back on its own.
- **kaoiro tools ride a per-generation bearer.** Each `agy` process reaches
  the kaoiro tools on the wrapper's HTTP tool host with a bearer minted for
  that process; the relay allows a registered tool's ask without a dialog,
  in the `mcp_kaoiro_*` form of `agy` 1.5.25 or the `call_mcp_tool` form of
  1.5.26 naming server `kaoiro`, when the ask's own line carries `args`
  equal to its `rawInput`. Any other ask follows the cell once it passes
  the relay's earlier checks, which cancel it otherwise
  ([the relay](../engines/antigravity-tools-permissions.md#the-relay)).
  A server named `kaoiro` in `agy`'s own settings refuses the start; other
  sources of that name are a known gap
  ([known limitations](../engines/antigravity-tools-permissions.md#known-limitations)). The tool host closes when the process is retired, so a
  stored bearer authorizes nothing afterwards. The tools are the ones that
  agent already holds; the bearer grants no new capability.
- **`agy`'s home holds conversations and the running process's bearer.**
  `agy` stores each conversation, including the tool host's bearer, under
  its own home, and a subagent's transcript is readable there
  by its parent. That home must not be shared with other agents or users.
- **Hook files are writable by the model, and kaoiro only detects changes
  to its own tree.** In `auto` and `accept-edits` the model can write hook
  files without asks, and a planted `PreToolUse` hook ran outside the
  sandbox (measured). Each generation gets a new customization tree holding
  only kaoiro's Stop hook; a change found when the input settles fails that
  input. A planted Stop hook refuses the next start; a planted `PreToolUse`
  hook in the workspace is not detected.
- **Operator guards fail open.** Guards run as `agy`'s own user-level
  hooks: an explicit deny holds, but a guard that crashes or times out lets
  the call run (measured).
- **Tool-input disclosure has a wider surface.** Threat 3 applies as
  before, with the tool arguments carrying command lines and absolute paths
  into the operator dialog unmasked (tool-input masking remains a future
  item in the table above).
- **Prompt disabling is scoped to the wrapper's own child process.** The
  `--dangerously-skip-permissions` flag, used only for `danger-full-access`
  with `never`, was measured to affect only that process
  ([ADR-0057](../../adr/0057-antigravity-adapter.md) Q1); kaoiro never writes `toolPermission` into
  the host's `agy` settings, so the operator's own interactive `agy`
  sessions keep their prompts. Any future change that needs a host-wide
  setting is a threat-model change, not a deployment note.

## Child process environments

[Issue #571](https://github.com/sakuraiyuta/kaoiro/issues/571) child commands use one closed environment builder. Privileged profiles
search the current Node directory and `/usr/local/bin:/usr/bin:/bin`. The build
profile's sole caller, `with-build-identity.mjs`, preserves a nonempty supplied
`PATH` exactly so pnpm, version-manager shims and nested compiler commands use
the selected toolchain; an absent or empty `PATH` uses the fixed search path.
Other environment keys remain allow-listed. Git/SSH children exclude loader settings,
arbitrary Git environment settings, and HTTP tokens. Only gh receives its HTTP credential;
Actions Git receives an explicitly constructed authorization header. User-manager
connection keys, runner settings and build identity fields are carried only by
their corresponding profiles. Privileged release commands require tools in
their fixed search path or at the explicitly configured absolute path.

`with-build-identity.mjs` builds the Git child environment once before it
reads the source identity, and reports a failure (for example no resolvable
home directory) as `child environment unavailable`. That preflight result is
discarded; each child builds its own environment. Errors thrown while building
a child environment must not contain environment values, because the
coordinator's stderr can reach public CI logs. Only an unbuildable environment
is named this way: a missing `git` or a damaged repository still reads as
`source revision or dirty state changed`, and `computeBuildIdentity` still
degrades to an `unknown` identity for dev builds.
