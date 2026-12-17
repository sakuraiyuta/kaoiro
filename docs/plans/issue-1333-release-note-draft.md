---
title: Release note draft for Gemini API key authentication
description: Text for the next production release note about using Antigravity with a Gemini API key.
status: draft
last_updated: 2026-12-17
---

# Release note draft for Gemini API key authentication

Copy the sections below into the next
[release note](../release/README.md) that includes
[issue #1333](https://github.com/sakuraiyuta/kaoiro/issues/1333).

## Antigravity with a Gemini API key

Antigravity agents can now use a Gemini API key. Put the key in a `0600` file and
set `"auth": "gemini-api-key"` and `"api_key_file"` in the runner's `antigravity`
block, as described in
[Antigravity authentication](../operations/runner-install.md#antigravity-authentication).
Only Gemini models are available, and usage indicators are not shown. Google
bills a paid key by usage.

**`agy` passes the key on.** `agy` exports the key to the commands, hooks and MCP
servers it starts, as it does when you set `GEMINI_API_KEY` yourself. An agent
that prints its environment puts the key into the conversation. Use a separate
key for the runner, limit its usage, and do not combine it with an MCP server you
would not give the key to.

## Upgrade

Nothing changes unless you select `gemini-api-key`; the other authentication
methods still refuse `GEMINI_API_KEY` in the runner environment. This changes the
runner start path and the Antigravity wrapper, and is a high-risk release (fleet
start and turn lifecycle); follow
[High-risk change release](../operations/high-risk-change-release.md).

## Going back

An earlier runner does not know `gemini-api-key`. Before rolling back, stop the
agents that use it and configure another Antigravity method, or disable the
engine.
