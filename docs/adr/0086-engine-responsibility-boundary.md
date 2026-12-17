---
title: Responsibility boundary between kaoiro and the engines
description: kaoiro is the foundation for agents on different engines to work together. A problem that an engine already has gets documentation and a warning, not a forced change or a restriction, unless it prevents or impairs an operation kaoiro requires.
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

In principle, kaoiro provides the foundation and functions that agents on
different engines need to work together.

### F2: Problems that belong to an engine

For a problem inherent in an engine, kaoiro's response is limited to
documentation and a warning to the user. kaoiro does not force a change of the
engine's behaviour, and does not restrict its features. This is a limit, not a
duty to track every defect of every engine.

A problem is inherent in the engine when it also occurs without kaoiro. Compare
the same version and interface (CLI, SDK or protocol) under equivalent user
settings, and assess the effect of any setting kaoiro forces separately. A
problem that kaoiro causes is fixed in kaoiro. If both contribute, fix kaoiro's
part and warn about the rest. Measure this before deciding; do not infer it
from the symptom.

### F3: The exception

kaoiro may change or restrict an engine's behaviour only when the problem
prevents or impairs an operation that kaoiro as a whole requires:

- starting, stopping, resuming and resetting a session;
- delivering instructions and interrupting a turn;
- reporting the agent's state;
- relaying permission requests and questions, and returning the answers;
- delivering messages between agents.

These operations apply where kaoiro supports them for that engine. The problem
must actually prevent or impair coordination on that path. This list does not
require every engine to implement every operation.

"Safer", "cleaner" and "less confusing" are not reasons on their own. An
exception needs all of the following:

1. The design names the affected operation and gives a measurement.
2. Documentation and a warning are not enough to keep that operation working.
3. The change is the narrowest one that works, and the user is told about it.
4. The operator approves it.
5. The record says what would let kaoiro remove it.

For Codex goals, see the operator's decision in
[issue #1692](https://github.com/sakuraiyuta/kaoiro/issues/1692) and the
conditions for restoring support in
[issue #1694](https://github.com/sakuraiyuta/kaoiro/issues/1694).

### F4: What is not a restriction

- Passing through a setting that the operator or user chose. Overriding a
  default to work around an engine problem falls under F2.
- Declining a launch when conflicting settings prevent kaoiro from honouring the
  user's explicit choice, with guidance on how to resolve the conflict. An
  example is an Antigravity launch whose environment contradicts the configured
  sign-in, because a warning alone could let the billed account change unnoticed
  (operator decision, 2026-12-17).
- A limit on kaoiro's own functions, or a function that kaoiro does not support
  for an engine yet.

Using an official interface, such as a hook, or limiting a kaoiro function does
not exempt a restriction on the engine from F3.

### F5: Claims

Documentation does not present an engine's property as a protection that kaoiro
provides, and does not promise what only the engine can guarantee.

## Consequences

- Designs for engine adapters state which side causes the problem, and a review
  treats an unapproved restriction as a must-fix finding.
- Users keep the engine they know, including its risks. Warnings have to be
  easy to find, because kaoiro will not stop the behaviour for them.
- Existing restrictions stay until each one is checked against F3. This ADR
  neither changes nor approves them. The open checks are in
  [issue #1706](https://github.com/sakuraiyuta/kaoiro/issues/1706).
- Proposed restrictions are reviewed under this rule before adoption, including
  proposals already in progress.

## Alternatives considered

| Option | Decision |
|---|---|
| Harden every engine to one common level | Rejected. kaoiro would have to follow every engine release, and users would lose features they chose the engine for. |
| Decide case by case, as before | Rejected. Similar problems got different answers. |
| Never change an engine's behaviour | Rejected. [Issue #1692](https://github.com/sakuraiyuta/kaoiro/issues/1692) shows why: an engine feature made an agent look idle while it ran, and an interrupt had no effect. |
