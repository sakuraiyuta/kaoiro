---
title: Disclose only the presence of retained child reports to agents
status: accepted
date: 2026-12-16
last_updated: 2026-12-16
related_adrs: [21, 47, 48]
---

# ADR-0084 — Disclose only the presence of retained child reports to agents

## Context

A parent can be waiting for input while a child still works. A peer deciding
whether to ask for a progress update cannot tell this from the parent's state.
The operator approved a presence indicator on 2026-10-28 in
[issue #887](https://github.com/sakuraiyuta/kaoiro/issues/887).

## Decision

Amend the [ADR-0048 addendum](0048-task-aggregation-delivery.md) to let the
[peer directory](../reference/inter-agent/directory.md#child-task-reports)
expose one derived field, `has_running_subagents: true`. This includes the
caller's own row and follows existing cross-room visibility. Task envelopes
and snapshots remain operator-only. No peer receives a task ID, count, type,
description, prompt, usage or any other task content. Viewers gain nothing.
Wider disclosure requires a new decision revising this ADR.

The server selects parent IDs inside the task store. Only running
`local_agent` and `local_workflow` reports qualify, including housekeeping
work. [ADR-0047](0047-task-envelope-schema.md) F4 keeps unknown task types
available for generic operator display. The peer projection deliberately
excludes them so a new type cannot silently expand disclosure.

## Interpretation of the acceptance criteria

- AC2. Even for a reporting engine, the only values are true and absence.
  An empty table cannot distinguish an idle peer from missing reports,
  an unsupported wrapper or a server restart. Absence means unknown.
- AC3. The field clears on the last observed completion or orderly parent
  departure. It indicates a retained report. A missing completion, including
  during process or session replacement, can leave it set. A rejoin can
  replay an old report. After an unclean disconnect, even a replacement
  reporting idle under the same ID can inherit the indication.

The directory reads the parent and task stores separately. These observations
cannot establish that a child still runs or that a peer can take more work.
