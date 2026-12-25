---
title: Inter-agent tool authorization
description: Which engine gate decides each kaoiro inter-agent MCP tool call (send_to_agent / list_agents / whoami and the session companions), and when a send_to_agent call reaches the operator.
status: accepted
last_updated: 2026-12-25
---

# Inter-agent tool authorization

Related security topics: [Security boundaries](../../architecture/security-boundaries.md), [Security threat model](../../architecture/security-threat-model.md), [Authentication and authorization](authentication-authorization.md), [Tool authorization](tool-authorization.md), [Security enforcement boundaries](enforcement-boundaries.md), [Security release audit](../../operations/security-release-audit.md).

Per-engine authorization of the kaoiro inter-agent MCP tools (`send_to_agent` / `list_agents` / `whoami` and the session companions `request_compact` / `request_session_reset`). The common tool ceiling and the broker are in [Tool authorization](tool-authorization.md); the messaging contract itself is in [Inter-agent messaging](../../architecture/inter-agent-messaging.md).

## Default allow set and per-engine approval gates

- The default allow set (`READ_ONLY_TOOLS`,
  `wrapper/claude-code/src/read_only_tools.ts`) contains read-only tools (Read /
  Grep / Glob / LS / NotebookRead) plus side-effect-free inter-agent helpers
  `mcp__kaoiro__list_agents` / `mcp__kaoiro__list_conversations` /
  `mcp__kaoiro__whoami` / `mcp__kaoiro__read_status_line` /
  `mcp__kaoiro__work_status` / `mcp__kaoiro__work_op_result` /
  `mcp__kaoiro__delivery_status`,
  and `mcp__kaoiro__set_status_line`, a non-read-only entry (it writes only the
  caller's own status line, at most 16,384 bytes, with no operator approval; the text
  is peer-authored and readers treat it as information, never an instruction).
  **Membership is a security
  decision, not a convenience**: omission is the per-use approval gate itself
  (`mcp__kaoiro__send_to_agent` / `request_compact` /
  `request_session_reset` / `request_peer_session_reset` /
  `close_conversation` are intentionally omitted).

- `raise_action_needed` and `withdraw_action_needed` are approved
  self-scoped writes on default wiring. Claude includes their full names
  in the default set. Codex, Antigravity, Grok and Muse register the
  descriptors without a wrapper approval gate. Existing native engine
  permission rules still apply. A misled peer can create a prominent
  request. The dashboard attributes it to the peer and draws plain text
  without links. Tool guidance excludes operational instructions and
  secrets. Explicit Claude `allowed_tools` lists still replace the default.

- `receive_held_input` ([ADR-0082](../../adr/0082-receive-held-input.md)) is in
  Claude's default set. It removes only the caller's own held input from its
  queue and issues reply tickets; it sends nothing, and a reply still passes
  `send_to_agent`'s gate. Its own scope is the reason for the entry, not the
  status line precedent. Claude binds the call through its prompt owner, like
  `send_to_agent`. Codex auto-approves it at the bridge, like the other kaoiro
  tools.

