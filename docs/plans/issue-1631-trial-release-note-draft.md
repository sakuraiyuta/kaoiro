---
title: Release note draft for offering Codex in the standalone trial
description: What the trial part of issue 1631 changes for trial users.
status: draft
last_updated: 2026-12-17
---

# Release note draft for offering Codex in the standalone trial

Copy the sections below into the first
[production release note](../release/README.md) that includes the trial part
of [issue #1631](https://github.com/sakuraiyuta/kaoiro/issues/1631).

## Codex in the standalone trial

Setup of the standalone trial now offers Codex next to Claude Code. Codex runs
there without its own command sandbox, so setup shows separate terms and
leaves Codex out unless you type `y`. Sign-in uses a device code, which you
first turn on in your ChatGPT security settings. Read
[Codex in the trial guide](../operations/standalone-trial.md#codex) before you
choose it.

A regular installation does not change.

## Upgrade

A trial that is already set up keeps its engines. Run
`sh ./kaoiro-trial setup` to add Codex.

## Going back

An earlier trial version does not offer Codex. After a setup with Codex it
asks the setup questions again. Your sign-ins are kept.
