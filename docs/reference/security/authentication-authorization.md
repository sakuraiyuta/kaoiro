---
title: Authentication and authorization
status: accepted
last_updated: 2027-01-01
---

# Authentication and authorization

Related security topics: [Security boundaries](../../architecture/security-boundaries.md), [Security threat model](../../architecture/security-threat-model.md), [Tool authorization](tool-authorization.md), [Security enforcement boundaries](enforcement-boundaries.md), [Security release audit](../../operations/security-release-audit.md).

The structural type for roles is `UserRole` in [@kaoiro/protocol](../../../protocol/src/index.ts); this page defines the authorization semantics.

## Socket authentication (`server/lib/kaoiro_server/auth.ex`)

| Socket | Topic convention | Authentication | env | When unset |
|---|---|---|---|---|
| Wrapper | `wrapper:<agent_id>` | `agent_id:token` pair / or server-minted signed token (ADR-0024) | `KAOIRO_WRAPPER_TOKENS` | `:dev`/`:test` = **dev fallback** (anyone may join; warning log) / `:prod` = pair auth disabled, **signed tokens accepted**, all else fail-closed (issue #133, revised 2026-08-02 to fix runner-only deployments rejecting every spawn) |
| Runner | `runner:<host_id>` | `host_id:token` pair | `KAOIRO_RUNNER_TOKENS` | `:dev`/`:test` = **dev fallback** / `:prod` = **fail-closed**, reject all (no signed-token branch; issue #133) |
| Client (token) | `agents:lobby` | `token → role` (admin/operator/viewer) | `KAOIRO_CLIENT_TOKENS` | **fail-closed** — reject every client in every environment |
| Client (OAuth) | `agents:lobby` | `identity (provider+uid) → role` (allowlist, [ADR-0042](../../adr/0042-oauth-allowlist-login.md)) | `KAOIRO_OAUTH_*` + `KAOIRO_OAUTH_ALLOWLIST_PATH` | **fail-closed** — reject all when provider or allowlist is unset, missing, or mismatched |

All three token comparisons use constant-time `Plug.Crypto.secure_compare/2`.
Comparison also runs for an unconfigured id, leaving no timing side channel. At
startup `Auth.warn_token_config/0` (delegating OAuth to `OAuth.warn_config/0`)
leaves a WARN log for unset configuration.

The two client paths coexist independently. If `KAOIRO_CLIENT_TOKENS` is unset
and OAuth is enabled, only OAuth is available; the reverse enables only tokens;
with both unset no one can enter. The dashboard selects its login screen using
the unauthenticated `GET /session/auth-methods`
(`{"token": bool, "oauth": [provider, ...], "device": bool}`; `device` is
the [device authorization grant](#device-authorization-grant)'s availability).
The [standalone edition](#standalone-dashboard-entry) also returns
`standalone: true` and hides manual token entry.

The wrapper/runner dev fallback does not operate in `:prod` (the runtime reads
`env: config_env()` from `config.exs` via `Application.get_env(:kaoiro_server, :env)`).
In a release with the respective token registry unset, runner connections are
rejected, while a valid server-minted signed wrapper token is still accepted
unless its agent has been revoked. Other wrapper connections are rejected. This
does not affect `:dev` execution through `scripts/dev.sh` (issue #133).

The runner keeps its token out of the processes it starts; see
[Runner credential and child processes](../configuration/runner.md#runner-credential-and-child-processes).

## Topic authorization (channel `join/3`)

- Wrapper: `WrapperChannel.join/3` (`wrapper_channel.ex:133-144`) validates the agent ID
  charset (`validate_agent_id/1`), the token (`Auth.authorize_wrapper/2`), the persona
  and duplicate connections (`reject_if_connected/1`, ADR-0024 D5 reject-newcomer).
- Runner: `runner_channel.ex` validates the host ID charset.
- Client: `agents_channel.ex` permits only `agents:lobby`; the role is stored in
  socket assigns. Optional product declarations play no part in admission,
  role resolution or credential revocation.
- The charset is `[A-Za-z0-9._-]` ([#61](https://github.com/sakuraiyuta/kaoiro/issues/61)),
  structurally preventing topic-string injection.

## Three roles ([ADR-0050](../../adr/0050-principal-model-and-graded-access-control.md) D2)

`admin` > `operator` > `viewer`, introduced in issue #188.

- There are only two declaration paths: `token:admin[:name]` in
  `KAOIRO_CLIENT_TOKENS`, and `provider:identifier:admin` in the OAuth allowlist.
  Do not create a dedicated file or env (the allowlist text format stays
  unchanged, so issue #160's `OAuthAllowlistWatcher` assumptions also hold).
- Misspellings fail closed. Both `parse_role/1` and `@roles` turn anything other
  than the three words into `nil` and reject authentication; never downgrade to
  viewer.
- Do not auto-promote existing operators (master decision 2026-08-14). Warn at
  startup when a deployment has zero admins (`Auth.warn_token_config/0`).
- **Every gate called “operator-only” on this page admits admin for both inbound
  and outbound paths.** The decision is centralized in
  `AgentsChannel`'s `@operator_capable_roles`; do not scatter direct
  `role == :operator` comparisons, which can create an asymmetric hole where
  inbound passes but outbound drops.
- The exception is `guard_against_reset_pending/2`. It is a restriction rather
  than a privilege, so admin is included in the guard as well.

## Role-based output gate ([ADR-0021](../../adr/0021-role-information-disclosure-policy.md))

On `/client`, a lobby broadcast must be in the channel's `intercept` list
to reach any role. Phoenix otherwise skips the channel's role checks.
Both client serializers discard such broadcasts and log a warning with
the event name. The channel stays open. Direct pushes such as the join
snapshot do not use this broadcast path.

`AgentsChannel.handle_out` uses an **allow-list**. An envelope that reaches a
viewer carries only the outer keys `version`, `agent_id`, `persona`,
`display_name`, `ts`, `seq`, `type`, `state` and `payload`
(`ViewerAgentProjection`), plus an `ext` that holds the reduced
`delivery_policy` described below or nothing. `session_id` and any key not listed
stay operator-only, in the join snapshot as well as live.
Viewers receive:

- `state_change` (remove `ext`, hiding cwd / model / context / rate_limits / pending_permission; the one thing kept is `ext.delivery_policy` reduced to `policy`, `revision`, `applied_revision`, `confirmed`, `pending`, `wrapper_support` and the three mechanism enums, `ViewerAgentProjection`'s `policy_only/1`; see [delivery controls](../ui/delivery-controls.md))
- `agent_deleted`
- `permission_request` (rewrite as synthetic `state_change(waiting_permission)`, removing tool_name / input / request_id)
- `question_request` (rewrite as synthetic `state_change(waiting_question)`, removing the questions)
- `session_boundary` (payload trimmed to `{mode}`, no `ext`)
- `delivery_policy_changed` (only for an agent in the viewer's own role-filtered snapshot)
- `rooms_snapshot` (projected per role: every room's name without creation times or representative IDs, memberships only for the agents in the viewer's own snapshot)
- `open_conversations_snapshot` (participants, turns, tokens and start time of the open conversations whose participants are all agents this viewer may see, the set `rooms_snapshot` is built from before its size limit; see [enforcement boundaries](enforcement-boundaries.md#constraints))

All others (`log` / `result` / `inter_agent_message` / `runner_sessions` /
`spawn_result` / `hosts` / `directory` / `agent_registered` /
`catalog_result` / `history_cleared` /
`history_reset` / `history_replay_complete` / `history_replay_envelope` /
`session_reset_started` / `session_reset_completed` / `session_reset_failed` /
`delivery_status` / `wrapper_build_info` / `work_changed` /
`work_scope_overlap` / `status_line_settings` / `matters_snapshot` /
`state_sheet_snapshot` / `state_sheet_changed` / `panel_changed` / `state_sheet_reset` /
`operator_questions_snapshot` / `operator_question_changed`) are completely
removed for viewers (fail-closed). A new envelope type is not delivered unless
explicitly declared (`sanitize_envelope_for(:viewer, _) -> :drop`). See the
MUST items in [threat-model](enforcement-boundaries.md#constraints) for threat-based rationale.

### Action-needed markers

Only operator/admin dashboards receive marker snapshots or live updates. Their
request rows name the kind of a pending request, never its tool, input or
question. A permission recovery row adds the engine and, if the agent advertised
them, its launch limits. For Grok it also adds the gate's reason, revision and
optional step; a Codex row gives no reason. No server rule reads the row.
`clear_action_marker` is operator/admin only and resolves the role live. It
removes one named marker and cannot answer or cancel a pending request.
Relaying an instruction clears nothing. Wrapper
raise and withdrawal bind identity to the owning channel. Wrapper replies
can disclose only the caller's own rows. Generic envelopes, agent directory
and viewer logs carry no marker projection. A tool invocation can appear
in the operator-only transcript.

### Agent status lines (issue 482)

A viewer sees an agent's status line only for an agent in its own role-filtered
snapshot. `status_line_snapshot`, `status_line` and `status_line_history` all go
through the one visibility predicate (a live entry that the viewer projection
does not drop), so a hidden or directory-only agent's line never reaches a
viewer, and a hidden id and a nonexistent id answer the history request alike
(`unknown_agent`). `status_line_settings`, `set_status_line_retention` and
`clear_status_line` are operator-capable only. See [status line](../inter-agent/status-line.md).

## Agent conversation tools

The wrapper events `conversation_list_request` and `conversation_close_request`
use the authenticated agent identity and restrict results to its own
conversations. Mutating requests require the live delivery owner binding
and a non-revoked caller. The wrapper tool's approval is its model/tool
boundary. The server enforces participant and eligibility checks on the
wrapper RPC independently. During the evidence read, the delivery store
checks the owner binding. At commit, the conversation tracker checks the
caller's liveness, revocation, membership and unchanged conversation state.

## Operator-only inbound (`handle_in`)

Call `require_operator(socket)` first, both directly and inside
`relay_to_wrapper_guarded/3` / `relay_to_runner_guarded/3`:

- `instruction` / `permission_decision` / `question_response` / `interrupt`
- `clear_action_marker`
- `set_model` / `set_effort` / `set_permission_mode` / `set_permission` / `refresh_models`
- `refresh_engine_catalog`
- `spawn` / `stop` / `restart` / `enumerate_sessions` / `restore` /
  `resume_session`
- `session_reset`
- `clear_history` / `delete_agent` / `revoke_wrapper_token`
- `attach_open` / `attach_chunk` / `attach_close`
- `set_status_line_retention` / `clear_status_line`
- `create_room` / `rename_room` / `set_room_representative` / `delete_room` / `move_agent` /
  `preview_room_move` / `preview_room_delete`
- `work_control` / `work_yield_status`
- `get_delivery_policy` / `set_delivery_policy`
- [`get_restore_cwd`](../protocol/channels.md#restore-directory)
- `launch_defaults`
- `list_conversations` / `close_conversation` / `list_session_events`
- `rename_agent` / `list_users` / `rename_user`
- [`answer_operator_question` / `ask_back_operator_question`](../inter-agent/operator-questions.md)
- [`open_matter` / `update_matter` / `close_matter` / `list_matters`](../inter-agent/matters.md)
- [`read_state_sheet` / `read_closed_sheet`](../protocol/channels.md#state-sheets)
- [`list_clients`](../protocol/channels.md#connected-clients)

`status_line_history` is the one other client event: a viewer may call it, only
for an agent it can see (above). The same events from a viewer are rejected with `{:error, :forbidden}`. Resolve
the role with `ClientSocket.role_for/1` for every operation rather than using a
snapshot (OAuth section, #148, below).

An event name that no `handle_in` clause handles replies `unknown_event` (agents: `missing_agent_id` for a non-map payload) and runs nothing ([channels](../protocol/channels.md)). A viewer can therefore tell such a name from a handled one, and most operator-only names reply `forbidden`; operation names are in the public source, so this discloses no secret.

## Authenticated persona HTTP delivery

`GET /api/personas` and `GET /personas/:sprite_set/:file` use
`RequireAuthenticatedPlug` after session decoding and before content negotiation.
It live-resolves the request's credential, the cookie or a device access token
in `Authorization: Bearer` ([below](#device-authorization-grant)), and accepts
viewer/operator/admin only. Anonymous, invalid and revoked credentials receive
401 before lookup; no token in a URL, a form body or a WS ticket substitutes for
them. Responses use `Cache-Control: private, no-store`, except a successful
image response whose `v` matches the bytes sent, which the client may cache
privately for up to a year; see
[persona delivery](../protocol/persona-delivery.md) for the rule and the
accepted residual exposure.

Operator/admin receive all packs. Viewer access uses the shared channel viewer
projection over non-disconnected `AgentStates` entries, canonical persona
identity, and exactly one accepted pack ID claiming the sprite set across the
complete asset snapshot. Waiting/error/done count; directory-only records do
not. Ambiguous or unused sets are omitted from the manifest and direct images
return generic 404. Both endpoints share this policy, including HEAD and
conditional requests. Filtered versions exclude hidden content. Details and
request-snapshot race semantics are in [persona delivery](../protocol/persona-delivery.md).
The detail endpoint below remains operator/admin-only.

## Operator-only HTTP endpoint (issue #232)

Separate from the WS `handle_in` gate, an operator/admin-only HTTP endpoint
exists. `KaoiroServerWeb.RequireOperatorPlug` gates after `:fetch_session`: it
extracts the request's credential (cookie or device access token) with
`KaoiroServerWeb.SessionCredential.resolve_request/1` and live-resolves the role
on every request with `ClientSocket.role_for/1` (the same function as WS).
Missing or revoked credentials return 401; viewers return 403, with
`WWW-Authenticate: Bearer realm="kaoiro", error="insufficient_scope"` when the
credential is a bearer.

| endpoint | Reason |
|---|---|
| `GET /api/personas/:id` | Returns all manifest.json metadata and the full personality.md. A custom pack's personality.md is a system prompt and may contain proprietary operating instructions, so ADR-0021 F7's fail-closed default applies (new output surfaces are operator-only; viewer disclosure requires an explicit decision). |
| `GET /api/push`, `GET /api/push/wait`, `PUT` and `DELETE /api/push` | Web Push enrollment and the waiting agent's name for the signed-in operator or admin ([Web Push](../configuration/server.md#web-push)). `PushController` checks the role itself, not this plug: dashboard cookie or [trusted web push](../protocol/device-authorization.md#web-push) credentials. Missing or invalid credentials give 401, a viewer 403. |

## Standalone dashboard entry

[ADR-0085](../../adr/0085-standalone-trial.md) applies to one isolated
server. Only `KAOIRO_STANDALONE=true` enables the exchange. Configure one
admin token and give the server user a private directory
`/var/lib/kaoiro/standalone` with mode 0700. Never mount it in the runner.
The server listens on `launch.sock` there. Access to this socket grants
admin sign-in. No network route issues codes.

The launcher runs the following inside the verified server container
with distribution disabled and a private stdout pipe, without a terminal.

```sh
bin/kaoiro_server eval 'KaoiroServer.LaunchTicket.print!()'
```

Expect a successful exit and one line containing 43 base64url characters.
Discard the output on failure. Never log it. The trial launcher checks
the server's published loopback port before issuance. Open
`http://127.0.0.1:4000/?launch_ticket=CODE` once. The browser may keep
the URL. Someone who learns an unused code can redeem it first.

The trial launcher shows the URL on its terminal at every start, before it
opens the browser. A valid code is therefore on that terminal until the browser
redeems it, also when everything works, and a screen recording or a shared
screen can show it. The single use does not prevent this. If the browser never
opens, the code stays valid for up to 180 seconds after its issue. The trust in
the user's terminal
([ADR-0085](../../adr/0085-standalone-trial.md#single-use-dashboard-entry))
covers both. On Linux and macOS the launcher passes the URL to `xdg-open` or
`open` as an argument, so the computer's process list can show it too.

Issuance replaces the previous digest in memory. The code expires after
180 seconds or on server restart. The root redirect consumes a matching
code once, including when the browser already has a session. A failed
exchange cannot fall back to a token in that URL. The redirect uses
`Cache-Control: no-store` and drops the query. The resulting session
uses the regular encrypted cookie and WebSocket ticket below.

In this mode `GET /session/auth-methods` includes `standalone: true` and
reports `token: false` to hide manual token entry. This hint changes
neither shared-token validation nor the role of an existing session.

## Cookie / ticket sessions ([ADR-0013](../../adr/0013-user-token-cookie-persistence.md))

- Initial authentication exchanges `?token=...` in a **POST body** (avoiding URL
  log leakage) for an httpOnly, encrypted session cookie (three-day sliding).
- **A login ends thirty days after it was made**, however often it is refreshed
  ([issue #941](https://github.com/sakuraiyuta/kaoiro/issues/941)). OAuth login,
  token login and the standalone launch link write the server's time into the
  session as `login_at` (Unix seconds); nothing else changes it.
  `SessionCredential.resolve_session/2` refuses a session when `login_at` is
  2,592,000 seconds old or older, more than 60 seconds ahead, missing, or not an
  integer, for persona HTTP, the ticket, the refresh, device approval and
  `/api/push`. A session from before this rule has no `login_at`,
  so each browser logs in once after the update.
- The three days are the cookie's `max_age`. Only the browser applies them; the
  server checks the credential and `login_at`.
- A login that is only too old gets the same 401 as a revoked one, and its cookie
  is left unchanged by a refresh or ticket 401. It disconnects no socket, on
  refresh or on logout: the same person can have a newer login elsewhere. A
  revoked credential disconnects them at any age. If its permission returns
  within the cookie lifetime, the old cookie can authenticate again.
- An open dashboard returns to the login form, with one line that says the login
  has ended, when it handles a 401: when the server ends its connection at the
  thirty days, at its next periodic refresh (every twelve hours), at a reconnect,
  or when it reloads the persona list. The next item covers unsent text. A
  permission request that the server still holds is shown again after the login;
  its absence does not prove that an answer arrived. Files of an unfinished
  upload have to be selected again.
- **The unsent text comes back for the same OAuth user only**
  ([issue #1927](https://github.com/sakuraiyuta/kaoiro/issues/1927)). At that
  401 the page writes the text, its agent, whether files were attached and which
  agents left an instruction unanswered to the tab's `sessionStorage`. The next
  ticket removes the entry before anything is shown, and the page uses it only
  if the ticket names the same `user`. `GET /session/ticket` adds that value for
  an OAuth cookie login: an HMAC-SHA256 of provider and uid, keyed with
  `secret_key_base`. A page keeps the user of its first ticket, and stores
  nothing once a later ticket names another one. A logout removes the entry, in
  the other tabs too. Until then, somebody with access to the tab can read the
  text with the developer tools; the login form does not show it.
- After a login with a shared token, which includes the trial, the text and the
  notice are lost: different people can hold the same token, so it names no user.
  A device access token names none either.
- **The thirty days also end the login's WebSockets**
  ([issue #942](https://github.com/sakuraiyuta/kaoiro/issues/942)). The ticket
  carries the end of the login, and a refresh does not move it. `ClientSocket`
  refuses a ticket from that time on, and an open connection stops itself. It
  stops alone: a connection of a newer login of the same person stays. The
  connection compares the end with the server's clock at least every ten minutes
  of running time, so after a suspend or a clock step it can be that much late.
- What the thirty days do not end: a device access token that the login approved,
  which has its own thirty days from its issue, and a connection made with a raw
  shared token (`token` param), which has no login. The limit follows the server's
  clock, so a clock set back extends it.
- The WS handshake does not read the session cookie; a connection needs a ticket
  or a raw shared token.
- WS reconnect obtains a 30-second Phoenix.Token via GET `/session/ticket` and
  connects with it in the WS query (Vite dev proxy cannot forward cookies to a WS
  upgrade).
- After a forced disconnect the dashboard asks for a new ticket, as after any
  other close. A revoked credential gets 401 and the login form; a changed role
  reconnects with the new role.
- Each new login gets a random ID. Logout remembers that ID in server memory
  until the login expires, and clears the cookie in the `DELETE /session` reply.
  Persona, device approval, Push, refresh and ticket requests with that ID
  are refused without disconnecting another login. The page tells the other
  tabs of that browser to return to the login form,
  before the request and again when it succeeds (`BroadcastChannel`). The second
  notice also ends a tab that logged in again in between. In most cases the
  answer removed that tab's new cookie too; if not, a reload brings it back.
  Logout requests removal of Web Push registrations for that login without
  waiting. A registration can remain until it expires, at most three days, if
  Push storage is unavailable, if the push process already has 128 messages
  queued (the removal is then dropped without a log), or if a registration
  request of that login, for example from another tab, is handled after the
  removal. Its push carries no content.
- If `DELETE /session` never reaches the server, the login stays active; a
  reload brings it back after the page has shown the login form.
- Logout does not revoke another login, although its credential-wide socket
  disconnect can briefly disconnect other browsers. An already issued ticket,
  device bearer, raw shared token and Push lease are unchanged. Old cookies
  without a login ID can return after a delayed refresh for up to 30 days.
- The memory record is per server, limited to 10,000 IDs, and lost on a server
  or table-owner restart. Eviction, expiry cleanup followed by a backward clock
  step, or a request to another server can let a restored cookie work again.
  A cookie can remain if the DELETE reply is lost, or return through a delayed
  refresh, Push registration or OAuth response. The existing three-day sliding
  and 30-day login limits still apply. A delayed old refresh or DELETE reply
  can overwrite or clear a newer login, requiring login again.
- Socket IDs are SHA-256 hashes from `Auth.socket_id/1` (IDs for revoke; raw
  tokens are never retained).
- A session always holds exactly one credential. Token login (`POST /session/new`)
  clears `oauth_identity` when writing; OAuth login clears `client_token`.
- Login CSRF protections depend on the entry path (ADR-0042).
  `POST /session/new` **requires JSON content-type** (otherwise 415):
  SameSite=Lax only prevents cookies on a cross-site POST, while the response's
  first-party `Set-Cookie` is still stored, allowing a shared-token holder to
  replace a logged-in operator's session with an auto-submit form. Cross-site HTML
  forms cannot send JSON content-type and cross-origin `fetch` stops at preflight,
  from a [trusted web origin](#trusted-web-origins) too.
  `GET /?token=` is a plain navigation that sends cookies, so it instead checks
  the session and ignores the token when `oauth_identity` is present, even if
  that login is too old.
  A standalone `GET /?launch_ticket=` requires a locally issued single-use
  code. It preserves a session that still works and replaces one that does not.
- `GET /session/ticket` and `GET /session/refresh` also accept a device access
  token. A request with an `Authorization` header is judged on it alone and
  **never falls back to the cookie**; a bearer failure leaves the session and
  the sockets alone (it neither clears the cookie nor disconnects).
  `SessionCredential.resolve/1` stays cookie-only; `resolve_request/1` adds the
  header and reports which source answered.

## OAuth login ([ADR-0042](../../adr/0042-oauth-allowlist-login.md))

- Providers are Google / GitHub / Nextcloud. Use `assent` + `Req`; only
  Nextcloud uses a custom `Assent.Strategy.OAuth2.Base` strategy
  (`KaoiroServer.OAuth.Nextcloud`, identity from OCS
  `/ocs/v2.php/cloud/user`, with `OCS-APIRequest: true` required).
- `GET /auth/:provider` redirects to the provider and saves the fixed
  return page with the single-use, provider-bound OAuth2 `state` in the
  session. `device=1` takes precedence and selects `/device?resume=1#_`.
  Otherwise `client=web` selects `/web/index.html`. Missing or unknown client
  values select the legacy dashboard at `/index.html` regardless of
  `KAOIRO_DEFAULT_CLIENT`.
- `GET /auth/:provider/callback` ignores return parameters. It checks
  state, normalizes the identity, checks the allowlist, stores the identity
  on success and redirects to the saved page. Failures add `auth_error`
  (`provider_error`, `not_allowed` or `invalid_state`) before any fragment.
  An unconfigured provider returns 404. Provider registration is unchanged.
  Without a pending login, the callback returns `invalid_state` to the
  [configured default client](../configuration/server.md#bundled-web-clients)
  or, with static serving off, to `/device?auth_error=invalid_state#_`.
  Only a successful start replaces a pending login. Refresh and ticket 401
  responses in another tab do not clear the pending OAuth session.
- The allowlist (`KaoiroServer.OAuthAllowlist`) is text in
  `provider:identifier[:role]` form. Omitted role means viewer; `#` and blank
  lines are ignored; malformed lines warn and skip (fail-visible). It is **parsed
  on every use**, so removing a line takes effect on the next connect / refresh
  without a restart.
- The session stores only identity (`%{provider, uid}`), not role. Resolve role
  from the allowlist on every connect / refresh (same shape as token-path
  `Auth.client_role/1` revalidation).
- **Re-resolve active sockets** ([#148](https://github.com/sakuraiyuta/kaoiro/issues/148),
  2026-07-28). The connect-time role is only a snapshot; freezing it would leave
  a demotion (operator → viewer) ineffective in an open tab. Dashboard cookie
  sliding is every 12 hours, too slow to rely on refresh alone. `ClientSocket`
  keeps the credential (`{:token, …}` / `{:oauth, …}`) in assigns, and
  `AgentsChannel.current_role/1` (reached through `require_operator`) calls
  `ClientSocket.role_for/1` again for every operator action. If it differs from the snapshot, broadcast #47
  `disconnect` to the `socket_id` topic; fan-out (operator-only delivery in
  `handle_out`) and client UI rebuild on reconnect.
- **Change-driven behavior also covers passive sockets that never act**
  ([#160](https://github.com/sakuraiyuta/kaoiro/issues/160), 2026-08-05). #148 cut
  sockets only when an action occurred, while `handle_out` fan-out kept using the
  connect-time snapshot, so a demoted socket with no operator action kept
  receiving data. `KaoiroServer.OAuthAllowlistWatcher` detects allowlist changes
  via file-system events (fast path) plus periodic reconcile (backstop bounded
  against missed events), and sends #47 disconnect only to changed identities via
  `oauth_socket_id` (it never enumerates active sockets; diff the allowlist
  snapshots instead). The diff checkpoint is `:persistent_term` (helper state
  surviving watcher restarts; the file remains authorization SoT). A race between
  allowlist change and connect/join is closed by live re-resolution in
  `AgentsChannel.join/3`. See the decision details in the
  [ADR-0042](../../adr/0042-oauth-allowlist-login.md) Addendum.
- Socket ID is `Auth.oauth_socket_id/2` =
  `sha256("oauth:" <> provider <> ":" <> uid)`. Forced disconnect on logout /
  refresh 401 reuses the ADR-0013 / #47 broadcast plumbing.
- **Discard provider access tokens after obtaining identity**; retain none in
  session / cookie / DETS / logs (Nextcloud OAuth2 lacks scope support, so tokens
  have full access). Assent 0.3.2 formats response errors with the provider's
  response headers and body. The response struct omits request headers.
  `AuthController` logs **only the exception type name** for these and other
  exception structs. It logs other failures as received, including the atoms
  `:unknown_provider` and `:no_identity` from kaoiro and error strings from the
  Nextcloud strategy and Assent's OIDC checks. In the pinned version these
  strings name values such as a key ID, issuer or audience and omit tokens.
- Google requires an HTTPS redirect URI outside localhost, so Google login is
  unavailable when deployed with `KAOIRO_PLAIN_HTTP=true` (GitHub / Nextcloud
  permit HTTP).

## Device authorization grant

[ADR-0070](../../adr/0070-device-authorization-grant.md),
[issue #801](https://github.com/sakuraiyuta/kaoiro/issues/801). The wire
contract is [device authorization grant](../protocol/device-authorization.md).

- **Credential.** The device access token is `Phoenix.Token.encrypt` of
  `%{provider, uid, iat}` with the salt `device_access` and the endpoint's
  `secret_key_base`: the session cookie's identity plus the first issue time.
  The server keeps no token. `KaoiroServer.DeviceAccessToken` checks the
  payload shape (exactly those three keys, non-empty binaries, integer `iat`
  no more than 60 seconds ahead), a sliding three-day lifetime from the
  token's signing time and an absolute thirty-day lifetime from `iat`. A
  refresh keeps `iat`, so refreshing cannot extend a stolen token past thirty
  days. A WebSocket opened with the token ends at the same thirty days, not at
  the three: a client that stays connected does not refresh its token.
- **Where it is accepted.** Persona HTTP, `GET /session/ticket`,
  `GET /session/refresh` and trusted web push management, in the
  `Authorization` header only (RFC 6750 §2.1).
  `DELETE /session` and the approval API never read it; the approval API
  refuses it with `cookie_session_required`.
- **Failures.** Malformed or plain-http requests are 400 `invalid_request`,
  another scheme is 401 without an error attribute, and a token that fails
  decryption, shape, lifetime or revocation checks, or whose identity left the
  allow-list, is 401 `invalid_token`, each with its `WWW-Authenticate` challenge. A
  failure returns no part of the payload to the caller, so no disconnect
  target or new token is derived from unverified input. A bearer failure
  never clears a session or disconnects a socket.
- **Transport.** The flow and the bearer are served only when
  `conn.scheme` is `:https` after `Plug.SSL` applies `x-forwarded-proto`
  (`SessionCredential.secure_transport?/1`). The
  `:device_auth_allow_insecure_transport` exception is set only in `dev.exs`
  and `test.exs`, and `runtime.exs` never reads it.
- **Approval.** Only an OAuth session cookie whose identity is on the
  allow-list may look up and approve a code, with a JSON body. Approving binds
  that identity (not a role) to the code; the token endpoint re-checks the
  allow-list when the code is collected and answers `access_denied` if the
  identity has left it. The device then acts with the identity's current role.
- **Limits.** User codes are nine letters from a 20-letter alphabet
  (2^38.9). Failed lookups and decisions are capped at 5 per identity and 20 in
  total in any 900-second window, and at most 20 codes are pending, so a
  single code (alive 600 seconds) faces at most 20 wrong guesses: about
  2^-30.0. Issuing is capped at 10 per 60 seconds and 64 held entries.
- **Harm of a wrong match.** Guessing someone's code makes their device log in
  as the guesser (they see the guesser's role and act as the guesser), not
  the reverse. The token response and the client show the connected
  identity, and the approval screen names the identity being bound. In
  remote phishing (RFC 8628 §5.4) someone who is not on the allow-list starts
  a flow and gets an allowed person to approve it; the rate limits do not
  help there. The approval screen asks the person to check that the code
  matches the device in front of them and to deny a login they did not start,
  codes live 600 seconds, and the self-declared `client_id` is shown as such.
- **Revocation.** There is no per-token revocation, as with a copied cookie.
  Removing the identity from the allow-list refuses its next request, and the
  allow-list watcher disconnects its sockets.
  `KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO`, read at boot, refuses every token whose
  `iat` is at or before it, refreshed or not
  ([steps](../../operations/network-and-login.md#refusing-every-device-token-issued-so-far)).
  The salt of the WebSocket ticket then contains the time, so once the setting
  changes to another second, a ticket issued before the change does not connect.
  A restart with the same value does not affect tickets. Cookies and shared
  tokens stay valid.
- **Logging.** Issue, approval, denial, grant and rate limiting are logged
  with the identity and the self-declared `client_id`; device codes, user codes
  and access tokens are not logged, and `device_code` / `user_code` are in the
  parameter filter.

## Trusted web origins

`KAOIRO_TRUSTED_WEB_ORIGINS` lists origins whose pages may log in with the device
authorization grant and act for the person who approved them
([ADR-0089](../../adr/0089-trusted-web-origins.md),
[issue #2027](https://github.com/sakuraiyuta/kaoiro/issues/2027)). What such a
client has to do is in
[device authorization grant](../protocol/device-authorization.md#web-clients).
With an empty list, the default, no response changes.

`KaoiroServerWeb.TrustedWebOrigins` answers a listed origin only on the routes
marked in `KaoiroServerWeb.Router`. The match is on the exact `Origin` string.

| mark | routes | readable by a listed origin | preflight |
|---|---|---|---|
| `:public` | `POST /oauth/device`, `POST /oauth/token` | always; they use no cookie | not answered; a form post needs none |
| `:bearer` | `GET /session/ticket`, `/session/refresh`, `/api/personas`, `/api/personas/:id`, `/personas/:sprite_set/:file` | only if the request has an `Authorization` header; refusals such as 401 and 403 too | 204: `GET` with `authorization`, for two hours |
| `:push` | GET, PUT and DELETE /api/push, GET /api/push/wait | as for `:bearer`, only with Web Push configured | marked method with authorization, plus content-type for PUT and DELETE, two hours |

- [Web Push](../protocol/device-authorization.md#web-push) also requires
  the listed origin on actual header requests. The management bearer
  cannot substitute for the signed lookup key. A leaked key can read
  one waiting name, kind and language repeatedly, revealing changes over
  time. It cannot instruct agents, answer prompts or change settings.
  Invalid signatures are rejected before calling Push. Heavy use with
  a valid key can fill queues and drop wakes or logout cleanup.
- Every other route answers as before: login, logout, device approval,
  the OAuth routes and the dashboard's files.
- `Access-Control-Allow-Credentials` is never sent, so a browser keeps responses
  to requests with cookies from the page. A response that the cookie authorized
  carries no permission either.
- Responses of marked routes carry `Vary: Origin, Authorization`, so a browser
  does not reuse a stored image for another origin or token.
- A `:bearer` request whose query the server cannot parse fails before the route.
  Its 400 carries no permission, and its `Vary` does not name `Origin` or
  `Authorization`.
- A path with a percent escape gets no permission: the router decodes it, the
  lookup of the mark does not. No marked route needs one.
- MUST: mark a route only if it ignores the cookie whenever an `Authorization`
  header is present. `TrustedWebOriginsTest` pins the marked routes.

In production, the origin check of the WebSockets allows the server's own origins
(the public one, and loopback on its port) and this list; a development server has
no such check. It covers `/client`, `/runner` and `/wrapper` alike: a listed page
can open any of them, but joining as a runner or a wrapper still needs that token.
`EndpointTest` pins the three sockets, because a new one would inherit the list.

## Bundled client content security policy

Both clients use the server's own origins for `connect-src`. The server
permits `'self'` and the WebSocket origin for the matching configured
origin. Trusted web origins do not expand this list. The clients share
one browser origin and session. Different policies do not isolate them.

For `/web` and paths under `/web/`, the server sends the following CSP
with `<connect>` set as above. The bundled page must omit a CSP meta tag.

```text
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; manifest-src 'self'; worker-src 'self'; connect-src <connect>; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

The dashboard and `/device` retain their existing policy. Unlike the
separate-origin kaoiro-client.web deployment, this server does not set
`Cross-Origin-Opener-Policy` or `Permissions-Policy`.

## Two wrapper token paths

1. **Pre-registered**: `agent_id:token` pairs in `KAOIRO_WRAPPER_TOKENS`
2. **Server-minted signed token**: The spawn path (ADR-0024) issues one through
   `Auth.mint_wrapper_token/1` and `Phoenix.Token.sign/3`; the secret is
   `Endpoint.secret_key_base`. Tokens do not expire. Revoke uses these two paths
   (implemented 2026-07-23, [#72](https://github.com/sakuraiyuta/kaoiro/issues/72)):
     - **per-agent_id denylist** (`KaoiroServer.TokenDenylist`, DETS-persisted):
       `Auth.authorize_wrapper/2` checks it before the existing signature check;
       `delete_agent` seeds auto-revoke and the operator's
       `revoke_wrapper_token` handler inserts explicit entries. Writes are
       synchronous and `:dets.sync/1` fsync-gated (durable before ack / broadcast).
       The live channel intercepts `revoked` broadcasts on `wrapper:<id>` and
       stops in `handle_out` with `{:stop, :shutdown, socket}`. Fail-closed:
       startup fails on store corruption (retain the DETS file for forensics).
     - **secret_key_base rotation**: revoke the entire fleet at once (heavy hammer)

## Constraints (MUST)

- MUST: Reflect every new authentication boundary or role gate in this document
  (single source of truth).

- MUST: When changing `KAOIRO_*_TOKENS` fallback behavior, revalidate all three
  nodes together (and update `Auth.warn_token_config/0`).

- MUST: When adding an envelope type or channel event, update the
  `sanitize_envelope_for/2` allow-list (the fail-closed premise must hold).

- MUST: Put `require_operator/1` first in the `with` for every new operator-only
  inbound event.

- MUST: `log` / `result` envelopes are delivered only to operator role ([ADR-0012](../../adr/0012-response-display-and-dashboard-scope.md)).

### Connection authentication (v0 settled, [ADR-0011](../../adr/0011-phase3-reliability-and-auth.md))

TLS terminates at the reverse proxy (decision 2026-06-11; Phoenix uses plain HTTP).
Heartbeats use the Channels built-in provided by the client library.

| Connection | Method | Server setting |
|---|---|---|
| Wrapper (`/wrapper`) | **Per-agent token** presented as connection `token`; verify the pair on `wrapper:<agent_id>` join. | `KAOIRO_WRAPPER_TOKENS` (`id:token,id:token`) |
| Client (`/client`) | **User token + role** in connection `token`; role is `viewer`, `operator`, or `admin` ([ADR-0050](../../adr/0050-principal-model-and-graded-access-control.md) D2). | `KAOIRO_CLIENT_TOKENS` (`token:role,...`) |

- Token mismatch and unknown tokens reject the connection; unset env behavior differs by
  socket and `MIX_ENV` (issues #28/#133, with a startup warning):
  - **Unset `KAOIRO_CLIENT_TOKENS` disables token authentication in every env**. Unauthenticated
    operation is never enabled; OAuth login is the alternative ([ADR-0042](../../adr/0042-oauth-allowlist-login.md), [auth-and-authz](../../architecture/security-boundaries.md)).
  - **Unset `KAOIRO_WRAPPER_TOKENS` disables wrapper auth only in `:dev`/`:test`** (loopback
    convenience). **`:prod` is fail-closed**; runner-issued server tokens still authenticate
    spawn, so pre-registration is unnecessary in runner-only deployments (#133).
  - **Unset `KAOIRO_RUNNER_TOKENS`** has the same dev/test relaxation and prod fail-closed
    behavior, but runners have no signed-token path, so all runners are rejected in prod (#133).
  - Production must set the client and runner env values. The wrapper value is
    needed only for hand-started wrappers, because a spawned wrapper
    authenticates with a server-minted token ([threat-model](../../architecture/security-threat-model.md)).
- **Spawned wrappers** authenticate with the server-issued per-agent token in addition to the
  pre-registered token ([ADR-0024](../../adr/0024-agent-instance-identity-and-spawn-auth.md) D2/D4).
  Direct manual pre-registration remains as above.
- `instruction` / `permission_decision` are accepted only for operator role.
- The server detects wrapper disconnect and derives the agent state as `disconnected`; its
  derived envelope has no `seq` (the wrapper assigns the sequence). A terminal envelope adds
  optional `ext.disconnect = {origin, reason}`. The closed pairs are `operator/stop`,
  `runner/stop`, `agent_self/(stop|quota_exhausted|crash)`, and
  `unplanned/socket_lost`. A planned restart omits this terminal attribution. Only the
  server-derived envelope carries this attribution: the server drops `ext.disconnect` from
  wrapper envelopes at ingress, so a wrapper cannot report a disconnect cause as observed.
