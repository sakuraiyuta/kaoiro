---
title: OpenCode external ACP engine
status: accepted
last_updated: 2026-12-14
---

# OpenCode external ACP engine

OpenCode runs as an opt-in text engine on Linux x64. The runner starts a
checkout-built wrapper, which joins kaoiro and starts one supervised
`opencode acp` child. The wrapper and its workspace libraries must come
from the same commit.

## Build and register

Run `pnpm install --frozen-lockfile` at the checkout root, then
`pnpm --filter '@kaoiro/opencode...' build`. The wrapper entry is
`wrapper/opencode/dist/index.js`.

Create a wrapper settings JSON file. Supply absolute paths and a static
catalog. The configured default must appear in that catalog and must agree
with `model` in the OpenCode configuration.

Set `executable` to the OpenCode 2.4.3 Linux x64 binary from
`@opencode/cli-linux-x64@2.4.3`. Store it in a trusted, immutable
installation path. The wrapper verifies its SHA-256 before launching it:

```text
a96b460eb050b92ae49ab6598d6652790870c8e211c325ad907f89ebd54ea184
```

```json
{
  "executable": "/opt/opencode/bin/opencode",
  "config": "/opt/kaoiro/opencode.json",
  "defaultModel": "ollama/local-model",
  "models": [
    { "value": "ollama/local-model", "display_name": "Local model" }
  ]
}
```

Use OpenCode's native v2 provider configuration in the second file.
Every provider in that file needs an explicit loopback HTTP
`settings.baseURL`, even when its use is denied by policy. Each model in
the wrapper catalog must appear in its provider's `models` map. Restrict native
`provider.use` to the listed local providers. Set a deliberate native
permission policy for the trusted workspace, including `ask` for any
tool use you want the operator to confirm. OpenCode can still read project
and managed settings, so use a trusted project with compatible settings.
Use a dedicated account or an OS isolation boundary when the project
must be restricted.

Configure the runner with an explicit command and the desired CWD in
its usual allowlist. If using an explicit `capabilities` list, include
`opencode` and restart the runner to run discovery again.

```json
{
  "external_engines": [
    {
      "id": "opencode",
      "command": [
        "/usr/bin/node", "/opt/kaoiro/wrapper/opencode/dist/index.js",
        "--settings", "/opt/kaoiro/opencode-wrapper.json"
      ]
    }
  ]
}
```

See the [launch contract](../protocol/launch-contract.md#configured-commands)
for the limits on `describe` and the private launch file.

## Sessions and tools

The wrapper adds kaoiro's personality prompt as a private OpenCode
instruction file. It starts with a per-member home and XDG directories,
passes the managed-agent marker, and uses authenticated HTTP MCP on
loopback. It serves `send_to_agent`, `list_agents`, and `whoami` with
normal inter-agent delivery. OpenCode supplies a native session ID with
each MCP call. For peer sends, the wrapper requires the current turn's
ID and checks that the turn and server connection are still active
before pushing. When the turn ends after the server accepted the message,
the tool result is a
[receipt](../inter-agent/send-and-wait.md#a-send-accepted-before-its-turn-ended)
rather than a stale call. OpenCode 2.4.3 cancels a call that its code tool left
behind without closing the HTTP request; that ends the call's
[reply wait](../inter-agent/send-and-wait.md#synchronous-reply-wait-send_to_agentwait_for_response).
A native tool's final status and the receiver's
acceptance are separate.

The prompt exchange alone decides the turn result, as for the other
engines. A failed tool call (including one projected from a child session)
or a denied permission request does not mark the turn as an error: when
OpenCode ends the prompt with `end_turn`, the turn is complete. A turn is
an error when the prompt request fails (`opencode_prompt_failed`), the
connection is lost (`opencode_disconnected`), or the stop reason is neither
`end_turn` nor `cancelled` (`opencode_incomplete`); a `cancelled` stop is an
interrupt. The wrapper writes no tool rows to the log, so a failed tool is
visible only in the model's reply, and a failed send only as the absence of
its message row. When an error turn did send messages, the dashboard shows
how many and withholds Resend
([Turn error row](../ui/design.md#turn-error-row)).

The first turn uses the initial native session. Each later turn uses a
fresh fork of the private conversation, retaining its history and model.
The wrapper deletes the superseded private session after recording the
new ID locally. The copy takes longer as the conversation grows. An
interrupt during this preparation skips the pending prompt. A failed
handoff stops the wrapper. Use fresh Restore to start again.

A disconnected member can be restored under the same kaoiro agent ID,
with a fresh OpenCode session and its saved launch model. Native
transcripts are not replayed and the original launch prompt is not
repeated. Stop before requesting fresh Restore on a live member.
Native resume, enumeration, catalog refresh, reset, attachments, operator
questions, and runtime model, effort, and permission switches are
unavailable.

Startup reports the confirmed model, source and working directory.
This local provider has no measured account rate limit or reliably
reported context-window snapshot. Engine-neutral permission intent is
unavailable for external engines; native per-tool decisions still use
the permission dialog. Startup has 30 seconds after join. Each turn
handoff has a separate 30-second deadline. The per-tool approval window
is 60 seconds, and the inactivity watchdog is 30 minutes with a
3-second cancel grace. It closes the child and ToolHost on stop or loss
of the server connection.

For the release procedure, classify this wrapper and its shared transport
changes as TL. Engines affected: all. B5: plain shell only.

## Child tasks

The wrapper enables `opencode/child-session-updates` in the ACP initialize
request. Initialization requires the pinned engine to confirm support with
boolean `true` before a native session is opened.

OpenCode emits `opencode/session/child_update`. For each observed direct
child, `created` starts a `local_agent` task. `completed`, `failed` and
`interrupted` end it as completed, failed and stopped, respectively. The
native child session ID is the task ID. The wrapper admits at most 64
starts per native root and 64 active children across the connection.

TaskRing continues to show an active child after the parent responds or is
interrupted. As a fork starts, the previous root stops admitting children
and can still report terminals for tracked children. A child whose terminal
never arrives remains visible until the wrapper disconnects.

Child progress projected onto the parent is delivered through the standard
ACP update handler until the matching prompt response. Child lifecycle
notifications are independent of the parent's response and tool status.
See the [measurement record](../../evidence/opencode/child-session-updates.md).
