---
title: Web clients on trusted origins
status: accepted
date: 2026-12-27
last_updated: 2026-12-28
related_adrs: [13, 42, 70]
---

# ADR-0089 — Web clients on trusted origins

## Context

A web client served from another origin than kaoiro could not log in: the
browser hid every HTTP response from it, and the WebSocket origin check refused
it ([issue #2027](https://github.com/sakuraiyuta/kaoiro/issues/2027)). Native
clients already had a login without a cookie
([ADR-0070](0070-device-authorization-grant.md)).

## Decision

1. **The operator lists origins in `KAOIRO_TRUSTED_WEB_ORIGINS`.** They are
   compared as exact strings. An entry in another spelling than a browser's stops
   the boot, because a dropped entry gives no hint. A change takes effect when
   the server starts with the new configuration, which also ends the open
   connections of a removed origin.
2. **A web client uses the device login and its bearer token, never the cookie.**
   `Access-Control-Allow-Credentials` is not sent anywhere. The client has to
   show the user code and ask the person to compare it.
3. **Permission is a mark on one route definition** (`metadata` in the router).
   A route that is added later has none. Tests pin the complete list with the
   pipeline of each route.
4. **On routes that also take the cookie, permission needs an `Authorization`
   header.** That is the condition under which the server ignores the cookie, so
   no response that the cookie authorized is readable from another origin. The
   responses carry `Vary: Origin, Authorization`.
5. **The WebSocket check gets the same list, for all three sockets.** The
   dashboard's CSP is built from the server's own origins, which are now a
   separate setting.

The rules are in
[authentication and authorization](../reference/security/authentication-authorization.md#trusted-web-origins).

## Web Push extension

For [issue 2077](https://github.com/sakuraiyuta/kaoiro/issues/2077) the
four push routes use a dedicated mark when push is configured. Keep
decisions 2 and 4 for management including JSON writes. Give the worker
a signed, lookup-only credential in Authorization. Sharing a login with
a background worker would expose full authority and require another
request header. The worker uses the same origin as its client.

Keep web rows in the existing store with a tagged VAPID id. Older versions
skip them and may prune them on enrollment. Bind the key to endpoint digest
and a random id retained on renewal by the same owner, origin and initial
issue second. A lost renewal response leaves the previous key usable until
its own three-day expiry or enrollment end. A separate write revision
protects replacements from stale delivery results.

The device token hides signing time. Require proof of issuance in the last
60 seconds for PUT and subtract that minute from three days, capped at day
30. A full three days from PUT could outlast the login. Adding signing time
to the encrypted payload would break older servers on rollback.

## Alternatives

- **A login that redirects back to the client.** Fewer steps, but it needs client
  registration and a new grant. The device login takes four clicks per browser,
  every thirty days or after three days without use. To be reconsidered if that is
  too much in practice.
- **Permission by a table of paths, or in a router pipeline.** Both also covered
  routes that nobody decided on: a route for another host or a `forward` with the
  same path in the first case, any route added to the scope in the second.
- **`Vary: Origin` and permission for every request of a listed origin.** One rule
  less, but responses that the cookie authorized would carry the permission.
  Only the browser's own rule for credentials would then protect them.
- **The list for `/client` only.** Phoenix takes a per-socket list at compile
  time. A check function at run time would also decide for the dashboard.
- **A CORS library.** The two conditions above would still be our code.
- **Serving the client from kaoiro's own origin.** Still possible. A flaw in the
  client then has the dashboard's session.

## Consequences

- A page on a listed origin acts with the role of the person who approved it. An
  origin covers every page on it, so it should serve nothing else.
- The token is within reach of the client's scripts, unlike the dashboard's
  cookie. It is valid for three days after its last refresh and thirty days in
  total; removing the origin does not revoke it. The operator can
  [refuse every token issued so far](../operations/network-and-login.md#refusing-every-device-token-issued-so-far).
- A page on a listed origin can open `/runner` and `/wrapper` connections. The
  join still needs their own tokens.
- A `:bearer` request whose query cannot be parsed fails before routing and is
  answered without the permission and the `Vary` of decision 4. A correct client
  does not send one, so nothing carries them across the error.
- Measured with Chromium only. Firefox and Safari follow the same standards, but
  their caches and prompts were not tried.
