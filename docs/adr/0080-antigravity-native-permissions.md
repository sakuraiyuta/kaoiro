---
title: Run agy's own permission controls and relay its asks
status: accepted
date: 2026-12-08
last_updated: 2026-12-08
supersedes: []
superseded_by: null
related_specs: [antigravity-tools-permissions, antigravity-events, tool-authorization, enforcement-boundaries, security-threat-model, permission-state]
related_adrs: [57, 78]
---

# ADR-0080 — Run agy's own permission controls and relay its asks

## Status

Accepted ([issue #1461](https://github.com/sakuraiyuta/kaoiro/issues/1461)).
The operator chose option A and approved the withdrawal inventory on
2026-12-08 ([decision](https://github.com/sakuraiyuta/kaoiro/issues/1461#issuecomment-7501413073)),
then the refusal shape M2-α' ([decision](https://github.com/sakuraiyuta/kaoiro/issues/1461#issuecomment-7502160283)).
The asks in the `call_mcp_tool` form, the start check and the shown input
follow the operator's decisions Q136
([decision](https://github.com/sakuraiyuta/kaoiro/issues/1461#issuecomment-7506838092)),
Q139 ([decision](https://github.com/sakuraiyuta/kaoiro/issues/1461#issuecomment-7508733915))
and Q142 to Q144
([decision](https://github.com/sakuraiyuta/kaoiro/issues/1461#issuecomment-7511333254)).

It replaces decision 2 of [ADR-0078](0078-antigravity-over-acp.md) (the
PreToolUse hook as the only permission check) and what remained of F4 and
F4b of [ADR-0057](0057-antigravity-adapter.md):
the gate's per-call table, the call verification, the sticky gate fault and
the operator guards that the gate ran
([issue #1427](https://github.com/sakuraiyuta/kaoiro/issues/1427)). Decision 3
of ADR-0078, the Stop hook's continuation limit and the refusal of a foreign
Stop hook, stays as it is.

## Context

`agy` ran with `--dangerously-skip-permissions`, and a PreToolUse hook asked
the wrapper's gate about every call. The gate decided by kaoiro's own table
of tool classes per cell, and a call verifier matched each hook request to
its ACP tool call. A call without a matching hook was a gate fault, which
stopped the agent until a restart. In production the verifier stopped agents
four times (issues [#1383](https://github.com/sakuraiyuta/kaoiro/issues/1383),
[#1427](https://github.com/sakuraiyuta/kaoiro/issues/1427) and
[#1460](https://github.com/sakuraiyuta/kaoiro/issues/1460)), all false
positives, and no true positive is known.

`agy` 1.5.25 has its own controls: the session modes `default`,
`accept-edits`, `auto` and `plan`, the `--sandbox` flag, and
`session/request_permission` asks that carry the tool's `name`. The
[measurements](../evidence/antigravity/agy-1.5.25-native-permissions-2026-12-08.md)
show what each mode asks and what the sandbox allows, that the permission
rules of `settings.json` have no effect in ACP sessions, and that
`reject_once` or `cancelled` ends the turn.

Three options were weighed: A, run `agy`'s native controls and relay its
asks; B, configure `agy` through its settings rules; C, a cross-engine
permission model. B was dropped because the rules do not reach ACP sessions
on 1.5.25. C is [issue #1462](https://github.com/sakuraiyuta/kaoiro/issues/1462).

## Decision

1. **Each cell maps to launch flags, a mode and an ask policy.** The
   [cell mapping](../reference/engines/antigravity-tools-permissions.md)
   is the contract. `danger-full-access` with `never` keeps
   `--dangerously-skip-permissions`; the other mapped cells run with
   `agy`'s asks on, `--sandbox` except under `danger-full-access`, and the
   mode set by `session/set_mode` before every prompt, since a resumed session
   starts in `default`. `read-only` with `never`, `workspace-write` with
   network, `local` and `on-failure` are refused as
   `unsupported_permission_pair`.
2. **The wrapper relays `agy`'s asks.** Asks for the wrapper's own MCP tools
   are allowed, asks under `never` are rejected, and other asks go to the
   operator. An own tool's ask may name it `mcp_kaoiro_<name>` (`agy`
   1.5.25) or `call_mcp_tool` with ServerName `kaoiro` and a registered
   ToolName (`agy` 1.5.26), and is allowed only when its own line carries
   `args` equal to its `rawInput` (Q143 (a)); what `agy` runs after the
   answer is written is not checked. When a line's `args` differ from its
   `rawInput`, those `args` become the shown body and the wrapper marks the
   difference; a body that is a JSON object and fits is nested under a key
   of the wrapper's own, and one that is not a JSON object is marked and
   left out (Q139). A call can be answered only while it is live in the prompt's
   window, and an answer that arrives after the turn moved on is cancelled.
   The relay is an ordered procedure, so the bookkeeping of a call's identity
   always runs before any answer.
3. **A selection `agy` cannot run is refused at capture.** It is staged as
   received and does not change the configured cell. The next input fails
   before spawn, and if the input holds a submission the wrapper reports
   `failed` with that submission and without `rolled_back_to`. The server
   then keeps its next selection, so the agent never returns to an earlier
   cell by itself; the operator chooses another one (M2-α').
4. **Each generation gets its own customization tree,** made after the
   previous process exited, holding only the Stop hook. The root's identity
   is recorded, and verification and cleanup follow no link. A changed tree
   ends only that input.
5. **What is removed.** The PreToolUse gate and its table, the call
   verification, the gate fault and its `gate_broken` rejection, the
   operator guards and their self-test, and the PreToolUse half of the hook
   list check. `antigravity.pre_tool_use_guards` is still validated and then
   ignored with a warning. The persona prompt says to call kaoiro's tools
   through `call_mcp_tool` (ServerName `kaoiro`), or as `mcp_kaoiro_<name>`
   where that tool is absent.
6. **Each start checks `agy`'s own MCP settings.** A server named `kaoiro`
   registered there, a disabled one included, could take kaoiro's tool
   calls, so it fails the input before spawn; settings that cannot be read
   start the input with a warning (Q136 (a), Q144 (b)).

## Consequences

The operator approved these losses as the withdrawal inventory (W1–W8):

- A native `reject_once` ends the turn; a denial no longer returns a reason
  to the model and lets the turn continue.
- `agy` decides each call. In `auto`, it approved `BypassSandbox` without an
  ask in 2 of 3 attempts, and some tools ran without asks.
- In `auto` and `accept-edits` the model can rewrite a customization tree,
  and a planted hook runs outside the sandbox. The settlement check detects a
  change to kaoiro's own tree only; planting through the workspace's
  `.agents/hooks.json` was never guarded.
- An `agy` defect that runs a tool without its own checks is no longer
  detected, as for the other engines.
- Operator guards run as `agy`'s own user-level hooks, which fail open when
  they crash or time out; an explicit deny still works.
- An agent restored with a refused cell fails every input until the
  operator selects a supported one.
- Foreign hooks run as the operator configured them; only a foreign Stop
  hook refuses the start.

`ext.permission.enforcement` stays `advisory`: `agy`'s mode and sandbox
decide, and they are not a boundary against the model. No sticky state is
left in the wrapper apart from the turn watchdog's fail-stop. A banner for a
refused selection is left to [issue #1462](https://github.com/sakuraiyuta/kaoiro/issues/1462).
