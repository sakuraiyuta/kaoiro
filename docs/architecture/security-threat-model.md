---
title: Security threat model
status: accepted
last_updated: 2027-01-02
---

# Security threat model

Related security topics: [Security boundaries](security-boundaries.md), [Authentication and authorization](../reference/security/authentication-authorization.md), [Tool authorization](../reference/security/tool-authorization.md), [Security enforcement boundaries](../reference/security/enforcement-boundaries.md), [Security release audit](../operations/security-release-audit.md).

## Purpose

Phase 3 bidirectional routing (instructions and approvals) **by design means
tool execution on machines where agents reside, initiated by the client**. This
records threats and mitigations before full operation or external release
(issue #10).

### Preconditions (ingress defenses)

| Layer | Defense | Source |
|---|---|---|
| Transport | TLS terminated at a reverse proxy. Plain HTTP is permitted only for VPN-limited deployments (`KAOIRO_PLAIN_HTTP`, [network-and-login](../operations/network-and-login.md#15-direct-vpn-deployment-no-nginx-plain-http-2026-07-26) — tokens/cookies travel unencrypted within the VPN, so transport secrecy is delegated to the VPN (WireGuard)) | Decision 2026-06-11 / VPN direct-connection mode 2026-07-26 |
| Wrapper connection | Token per agent_id | [ADR-0011](../adr/0011-phase3-reliability-and-auth.md) |
| Client connection | User token + role (only operators can instruct/approve; tokens are retained in httpOnly + encrypted cookies) | Same as above / [ADR-0013](../adr/0013-user-token-cookie-persistence.md) |

### Threats

1. **Instruction = remote tool execution**: An attacker who obtains an
   operator token can send arbitrary instructions to an agent. The agent may
   read/write files and execute commands within its authority (an impact scope
   equivalent to compromising the development machine).
2. **Approval abuse**: If an attacker returns allow for `permission_decision`,
   tool execution that a human should have stopped can proceed. A confirmed
   [session offer](../reference/protocol/permission-requests.md#remembering-a-tool-approval)
   can also allow later calls by any helper agent. The wrapper binds the
   selection to a live request and keeps the actual rules local. The history
   line records the duration chosen and kinds (commands, reading files, web
   pages or web search). It omits values and actor. This volatile line can
   expire while permission still applies. It proves neither engine acceptance
   nor who answered.
3. **Information leakage through tool input**: The `input` of
   `permission_request` can contain secrets such as command lines, file paths,
   and environment values. The offer can repeat sensitive values (up to
   2 KiB) in operator requests and pending state. A rejected offer ID is
   logged without its value. Viewers receive only a synthetic
   `state_change(waiting_permission)` with an empty payload and no `ext` except
   the fixed safe projection of `ext.delivery_policy`, so they do not receive
   the input. Lax management of operator credentials
   can still expose it.
4. **Information leakage through statusline metadata (`ext`)**: cwd (the
   absolute working-directory path, exposing filesystem layout and project
   names) and model / context / rate_limits in a state_change's `ext` initially
   passed through a catch-all even to viewers (originating with #16). cwd is
   especially sensitive (#46).
5. **Session resume/summoning = remote startup + history exposure**: The path
   that resumes a wrapper through the server from the client extends threat 1
   (remote tool execution; [ADR-0014](../adr/0014-session-resume-and-restore.md),
   issue #22). In addition, JSONL metadata returned by a runner when presenting
   candidates (such as an initial-prompt summary) exposes conversation
   fragments, and a resume request for an arbitrary session_id / cwd can become
   a path to read/continue another party's conversation.

6. **Custom persona catalog and image disclosure**: names and artwork can reveal
   private operator material even when personality prompts are protected. Both
   manifest and image delivery require live cookie authentication; viewer
   access is limited to unambiguous packs in the logical running-agent list.
   An unused claimant can make a set ambiguous, so filtering only manifest
   entries or checking only active pack IDs is insufficient. Denied direct
   images use generic 404 and filtered versions exclude hidden content. The
   manifest and every error response are private/no-store; a successful image
   response whose `v` matches the bytes sent is cached privately by the client
   for up to a year. Accepted residual exposure (operator, 2026-11-14): images
   a client already cached stay displayable after revocation, logout or a
   lowered role, and to anyone using the same browser profile, without
   contacting the server. Already authorized in-flight responses cannot be
   retracted either. See
   [persona delivery](../reference/protocol/persona-delivery.md) for the cache
   rule, snapshot, marker and collision limitations.

7. **Instructions from another agent**: the body of an inter-agent message is
   text that the receiving model reads, so it can carry instructions written by
   another agent, or taken from content that agent read. The server does not
   inspect bodies (size cap only), and the receiving agent acts under its own
   permission settings, which in an autonomous mode ask no operator. See message
   inspection and the inter-agent ACL in the
   [known gaps](security-boundaries.md#known-gaps-design-choices-and-not-yet-addressed).

8. **Co-hosted clients share authority**: the dashboard and bundled
   kaoiro-client.web share one origin and trust boundary. Separate paths and
   content policies do not isolate cookies, localStorage, or same-origin
   script authority. A compromise of either client can compromise the other.
   This differs from the separately hosted client described in its
   [ADR-0007](https://github.com/sakuraiyuta/kaoiro-client.web/blob/develop/docs/adr/0007-own-origin-device-login.md).

### Mitigations

| Mitigation | Status |
|---|---|
| A client can claim another product or encode private data in its labels | [Self-reports](../reference/protocol/channels.md#connected-clients) are bounded and filtered from join logs. Only operators and admins can read them. Labels prove no identity and may still contain personal data. |
| A client claims to draw panels, or hides that it does, to steer an agent | The agent gets one server-made boolean, only in a successful panel tool reply, and never text from the client. A false claim needs an operator or admin login and costs at most a Markdown answer instead of a panel, or a panel the operator cannot open. The value grants nothing ([contract](../reference/inter-agent/rooms.md#what-the-operators-client-draws)) |
| Limit instructions and approvals to the operator role | Implemented in Phase 3 |
| Fail closed for token authentication when `KAOIRO_CLIENT_TOKENS` is unset (reject all on that token path) — prevents an operator being defenselessly exposed by misconfiguration (warning log on startup). The OAuth path also rejects all on an unset, missing, or mismatched allowlist | Phase 3.5 ([issue #28](https://github.com/sakuraiyuta/kaoiro/issues/28)) / OAuth in phase-26 |
| Size limit on `permission_request.input` (drop the input when it serializes to more than 16KB; mark `truncated`) | Implemented in Phase 3. The dashboard allows such a request only after the operator accepts to allow it unseen ([truncated requests](../reference/protocol/permission-requests.md#truncated-requests)) |
| Per-engine permission settings bound what an agent may execute: Claude's `permission_mode` (`allowed_tools` only lists tools approved without asking; whether another tool reaches `canUseTool` depends on the mode, and an autonomous mode approves it in the SDK, which may not call it) and the sandbox / network / approval axes of Codex, Grok and Antigravity. An operator picks them at launch and, where the engine supports switching, can change them later, including full access (`bypassPermissions`, `danger-full-access`). Grok switches cannot exceed the launch values; Antigravity's runner `antigravity.max_*` caps its launch and switches. The runner's cwd allowlist bounds where an agent starts | Implemented; no limit holds against an operator. The server cannot replace `canUseTool` |
| Instruction audit log (who sent what to which agent and when) | Future |
| Tool-input masking (redaction of secret patterns) | Future |
| Deliver response logs (`log`/`result`, including tool I/O) to operators only | Phase 3.5 ([ADR-0012](../adr/0012-response-display-and-dashboard-scope.md)) |
| Remove envelope `ext` (cwd / model / context / rate_limits / slash_commands / future additions) for viewers on every type, except the fixed safe projection of `ext.delivery_policy` (`ViewerAgentProjection.policy_only/1`) | Implemented in #46 (commits 9b32c34 / ef7b606) |
| Send viewers only listed outer envelope keys, so `session_id` and any key added later stay operator-only (`ViewerAgentProjection`) | [#2013](https://github.com/sakuraiyuta/kaoiro/issues/2013) |
| Change viewer delivery to an **allow-list model** (operator-only is the default; viewer delivery requires an explicit declaration). Remove the `permission_request` envelope completely for viewers (replace with synthetic `state_change(waiting_permission)` to preserve grid consistency) | #46 / [ADR-0021](../adr/0021-role-information-disclosure-policy.md) |
| Operator-only envelopes such as log/result are broadcast in plaintext to `agents:lobby` and `AgentsChannel.handle_out` filters them per subscriber (not a gate at subscription). Secure this with the invariant that `AgentsChannel` is the only subscriber to `agents:lobby`; do not adopt a separate operator-only topic | #27 (evaluated and **kept the current design**; see MUST below for new subscribers) |
| Define **agent-to-agent disclosure** (the peer directory) as a third principal on an axis separate from viewers/operators; allow-list only explicitly enumerated fields in `directory_entry` to agents. Do not pass nested `ext` keys through; project only canonical keys. Publish the effective permission only as two bounded axes plus a network boolean, and only from an OS-enforced report; it grants nothing. Continue excluding cwd / `permission_mode` / `session_id` / `pending_permission` / `session_capabilities`, etc. | #150 / [ADR-0021](../adr/0021-role-information-disclosure-policy.md) F6 (“peer-directory information boundary” in [peer directory](../reference/inter-agent/directory.md) is field SoT) |
| Retain user tokens in httpOnly + encrypted session cookies (unreadable by JS even under XSS, secret in the cookie jar), and end each login after thirty days ([issue #941](https://github.com/sakuraiyuta/kaoiro/issues/941)). Mitigate CSRF with SameSite=Lax + production `check_origin` | Phase 3.5 ([ADR-0013](../adr/0013-user-token-cookie-persistence.md)) |
| Add browser-side defense-in-depth headers (CSP / `X-Content-Type-Options: nosniff` / `X-Frame-Options: DENY` / `Referrer-Policy: strict-origin-when-cross-origin`) **before endpoint static delivery** (`KaoiroServerWeb.SecurityHeaders`). `index.html` and built assets bypass the router, so the `:browser` pipeline does not protect the SPA itself. CSP uses `script-src 'self'` (removes a route that relied solely on DOMPurify for untrusted agent output rendered with `{@html}`), `frame-ancestors 'none'` (operator-action inducement through clickjacking), and maps only the server's own origins matching the response origin to `ws:`/`wss:` in `connect-src` (`check_origin` means “origins permitted to open a socket”; `connect-src` means “destinations this page may connect to,” so their trust axes differ and not every entry is copied). In TLS reverse-proxy deployments, `rewrite_on: [:x_forwarded_proto]` rewrites only the scheme and leaves the internal port in conn; recover and compare the port from the endpoint's `:url` only when its external scheme/host match. Headers always contain configuration strings; the request Host is used only for comparison. In a VPN direct deployment without nginx ([network-and-login](../operations/network-and-login.md#15-direct-vpn-deployment-no-nginx-plain-http-2026-07-26)), only the server can add them. | Implemented in #145 |
| Let pages on other origins read responses only if the origin is listed and the route is marked, and never a response that the cookie authorized. The list also extends the WebSocket origin check | [ADR-0089](../adr/0089-trusted-web-origins.md), [rules](../reference/security/authentication-authorization.md#trusted-web-origins) |
| OAuth individual authentication + allowlist (Google / GitHub / Nextcloud). Re-resolve a role from the allowlist on every connection and operation, so demotion also applies to live sockets. **Apply changes in a change-driven way even to passive sockets that never operate** (`OAuthAllowlistWatcher` detects allowlist-file changes by checkpoint diff and disconnects only affected identities; periodic reconciliation bounds lost events; `AgentsChannel.join/3` closes the connect-join race by revalidation) | Implemented in phase-26 ([ADR-0042](../adr/0042-oauth-allowlist-login.md) / [#148](https://github.com/sakuraiyuta/kaoiro/issues/148)). Passive sockets in [#160](https://github.com/sakuraiyuta/kaoiro/issues/160). Role refinement (approver, etc.) and multi-tenant isolation are future work ([ADR-0005](../adr/0005-access-control-oauth-stub.md)) |
| Expose JSONL metadata returned by the runner when summoning a session (such as an initial-prompt summary) only minimally and to operators (T2, [ADR-0014](../adr/0014-session-resume-and-restore.md)) | Implemented in Phase 4 (4-5) |
| Verify that a resumed session_id exists under the cwd bound to its agent; reject resumes to another cwd/arbitrary path (T3, verified by runner). Re-verify the replacement target of `switch_session` under the same cwd | Implemented in Phase 4 (4-5) |
| The startup-instruction UI (#22) does not present arbitrary cwd / arbitrary repository clones; restrict selectable cwd to the runner-config allowlist to bound the RCE surface (scope=medium, T1/T5) | Implemented in Phase 4 (4-8) ([ADR-0023](../adr/0023-host-runner-architecture.md)) |
| Consolidate spawn authentication through runner startup (daemon or one shot); authenticate with per-host runner tokens + server-issued per-agent tokens (secrets remain in the server and do not reach operators/clients). **Do not adopt** a wildcard shared token whose leakage affects the entire scope (consideration deferred to #71) | Implemented in Phase 4 (4-10) ([ADR-0024](../adr/0024-agent-instance-identity-and-spawn-auth.md) D2/D4). Revocation uses an agent_id-scoped denylist ([#72](https://github.com/sakuraiyuta/kaoiro/issues/72)) |
| For `antigravity`, run `agy`'s own permission controls: map the cell onto `agy`'s mode and `--sandbox`, refuse cells with no native counterpart before any process starts, and answer `agy`'s permission asks only for a live call of the open prompt window, relaying them to the operator. The mode and sandbox are `agy`'s rules, not a boundary against the model (`auto` may approve a sandbox bypass by itself), and the model can plant hook files; kaoiro detects changes only to its own Stop-only customization tree | Implemented ([ADR-0080](../adr/0080-antigravity-native-permissions.md), [issue #1461](https://github.com/sakuraiyuta/kaoiro/issues/1461)); the residual risks are listed in [enforcement boundaries](../reference/security/enforcement-boundaries.md#antigravity-engine--agys-own-controls-decide) |

## Operator-authored matter text

[Matter records](../reference/inter-agent/matters.md) can retain sensitive
goals long after a room disappears. In the client API, restrict requests and
both snapshot routes to operators and admins. Separately, agents can
[read the open matter](../reference/inter-agent/matters.md#what-agents-can-read)
of their room. That text cannot be taken back from session or provider.
If the rooms file cannot be read at startup, all agents count as members of
the lobby and can read its matter.
The `title` and `goal` filters do not cover the tool result in a logged
conversation at debug level. Keep the volume, staging files and backups
private. Phoenix filters title and goal parameters. The owner's
`format_status/1` redacts the state, message and exit reason and clears
the debug log. It cannot redact stack traces. If a bug crashes the owner
while it handles a request, the stack trace can include a matter's title
or goal. No client input is known to trigger such a crash. Host dumps can
also contain text. Clients must treat Markdown as untrusted content.

## Runner release artifacts

Published runner releases are not signed (operator decision, 2026-11-18,
[issue #140](https://github.com/sakuraiyuta/kaoiro/issues/140#issuecomment-6957556228)
R9). What is checked:

- The publish workflow writes a `.sha256` file beside each archive, and
  compares the digests that GitHub reports for the uploaded files with the ones
  it built before it publishes the release.
- `kaoiro-runner-update.sh --release <tag>` downloads the archive and that file
  from the same GitHub release over HTTPS and stops if they do not match. For a
  manual install you compare them yourself
  ([installation](../operations/runner-install.md#installation-on-the-target-host));
  the install script does not.
- Install and switch compare each file listed in the release's `MANIFEST.json`
  with its recorded hash. A service start does not compare hashes.

These catch a build mistake and a damaged or partly changed copy. They do not
show who made the release: someone who can replace both the archive and its
`.sha256` where they are published, or rewrite the files together with the
manifest, passes them.

That risk is accepted
([issue #247](https://github.com/sakuraiyuta/kaoiro/issues/247)): a single
operator runs kaoiro on their own hosts, and signing keys or a digest kept
elsewhere are more machinery than that needs. Look at it again when anyone else
installs runner releases, when more accounts can write to the repository or its
releases, or when an update can start without an operator choosing the release.

## Open Questions

- Audit logging and tool-input masking remain future items as shown in the
  table above.

## See Also

- Related specs: [message-topology](message-topology.md),
  [architecture](system-overview.md)
- ADRs: [0002](../adr/0002-local-wrapper-websocket-topology.md),
  [0005](../adr/0005-access-control-oauth-stub.md),
  [0011](../adr/0011-phase3-reliability-and-auth.md),
  [0012](../adr/0012-response-display-and-dashboard-scope.md),
  [0014](../adr/0014-session-resume-and-restore.md),
  [0021](../adr/0021-role-information-disclosure-policy.md),
  [0023](../adr/0023-host-runner-architecture.md),
  [0024](../adr/0024-agent-instance-identity-and-spawn-auth.md),
  [0036](../adr/0036-session-lifecycle-commands.md),
  [0042](../adr/0042-oauth-allowlist-login.md),
  [0043](../adr/0043-agent-initiated-session-reset.md),
  [0057](../adr/0057-antigravity-adapter.md)
- Boundary implementation map: [auth-and-authz](security-boundaries.md)
