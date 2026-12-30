---
title: Assignment tables in read-only panels
status: accepted
date: 2026-12-30
last_updated: 2026-12-30
related_adrs: [92, 93]
---

# ADR-0095 — Assignment tables in read-only panels

## Context

A desk lead wanted to show who was doing each job and when its stages
changed ([issue #2161](https://github.com/sakuraiyuta/kaoiro/issues/2161)).
The existing table lacked stage times. Work records had no stages, so
inferring them from assignments or messages would misrepresent progress.

## Decision

We chose a [new catalog](../reference/protocol/panels-v2.md) with one
Assignments block. We kept [panel](0093-read-only-panels.md) ownership,
whole replacements and text fallback. Cell patches would save tokens but
still require whole writes for structural edits and another update rule.
Stable keys let the server preserve times across renames and moves. We
kept the source of each time so clients could mark earlier work reported
by its author. The frame stayed neutral. Only the stage marks gained colour.

## Consequences

A new author or target cannot inherit the last table automatically.
Older panel clients can read the text. A server that only understands v1
refuses the entire mixed panel file, including v1 rows, on rollback.
Keep the file intact and verify recovery with a compatible server before
enabling writes. Reports have their own file.
