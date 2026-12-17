---
title: Release note draft for Codex in the standalone trial
description: What the server, runner, wrapper and dashboard part of issue 1631 changes for a regular installation.
status: draft
last_updated: 2026-12-17
---

# Release note draft for Codex in the standalone trial

Copy the sections below into the first
[production release note](../release/README.md) that includes the server,
runner, wrapper and dashboard part of
[issue #1631](https://github.com/sakuraiyuta/kaoiro/issues/1631).

## Codex in the standalone trial, first part

The server, runner, wrapper and dashboard can now run Codex in the fixed form
that the standalone trial needs
([ADR-0064 D6](../adr/0064-codex-app-server-approval-requests.md#d6--the-standalone-trial-2026-12-17)).
The trial itself still leaves Codex out. A later change offers it there.

A regular installation keeps its Codex behaviour. The form depends on
`KAOIRO_STANDALONE=true` in the runner's environment, which only the trial's
start stage is meant to set. Do not set it for a regular runner: every Codex
agent would then run without a sandbox.

One message changed. When a Codex agent stops at the permission check, the
dashboard and the notice to the sending agent now say "the same permission
values" instead of naming the sandbox and network. What the button sends is
unchanged for a regular agent.

## Upgrade

This is high risk for the Codex turn lifecycle, because it changes the Codex
wrapper's host and CLI and the code that writes every launch file. Follow the
[high-risk release procedure](../operations/high-risk-change-release.md).
Confirm one turn of a restored Codex agent. There is no new setting and no
change to stored data.

## Going back

Install the previous release. Nothing needs to be converted.
