---
title: Security release audit
status: accepted
last_updated: 2026-12-28
---

# Security release audit

Related security topics: [Security boundaries](../architecture/security-boundaries.md), [Security threat model](../architecture/security-threat-model.md), [Authentication and authorization](../reference/security/authentication-authorization.md), [Tool authorization](../reference/security/tool-authorization.md), [Security enforcement boundaries](../reference/security/enforcement-boundaries.md).

## Release-time audit checklist

For the pre-OSS audit (private Gitea issue 91), verify the following against the
[security boundaries](../architecture/security-boundaries.md) and the
[authentication and authorization](../reference/security/authentication-authorization.md) /
[tool authorization](../reference/security/tool-authorization.md) references,
and keep this checklist synchronized with the issue checklist.

- [ ] Each socket's unset-token behavior (warn + fallback / fail-closed) matches
  the document.
- [ ] Every OAuth login is rejected when the allowlist is unset, missing, or
  mismatched (ADR-0042 fail-closed).
- [ ] Provider access tokens do not remain in session / cookie / DETS / logs.
- [ ] The `AgentsChannel.handle_out` allow-list does not leak new envelopes
  (complete `sanitize_envelope_for` coverage + tests).
- [ ] No operator-only inbound event omits `require_operator/1` (grep + tests).
- [ ] Every operator-only HTTP route is covered by tests for anonymous 401 /
  viewer 403 / operator and admin success (issue #232): the routes behind
  `RequireOperatorPlug`, and the four `/api/push` routes, whose role check is in
  `PushController`. Check both dashboard and trusted web flows. Verify
  cookie-only cross-origin writes are blocked, lookup keys cannot manage
  a device, and cutoff, expiry and live role loss block sends and lookups.
- [ ] Dev fallback risk is assessed (`:prod` fails closed when tokens are unset,
  covered by tests; issue #133).
- [ ] No secret appears in logs (check Logger for token / cookie / signed token).
- [ ] `secret_key_base` used by `Phoenix.Token.sign` is not a fixed production
  value.
- [ ] Cookie SameSite / Secure / HttpOnly match production configuration intent.
- [ ] CSRF (`check_origin`) is enabled in production.
- [ ] `KAOIRO_TRUSTED_WEB_ORIGINS` is unset, or every origin in it still serves
  only a client the operator trusts.
- [ ] Adding envelope `ext` keys still strips them for viewers.
- [ ] A conversation row of `open_conversations_snapshot` still has exactly four
  fields, and only visible participants for a viewer (tests).
- [ ] Inter-agent body prompt-injection risk is documented in README / threat model.
- [ ] Server / client have no path to extend the wrapper `allowedTools` list, the
  tools that run without asking (tests).
- [ ] Antigravity: a missing, changed or foreign Stop hook registration refuses
  the start, and the permission relay answers `cancelled` for any ask that is not
  a live call of the open prompt window.
- [ ] `scripts/dev.sh` logs contain no secrets (grep `tmp/dev-logs/*.log`).
- [ ] Scan `git log --all -p` for token / .env / cookie / signed-token strings;
  none may enter commits intended for publication.
