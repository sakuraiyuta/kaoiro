---
title: Child task envelopes
description: Child task lifecycle envelopes, operator-only delivery, and legacy checklist compatibility.
status: accepted
last_updated: 2026-12-26
related: [protocol]
---

# Child task envelopes

Kaoiro maps observed direct children to `local_agent` task starts and
completions. Each engine's reference describes its observation limits.

- [Codex app-server assignments](../engines/codex-app-server-events.md#direct-child-tasks)
- [Grok Build ACP notifications](../engines/grok-acp.md#capabilities)
- [OpenCode ACP lifecycle notifications](../engines/opencode-acp.md#child-tasks)

## Source data (SDK messages)

Claude Code emits these SDK messages in the parent session's `query()`
stream. See [Claude Code SDK events](../engines/claude-events.md).

| Message | type/subtype | Main fields |
|---|---|---|
| Start | system / task_started | `task_id`, `description`, `subagent_type`, `task_type`, `workflow_name`, `tool_use_id`, `skip_transcript` |
| Progress | system / task_progress | `description`, `subagent_type`, `usage{total_tokens,tool_uses,duration_ms}`, `last_tool_name`, `summary` |
| End | system / task_notification | `status` (completed/failed/stopped), `summary`, `usage` |

`sdkMessageToTask` in `wrapper/claude-code/src/adapter.ts` derives these into a
`task` envelope (implemented on 2026-08-09 in issue #170). For the handling of
undocumented fields found by measurement (`task_started.prompt` /
`task_notification.output_file`) and the fourth subtype `task_updated`, see the
addenda to [agent-sdk-events](../engines/claude-events.md),
[ADR-0047](../../adr/0047-task-envelope-schema.md), and
[ADR-0019](../../adr/0019-subagent-workflow-entity-and-task-envelope.md): all are
intentionally unwired and out of scope. For terminal fallback and `raw_status`
when `task_notification.status` carries a value other than the three known
ones, also see the addendum to
[ADR-0047](../../adr/0047-task-envelope-schema.md).

## Dedicated envelope type `task`

Task lifecycle flows through the **dedicated envelope type** `task` (ADR-0019
F2). The parent's `state_change` remains its own unchanged `KaoiroState`. The
schema is settled in [ADR-0047](../../adr/0047-task-envelope-schema.md):

- One type, `task`, plus `payload.kind` (`started` / `updated` / `completed`).
- Required: parent `agent_id` / `task_id` / `task_type` / `status`.
- Optional progress metadata: `subagent_type` / `workflow_name` / `description` /
  `usage` / `last_tool_name` / `summary` / `skip_transcript`.
- `task_type` is an extensible enum. Measured SDK values are `local_agent` /
  `local_workflow` / `local_bash` (they differ from ADR-0047 F4's illustrative
  `subagent`/`workflow`, but raw SDK values pass through without a renaming layer;
  see that ADR's addendum).
  Receivers fall back to a generic display for unknown values.

[Event types and payloads](events.md#types-and-payload-v0-settled) includes it
as a settled extension (with the same `version`). The wrapper throttles
`kind=updated` by interval plus change
threshold (`started` / `completed` are immediate,
[ADR-0048](../../adr/0048-task-aggregation-delivery.md) F2). The implementation
uses three seconds plus either a token delta of at least 500 or a tool-name
change (`MIN_TASK_UPDATE_INTERVAL_MS` /
`TASK_UPDATE_TOKEN_DELTA_THRESHOLD` in `wrapper/claude-code/src/host.ts`). The
**first** `updated` for a `task_id` (with no preceding throttling record) is
always emitted immediately regardless of both interval and threshold (the
cold-start branch of `#shouldEmitTaskUpdate`), so the operator does not wait the
first three seconds for progress immediately after launch.

### Content of a Claude Code task envelope

The Claude Code wrapper decides what may be sent about a task once, at
`task_started`, and builds the later envelopes from that ([issue #805](https://github.com/sakuraiyuta/kaoiro/issues/805),
[ADR-0047 addendum](../../adr/0047-task-envelope-schema.md)). Each further
`task_started` for the task decides it again, so a repeated start can change
or drop the title.

| `kind` | Content besides the required fields |
|---|---|
| `started` | `description`, `subagent_type`, `workflow_name`, `skip_transcript` |
| `updated` | the same, plus `usage` and `last_tool_name` |
| `completed` | the same without `description`, plus `usage` |

- `summary` is not sent, and the `description` and `summary` of progress and
  terminal messages are not read for the envelope.
- A command line is not sent. `local_agent` and `local_workflow` keep the
  engine's `description`. Every other type gets the `description` that the
  agent wrote on the `Bash` or `Monitor` call with the same `tool_use_id`, or
  none. A command inside a workflow child has no visible call and gets none.
- `skip_transcript` is `true` when the SDK marks the task `skip_transcript` or
  `ambient`.
- A description is the agent's own text; nothing masks secrets in it.

Known limits:

- A task whose terminal message never arrives stays until the wrapper
  disconnects. None was lost while the CLI was alive in the
  [measured runs](../../evidence/claude/task-content-2026-12-26.md), but the
  SDK documentation allows it.
- A session ID change inside one wrapper keeps the running tasks.
- A directly killed server channel process leaves stale tasks after reconnect.
- A force-killed CLI can leave a command running that is not listed, and a
  process detached with `nohup … &` is never reported.

### Reserved legacy checklist pair

[ADR-0079](../../adr/0079-retire-agent-checklist-projection.md) retired the
per-agent checklist from v2026.11.26.1. Reserve both `task_id: "tasklist"`
and `task_type: "tasklist"`. The server rejects either one-sided match and
requires `kind: "updated"` and `status: "running"` for the pair. It validates
legacy `items` and `omitted` as before, including the 50-item limit,
256 UTF-8 bytes per item, 16,384 bytes of JSON for `items` and the ordinary
ingress bounds. Valid legacy envelopes advance session identity and pending
boundary markers under the existing admission rules, then receive a bare
success acknowledgement without task storage, history or fan-out.
The dashboard also ignores this pair in live input and join snapshots from
older servers. See [the v0 exception](versioning.md#retired-checklist-projection).

### Reconnect replay

Wrapper transport resends active child tasks with a fresh sequence number
after socket rejoin. The cache holds at most 5,000 entities and 6,000,000
bytes of JSON. If it fills, the wrapper evicts the least recently updated
entries and emits a bounded warning on stderr. Server-side task storage
enforces its own bounds.

### Recipient: operator only

Live delivery of the `task` envelope and the `tasks` key in snapshots (stage 2)
are **operator-only** and are not delivered to viewers
([ADR-0048](../../adr/0048-task-aggregation-delivery.md) addendum,
[ADR-0021](../../adr/0021-role-information-disclosure-policy.md)).

Agents can read a [presence indicator](../inter-agent/directory.md#child-task-reports)
in the peer directory under [ADR-0084](../../adr/0084-directory-child-presence.md).

### Concurrency and lifecycle

- Concurrency = `task_started` (+1) / `task_notification` (-1): a flat count of
  top-level tasks only (no nesting is followed).
- The dashboard shows a running task on the ring and in the
  [list of the detail view](../ui/design.md#running-work-in-the-detail-view),
  but on neither when `skip_transcript` is set. The ring alone also leaves out
  `local_bash`, `monitor_ws`, `monitor_mcp`, `mcp_task` and `dream`; an unknown
  value is counted (names from the CLI bundled with SDK 0.3.354, not all
  observed on the stream). `has_running_subagents` counts only `local_agent`
  and `local_workflow`, housekeeping included
  ([ADR-0084](../../adr/0084-directory-child-presence.md)).
- The notified states are the **coarse lifecycle** running / completed / failed /
  stopped plus progress metadata (ADR-0019 F3). Fine-grained subagent states
  (eight states) are out of scope.
- `skip_transcript` (ambient/housekeeping) is notified with its flag; what a
  receiver does with it is its own choice.

## Constraints

- **MUST**: Do not affect the parent agent's `state_change` (`KaoiroState`).
- **MUST**: The dedicated envelope type is a reserved extension; leave the
  protocol `version` unchanged
  ([ADR-0010](../../adr/0010-protocol-precisification.md) /
  [ADR-0015](../../adr/0015-protocol-version-stamping.md)).
- **SHOULD**: Make `skip_transcript` tasks distinguishable by their flag.

## See Also

- Related specs: [events](events.md),
  [agent-sdk-events](../engines/claude-events.md)
- ADR: [0019](../../adr/0019-subagent-workflow-entity-and-task-envelope.md)
  (entity model and transport),
  [0047](../../adr/0047-task-envelope-schema.md) (envelope schema),
  [0048](../../adr/0048-task-aggregation-delivery.md) (server aggregation and delivery)

## Related protocol topics

See [Protocol documentation](../../README.md#protocol-documentation) for the
full topic index.

- [Envelope contract](envelope.md).
- [Event types and payloads](events.md).
- [Subagent visibility](../../architecture/subagent-visibility.md).
