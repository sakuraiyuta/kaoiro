---
title: Operator questions claimed by the agent's wrapper
status: accepted
date: 2026-12-27
last_updated: 2026-12-29
related_adrs: [90, 92, 93]
---

# ADR-0091 — Operator questions claimed by the agent's wrapper

## Context

An agent needed to leave a question and continue working while an operator
considered it ([issue #2053](https://github.com/sakuraiyuta/kaoiro/issues/2053)).
An answer might arrive while the wrapper was busy, disconnected or changing
sessions. Repeating the answer as an instruction could repeat an action.

## Decision

We chose to keep each question, its answer and the handover state together
under the asking agent's id. One supervised owner serializes changes in a
bounded JSON document using [whole-file replacement](0090-room-matters.md).
It checks the current delivery binding and revocation when processing a
wrapper request. Claims also require that no reset or planned disconnect
is pending. Deletion and revocation close open questions and make kept
answers undeliverable. Startup repeats that cleanup before announcing
kept answers.

The wrapper claims an answer when it can start an input. The server saves
`handed_over` before releasing the body. An acceptance report can be
repeated without sending the body again. Pushing an ordinary instruction
would have left the wrapper responsible for holding it through restarts.
The inter-agent delivery ledger would have allowed a retry after an
ambiguous result, violating the single automatic handover guarantee.

## Consequences

A lost reply can leave the outcome unknown. Reading an answer explicitly
is still possible while the record remains. A failed file read or an
uncertain replacement disables questions until inspection and restart.
Ordinary restarts preserve the handover decision. Power loss, disk failure
and [restoring older data](../operations/server-update-and-rollback.md#operator-question-recovery)
can undo it. The guarantee excludes any replay by the engine itself.

## Addendum on exchanges

We kept a question open while the operator waited for the agent's reply.
A new state would have made older dashboards discard the whole snapshot.
An optional list of [exchanges](../reference/inter-agent/operator-questions.md#exchanges)
let each input keep its own handover record. We required an explicit
acknowledgment of revision support for answers after a rewrite because an
older client could reuse the same option number for a different choice.

We chose format 2 only while an exchange remained in the file. This kept
a deployment alone from making the file unreadable on a downgrade.
The owner and the new reader had to arrive together so that restart
cleanup could never leave a revoked agent's counter-question pending.
