---
title: Tool authorization
status: accepted
last_updated: 2026-12-29
---

# Tool authorization

Related security topics: [Security boundaries](../../architecture/security-boundaries.md), [Security threat model](../../architecture/security-threat-model.md), [Authentication and authorization](authentication-authorization.md), [Security enforcement boundaries](enforcement-boundaries.md), [Security release audit](../../operations/security-release-audit.md).

The structural type for permission configurations is `PermissionConfiguration` in [@kaoiro/protocol](../../../protocol/src/index.ts). Per-engine inter-agent tool authorization is in [Inter-agent tool authorization](inter-agent-tool-authorization.md).

## Tool authorization — canUseTool / PermissionBroker

- The wrapper's `Options.allowedTools` (`allowed_tools` in config) lists the tools
  that run **without asking**; server / client cannot extend it. It is not a
  limit on what may run. Whether another tool reaches `canUseTool` depends on the
  permission mode: in an autonomous mode the SDK approves it itself and may not
  call `canUseTool`.

- A tool that the SDK does ask about goes from `canUseTool` →
  `PermissionBroker.decide` → a `permission_request` envelope to the dashboard
  (operator-only), then an operator allows or denies (`permission_decision`,
  operator-only relay).

- The Claude wrapper can include a [session offer](../protocol/permission-requests.md#remembering-a-tool-approval).
  It accepts only complete allow-rule suggestions. It omits the choice for
  `suppressAlwaysAllowRule`, `autoModeUnchecked`, `matchedAskRule`,
  `defaultToNo`, `dangerouslyDisableSandbox` or oversized input. If constructing
  the offer fails, ordinary one-time approval and denial remain available.
  The wrapper never changes the mode, adds a working directory or offers
  permission for edits or MCP.

  Bash and Monitor may suggest Bash or Read rules. Read, WebFetch and
  WebSearch may suggest only their own rules. An exact Bash rule must
  match the trimmed command, have a non-option argument and contain
  neither a lone `-` argument nor a star. Leading assignments (`NAME=…`, `NAME+=…`)
  disqualify exact rules. The argument check strips quotes and backslashes
  before splitting on whitespace. A prefix must end with a space
  and a single star and differ from the command. The operator sees the
  prefix without that suffix. Read requires an absolute directory rule
  (`//path/**`) without other patterns or backslashes. Root, home and
  ancestors of home are excluded, both as written and after resolving
  symlinks. Both paths must resolve. WebFetch requires `domain:` followed
  by ASCII letters, digits, dots or hyphens. WebSearch has no content.

  The broker checks the ID before consuming the pending request. The host
  checks its own copy again and rebuilds the update locally. An independent
  tool check at this point accepts only Bash, Read, WebFetch and WebSearch.
  It protects kaoiro approvals even if the offer builder mistakenly includes
  an MCP rule. Only WebSearch may omit rule content. The offer builder
  validates the content itself.
  See [ADR-0094](../../adr/0094-session-tool-approvals.md).

- Broker timeout is `permission_timeout_ms` in wrapper config; when unset it waits
  indefinitely (SDK default), avoiding accidental denial when no operator is
  present ([ADR-0022](../../adr/0022-pending-permission-authoritative-source.md)).

- Claude's tool gate remains `allowedTools` / `canUseTool`. Codex's selected
  sandbox/network policy may change through the operator-only `set_permission`
  control; approval stays `never` on a non-opted-in app-server
  persona. Selection is not an immutable launch-time
  ceiling ([ADR-0033](../../adr/0033-permission-model-dual-axis.md) F3).
  On the app-server backend with the approval opt-in
  ([ADR-0064](../../adr/0064-codex-app-server-approval-requests.md)), the
  operator may select `untrusted` or `on-request`; Codex's command and
  file-change approval requests then reach the same broker as an
  operator-only dialog (`codex:command_execution` / `codex:file_change`). A
  direct child's request uses `codex:subagent:command_execution` or
  `codex:subagent:file_change`; parent completion or abort declines a pending
  child request. Operator decisions and configured deadlines also write answers.
  An accepted request is a one-off escalation, not a policy change.
  Antigravity Stage B0 permission switching was implemented on 2026-09-18
  (`f1356d96`, permission sync in `9e1d9960`, reconnect ceiling check in
  `15cfd94a`). With all three launch ceilings and permission-sync support,
  sandbox / approval / network selections can change at the next execution
  boundary; the server and wrapper both enforce the launch ceilings
  ([ADR-0057](../../adr/0057-antigravity-adapter.md) F4c). Each turn captures
  the selected cell once for its launch flags, mode and relay; a cell `agy`
  cannot run is refused at capture
  ([ADR-0080](../../adr/0080-antigravity-native-permissions.md)).

## Permission configuration control

`set_permission` requires a currently authorized operator/admin client socket.
Wrapper and runner credentials do not grant this operation. Resolve the actor
from the authenticated socket's user principal; never accept an actor, role, or
revision supplied in the command body. Audit records contain the principal ID,
not a token, cookie, or OAuth credential.

Server validation requires a connected current wrapper, advertised
`supports_permission_switch`, a known raw configuration baseline, valid fields,
and no pending session reset. Busy execution is allowed. The wrapper validates
the relayed configuration independently. Unsupported engines reject without
changing their configuration. Antigravity advertises switching only when all
three launch ceilings are present and permission sync is supported; legacy
configurations without that advertisement retain launch-fixed behavior.
Confirmation UI is not required for widening. Audit acceptance and observation
in the operator-only lifecycle
timeline; recording remains best-effort. See the complete
[permission contract](../protocol/permission-requests.md#permission-changes-at-an-execution-boundary).

## Antigravity permission asks and customization tree

For the `antigravity` engine the approval decision comes from `agy`'s own
permission controls ([ADR-0080](../../adr/0080-antigravity-native-permissions.md)).
The wrapper chooses the session mode and `--sandbox` from the kaoiro cell,
and `agy` asks through ACP `session/request_permission`; the wrapper answers
or relays the ask to the operator.

| Boundary | Mechanism | Implementation | On failure |
|---|---|---|---|
| `agy` child → wrapper | ACP `session/request_permission` on the generation's own connection. The relay answers only a live call first seen in the open prompt window: `allow_once` for the wrapper's own tools (`mcp_kaoiro_*`, or `call_mcp_tool` naming server `kaoiro`) when the ask's own line carries `args` equal to its `rawInput`, `reject_once` under `never`, otherwise the operator's decision | `wrapper/antigravity/src/permission_relay.ts`, `permission_evidence.ts`, `host.ts` | Another session, an unknown or retired call, one whose name, server or tool changed, a closed window, a latched stop, a missing option or a late answer → `cancelled`; a native rejection or cancellation ends `agy`'s turn |
| wrapper → operator | `PermissionBroker` → `permission_request` (operator-only) → `permission_decision` (operator-only relay) | shared with the Claude path above | unchanged |
| `agy` child → Stop hook | A Stop-only `.agents/hooks.json` in a new 0700 `mkdtemp` tree per generation, discovered through `--add-dir`; before each spawn the wrapper reads `agy`'s own hook list (`agy -p /hooks`) and requires exactly the managed Stop registration and no other enabled Stop hook | `customization.ts`, `checkHookList` | Start fails with `antigravity_hooks_refused:<reason>` (`registration_mismatch`, `foreign_stop_hook:<source>`, `timeout`, `nonzero_exit`, `invalid_json`, `spawn_failure:…`) |
| Stop hook → wrapper | Per-generation unix socket inside a 0700 `mkdtemp` dir; per-spawn nonce carried in the hook's environment. Distinct from the HTTP `ToolHost` below, with its own secret | `hook.ts` → `hook_gate.ts` | Any failure answers `{}`, which lets `agy`'s loop end; a request of any other event is refused |

- The nonce rejects an unrelated same-uid process that guessed the socket
  path. It is not a defence against the agent itself, whose shell inherits
  the socket path and the nonce; the socket only holds a prompt open for
  background work.
- The **execution-capability ceiling** for this engine is the sandbox ×
  approval × network cell, mapped onto `agy`'s mode and sandbox, under the
  host's immutable launch ceiling. It is local configuration and the server
  cannot widen it, as the MUST below requires. Cells with no native
  counterpart are refused. The mode and the sandbox are `agy`'s rules, not a
  boundary against the model
  ([enforcement boundaries](enforcement-boundaries.md#antigravity-engine--agys-own-controls-decide)).
- kaoiro's own tool surface rides the shared HTTP `ToolHost`
  (`wrapper/agent-common/src/toolhost.ts`, [ADR-0078](../../adr/0078-antigravity-over-acp.md)):
  an MCP server on `127.0.0.1` that each `agy` process reaches with a bearer
  minted for that process. The relay allows a registered tool's ask without
  a dialog, in the `mcp_kaoiro_*` form (`agy` 1.5.25) or the
  `call_mcp_tool` form naming server `kaoiro` (1.5.26), when the ask's own
  line carries `args` equal to its `rawInput`. Any other ask follows the
  cell once it passes the relay's earlier checks, which cancel it otherwise
  ([the relay](../engines/antigravity-tools-permissions.md#the-relay)). The host is reachable from the agent's own
  shell and exposes only tools that agent already holds, so it is not a
  privilege boundary. (Codex keeps its own unix-socket tool host and bridge.)
- The customization tree is wrapper-owned and made anew for each
  generation: 0700 `mkdtemp`, its root identity recorded, verified without
  following links when each input settles, removed after the generation
  exits only while its root is unchanged, with stale `kaoiro-agy-*`
  directories swept at startup after a SIGKILL. A changed tree fails that
  input.

## Constraints (MUST)

- MUST: State the execution-capability ceiling form for every engine recorded
  here (SDK allowlist / operator-selected OS policy / wrapper policy table).
  Distinguish a mutable selected policy from an immutable ceiling. An engine
  whose gate is enforced only by the wrapper must fail closed on a verification
  failure — there is no engine-side backstop to fall back on. No bundled
  engine is gated only by the wrapper today; Antigravity relies on `agy`'s
  own controls ([ADR-0080](../../adr/0080-antigravity-native-permissions.md)).
- MUST: permission waits are **unlimited** by default, matching the SDK (Promise remains
  pending). Finite timeout is wrapper opt-in and then fails closed with deny ([ADR-0022](../../adr/0022-pending-permission-authoritative-source.md), issue #60).
