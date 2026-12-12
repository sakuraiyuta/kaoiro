---
title: Read the Codex launch catalog from app-server model/list
status: accepted
date: 2026-12-12
related_adrs: [35, 37, 39]
---

# ADR-0083 — Read the Codex launch catalog from app-server `model/list`

## Status

Accepted for [issue #1560](https://github.com/sakuraiyuta/kaoiro/issues/1560).
On 2026-12-12 the operator chose to fetch the list automatically, following
the Claude Code pattern (option A). The design passed two design-review
rounds. This ADR replaces [ADR-0035](0035-codex-model-catalog-and-mid-session-switch.md)
F1's plan-declared catalog for ChatGPT auth when a live list is available,
and extends [ADR-0039](0039-engine-catalog-live-probe.md) to Codex.

## Context

The Codex catalog was a curated snapshot (`wrapper/codex/src/catalog.ts`). A
new upstream model stayed invisible until a kaoiro release updated it.
ADR-0035 assumed that Codex had no enumeration API. The app-server now answers
`model/list` for the signed-in account.

Measurements of CLI 0.177.3, taken with read-only calls and no model turns,
are in [the catalog evidence](../evidence/codex/model-catalog.md#app-server-modellist-measurements-2026-12-12):

- `model/list` never reports a failure. When the client is signed out,
  offline, or holds a token that cannot be refreshed, it answers with the
  catalog bundled in the binary.
- Every live row had a non-null `availableAccessPrograms`. Every bundled row
  had `null`.
- Offline, with a stale cache, each call takes about 5 s, and one process did
  not exit within 5 s of stdin EOF.
- A probe on a home shared with an idle app-server left `auth.json`
  byte-identical, and it left no lock or process behind.

## Decision

1. **Probe.** The runner spawns the bundled `codex app-server` on its
   `CODEX_HOME`, the home every Codex wrapper on the host shares. It sends
   only `initialize` and `model/list {includeHidden: true, limit: 100}`, and
   follows `nextCursor` for at most 10 pages. A single 20 s wall clock,
   measured from spawn, covers the whole probe, including the exit wait. The
   RPC phase has 15 s; stdin is then closed, and the process group is sent
   SIGKILL after 2 s.
2. **Live or bundled.** A list is live only when every row carries a non-null
   `availableAccessPrograms`. A list of well-formed rows in which any row
   lacks it fails as `upstream_unavailable`, a new `EngineCatalogFailReason`.
   An empty list, a malformed row, or a list with no visible row fails as
   `invalid_output`. This rests on an observation of the pinned CLI, not on
   an upstream contract. The native checks in issue #1560
   are therefore repeated on every Codex CLI pin change.
3. **Projection.**
   - Hidden rows are left out, as in Codex's own picker.
   - Efforts outside kaoiro's representable set (for example `persistent`)
     are withheld, and so is a default that names a withheld effort.
   - An empty or blank description is left out of the row, because the
     wrapper config parser refuses one.
   - A list the wrapper config parser would still refuse is rejected at the
     probe as `invalid_output`. This covers the row bound, field length and
     duplicates.
4. **Resolution.** `resolveCodexCatalog` takes the live list as `liveModels`.
   Under ChatGPT auth, the live list replaces the plan catalog, and
   `chatgpt_plan` does not filter it. API-key and unknown auth keep today's
   catalog, and the runner spawns no probe for them. Under unknown auth,
   today's catalog is empty apart from `codex.extra_models`. `codex.extra_models` and
   the client-version filter apply as before.
5. **One input for both paths.** The runner caches the live list for an hour,
   in memory, in the same cache class as Claude. It passes the list to
   `buildRegister` for the launch dialog, and to every Codex spawn as
   `WrapperConfig.codex_engine_catalog`. The wrapper resolves it with the
   same function when it starts and keeps that catalog for its lifetime, so
   a new spawn matches the launch dialog at that moment; a refresh after a
   wrapper started does not change that wrapper's catalog. A failed refresh
   keeps the last live list; with none, the curated plan catalog stays.
6. **Dashboard.** The launch dialog refreshes Codex as it refreshes Claude,
   automatically on host or engine change and with the manual button.

## Consequences

- A new upstream model reaches the launch dialog without a kaoiro release, as
  long as the bundled CLI accepts it. The list is still filtered by the
  client version, so it does not replace a CLI upgrade.
- `gpt-5.6-sol` and `gpt-5.6-terra`, which upstream now hides, leave the list
  while a live list is in use. `codex.extra_models` brings a model back.
- A listed model is not proof of entitlement. The switch-error rollback of
  ADR-0035 F3 stays.
- Not measured: API-key auth, other plans, a naturally expired session,
  Codex's own cache TTL, and contention during an actual token refresh on the
  shared home.

## Alternatives

| Option | Reason it was not taken |
|---|---|
| `codex debug models` | It also falls back to the bundled list silently, and a `debug` command has no stability promise. |
| Reading `$CODEX_HOME/models_cache.json` | Undocumented internal format. |
| Asking a running Codex wrapper | No list exists before the first Codex agent, which is when the launch dialog needs one. |
| Gating on `account/read` | It takes 15 s offline and says nothing about the list. |
| A copied home for the probe | If refresh tokens rotate (not verified), a refresh in the copy would invalidate the original home's token. |
