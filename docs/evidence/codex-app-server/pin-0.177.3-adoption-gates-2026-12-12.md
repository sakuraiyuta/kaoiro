---
title: Codex 0.177.3 adoption evidence
status: accepted
last_updated: 2026-12-12
---

# Codex 0.177.3 adoption evidence

The CLI and SDK are pinned together to 0.177.3 so that GPT-6.3-Astra can be
offered ([issue #1559](https://github.com/sakuraiyuta/kaoiro/issues/1559)).
Historical fixtures and adoption records remain unchanged. Unless stated
otherwise, native measurements used isolated, credential-free Codex homes, a
loopback Responses provider and the wrapper's launch flags
(`approvals_reviewer="user"`, `approval_policy="never"`,
`analytics.enabled=false`).

## Catalog and authenticated turns

A signed-in ChatGPT catalog listed `gpt-6.3-astra` first; the selected public
fields are in
[the capture](../../../wrapper/codex/test/fixtures/models_63_remote_2026-12-12.json).
It declared no minimum client version. A one-word direct CLI turn succeeded on
0.177.3 and was rejected on 0.170.0. Versions 0.171.0 through 0.177.2 were not
tested.

The production wrapper entry (`runCodexCli` with its default app-server
factories) ran two short turns at low effort against a disposable signed-in
home, through a loopback Phoenix wire. The spawned native was codex-cli 0.177.3
(SHA-256 `09896056e5ecc23fa753f5bc300cdde6bf0226f5d09aa2fe9f3e7271bfc72d5e`).
The advertised first row was `gpt-6.3-astra` with default effort medium and low
through ultra effort. Turn 1 launched on `gpt-6.3-astra`; the wire then sent
`set_model` for `gpt-6.2-sol`, and turn 2 ran on it. Both turns completed, and
the native's turn contexts recorded `gpt-6.3-astra`/low and `gpt-6.2-sol`/low.
This observation does not establish entitlement for other accounts.

## App-server protocol

`codex app-server generate-json-schema` output was compared between 0.170.0
and 0.177.3. The changes are additive except for three removed definitions or
fields (`WebSearchProvider`, `Config.client_search_provider` and
`Project.position`), none of which the wrapper reads. `ReasoningEffort`
remains a non-empty string. `Turn` gains an optional `clientTurnId`.

Two new server notifications, `thread/sample/textDelta` and
`thread/search/partial`, carry only a `requestId` and a payload and answer
client requests the wrapper never sends. They are neither turn evidence nor
bound to a thread, so the transport neither buffers nor delivers them; a
transport test pins this. No real occurrence was observed, so their frequency
and ordering are unmeasured.

The SDK type declarations differ only by inlined MCP content-block types.

Upstream release notes from 0.173.0 limit `-c/--config` to legacy keys and
default eligible sessions to automatic approval review. On 0.177.3 the
wrapper's three `--config` keys produced no warning, and the native
integration test observed `approval_policy: "never"` and
`approvals_reviewer: "user"` in every turn context.

## Approval and sandbox behaviour

The same nine scenarios ran on 0.170.0 and 0.177.3 with the turn parameters the
wrapper sends (`sandboxPolicy`, `approvalPolicy`, `approvalsReviewer: "user"`);
the outside target was not under `/tmp`, which `workspaceWrite` allows by
default on both versions.

| Approval policy | Sandbox | Action | Approval requests | Result | File written |
|---|---|---|---|---|---|
| on-request | workspace-write | escalated command outside, decline | 1 | declined | no |
| on-request | workspace-write | escalated command outside, accept | 1 | completed, exit 0 | yes |
| on-request | workspace-write | unescalated command outside | 0 | exit 1, `Read-only file system`, no item | no |
| never | workspace-write | unescalated command outside | 0 | exit 1, `Read-only file system`, no item | no |
| on-request | workspace-write | command inside the workspace | 0 | completed, exit 0 | yes |
| on-request | read-only | command inside the workspace | 0 | exit 1, `Read-only file system`, no item | no |
| never | danger-full-access | command outside | 0 | completed, exit 0 | yes |
| untrusted | workspace-write | command inside the workspace, decline | 1 | declined | no |
| on-request | workspace-write | `apply_patch` outside, decline | 1 (file change) | declined | no |

Every row was identical on both versions. Each scenario used a fresh directory
with the same layout; an outside target laid out the same way is written under
`dangerFullAccess`, so the `EROFS` failures come from the sandbox. Only
this host's sandbox was measured, and no network-access scenario was run.

The command-approval decline was recaptured on 0.177.3
([JSONL](../../../wrapper/codex/test/fixtures/app_server_approval_decline_0.177.3.jsonl),
[metadata](../../../wrapper/codex/test/fixtures/app_server_approval_decline_0.177.3.metadata.json)).
The same capture run on 0.170.0 reproduced the shape of the 0.170.0 fixture;
on 0.177.3 the only difference is the optional `turn.clientTurnId`.

## Codex home migration

A credential-free home with one thread was created on 0.170.0, copied, and then
opened through the app-server path.

| Step | Native | Turns read | New turn | State databases afterwards |
|---|---|---|---|---|
| 1. create | 0.170.0 | (new) | completed | `state_5` migrations 62, `thread_history_1` 8 |
| 2. upgrade | 0.177.3 | 1 | completed | `state_5` 64, `thread_history_1` 10, new `turn_metadata_1.sqlite` |
| 3. downgrade on the migrated home | 0.170.0 | 2 | completed | unchanged from step 2 |
| 4. restore the step-1 copy in place | 0.170.0 | 1 | completed | step-1 schema |
| 5. upgrade the restored home again | 0.177.3 | 2 | completed | migrated again |

0.170.0 could still open and continue a thread in the migrated home. Restoring
the pre-upgrade copy lost the two turns written after the copy. The copy must
be restored at the same path, because the state database records rollout files
by absolute path. The test covered one thread without compaction, memories,
goals, child tasks or credentialed state; it does not change the forward-only
release procedure for a native change.
