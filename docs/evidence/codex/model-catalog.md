---
title: Codex model catalog evidence
status: accepted
last_updated: 2026-12-12
---
<!-- markdownlint-disable MD033 -->

# Codex model catalog evidence

This page preserves the dated record from the pre-migration specification.
The stated versions, dates, observations, and limits have not been re-measured
by the documentation move.

## Purpose

[ADR-0032](../../adr/0032-codex-adapter.md) F4bc chose an empty catalog for the
Codex adapter's `supportedModels()` and delegated model selection to the
account default. The **current Codex-ecosystem information supporting that
decision** (model availability by plan / authentication-mode asymmetry / change
paths / whether SDK enumeration is possible) does not fit in the ADR itself, so
it is separated into this specification.

**phase-16 update (2026-07-13)**: The decision in
[ADR-0035](../../adr/0035-codex-model-catalog-and-mid-session-switch.md) restored
the catalog. Even under ChatGPT-account authentication, the **operator declares
`codex.chatgpt_plan` in `runner.config.json`** to statically resolve the
entitled-model set. It presents the Astra / Sol6 / Luna6 / Sol / Terra / Luna
catalog in LaunchDialog for Plus and above, and accepts mid-session switching (details:
[ADR-0035](../../adr/0035-codex-model-catalog-and-mid-session-switch.md) and
[phase-16](../../plans/phase-16-codex-model-switch.md)). This specification
remains a primary-information reference for why it depends on an operator
declaration rather than wait for an enumeration API.

