---
title: Device authorization grant
description: The HTTP contract a native client (kaoiro-client.nvim) follows to log in through the browser and use a device access token.
status: accepted
last_updated: 2026-12-28
related_adrs: [70, 13, 42, 89]
---

# Device authorization grant

A native client that cannot receive the browser's OAuth redirect logs in with
the OAuth 2.0 device authorization grant
([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)): it shows a code, a
person approves it at `/device` after an OAuth login, and the client
collects a **device access token**. The token is a bearer credential for
persona HTTP, ticket, refresh and [Web Push management](#web-push). The
WebSocket still connects with a 30-second ticket. Introduced by
[issue #801](https://github.com/sakuraiyuta/kaoiro/issues/801); the decision
is [ADR-0070](../../adr/0070-device-authorization-grant.md), the security
model is in
[authentication and authorization](../security/authentication-authorization.md#device-authorization-grant).

## Availability

`GET /session/auth-methods` returns `device: true` when this server can serve
the flow to the request: it arrived over https, the server runs as a single
backend and at least one OAuth provider is configured.
Otherwise both native endpoints answer
`503 {"error":"temporarily_unavailable"}`; when the cause is clustering the
body adds `"reason":"device flow requires a single backend"`. Deployment
conditions are in [server configuration](../configuration/server.md#device-authorization-grant).

## Native endpoints

Both endpoints take `application/x-www-form-urlencoded` only (parameters on
the media type are allowed), read no cookie and write none.

| method / path | request | success |
|---|---|---|
| `POST /oauth/device` | `client_id` (required), `scope` (optional, empty) | 200, below |
| `POST /oauth/token` | `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`, `client_id` | 200, below |
| `GET /device` | — | 200 HTML from the server, even with the dashboard off |

`POST /oauth/device` answers:

```json
{
  "device_code": "<43 characters>",
  "user_code": "BCD-FGH-JKL",
  "verification_uri": "https://<host>/device",
  "verification_uri_complete": "https://<host>/device#code=BCD-FGH-JKL",
  "expires_in": 600,
  "interval": 5
}
```

The user code is nine letters from `BCDFGHJKLMNPQRSTVWXZ`, shown as
`XXX-XXX-XXX`. The approving browser matches it case-insensitively and
ignores hyphens, spaces and other characters. `client_id` is 1 to 64
printable ASCII characters (0x20-0x7E, space included); it is self-declared, shown to the approver as such,
and never trusted.

`POST /oauth/token` answers, once approved:

```json
{
  "access_token": "<opaque>",
  "token_type": "Bearer",
  "expires_in": 259200,
  "role": "operator",
  "identity": {"provider": "nextcloud", "uid": "ao"}
}
```

`role` and `identity` are kaoiro extensions; show "connected as
`provider:uid`" after connecting. No `scope` or `refresh_token` is returned.

### Polling

Poll no earlier than `interval` seconds after the issue and after each poll.
An early poll is answered `slow_down` and raises the interval by five seconds;
the server keeps the raised value for that code.

| situation | status | body |
|---|---|---|
| not decided yet | 400 | `{"error":"authorization_pending"}` |
| polled before the interval | 400 | `{"error":"slow_down"}` |
| denied, or the approver left the allow-list | 400 | `{"error":"access_denied"}` (once; the code is then gone) |
| expired, within 600 seconds after expiry | 400 | `{"error":"expired_token"}` |
| unknown, already collected, or swept | 400 | `{"error":"invalid_grant"}` |
| another `client_id` than at issue | 400 | `{"error":"invalid_grant"}` |
| unsupported `grant_type` | 400 | `{"error":"unsupported_grant_type"}` |
| approved | 200 | the token above (once) |

### Input errors

The checks run in this order; the first failure answers.

| check | status | body |
|---|---|---|
| request did not arrive over https | 503 | `{"error":"temporarily_unavailable"}` |
| content type is not a form | 415 | empty |
| a query string is present | 400 | `{"error":"invalid_request"}` |
| body over the 16 KiB operational cap | 413 | `{"error":"invalid_request"}` |
| malformed percent-encoding or invalid UTF-8 | 400 | `{"error":"invalid_request"}` |
| a parameter appears twice | 400 | `{"error":"invalid_request"}` |
| server unavailable (see Availability) | 503 | `{"error":"temporarily_unavailable"}` |
| missing or malformed `client_id`, missing `device_code` or `grant_type` | 400 | `{"error":"invalid_request"}` |
| non-empty `scope` | 400 | `{"error":"invalid_scope"}` |
| issue limit reached (10 per 60 s, 20 pending, 64 held) | 503 | `{"error":"temporarily_unavailable"}`, with `Retry-After` for the rate limit |

Unknown parameters are ignored. No `error_description` is sent.

## Approval API

The page at `/device` clears the fragment from the current history entry
before looking up the session. The code only fills the input. The person
must check it before making a decision. A login uses
`/auth/:provider?device=1` with the existing provider callback. The page
stores the code in this tab when leaving for OAuth and clears it on return.
If storage is unavailable, type the code again.

On load the approval page first uses the explicit language (`ja` or `en`)
saved by kaoiro-client.web in `kaoiro-client-ng.locale`, then the dashboard
`locale` field in `kaoiro:settings:v1`. Otherwise it uses the first Japanese
or English entry in the browser's language list, defaulting to English.
The page reads these settings from its own origin and follows the browser's
light or dark appearance.

The page calls these with its OAuth session cookie and a JSON body. A
request carrying an `Authorization` header is refused with
`400 {"error":"cookie_session_required"}`; no session (or an identity that
left the allow-list) is `401 {"error":"unauthorized"}`; a shared-token session
is `403 {"error":"oauth_session_required"}`; a non-JSON body is 415. The
checks run in that order.

| method / path | body | success |
|---|---|---|
| `POST /session/device/lookup` | `{"user_code"}` | 200 `{user_code, client_id, issued_at, expires_in, identity: {provider, uid}, role}` |
| `POST /session/device/decision` | `{"user_code", "decision": "approve" \| "deny", "identity": {provider, uid}}` | 200 `{"state": "approved" \| "denied"}` |

`issued_at` is an ISO 8601 UTC string with second precision
(`2026-10-31T12:00:00Z`); `expires_in` is the remaining whole seconds.
`identity` and `role` are the approver's, which the device will act as.
Return the displayed `identity` from the lookup unchanged in the decision
body. If it differs from the current session, check the code again before
choosing. Neither the code state nor the failure count changes.

| situation | status | body |
|---|---|---|
| unknown code | 404 | `{"error":"unknown_code"}` |
| expired code | 410 | `{"error":"expired"}` |
| different signed-in account | 409 | `{"error":"identity_changed"}` |
| already approved or denied (state unchanged) | 409 | `{"error":"already_decided"}` |
| too many failed lookups | 429 | `{"error":"rate_limited","retry_after":<seconds>}` |
| missing `user_code`, unknown `decision` or missing or malformed decision `identity` | 400 | `{"error":"invalid_request"}` |

## Using the device access token

Send it as `Authorization: Bearer <token>` (the scheme is
case-insensitive). It is never read from a form body or the query string.

- Persona HTTP (`GET /api/personas`, `GET /api/personas/:id`,
  `GET /personas/:set/:file`) authorizes with the identity's current role.
- `GET /session/ticket` returns the 30-second WebSocket ticket for the
  identity; connect to `/client/websocket?ticket=...` as the dashboard does.
- `GET /session/refresh` returns `{access_token, token_type, expires_in}`
  with a new token and writes no cookie.
- [Web Push](#web-push) management also requires a listed web origin.
- `DELETE /session` ignores the header. Discarding the token is the
  client's logout; the server keeps no per-token state to revoke.

A request with an `Authorization` header is judged on the header alone, even
when a cookie rides along:

| problem | status | `WWW-Authenticate` |
|---|---|---|
| two `Authorization` headers, empty or malformed token | 400 `{"error":"invalid_request"}` | `Bearer realm="kaoiro", error="invalid_request"` |
| request did not arrive over https | 400 `{"error":"invalid_request"}` | same |
| scheme other than `Bearer` | 401 | `Bearer realm="kaoiro"` |
| altered, foreign, expired, too old or revoked token, or identity not on the allow-list | 401 | `Bearer realm="kaoiro", error="invalid_token"` |
| viewer on an operator endpoint | 403 | `Bearer realm="kaoiro", error="insufficient_scope"` |

The 401 and 403 bodies are the endpoint's usual ones (`{"error":"unauthorized"}`,
`{"error":"forbidden"}`, an empty body for refresh).

### Lifetime and refresh

A token expires three days after it was issued or last refreshed, and in any
case thirty days after the first issue: a refresh carries the first issue
time over. `expires_in` is always the remaining lifetime,
`min(now + 3 days, first issue + 30 days) - now`, so a token refreshed on day
29 gets about one day. Refresh once half of `expires_in` has passed; when
`expires_in` drops below twelve hours, tell the user a browser approval will
be needed soon, then run the flow again once refresh answers 401. That can be
earlier than `expires_in` says: the operator can
[refuse every token issued so far](../../operations/network-and-login.md#refusing-every-device-token-issued-so-far).

The server closes a WebSocket opened with the token thirty days after the first
issue, whatever refreshes happened since. It does not close it at the three days.
After the close, ticket and refresh answer 401 and a new approval is needed.

Responses of the native endpoints, `GET /device`, the approval API, ticket and
refresh carry `Cache-Control: no-store` and `Pragma: no-cache`, except the
https redirect a production server's `Plug.SSL` sends before the request
reaches the application. Persona HTTP has its own cache policy; see
[persona delivery](persona-delivery.md).

## Web clients

A page on a [trusted web origin](../security/authentication-authorization.md#trusted-web-origins)
uses the same contract with `fetch` and `WebSocket`
([ADR-0089](../../adr/0089-trusted-web-origins.md)). On an unlisted origin the
browser hides the HTTP responses. In production, a WebSocket upgrade is refused
with 403 unless its origin is listed or is one of the server's own. In addition,
a web client:

- MUST show the `user_code` on its own page and ask the person to approve only if
  the approval page shows the same code. The server cannot check that it does.
  Show `verification_uri_complete` as a link next to the code. Opening it from
  the script can cover the code, and a browser may block it.
- sends the two `POST` requests as plain forms (`URLSearchParams`, no added
  headers). Their preflight is not answered.
- leaves `credentials` at its default. With `include`, the page can read no
  response: the `GET` requests with `Authorization` stop at their preflight, while
  the form posts may still be sent.
- fetches persona images with the `Authorization` header and shows them as `blob:`
  URLs; an `<img>` cannot send it. Append a parameter of your own, such as
  `&client=1`, to the image URL. The server ignores it, and it keeps the
  request apart from copies the browser stored for the dashboard. If a read still
  fails, repeat it once with `cache: "reload"`.
- treats 401 with `error="invalid_token"` as the end of the login and offers a
  new one.

The page's scripts can read the token. Serve the client from an origin that hosts
nothing else, load no third-party scripts, set a strict CSP (`connect-src` with
the kaoiro origin as `https:` and `wss:`, `img-src blob:`), and keep the token out
of URLs and logs. Without browser storage every reload needs a new approval;
with it, a script injected into the page can take the token.

If the client is on a public site and the server on a private network, the browser
may ask the person to allow local network access. Until then no request arrives.

### Web Push

Optional, per installation. Use a separate service worker registration
per server. The [server](../configuration/server.md#web-push) needs Web
Push and must list the client's exact origin. If ticket works but the
push request fails like a network error, report push unavailable.
Use HTTPS, `credentials: "omit"`, `cache: "no-store"`, `redirect: "error"`.
Keep endpoints and credentials out of URLs and logs.

Clients MUST bind consent to provider and uid and follow this table.
Otherwise the next person could see agent names or hear alerts.

| Event | Lookup key | Subscription | Consent |
| --- | --- | --- | --- |
| Bearer 401 with invalid_token | Erase | Unsubscribe | Keep |
| Logout | Erase | Unsubscribe | Keep |
| Different person signs in | Erase | Unsubscribe | Erase |
| Opt-out | Erase | Unsubscribe | Erase |

Serialize across tabs. Cancel pending work and save the endpoint digest
before cleanup. Reject stale results before storing or displaying data.
Try DELETE with the previous login while usable. Offline cleanup or a
late PUT can leave delivery enabled for up to three days.

Use the device bearer for management. Only operators and admins qualify.
On opt-in, on open and foreground refresh while opted in, and automatically
when the same person returns with consent, perform these steps.

1. GET `/api/push` returns only `public_key` (base64url). Before every PUT
   compare decoded bytes to `subscription.options.applicationServerKey`.
   Unsubscribe on mismatch. Subscribe if absent with this key and
   `userVisibleOnly: true`.
2. PUT `/api/push` with a token issued or refreshed within 60 seconds.
   Send JSON (16 KiB maximum) with the subscription `endpoint`, `language`
   (`en` or `ja`), boolean `turn_ends` and `excluded` (up to 256 agent ids
   of 1 to 128 bytes for turn-end muting). Success is 200 with
   `expires_at` (Unix seconds) and `wait_token`. Store the latter in
   IndexedDB for the worker. On uncertain failure keep any valid key,
   warn and reconcile on next open. Only PUT extends enrollment. It ends
   up to 60 seconds before token expiry, at most 30 days from login.

DELETE `/api/push` takes JSON with `device`, the lowercase hex SHA-256
of the endpoint. It removes only this owner's row for that origin and
digest, even after login again. It returns 204 even without a match.

On empty push the worker sends GET `/api/push/wait` with
`Authorization: PushWait <wait_token>` and a two-second deadline.
Never give it the login or renew there. A 200 carries `language` and
`wait`, either null (show an ended notice) or one current eligible
agent's `name` and `kind` (`waiting_input`, `waiting_permission` or
`waiting_question`). Show a generic alert on failure. Keep a page
fallback using the same notification tag.

JSON failures use `error`. On 409 `refresh_required`, refresh and retry
once. On 409 `limit`, free a slot. A 503 `unavailable` can follow a
successful write. Invalid input, size and media type give 400 `invalid`,
413 `too_large` and 415 `unsupported_media_type`. An unlisted or missing
origin with authorization gets 401 `unauthorized` without CORS permission.
Management follows the bearer challenges above, including `invalid_token`
if expiry wins the write race. Lookup returns 400 `invalid_request` on
insecure transport, 401 `unauthorized` for duplicate, malformed, Bearer,
expired or mismatched credentials, and 403 `forbidden` for lost privilege.
A lookup 401 never sends a Bearer challenge or ends the device login.
