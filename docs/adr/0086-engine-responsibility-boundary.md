---
title: Responsibility boundary between kaoiro and the engines
description: kaoiro is the foundation for agents on different engines to work together. A problem that an engine already has gets documentation and a warning, not a forced change or a restriction, unless it blocks an operation kaoiro requires.
status: accepted
date: 2026-12-17
last_updated: 2026-12-17
related_adrs: [38, 75, 77]
---

# ADR-0086 — Responsibility boundary between kaoiro and the engines

## Context

kaoiro runs agents on CLIs and SDKs that other vendors build. These engines
have their own defects, defaults and risks. Until now each case was decided on
its own: some were documented, and some made kaoiro switch off or refuse a
feature of the engine. No rule said which one to choose.

The case that led to this decision is
[issue #1333](https://github.com/sakuraiyuta/kaoiro/issues/1333). An engine
passes the user's API key to the commands and MCP servers it starts, with or
without kaoiro. The operator decided that this needs a warning only, and then
made the principle a basic rule of the project (2026-12-17).

## Decision

### F1: What kaoiro provides

kaoiro provides the foundation for agents on different engines to work
together, and the functions that this needs. It does not correct, harden or
replace the engines.

### F2: Problems that belong to an engine

When a problem exists in the engine itself, kaoiro documents it and warns the
user. kaoiro does not force a change of the engine's behaviour, and does not
restrict its features.

A problem belongs to the engine when it also occurs without kaoiro, with the
same version and equivalent settings. A problem that kaoiro causes is fixed in
kaoiro. If both contribute, kaoiro fixes its own part and documents the rest.
Measure this before deciding; do not infer it from the symptom.

### F3: The exception

kaoiro may change or restrict an engine's behaviour only when the problem
blocks an operation that kaoiro as a whole requires:

- starting, stopping, resuming and resetting a session;
- delivering instructions and interrupting a turn;
- reporting the agent's state;
- relaying permission requests and questions, and returning the answers;
- delivering messages between agents.

"Safer", "cleaner" and "less confusing" are not reasons on their own. An
exception needs all of the following:

1. The design names the blocked operation and gives a measurement.
2. Documentation and a warning are not enough to keep that operation working.
3. The change is the narrowest one that works, and the user is told about it.
4. The operator approves it.
5. The record says what would let kaoiro remove it.

### F4: What is not a restriction

- Passing on a setting that the operator or the user chose. The default stays
  the engine's own default.
- Using the engine's official interfaces for the operations listed in F3, such
  as a hook that relays a permission request.
- Limits on kaoiro's own functions.

### F5: Claims

Documentation does not present an engine's property as a protection that kaoiro
provides, and does not promise what only the engine can guarantee.

## Consequences

- Designs for engine adapters state which side causes the problem, and a review
  treats an unapproved restriction as a must-fix finding.
- Users keep the engine they know, including its risks. Warnings have to be
  easy to find, because kaoiro will not stop the behaviour for them.
- Existing restrictions stay until each one is checked against F3. This ADR
  does not change any behaviour by itself.

## Alternatives considered

| Option | Decision |
|---|---|
| Harden every engine to one common level | Rejected. kaoiro would have to follow every engine release, and users would lose features they chose the engine for. |
| Decide case by case, as before | Rejected. Similar problems got different answers. |
| Never change an engine's behaviour | Rejected. [Issue #1692](https://github.com/sakuraiyuta/kaoiro/issues/1692) shows why: an engine feature made an agent look idle while it ran, and an interrupt had no effect. |
