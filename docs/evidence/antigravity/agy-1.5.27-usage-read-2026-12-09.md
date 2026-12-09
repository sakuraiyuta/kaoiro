---
title: Antigravity 1.5.27 `agy usage --json` measurements
description: Output shape, authentication parity with `agy acp`, cost, failure shape and model-to-bucket families of `agy usage --json`, as the usage reader relies on them.
status: accepted
last_updated: 2026-12-09
related: [antigravity-adapter]
---

# Antigravity 1.5.27 `agy usage --json` measurements

Use: the fixture source for the tests of `wrapper/antigravity/src/usage_reader.ts`
([issue #1340](https://github.com/sakuraiyuta/kaoiro/issues/1340)), and the dated
premise to re-measure whenever the pinned `agy` version changes. Earlier
bucket-name evidence is in
[usage-rate-limits.md](usage-rate-limits.md) and
[agy-1.5.1-usage-groups-2026-11-05.md](agy-1.5.1-usage-groups-2026-11-05.md).

## Conditions

Observed on 2026-12-09 with `agy` 1.5.27 on the development host, signed in
with a personal Google account. Every run used a throwaway `HOME` and
`XDG_CONFIG_HOME`, removed afterwards. No `session/prompt` was sent, and every
`agy usage` response had `num_turns: 0`. Account names and quota values are not
recorded here.

## Output shape

`agy usage --json` prints one JSON object:

- Top level: `conversation_id`, `status` (`"SUCCESS"`), `response`,
  `duration_seconds`, `num_turns`, `usage`, `command`.
- `command.name` is `"usage"`. `command.data` has `description` and `groups`.
- A group has `name`, `description` and `buckets`.
- A bucket has `id`, `name`, `window` and `remaining_fraction`. A used bucket
  also has `reset_time` and `description`; an unused bucket has neither.
  `remaining_fraction` is an integer `1` for an unused bucket and a float
  otherwise. `reset_time` is `YYYY-MM-DDTHH:MM:SSZ`.

| Group | Bucket id | `window` |
| --- | --- | --- |
| Gemini Models | `gemini-weekly` | `weekly` |
| Gemini Models | `gemini-5h` | `5h` |
| Claude and GPT models | `3p-weekly` | `weekly` |
| Claude and GPT models | `3p-5h` | `5h` |

## Authentication parity with `agy acp`

The same environment was given to `agy usage --json` and to `agy acp` with only
`initialize` and `session/new`.

| Environment | `agy usage --json` | `agy acp` `session/new` |
| --- | --- | --- |
| Baseline | succeeds | succeeds |
| `GEMINI_API_KEY` (dummy) | succeeds | succeeds |
| `AGY_ADC_AUTH=true` | exit 1, `Please sign in…` | `-32000 Authentication required` |
| `AGY_ADC_AUTH=true` and `GOOGLE_APPLICATION_CREDENTIALS` (missing file) | exit 1 | `-32000` |
| `GOOGLE_APPLICATION_CREDENTIALS` (missing file) only | succeeds | succeeds |
| `GEMINI_API_KEY` and `AGY_ADC_AUTH=true` | exit 1 | `-32000` |
| Session-bus variables removed | succeeds | succeeds |

Both commands look for credentials in the per-user keyring (the D-Bus socket
`/run/user/<uid>/bus`, which `agy` derives from the uid when the variable is
absent). When the keyring is unavailable, both fall back to the token file in
the `agy` data directory. `agy usage` takes neither `--gemini-dir` nor
`--app-data-dir`, and the wrapper starts `agy acp` without them, so both use
the same default. The runner refuses a personal sign-in launch that carries
`GEMINI_API_KEY`, `AGY_ADC_AUTH=true` or `GOOGLE_APPLICATION_CREDENTIALS`, so
only the baseline row occurs in operation.

Limits: the development host has one credential, so these rows cannot show that
two different accounts would be told apart. The children were started from a
shell, not by the wrapper. The same pairing is measured on the children a
runner-started peer launches when the reader is first enabled in operation.

## Cost

| Item | Observation |
| --- | --- |
| Wall time | 3.8–5.2 s (the first run in a fresh `HOME` is longer: the updater check) |
| CPU | 0.5–1.0 s (user + sys) |
| Peak RSS | about 238–242 MB |
| Disk | one `log/` file of about 14 KB per run under the `agy` data directory; not rotated (the measured host kept 16 days of logs, 692 files, 16 MB) |
| Working directory | nothing written |
| Leftover processes | none |
| Concurrency | `agy acp` `session/new` started within 0.5 s of an `agy usage` run took 1.63 s at the median, against 1.92 s alone |

`agy` also creates and removes `.update_test*` files in its own install
directory on every run (the updater self-check); `agy acp` does the same.

## Failure shape

| Condition | Result |
| --- | --- |
| Network path blocked (proxy to a closed port) | exit 1, empty stdout, about 7 s; stderr names `retrieving quota summary` |
| Not signed in | exit 1 after 0.7–0.8 s; stderr `Please sign in to view account usage.` |

## Models and buckets

`agy models` printed 20 slugs, one `<slug><TAB><display name>` per line, with no
marker for the account default. The families are `gemini-4-neon-*`,
`gemini-4-carbon-*`, `gemini-4-hydrogen-*`,
`gemini-pro-orchestrator[-neon|-argon]`, `claude-opus-5-5-*` and
`claude-sonnet-5-5-*`. The ACP `model` option reports the base value (for
example `gemini-4-neon`), also for the account default.

The Argon orchestrator (`gemini-pro-orchestrator-argon`) had its own weekly
bucket on a paid Pro plan in earlier versions
([1.5.1](agy-1.5.1-usage-groups-2026-11-05.md)). In 1.5.27 the Gemini group
description covers it and no separate bucket was returned, but the association
cannot be read from the response, so the reader maps no window to it.

## Reproduction

1. Set `HOME` and `XDG_CONFIG_HOME` to new empty directories. Keep the other
   variables.
2. `agy usage --json`. Record the key names and types only.
3. For each row of the parity table, run `agy usage --json` and an `agy acp`
   process that receives `initialize` and `session/new` and nothing else, in the
   same environment.
4. For the credential location, run `strace -f -qq -e trace=openat,open,connect,newfstatat,stat,access,faccessat2,readlinkat`
   on `agy usage --json` and count the credential-related paths and `connect`
   targets, with stdout discarded.
5. For cost, `/usr/bin/time -f "%e %U %S %M"` over five runs; for concurrency,
   start `agy acp` 0.5 s after `agy usage` and time `session/new`.
6. Delete both directories.
