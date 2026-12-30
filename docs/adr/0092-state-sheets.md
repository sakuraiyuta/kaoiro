---
title: Private state sheets per matter and between matters
status: accepted
date: 2026-12-28
last_updated: 2026-12-30
related_adrs: [90, 91, 93, 95]
---

# ADR-0092 — Private state sheets per matter and between matters

At acceptance this was a design decision. The first implementation step
covered the rules and text format only.

## Context

An operator needs to see where each agent has got to without reading several
logs ([issue #2092](https://github.com/sakuraiyuta/kaoiro/issues/2092)).
A public status line follows the agent between rooms. Copying a report there
would disclose private text and leave no final report on a closed matter.

## Decision

Keep the latest report per authenticated agent. Only operators and admins
can read a whole sheet. An agent can read and replace its own row in its
current room. Keep the display name and UTC time of the report. Show live
public status separately for current members. Reports never change it or
count as requests for operator action.

Require a target and the author's expected revision, zero for an absent row.
Use the open matter ID, otherwise tag the last closed matter ID in close
order or, before the first close, the room ID. Start empty at each change.
Reject late writes and oversized fields. Require progress, clear an omitted
next action and keep an omitted course. An explicit list replaces the whole
course, including an empty list to clear it. Render plain text from those
same fields.

Keep up to 128 authors per matter, including former members. Increment each
author's revision independently. Between matters, remove departed, deleted
and revoked authors on each save before applying the limit. Keep offline
members. Advance past the maximum revision **before** removal so a return
cannot make an old positive revision valid again. A delayed zero can still
create a missing row in the same gap.

Give sheets a separate owner and a file per matter plus one gap file per
room. A single file would rewrite all history on each report. Sharing the
[Matters](0090-room-matters.md) process would queue edits behind that work.
In a prototype, 128 simultaneous maximum escaped reports took 5.27 seconds
in total while listing and editing matters each took under 2 ms. Production
storage and fan-out were outside the measurement. Send changes between
snapshots to avoid encoding the entire sheet on each save.

Stage and sync before checking authority, membership, pruning and revision
again. Ask Matters for the current target last, within a shared 500 ms
check budget. A close ordered first prevents the save. Otherwise one
replacement can finish after close on the original target. Serialize reads
through the same owner so the first successful closed read is final.

## Consequences

Reports are voluntary and can go stale. Existing wrappers need a restart.
A missed notification can leave a stale view until rejoin. Past gaps become
inaccessible when a matter opens. There is no erasure control or revision
history. Matter files accumulate, and ordinary restart recovery depends on
keeping both stores together. Power loss or restoring older files can lose
reports.

A move or revocation can overlap a save. Timeout can precede commit, so read
back before deciding what to send. A stall can delay all sheets. Repeated
owner failures can disable sheets until server restart, independently of
matters and questions. Unavailable matter history disables sheets too.
