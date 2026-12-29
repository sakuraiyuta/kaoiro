---
title: Security boundaries
status: accepted
last_updated: 2026-12-30
---

# Security boundaries

Related security topics: [Security threat model](security-threat-model.md), [Authentication and authorization](../reference/security/authentication-authorization.md), [Tool authorization](../reference/security/tool-authorization.md), [Security enforcement boundaries](../reference/security/enforcement-boundaries.md), [Security release audit](../operations/security-release-audit.md).

## Purpose

Authentication and authorization are defined across the protocol, threat model,
and individual ADRs. This document is an overview of **which mechanism protects
each boundary and which privilege applies after crossing it**, collecting each
boundary's mechanism, implementation location, and unset behavior in one place.

Build the [release security audit](../operations/security-release-audit.md) checklist from this document.
While [threat-model](security-threat-model.md) covers “what is considered a threat and
how it is mitigated,” this document maps “the boundaries currently implemented.”
**WHY** belongs in ADRs / the threat model; **HOW** belongs here and in code
references.

### Overall topology

```mermaid
flowchart LR
  W["N wrappers"] -->|ws| WS["/wrapper<br/>KAOIRO_WRAPPER_TOKENS<br/>or signed (ADR-0024)"]
  R["N runners"] -->|ws| RS["/runner<br/>KAOIRO_RUNNER_TOKENS"]
  C[Client dashboard] -->|ws| CS["/client<br/>cookie + ticket (ADR-0013)<br/>token or OAuth identity (ADR-0042)"]
  NC[Native client] -->|"https: device grant,<br/>bearer for HTTP + ticket"| CS
  WS --> SRV[Phoenix Server]
  RS --> SRV
  CS --> SRV
  SRV -->|"envelope (admin/operator/viewer)"| CS
```

### HTTP entry for the device authorization grant

The endpoint's `plug Plug.Parsers` line is replaced by
`KaoiroServerWeb.Parsers` (`server/lib/kaoiro_server_web/endpoint.ex`): a POST
to `/oauth/device` or `/oauth/token` is read by `NativeOAuthInput`, which
checks transport, content type, query string, size, encoding and duplicate
keys in that order and leaves its verdict in `conn.private` instead of
raising; every other request goes to `Plug.Parsers.call/2` with the same
options. A parser exception before the router is rendered with the connection
from before `Plug.SSL`, without the controller's headers, which is why the two
native endpoints do not use it
([ADR-0070](../adr/0070-device-authorization-grant.md) decision 7).

