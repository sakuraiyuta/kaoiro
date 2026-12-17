---
title: Release note draft for Codex configuration inheritance
description: Usage statistics and internal sub-agent settings after issue 1704.
status: draft
last_updated: 2026-12-17
---

# Release note draft for Codex configuration inheritance

Copy the sections below into the first
[production release note](../release/README.md) that includes
[issue #1704](https://github.com/sakuraiyuta/kaoiro/issues/1704).

## Codex usage statistics and sub-agents

Codex app-server launches now use your Codex analytics setting. When
`[analytics] enabled` is unset, the built-in metrics are off, but Codex may
send usage events to OpenAI. ChatGPT sign-in allows all eligible events.
API-key authentication allows only eligible plugin-related events. Setting
`enabled = true` also enables the built-in metrics, even without a sign-in.
It needs no `[otel]` setting because the built-in exporter is the default.
To turn off usage events and built-in metrics, set `enabled = false` under
`[analytics]` in `config.toml` in the
[Codex home used by the runner](../operations/codex-home.md).
Custom OTLP collectors follow their own settings. These behaviors were
determined by reading the Codex 0.177.4 source without measuring network
transmission. See
[Usage statistics](../reference/engines/codex-app-server.md#usage-statistics).

An omitted `codex.internal_subagents` now leaves the decision to Codex.
If your `runner.config.json` has `"internal_subagents": true`, the setting
continues to override Codex's legacy `[features] multi_agent` value. To defer to
Codex on subsequent wrapper launches, remove the line and restart the runner.
An explicit `false` in the runner still disables sub-agents. In Codex
0.177.4, `[agents] enabled = false` disabled every measured model when the
v2 feature was not explicitly enabled. Legacy `[features] multi_agent = false`
leaves models with a catalog version enabled, and a resumed thread can retain
its stored version under that legacy setting. See
[Codex sub-agent precedence](../adr/0038-codex-internal-subagents-toggle.md).

## Upgrade

This is high risk for the Codex turn lifecycle. Follow the
[high-risk release procedure](../operations/high-risk-change-release.md).
The runner's startup is unaffected: the supervisor builds the launch file
after startup, the catalog probe's argv changes only when refreshing the
catalog, and the config parser change is a comment. The changes take effect
for replacement wrapper processes.

## Going back

An older wrapper forces analytics off. An older runner and wrapper can force
the legacy sub-agent feature on when the runner option is absent. Keep
`codex.internal_subagents` set to `false` before restoring agents to a release
that includes [issue #1700](https://github.com/sakuraiyuta/kaoiro/issues/1700)
if they must start with sub-agents disabled.
