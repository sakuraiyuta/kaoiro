---
title: Client declarations on the lobby
status: accepted
date: 2026-12-27
last_updated: 2026-12-29
related_adrs: [7, 9, 50, 93]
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
