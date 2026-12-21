---
title: Allow Grok's requests for kaoiro's own tools
description: On a measured Grok build, the wrapper answers Grok's request for a registered kaoiro tool with a one-time allow instead of asking the operator.
status: accepted
date: 2026-12-21
last_updated: 2026-12-21
related_specs: [grok-acp, tool-authorization]
related_adrs: [80, 85]
---

# ADR-0087 — Allow Grok's requests for kaoiro's own tools

## Context

Grok 2.0.21 asks before every kaoiro tool call in the standalone trial, also
before `whoami`. Every message between agents then waits for the operator, so
agents cannot work together
([issue #1793](https://github.com/sakuraiyuta/kaoiro/issues/1793)). For
`agy`, decision 2 of [ADR-0080](0080-antigravity-native-permissions.md)
already allows the wrapper's own tools.

Unlike `agy`'s, Grok's request does not show which server a tool belongs to. A
session with only another server named `kaoiro` produced the same request. What
separates them is how Grok ranks servers of one name, which can change with
the version.

## Decision

1. The wrapper answers a request for one of its own tools with the option of
   kind `allow_once`, when every condition of the
   [contract](../reference/engines/grok-acp.md#requests-for-kaoiros-own-tools)
   holds. Otherwise the request is handled as before. The regular installation
   and the trial use the same rule.
2. It applies only to the Grok builds listed in
   `wrapper/grok/src/grok/own_tools.ts`. Both the `--version` line and the
   version that the running process reports must match.
3. A build is added only after a measurement on it: a server of the same name
   in Grok's settings and in the main agent's definition, a model switch,
   subagents, the fields of the request, and the arguments after a hook
   rewrote them. Build 2.0.21 is the exception described below.
4. Tools with a kaoiro dialog of their own keep it.

## Evidence for 2.0.21

Measured on 2026-12-21 on Linux x64 in a container, with a fake model and
Grok's sandbox off:

- With a server named `kaoiro` in Grok's settings as well, new, resumed and
  loaded sessions called only the wrapper's server. The other one started and
  was never called. When the wrapper's server went away, at four different
  points, calls failed and did not move to the other server.
- Arguments that a hook had rewritten were in the request, and the same
  arguments reached the server.
- A subagent's request carries the subagent's id in
  `_meta["x.ai/requestingSessionId"]`.

Not measured, but inferred: that an agent definition cannot supply the
`kaoiro` server. Grok's bundled guide says that on its daemon route the
`mcpServers` of a definition do not apply. A subagent could start another
subagent, which by the same guide shows the daemon route, and a definition
that named `kaoiro` never started its server. No form of definition made a
server appear, however, so there is no positive control. A model switch, macOS
and arm64 were not measured.

## Consequences

- A message between agents is sent without a confirmation. The operator reads
  it afterwards in the dashboard.
- kaoiro keeps no record that it answered a request.
- A Grok update brings the requests back until its build is measured.
