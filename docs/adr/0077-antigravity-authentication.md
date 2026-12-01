---
title: Declare Antigravity authentication before launch
status: accepted
date: 2026-11-22
related_adrs: [57]
---

# ADR-0077 — Declare Antigravity authentication before launch

## Decision

The runner requires an explicit Google Cloud authentication method before
launching an Antigravity wrapper or requesting its model catalog. Personal
sign-in and AI Studio keys are outside the supported methods.
The operator chose Cloud ADC and sign-in with a selected Google Cloud project
in [issue #1181](https://github.com/sakuraiyuta/kaoiro/issues/1181).
The [Antigravity Additional Terms](https://antigravity.google/terms) restrict
access through third-party software and distinguish administrator-governed
Cloud offerings. The operator deferred AI Studio key support pending
clarification of the business API key provision.

The Antigravity team confirmed this boundary in
[antigravity-cli#1802](https://github.com/google-antigravity/antigravity-cli/issues/1802#issuecomment-7276404256)
(2026-11-30). A setup where another agent sends prompts to `agy acp` is not
supported on a consumer personal sign-in. Google Cloud credentials or a
Gemini API key remain the supported path, and no consumer-plan exception is
committed. The record is on
[issue #1261](https://github.com/sakuraiyuta/kaoiro/issues/1261), and Gemini
API key support stays deferred in
[issue #1333](https://github.com/sakuraiyuta/kaoiro/issues/1333).

## Consequences

The runner checks the declaration, environment markers and accessibility of
the ADC source. It does not open credentials or infer the account or project.
Project-selected sign-in is an operator declaration: the runner cannot
distinguish it from a cached personal sign-in. The same limit applies to the
model catalog probe. Credential precedence with both sign-ins present has
not been measured. See the [measurement](../evidence/antigravity/agy-1.5.14-authentication.md)
and [host setup](../operations/runner-install.md#antigravity-authentication).

The check applies to each new wrapper. A refused restart retains its existing
child, which can still start engine processes. Stop that agent explicitly
when withdrawing authorization. A refused automatic crash restart has no
request to correlate and reports the diagnostic in the runner journal.
The separate version probe remains available.

## Amendment, 2026-12-01

The operator approved explicit `personal-sign-in` for a deployment used
only by the individual subscriber ([issue #1335][opt-in]). The decision
uses the revised Section 6 and FAQ. It preserves the requirement for a
declaration and leaves the two Cloud methods intact. kaoiro delegates
login to the official CLI and cannot identify the payer or enforce
subscriber-only access. See the [terms and authentication evidence][evidence]
and the [setup procedure](../operations/runner-install.md#antigravity-authentication).

[opt-in]: https://github.com/sakuraiyuta/kaoiro/issues/1335#issuecomment-7314027623
[evidence]: ../evidence/antigravity/personal-sign-in.md
