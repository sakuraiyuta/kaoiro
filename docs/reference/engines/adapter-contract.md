---
title: Engine adapter contract
description: Exact common lifecycle, control, pending-state, and Tool-conversion contract implemented by concrete engine adapters.
status: accepted
last_updated: 2027-01-02
related: [extensions, protocol]
---

# Engine adapter contract

The structural source of truth is
[`EngineAdapter`](../../../wrapper/agent-common/src/engine.ts); this page defines
the adapter contract around that type.

## EngineAdapter interface

The `EngineAdapter` interface in the common AI-agent layer
`wrapper/agent-common` ([ADR-0032](../../adr/0032-codex-adapter.md) F1, F4bc, F9)
declares the contract concrete adapters must implement:

- State derivation: engine-specific event stream (Claude `SDKMessage`, Codex
  app-server notifications, Antigravity, Grok and Muse ACP updates)
  → common `AdapterEvent`
- Lifecycle and control: `run` / `send` / `interrupt` / `close` /
  `setModel` / `setEffort` / `setPermission` / `setPermissionMode`
- Pending-state projection: `setPendingPermission` / `setPendingQuestion`
  and revision-fenced `renameDisplayName`
- Convert the common Tool description layer (JSON Schema + handler pair) to
  engine-specific APIs (Claude: Zod + `createSdkMcpServer` in-process; Codex:
  the bundled stdio MCP bridge; Antigravity, Grok and Muse: the shared HTTP tool
  host). See the [Antigravity tool contract](antigravity-tools-permissions.md#kaoiro-tools)
  for its hook and permission boundary.

## Startup reporting

Every engine adapter and wrapper must report the following state when the
wrapper starts, before the first turn, unless the engine makes it
technically impossible. Treat this as a requirement when adding an engine
or a new wrapper, and review new adapters against it.

| State | Reported as |
|---|---|
| Usage (account rate limits) | `ext.rate_limits` ([envelope](../protocol/envelope.md)) |
| Context usage | `ext.context` ([ADR-0040](../../adr/0040-context-usage-capability.md)) |
| Current model and effort | `ext.model`, `ext.effective` and their sources ([model and effort](../protocol/model-effort.md)) |
| Working directory | `ext.cwd` ([envelope](../protocol/envelope.md)) |
| Permission intent: sandbox, approval and network | `ext.permission` ([permission state](../protocol/permission-state.md)) |

- Reading a value must not start a model turn or spend generation. A
  short-lived process or an RPC is acceptable; record its cost on the
  engine's reference page.
- A read that fails or is unavailable leaves the field absent. Never report
  zero or a guessed value, and never let the read delay startup or the first
  turn. Codex alone waits, for the bounded end of a read that has already
  started ([events reference](codex-app-server-events.md)).
- A failed usage read leaves one log line from a closed set of words, without
  account data. Only Claude Code
  [repeats it before the first turn](claude-events.md#account-rate-limits-before-the-first-turn);
  the other engines read again at their next ordinary opportunity
  ([#2246](https://github.com/sakuraiyuta/kaoiro/issues/2246)).
- When an item cannot be reported at startup, the engine's reference page
  states why and when it is first reported (for example, context usage that
  the engine only reports during a turn).
- Known gaps (2026-12-09): no engine reports context usage before the first
  turn; Antigravity reports rate limits only for a personal sign-in launch
  ([#1340](https://github.com/sakuraiyuta/kaoiro/issues/1340)), and for a peer
  on the account default only after its first turn starts
  ([events reference](antigravity-events.md)).

## SIGTERM handling and process-termination timing

`runner` stop / delete / restart send a plain `SIGTERM` to the wrapper pid
with no runner-side escalation of their own (`runner/src/supervisor.ts`,
`runner/src/spawn.ts`); only `reset` escalates to `SIGKILL` after
`RESET_TERMINATION_GRACE_MS` (5000ms). Each wrapper CLI registers a
`SIGTERM` handler that calls `close()` directly — never `interrupt()` — the
same shape as [ADR-0057](../../adr/0057-antigravity-adapter.md) F2a
(Antigravity): `SIGTERM` is an external "stop now", not an operator action,
so it must not manufacture an `interrupted` settlement for a turn the
operator never asked to interrupt. `SIGINT` keeps
`interrupt().finally(close())` on the Claude Code, Codex and Antigravity
wrappers; the Grok wrapper handles `SIGINT` like `SIGTERM` (`close()`).
The handler is
registered once per CLI invocation and removed in `finally`, mirroring
[ADR-0057](../../adr/0057-antigravity-adapter.md) F2a's listener-accumulation
fix (a leaked listener across repeated invocations broke vitest teardown).

Per-engine timing for the Claude Code and Codex wrappers (measured where
noted; Linux unless stated otherwise):

| Layer | Bound | Source |
|---|---|---|
| runner `reset` escalation | SIGKILL 5000ms after SIGTERM | `RESET_TERMINATION_GRACE_MS`, `runner/src/supervisor.ts` |
| runner `stop`/`delete`/`restart` | bare SIGTERM, no escalation | `runner/src/supervisor.ts`, `runner/src/spawn.ts` |
| systemd service backstop | SIGKILL 30000ms after SIGTERM | `TimeoutStopSec`, service-level, not per-agent |
| Claude Code SDK child | SIGTERM 2000ms, SIGKILL 7000ms after host abort (`close()`, or any fail-stop except the turn watchdog's) | `ProcessTransport.close()`; SIGTERM measured at 2.00s on `@anthropic-ai/claude-agent-sdk` 0.3.327 ([evidence](../../evidence/claude/issue-1188/fail-stop-abort-2026-11-20.md)); the SDK's own SIGKILL is not observed because the wrapper's attempt below comes first |
| Claude Code wrapper's direct CLI child | SIGKILL attempted 4000ms after host abort if still alive; the exit is not awaited | `AgentHost`'s bounded custom spawner; the child's piped stdio currently keeps the wrapper alive, while the referenced timer protects against a future SDK change that closes those pipes |
| Codex app-server child | SIGKILL 2000ms after stdin EOF if still alive | `shutdownTimeoutMs`, wired by `CodexHost` below `RESET_TERMINATION_GRACE_MS` |

The wrapper's 4000ms direct-child deadline completes before runner reset's
5000ms escalation. The SDK's later 7000ms escalation remains a fallback.
The wrapper owns only the CLI child, not processes launched by Claude tools:
a loopback Bash test found that a normal `sleep` exited after CLI `SIGTERM`
(3/3), while a Node descendant that ignored `SIGTERM` survived (3/3).
Codex grandchildren under macOS seatbelt remain unmeasured. See issue #401 and
[the measurement plan](../../plans/issue-401-orphan-shutdown.md).
