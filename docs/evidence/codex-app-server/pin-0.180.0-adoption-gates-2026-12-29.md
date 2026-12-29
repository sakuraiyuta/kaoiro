---
title: Codex 0.180.0 adoption evidence
status: measured
last_updated: 2026-12-29
---

# Codex 0.180.0 adoption evidence

For [issue #2135](https://github.com/sakuraiyuta/kaoiro/issues/2135), both npm
latest tags read 0.180.0. Commit `a565ad9457ffbce4c8ffe9b0abcd08cac3ae5ba5`
takes the CLI, SDK and six platform entries from
[PR #1652](https://github.com/sakuraiyuta/kaoiro/pull/1652) at `53182bdf`.
The lockfile retains the base resolutions for Babel, standardwebhooks and
its dependencies, and the Agent SDK. The following checks used Linux x64,
disposable homes without credentials and a loopback Responses provider.
Repeat them at the next bump.

## Direct native checks

The frozen install's `resolveAppServerBinary()` result and SDK declarations
matched the separately installed candidate byte for byte. The native SHA-256 values were

- 0.177.4 `3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f`
- 0.180.0 `046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b`

The [capture](../../../wrapper/codex/test/fixtures/app_server_approval_decline_0.180.0.jsonl)
and [metadata](../../../wrapper/codex/test/fixtures/app_server_approval_decline_0.180.0.metadata.json)
came from the pin commit. With the experimental API, decline an explicit
escalation for an outside `touch` under `on-request` and `workspace-write`.
The offered list omitted decline, yet Codex resolved the request, marked
the item declined and completed the turn. The file was absent. Only the
scratch prefix was replaced in the five frames.

The comparisons used `bb3565d603f2ae4902a14206f13319b62fe5bde2`.

- `app-server generate-json-schema` produced 333 then 335 JSON files.
  The two additions were the dismissal request parameters and response for
  organization messages. Changes included `excludeOrigins`, `itemsRevision`,
  `fileEnvironment`, and function output `kind` and `isSteer`.
- Unauthenticated `model/list` returned the same 15 rows including hidden
  entries (12 without). Both projections with hidden entries matched the
  [0.177.3 fixture](../../../wrapper/codex/test/fixtures/model_list_bundled_0.177.3.json).
- With `auto_review` configured, `config/read` returned it without the launch
  override and returned `user` with it on both versions.

### Reopening the same home

Start a thread on 0.177.4, resume on 0.180.0, then resume on 0.177.4.
At each step read the history, run a turn, inspect the provider input,
stop the process and read the SQLite migration tables. An unknown thread
failed to load. Plain, image and explicitly compacted threads all completed.
Prior text, both PNG digests and the compaction summary reached the provider
in their respective cases. The history database moved from migration 10 to
11 and stayed there. The state database stayed at 64.

With `rollout_image_blobs` enabled on the upgrade, an image database appeared.
After removing the setting and the original files, the old CLI sent a
120 x 24 image (SHA-256 prefix `f68cfc7370bc`) for the new 32 x 32 PNG
(`8d9040685e34`). The next 0.180.0 resume sent the original again.
Long-lived homes, memories and child threads remain unmeasured.

## Wrapper and display checks

On the same test commit, `AppServerSession` used the default candidate
resolver or an explicit old binary. The wrapper passed reviewer `user`.
A real permission broker received requests and scripted decisions. Each
row below gave the same request count and file outcome on both versions.
Parent turns used `workspace-write` with network off unless noted.

| Action | Policy and decision | Requests | File created |
| --- | --- | --- | --- |
| Outside touch, explicit escalation | on-request, deny / allow | 1 each | no / yes |
| Outside touch, ordinary | on-request / never | 0 each | no |
| Inside touch | on-request, writable / read-only | 0 each | yes / no |
| Outside touch, danger-full-access | never | 0 | yes |
| Inside touch | untrusted, deny | 1 | no |
| Outside patch | on-request, deny | 1 | no |
| Outside patch | on-request / untrusted, allow | 1 each | yes |
| Outside touch, explicit escalation | untrusted, allow | 1 | yes |

For an ordinary outside touch under `untrusted`, denying the first request
prevented creation. After an initial allow, a command can fail without a
retry. When Codex retries outside the sandbox, 0.177.4 can reuse that
allow. In 0.180.0 it asks first, with the same item ID, a new RPC ID,
a new broker request ID and an opaque approval ID. Allowing the retry
created the file. Denying it left the file absent and reported exit 1.

On `6994a7e48874bf3bbc9b16771f0cc1728a467656`, one 0.180.0 run ended
with a read-only error and no second request or file. Repeating the same
command and target in fresh homes, allowing the first request and denying
any second one, gave these results. Each count is out of 20 runs.

| CLI | Second request | No second request | Files created |
| --- | --- | --- | --- |
| 0.177.4 | 0 | 20 | 20 after the first allow |
| 0.180.0 | 20 | 0 | 0 |

Both versions check for early exit within 150 ms
([old](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/unified_exec/process.rs#L438-L456),
[new](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/unified_exec/process.rs#L370-L391)).
For this command the retry path depends on recognizing a sandbox denial
from the failed exit and available output. With a 400 ms delay before the
write, both versions failed without a retry or file in 8/8 runs each.
The cause of the isolated immediate failure remains unknown.

Both versions reported missing bubblewrap on PATH. The writable
workspace symlink worked, while read-only access and a symlink leading
outside blocked writes. A writable symlink at the protected `.codex`
path prevented sandbox setup. Overlapping commands in one turn and in
two sessions could write ordinary markers but failed to write under
`.codex`. Custom shared bind mounts remain unmeasured.

In jsdom, AgentDetail rendered projected logs and pending inputs from the
real turns via test envelopes. For the ordinary outside `on-request` case
only 0.180.0 showed a shell result with exit 1 when expanded. The inside
success had an empty result body. The retry prompt showed its reason and approval
ID, with no remember option. Oversized inputs hid both requests' details.
This did not exercise live server delivery or a browser.

## Concurrent resumes and regression checks

On `9af0a57779a6489f8c557eeb12dea397079ebe52`, each round started from a
copy of the same home seeded with 12 old threads. Twelve processes resumed
distinct threads concurrently. All 12 completed in five candidate rounds
and two old-version rounds, with two prompt markers per provider request.
All five candidate rounds logged system skill installation errors
(`Directory not empty`). Final skill contents were not checked. Replacing
the history database with a directory prevented all 12 resumes.

On that same commit, a frozen install, wrapper and runner builds, Codex
typecheck and all 1,533 tests in 106 Codex files passed in isolation.
The intended tests failed separately when referencing the old capture,
changing one byte in the JSONL, changing just the SDK pin, dropping
`approval_id`, and reusing the first allow for the retry. The restored
tests passed. Signed-in catalog, context meter, traffic and other platforms
were outside these checks.

## Release-note candidates

- The bundled CLI and SDK move from 0.177.4 to 0.180.0. The unauthenticated
  catalog is unchanged. kaoiro still selects the user as reviewer.
  [Automatic compaction](https://github.com/openai/codex/pull/68618) may
  happen earlier before input. Only explicit compaction was exercised here.
- In the Linux workspace-write example above, `never` and `on-request`
  asked nothing for an ordinary blocked write. The new failed item can
  appear even when the turn succeeds. With `on-request`, expand the shell
  result for the exit code. Under `untrusted`, after an initial allow,
  the command can fail without a retry. If 0.180.0 retries outside the
  sandbox, it asks again first. 0.177.4 could reuse the first approval.
  A second click can allow that retry. Read each input and deny requests
  you cannot inspect.
  Explicit escalation and outside patches can write on the first allow
  under either `on-request` or `untrusted`. Without the Codex sandbox,
  this retry check and the Linux fixes for
  [shared mount points](https://github.com/openai/codex/pull/68890)
  and [symlinks](https://github.com/openai/codex/pull/68907) do not apply.
- [Feature settings](../../reference/engines/codex-app-server.md#usage-statistics)
  are enabled by default. A signed-in app-server can start a lookup even
  when listing models, through OpenAI's backend for ChatGPT or directly
  at `ab.chatgpt.com` for API keys. This path waits for sign-in. It uses
  installation, version, locale and OS data and normally refreshes every
  ten minutes. With ChatGPT sign-in, the initial request is also tied to the
  account. It carries the sign-in credentials and account ID, and the
  upstream source says the backend adds account and user fields. With an API
  key, the source passes an anonymous ID based on the installation ID, not
  the key.
  Set `statsig_gates = false` under `[features]` to stop it.
  Disabling analytics alone leaves it on. This is based on source review.
- This pin ships with other changes. Even reverting an unrelated change
  by returning to the previous release crosses the native change. Follow
  [the update and rollback procedure](../../operations/runner-update-and-rollback.md#codex-native-changes)
  with `--codex-native-change` in either direction. Home migrations only
  move forward. The three successful round trips above do not guarantee
  recovery. Check externally stored images with the operator first.
  Starting with a fresh home loses Codex conversations.