**Status: accepted** — based on verbatim quotations from primary information
(official OpenAI documentation / Help Center / running `codex doctor`). However,
the entitled-model set has changed in OpenAI operations (for example,
`gpt-5.5` temporarily returned 404 then recovered as of 2026-07;
[openai/codex#26892](https://github.com/openai/codex/issues/26892), and
`gpt-6-astra` was added 2026-09 per a re-fetch of
`codex-rs/models-manager/models.json`; issue #292), so this specification's
table is a snapshot as of 2026-09-23 for the Sol6/Luna6 rows and the refreshed
description strings, 2026-09-05 for the rest of the Astra row, and 2026-07-11
for everything else. `gpt-6-sol` and `gpt-6-luna` were added 2026-09-23 per
another re-fetch of the same upstream file (issue #399); that re-fetch also
showed `gpt-5.6-sol`/`gpt-5.6-terra`/`gpt-5.6-luna`/`gpt-5.5`/`gpt-6-astra`'s
own descriptions had drifted from the earlier snapshot (upstream now describes
them as superseded by the GPT-6 generation), which `wrapper/codex/src/catalog.ts`
was updated to match.

## Plan × available model (2026-07-11, Astra column added 2026-09-05, Sol6/Luna6 columns added 2026-09-23)

| Plan | Monthly price | Codex-available models | Codex default | Notes |
|---|---|---|---|---|
| Free | $0 | `gpt-5.6-terra` only | Terra | Sol / Luna / Astra / Sol6 / Luna6 cannot be selected |
| Go | $8 | `gpt-5.6-terra` only | Terra | Tier introduced in 2026-04 |
| Plus | $20 | Sol / Terra / Luna / Astra / Sol6 / Luna6 (effort selectable) | **5.6-Sol + medium** | Switchable in CLI/Desktop |
| Pro | $100 or $200 | Sol / Terra / Luna / Astra / Sol6 / Luna6 + `gpt-5.3-codex-spark` | **5.6-Sol + medium** | The $200 version has a 20× five-hour window |
| Business | $25/user | Sol / Terra / Luna / Astra / Sol6 / Luna6 | **5.6-Sol + medium** | Replaced former Team ($30) in 2026-04 |
| Enterprise | custom | Sol / Terra / Luna / Astra / Sol6 / Luna6 (+ individual negotiation) | **5.6-Sol + medium** | Admin can change the default |
| API-key | Usage based | Sol / Terra / Luna / Astra / Sol6 / Luna6 / 5.5 / 5.4 / 5.4-mini + some deprecated models | **Explicit selection required** | No 400/404 restriction |

`gpt-6-sol` and `gpt-6-luna` (like Astra) list free/go among upstream
`models.json`'s `available_in_plans`, but that combination is unverified
against the live Free/Go experience -- kaoiro's own catalog only advertises
them for Plus and above, same as Sol/Terra/Luna/Astra's existing tiering
(issue #399).

The distinction from kaoiro's advertised catalog and its version filter are in
[the model catalog reference](../../reference/engines/codex-model-catalog.md#advertised-catalog).

**Model slugs** (identifiers used by `--model` / `~/.codex/config.toml` /
`-c model=`):
`gpt-5.6-sol` / `gpt-5.6-terra` / `gpt-5.6-luna` / `gpt-6-astra` / `gpt-6-sol` /
`gpt-6-luna` / `gpt-5.5` / `gpt-5.4` / `gpt-5.4-mini` / `gpt-5.3-codex-spark`.

**Reference API pricing** (per 1M tokens): Sol $5 input / $30 output,
Terra $2.50 / $15, Luna $1 / $6, Astra $10 / $50
([official pricing page](https://developers.openai.com/api/docs/models/gpt-6-astra),
2026-09-05), Sol6 $2 / $10
([official pricing page](https://developers.openai.com/api/docs/models/gpt-6-sol),
2026-09-23), Luna6 $0.1 / $0.5
([official pricing page](https://developers.openai.com/api/docs/models/gpt-6-luna),
2026-09-23).

## Asymmetry between the two authentication modes (F4bc background)

### ChatGPT-account authentication

When a model slug not entitled by the plan is explicitly specified with
`--model`:

- **HTTP 400** `{"detail":"The 'gpt-X.Y' model is not supported when using
  Codex with a ChatGPT account."}`
- Or **HTTP 404** `Model not found gpt-X.Y`

Examples of rejected slugs observed in GitHub issues (as of 2026):
`gpt-5-codex` / `gpt-5.1-codex` / `gpt-5.2-codex` / `*-codex-mini` /
`codex-mini-latest`. `gpt-5` / `gpt-5.5` were also rejected temporarily in the
past.

**No enumeration API exists**: There is currently no SDK/CLI path to
programmatically obtain the set of slugs accepted by this account.
`~/.codex/auth.json` only retains tokens and returns no entitlement.
`codex doctor` (below) also returns neither the plan tier nor entitled models.
This asymmetry and inability to enumerate are **the direct basis for
ADR-0032 F4bc abandoning a curated static list for an empty catalog**.

### API-key authentication

There is no entitlement check. Many of the rejected slugs above also work.
Some deprecated versions remain. The 400/404 risk is limited even with a
curated static list.

## Information granularity of `codex doctor`

Of the 18 checks returned by `codex doctor --json` (0.144.1), the auth /
config-related checks report the following:

| Field | Path | Purpose |
|---|---|---|
| `auth.credentials.details["stored auth mode"]` | `~/.codex/auth.json` | Historical note (0.144.1): upstream emits `"api_key"` (with underscore), not `"apikey"`; runner `codex doctor` detection was removed in issue #1214 |
| `auth.credentials.details["stored API key"]` | Same as above | Whether an API key is also used |
| `auth.credentials.details["stored ChatGPT tokens"]` | Same as above | ChatGPT token storage status |
| `config.load.details["model"]` | `~/.codex/config.toml` | Explicitly selected value or `<default>` |
| `config.load.details["model provider"]` | Same as above | Usually `openai` |
| `config.load.details["enabled feature flags"]` | Same as above | List of enabled feature flags |

**Caution about the actual JSON shape** (found by phase-16's A-2 blocker):
0.144.1 doctor `--json` returns `checks` as a “flat element-key dictionary,”
whose element keys are literal dotted strings such as `"auth.credentials"`.
Thus access through
`report.checks["auth.credentials"].details["stored auth mode"]` is correct;
traversing it as the nested path `report.checks.auth.credentials.details[...]`
always produces undefined. Test fixtures must also match this actual shape
(a Potemkin fixture cannot detect real-data breakage; see the implementation in
[runner/src/codex-auth.ts](../../../runner/src/codex-auth.ts)).

**Information not returned** (the main reason F4bc's decision remains):

- The **plan tier** of Master (this account) (Plus / Pro / Business / etc.)
- The **account-default model name** (one of Astra / Sol6 / Luna6 / Sol / Terra / Luna)
- The **entitled-model set** (the slugs that do not return 400/404 for this account)

Runner-side `codex doctor` detection was later removed in issue #1214 (see the
2026-11-20 measurement section below); kaoiro now relies on explicit
`codex.auth_mode` and `codex.chatgpt_plan` in `runner.config.json`.

## Primary-information references

- Official OpenAI:
  [Codex Pricing](https://chatgpt.com/codex/pricing/) /
  [ChatGPT Learn — Models](https://learn.chatgpt.com/docs/models) /
  [Config basics](https://learn.chatgpt.com/docs/config-file/config-basic) /
  [Codex Settings (OpenAI Academy)](https://openai.com/academy/codex-settings/) /
  [Codex changelog](https://developers.openai.com/codex/changelog)
- OpenAI Help Center:
  [Using Codex with your ChatGPT plan (article 11369540)](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan) /
  [GPT-5.6 in ChatGPT (article 20001325)](https://help.openai.com/en/articles/20001325-a-preview-of-gpt-56-sol-terra-and-luna)
- Live observations (400/404 behavior):
  [openai/codex#14266 (gpt-5.4 rejection period)](https://github.com/openai/codex/issues/14266) /
  [#19654 (gpt-5.5 unsupported)](https://github.com/openai/codex/issues/19654) /
  [#26892 (gpt-5.5 404 while gpt-5.4 works)](https://github.com/openai/codex/issues/26892)
- Local verification: `codex doctor --json --no-color` (Codex CLI 0.144.1,
  run 2026-07-11)

## Codex catalog snapshot (2026-10-01)

The source is
[`codex-rs/models-manager/models.json`](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json).
The issue's 2026-09-30 03:54:09 UTC retrieval and an independent re-fetch at
2026-10-01 00:08:06 UTC had the same SHA-256:
`fd219bd9f061278275f528939f82f54d2eb97df4b25c23b022adbe48813d920b`.
This preserves the earlier dated table above; it does not rewrite that
historical snapshot.

| Slug | Priority | Minimum CLI | Default effort | Default service tier | Upstream description |
|---|---:|---:|---|---|---|
| `gpt-6.1-sol` | 1 | 0.153.0 | low | none | Latest workhorse model for coding and everyday work. |
| `gpt-6-astra` | 2 | 0.153.0 | low | none | Frontier intelligence for the most demanding work. |
| `gpt-6-sol` | 3 | 0.155.0 | medium | priority | Previous generation workhorse model. |
| `gpt-6-luna` | 4 | 0.155.0 | medium | priority | Fast and affordable model for easier tasks. |
| `gpt-5.6-sol` | 5 | 0.144.0 | low | none | Older generation workhorse model. |
| `gpt-5.6-terra` | 8 | 0.144.0 | medium | none | Older balanced model for straightforward work. |
| `gpt-5.6-luna` | 9 | 0.144.0 | medium | none | Older fast and efficient model. |

All seven rows support the reasoning levels `low`, `medium`, `high`,
`xhigh`, and `max`; `ultra` is supported except by `gpt-6-luna` and
`gpt-5.6-luna`.

The source's `available_in_plans` values include Free and Go for the GPT-6
rows, including Sol 6.1. Those upstream declarations do not establish actual
account entitlement. For `promax`, the source lists `gpt-6.1-sol`,
`gpt-6-astra`, and the GPT-5.6 rows, but omits `gpt-6-sol` and `gpt-6-luna`.
kaoiro currently applies one catalog to every paid plan ID, so this source
metadata difference does not alter the advertised catalog. kaoiro advertises
the GPT-6 models only for Plus and above and advertises only Terra for Free/Go.
The source contains `prolite` and `promax` IDs but does not establish that the
marketed “Pro 500” plan maps to `promax`; that correspondence remains unknown.

The existing API-key `gpt-5.4-mini` catalog row was retained. This change
confirms row inclusion only; it did not synchronize that model's metadata.

The scratch home was confirmed logged in through Codex CLI 0.156.1. Two real
`gpt-6-sol` exec-backend turn requests each timed out after 120 seconds without
a result or rollout. No service tier was observed. Server acceptance, the
unknown-slug 400/404 response, switch rollback, the next-turn model, and
service-tier measurements for either model on either backend remain unverified;
the live portion of the issue remains open. No production Codex home or live
peer model was used for these attempts.

Probe record (2026-10-01, Asia/Tokyo): a temporary `runCodexCli` loopback
harness was used and removed afterward. No raw log was retained; this section
is the report-based record of the attempts.

## Migration links

- [Catalog contract](../../reference/engines/codex-model-catalog.md)
- [Model-change procedures](../../operations/codex-model-settings.md)

## Recorded live probe (2026-10-01)

This section records the follow-up probe using the scratch home
`~/.local/share/kaoiro-scratch/codex-461`. The older report above
remains the history of the earlier unrecorded timeouts. The follow-up used the
Codex CLI 0.156.1 binary whose SHA-256 is
`0b2e9301d6100dddda3b9d5c80ebaeaa3a2f1962388f2f36f6b96a9f08b1f33f`.
Every model call below used that binary and the scratch home for both `HOME`
and `CODEX_HOME`; the guarded launcher rejected mismatched homes and binaries.
The probe harness unset `OPENAI_API_KEY`, `CODEX_API_KEY`, `OPENAI_BASE_URL`,
and `OPENAI_ORG_ID`. No authentication file contents were read or recorded.
Logs listed below contain sanitized startup/backend metadata and no credentials.

### Observations

Times are UTC. Rollout paths are relative to the scratch `CODEX_HOME`.
The app-server backend kept one child process alive across its four turns; that
process exited 0 after the sequence with 0 stderr bytes.

| Backend / model | Observed result | Rollout |
|---|---|---|
| Direct CLI exec / `gpt-6-sol` | Invocation submitted at 02:39:16.844; first event `thread.started` at 02:39:17.841 and `turn.started` at 02:39:17.918. Process exit 0, no signal, no timeout; stderr was `Reading additional input from stdin...` (39 bytes). No `service_tier` field appeared in the JSON events or rollout. | `sessions/2026/10/01/rollout-2026-10-01T11-39-17-01a0f554-9b39-7600-bb8f-cf93df5314db.jsonl` |
| `runCodexCli` exec / `gpt-6-sol` | Instruction sent at 02:59:45.723; first event `thread.started` at 02:59:46.969 and `turn.started` at 02:59:47.043. Child exit 0; stderr was `Reading prompt from stdin...` (29 bytes). No `service_tier` field appeared in backend events or rollout. | `sessions/2026/10/01/rollout-2026-10-01T11-59-46-01a0f567-5b19-77d3-a0d6-f3ef02e10afc.jsonl` |
| `runCodexCli` exec / `gpt-6.1-sol` | The CLI emitted `thread.started` at 02:59:50.520 and `turn.started` at 02:59:50.541. The request then failed with HTTP 400: the model is not supported with a ChatGPT account. Child exit 1. `switch_error.rolled_back_to` was `gpt-6-sol`; the following turn used `gpt-6-sol` and completed with child exit 0. The unknown slug `gpt-9-nova` also returned HTTP 400, rolled back to `gpt-6-sol`, and the next turn remained on `gpt-6-sol`. No `service_tier` field appeared in backend events or rollout. | Same exec rollout as above |
| `runCodexCli` app-server / `gpt-6-sol` | `turn/start` was accepted at 03:02:55.102; `turn/started` arrived at 03:02:55.122 and the turn completed at 03:02:57.149. The shared app-server child exited 0 after the four-turn sequence with stderr 0 bytes. No `service_tier` field appeared in backend events or rollout. | `sessions/2026/10/01/rollout-2026-10-01T12-02-54-01a0f56a-380d-7791-8b3f-dca6234192bd.jsonl` |
| `runCodexCli` app-server / `gpt-6.1-sol` | `turn/start` was accepted at 03:02:57.841 and `turn/started` arrived at 03:02:57.861. The request then failed with HTTP 400: the model is not supported with a ChatGPT account. `switch_error.rolled_back_to` was `gpt-6-sol`. The following `gpt-6-sol` turn was accepted at 03:03:00.138, started at 03:03:00.142, and completed at 03:03:03.666. No `service_tier` field appeared in backend events or rollout. | Same app-server rollout as above |
| `runCodexCli` app-server / unknown slug `gpt-9-nova` | `turn/start` was accepted at 03:02:58.836 and `turn/started` arrived at 03:02:58.840. It failed with HTTP 400, rolled back to `gpt-6-sol`, and the next turn remained on `gpt-6-sol`. No `service_tier` field appeared in backend events or rollout. | Same app-server rollout as above |

The successful `gpt-6-sol` cells show that the earlier 120-second timeout did
not reproduce in the later direct CLI call or `runCodexCli` exec call. This does
not identify the cause of the earlier timeout. On this scratch ChatGPT-auth
account, `gpt-6.1-sol` was rejected by the upstream request on both backends
after the local turn had started; this observation does not establish that the
model is unavailable to other accounts. The backend accepted the app-server
`turn/start` request, but the model request itself failed. `service_tier` was
absent from the observed events and rollouts for all measured model cells, so
no tier comparison was possible. The live behavior remains account-dependent
and the issue remains open pending a suitable entitlement or upstream change.

The first exec harness variant changed child output streams to strings; on
failed turns this triggered a `Buffer.concat` type error in the observer's
error-collection path. The recorded raw backend events still contained the HTTP
400 and rollback, but error detail from that observer path is not treated as
independent evidence. The app-server run used a corrected observer that kept
stream chunks as buffers. An earlier local-harness attempt did not send the
required permission-sync event, timed out before launching a Codex model child,
and is retained in `attempt0-no-permission-sync/`; it is not counted as a
backend model result.

Turn accounting for the authorized 12-attempt budget: 12/12 counted
conservatively (two earlier 120-second attempts, one direct CLI call, one
pre-backend harness send, four exec-harness attempts, and four app-server
attempts). No authentication error occurred. No additional model call was made
after the budget was exhausted.

Boundary note: before these guarded probe runs, `codex login status` was
accidentally invoked once with the inherited production `CODEX_HOME`; it did
not invoke a model. The operator reported that a separate inspection found no
state migration (the migration count remained 55), no change to the
`auth.json` timestamp, and only temporary `tmp/arg0` entries. I did not inspect
the contents of `auth.json`. All model calls recorded in this section were
pinned to the scratch home.

### Recorded artifact hashes

SHA-256 values bind the redacted logs, their rollout records, and the pinned
probe executables used above. All paths are under
`~/.local/share/kaoiro-scratch/codex-461/probe-20261001/` unless
noted otherwise.

| Artifact | SHA-256 |
|---|---|
| `direct-exec-gpt-6-sol.summary.log` | `2fccd7bd904ed8a7f047ec9696d9c0812c7a1749543ff5c35c09573746cd6089` |
| `direct-exec-gpt-6-sol.events.jsonl` | `106d293fea48cf9d19c25e4103a05c369edd68c243976ead010e33d773b72c6b` |
| `direct-exec-gpt-6-sol.stderr.log` | `1aa26269eb1cc57f86b235a03cda53c004edb5b1e9fc99d4da4f00843293d721` |
| `harness-exec-20261001.summary.log` | `8eb5fa1293cd2352fa3f26348bfd9fb9188002a00684bbeaef427ddf7a87b97e` |
| `harness-exec-20261001.turns.jsonl` | `4af8ae70b133914b1390e9a4eec35cc3a1e6a0f5ddb07511e2f749dff3d7153a` |
| `harness-exec-20261001.backend-events.jsonl` | `874e3baf7b9eb4d0920219c9ee8c15cba3dfb434594c6d0eed4beaded42fdb2d` |
| `harness-exec-20261001.children.jsonl` | `01d0920450c5320d15490eebd0b0320ab9e98c0d5901cda8695cccbf9691be9b` |
| `harness-exec-20261001.wrapper-stderr.log` | `10a60aa4e650563715e1cabc978e113d218ec3d16dcd2a71c7de29f50d57239a` |
| `harness-exec-20261001.wrapper-stdout.log` | `8f5098d31a04a11c746b68c764f69aaa6eb70a5fcbd47efd68ca073389006f50` |
| `harness-exec-20261001.child-2.stderr.log` through `child-5.stderr.log` (each) | `3e75d28a6681c31400a3f0fcb564c7613fd42796fb83294e4d53fea86bcbd401` |
| `harness-app-server-20261001.summary.log` | `a1afff9cc2e437b1ece4e200377a18527d750b0b9f2263305c7019873b64af15` |
| `harness-app-server-20261001.turns.jsonl` | `30d88c03ea6ecd1861ef9426c9d235a66b87d86f4ac0ef0652a21e398c04c943` |
| `harness-app-server-20261001.backend-events.jsonl` | `4d89c5bcfebd17526f1aaee0fc70bf1d5ab33c524d9dddcf64e0fe27d3bd7ddc` |
| `harness-app-server-20261001.children.jsonl` | `a5af64bcfe4c1db5fca5f261ae61ec45a9b08ea93b06e929434520bf4016eff7` |
| `harness-app-server-20261001.wrapper-stderr.log` | `79c7e18f87d5de54c09a3c0362defb3ef892c646c3de61bf10c3848d29354a68` |
| `harness-app-server-20261001.wrapper-stdout.log` | `7d31cf6f607be6f34f4e075178c468e6cd2764ed44852e3a60885f94accf516a` |
| `attempt0-no-permission-sync/harness-exec-20261001.summary.log` | `9685bd5691b1001ed82d2d9f9fa6424694d99edfcc8651ec26f42181966dd665` |
| `attempt0-no-permission-sync/harness-exec-20261001.turns.jsonl` | `25c48d706d73f00cadbe2eac52dcb76e81e38e4b16758d20ccee3f888b7ebbc8` |
| `attempt0-no-permission-sync/harness-exec-20261001.backend-events.jsonl` | `751bf02bbcae3a0f7149368d239850ec2788a00739c763a9ef976a87930b9039` |
| `direct-exec-probe.mjs` | `f75a47c7eccd4f392930f9ac20a8115dc5be2063fc773de0bdd7ac3aaf8f3755` |
| `run-codex-cli-harness.mjs` | `5486ed6c6dc74b876437b5b4eb92d15ab303add1c9a38cacdc450bb1db50d862` |
| `guarded-codex` | `dbef4d5b21512376b20445b1ae9d0c997262ab5348b530178a3d9e6e75e29786` |
| Codex CLI 0.156.1 binary (worktree package path) | `0b2e9301d6100dddda3b9d5c80ebaeaa3a2f1962388f2f36f6b96a9f08b1f33f` |

The three rollout JSONL files above have SHA-256 values, in direct/exec/app-server
order: `b44b4479578887c0c497f370af7ecced64ea0374b1123c280606612e95bae871`,
`47fb63012ddda5bf699f30d69924dbb64fd3756828d17a91b6812029897c4838`, and
`6d65e0d77c9f421991029222c04a82b619ee8c599fadeb229c57c0626fe0d951`.

## Signed-in remote catalog (2026-10-27)

Source: signed-in ChatGPT `codex debug models`, retrieved at
2026-10-26 20:01:50.726 UTC (2026-10-27 JST), using npm Codex CLI 0.161.0.
The native SHA-256 was
`9a820c17865fa825d04db416818679a9d63bd72e50835c396f496e5684626c9c`.
The Terra row's selected public fields are preserved in
[`terra_remote_2026-10-27.json`](../../../wrapper/codex/test/fixtures/terra_remote_2026-10-27.json),
SHA-256 `ae1e4b44e7a4b6ee939c902bf1b82f49dcc233eec789cf4687353c8f7f7244f2`.
Tests compare ordered effort values and the default against this independent
capture rather than a constructed model row or an effort count.

| Slug | Remote priority | Remote default effort | Description |
|---|---:|---|---|
| `gpt-6.1-sol` | 1 | low | Latest workhorse model for coding and everyday work. |
| `gpt-6-astra` | 2 | medium | Frontier intelligence for the most demanding work. |
| `gpt-6.1-terra` | 3 | low | GPT-6.1 Terra Codex model. |
| `gpt-6-sol` | 4 | medium | Previous generation workhorse model. |
| `gpt-6-luna` | 5 | medium | Fast and affordable model for easier tasks. |
| `gpt-5.6-sol` | 6 | low | Older generation workhorse model. |
| `gpt-5.6-terra` | 8 | medium | Older balanced model for straightforward work. |
| `gpt-5.6-luna` | 9 | medium | Older fast and efficient model. |

Terra 6.1 has `visibility=list`, ordered supported efforts
`[low, medium, high, xhigh, max, ultra]`, and no upstream
`minimal_client_version`. It is absent from bundled `models.json` at the
0.161.0 and 0.164.0 tags. Only its new curated row uses this remote metadata;
existing rows retain their previous bundled source. Remote Astra now defaults
to `medium`, while its curated default remains `low`; synchronizing that
default is outside this catalog addition. The legacy Terra description is
unchanged in this capture.

kaoiro advertises Terra 6.1 to Plus-and-above and through the same shared list
to API-key authentication. Free/Go retain only Terra 5.6. Catalog inclusion
is not proof of actual entitlement for every account or plan.

### Pre-design native measurement

On baseline `5526a42a825bd2787a6cf511d1f61a06d2b6afd8`, Node 24.3.0 and the
0.161.0 native above, the measurement used `runCodexCli()` with its production
factories on both exec and app-server. The outer Phoenix peer was a local
loopback; RPC observers forwarded to the original implementation. Terra was
declared through the existing extra-model mechanism, without injecting its
default effort. Each backend completed this five-stage sequence in one session:

| Stage | Observed result |
|---|---|
| Luna baseline, effort unspecified | Nonce-matched assistant final |
| Select Terra, effort unspecified | Nonce-matched assistant final; native model Terra |
| Terra, explicit `medium` | Nonce-matched assistant final; native effort medium |
| Unknown slug | HTTP 400 / `model_not_found`; `switch_error.rolled_back_to` was Terra |
| Next turn without selecting a model again | Nonce-matched assistant final; same session, native Terra / medium |

The final exec run was 19:52:57.592–19:53:10.598 UTC on October 26;
app-server was 19:53:11.572–19:53:20.777 UTC. Each had four completed turns
and one intended failure. App-server resolved the unspecified Terra effort
through `config/read` (no configured effort), then the live `model/list`
Terra `defaultReasoningEffort=low`; `turn/start` and native `turn_context`
both recorded `low`. The live response also independently returned the same
ordered effort array. Exec did not expose its unspecified effort in the native
context, so that value is not claimed.

Authentication used an approved owner-only isolated copy of ChatGPT sign-in
state; config, sessions and databases were not copied. No auth-file update
was observed before, during or after the run. The isolated state was deleted
afterward. These observations support 0.161.0 as a kaoiro-verified floor for
both backends, independent of the separate pin update; they do not establish
an upstream minimum or incompatibility below 0.161.0.


## Signed-in remote catalog (2026-11-19)

A signed-in ChatGPT catalog retrieved with Codex CLI 0.170.0 included
`gpt-6.2-sol` and `gpt-6.2-astra`. The selected public fields are preserved in
[the fixture](../../../wrapper/codex/test/fixtures/models_62_remote_2026-11-19.json).
Both advertise low, medium, high, xhigh, max, and ultra effort with low as
the default. The remote did not declare a minimum client version or plan
entitlements. CLI 0.170.0 completed short turns for both; 0.164.0 rejected
both with `model_not_found`. Versions 0.165.0 through 0.169.x were not tested.
kaoiro keeps its existing Free/Go and API-key catalog policies; inclusion does
not establish entitlement for other accounts.

## Signed-in remote catalog (2026-12-12)

A signed-in ChatGPT catalog retrieved with Codex CLI 0.177.3 listed
`gpt-6.3-astra` first, with `visibility=list`. The selected public fields are
preserved in
[the fixture](../../../wrapper/codex/test/fixtures/models_63_remote_2026-12-12.json).
It advertises low, medium, high, xhigh, max, ultra and `persistent` effort,
with medium as the default, and declares no minimum client version or plan
entitlements. The same catalog changed the `gpt-6.2-astra` description to
"Previous generation model for complex coding and professional work."; kaoiro
keeps its existing row text. A one-word turn on `gpt-6.3-astra` completed on
0.177.3 and was rejected on 0.170.0 ("not supported when using Codex with a
ChatGPT account"). Versions 0.171.0 through 0.177.2 were not tested.

## App-server `model/list` measurements (2026-12-12)

These measurements are the basis for
[ADR-0083](../../adr/0083-codex-live-model-catalog.md) and
[issue #1560](https://github.com/sakuraiyuta/kaoiro/issues/1560). They used
Codex CLI 0.177.3 (native SHA-256
`09896056e5ecc23fa753f5bc300cdde6bf0226f5d09aa2fe9f3e7271bfc72d5e`) and
read-only app-server calls only: no thread, except where noted, and no turn.
The homes were:

- a throwaway home signed in to one paid ChatGPT account;
- fresh empty homes (signed out);
- copies whose access-token signature was garbled and whose refresh token was
  replaced by a junk value. This forced a failed refresh; it does not
  reproduce a naturally expired session.

Offline runs used a network namespace with no interfaces.

| Case | `model/list` result | Elapsed |
|---|---|---:|
| Signed in, online, fresh cache | 13 rows, live | 5 ms |
| Signed in, online, no cache | 13 rows, live | 359 ms |
| Signed in, offline, fresh cache | 13 rows, live (from cache) | 6–8 ms |
| Signed in, offline, stale cache | 15 rows, bundled, no error | 5008 ms |
| Signed in, offline, no cache | 15 rows, bundled, no error | 5004–5006 ms |
| Signed out, online or offline | 15 rows, bundled, no error | 2–3 ms |
| Token that cannot be refreshed | 15 rows, bundled, no error | 305 ms |

- **No failure is reported.** Every failure case returned the same bundled
  rows, which `codex debug models --bundled` also prints. The only trace was
  a stderr line, `failed to refresh available models`. `codex debug models`
  without `--bundled` behaves the same way.
- **Live and bundled rows differ in one field.** Every live row, including
  those served from the cache, had an `availableAccessPrograms` object, and
  every bundled row had `null`. The generated schema says only that `null`
  means "the catalog does not provide access-program metadata". This was
  observed on one account and is not an upstream contract.
- **Paging.** The cursor is an opaque decimal offset string. Without `limit`,
  or with `limit: 100`, the whole list came in one page. A malformed cursor
  returned JSON-RPC -32600.
- **Hidden rows.** Four of the 13 live rows are `hidden: true`, including
  `gpt-5.6-sol` and `gpt-5.6-terra`. Upstream now marks those two for upgrade.
- **Withheld effort.** `gpt-6.3-astra` lists `persistent` in both the live and
  the bundled rows.
- **`account/read`.**
  - Signed out: `{account: null}` in 2–4 ms.
  - Token that cannot be refreshed: error -32603 after 887 ms.
  - Signed in and offline: error -32603 "workspace routing discovery timed
    out" after 15003 ms.
- **Exit.** In one offline run with no cache, the process did not exit within
  5 s of stdin EOF. A SIGTERM sent during a pending refresh was ignored for
  5 s.
- **Shared home.** An app-server held one open thread on the signed-in home,
  standing in for an idle wrapper. With it running, a probe on the same home
  left `auth.json` byte-identical (full SHA-256 at four phases). This held on
  the fresh-cache path and on the online-fetch path. On the fresh-cache path
  the probe changed only two cache files' mtimes. On the fetch path
  `models_cache.json` changed during the probe, and the probe's stderr also
  logged `failed to write models cache: background task failed`. This record
  cannot tell which process's write landed, or whether the failed write was
  the probe's. Every Codex process on the home writes this file. It left no lock or
  process behind. A SIGKILL leaves an `arg0` helper directory and sqlite
  `-wal`/`-shm` files; the next Codex start removed them. Contention during
  an actual token refresh was not measured, because a valid token cannot be
  put into its refresh window on demand.

The selected public fields of a live response and a bundled response are kept
as test fixtures:
[`model_list_live_2026-12-12.json`](../../../wrapper/codex/test/fixtures/model_list_live_2026-12-12.json)
(SHA-256 `d6d6d446799bedbe7192514cf99c401dd283902b784807e12151c79ffa177e9e`)
and
[`model_list_bundled_0.177.3.json`](../../../wrapper/codex/test/fixtures/model_list_bundled_0.177.3.json)
(SHA-256 `b1bddb54452b0020994e52537465b190fc2939c7c25d44cd13c9b19d34ca7b80`).

## `codex doctor` isolation measurement (2026-11-20)

Isolated runs of pinned Codex CLI 0.170.0
(SHA-256 `880819aab735adcf16f36cd628940b9f1e652a36c01d10a5d32f83cc84902971`)
with `codex doctor --json --no-color` in disposable `bwrap --clearenv`
environments (no production `CODEX_HOME` or real credentials) established the
basis for removing `codex doctor` detection on issue #1214:

- **API-key string mismatch**: With a synthetic API-key `auth.json`,
  `auth.credentials.details["stored auth mode"]` returned `"api_key"` (verified
  in upstream `rust-v0.144.1`, `rust-v0.160.0`, and `rust-v0.170.0`), whereas
  the removed runner parser checked for `"apikey"`.
- **Helper state under writable non-`/tmp` `CODEX_HOME`**: Even the pinned
  binary created `tmp/arg0-linux` (`0700`) and ran janitor cleanup; on non-zero
  exit or external timeout, lock and helper symlink entries remained in that
  directory.
- **Outbound network traffic**: When config loaded, `doctor` ran HTTP
  connectivity and update checks against the active provider and attempted
  Responses WebSocket checks when enabled; when config loading failed, it still
  probed the default endpoint over HTTP. Offline runs exited non-zero or hit
  the runner's timeout.
