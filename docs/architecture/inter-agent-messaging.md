---
title: Inter-agent messaging
status: provisional
last_updated: 2026-12-25
description: Inter-agent messaging and its boundaries.
---

# Inter-agent messaging

## Purpose

Define the protocol surface that lets multiple AI agents exchange messages
directly through the kaoiro server. This is the mechanical specification for
issue #17; see [phase-8-inter-agent-messaging](../plans/phase-8-inter-agent-messaging.md)
for the staged implementation plan and kaoiro issues #87 and #17
issuecomment-5384349594 for design rationale.

Add envelope `type: "inter_agent_message"` as a reserved supplement to the
[envelope contract](../reference/protocol/envelope.md) (same `version`), per
[ADR-0010](../adr/0010-protocol-precisification.md).

### Overview

When agent A's wrapper calls `send_to_agent`, it sends an envelope with
`type: "inter_agent_message"` to the server as a normal `envelope` event. The
server splits it into two paths:

```mermaid
flowchart LR
  WA[wrapper A] -->|envelope| S[server]
  S -->|"wrapper:to (routing path)"| WB[wrapper B]
  S -->|"agents:lobby (observation path)"| D[dashboard]
  WB -->|SDK input injection| AgentB[Agent B]
```

- **routing path**: The server reads `payload.to` and pushes the envelope to the
  `wrapper:<to>` channel. The receiving wrapper injects it as SDK input for the
  next turn, or into the running turn when an `early` intent is delivered
  in flight (see [delivery intent](../reference/inter-agent/delivery.md#delivery-intent-and-staged-delivery-adr-0063)).
- **observation path**: The server also includes the envelope in the normal
  `agents:lobby` broadcast (operator-only delivery; see [observation path](#observation-path-dashboard-display)). The dashboard can
  display the inter-agent message in both A and B log panes.

The server does not interpret the natural-language meaning of the body. It
validates the structured payload (including kind, meta, and owner shape), reads
`to` for routing, and uses `conversation_id`, `turn_number`, `meta.done`,
`new_conversation`, and body byte length for admission, lifecycle, and quotas.
These mechanical checks do not decide whether an agent agrees with the body.

### Observation path (dashboard display)

The server also broadcasts each `inter_agent_message` envelope to
`agents:lobby`, but, like `log` and `result`, delivery is **operator-only**
([ADR-0021](../adr/0021-role-information-disclosure-policy.md)).

Who has an open conversation with whom takes a separate path that every role
may read: each client channel compares the tracked conversations with the agents
its role may see once a second, and pushes `open_conversations_snapshot` when
the result changed ([channels](../reference/protocol/channels.md)). It reads the
state instead of following envelopes, because visibility and a store that went
down can change with no envelope at all.

On receipt, the dashboard displays the message in the log panes of both
`agent_id` (sender) and `payload.to` (recipient). The client defines the exact
format, but it must at least provide:

- sender log: `→ to <to>: <body>(kind, conversation_id excerpt)`
- recipient log: `← from <agent_id>: <body>(kind, conversation_id excerpt)`
- a visual grouping by conversation_id so one dialogue can be followed.

Because this is a separate envelope type from `log`, existing log filters and
read-state handling remain independent.

The server retains display state as a **per-pane projection** (volatile sender
and receiver panes). Live display, F5 restoration, and replay after restart
all use the same upsert contract ([ADR-0051](../adr/0051-history-restart-resilience.md)
D3-1). The cap is the newest 200 envelopes in the final projection after
transcript rows and IA are merged chronologically per pane; IA no longer gets
an exemption from the cap.

## Dispatch and coalescing

The Claude Code, Codex, Antigravity and Grok Build wrappers coalesce; Muse and
OpenCode inject each message separately. When a coalescing wrapper is busy (at
least one SDK injection is queued) and multiple
inbound messages arrive from the **same peer**, coalesce them into **one SDK
turn** instead of separate turns. Coalescing may span conversation IDs but
never spans peers (Chloe ruling, 2026-08-11). The goal is to reduce model-call
count and the high cost of xhigh effort. Notices from `server` form their own
queue with a larger count cap than a peer's, because a restore can send dozens
of them at once; both queues share the same byte cap.

Grok Build coalesces only consecutive messages from one peer. A batch ends at
an intervening message from another sender, an operator instruction, a work
notice or a reset notice. So, while a turn runs, P1, Q1, P2 from peers P and Q
give separate turns for P1 and P2. Within a batch, the same count and byte caps
apply. See [Grok ACP](../reference/engines/grok-acp.md#inter-agent-messages).

See [Send and wait](../reference/inter-agent/send-and-wait.md) for the
receiver, batching, and synchronous-wait contracts.

## Related inter-agent topics

- [Inter-agent message contract](../reference/inter-agent/messages.md).
- [Inter-agent conversation contract](../reference/inter-agent/conversations.md).
- [Inter-agent conversation admission](../reference/inter-agent/conversation-admission.md).
- [Approval flow](../reference/security/inter-agent-tool-authorization.md#approval-flow-permission_broker-integration), and [session-operation tools](../reference/inter-agent/session-tools.md).
- [Delivery confirmation and recovery](../reference/inter-agent/delivery.md).
- [Send and wait](../reference/inter-agent/send-and-wait.md).
- [Peer directory and companion tools](../reference/inter-agent/directory.md).
- [Rooms](../reference/inter-agent/rooms.md): sending is limited to agents in
  the same room ([ADR-0072](../adr/0072-rooms-single-membership-send-boundary.md)).
- [protocol](../reference/protocol/envelope.md) (common envelope foundation),
  [tasks](../reference/protocol/tasks.md) (similar reserved-type patterns),
  [extensions](extensions.md) (future filter insertion point), and
  [threat-model](security-threat-model.md) (basis for operator-only delivery).
- Related plans: [phase-8-inter-agent-messaging](../plans/phase-8-inter-agent-messaging.md)
  and [phase-27-list-agents-metadata](../plans/phase-27-list-agents-metadata.md)
  (six peer-directory liveness fields).

### ADRs

[0010 protocol-precisification](../adr/0010-protocol-precisification.md),
[0015 protocol-version-stamping](../adr/0015-protocol-version-stamping.md),
[0021 role-information-disclosure-policy](../adr/0021-role-information-disclosure-policy.md)
(F6 = allow-list for agent disclosure, F6-8 = user disclosure allow-set),
[0022 pending-permission-authoritative-source](../adr/0022-pending-permission-authoritative-source.md),
[0040 context-usage-capability](../adr/0040-context-usage-capability.md)
(the `context` capability gate),
[0050 principal-model-and-graded-access-control](../adr/0050-principal-model-and-graded-access-control.md)
(D5 = identity disclosure policy)

kaoiro issues #17 (implementation origin), #18 (message filter), #87
(umbrella investigation), #127 (unresponsive notices), #150
(peer-directory liveness), #154 (rate-limit display defect), #167
(conversation lifecycle, tombstone, stale-turn rejection), and #187 (user
disclosure, phase 2).

## Open Questions

- Conversation persistence (whether conversation_id survives a server restart
  and how it connects to Phase 4 / ADR-0014) — settle in Phase 2.
- Insertion point for the message filter (kaoiro issue #18) — begin review in
  Phase 2.
- Automatic escalation when starting an `owner.kind: "agent"` conversation —
  pending Phase 3 / kaoiro issue #87.
- [IA sidecar and display restoration](../reference/storage/inter-agent-sidecar.md).

## Input-bound inter-agent replies

See [the reply-basis contract](../reference/inter-agent/reply-basis.md) for negotiated protection, native tool origin binding, inline recovery, and the staged rollout boundary.
