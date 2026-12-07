# Evidence

Dated measurements and their limits, one topic per subdirectory. Each file is
a frozen record of what was measured on a given date — do not edit a past
entry; add a new dated file for a new measurement instead.

## antigravity/

Antigravity (`agy` CLI) adapter measurements.

- [cli-contract.md](antigravity/cli-contract.md) — customization and headless-MCP observations for the Antigravity CLI adapter
- [conversation-summaries-schema.md](antigravity/conversation-summaries-schema.md) — `agy` 1.2.11 session-metadata schema and synthetic SQLite read behavior
- [gate-tool-observations.md](antigravity/gate-tool-observations.md) — gate tool-step correlation observations
- [usage-rate-limits.md](antigravity/usage-rate-limits.md) — `/usage` response fields and current family mapping contract
- [issue-384-probe-stop-2026-10-03.md](antigravity/issue-384-probe-stop-2026-10-03.md) — PID-directed stop behavior of the live `/usage` probe
- [print-mode-background-tasks.md](antigravity/print-mode-background-tasks.md) — `agy --print` background-task promotion/loss behavior (issue #377)
- [agy-1.5.10-acp-investigation-2026-11-18.md](antigravity/agy-1.5.10-acp-investigation-2026-11-18.md) — first look at `agy acp` 1.5.10: sessions, permission requests, hooks, `--sandbox`, MCP
- [agy-1.5.14-acp-measurements-2026-11-22-setup-and-sessions.md](antigravity/agy-1.5.14-acp-measurements-2026-11-22-setup-and-sessions.md) — `agy acp` 1.5.14 measurement setup, sessions, start cost, models and self-update
- [agy-1.5.14-acp-measurements-2026-11-22-hooks-and-turns.md](antigravity/agy-1.5.14-acp-measurements-2026-11-22-hooks-and-turns.md) — PreToolUse and Stop hooks, background commands and the Stop-hook hold
- [agy-1.5.14-acp-measurements-2026-11-22-sandbox-and-subagents.md](antigravity/agy-1.5.14-acp-measurements-2026-11-22-sandbox-and-subagents.md) — teardown, `--sandbox` confinement and subagents
- [agy-1.5.14-acp-native-acceptance-2026-11-23.md](antigravity/agy-1.5.14-acp-native-acceptance-2026-11-23.md) — native acceptance of the ACP host (issue #1238)
- [agy-1.5.25-subagent-admission-measurements-2026-12-07.md](antigravity/agy-1.5.25-subagent-admission-measurements-2026-12-07.md) — sub-agent calls, `run_workflow` and file effects on both launch shapes (issue #1092)

## claude/

Claude Agent SDK adapter measurements.

- [issue-401/postchange-2026-09-26.md](claude/issue-401/postchange-2026-09-26.md) — post-change wrapper-build verification run for issue #401
- [sdk-boundaries-2026.md](claude/sdk-boundaries-2026.md) — Claude SDK notification and permission boundary observations
- [subagent-workflow-detection.md](claude/subagent-workflow-detection.md) — whether a workflow-spawned child agent surfaces as its own task event

## codex/

Codex exec-mode SDK measurements (pre-app-server transport).

- [exec-contract.md](codex/exec-contract.md) — exec SDK event contract and state-derivation verification
- [model-catalog.md](codex/model-catalog.md) — Codex model-catalog plan/auth/doctor observations

## codex-app-server/

Codex app-server transport migration (ADR-0058) — historical excerpts, one file per increment area.

- [issue-564-u1-compatibility-2026-10-27.md](codex-app-server/issue-564-u1-compatibility-2026-10-27.md) — U1 observation producers, gate coverage, and limits
- [backend-rollback-artifact.md](codex-app-server/backend-rollback-artifact.md) — Stage 1 increment 6, packaged rollback artifact
- [host-composition.md](codex-app-server/host-composition.md) — Host composition increments
- [projection-and-history.md](codex-app-server/projection-and-history.md) — Projection/history increments
- [session-and-bridge.md](codex-app-server/session-and-bridge.md) — Session/bridge increments
- [settings-and-permission.md](codex-app-server/settings-and-permission.md) — Settings/permission increments
- [stage1-compatibility.md](codex-app-server/stage1-compatibility.md) — Stage 1 compatibility gate, 2026-09-18
- [transport-spikes-2026-09-14.md](codex-app-server/transport-spikes-2026-09-14.md) — Transport spikes, 2026-09-14
- [daemon-home-2026-10-28.md](codex-app-server/daemon-home-2026-10-28.md) — daemon home: preserve admitted state and reject runtime authority before copying

## deployment/

Runner/server deployment measurements.

- [runner-service-isolation.md](deployment/runner-service-isolation.md) — cgroup isolation between a `systemd-run --no-block` caller and its detached worker unit
- [runner-user-systemd-linger.md](deployment/runner-user-systemd-linger.md) — user-systemd instance restart behavior without `loginctl enable-linger`
- [high-risk-change-start-gate.md](deployment/high-risk-change-start-gate.md) — production-shape start gate for the runner: strict env grammar controls, release-shim runs and limits

## issue-407/

Inter-agent message-crossing investigation (issue #407), oldest first.

- [2026-09-26-call-provenance.md](issue-407/2026-09-26-call-provenance.md) — tool-call provenance at engine ingress (round 4)
- [2026-09-26-cross-turn.md](issue-407/2026-09-26-cross-turn.md) — delayed inter-agent calls across SDK turn boundaries (round 6)
- [2026-09-26-implementation.md](issue-407/2026-09-26-implementation.md) — implementation-candidate content-bound checks
- [2026-09-26-interrupt-comparison.md](issue-407/2026-09-26-interrupt-comparison.md) — reply-binding vs. interruption option comparison (joint review)
- [2026-09-26-round8.md](issue-407/2026-09-26-round8.md) — round-8 reconnect and adapter regression checks
- [2026-09-26-round9.md](issue-407/2026-09-26-round9.md) — round-9 channel-lifecycle verification

## issue-408/

Pre-turn account rate-limit snapshots (issue #408).

- [2026-09-26-pre-turn-rate-limits.md](issue-408/2026-09-26-pre-turn-rate-limits.md) — initial probe of per-turn rate-limit snapshot availability

## issue-422/

Claude background-task notification-lifecycle investigation (issue #422), oldest first.

- [2026-09-27-notification-turn.md](issue-422/2026-09-27-notification-turn.md) — original background-notification reply-origin reproduction
- [2026-09-27-prompt-boundary.md](issue-422/2026-09-27-prompt-boundary.md) — SDK 0.3.280 hook observations for option A
- [2026-09-27-notification-admission.md](issue-422/2026-09-27-notification-admission.md) — Claude notification-admission verification (superseded by round 2)
- [2026-09-27-notification-admission-round2.md](issue-422/2026-09-27-notification-admission-round2.md) — correction and artifact for round 1
- [2026-09-27-notification-admission-round3.md](issue-422/2026-09-27-notification-admission-round3.md) — artifact and decision
- [2026-09-27-notification-admission-round3-native.md](issue-422/2026-09-27-notification-admission-round3-native.md) — native-gate artifact and scope, supersedes round 3's test-only inference
- [2026-09-27-notification-admission-round4.md](issue-422/2026-09-27-notification-admission-round4.md) — measurement contract before implementation
- [2026-09-27-implementation-gate.md](issue-422/2026-09-27-implementation-gate.md) — implementation-gate result: the uncommitted option-A candidate did not pass

## issue-426/

Background Agent continuation observations.

- [2026-09-29-cli-2-1-284-shapes.md](issue-426/2026-09-29-cli-2-1-284-shapes.md) — task notifications observed; hand-back shape unmeasured under the bounded loopback schedules.

## issue-429/

Claude phase-2 prerequisite measurements for the ADR-0063 delivery and
authority protocol ([plan](../plans/issue-429-delivery-authority-protocol.md)).

- [2026-09-28-claude-fold-measurements.md](issue-429/2026-09-28-claude-fold-measurements.md) — E1–E4 established on SDK 0.3.280 / CLI 2.1.280 (fold text verbatim inside a `tool_result` system-reminder, fold hook identity, fresh-root fallback, `priority: now`); E5 deferred, E6 unmeasured.

- [2026-09-29-claude-2-1-284-remeasurement.md](issue-429/2026-09-29-claude-2-1-284-remeasurement.md) — explicit 1M request indication and E1–E4 established on SDK 0.3.284 / CLI 2.1.284; E5 and production-settings R3 deferred.

## issue-427/

Claude Agent SDK 0.3.284 model-catalog rollout.

- [2026-09-29-agent-sdk-0.3.284.md](claude/issue-427/2026-09-29-agent-sdk-0.3.284.md) — catalog, model-report, request-header, AGENTS-only input, and scripted state-projection observations.

## issue-463/

Default in-flight delivery (issue #463), stage 0.

- [2026-10-09-c0-baseline-and-codex-evidence.md](issue-463/2026-10-09-c0-baseline-and-codex-evidence.md) — baseline claims with controls, dated production observations, and the per-artifact Codex evidence inventory with its gaps

## issue-464/

- [codex-home-isolation-nonlive-2026-10-01.md](issue-464/codex-home-isolation-nonlive-2026-10-01.md) — child-process audit, non-live package gates, and guard mutations; final-pin native resume gate pending.

## issue-479/

Server channel-test reply budget (issue #479): default `assert_reply` latency and the ChannelCase default.

- [channel-reply-budget-2026-10-08.md](issue-479/channel-reply-budget-2026-10-08.md) — per-site latency under 100 ms and 2000 ms budgets, three runs at load 8 to 14, and the negative controls for the ChannelCase default.

## issue-550/

claude-code SIGTERM test: exit 143 from the tsx CLI relay (issue #550).

- [sigterm-readiness-2026-10-08.md](issue-550/sigterm-readiness-2026-10-08.md) — the tsx relay window (N1 method), injected-pause controls for the target file, the early-SIGTERM control, and the suite count.

## issue-554/

Channel test store isolation and OAuth watcher budgets (issue #554).

- [channel-isolation-and-watcher-budget-2026-10-09.md](issue-554/channel-isolation-and-watcher-budget-2026-10-09.md) — the repeat-until-failure baseline, the C1 probe gate (exit 1 at the 250 ms threshold, held for D2), and the mutation exit codes.

## issue-716/

Vitest first-import isolation guards and checker acceptance measurements.

- [2026-10-23-first-import-guard.md](issue-716/2026-10-23-first-import-guard.md) — inventory, negative controls, checker mutations, issue-706 compatibility, and focused per-package measurements.

## issue-1078/

The same-room boundary on the director-requested peer session reset.

- [cross-room-reset-2026-11-10.md](issue-1078/cross-room-reset-2026-11-10.md) — the behaviour before the refusal: a cross-room reset succeeded in either order of the move and the assignment, the work stayed active, and the same-room control succeeded too.

## issue-1075/

The AgentDetail engine / kaoiro tab split.

- [detail-tabs-item-set-2026-11-11.md](issue-1075/detail-tabs-item-set-2026-11-11.md) — the rendered item set per input before and after the split (all 19 status row kinds, equal per input), and the tabs in a viewer session.

## issue-1105/

Browser caching of persona sprite images.

- [browser-cache-2026-11-14.md](issue-1105/browser-cache-2026-11-14.md) — real endpoint headers and Chromium cache reuse before the design and on the implementation: repeats reach the server 0 times under the long-lived private cache, re-download under no-store once the image is collected or the page reloads, and 401 for uncached URLs after revocation.

## External engine registration

- [External engine startup and declaration checks](issue-1234-external-engine-registration.md) — 2026-11-21 measurements of startup, receiver compatibility, restore, rollback and a live peer exchange.
