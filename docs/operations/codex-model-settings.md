---
title: Codex model settings
status: accepted
last_updated: 2026-12-12
---
<!-- markdownlint-disable MD033 -->

# Codex model settings

## Four paths for changing models

(A)-(C) below select AMONG the models Codex (or kaoiro's own curated
snapshot) already knows about. (D) is a different axis: it is how an
operator makes kaoiro aware of a model neither has advertised yet.

### (A) Web UI (Codex Settings)

On 2026-07-09, Codex was integrated into the macOS/Windows ChatGPT Desktop App.

- **Gear icon at top-right of the Codex sidebar → “Codex Settings” → model
  pull-down to switch**. The same panel has an “Open config.toml” button (an
  entry point to editing config.toml directly).
- Desktop / CLI / IDE extensions share the same `~/.codex/config.toml`, so a
  change anywhere affects all paths. This is the default Codex home. Where the
  runner sets `CODEX_HOME` (a dedicated production home,
  [Codex home for production](codex-home.md)), the kaoiro peers read
  `<CODEX_HOME>/config.toml` instead and this file no longer affects them.

Note that this changes it **only on the Codex side**, not on the ChatGPT web
settings page (ChatGPT conversation and Codex coding are handled separately).

### (B) CLI option (temporary override)

Codex CLI help:

```text
-m, --model <MODEL>
    Model the agent should use
-c, --config <key=value>
    Override a configuration value that would otherwise be loaded from
    `~/.codex/config.toml`. Examples: `-c model="o3"`
```

(The help text names `~/.codex/config.toml`; with `CODEX_HOME` set the file is
`$CODEX_HOME/config.toml`.)

- One-off override: `codex -m gpt-6.1-sol "..."`
- Dot notation: `codex -c model="gpt-5.6-luna" "..."`

`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-sol` and `gpt-6.1-terra` are in kaoiro's curated catalog for paid
ChatGPT plans and API-key authentication and can be selected directly. They
do not need an `extra_models` declaration. Terra 6.1 requires the bundled CLI
to be at least 0.161.0; the measured floor for both GPT-6.2 models is 0.170.0,
and for GPT-6.3-Astra it is 0.177.3.
Free/Go continue to advertise `gpt-5.6-terra` only.

The same flags pass to subcommands such as `codex exec` / `codex mcp-server`.
Under ChatGPT auth, however, specifying a slug outside the plan results in
400/404.

### (C) Persistent setting (`~/.codex/config.toml`)

In this section `~/.codex` means the Codex home: `$CODEX_HOME` when it is set
and non-empty, else `~/.codex`. Production peers run against a dedicated home
when the runner sets `CODEX_HOME`; edit that home's `config.toml` for them
([Codex home for production](codex-home.md)).

```toml
# ~/.codex/config.toml
model = "gpt-5.6-sol"
```

**Resolution priority** (high → low):

1. CLI flags (`--model` / `-c model=`)
2. Profile (`[profiles.xxx]` section, enabled by `--profile`)
3. Project config `.codex/config.toml` (trusted projects only)
4. User config `<codex home>/config.toml` (`~/.codex/config.toml` by default)
5. Account / plan default (implicit)

The `CODEX_HOME` environment variable can also relocate `~/.codex` itself.

### (D) kaoiro's own `extra_models` declaration (issue #292)

Under ChatGPT auth, kaoiro reads the account's catalog from the bundled CLI's
`model/list` ([ADR-0083](../adr/0083-codex-live-model-catalog.md)). A new
upstream model appears once the bundled CLI accepts it; press the launch
dialog's refresh button to read the list again before the one-hour cache
expires. That list leaves out models upstream hides (for example
`gpt-5.6-sol` / `gpt-5.6-terra`). Under API-key auth, or before a live list
has been read, kaoiro advertises its curated snapshot
(`wrapper/codex/src/catalog.ts`). In every case, `runner.config.json`'s
`codex.extra_models` lets an operator declare a model the list lacks. The
`gpt-6-astra` example below dates from when that model was missing from the
snapshot:

```json
"codex": {
  "extra_models": [
    { "value": "gpt-6-astra", "display_name": "GPT-6-Astra",
      "effort_levels": ["low", "medium", "high", "xhigh", "max", "ultra"],
      "default_effort": "low" }
  ]
}
```

- Only `value` is required; `resolved_model` is upstream-derived metadata and
  is never read from config. `display_name` defaults to `value`;
  `effort_levels` / `default_effort` absent means no effort switching is
  offered for that model (ADR-0035's "never infer an effort domain" rule
  — kaoiro does not guess one).
- The same mechanism (identical `parseExtraModels` / `mergeExtraModels`
  helpers) is available for the Antigravity engine as
  `antigravity.extra_models` (phase-34 Stage B6, issue #292) — see
  [Runner configuration](../reference/configuration/runner.md#antigravity-configuration)'s
  "Antigravity configuration" section.
- Declared entries are merged onto the resolved base catalog by
  `mergeExtraModels` (runner/src/config.ts, and the identical wrapper-side
  copy in `@kaoiro/agent-common`'s `catalog.ts`): a `value` matching an
  existing entry overrides it in place, a new `value` is appended. The runner
  applies this to the register payload it advertises (so
  LaunchDialog offers it before any wrapper exists); the wrapper applies
  the same merge to its own catalog resolution (`ext.models`, effort-switch
  availability, `setModel`).
  A matching Codex entry retains its curated `minimal_client_version` unless
  the declaration explicitly supplies a replacement.
- The declaration is host-wide (every agent on that runner), takes effect
  on the next spawn after a runner restart, and does
  not bypass entitlement — a model the account is not actually entitled to
  still fails with the upstream 400/404, surfaced as the existing
  `switch_error` rollback (or a launch failure for a fresh spawn).
- A Codex declaration may include `minimal_client_version` as a
  `major.minor.patch` string. When present, the runner and wrapper exclude
  the entry if the bundled Codex CLI is older. When absent, the entry
  remains advertised and the wrapper writes one process-wide warning per
  model; runner validation itself does not emit that warning. CLI compatibility
  is the operator's responsibility for that escape-hatch declaration.

## ChatGPT plan declaration

`codex.chatgpt_plan` accepts the plan IDs `free`, `go`, `plus`, `pro`,
`prolite`, `promax`, `business`, and `enterprise`. The declaration chooses the
catalog policy; it does not check account entitlement. In particular, the
mapping from the marketed “Pro 500” plan to an upstream plan ID is unknown and
is not inferred here. Upstream `available_in_plans` metadata and kaoiro's
advertising policy are recorded separately in the
[catalog evidence](../evidence/codex/model-catalog.md#codex-catalog-snapshot-2026-10-01).

## Migration links

- [Catalog contract](../reference/engines/codex-model-catalog.md)
- [Dated catalog evidence](../evidence/codex/model-catalog.md)
