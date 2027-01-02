---
title: Network and login runbook
description: nginx reverse proxy, the direct-VPN deployment alternative, and configuring OAuth login.
status: accepted
last_updated: 2027-01-01
related: [deployment]
---

# Network and login runbook

The normative reference for why each step is shaped this way is
[Multi-host deployment architecture](../architecture/deployment.md). Auth
mechanism and boundary norms are in
[Authentication and authorization](../reference/security/authentication-authorization.md)
and are linked here, not repeated.

The server image opens kaoiro-client.web at `/` by default. To keep the legacy
dashboard at `/`, set `KAOIRO_DEFAULT_CLIENT=dashboard`. Read the
[configuration reference](../reference/configuration/server.md#bundled-web-clients)
and [rollback precautions](server-update-and-rollback.md#42-preconditions)
before changing the setting.

## 1.4 nginx reverse proxy

Terminate TLS at nginx and forward the WebSocket Upgrade/Connection headers.
Set `proxy_read_timeout` longer than the channel heartbeat (30 seconds).

```nginx
server {
    listen 443 ssl;
    server_name kaoiro.example.com;

    ssl_certificate     /etc/letsencrypt/live/kaoiro.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/kaoiro.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 75s;
    }
}
```

**Read this constraint:** prod enables `force_ssl` (`server/config/prod.exs`) and
redirects requests whose `X-Forwarded-Proto` is not `https` to `https` with 301.
That fails a WebSocket handshake. Always set
`proxy_set_header X-Forwarded-Proto $scheme;`; **direct `ws://<host>:4000`
connections that bypass nginx are not supported** (only `localhost`/`127.0.0.1`
`PHX_HOST` values are exempt from `force_ssl`). Wrappers and runners must use
`wss://` through nginx. The VPN direct deployment (1.5) disables `force_ssl` at
build time, so this constraint does not apply.

## 1.5 Direct VPN deployment (no nginx, plain HTTP, 2026-07-26)

For hosts reachable only inside a VPN (WireGuard), you may deploy without nginx
and connect directly to `http://<host>:<port>`. Tokens and cookies travel in
plaintext inside the VPN, so **the VPN is responsible for path confidentiality**
([threat-model](../architecture/security-threat-model.md)). Never expose this mode to the public Internet.

Add these two variables to `.env` (all other steps are the same as 1.1–1.3):

| env | Value | Meaning |
|---|---|---|
| `KAOIRO_PLAIN_HTTP` | `true` | Build time: disable `force_ssl` and Secure cookies (compile-time). Runtime: switch URL generation and `check_origin` to `http://PHX_HOST:PORT`. Compose wires the same value to both build arg and runtime env; mismatch raises at server startup |
| `KAOIRO_PUBLISH_IP` | Host's VPN-side interface IP | Compose bind address (default `127.0.0.1`); restrict to the VPN interface rather than publishing on all interfaces |

### Boot order for a VPN publish address

If `KAOIRO_PUBLISH_IP` is an address that appears late during boot, such as a
VPN address, `docker.service` **MUST** start after the unit that creates that
address. This is unnecessary for the default `127.0.0.1` publish address behind
nginx. The only shipped asset for this ordering is the
[`docker-vpn-order.conf.example`](../../server/deploy/systemd/docker-vpn-order.conf.example)
template; replace `@@VPN_UNIT@@` with the actual VPN systemd unit, rather than
assuming a WireGuard interface name.

From the checkout root, expand the template, reload systemd, and verify the
result. This example uses `wg-quick@wg0.service`; substitute the unit that owns
the configured publish address.

```sh
VPN_UNIT=wg-quick@wg0.service
sudo install -d -m 0755 /etc/systemd/system/docker.service.d
sed "s|@@VPN_UNIT@@|${VPN_UNIT}|g" server/deploy/systemd/docker-vpn-order.conf.example \
  | sudo tee /etc/systemd/system/docker.service.d/kaoiro-vpn.conf >/dev/null
sudo systemctl daemon-reload
sudo systemctl show docker -p After -p Wants -p NeedDaemonReload
```

Do not restart Docker as part of this procedure: it affects every container
under the same daemon. The ordering applies on the next Docker start or boot.
`Wants=` and `After=` order the startup attempt; they do not guarantee that the
VPN unit succeeds or that its address is ready. If the VPN unit fails, Docker
may still start and the bind may still fail.

As a host-wide alternative, an operator may opt into IPv4
`net.ipv4.ip_nonlocal_bind=1`. It permits binding an address before the
interface owns it, but also lets an incorrect publish address bind successfully
and therefore makes configuration errors harder to notice. It is an explicit
operator choice, not a shipped sysctl asset or default.

`check_origin` allows only `http://PHX_HOST:PORT`, loopback and the
[trusted web origins](#letting-a-web-client-on-another-origin-log-in) (private Gitea
issue 154 M1: comparing only the default host would let another port on the same
host steal an operator socket). **Opening the dashboard with another name or a
literal IP renders the page but the client socket receives 403**, so always use
the same name as `PHX_HOST`.

`PHX_HOST` is the FQDN used for connections (for example,
`linux-host.example`). Rebuild with `docker compose up -d --build` after changing
it (compile-time flag; images cannot be reused). The runner `server_url` is
`ws://<PHX_HOST>:<PORT>/runner`; the dashboard is
`http://<PHX_HOST>:<PORT>/?token=...`.

Because nginx is absent in this mode, the server itself adds the security headers
nginx normally supplies (CSP / `nosniff` / `X-Frame-Options` /
`Referrer-Policy`) to every response (#145,
`KaoiroServerWeb.SecurityHeaders`; intent and details are in the
[threat-model](../architecture/security-threat-model.md) mitigations). CSP `connect-src` copies to `ws:` /
`wss:` **only the server's own origin that serves that response**;
changing `PHX_HOST` / `PORT` follows automatically and never puts a loopback WS
target on an external-host page. Conversely, **CSP rejects changes that bring
scripts, styles, or images from external origins into the dashboard**.

## 1.6 Configure OAuth login (optional, ADR-0042 / issue #65)

The dashboard can add Google / GitHub / Nextcloud OAuth login. See
[ADR-0042](../adr/0042-oauth-allowlist-login.md) for mechanism and design
decisions and [auth-and-authz](../architecture/security-boundaries.md) for the boundary map. If
`KAOIRO_CLIENT_TOKENS` is unset, token auth is disabled (OAuth only); when set,
the two paths coexist.

**Redirect URI** (common to all providers; the server derives it from the
endpoint `url`, so register exactly this form):

```text
{scheme}://{PHX_HOST}[:{PORT}]/auth/{provider}/callback
# Example: https://kaoiro.example.com/auth/github/callback
#          http://localhost:4000/auth/google/callback   (dev)
```

**Register a client for each provider** (paths current as of 2026-07):

| provider | Registration path | Notes |
|---|---|---|
| Google | [console.cloud.google.com](https://console.cloud.google.com) → Google Auth Platform (first use: Get started to configure Branding/Audience; for Testing add the account under Test users) → Clients → Create Client → Web application → Authorized redirect URIs | **Redirect URI must use https (http only for localhost)**; unavailable in plain-HTTP deployment (1.5) |
| GitHub | Settings → Developer settings → OAuth Apps → New OAuth App → Authorization callback URL; after registration, Generate a new client secret | **One callback URL per App**; create a separate App per environment |
| Nextcloud | Target instance Settings → Administration → Security → OAuth 2.0 clients → add a name + Redirection URI | No scope support (tokens have full access), but the server discards the token after obtaining identity (ADR-0042). No PKCE; CSRF protection is state only |

**Generate settings automatically with `mix kaoiro.env`** (2026-07-27,
[setup-wizards](../reference/configuration/setup-wizards.md)). The wizard's OAuth questions cover provider
selection → ID/secret entry → allowlist generation (prompting for at least one
entry) → a compose-mount line, and write generated files with mode 0600. The
following describes manual configuration (and what the wizard writes).

**Append to `.env`** (a provider is enabled only when both ID and secret exist;
Nextcloud also requires `base_url`):

```sh
KAOIRO_OAUTH_GOOGLE_CLIENT_ID=...
KAOIRO_OAUTH_GOOGLE_CLIENT_SECRET=...
KAOIRO_OAUTH_GITHUB_CLIENT_ID=...
KAOIRO_OAUTH_GITHUB_CLIENT_SECRET=...
KAOIRO_OAUTH_NEXTCLOUD_CLIENT_ID=...
KAOIRO_OAUTH_NEXTCLOUD_CLIENT_SECRET=...
KAOIRO_OAUTH_NEXTCLOUD_BASE_URL=https://cloud.example.com
KAOIRO_OAUTH_ALLOWLIST_PATH=/etc/kaoiro/oauth-allowlist.txt
```

**Allowlist** (unset, missing, or mismatched values all reject authentication =
fail-closed; malformed lines warn and skip):

```text
# provider:identifier[:role]   omitted role means viewer
# identifier: google=lowercase email / github=login / nextcloud=user id
google:alice@example.com:operator
github:octocat:viewer
nextcloud:alice:operator
```

For compose, put the file in `server/`. The bundled `docker-compose.yaml`
already mounts `server/oauth-allowlist.txt` read-only at
`/etc/kaoiro/oauth-allowlist.txt`; no compose
edit is needed, only creating the plain file at that path.

**Verify**:

```sh
curl http://<PHX_HOST>:<PORT>/session/auth-methods
# → {"token":true|false,"oauth":["github","nextcloud",...],"device":true|false}
```

The login screen lists buttons for enabled providers; accounts outside the
allowlist are rejected with `auth_error=not_allowed`. Removing a line applies
immediately on an active socket too: issue #158 closed the earlier gap by
re-resolving the role from the credential on every HTTP request
(`RequireOperatorPlug`) and every operator WS action
(`AgentsChannel.require_operator_role/1`), rather than caching it at connect
time. Rejection WARN logs include `provider:uid`, so the identifier to copy
into the allowlist can be read from the log.

### When the dashboard asks for a login again

Each browser logs in again thirty days after its last login, also when the
dashboard stays open and in use, and once after the update to the first version
with this limit ([issue #941](https://github.com/sakuraiyuta/kaoiro/issues/941)). The login
form says that the login has ended only when a running dashboard page learns of
it; a page loaded after the login ended shows the form without a reason. For the
one login after that update, no page gives a reason, not even one that was left
open. Send or copy a half-written instruction before that update: a page that is
already open does not keep it. Later, an OAuth
login in the same tab brings it back, and a login with a shared token does not
([issue #1927](https://github.com/sakuraiyuta/kaoiro/issues/1927)). Agents keep
running. Rolling back to an older version asks nobody to log in and removes the
limit; as long as the server's clock is not set back, a later update never makes
a login last longer than thirty days, but it can end one early.

### Logging in a native client (device authorization grant)

A native client such as kaoiro-client.nvim logs in through the browser
([ADR-0070](../adr/0070-device-authorization-grant.md), contract in
[device authorization grant](../reference/protocol/device-authorization.md)).
`device` in the verify output above is `true` when the server can serve it;
the conditions are in
[server configuration](../reference/configuration/server.md#device-authorization-grant).
The proxy's `proxy_set_header X-Forwarded-Proto $scheme;` above is required:
the server accepts the flow only for requests the proxy marks as https.

1. Start the login in the client. It shows a code such as `BCD-FGH-JKL` and a
   URL ending in `/device` (or opens one that carries the code).
2. Open the URL in a browser and log in with OAuth if asked. A shared-token
   session cannot approve; log in with OAuth instead.
3. Enter the code if it is not filled in, and check the confirmation: the code
   must match the one the client shows, and the identity and role shown are
   the ones the client will connect as. **Deny a login you did not start**
   yourself. The client name shown is self-declared and proves nothing.
4. Approve. Within a few seconds the client connects and shows
   `provider:uid`; check that it is you.

Use the URL from the client. The dashboard no longer opens the approval
dialog at `/index.html?device=1`. After a decision, the page says that the tab
can be closed. **Enter another code** returns to an empty code field at
`/device`.

The approval page works with the bundled dashboard off. If the identity is
wrong, log out on that page and select the right account at the provider.
Logging out ends the browser session, including other dashboard tabs.
The approval page keeps the code in this tab for the next login. Check it
again after changing accounts.
The server removes its push registration for the session. The browser
subscription and local consent can remain until the dashboard opens again.
If you leave OAuth without returning, close that tab to clear its saved code.

A code lives ten minutes. A token lasts three days after it was issued or
last refreshed (the client refreshes it on its own) and must be approved again
in the browser at least every thirty days. Removing the identity from the allowlist stops its client at the next
request; there is no way to revoke one client's token alone. You can
[refuse all of them](#refusing-every-device-token-issued-so-far).

### Letting a web client on another origin log in

List a web client's origin only if you trust everything served from it. After you
approve its login, the page can do whatever your role can: instruct agents, answer
permission requests, start and stop agents. An origin is a scheme, host and port;
all pages on it share the trust, so do not list a host that also serves pages of
others.

1. Set `KAOIRO_TRUSTED_WEB_ORIGINS` in the server's `.env`; the accepted form is
   in [server configuration](../reference/configuration/server.md).
2. Start the server with the new configuration: `docker compose up -d`.
   `docker compose restart` keeps the old environment. All connections drop once
   and come back.
3. Check it from the client's login. Or ask the server, which answers 204 with
   `access-control-allow-origin` for a listed origin and 404 for others:

   ```sh
   curl -sS -D - -o /dev/null -X OPTIONS \
     -H 'origin: https://client.example' \
     -H 'access-control-request-method: GET' \
     https://kaoiro.example/session/ticket
   ```

4. In the client, start the login and follow the steps above. Approve only a login
   you started, and only if both pages show the same code.

A listed client can also offer [Web Push](../reference/protocol/device-authorization.md#web-push)
when configured. Removal of its origin or a device token cutoff blocks
the corresponding web registrations. A lost role blocks sends and lookups
without deleting a row. Restoring access can resume them before expiry.
Expired rows can remain until another enrollment. Rotating the application
secret invalidates lookup keys but can leave empty wakes and generic alerts
on both clients for up to three days. Already accepted wakes may arrive
after logout and in-flight lookups can finish.

To remove a client, delete its origin and start the server again the same way. Its
page can no longer connect. A token it already holds stays valid elsewhere until it
expires or you refuse all tokens (next section), and images its browser stored remain.

### Refusing every device token issued so far

Use this when somebody may have copied a token. It ends the login of every native and
web client, for all users; each needs a new approval. The dashboard's logins stay.

1. Stop the server: `docker compose stop`. A token issued after you take the time would
   not be refused.
2. Check that the server has stopped and that its host's clock is right. If the clock
   was ahead at some time, a token issued then can carry a later time than the one you
   take, and is not refused.
3. Take the present time on that host, not the time of the theft:
   `date -u +%Y-%m-%dT%H:%M:%SZ`.
4. Set it as `KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO` in the server's `.env` and run
   `docker compose up -d`. If the value is malformed or ahead of the server's clock, the
   server does not start and its log says why.
5. Check that a client that was logged in asks for a new approval.
6. Check what this does not undo: agents that were started, settings that were changed,
   tokens of agents and runners, and images that a client stored.

Leave the setting in place; it does no harm.

- Removing it, setting an earlier time, or running an older version that does not know
  it lifts the refusal: refused tokens work again for the rest of their lifetime.
- To refuse tokens again, replace the time with a later one.
- Lift it only when more than thirty days have passed since the time that is set, and
  the server's clock is right. Every refused token was first issued at or before that
  time, and a token ends thirty days after its first issue, however often it was
  refreshed.

## See Also

- [Multi-host deployment architecture](../architecture/deployment.md).
- [Server install runbook](server-install.md).
- [Server configuration](../reference/configuration/server.md).
- [Production deployment manual](production.md).

## Persona HTTP authentication and cache migration

Serve the dashboard, `/session`, `/api` and `/personas` on the same public
origin. Normal `<img>` requests carry the httpOnly cookie without JavaScript
reading it. The existing Vite HTTP proxies forward it too; the WS ticket
workaround concerns the WebSocket upgrade, not those HTTP routes. URL-token
login must finish its cookie exchange before opening the dashboard session.

A separate asset origin has its own cookie scope and SameSite/Secure/CORS
constraints; changing only the WebSocket URL does not authenticate asset
requests there. Use a same-origin reverse proxy, or a client that sends a device
access token from a [trusted web origin](#letting-a-web-client-on-another-origin-log-in).
Do not put credentials in
image URLs or enable permissive credentialed CORS as a workaround.

The persona manifest and error responses are private/no-store. Sprite images
requested through manifest URLs are cached privately by the browser for up to
a year, so expression changes and reloads reuse them without a transfer.
`auth=1` in emitted image URLs is a fixed, nonsecret marker that keeps them
apart from legacy public immutable URLs. Old tabs and cached images remain
outside revocation, including after logout or a lowered role; the server
cannot erase those bytes. After a pack update, reload the dashboard so it
takes the new image URLs. Viewer
manifests omit inactive and ambiguous packs, and image errors use CSS faces.
See [persona delivery](../reference/protocol/persona-delivery.md) for the full
policy and retry behavior. Login-less screenshot fixtures use CSS faces; tests
requiring real sprites must create a session through `/session/new` and use
eligible, unambiguous pack references for viewers.