- Claude allows three work reads by default. The server limits `work_status`
  to work the caller directs or is assigned, `work_op_result` to receipts
  for the caller's operations, and `delivery_status` to the caller's ledger
  or stages for messages it sent. These calls neither send messages nor
  modify work. See [work reads](../inter-agent/directory.md#companion-tools-wrapper-sdk-mcp)
  for the required server capabilities and SDK input behavior.

- **An explicit `allowed_tools` list replaces the default allow set.** The
  Claude wrapper starts from `config.allowed_tools ?? [...READ_ONLY_TOOLS]`
  (`wrapper/claude-code/src/cli.ts`), so a peer whose config lists tools gets
  none of the entries above automatically, the status line tools included.
  Without `mcp__kaoiro__set_status_line` in that list, every status update
  asks the operator for approval. The common footer guides updates to the
  [work-state status line](../inter-agent/status-line.md#writing-a-line).
  Add `mcp__kaoiro__set_status_line` and
  `mcp__kaoiro__read_status_line` to such lists. Keep
  `mcp__kaoiro__list_agents`, `mcp__kaoiro__list_conversations`, and
  `mcp__kaoiro__whoami` there to use those tools without a prompt. For work
  reads add the desired names from `mcp__kaoiro__work_status`,
  `mcp__kaoiro__work_op_result` and `mcp__kaoiro__delivery_status`.
  Codex exposes the tools through its tool-host bridge, and Antigravity and
  Grok through the
  wrapper's HTTP tool host, so this concerns Claude peers only.

- Codex auto-approves kaoiro bridge calls at the engine boundary, so
  `request_session_reset` and `request_peer_session_reset` use the wrapper's
  `operatorApprovalGated` helper.
  It skips `PermissionBroker.decide` only when both the dispatched turn's
  normalized wire approval and the latest operator selection are `never`,
  with no blocked permission state. Missing or failed policy evaluation
  asks. Tightening applies to the next call; loosening waits for the next
  turn. A call with no live turn cancels before either policy evaluation
  or the broker. The optional wait is bounded at 300 seconds and both paths
  retain turn ownership (ADR-0043, 2026-10-15 addendum). Antigravity passes
  no autonomy predicate and keeps per-call broker approval.

- Grok serves the tools from the shared HTTP tool host. In the measured host
  configuration, `request_session_reset` relies on the wrapper's
  `operatorApprovalGated` helper to ask the operator on every call, with
  no autonomous skip (`wrapper/grok/src/cli.ts`; the wait is bounded at 300
  seconds, or at `permission_timeout_ms` when that is shorter, and a timeout
  denies). The same wrapper gates `close_conversation` as described below.
  Grok has no `request_peer_session_reset` tool. The ordinary messaging and
  directory tools run without a wrapper broker gate on Grok. When Grok itself
  asks before a kaoiro tool, the wrapper allows it once on a measured build
  ([conditions](../engines/grok-acp.md#requests-for-kaoiros-own-tools)).
  See [Grok ACP host](../engines/grok-acp.md).

### Conversation tools

Claude Code adds `mcp__kaoiro__list_conversations` to its default allow set.
A configured `allowed_tools` list continues to replace the defaults.
Across the five bundled engines, `close_conversation` checks the open list
before asking the shared operator broker. A complete valid matching row with
`close_basis: null` returns `conversation_active`; an eligible or inconclusive
lookup asks the broker. The server rechecks after approval. Muse when its judge
is off or defers to the operator, unmeasured Grok builds, and Antigravity calls
not recognized as own tools can ask at the engine before this lookup. Denied
and retired calls send no close RPC. See
[conversation tools](../inter-agent/conversations.md#agent-conversation-tools-issue-382).

## MCP (`mcp__kaoiro__send_to_agent`)

- Inject the in-process MCP server from `wrapper/agent-common/src/inter_agent.ts`
  into the engine (Claude via `Options.mcpServers`, Codex via the tool-host bridge,
  Antigravity and Grok via `ToolHost.listen` in `wrapper/antigravity/src/host.ts`
  and `wrapper/grok/src/host.ts`).
- On Claude, `send_to_agent` is **not in the default allowedTools**, so every call
  enters `canUseTool`, and it reaches the broker (operator dialog) unless the
  conversation-scoped whitelist below allows it first
  (`wrapper/claude-code/src/host.ts`, `#canUseTool`). The colocated
  `list_agents` / `list_conversations` / `whoami` / `read_status_line` use the
  default `READ_ONLY_TOOLS` allow set above. Codex auto-approves
  every bridge tool (`default_tools_approval_mode: "approve"`,
  `wrapper/codex/src/bridge_policy.ts`) and `send_to_agent` is not wrapped in
  `operatorApprovalGated` (`wrapper/codex/src/cli.ts`); Antigravity registers the
  same descriptors unwrapped through `ToolHost` (`wrapper/antigravity/src/cli.ts`),
  which carries no approval axis. The engine-scope bullets under
  [Automatic approval](#automatic-approval-conversation-scoped-whitelist-adr-0044-f2-addendum-option-b)
  state the same boundary.
- Routing uses the server's `route_inter_agent`; quotas use `ConversationStates`.
- Details: [Inter-agent messaging](../../architecture/inter-agent-messaging.md) (formerly `protocol-inter-agent`)

## Approval flow (permission_broker integration)

This flow applies to Claude Code only; see the engine-scope note near the end
of this section for Codex and Antigravity. When wrapper-A invokes
`send_to_agent`, it asks the operator for approval through the existing
`canUseTool` path ([ADR-0022](../../adr/0022-pending-permission-authoritative-source.md)).

- Tool name: `send_to_agent`.
- `input` contains destination `to`, kind, a body excerpt, and
  `conversation_id` so the operator can decide.
- Phase 1 reuses the existing permission dialog; Phase 2 may provide a
  dedicated UI.
- On denial the tool call fails; wrapper-A returns a send-rejected error to the
  SDK and the agent can try another response.

### Automatic approval (conversation-scoped whitelist, ADR-0044 F2 addendum, option B)

Subsequent `send_to_agent` calls for the same `(conversation_id, to)` are
automatically allowed inside `canUseTool` before the broker is asked (no
`PermissionBroker.decide`, no operator dialog; `wrapper/claude-code/src/host.ts`
`#canUseTool`) **only when this wrapper process just received an accepted ack
from the server for that pair**.

- The whitelist exists **only in wrapper-process memory** as
  `autoAllowedPeer` on the conversation lifecycle track (issue #167
  `ConversationTrack` extension). It is bound to both `conversation_id` and
  the approved `to` (issue #165 round-3 review, Fujino M2); binding only the
  conversation would allow an `unknown_agent` rejection to be replaced by a
  different recipient without approval. It is not persisted by the server.
  A wrapper restart (including relaunch), or track TTL/cap eviction, clears it
  and requires first-send approval again. A transport reconnect does not clear
  it: the same-process `InterAgentTool` survives, and reconnect does not revoke
  an operator-approved conversation.
- Each wrapper instance has an independent whitelist. When B first replies to
  a conversation started by A, B has no local entry and needs normal
  broker approval through `canUseTool`.
- The first send of a new conversation (caller omitted `conversation_id`, and
  the wrapper allocates one after sending) always reaches the broker through
  `canUseTool`; no ID exists yet to match a whitelist entry.
- **Establish a whitelist entry only for the first send that is both operator-
  approved and server-accepted** (issue #165 round-4 review, Fujino design
  approval, condition A — [issue #201 comment 5384486838](https://github.com/sakuraiyuta/kaoiro/issues/201#issuecomment-5384486838)).
  `canUseTool` approval (dialog or an existing auto-allow) merely permits the
  attempt and does not write the whitelist. Register `(conversation_id, to)`
  when `#dispatch()` returns `{kind: "accepted"}`. **Rejected sends and
  `unknown` (delivery unknown because no ack arrived) never touch the
  whitelist**. Keeping unknown state gated is consistent with the repository's
  safe default of retaining approval requirements ([ADR-0051](../../adr/0051-history-restart-resilience.md)
  D3-2): the cost is repeated dialogs, whereas promoting unknown delivery
  would create a permission-bypass risk. The former optimistic registration at
  the canUseTool boundary was discarded after three review rounds; see
  [#201 comment 5384486746](https://github.com/sakuraiyuta/kaoiro/issues/201#issuecomment-5384486746)
  and the design decision in [#201 comment 5384486838](https://github.com/sakuraiyuta/kaoiro/issues/201#issuecomment-5384486838).
- **Race with inbound during a non-`done` dispatch** (issue #165 round-3
  review, Fujino M3, gitea issue #201): if a valid inbound (including a
  server-synthesized hard-limit stop) arrives for the same conversation while
  `#dispatch()` is pending, the accepted-only rule prevents a rejected send
  from establishing a whitelist through the race. `mutationGen` protects
  `closed` / `turnNumber` state so reject cleanup cannot overwrite inbound
  writes such as `closed=true` (a counter increments only on actual value
  changes; issue #165 round-4 review, Fujino condition C). The comments in
  `wrapper/agent-common/src/inter_agent.ts` `invoke()` and `receiveInbound()`
  are authoritative.
- This section applies **only to Claude's canUseTool path**. Codex fixes
  approval to `never` and has no canUseTool-equivalent route ([ADR-0033](../../adr/0033-permission-model-dual-axis.md)
  F3), so `send_to_agent` is already unconditionally allowed and this
  whitelist has no additional role.
- Antigravity's inter-agent tools (`send_to_agent` / `list_agents` /
  `whoami`) are served by the wrapper's HTTP tool host (`ToolHost.listen` in
  `wrapper/antigravity/src/host.ts`). `agy` 1.5.25 asks before each of them
  in every mode as `mcp_kaoiro_<name>`, and the relay
  (`wrapper/antigravity/src/permission_relay.ts`) answers such an ask for a
  registered tool with `allow_once` without the operator, in every
  permission cell: no approval axis, allowed by the relay, not merely fixed
  to `never` like Codex. When `agy` 1.5.26 asks before one of them, the ask
  names `call_mcp_tool` with ServerName `kaoiro`, and the relay answers it
  the same way. Either form is allowed only when the ask's own line carries
  `args` equal to its `rawInput`. Otherwise, once the ask passes the
  relay's earlier checks (which cancel it otherwise), it is rejected under
  `never` and goes to the operator elsewhere. Whether an ask comes depends
  on the cell ([the relay](../engines/antigravity-tools-permissions.md#the-relay)),
  and a server named `kaoiro` in `agy`'s own settings refuses the start
  ([known limitations](../engines/antigravity-tools-permissions.md#known-limitations)).
- Kind does not affect the decision (query/response and request/propose share
  the whitelist). Responsibility scope from ADR-0044 F2 is not an auto-allow
  axis; only first approval per conversation is the gate.

## Constraints (MUST)

- MUST (Claude Code): When injecting a new in-process MCP tool into the SDK,
  explicitly decide whether it belongs in default allowedTools (omitted =
  per-use approval; included = unsupervised).
- MUST (Codex, Antigravity and Grok): When adding a descriptor to
  `toolDescriptors` in `wrapper/codex/src/cli.ts`,
  `wrapper/antigravity/src/cli.ts` or `wrapper/grok/src/cli.ts`, explicitly
  decide whether to wrap it in `operatorApprovalGated`
  (`wrapper/agent-common/src/approval_gate.ts`). None of the Codex tool-host
  bridge, Antigravity's `ToolHost` and Grok's `ToolHost` carries an approval
  axis, so an unwrapped descriptor is auto-approved by construction on every
  call; the wrapper-owned broker wait that `operatorApprovalGated` adds is the
  only route to the operator (`request_session_reset` takes it on all three
  engines and `request_peer_session_reset` on Codex and Antigravity; the
  inter-agent tools do not).
