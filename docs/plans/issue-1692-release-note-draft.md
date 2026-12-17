---
title: Release note draft for Codex goals
description: Text for the next production release note about Codex goals being unavailable in kaoiro.
status: draft
last_updated: 2026-12-17
---

# Release note draft for Codex goals

Copy the sections below into the next
[release note](../release/README.md) that includes
[issue #1692](https://github.com/sakuraiyuta/kaoiro/issues/1692).

## Codex goals are unavailable in kaoiro

Codex agents started by kaoiro can no longer use Codex goals, even when goals
are enabled in the Codex home or in a trusted project's configuration. With an
active goal, Codex kept starting turns of its own that kaoiro neither showed
nor stopped. Support for goals is tracked in
[issue #1694](https://github.com/sakuraiyuta/kaoiro/issues/1694).

A goal that a session already holds stays stored as `active`. The updated
wrapper does not continue it.

## Upgrade

This changes the Codex wrapper and is a high-risk (turn lifecycle) release for
Codex agents; follow
[High-risk change release](../operations/high-risk-change-release.md). A wrapper
started before the update keeps the old behaviour until it is replaced.

## Going back

A session with an active goal can continue by itself again when it is resumed
without this change: after a rollback to an earlier wrapper, or with Codex
directly. Before resuming it that way, set the following in `config.toml` of the
[Codex home](../operations/codex-home.md) and start a new process:

```toml
[features]
goals = false
```

This is not enough in a trusted project whose configuration sets
`goals = true`: the project setting wins over the home. Remove that setting, or
start a new session instead.
