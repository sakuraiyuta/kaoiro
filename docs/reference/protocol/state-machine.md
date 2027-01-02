---
title: State machine contract
status: accepted
last_updated: 2026-12-12
description: The v0 agent state set, its SDK derivation, and the settled state transition diagram.
---

# State machine

### State-machine state set v0 (draft)

Core of practical goal (A), derived from Agent SDK messages. See [agent-sdk-events](../engines/claude-events.md)
for the SDK's **settled message/callback contract and derivation mapping**.

| State | Meaning | Source (SDK) | Future expression |
|---|---|---|---|
| `idle` | Started, no work yet | `SDKSystemMessage` (init) | Normal |
| `sending` | Instruction sent, waiting for response | Wrapper-derived on instruction acceptance (outside SDK, #32); the Claude host also raises it when a queued root reaches the SDK, see [Claude events](../engines/claude-events.md#state-derivation-mapping) | Sent |
| `thinking` | Model is generating | `SDKAssistantMessage` (text/thinking) | Thinking |
| `tool_running` | Tool is running | `SDKAssistantMessage` (tool_use) → `SDKUserMessage` (tool_result) | Focused |
| `waiting_permission` | Waiting for tool permission | Engine permission callback or wrapper-owned bridge approval wait with its decision pending | Waiting for operator |
| `waiting_question` | Waiting for AskUserQuestion answer | `canUseTool` (`toolName === "AskUserQuestion"`) with Promise pending, [ADR-0027](../../adr/0027-askuserquestion-envelope.md) | Offering choices |
| `waiting_input` | Turn complete, waiting for next instruction | After `SDKResultMessage`, waiting for streaming input | Waiting |
| `done` | Instant of turn completion | `SDKResultMessage` (success) | Happy (→ `waiting_input`) |
| `error` | Error/retry | `SDKResultMessage` (error_*/is_error) | Concerned |
| `disconnected` | Wrapper connection lost; for external launches the server projects the recorded launch ID as `ext.engine` only to operators and admins on the disconnect notice and join snapshot; `ext.disconnect?` identifies a validated origin/reason pair when the disconnect was terminal | Server-derived | Unknown/absent |

Control (gap 1) is also settled: streaming input (`AsyncIterable<SDKUserMessage>`),
`Query.interrupt()`, and `canUseTool` complete within one Query ([agent-sdk-events](../engines/claude-events.md)).

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> sending
  waiting_input --> sending
  sending --> thinking
  sending --> tool_running
  thinking --> tool_running
  tool_running --> waiting_permission
  waiting_permission --> tool_running
  tool_running --> waiting_question
  waiting_question --> tool_running
  thinking --> waiting_permission
  waiting_permission --> thinking
  thinking --> waiting_question
  waiting_question --> thinking
  tool_running --> thinking
  thinking --> done
  thinking --> error
  tool_running --> error
  sending --> error
  done --> waiting_input
  error --> waiting_input
  idle --> disconnected
  thinking --> disconnected
  tool_running --> disconnected
  waiting_input --> disconnected
  sending --> disconnected
  disconnected --> idle
```

Codex keeps sending events while a request to the operator is open. The Codex
wrapper follows them but publishes the waiting state until the last request
ends, `waiting_permission` when both kinds are open. Then the state is the one
that the turn has reached meanwhile. This holds for `state_change`,
`attach_rejected` and `instruction_rejected`. The `permission_request` and
`question_request` notifications keep the state of their own kind.

## Related protocol topics

See [Protocol documentation](../../README.md#protocol-documentation) for the
full topic index.

- [Envelope contract](envelope.md).
- [Session lifecycle](session-lifecycle.md).
- [Event types and payloads](events.md).
