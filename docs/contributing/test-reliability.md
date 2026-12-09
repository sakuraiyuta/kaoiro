---
title: Test reliability
status: accepted
last_updated: 2026-12-10
description: How to bound test waits and preserve timing assertions.
---

# Test reliability

Apply these rules when writing and reviewing tests.
[Operator decision](https://github.com/sakuraiyuta/kaoiro/issues/1524).

- **Wait bounds.** Give readiness, result, and cleanup waits enough time
  for the expected event to occur reliably under normal load. Return as
  soon as its completion condition holds. For example, wait for a
  complete port file publication before connecting to a helper. When a
  wait expires, preserve the failure and fix the underlying test defect,
  such as a race, an incomplete write, shared state, or a missing
  readiness signal.
- **Timing claims.** Keep the asserted threshold when the time itself is
  part of the contract, such as a watchdog deadline. Arrange the inputs
  and observation to leave headroom around that threshold. Any change
  that weakens the timing assertion calls for a separate decision.
  [Device token expiry example](https://github.com/sakuraiyuta/kaoiro/issues/1510).
