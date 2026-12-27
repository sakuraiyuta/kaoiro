---
title: Persona delivery
description: The persona asset HTTP API and the WS-handshake personality-prompt push, including the wire's reject/fail-closed guarantees.
status: accepted
last_updated: 2026-12-27
related: [protocol, personas]
---

# Persona delivery

## Persona asset distribution

HTTP API resolving `persona.sprite_set` to images. [ADR-0008](../../adr/0008-persona-asset-distribution.md)
initially covered sprites only; [ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md)
expanded it on 2026-07-05 to persona-pack zip distribution, a server aggregate SoT, and
auto-watch. It is independent of Channels and not gated by `:serve_dashboard`; the HTTP API requires a live session cookie or a device access token in `Authorization: Bearer` ([device authorization grant](device-authorization.md)).
Asset layout and format are defined by [personas](../../specs/personas.md); the pack schema is
[persona-pack-format](../personas/pack-format.md).

- `GET /api/personas` — manifest JSON:

```json
{
  "version": "<16hex>",
  "personas": {
    "<sprite_set>": {
      "name": "<display name>",
      "pack_version": "<semver>",
      "description": "<optional 1-line>",
      "states": {
        "<state>": {
          "url": "/personas/<sprite_set>/<state>.png?v=<12hex>&auth=1",
          "hash": "sha256:<64hex>"
        }
      }
    }
  }
}
```

- `version` is the aggregate version derived from asset contents; clients refetch sprite URLs
  only when it changes (incremental sync).
- `name` / `pack_version` / `description` come from the persona pack `manifest.json`
  ([persona-pack-format](../personas/pack-format.md)). `personality.md` is not exposed by this API;
  it is pushed only during the WS wrapper handshake (see "Personality prompt delivery").
