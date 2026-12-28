---
title: Client declarations on the lobby
status: accepted
date: 2026-12-27
last_updated: 2026-12-29
related_adrs: [7, 9, 21, 50, 72, 93]
---

# ADR-0088 — Client declarations on the lobby

## Context

An operator needed to distinguish connected products and versions, including
several tabs using one login ([issue #2026](https://github.com/sakuraiyuta/kaoiro/issues/2026)).
The users list and device approvals could not answer that question.

## Decision

We chose an optional declaration at join and an operator-only
[query](../reference/protocol/channels.md#connected-clients). We kept the
declaration separate from credentials, permissions and agent instructions.
We left the feature vocabulary empty pending a display contract.

A local Registry tied each row to its channel without manual cleanup.
Phoenix Presence would have tracked distributed changes and sent diffs
that viewers must never receive. A separate monitor would have needed
its own recovery policy for live channels. We accepted two limits.
Registration errors can leave gaps until rejoin. Losing the shared
partition can disconnect all registered channels, including legacy clients.

## Addendum on what an agent may learn

The first feature name, `panels.v1`, arrived with panels
([issue #2094](https://github.com/sakuraiyuta/kaoiro/issues/2094)). Agents
needed to know whether their operator's client drew one, and the operator
approved on 2026-12-29 that a declaration may reach an agent in this one form:
a boolean in a successful panel tool reply, decided by the last instruction
recorded for the agent's room
([contract](../reference/inter-agent/rooms.md#what-the-operators-client-draws)).
The declaration still played no part in permissions, routing or the text of an
instruction.

We rejected these alternatives.

- A line of guidance on an instruction whenever the client changed. It cost
  fewer tokens in a session without a switch or a compaction, but every engine
  would have had to detect the end of a compaction, give the text again and hide
  it from the operator's transcript. We estimated four to five times the code.
- Text or a feature list from the client. Any client could then have written
  into a prompt.
- One value per agent. It disclosed less, but an agent that works for a director
  often gets no instruction and would have had no answer.
- A `whoami` field or a separate tool. Both would have cost tokens apart from
  panels, and the answer matters only when an agent is about to use one.
