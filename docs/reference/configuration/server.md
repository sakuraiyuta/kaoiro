---
title: Server configuration
description: The server's .env variables, persistence paths, persona/footer mount points, and bundled web clients.
status: accepted
last_updated: 2027-01-01
related: [deployment]
---

# Server configuration

| env | Required | Meaning |
|---|---|---|
| `SECRET_KEY_BASE` | Required | At least 64 bytes. Unset, empty or shorter raises at startup (fail-fast, [issue #2014](https://github.com/sakuraiyuta/kaoiro/issues/2014)). Generate with `mix phx.gen.secret` (64 characters) |
| `PHX_HOST` | Required | Public hostname. Unset raises at startup (fail-fast, issue #134) |
| `PORT` | Optional | Defaults to 4000 |
| `KAOIRO_DEFAULT_CLIENT` | Optional | [Client opened at `/`](#bundled-web-clients). Releases default to `web`. Set `dashboard` to keep the legacy dashboard. |
| `KAOIRO_BIND_IP` | Optional | Effective only in :prod; defaults to all interfaces, which is normally fine (issue #134) |
| `KAOIRO_STANDALONE` | Optional | Only `true` enables [standalone dashboard entry](../security/authentication-authorization.md#standalone-dashboard-entry) and refuses a Codex launch that names another sandbox or network value than the trial's fixed one ([ADR-0064 D6](../../adr/0064-codex-app-server-approval-requests.md#d6--the-standalone-trial-2026-12-17)), or an Antigravity or Grok launch that names another sandbox, approval or network value than the trial's one setting ([Antigravity](../deployment/standalone-trial.md#antigravitys-one-setting), [Grok](../deployment/standalone-trial.md#groks-one-setting)). Leave unset in regular deployments. |
| `KAOIRO_CLIENT_TOKENS` | Required | `<token>:<role>,...` (role = `admin`/`operator`/`viewer`; `admin` is the only config-only bootstrap path for the first admin, ADR-0050 D2); unset rejects every client |
| `KAOIRO_WRAPPER_TOKENS` | Optional | `<agent_id>:<token>,...` (reverse order from client). Not needed when runners deploy only through spawn—authenticate with server-minted signed tokens (ADR-0024, revised 2026-08-02). Set only to pre-register fixed wrappers |
| `KAOIRO_RUNNER_TOKENS` | Required | `<host_id>:<token>,...`; pair the token issued in 1.1 with `KAOIRO_RUNNER_TOKEN` in the runner's `runner.env` |
| `KAOIRO_TRUSTED_WEB_ORIGINS` | Optional | Comma-separated origins of web clients that may log in and connect ([trusted web origins](../security/authentication-authorization.md#trusted-web-origins)), such as `https://client.example,http://localhost:5173`. `https://` with a lowercase DNS name, or `http://` / `https://` with `localhost`, `127.0.0.1` or `[::1]`; a port only if it is not the default one; no path, wildcard or other IP address. An entry in another form stops the server at boot. Has no use with `KAOIRO_PLAIN_HTTP=true`, where the device login is unavailable |
| `KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO` | Optional | Refuses every device access token first issued up to and including this second, for all users ([steps](../../operations/network-and-login.md#refusing-every-device-token-issued-so-far)). ISO 8601 in whole seconds with an offset, such as `2026-12-27T12:00:00Z`. Another form, a fraction of a second even if zero, the start of 1970 or earlier, or a time after the server's clock stops the server at boot |
| `KAOIRO_PERSONA_DIR` | Optional | Container path for persona-pack import; may be mounted read-only |
| `KAOIRO_FOOTER_DIR` | Optional | Container root for the two footer files |
| | | When unset, use built-in defaults only |
| `KAOIRO_PERSONA_CACHE_DIR` | Optional | Container path for the zip-extraction cache |
| | | Compose default is `/var/lib/kaoiro/persona-cache` |

Unset behavior differs by env (client = fail-closed; runner = fail-closed in
:prod and relaxed only in dev/test; wrapper = only signed tokens accepted in
:prod and relaxed in dev/test; issue #133, revised 2026-08-02).

Persona-pack import is separated from the extraction cache by
[ADR-0046](../../adr/0046-persona-cache-relocation.md), so `KAOIRO_PERSONA_DIR` may
be mounted `:ro`. To replace footers, mount the host directory
`/srv/kaoiro/footers` read-only:

```yaml
      - /srv/kaoiro/footers:/etc/kaoiro/footers:ro
```

The bundled compose sets `KAOIRO_PERSONA_CACHE_DIR=/var/lib/kaoiro/persona-cache`.
Keep the cache on writable persistent storage, separate from the persona-pack
mount.

## Persistent state

The bundled `docker-compose.yaml` sets state paths through
`environment:` and the named volume `kaoiro-state`. Compose users need not put
them in `.env`. When running a release directly on the host without compose,
set the following paths explicitly to writable persistent locations, including
the conditional PermissionSettings entry when enabling set_permission: `KAOIRO_SESSION_POINTERS_PATH` /
`KAOIRO_AGENT_DIRECTORY_PATH` / `KAOIRO_PERMISSION_MODES_PATH` /
`KAOIRO_CLEAR_WATERMARKS_PATH` / `KAOIRO_SESSION_STARTS_PATH` /
`KAOIRO_INGRESS_ORDER_PATH` / `KAOIRO_USERS_PATH` /
`KAOIRO_TOKEN_DENYLIST_PATH` / `KAOIRO_DELIVERY_STATES_PATH` /
`KAOIRO_WORK_STORE_PATH` / `KAOIRO_DELIVERY_POLICIES_PATH` /
`KAOIRO_SESSION_LIFECYCLE_EVENTS_PATH` /
`KAOIRO_AGENT_STATUS_LINES_PATH` / `KAOIRO_ROOMS_PATH` / `KAOIRO_MATTERS_PATH` /
`KAOIRO_OPERATOR_QUESTIONS_PATH` / `KAOIRO_STATE_SHEETS_PATH` /
`KAOIRO_PERMISSION_SETTINGS_PATH` (required when set_permission is enabled).
Unset paths fall under a container-equivalent of `/tmp` and disappear after `docker compose down`
(the offline-agent list is lost, and every agent returns to the lobby:
[rooms](../inter-agent/rooms.md#storage-and-failure)).

The [matter record](../inter-agent/matters.md#storage-and-recovery) uses
`matters.json`. Use a private local directory with one writer, sufficient
space for two complete copies and a verified persistent mount.

The same requirements apply to `operator_questions.json`. The file must
be a regular file. Symbolic links are rejected. Compose places
it at `/var/lib/kaoiro/operator_questions.json`. The file first appears
on a successful change. Protect it and its backups like conversation text.
The document uses format 2 exactly while a retained question has
[exchanges](../inter-agent/operator-questions.md#exchanges), a
[matter](../inter-agent/operator-questions.md#matter) (also `null`) or asks
for an [order](../inter-agent/operator-questions.md#an-order-as-the-answer),
or while it holds more than 50 finished questions. Otherwise
it uses format 1. A server that understands only format 1 leaves a
format 2 file unchanged and disables operator questions.
See [first deployment and recovery](../../operations/server-update-and-rollback.md#operator-question-recovery).

State sheets use a private directory, `/var/lib/kaoiro/state_sheets` in
Compose. Its parent must be writable. The owner creates the directory on
first use and requires mode 0700. Keep one writer and back up the entire
directory together with the matter record. Protect both and their backups
as private conversation data. See [state sheet recovery](../../operations/server-update-and-rollback.md#state-sheet-recovery).

For deployments enabling `set_permission` (issue #305), the `PermissionSettings`
store adds `KAOIRO_PERMISSION_SETTINGS_PATH=/var/lib/kaoiro/permission_settings.dets`
to this required persistence set: the bundled `docker-compose.yaml` sets it, and
`mix kaoiro.env`'s sample `.env` documents it alongside the other restart-surviving
paths. Keep raw requested settings in this file; `session_pointers.dets` continues
to hold observed effective snapshots.

### Web Push

Web Push is off by default and unavailable in standalone mode. Set
`KAOIRO_PUSH_VAPID_KEY_PATH` to a dedicated P-256 PEM file readable by the server
and `KAOIRO_PUSH_CONTACT` to a public HTTPS or mailto contact URI.
Mount the key read-only at the configured path in Compose. Generate it with
`openssl ecparam -name prime256v1 -genkey -noout` under a `077` umask, and back
it up privately. Key loss or rotation requires browsers to enroll again.

Keep `KAOIRO_PUSH_SUBSCRIPTIONS_PATH` on the private state volume included in
backups. DETS repairs an unclean close on startup. If the store still cannot
be opened, Web Push stays unavailable until the cause is corrected and the
server restarts. On first deployment, use the new-store acceptance procedure in
[server update and rollback](../../operations/server-update-and-rollback.md).
`GET /api/push` exposes the public key and enrollment status, and JSON PUT
and DELETE manage enrollment. The dashboard uses an operator or admin
cookie. [Separate web clients](../protocol/device-authorization.md#web-push)
on trusted origins use a device bearer for management and a dedicated
lookup key to retrieve the wait. Both need the same live privileges.
There are ten slots per owner across clients and 100 in total. Two clients
on one device can alert twice. Each endpoint gets at most one wake per
30 seconds, with a trailing wake for a newer outstanding wait.
The server sends empty HTTPS requests and stores no payload keys.
`GET /api/push/wait` also requires a current subscription for that device
and login. It returns the latest eligible wait's name and kind, and the device language.
When an agent moves between an open approval and an open question, the lookup
shows the kind that is open now, and the move sends no new wake.

`SESSION_LIFECYCLE_MAX_EVENTS_PER_AGENT` (unprefixed, ADR-0055 phase-33
Stage B) caps the per-agent event count the `session_lifecycle` DETS
retains, oldest discarded first. Unset defaults to 10000.

`KAOIRO_STATUS_LINE_RETENTION` (issue 482) sets how many entries of each
agent's status line change log are kept, from 1 to 100. Unset defaults to 20.
A value an operator stores from the dashboard takes precedence, and an
out-of-range value stops the server at boot.

**These paths, including PermissionSettings when enabled, are the canonical
persistence set.** The preflight in section 4
checks that every path resolves under the named volume using this list. A state
file not listed can **silently escape backup**—`KAOIRO_USERS_PATH` did exactly
that, and the user ledger was lost when the container was recreated without it
in compose (issue #217).

**Note 2026-08-08:** Phase 30-7 removed the `InterAgentHistory` DETS, and the
server no longer reads `KAOIRO_INTER_AGENT_HISTORY_PATH`. The unused exports in
the bundled `docker-compose.yaml` and `scripts/dev.sh` were also removed when
phase 30 closed. However, **`inter_agent_history.dets` created before removal
may remain as debris in existing volumes** and is included in backups (about
1.9 MB observed on 2026-08-12). It is harmless because runtime never reads it,
but it appears in archive size and listings. Deleting it is safe: with the
server container stopped, remove `inter_agent_history.dets` from the state
volume, then start the container again. Cleanup is optional; backup and verify
tooling should treat the file as an optional leftover, not a required object.

`KAOIRO_PLAIN_HTTP` and `KAOIRO_PUBLISH_IP` (direct-VPN deployment only) are
covered in the [Network and login runbook](../../operations/network-and-login.md#15-direct-vpn-deployment-no-nginx-plain-http-2026-07-26),
not repeated here.

## Bundled web clients

The server image bundles kaoiro-client.web alongside the dashboard. With
static serving enabled, the server
refuses to start when `web` is selected and `priv/static/web/index.html` is
missing or is not a regular file.

`KAOIRO_DEFAULT_CLIENT` selects the redirect from `/` after any login
exchange. `web` opens `/web/index.html` and `dashboard` opens `/index.html`.
An unset or empty value selects `web` in production releases and `dashboard`
in development and tests. Any other value stops startup. With static serving
on, `/web` and `/web/` redirect to `/web/index.html` without the query or a
login exchange. Missing files return 404. See the
[update and rollback precautions](../../operations/server-update-and-rollback.md#42-preconditions)
before updating. To change the default after an update, follow the
[recreation procedure][change-default].

[change-default]: ../../operations/server-update-and-rollback.md#change-the-default

The application setting `:serve_dashboard` defaults to `true` and has no
environment variable. Setting it to `false` disables both clients and the
kaoiro-client.web file check. The root, shortcuts and client files return
404. Channels, APIs and device approval stay
available ([ADR-0007](../../adr/0007-client-separation-reference-dashboard.md)).

| Resource | Cache-Control |
|---|---|
| `/assets/*`, `/web/assets/*` | `public, max-age=31536000, immutable` |
| `/index.html`, `/notification-worker/*`, `/web/index.html`, `/web/icon.svg`, `/web/manifest.webmanifest`, `/web/icons/*`, `/web/notifications.js` | `no-cache` |
| `/icons/*`, `/manifest.webmanifest` | `public` with ETag revalidation (Plug default) |
| `/device` | `no-store`, independent of the dashboard |
| `/device-ui/assets/*` | `public` with ETag revalidation, independent of the dashboard |
| `/favicon.ico`, `/robots.txt` | `public` with ETag revalidation, always served |

Both immutable asset directories are reserved for content-hashed output.
The `no-cache` entries retain that policy even with `?vsn=`. For dashboard
icons, manifest, device assets, favicon and robots, a leading
`?vsn=` uses `public, max-age=31536000, immutable` without an ETag.
Validators use Plug's existing file size and modification time; `no-cache`
requires revalidation and permits a 304 when the validator is unchanged.

## Device authorization grant

The device authorization grant ([ADR-0070](../../adr/0070-device-authorization-grant.md),
contract in [device authorization grant](../protocol/device-authorization.md))
has no env that enables it. `GET /session/auth-methods` reports `device: true`, and
`POST /oauth/device` / `POST /oauth/token` answer, only when all of these hold:

| condition | when it fails |
|---|---|
| The request reached the server over https: a TLS-terminating proxy that **overwrites** `x-forwarded-proto` (the same assumption `force_ssl` and the cookie's Secure flag already make), with the normal build | A `KAOIRO_PLAIN_HTTP=true` build, and plain http straight to an excluded host (`localhost`, `127.0.0.1`), are refused with 503 |
| A single backend: one server process holds the pending codes in memory | A non-empty `DNS_CLUSTER_QUERY` disables the flow at boot (warning in the log); a node connected later makes it unavailable. Two backends that do not know of each other behind one proxy cannot be detected: do not deploy that way |
| At least one OAuth provider is configured | Without one there is nobody to approve |

**Upgrade with the dashboard disabled.** With a configured OAuth provider
and the other conditions above, upgrading enables device login even with
`:serve_dashboard` set to `false`. To keep it closed, block both
`/oauth/device` and `/oauth/token` at the reverse proxy.
To serve it, forward `/device`, `/device-ui/assets/`, `/auth/` and
`/session` (including its subpaths) unchanged to the same server.
In development, `/device` returns 503 until `mix device_ui.build` has
built the page, even if `auth-methods` reports the grant as available.

Pending codes are not persisted; a restart drops them and the devices start
over. Issued device access tokens survive a restart, since they are encrypted
with `SECRET_KEY_BASE`; rotating it invalidates them together with every
session cookie. To refuse only the tokens, set
`KAOIRO_REVOKE_DEVICE_TOKENS_UP_TO`. Serving the flow from several backends would
need a shared store for pending codes and is not supported.

The dev and test configs set `:device_auth_allow_insecure_transport` so the
flow works over plain http locally; `runtime.exs` never reads it, so a release
cannot enable it.

## See Also

- [Multi-host deployment architecture](../../architecture/deployment.md).
- [Server install runbook](../../operations/server-install.md).
- [Network and login runbook](../../operations/network-and-login.md).

`KAOIRO_DELIVERY_POLICIES_PATH=/var/lib/kaoiro/delivery_policies.dets` is required
for the per-agent delivery policy store. Its canonical registry entry feeds
runtime configuration, the sample env and deployment backup checks. The file
holds deletable policy rows and permanent revision allocators; agent deletion
revokes first and removes the row while retaining its allocator. Directory and
file modes are 700/600. A corrupt or unavailable file stays intact and yields
unknown policy rather than a fresh on row. Restart after correcting the fault
reopens it and purges revoked rows without removing their counters.

Both matching and explicitly accepted new-store env checks require the
[placement gate](../../operations/server-update-and-rollback.md#delivery-policy-store-placement)
before maintenance: the actual constructor's effective path must lie on the
writable named state volume backed up for this transaction, with no deeper
mount or symlink. Image VOLUME at or below the state target is refused even
with an explicit compose override.

## Work capacity

Work has no per-director or per-assignee limit. The store-wide record cap
(`work_max_records`, 4,096 records including terminal work retained for 30
days) and the receipt caps are compiled values in `config/config.exs`.
The link cap is 32 links per work, compiled in `KaoiroServer.WorkReducer`.
No environment variable changes them.

`KAOIRO_WORK_NOMINATED_PER_PRINCIPAL` and `KAOIRO_WORK_ACTIVE_PER_ASSIGNEE` are
no longer read. If they remain in the deployment's `.env`, startup succeeds and
the values are ignored. A `{:settings, :work_capacity}` row left in the
WorkStore DETS file by an older release is ignored and kept in place.