- The manifest and every error response, including HEAD, use
  `Cache-Control: private, no-store`. A successful image response uses
  `Cache-Control: private, max-age=31536000, immutable` only when its `v`
  query equals the version (`PersonaAssets.version_param/1`, the first 12 hex
  characters of the SHA-256) of the bytes being sent. Every other successful
  image response (no `v`, another file's or an older `v`, a non-string `v`)
  uses `private, no-store`. The comparison uses the bytes sent, not the
  snapshot's stored hash, so a file that no longer matches its published hash
  is never pinned: a slot whose file is missing, not a regular file, or whose
  modes cannot be normalised is re-extracted in place by the next rebuild, and
  a file whose content alone was changed is not re-extracted and differs from
  the published hash until the next publication. No `ETag` or
  `Last-Modified` is sent, so conditional requests receive the full response.
  With [trusted web origins](../security/authentication-authorization.md#trusted-web-origins)
  configured, persona responses also carry `Vary: Origin, Authorization`.
  Both bare and versioned image requests revalidate the credential (cookie or
  bearer) and role before any asset lookup. Anonymous, invalid, and revoked
  credentials receive 401, even for nonexistent packs.
- Cached images are outside revocation. A user who later loses access
  (credential revoked, logged out, agent stopped, pack hidden, or role
  lowered, for example from operator to viewer) can still display images
  their browser already cached, and anyone using the same browser profile can
  display them through the cached URL, without contacting the server. A
  bearer client that keeps an HTTP cache can do the same after its token is
  revoked or replaced. The server cannot erase or expire those entries. Every
  request that reaches the server is still authenticated and scoped; a client
  without a cache entry receives 401 or 404. Shared caches never store these
  responses (`private`). The operator accepted this exposure on 2026-11-14
  ([issue 1105](https://github.com/sakuraiyuta/kaoiro/issues/1105)). After a
  pack update, a client that cached an old URL keeps showing the old image
  under it until it uses the new manifest URL.
- Operator/admin receive all accepted packs. Viewers receive only packs used by the
  logical running-agent list: one `AgentStates` snapshot, projected through the
  same viewer envelope allowlist as the channel, excluding `disconnected`.
  Waiting, error and done agents qualify; directory-only records do not.
  The list is evaluated before transport frame truncation, independently of
  browser viewport, focus, or whether a particular tab has received an update.
- A viewer reference must match the canonical `(persona.id, sprite_set)` in one
  asset snapshot. The set must have exactly one distinct accepted pack ID in
  that snapshot's **complete** catalog. An inactive colliding pack still makes
  it ambiguous. Ambiguous and unused sets are omitted from the manifest and
  every direct image request returns the same generic 404 as a missing file.
  This applies to HEAD, conditional requests and old URL forms too. Colliding imports are resolved before publication, retaining one complete pack.
- HTTP `version` is 16 lowercase hex characters derived from only the returned
  entries and a fixed delivery-policy marker. Hidden pack edits do not affect
  it while the visible result remains unchanged. The nonsecret `auth=1` URL
  marker keeps these URLs apart from ones previously served with public
  immutable caching; it is not an authorization token and does not take part
  in the cache decision. Browsers may keep entries under `&auth=1` URLs for up
  to a year, so a policy that must stop reusing them has to change the marker,
  which also changes `version`.
- Each request captures one asset generation, then the viewer state snapshot.
  Removal before that state read denies access; already authorized transfers
  may finish. Separate manifest/image requests can therefore disagree during
  changes. Unavailable state authority returns generic no-store 503. A selected
  file disappearing returns 404 without retrying against a newer generation.
- Dashboard fetches begin after cookie authentication, channel join and its
  first snapshot. Rejoins and changes to distinct eligible `(id, sprite_set)`
  membership invalidate old requests and refresh once per update turn. Ordinary
  state transitions and duplicate references do not refetch the manifest.
  Only the latest response may apply; current 401 returns to login, while
  other failures keep the grid usable with CSS faces. Images also fall back to
  CSS on load errors and retry when their URL changes or a later session
  reapplies it. Retry triggers are a new join, membership change or reload;
  pack-only rebuilds do not push a dashboard refresh.
- Only indexed files from accepted packs can be served; unknown paths return 404
  after authentication. Excluded packs do not contribute files.
- A missing sprite falls back to the `idle` image. `disconnected` has no image (MUST NOT in
  personas.md) and is shown as grayscale idle. Missing manifests or unlisted sprite sets fall
  back to sprite-less rendering (CSS face in the reference implementation).
- **Auto-watch**: the server watches the intake directory with Elixir `FileSystem`, detects zip
  additions/updates/deletions, and rebuilds the manifest ([ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md) F6).
  If the launch list still does not update, restart the server and reload the dashboard;
  restarting discards in-memory inter-agent conversations.

Operator-only `hosts` pushes follow runtime persona rebuilds and include `ingest_warnings` alongside `hosts`; absence means diagnostics are unknown on older servers. At most one bounded warning is shown; an ellipsis indicates omitted text or additional warnings. Diagnostics are independent of the sprite manifest version.

## Personality prompt delivery (ADR-0029)

Under [ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md), the personality
prompt is pushed from the server aggregate SoT (`personality.md` in the persona pack) to the
wrapper during the WS handshake.

- **Reject unknown persona.id at wrapper join**: when accepting `wrapper:<agent_id>`, the server
  checks the persona ID from the agent-token mapping against the manifest. IDs absent from the
  manifest are refused (enforcing no stray personas,
  [ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md)
  F3).
- **after_join push**: server pushes the following message to the wrapper:

  | Direction | Type | Payload | Notes |
  |---|---|---|---|
  | server → wrapper | `persona_prompt` | `{ prompt }` | Sent once after wrapper join. `prompt` is persona-pack `personality.md` plus the server-joined common footer ([ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md) F5). The wrapper injects it unchanged ([Personality-prompt injection by engine](../engines/personality-injection.md)); no hot-swap push occurs during the session (F9). |

- **Fail-closed when server is unreachable**: the wrapper cannot complete spawn until it
  receives `persona_prompt`, including dev/local operation where a minimal server runs in
  [ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md)
  F10).

## Prompt delivery (WS handshake)

In the **handshake message** immediately after the wrapper connects to the
server, the server pushes to the wrapper a prompt string combining “personality
description + common footer.” See “Personality prompt delivery” above for the
detailed message format.

- The server rejects a wrapper connection claiming an unknown `persona.id`
  (enforcement of “no unregistered personas,”
  [ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md)).
- If the server is unreachable, the wrapper spawn itself fails (fail closed).
  There is no local fallback.

## Data model

Wrapper configuration has no personality-related field. Only `persona.id` /
`persona.name` / `persona.sprite_set` (canonical values from the pack,
unchangeable during a session) remain in startup configuration
([setup-wizards](../configuration/setup-wizards.md)). Separately, the independent top-level
`display_name` field holds a **display name that may change during operation**
(issue #209 D19/D20 — `Principal.display_name`,
[ADR-0050](../../adr/0050-principal-model-and-graded-access-control.md) D1). On
spawn, the server initializes it with an operator-specified custom name or, if
unspecified, a copy of `persona.name`.

The personality-prompt body resides in `personality.md` in the server-side
persona pack ([persona-pack-format](../personas/pack-format.md)). Authors edit it
inside the persona-pack ZIP.

## Constraints

- MUST: Do not put a personality string in wrapper→server Envelopes
  ([threat-model](../../architecture/security-threat-model.md)).
- MUST: The server rejects a wrapper connection claiming an unknown `persona.id`.
- MUST: Wrapper spawn fails when the server is unreachable (fail closed).
- MUST NOT: Implement a fallback that loads local md on the wrapper side.
- MUST NOT: Cache a prompt on the wrapper side (prevents SoT violation).

## Open Questions

- [persona-behavioral-prompt](../../open-questions/persona-behavioral-prompt.md) —
  injection of task posture (future work)
- [persona-voice-distinctiveness](../../open-questions/persona-voice-distinctiveness.md)
  — trigger for rigorous distinguishability
- [persona-language-dispatch](../../open-questions/persona-language-dispatch.md) —
  multilingual dispatch. Since the former model's `persona.language` field was
  removed, reconsider including whether to add a `language` equivalent to the
  pack's manifest.json
- [persona-personality-vs-dialogue](../../open-questions/persona-personality-vs-dialogue.md)
  — reconsideration when speech-balloon UI is introduced

## See Also

- Related specs: [personas](../../specs/personas.md),
  [persona-pack-format](../personas/pack-format.md),
  [threat-model](../../architecture/security-threat-model.md)
- ADRs: [ADR-0003](../../adr/0003-persona-identity-persistence.md) (persona
  identity), [ADR-0006](../../adr/0006-doc-language-i18n.md) (language policy),
  [ADR-0029](../../adr/0029-persona-server-sot-and-pack-distribution.md)
  (application model for this specification; supersedes former ADR-0026),
  [ADR-0045](../../adr/0045-footer-file-externalization.md) (common-footer
  externalization; implemented; partially revises ADR-0029 F5/D5),
  [ADR-0044](../../adr/0044-coordination-injection-hitl.md) (adding
  collaborative-behavior guidance to footer, F1)
- Plan: [phase-10-persona-server-sot](../../plans/phase-10-persona-server-sot.md)

## Related protocol topics

See [Protocol documentation](../../README.md#protocol-documentation) for the
full topic index.

- [Personality-prompt injection by engine](../engines/personality-injection.md).
- [Personality configuration](../configuration/personality.md).
- [Personality-prompt injection (design)](../../architecture/personality-injection.md).