Every other request whose body the parsers reject gets the same treatment:
its 400 carries neither the `SecurityHeaders` output nor `x-request-id`, and
no HSTS. This is a known limitation, not a defect. The response holds no
client-controlled content, HSTS reaches the browser through every other
response, and `Plug.RequestId` runs before the parsers, so the request id
stays in the log metadata. [Issue #940](https://github.com/sakuraiyuta/kaoiro/issues/940)
records the measured candidate fix, which wraps the parser boundary with
`Plug.Conn.WrapperError.reraise`.

## Permission control (two-axis model)

With the Codex adapter ([ADR-0032](../adr/0032-codex-adapter.md)), represent the
common permission abstraction at agent level as two-axis `ext.permission` (do
not duplicate axes inside `pending_permission`; ADR-0033 F1).

See [Permission state](../reference/protocol/permission-state.md#two-axis-extpermission-2026-07-10-adr-0033)
for the field contract and per-engine stamping.

## Known gaps (design choices and not yet addressed)

| Area | Current state | Compensation | Related |
|---|---|---|---|
| **Inter-agent ACL** | No server-side allowlist for A→B sends | Only Claude's per-call operator dialog, shown in default-family permission modes and skipped for an [approved pair in the current permission epoch](../reference/security/inter-agent-tool-authorization.md#automatic-approval-conversation-scoped-whitelist-adr-0044-f2-addendum-option-b). Codex, Grok and Antigravity send without a dialog | [#17](https://github.com/sakuraiyuta/kaoiro/issues/17), intentional Phase 1 choice |
| **Message inspection** | Server does not interpret payloads (size cap only) | None — prompt-injection attacks pass through | [#18](https://github.com/sakuraiyuta/kaoiro/issues/18), Phase 2 |
| **Operator role granularity** | Issue #188 introduced admin / operator / viewer, but operators still have full power (spawn / interrupt / approve / clear, etc.). Per-pair permission demotion is not implemented | None — single-tenant assumption | [issue #189](https://github.com/sakuraiyuta/kaoiro/issues/189) (per-pair permissions, [ADR-0050](../adr/0050-principal-model-and-graded-access-control.md) D3) |
| **Immediate token revocation** | **Forced disconnect of active WS is implemented ([#47](https://github.com/sakuraiyuta/kaoiro/issues/47))**: logout (`DELETE /session`) and refresh 401 for a revoked credential call `disconnect_sockets/1`, broadcasting disconnect on the socket-id topic and dropping all connections. A dashboard then asks for a new ticket: a revoked credential gets 401, while another browser whose cookie is still valid after a logout [reconnects](../reference/security/authentication-authorization.md#cookie--ticket-sessions-adr-0013). Delivery occurs when a detection trigger arrives rather than as an immediate push | Triggers are the next operator action (gate re-resolution in [#148](https://github.com/sakuraiyuta/kaoiro/issues/148)) / change-driven OAuth allowlist disconnect ([#160](https://github.com/sakuraiyuta/kaoiro/issues/160), including passive sockets) / 12-hour refresh / reconnect / explicit logout. Changing a shared `KAOIRO_CLIENT_TOKENS` value still requires restart because env is not reloaded (out of #160 scope) | Implemented |
| **Signed-token revoke** | **Per-agent ID denylist implemented (2026-07-23, [#72](https://github.com/sakuraiyuta/kaoiro/issues/72))**: TokenDenylist DETS + `Auth.authorize_wrapper` check + `delete_agent` auto-revoke + explicit operator revoke handler + live disconnect via revoked broadcast | Key rotation remains the heavy option that revokes the whole fleet | Implemented |
| **Sandbox enforcement (antigravity)** | The sandbox axis is advisory: `agy`'s own mode and `--sandbox` decide each call, and they are not a boundary against the model (`auto` approved a sandbox bypass by itself in 2 of 3 measured attempts) | `ext.permission.enforcement = "advisory"` plus a permanent dashboard badge; cells with no native counterpart are refused | [ADR-0080](../adr/0080-antigravity-native-permissions.md) |
| **Planted hooks (antigravity)** | In `auto` and `accept-edits` the model can write hook files without asks, and a planted `PreToolUse` hook runs outside the sandbox | Only a change to kaoiro's own Stop-only customization tree is detected, when the input settles; a planted Stop hook refuses the next start | [ADR-0080](../adr/0080-antigravity-native-permissions.md) |
| **Antigravity individual entitlement** | No per-user ownership check for personal sign-in | Section 6(c) requires single-person use. Restrict the deployment and every route to this profile to its subscriber | [Authentication setup](../operations/runner-install.md#antigravity-authentication) |
| **Antigravity Gemini API key boundary** | kaoiro keeps the key out of the environment of the runner, the wrapper, `agy acp` itself, the probes and the other engines. **`agy` then exports it as `GEMINI_API_KEY` to the commands, hooks and MCP servers it starts**, as it does when you set the variable yourself, so the model, tool output and each of those MCP servers can see it. Code running as the runner's OS user can also read `api_key_file`. Google may review and train on content sent to `Unpaid Services`, and clients for users in the EEA, Switzerland or the UK must use `Paid Services`. `GEMINI_API_KEY` set in the runner env stops Antigravity launches but is inherited by the other engines | Use a separate key with a usage limit and no MCP server you would not give it to. Run code you do not trust under another OS user. Use a billing-linked `Paid Services` key for confidential data or EEA/Switzerland/UK users, and unset `GEMINI_API_KEY` in the runner service environment | [Setup](../operations/runner-install.md#antigravity-authentication), [evidence](../evidence/antigravity/gemini-api-key.md) |
| **xAI API key in the standalone trial** | kaoiro keeps the key out of argv, logs, the runner's environment and the other engines. To list Grok's models, the runner reads the key and gives it to that process alone. **Grok exports it as `XAI_API_KEY` to the commands that it starts**, and every agent of the trial runs as the same user and can read the saved keys of all engines | Use a separate key that you can revoke | [Trial guide](../operations/standalone-trial.md#api-keys), [one method](../reference/deployment/standalone-trial.md#one-method-of-codex-grok-and-muse-code) |
| **Multi-tenant isolation** | Every operator can control every agent (OAuth identifies people but has no agent-owner boundary) | None — single-tenant assumption | [ADR-0042](../adr/0042-oauth-allowlist-login.md), out of scope |
| **Dev fallback leakage risk** | **Resolved (2026-07-25, [#133](https://github.com/sakuraiyuta/kaoiro/issues/133))**: `:dev`/`:test` still allow all wrappers and runners when unset (client tokens fail closed in every environment); `:prod` fails closed when unset (2026-08-02 revision: wrapper accepts only server-minted signed tokens, whose signature derives from `secret_key_base`) | Startup WARN log (environment-specific wording) | Implemented |
| **Audit logging** | No durable record of who sent what to which agent and when | None | Future |
| **Tool-input masking** | Command lines / paths are shown raw in the operator dialog | Operator-only delivery + input dropped above 16KB | Future |
| **Runner-less wrapper auth** | A static `KAOIRO_WRAPPER_TOKENS` pair authenticates a wrapper from any address; the server does not check the source address | Leave `KAOIRO_WRAPPER_TOKENS` unset in `:prod` so only spawn-minted signed tokens authenticate | [#71](https://github.com/sakuraiyuta/kaoiro/issues/71) |
| **Session cookie revocation** | One browser login cannot be revoked on its own; a copied cookie works until thirty days after that login ([Cookie / ticket sessions](../reference/security/authentication-authorization.md#cookie--ticket-sessions-adr-0013)) | Removing the identity from the OAuth allowlist or changing the shared token refuses its next request. Its WebSockets end at the thirty days too ([issue #942](https://github.com/sakuraiyuta/kaoiro/issues/942)) | [issue #941](https://github.com/sakuraiyuta/kaoiro/issues/941) |
| **Device access token revocation** | A device access token cannot be revoked on its own; it is valid until its three-day sliding or thirty-day absolute lifetime ends ([ADR-0070](../adr/0070-device-authorization-grant.md)) | Removing the identity from the OAuth allowlist refuses its next request, and the allowlist watcher disconnects its sockets. Its WebSockets end at the thirty days, not at the three. [All tokens issued so far](../operations/network-and-login.md#refusing-every-device-token-issued-so-far) can be refused with a setting and a restart | [issue #801](https://github.com/sakuraiyuta/kaoiro/issues/801) |
| **Trusted web origins** | Every page on a listed origin has the role of the person who approved its login, and can read the token. Before a login it can already open `/runner` and `/wrapper` connections, up to the frame limit | Joining those needs their own tokens. List only an origin that serves nothing but the client; the default is none | [ADR-0089](../adr/0089-trusted-web-origins.md) |
| **Device code availability** | Unauthenticated `POST /oauth/device` requests can hold all 20 pending codes (10 per minute), refusing legitimate devices for ten minutes | Codes expire in ten minutes; a restart clears them. Wrong user-code guesses are capped per identity and in total, which bounds a guess to about 2^-30 per code | [issue #801](https://github.com/sakuraiyuta/kaoiro/issues/801) |
| **conversation_id confidentiality** | Observable by every dashboard operator; a viewer sees who has an open conversation, never the id | `participants_mismatch` guard rejects third-party reuse | [#17](https://github.com/sakuraiyuta/kaoiro/issues/17), intentional Phase 1 choice |

## See Also

- Related specs: [message-topology](message-topology.md),
  [threat-model](security-threat-model.md), [architecture](system-overview.md),
  [inter-agent-messaging](inter-agent-messaging.md)
- ADRs: [0011](../adr/0011-phase3-reliability-and-auth.md) (wrapper token),
  [0012](../adr/0012-response-display-and-dashboard-scope.md) (log/result delivery),
  [0013](../adr/0013-user-token-cookie-persistence.md) (cookie / ticket),
  [0021](../adr/0021-role-information-disclosure-policy.md) (role allow-list),
  [0022](../adr/0022-pending-permission-authoritative-source.md) (pending permission),
  [0023](../adr/0023-host-runner-architecture.md) (runner),
  [0024](../adr/0024-agent-instance-identity-and-spawn-auth.md) (spawn auth),
  [0042](../adr/0042-oauth-allowlist-login.md) (OAuth + allowlist),
  [0057](../adr/0057-antigravity-adapter.md) (antigravity adapter),
  [0080](../adr/0080-antigravity-native-permissions.md) (antigravity native permissions)
- Related issues: [#17](https://github.com/sakuraiyuta/kaoiro/issues/17) (inter-agent),
  [#28](https://github.com/sakuraiyuta/kaoiro/issues/28) (client fail-closed),
  [#46](https://github.com/sakuraiyuta/kaoiro/issues/46) (cwd exposure),
  [#47](https://github.com/sakuraiyuta/kaoiro/issues/47) (socket revoke),
  [#65](https://github.com/sakuraiyuta/kaoiro/issues/65) (OAuth),
  [#71](https://github.com/sakuraiyuta/kaoiro/issues/71) (runner-less auth),
  [#72](https://github.com/sakuraiyuta/kaoiro/issues/72) (signed-token denylist),
  [release security audit](../operations/security-release-audit.md)
