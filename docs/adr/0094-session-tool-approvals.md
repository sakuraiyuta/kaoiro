---
title: Session-scoped tool approvals in Claude Code
status: accepted
date: 2026-12-29
last_updated: 2026-12-29
related_adrs: [22, 86]
---

# ADR-0094 — Session-scoped tool approvals in Claude Code

## Context

Repeated approvals interrupted work
([issue #2125](https://github.com/sakuraiyuta/kaoiro/issues/2125)).
Claude Code offered permission updates, but some wrote local settings,
switched the mode for all edits or opened another working directory.
Accepting an MCP rule could let a later kaoiro call bypass its approval.
Even a command that looked literal could contain a wildcard.

## Decision

We accepted a closed subset of the engine's suggested allow rules.
The operator chose to include command prefixes with an explicit warning
about arbitrary endings and to exclude all MCP tools. Each offer had to
describe the whole grant. We kept the rules inside the callback and
returned a freshly built session update after checking the tool names
again. A client could select only an offered ID. This avoided both a
client-authored rule and a second permission store.

We left matching, modes and the operator's own settings with Claude Code,
consistent with [ADR-0086](0086-engine-responsibility-boundary.md).
The terminal could offer choices that the dashboard omitted. In particular,
allowing edits broadly would also have affected file removal.

## Consequences

The scope included helper agents and command input. The dashboard had to
explain these effects before confirmation. Reset or restart cleared the
rules together. We recorded only the kinds and duration chosen in volatile
history. The record could expire before the grant. The native wrapper
test used the real CLI with a local model fixture to detect changes to
matching or settings writes on engine upgrades.

See the [client contract](../reference/protocol/permission-requests.md#remembering-a-tool-approval).
