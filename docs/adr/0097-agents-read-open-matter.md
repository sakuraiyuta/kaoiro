---
title: Agents read the open matter of their own room
status: accepted
date: 2027-01-02
last_updated: 2027-01-02
related_adrs: [90, 91, 92]
---

# ADR-0097 — Agents read the open matter of their own room

## Context

An operator writes what a room works on into the title and goal of a
[matter](../reference/inter-agent/matters.md). [ADR-0090](0090-room-matters.md)
gave these records only to operators and admins, so the operator had to
repeat the same text in chat
([issue #2241](https://github.com/sakuraiyuta/kaoiro/issues/2241)).

## Decision

An agent can read the title and goal of the open matter in its own room.
This replaces the limit to operators and admins in ADR-0090, and "agents
still get no record of matters" in [ADR-0091](0091-operator-questions.md),
for this text only. Closed matters, other rooms and changes stay out of reach.

The text comes only when the agent asks. Text in every prompt would use
context in each turn and look like an instruction. The existing `sheet_target`
returns it, because the same open matter decides the report target.

The operator chose a notice at the top of the release note over a server
setting. Existing goals were written for operators alone, but only open
matters become readable and the operator can edit or close them first.

## Consequences

Text that an agent has read stays in its session history and reaches the
model provider. Editing or closing the matter does not take it back.
kaoiro cannot make a model treat a goal as background.
