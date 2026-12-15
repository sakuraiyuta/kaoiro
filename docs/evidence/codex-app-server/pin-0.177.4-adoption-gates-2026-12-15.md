---
title: Codex 0.177.4 adoption evidence
status: accepted
last_updated: 2026-12-15
---

# Codex 0.177.4 adoption evidence

The CLI and SDK are pinned together to 0.177.4, the npm `dist-tags.latest` of
both packages on 2026-12-15 (published 2026-12-12). The bump came from the
Dependabot pull request
[#1586](https://github.com/sakuraiyuta/kaoiro/pull/1586); only its net pin
change was carried over. Its 29 lockfile lines outside the Codex entries
(`@babel/runtime`, `standardwebhooks` and the two packages it dropped) were
restored to the base. The catalog, the GPT-6.3-Astra floor (0.177.3) and
the historical fixtures are unchanged.

Two kinds of evidence are recorded separately below. Direct native
measurements started the native binary itself with the wrapper's launch flags
and sent the app-server requests from a throwaway client, so they did not go
through the wrapper's code. Product-path tests are the `wrapper/codex` suite,
whose native integration tests drive the wrapper against the installed
native. No measurement used an account, billing or a model turn. The native
work used isolated, credential-free Codex homes and a loopback Responses
provider.

## Upstream change

The `rust-v0.177.4` release has no changelog text. Between `rust-v0.177.3`
and `rust-v0.177.4` there are two commits: the version bump and "Stop
inheriting the source turn's access program for composer predictions"
(openai/codex #67501). It removes prediction-specific access-program checks
from `thread/sample` and from the model client's prediction source, which
only a `thread/sample` fork sets. The wrapper never sends `thread/sample`.

The CLI and SDK npm packages differ only in their version strings; the SDK
type declarations are byte-identical. The native differs: 0.177.3 SHA-256
`09896056e5ecc23fa753f5bc300cdde6bf0226f5d09aa2fe9f3e7271bfc72d5e`, 0.177.4
`3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f`.

## Direct native measurements

The client spawned the native with the flags in
`wrapper/codex/src/app_server_rpc.ts` and sent `initialize`, `thread/start`
or `thread/resume`, and `turn/start` with the sandbox and approval shapes the
wrapper produces. Both versions ran the same client.

- `codex app-server generate-json-schema`: 333 files on each version,
  identical.
- Unauthenticated `model/list` with hidden rows: the same 15 rows on both
  versions. Their projection onto the fixture's fields equals
  [`model_list_bundled_0.177.3.json`](../../../wrapper/codex/test/fixtures/model_list_bundled_0.177.3.json).
  The signed-in remote catalog was not read.
- The nine approval and sandbox scenarios of the
  [0.177.3 evidence](pin-0.177.3-adoption-gates-2026-12-12.md#approval-and-sandbox-behaviour)
  gave the same requests, item results, written files and command outputs
  on both versions, apart from the per-run chunk id. Only this host's
  sandbox was measured, and no network-access scenario was run.
- The command-approval decline was recaptured on 0.177.4
  ([JSONL](../../../wrapper/codex/test/fixtures/app_server_approval_decline_0.177.4.jsonl),
  [metadata](../../../wrapper/codex/test/fixtures/app_server_approval_decline_0.177.4.metadata.json)).
  With ids and timestamps replaced, the same client on 0.177.3 reproduced
  the committed 0.177.3 fixture, and the 0.177.4 capture has the same shape.

## Codex home, one tested path

A new credential-free home was created on 0.177.3 with one thread, then
reopened with `thread/resume`.

| Step | Native | Turns read | New turn | State databases afterwards |
|---|---|---|---|---|
| 1. create | 0.177.3 | (new) | completed | `state_5` migrations 64, `thread_history_1` 10, `goals_1`, `logs_2`, `memories_1` and `queue_1` 2 each, `turn_metadata_1` present |
| 2. upgrade | 0.177.4 | 1 | completed | unchanged: same files, migration counts and schema |
| 3. downgrade on the same home | 0.177.3 | 2 | completed | unchanged |

In this path 0.177.4 added no migration and no database, and 0.177.3 reopened
the home afterwards. Homes created by older versions, homes with compaction,
memories, goals, child tasks or credentialed state, and production homes were
not measured, so this does not establish that going back is safe in general.
The forward-only procedure for a native change and `--codex-native-change`
are unchanged.

## Product-path tests

The pin test (`wrapper/codex/test/app_server_rpc_server_request.test.ts`)
reads the 0.177.4 capture; its assertions are unchanged. Negative controls,
each restored to green: the pin commit with the 0.177.3 capture still
referenced fails with "Capture version differs from the installed pin"; a
one-byte edit of the new JSONL fails on `fixture_sha256`; an SDK version that
differs from the CLI in `wrapper/codex/package.json` fails.

The full `wrapper/codex` suite ran on the pin and capture commit (9786d4c8) in
the isolated test runner, in the class that allows user namespaces, after a
frozen install and the wrapper and runner builds: 100 test files and 1,392
tests passed, including the 20 native integration test files (permission,
approval configuration, transport, session, steer, history, SIGTERM and the
`runCodexCli` compositions).

The credentialed context-meter gate (`scripts/check-codex-context-meter.mts`)
needs a signed-in home and was not run.
