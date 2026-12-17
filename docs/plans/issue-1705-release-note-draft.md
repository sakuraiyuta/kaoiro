---
title: Release note draft for Grok's Claude compatibility variables
description: Text for a later production release note about GROK_CLAUDE_*_ENABLED reaching Grok unchanged.
status: draft
last_updated: 2026-12-17
---

# Release note draft for Grok's Claude compatibility variables

Copy the sections below into the [release note](../release/README.md) that
includes [issue #1705](https://github.com/sakuraiyuta/kaoiro/issues/1705).

## Grok agents receive the `GROK_CLAUDE_*_ENABLED` variables

Grok agents now receive the `GROK_CLAUDE_*_ENABLED` variables from the runner's
environment. kaoiro removed them before, so a value that is already set there
can start to take effect. For hooks, a value that Grok recognizes overrides its
`config.toml`.

## Upgrade

Check `GROK_CLAUDE_HOOKS_ENABLED` in the runner's environment before you
upgrade, because hooks written for Claude Code can block tools or keep a turn
from finishing. Without such a variable nothing changes. See
[Permission projection](../reference/engines/grok-acp.md#permission-projection)
for how to turn these hooks off.

This is a high-risk (turn lifecycle) release for Grok agents where a variable is
already set; follow
[High-risk change release](../operations/high-risk-change-release.md). It does
not change how the runner starts.
