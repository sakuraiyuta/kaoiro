# docs

kaoiro documentation. The pre-taxonomy folders (specs / plans / open-questions) have a README index. architecture/, reference/ and operations/ are indexed from this page.

| Folder | Content |
|--------|------|
| [architecture/](architecture/) | How kaoiro is built today and why — start at [overview](architecture/overview.md) and [system-overview](architecture/system-overview.md) |
| [reference/](reference/) | Exact current contracts (protocol, configuration, engines, ui) and the [glossary](reference/glossary.md) |
| [specs/](specs/) | Pre-taxonomy feature specifications — dissolved into `architecture/`, `reference/`, `operations/`, `evidence/` and `contributing/` ([ADR-0060](adr/0060-documentation-taxonomy-and-migration.md), [issue #368](https://github.com/sakuraiyuta/kaoiro/issues/368)); some moved pages retain a stub for existing links |
| [evidence/](evidence/) | Dated measurements and their limits — [index](evidence/README.md) |
| [operations/](operations/) | Operator runbooks |
| [release/](release/README.md) | One note per production release: changes since the previous release, upgrade steps, known issues |
| [contributing/](contributing/) | How to change the project, including [where a doc page goes](contributing/documentation.md), [adding an engine](contributing/adding-an-engine.md), the [pre-gate](contributing/pre-gate.md) that runs before a full suite, the [Agent SDK bump checklist](contributing/agent-sdk-bump.md), and the [pull requests Dependabot opens for engine pins](contributing/engine-pin-bump-prs.md) |
| [plans/](plans/) | Phase-based implementation plans and status |
| [open-questions/](open-questions/) | Unresolved issues |
| [adr/](adr/) | Architecture decision records |

## What to read first

1. [architecture/overview.md](architecture/overview.md) — what kaoiro is
2. [operations/production.md](operations/production.md) — operator cheat-sheet. The runbooks it links are the procedures
3. [architecture/system-overview.md](architecture/system-overview.md) — how it is built
4. [contributing/documentation.md](contributing/documentation.md) — where a documentation change goes

For a running installation, check its version and open the matching
[release notes](release/README.md).

[plans/](plans/) and [open-questions/](open-questions/) record phase history
and unresolved questions.

## ADR Index

<!-- adr-index:start -->
| # | Title | Status |
|---|-------|--------|
| [0001](adr/0001-agent-sdk-integration.md) | Adopt Claude Agent SDK as the integration approach | accepted |
| [0002](adr/0002-local-wrapper-websocket-topology.md) | The wrapper runs locally, with WebSocket connecting to the central server | accepted |
| [0003](adr/0003-persona-identity-persistence.md) | Persona identity persistence | accepted |
| [0004](adr/0004-client-rendering-staged.md) | Rendering starts with static variants; animation/3D selectable in the future | accepted |
| [0005](adr/0005-access-control-oauth-stub.md) | Access control is OAuth + RBAC; the prototype is a stub | accepted |
| [0006](adr/0006-doc-language-i18n.md) | Documentation/UI is Japanese; full English translation before beta | accepted |
| [0007](adr/0007-client-separation-reference-dashboard.md) | Client separated as a separate project; reference dashboard included | accepted |
| [0008](adr/0008-persona-asset-distribution.md) | Server-managed persona assets; manifest + content-addressed delivery | superseded |
| [0009](adr/0009-client-transport.md) | Client connections unified on Phoenix Channels | accepted |
| [0010](adr/0010-protocol-precisification.md) | Finalize only empirically verified envelope type/payload; reserve the rest as names | accepted |
| [0011](adr/0011-phase3-reliability-and-auth.md) | Phase 3 reliability and authentication policy (seq / permission correlation / tokens) | accepted |
| [0012](adr/0012-response-display-and-dashboard-scope.md) | Revised response display and included dashboard scope | accepted |
| [0013](adr/0013-user-token-cookie-persistence.md) | Persist the user token in an httpOnly cookie (reload resilience) | accepted |
| [0014](adr/0014-session-resume-and-restore.md) | Wrapper recovery and existing-session summoning through session resume | accepted |
| [0015](adr/0015-protocol-version-stamping.md) | Add version to all communication and warn on mismatch (best-effort acceptance) | accepted |
| [0016](adr/0016-error-body-relay.md) | Relay the wrapper error body to the client (result.error_message) | accepted |
| [0017](adr/0017-wrapper-multientity-packages.md) | Wrapper multi-entity package structure (three-layer pnpm workspace) | accepted |
| [0018](adr/0018-runner-distribution.md) | Distribution of wrapper/runner (OS-specific single binary, CLI only, Gitea release) | accepted |
| [0019](adr/0019-subagent-workflow-entity-and-task-envelope.md) | Treat subagent/workflow as child entities with a dedicated envelope type | accepted |
| [0020](adr/0020-dashboard-battery-included-client.md) | Elevate the bundled dashboard into a battery-included minimum practical client (allow additions to the new protocol surface) | accepted |
| [0021](adr/0021-role-information-disclosure-policy.md) | Information disclosure policy for viewer / operator roles — allow-list approach and per-envelope matrix | accepted |
| [0022](adr/0022-pending-permission-authoritative-source.md) | Make state_change.ext the authoritative source for pending_permission — demote the permission_request envelope to an initial notification | accepted |
| [0023](adr/0023-host-runner-architecture.md) | Host-resident runner — supervisor only, 1 process = 1 agent, TypeScript/Node single binary | accepted |
| [0024](adr/0024-agent-instance-identity-and-spawn-auth.md) | Agent instance identity and spawn authentication — persona = type / agent_id = instance, runner-unified issuance-based authentication | accepted |
| [0025](adr/0025-file-upload-wire-and-wrapper-rendering.md) | File-upload wire and wrapper-internal rendering | accepted |
| [0026](adr/0026-persona-personality-injection.md) | Persona prompt injection — SDK systemPrompt.append + wrapper-bundled md | superseded |
| [0027](adr/0027-askuserquestion-envelope.md) | Add dedicated envelopes (question_request / question_response) and waiting_question state for AskUserQuestion | accepted |
| [0028](adr/0028-external-human-messaging.md) | External human messaging — make humans participants in an external channel, one-way authority, discord-wrapper topology | accepted |
| [0029](adr/0029-persona-server-sot-and-pack-distribution.md) | Server-aggregated persona SoT, distributed as zip packs and applied with auto-watch | accepted |
| [0030](adr/0030-agent-directory-and-explicit-restore.md) | Persistent agent identity across server restarts and explicit client restore (bulk/individual) | accepted |
| [0031](adr/0031-runner-persona-trust-mode.md) | Choose between two runner persona acceptance modes: allowlist or blacklist | accepted |
| [0032](adr/0032-codex-adapter.md) | Adding a Codex adapter and materialising a multi-package wrapper structure | accepted |
| [0033](adr/0033-permission-model-dual-axis.md) | Extend the common permission-model abstraction to two axes: sandbox × approval | accepted |
| [0034](adr/0034-session-capabilities-advertisement.md) | Envelope advertisement of session capabilities | accepted |
| [0035](adr/0035-codex-model-catalog-and-mid-session-switch.md) | Restore the Codex model catalog and define the mid-session switch contract | accepted |
| [0036](adr/0036-session-lifecycle-commands.md) | Treat /new and /clear as first-class session lifecycle commands | accepted |
| [0037](adr/0037-claude-model-catalog-live-refresh.md) | Unify the Claude model-catalog live path through SDK measurement and reduce the launch-bootstrap default floor | accepted |
| [0038](adr/0038-codex-internal-subagents-toggle.md) | Runner toggle for Codex internal sub-agents and the named-peer routing contract | accepted |
| [0039](adr/0039-engine-catalog-live-probe.md) | Make the LaunchDialog model catalog live with a short-lived SDK probe + runner memory cache (Option E) | accepted |
| [0040](adr/0040-context-usage-capability.md) | Make context-window usage display capability-driven without projecting estimated Codex usage | accepted |
| [0041](adr/0041-operator-measurement-schema.md) | Measurement schema for operator permission latency and dashboard display conditions | proposed |
| [0042](adr/0042-oauth-allowlist-login.md) | Dashboard OAuth individual authentication (Google/GitHub/Nextcloud) + allowlist | accepted |
| [0043](adr/0043-agent-initiated-session-reset.md) | Session reset requested by the agent itself at a turn boundary | accepted |
| [0044](adr/0044-coordination-injection-hitl.md) | Automatic injection of a common coordination-guideline footer and autonomy within assigned responsibilities under an ad hoc director | accepted |
| [0045](adr/0045-footer-file-externalization.md) | Externalizing the common footer — system-footer.md and user-footer.md | accepted |
| [0046](adr/0046-persona-cache-relocation.md) | Externalize the extraction cache from the persona ingestion directory | accepted |
| [0047](adr/0047-task-envelope-schema.md) | Formal name and payload schema for the task envelope | accepted |
| [0048](adr/0048-task-aggregation-delivery.md) | Server aggregation, progress throttling, and snapshots for tasks | accepted |
| [0049](adr/0049-tasklist-on-task-envelope.md) | Carrying Tasklist (todo) on the task envelope | superseded |
| [0050](adr/0050-principal-model-and-graded-access-control.md) | Principal model — separate user/agent types, three role levels, and additive per-pair permissions | accepted |
| [0051](adr/0051-history-restart-resilience.md) | Restart-resilient display history — reconnect replay, IA sidecar, and epoch replacement | accepted |
| [0052](adr/0052-responsive-three-tier-layout.md) | Convert the dashboard to an equal three-size responsive layout | accepted |
| [0053](adr/0053-build-identity.md) | Introduce build identity and separate it from the protocol version | accepted |
| [0054](adr/0054-fatigue-as-orthogonal-persona-modifier.md) | Treat fatigue as a persona modifier separate from protocol state | accepted |
| [0055](adr/0055-compaction-resume-and-lifecycle-log.md) | Automatic resume after compaction and retaining a session-lifecycle timeline | accepted |
| [0056](adr/0056-project-calver-build-version.md) | Adopt one lockstep CalVer project version and explicit build channels | superseded |
| [0057](adr/0057-antigravity-adapter.md) | Add a Google Antigravity adapter as the third engine, driving the agy CLI headless with a hook-based permission gate | accepted |
| [0058](adr/0058-codex-app-server-turn-steer.md) | Codex app-server transport and in-flight turn steering | accepted |
| [0059](adr/0059-launcher-owned-runner-pairing.md) | Launcher-owned runner token pairing for dev.sh and dogfood.sh | accepted |
| [0060](adr/0060-documentation-taxonomy-and-migration.md) | Layered documentation taxonomy and the migration order for docs/ | accepted |
| [0061](adr/0061-dashboard-operator-bulk-reset.md) | Dashboard operator bulk close + bulk session reset | accepted |
| [0062](adr/0062-input-bound-inter-agent-replies.md) | Input-bound inter-agent replies | accepted |
| [0063](adr/0063-layered-delivery-authority-and-continuations.md) | Layered inter-agent delivery, authority and continuation admission | accepted |
| [0064](adr/0064-codex-app-server-approval-requests.md) | Codex approval requests over the app-server transport | accepted |
| [0065](adr/0065-footer-changes-on-resumed-sessions.md) | Footer changes do not reach resumed sessions, by design | accepted |
| [0066](adr/0066-tag-derived-lockstep-build-identity.md) | Derive lockstep build identity from immutable landing tags | partly superseded |
| [0067](adr/0067-grok-resident-acp-host.md) | Grok Build as a resident ACP engine | accepted |
| [0068](adr/0068-director-requested-peer-session-reset.md) | Director-requested session reset of an assigned peer | accepted |
| [0069](adr/0069-reduce-release-publication-and-native-state-protection.md) | Reduce release publication and native Codex state protection to what releases and wrapper start/resume need | accepted |
| [0070](adr/0070-device-authorization-grant.md) | Device authorization grant for native clients | accepted |
| [0071](adr/0071-dashboard-i18n.md) | Dashboard UI language — typed in-repo string tables, switch without reload | accepted |
| [0072](adr/0072-rooms-single-membership-send-boundary.md) | Rooms with single membership and a server-side send boundary | accepted |
| [0073](adr/0073-initial-room-at-launch.md) | The room a new agent starts in | accepted |
| [0074](adr/0074-standing-design-for-engine-pin-bumps.md) | A standing design for engine pin bumps | accepted |
| [0075](adr/0075-runner-engine-launch-contract.md) | The launch contract between the runner and an engine | accepted |
| [0076](adr/0076-single-kaoiro-entry-point.md) | One kaoiro entry point and the run verb | accepted |
| [0077](adr/0077-antigravity-authentication.md) | Declare Antigravity authentication before launch | accepted |
| [0078](adr/0078-antigravity-over-acp.md) | Host Antigravity over ACP with one agy process per prompt | accepted |
| [0079](adr/0079-retire-agent-checklist-projection.md) | Retire the per-agent checklist projection | accepted |
| [0080](adr/0080-antigravity-native-permissions.md) | Run agy's own permission controls and relay its asks | accepted |
| [0081](adr/0081-antigravity-usage-read.md) | Read Antigravity usage from agy usage for personal sign-in launches | accepted |
| [0082](adr/0082-receive-held-input.md) | Hand held inter-agent input to the running turn with receive_held_input | accepted |
| [0083](adr/0083-codex-live-model-catalog.md) | Read the Codex launch catalog from app-server model/list | accepted |
| [0084](adr/0084-directory-child-presence.md) | Disclose only the presence of retained child reports to agents | accepted |
| [0085](adr/0085-standalone-trial.md) | A standalone trial with a separate server and one shared workspace | accepted |
| [0086](adr/0086-engine-responsibility-boundary.md) | Responsibility boundary between kaoiro and the engines | accepted |
| [0087](adr/0087-grok-own-tool-requests.md) | Allow Grok's requests for kaoiro's own tools | accepted |
| [0088](adr/0088-client-declarations.md) | Client declarations on the lobby | accepted |
| [0089](adr/0089-trusted-web-origins.md) | Web clients on trusted origins | accepted |
| [0090](adr/0090-room-matters.md) | Room matters with one file owner | accepted |
| [0091](adr/0091-operator-questions.md) | Operator questions claimed by the agent's wrapper | accepted |
| [0092](adr/0092-state-sheets.md) | Private state sheets per matter and between matters | accepted |
| [0093](adr/0093-read-only-panels.md) | Read-only panels on state sheets | accepted |
| [0094](adr/0094-session-tool-approvals.md) | Session-scoped tool approvals in Claude Code | accepted |
| [0095](adr/0095-assignment-panels.md) | Assignment tables in read-only panels | accepted |
| [0096](adr/0096-bundle-independent-web-client.md) | Bundle the independently versioned web client | accepted |
| [0097](adr/0097-agents-read-open-matter.md) | Agents read the open matter of their own room | accepted |
<!-- adr-index:end -->

Regenerate with the `my-docs-restructure` skill's `scripts/build-adr-index.sh docs` (the script lives in the skill, not in this repository). Do not edit inside the markers manually.

## Update flow

- Behaviour or contract change → edit the owning `architecture/` / `reference/` / `operations/` page and update its `status` / `last_updated`; the old `specs/<slug>.md` path is a stub (kept pages: personas, agent-operations, protocol-external-human). Placement rules: [contributing/documentation.md](contributing/documentation.md)
- Specification ambiguity → add `open-questions/<slug>.md`
- Important decision → create `adr/NNNN-<slug>.md` and update the owning `architecture/`, `reference/` or `operations/` page. Do not add the current contract under `specs/`
- Phase progress → update the table in `plans/phase-N-<slug>.md`

## Protocol documentation

- Architecture and design intent: [message topology](architecture/message-topology.md), [permission control (two-axis model)](architecture/security-boundaries.md#permission-control-two-axis-model), [session capability advertisement](architecture/extensions.md#session-capability-advertisement), [session ownership and continuity](architecture/system-overview.md#session-ownership-and-continuity), [attachments](architecture/attachments.md), [subagent visibility](architecture/subagent-visibility.md).
- Exact contracts: [envelope](reference/protocol/envelope.md), [event types and payloads](reference/protocol/events.md), [channels and directional messages](reference/protocol/channels.md), [versioning policy](reference/protocol/versioning.md), [permission requests](reference/protocol/permission-requests.md), [permission state](reference/protocol/permission-state.md), [permission synchronization and audit](reference/protocol/permission-sync-audit.md), [model and effort state](reference/protocol/model-effort.md), [session capabilities](reference/protocol/capabilities.md), [session lifecycle](reference/protocol/session-lifecycle.md), [state machine](reference/protocol/state-machine.md), [attachment wire contract](reference/protocol/attachments.md), [attachment rendering by engine](reference/engines/attachment-rendering.md), [runner control and launch](reference/protocol/runner-control.md), [launch contract between the runner and a wrapper](reference/protocol/launch-contract.md), [wrapper configuration](reference/configuration/wrapper.md), and [child task envelopes](reference/protocol/tasks.md).
- Dated evidence: [subagent workflow detection](evidence/claude/subagent-workflow-detection.md).
- Connection authentication: [authentication and authorization](reference/security/authentication-authorization.md#socket-authentication-serverlibkaoiro_serverauthex).

## Codex documentation

- Adapter implementation: [app-server events](reference/engines/codex-app-server-events.md), [app-server transport](reference/engines/codex-app-server.md), and [catalog contract](reference/engines/codex-model-catalog.md).
- Operator model changes: [model settings](operations/codex-model-settings.md).
- Permission recovery: a Codex or Grok settings block ([permission state](reference/protocol/permission-state.md#a-block-the-operator-can-end), [Action needed](reference/ui/design.md#action-needed)).
- Permission recovery: an in-flight Codex approval ([app-server approval requests](reference/engines/codex-app-server.md#approval-requests-adr-0064), [permission requests](reference/protocol/permission-requests.md)).
- Operational updates: [production runbook](operations/production.md).
- Dated evidence: [exec verification](evidence/codex/exec-contract.md) (historical: the retired exec backend) and [catalog observations](evidence/codex/model-catalog.md).

## Extension documentation

- Extension architecture: [extensions](architecture/extensions.md).
- Contributor guide: [Adding an engine](contributing/adding-an-engine.md).
- Engine adapter contract: [adapter contract](reference/engines/adapter-contract.md).
- Claude catalog contract: [Claude model catalog](reference/engines/claude-model-catalog.md).
- Session capability advertisement: [architecture](architecture/extensions.md#session-capability-advertisement) and [field contract](reference/protocol/capabilities.md).

## Claude documentation

- Adapter event contract and verification notes: [Claude events](reference/engines/claude-events.md).

## Antigravity documentation

- Adapter rationale: [Antigravity adapter](architecture/antigravity-adapter.md).
- Operator setup: [Antigravity authentication](operations/runner-install.md#antigravity-authentication) ([ADR-0077](adr/0077-antigravity-authentication.md)).
- Event and state contract: [Antigravity events](reference/engines/antigravity-events.md).
- Tool and permission contract: [Antigravity tools and permissions](reference/engines/antigravity-tools-permissions.md).
- Dated CLI evidence: [Antigravity CLI contract](evidence/antigravity/cli-contract.md).

## Grok Build documentation

- Engine contract and upstream gaps: [Grok ACP host](reference/engines/grok-acp.md).
- Dated premise measurements: [Grok ACP evidence](evidence/grok/2026-10-14-premises.md).
- Adapter rationale: [ADR-0067](adr/0067-grok-resident-acp-host.md).

## Muse documentation

- Setup and trust settings: [Muse runner configuration](reference/configuration/runner.md#muse-runner-configuration).
- Experimental engine, launch options and limits: [Muse ACP host](reference/engines/muse-acp.md).
- Opt-in external engine: [OpenCode ACP](reference/engines/opencode-acp.md).

## Persona documentation

- Design policy: [Character-design policy](specs/personas.md).
- Pack layout and `manifest.json` contract: [Persona pack format](reference/personas/pack-format.md).
- Design intent: [Personality-prompt injection](architecture/personality-injection.md).
- Exact contracts: [Persona delivery](reference/protocol/persona-delivery.md), [Personality-prompt injection by engine](reference/engines/personality-injection.md), and [Personality configuration](reference/configuration/personality.md).

## Contributing documentation

- Adding an engine (external or bundled): [Adding an engine](contributing/adding-an-engine.md).
- Setting test waits and asserting timing: [Test reliability](contributing/test-reliability.md).
- Multi-agent workflow rules: [Agent operations](specs/agent-operations.md).

## UI documentation

- Visual design tokens and principles: [kaoiro design principles](reference/ui/design.md).
- Action needed list: [Action needed](reference/ui/design.md#action-needed) ([issue #1657](https://github.com/sakuraiyuta/kaoiro/issues/1657)).
- Delivery settings and recorded decisions: [Dashboard delivery controls](reference/ui/delivery-controls.md).
- Breakpoints, layout switching, and sheet mechanism: [Responsive layout specification](reference/ui/responsive-layout.md).
- Per-size reachability paths and scroll owners: [Responsive reachability](reference/ui/responsive-reachability.md).
- UI language, its resolution and what is translated: [Dashboard i18n](reference/ui/i18n.md); how to add text: [Dashboard strings](contributing/dashboard-strings.md).

## Codex app-server documentation

- Architecture and adapter entry: [backend ownership](architecture/codex-backends.md).
- Exact contracts: [transport](reference/engines/codex-app-server.md), [session/bridge](reference/engines/codex-app-server-session.md), [events/telemetry](reference/engines/codex-app-server-events.md), [settings/permission](reference/engines/codex-app-server-settings.md), [display history](reference/engines/codex-app-server-history.md).
- Dated measurements: [daemon home and maintenance](evidence/codex-app-server/daemon-home-2026-10-28.md), [transport spikes](evidence/codex-app-server/transport-spikes-2026-09-14.md), [compatibility](evidence/codex-app-server/stage1-compatibility.md), [U1 backend preparation](evidence/codex-app-server/issue-564-u1-compatibility-2026-10-27.md), [session/bridge](evidence/codex-app-server/session-and-bridge.md), [projection/history](evidence/codex-app-server/projection-and-history.md), [settings/permission](evidence/codex-app-server/settings-and-permission.md), [Host composition](evidence/codex-app-server/host-composition.md).
- Backend operations: [backend retirement note](operations/codex-backend-switch.md), [dedicated Codex home](operations/codex-home.md), and the [runner's `codex.backend` setting](reference/configuration/runner.md#codex-backend). Historical, from before the exec backend was retired: [packaged rollback evidence](evidence/codex-app-server/backend-rollback-artifact.md).

## Security documentation

- Operational updates: [release audit checklist](operations/security-release-audit.md).
- Permission recovery: [authentication and authorization](reference/security/authentication-authorization.md), [tool authorization](reference/security/tool-authorization.md), and [inter-agent tool authorization](reference/security/inter-agent-tool-authorization.md).
- Adapter implementation: [enforcement boundaries](reference/security/enforcement-boundaries.md).
- Architecture: [security boundaries](architecture/security-boundaries.md) and [threat model](architecture/security-threat-model.md).

## Inter-agent messaging documentation

- Architecture and adapter entry: [message flow](architecture/inter-agent-messaging.md).
- Exact contracts: [messages](reference/inter-agent/messages.md), [conversations and limits](reference/inter-agent/conversations.md), [conversation admission](reference/inter-agent/conversation-admission.md), [delivery](reference/inter-agent/delivery.md), [send and wait](reference/inter-agent/send-and-wait.md), and [IA sidecar and display restoration](reference/storage/inter-agent-sidecar.md).
- Error and reachability notices: [error notices](reference/inter-agent/errors.md).
- Session tools: [compaction, threshold notices, and session reset](reference/inter-agent/session-tools.md).
- Agent status line: [writing, reading, change log, and failure model](reference/inter-agent/status-line.md).
- [Operator questions and answers](reference/inter-agent/operator-questions.md).
- [State sheet reports and panels](reference/inter-agent/state-sheets.md).
- [Assignment panel catalog](reference/protocol/panels-v2.md).
- [Room matters, operating limits and recovery](reference/inter-agent/matters.md).
- Rooms: [membership, the same-room rule, management, and failure model](reference/inter-agent/rooms.md).
- Permission recovery: [approval flow](reference/security/inter-agent-tool-authorization.md#approval-flow-permission_broker-integration).
- Open questions carried from the former protocol spec: [inter-agent messaging](architecture/inter-agent-messaging.md#open-questions).
- Provisional: external human messaging (Discord) — [protocol entry](specs/protocol-external-human.md).

## Peer directory and routing documentation

- Operational lookup and destination resolution: [peer-routing rules](contributing/peer-routing.md).
- Permission recovery: [send acceptance and rejection](reference/inter-agent/send-and-wait.md#send-acceptance-and-rejection) and [approval flow](reference/security/inter-agent-tool-authorization.md#approval-flow-permission_broker-integration).
- Adapter implementation: [directory event, projection, and tool contracts](reference/inter-agent/directory.md).

## Deployment documentation

- [Trial manual](operations/trial-manual/en/README.md)
  ([Japanese](operations/trial-manual/ja/README.md)), step by step with
  pictures, for people who are new to computers.
- [Try kaoiro with Docker](operations/standalone-trial.md), the guide for the
  standalone trial, with a page for each engine: [Codex](operations/trial-engines/codex.md),
  [Grok](operations/trial-engines/grok.md), [Muse](operations/trial-engines/muse.md)
  and [Antigravity](operations/trial-engines/antigravity.md).
- [Standalone trial stack](reference/deployment/standalone-trial.md) and
  [two-service measurements](evidence/deployment/standalone-stack-2026-12-17.md).
- Architecture and design intent: [multi-host deployment architecture](architecture/deployment.md).
- Operator runbooks: [server install](operations/server-install.md), [network and login](operations/network-and-login.md), [server update and rollback](operations/server-update-and-rollback.md), [runner install and distribution](operations/runner-install.md), [runner update and rollback](operations/runner-update-and-rollback.md), [runner service verification](operations/runner-service-verification.md), [high-risk change release](operations/high-risk-change-release.md), [standalone trial publication](operations/trial-publication.md), [standalone trial acceptance](operations/trial-acceptance.md), [deployment troubleshooting](operations/deployment-troubleshooting.md), [session pointer cwd recovery](operations/session-pointer-recovery.md), and [production deployment manual](operations/production.md).
- Attended experiments: [Colab OpenCode baseline](operations/colab-opencode.md).
- Build identity, release tags and [deployment completion](operations/build-identity-and-release-tags.md#deployment-completion-and-legacy-descriptors).
- Exact contracts: [server configuration](reference/configuration/server.md), [server deploy configuration](reference/configuration/server-deploy.md), [transactions and identity](reference/deployment/transactions-and-identity.md), [runner artifacts](reference/deployment/runner-artifacts.md), [runner configuration](reference/configuration/runner.md), and [setup wizards](reference/configuration/setup-wizards.md).
- Contributor guide: [runner development](contributing/runner-development.md) and [test isolation](contributing/test-isolation.md).
- Dated evidence: [runner service isolation](evidence/deployment/runner-service-isolation.md), [runner user-systemd instance without linger](evidence/deployment/runner-user-systemd-linger.md), [high-risk change start gate](evidence/deployment/high-risk-change-start-gate.md), and [runner OOM policy](evidence/deployment/runner-oom-policy.md).
