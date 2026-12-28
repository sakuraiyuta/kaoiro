---
title: Room matters with one file owner
status: accepted
date: 2026-12-27
last_updated: 2026-12-29
related_adrs: [21, 50, 72, 91, 92]
---

# ADR-0090 — Room matters with one file owner

## Context

An operator needed to identify current work and keep its record beyond
room deletion and ordinary server restarts
([issue #2012](https://github.com/sakuraiyuta/kaoiro/issues/2012)).
A field on a room would have shared the room's lifetime. Agent status
belonged to individual agents and could change at any time.

## Decision

We gave [matters](../reference/inter-agent/matters.md) one supervised
owner independent of room routing. Open observed the room before submission
and kept its name. The owner serialized edits, limited open work and ordered
history by close operations so clock changes could not break pagination.
It sent both initial and live snapshots to preserve their order per channel.
Only operators and admins received these records.

We chose a complete versioned JSON document for infrequent human edits.
DETS repair could modify damaged data and recover only part of a history.
Disabling repair would have left a separate recovery problem after an
unclean stop. Whole-file replacement let the owner reject a malformed
document as a unit and keep the previous file through staging failures.

## Consequences

Each change rewrote history. Encoding one row at a time into binary JSON
fragments limited the intermediate memory for escaped text. A checked
file sync, close and same-directory rename covered ordinary restarts.
We excluded host power loss and directory sync from the guarantee.

When replacement became uncertain, the owner stopped serving matters
to avoid overwriting a possible commit from stale memory. We chose manual
inspection and recovery over automatic reload or repair. A fresh owner
could not distinguish missing data from first use.
