---
title: Adding an engine
description: Contributor guide for adding a new AI engine to kaoiro as an external engine or as a bundled in-repo wrapper.
status: accepted
last_updated: 2027-01-01
related: [extensions, protocol, deployment]
---

# Adding an engine

kaoiro supports two ways to add a new AI engine:

1. **External engine (recommended starting point)** — a standalone executable
   declared in `runner.config.json`, discovered and launched by the runner
   through the launch contract without modifying the kaoiro repository
   ([ADR-0075](../adr/0075-runner-engine-launch-contract.md),
   [issue #1043](https://github.com/sakuraiyuta/kaoiro/issues/1043)).
   Reference implementation: `wrapper/opencode/`
   ([OpenCode external ACP engine](../reference/engines/opencode-acp.md),
   [issue #1370](https://github.com/sakuraiyuta/kaoiro/issues/1370)).
2. **Bundled (in-repo) engine** — a first-party wrapper package under
   `wrapper/<engine>/` wired into the runner, server, dashboard, and release
   bundle. Reference implementations: `wrapper/grok/`
   ([ADR-0067](../adr/0067-grok-resident-acp-host.md),
   [issue #590](https://github.com/sakuraiyuta/kaoiro/issues/590)) and
   `wrapper/muse/` ([Muse ACP host](../reference/engines/muse-acp.md)).

## Choosing between external and bundled

| Need | External engine | Bundled engine |
|---|---|---|
| Repository changes required | None (config-only on the runner host) | Protocol, runner, server, dashboard, build, release, and docs |
| Spawn with static model / effort catalog | Yes (up to 32 models declared by `describe`) | Yes (static or live-probed) |
| Fresh restore under the same `agent_id` | Yes (reapplies model / effort snapshot) | Yes |
| Native session resume / `enumerate_sessions` / `refresh_engine_catalog` | Not currently supported (`operations` requires those flags absent or `false`) | Possible; each engine implements a subset ([current engines](#current-engines)) |
| Engine-neutral permission axes (`sandbox` / `approval` / `network_access`) or `permission_mode` | No (stripped by `KaoiroServer.ExternalEngine.project_envelope/2` and rejected on spawn) | Possible; each engine implements a subset (per-tool approval dialogs work in both paths) |
| In-flight delivery (`fold` / `steer` / `yield`) | No (normal delivery only) | Optional (`wrapper/agent-common/src/delivery_modes.ts`) |
| Shipped inside the runner release tarball | No (host manages the executable) | Yes |

## Engine baseline

The operator decided the baseline for new engines on 2026-12-15
([issue #1600](https://github.com/sakuraiyuta/kaoiro/issues/1600)):

- **Start external.** Consider bundling only for a concrete need that the
  external path cannot meet, such as native resume, live catalog refresh,
  engine-neutral permission axes, in-flight delivery, or first-party
  release packaging. Name that need in the proposal.
- **Require only the basic contract.** Every new adapter provides launch,
  stop, normal dialogue, and state reporting. For every other capability,
  state whether it is supported, unsupported, or unknown.
- **Offer engine-specific features only where they work.** Show
  availability per capability. A feature that depends on an
  engine-specific capability is offered only on the engines that can
  support it.

Where engines differ, use each engine's supported native behaviour instead
of emulating another engine. Existing guarantees of the current engines
stay unless a separate change approves their removal.

Do not add a runtime registry or a generated matrix for these choices.
`ext.session_capabilities`, the launch declaration, and the engine
reference pages remain the sources.

### Basic contract

| Part | Contract |
|---|---|
| Launch | External: `describe` and `run` ([Configured commands](../reference/protocol/launch-contract.md#configured-commands)). Bundled: a runner `run` verb ([Path 2](#path-2-adding-a-bundled-in-repo-engine)) |
| Stop | `SIGTERM` calls `close()` and never reports an interrupt ([SIGTERM handling](../reference/engines/adapter-contract.md#sigterm-handling-and-process-termination-timing)) |
| Dialogue | Take each input as a turn and report its outcome ([Engine adapter contract](../reference/engines/adapter-contract.md#engineadapter-interface), [State machine](../reference/protocol/state-machine.md)) |
| State | `state_change`, `ext.session_capabilities` from the first `state_change`, and the [startup reporting](../reference/engines/adapter-contract.md#startup-reporting) the engine can read without a model turn |

### Optional capabilities

"Decided by" names the layer that admits or hides a capability. "When
unavailable" is what the operator and peers get instead. An absent field
does not mean the same for every capability: an absent
`supports_context_usage` hides the context row while `false` shows it as
unsupported, and an absent `attachment_types` means no type restriction.
Follow each field's contract.

| Capability | Decided by | When unavailable | Contract |
|---|---|---|---|
| Session controls: attachments, operator questions, model and effort switch, session reset | The wrapper's `ext.session_capabilities` stamp; the dashboard and server read only that | The control is hidden or disabled and the command is rejected | [Capabilities and graceful degradation](#capabilities-and-graceful-degradation) |
| Peer tools (`send_to_agent`, `list_agents`, `whoami`, status line, work and session tools) | The wrapper, which chooses the tools it serves; the server still admits each call | The engine is not offered the tool | [Inter-agent tool authorization](../reference/security/inter-agent-tool-authorization.md) |
| In-flight delivery (`early`, `yield`) | The wrapper's advertised delivery modes within the runner's launch ceiling; server admission | The server downgrades the request (`yield` to `early` or `normal`, `early` to `normal`) and reports why | [Delivery intent](../reference/inter-agent/delivery.md#delivery-intent-and-staged-delivery-adr-0063) |
| Native resume, session enumeration, live catalog refresh | Bundled: the runner's session readers and catalog probes. External: the `describe` declaration, whose `resume`, `enumerate_sessions`, and `refresh_engine_catalog` flags must be absent or `false` today, and server admission | Only fresh restore under the same agent ID; resume and refresh requests are refused, not ignored | [Session resume and restoration](../reference/protocol/session-lifecycle.md#session-resume-and-restoration) |
| Engine-neutral permission axes and runtime permission switches | The runner's `launch_permission_axes` and the wrapper's switch flags; for an external engine the server refuses the fields at spawn and strips permission state | A switch is answered `unsupported_permission_switch`; per-tool approval dialogs still work | [Permission state](../reference/protocol/permission-state.md) |
| Usage: `ext.rate_limits`, and `ext.context` with its context meter | The wrapper, which reports the values and stamps `supports_context_usage` for the meter | The value is absent, never zero or a guess; the meter is hidden or shown as unsupported, as described above | [Startup reporting](../reference/engines/adapter-contract.md#startup-reporting), [Session capabilities](../reference/protocol/capabilities.md) |
| Subagent detail (`task` envelopes) | The wrapper | No child task is shown for the agent | [Child task envelopes](../reference/protocol/tasks.md); a per-engine breakdown is on hold ([issue #1539](https://github.com/sakuraiyuta/kaoiro/issues/1539)) |

### Current engines

Checked on 2026-12-15 against `fa5a9f0d`. Each engine page is the source
for details and conditions; session controls per engine are in
[Current advertised values](../reference/protocol/capabilities.md). All
bundled engines serve `send_to_agent`, `list_agents`, `whoami`, and the
status-line tools. Other peer tools and their approval rules differ by
engine. For Claude Code's default work reads see
[Inter-agent tool authorization](../reference/security/inter-agent-tool-authorization.md)
and the engine page.

| Engine | Path | Optional capabilities it implements | Not available | Unmeasured or open |
|---|---|---|---|---|
| [Claude Code](../reference/engines/claude-events.md) | Bundled | Peer tools; `early` and `yield`; native resume, enumeration, and live catalog refresh; the legacy six-value permission mode; rate limits and context; subagent tasks | Runtime engine-neutral `set_permission` | Workflow children on the current SDK ([issue #805](https://github.com/sakuraiyuta/kaoiro/issues/805)) |
| [Codex](../reference/engines/codex-app-server.md) | Bundled | Peer tools; `early`; native resume and enumeration; live catalog refresh with ChatGPT sign-in; launch sandbox and network, runtime approval switch; rate limits and context; subagent tasks | Receiving `yield`; the legacy permission mode | Whether `spawn_agent` arguments reach the wrapper ([issue #1539](https://github.com/sakuraiyuta/kaoiro/issues/1539)) |
| [Antigravity](../reference/engines/antigravity-tools-permissions.md) | Bundled | Peer tools; native resume and enumeration; `agy`'s own permission modes chosen from the sandbox and approval axes (advisory), with a runtime switch after negotiation; rate limits under the conditions on its page; context usage from the first turn | In-flight delivery; subagent tasks; live catalog refresh | Permission asks from nested sub-agents and `swarm` |
| [Grok Build](../reference/engines/grok-acp.md) | Bundled | Peer tools; cold resume and session picker; launch sandbox, runtime switch on Linux; weekly allowance; context when Grok lists its options; subagent tasks | Receiving `early` or `yield`; live catalog refresh | Subagent failure status; workflow and scheduler children |
| [Muse](../reference/engines/muse-acp.md) | Bundled | Peer tools; cold resume when advertised, and enumeration; weekly allowance; context | In-flight delivery; engine-neutral permission axes and switches (fixed native approval mode); subagent tasks; live catalog refresh | Real-provider tool calls under workspace trust; approval enforcement during tool execution; MCP after cold resume |
| [OpenCode](../reference/engines/opencode-acp.md) | External | `send_to_agent`, `list_agents`, and `whoami` only; native per-tool approval through the permission dialog; subagent tasks | What an external engine cannot declare (resume, enumeration, catalog refresh, permission axes, in-flight delivery); rate limits and context | Child titles and grandchildren ([issue #1539](https://github.com/sakuraiyuta/kaoiro/issues/1539)) |

### Problems that belong to the engine

Do not switch off, refuse or override an engine's feature because of a defect
or a risk that the engine also has without kaoiro. Document it on the engine's
reference page and warn the user where they set it up.
[ADR-0086](../adr/0086-engine-responsibility-boundary.md) defines the one
exception. In the design, state for each problem:

- whether it occurs without kaoiro, and how that was measured;
- for an exception, the required operation it prevents or impairs, why a
  warning is not enough, and what would let kaoiro remove the change.

### Proposing an engine or an optional capability

- **New engine.** State the path. For a bundled engine, name the unmet need
  from the first bullet of [Engine baseline](#engine-baseline). On the
  engine's reference page, state each optional capability as supported,
  unsupported, or unknown, with the native source of each supported one.
  Measure the premises first
  ([Verification](#1-measure-engine-premises-first)).
- **New optional capability** (for example native controls,
  [issue #1462](https://github.com/sakuraiyuta/kaoiro/issues/1462)). Define
  its contract once on a reference page, including what an absent field
  means, and add a row above. Implement it for the engines that support it
  natively; the others report it unavailable as that contract defines.
  Keep any existing behaviour that a current engine relies on until a
  separate change approves its removal.

## What `wrapper/core` and `wrapper/agent-common` already provide

An external engine can be written in any language as long as it implements the
`describe` / `run` launch contract, the recovery checkpoint file, and the
`wrapper:<agent_id>` Phoenix channel. When writing a TypeScript wrapper (either
bundled or workspace-built like `wrapper/opencode/`), reuse the two shared
packages instead of reimplementing transport or state logic:

- **`@kaoiro/wrapper-core`** (`wrapper/core/src/index.ts`) — entity-agnostic
  infrastructure:
  - Phoenix WebSocket transport (`ServerLink`, `createPhoenixSocket`): join with
    `transition_id`, reconnect, envelope push, inter-agent send, directory
    lookup, status line, and action-needed markers.
  - Launch file and CLI parsing (`loadConfig`, `parseConfig`, `parseCliArgs`,
    `CliUsageError`) and entry resolution (`selfCommand`, `registerSelfEntry`).
  - Recovery checkpointing (`RecoveryReporter`, `writeRecoveryCheckpoint`,
    `RECOVERY_CHECKPOINT_UNAVAILABLE_EXIT_CODE` = `79`).
  - Turn inactivity watchdog (`TurnWatchdog`,
    `resolveStandardTurnWatchdogSettings`; pass `hasOpenWait` and report
    `waitEnded` so that waiting for the operator does not count), delivery policy
    (`DeliveryPolicyController`), build metadata (`loadWrapperBuildInfo`), and
    log redaction (`redactCredentials`, `writeRedactedStderr`,
    `boundErrorDetail`).
- **`@kaoiro/agent-common`** (`wrapper/agent-common/src/index.ts`) — shared
  AI-agent layer:
  - `EngineAdapter` interface
    ([Engine adapter contract](../reference/engines/adapter-contract.md)),
    pure state machine (`initialMachineState`, `stepState`, `reduceStates`), and
    envelope builders (`makeStateChange`, `makeResult`, `makeLog`,
    `makePermissionRequest`, `makeQuestionRequest`, `makeTask`, etc.).
  - Interactive brokers (`PermissionBroker`, `QuestionBroker`,
    `PendingRegistry`, `operatorApprovalGated`) and inter-agent tools
    (`InterAgentTool`, `workToolDescriptors`, `linkWorkTools`,
    `linkActionMarkers`, `formatInboundMessage`,
    `classifyInterAgentError`, `DeliveryAcknowledgement`,
    `DeliveryStageReporter`, `ReplyBasis`, `ToolOrigins`).
  - Session lifecycle helpers (`SessionResetCoordinator`, `HistoryReplayer`,
    `IaSidecar`, `computeResumeDrift`, `effectiveStatusEnvelopeFields`).
  - Managed-agent environment marker (`withAgentMarker`, which sets
    `KAOIRO_AGENT=1`; see
    [Managed engine environment](../reference/configuration/wrapper.md#managed-engine-environment)),
    catalog merging (`mergeExtraModels`), and bundled delivery defaults
    (`DELIVERY_ENGINE_SETTINGS`, `resolveDelivery`).
- **`@kaoiro/agent-common` subpath modules** for ACP and HTTP-MCP wrappers:
  - `@kaoiro/agent-common/dist/acp/connection.js` (`connectAcp`) and
    `@kaoiro/agent-common/dist/acp/session.js` (`AcpSession`) — ACP v1 stdio
    client and session driver used by `wrapper/grok`, `wrapper/muse`, and
    `wrapper/opencode`.
  - `@kaoiro/agent-common/dist/toolhost.js` (`ToolHost`) — loopback
    authenticated Streamable HTTP MCP server for exposing kaoiro tools.
  - `@kaoiro/agent-common/dist/upload.js` (`UploadIntake`) — attachment intake
    and staging.

## Path 1: Adding an external engine

External engines require no changes to the runner, server, or dashboard. The
authoritative wire and process rules live in
[Configured commands](../reference/protocol/launch-contract.md#configured-commands);
the steps below summarize what you must build and configure.

### 1. Choose a valid engine ID

Pick an `id` matching `^[a-z][a-z0-9-]*$` (1–64 bytes) that is not `"claude"`
and not one of the bundled IDs (`claude-code`, `codex`, `antigravity`, `grok`,
`muse`). Both `runner/src/external-engines.ts` and
`server/lib/kaoiro_server/external_engine.ex` enforce this rule.

### 2. Implement `<command...> describe`

At runner startup, the runner runs your configured `command` vector with
`describe` appended, using the `runner.config.json` directory as `cwd` and
without the runner's credential variables or `CODEX_HOME`. Your command must:

- Print one UTF-8 JSON object to stdout (at most 16,384 raw bytes) and exit `0`
  within 2 seconds. Stderr is ignored.
- Leave no background processes (discovery runs in a private process group and
  terminates any survivor with `SIGTERM`, then `SIGKILL` after 1 second).
- Emit only the four required top-level keys:

  ```json
  {
    "version": 1,
    "id": "sample-engine",
    "models": [
      { "value": "default", "display_name": "Default model" }
    ],
    "operations": { "version": 1, "spawn": true }
  }
  ```

  `id` must match the configured row. `models` holds 0–32 entries with unique
  nonempty `value` and `display_name` (up to 256 UTF-8 bytes each), optional
  `effort_levels` (1–16 distinct nonempty strings of up to 64 bytes), and
  optional `default_effort` present in `effort_levels`. In `operations`,
  `version` must be `1`, `spawn` must be `true`, and `resume`,
  `enumerate_sessions`, and `refresh_engine_catalog` must be absent or `false`.
  Unknown keys invalidate the declaration.

### 3. Implement `<command...> run <launch file>`

When spawning an agent, the runner appends `run <launch file>` to the same
command vector in the requested working directory (already checked against
`cwd_allowlist`). Your wrapper must:

- Read the private (mode `0600`) `WrapperConfig` JSON launch file
  ([Wrapper configuration](../reference/configuration/wrapper.md)), including
  `server_token`, `transition_id`, `recovery_checkpoint_path`, and optional
  `initial_prompt`, `model`, and `effort`.
- Reject unsupported launch fields fail-closed (see
  `wrapper/opencode/src/cli.ts` for an example that rejects `resume_session_id`
  and permission-axis fields).
- Maintain the recovery checkpoint (`unbound` -> `live` / `blocked`, atomic
  write with mode `0600`, exit `79` if unwritable; `RecoveryReporter` handles
  this). Record a new session ID there before you report it to the server: the
  runner reads the record to refuse a second agent on the same session.
- Join `wrapper:<agent_id>` with `transition_id`, emit `ext.session_capabilities`
  on the first `state_change`, and report startup state before the first turn
  ([Startup reporting](../reference/engines/adapter-contract.md#startup-reporting)).
- Export `KAOIRO_AGENT=1` to the managed engine child (`withAgentMarker`).
- Handle `SIGTERM` by calling `close()` directly — never `interrupt()`
  ([SIGTERM handling](../reference/engines/adapter-contract.md#sigterm-handling-and-process-termination-timing)).

### 4. Register on the runner host

Add the engine to `runner.config.json` (each `command[0]` must be an absolute
path; up to 16 external engines per host). If `capabilities` is explicitly set in
`runner.config.json`, include the engine ID there too:

```json
{
  "external_engines": [
    {
      "id": "sample-engine",
      "command": ["/usr/bin/node", "/opt/sample-engine/dist/index.js"]
    }
  ]
}
```

Restart the runner to run discovery (host config is read once at startup; see
[Applying host configuration](../reference/configuration/runner.md#applying-host-configuration)).
Install the receiving server and dashboard before enabling external engines, and
follow the rollback order in
[Configured commands](../reference/protocol/launch-contract.md#configured-commands)
if reverting. If discovery fails, the runner logs
`runner: external engine <id> unavailable: <reason>` to stderr and omits the
engine from registration without blocking the rest of the host.

See [OpenCode external ACP engine](../reference/engines/opencode-acp.md) for a
complete working example including binary SHA-256 verification, isolated XDG
directories, HTTP MCP tool serving, and turn-scoped peer sends.

## Path 2: Adding a bundled (in-repo) engine

### 1. Create the wrapper package

Create `wrapper/<engine>/` following `wrapper/muse/` or `wrapper/grok/`:

- `package.json` (`@kaoiro/<engine>`), `tsconfig.json`, `tsconfig.build.json`,
  `vitest.config.ts`.
- `src/index.ts` exporting any settings or catalog helpers the runner imports
  from the package root (for example `isMuseEffort` and `isMuseModelId` in
  `wrapper/muse/src/index.ts`).
- `src/cli.ts` exporting `run<Engine>Cli(dependencies, argv)` — loaded by
  `runner/src/engines.ts` from `@kaoiro/<engine>/dist/cli.js` and invoked with
  `["run", ...args]` — and handling signal cleanup, `RecoveryReporter`,
  `ServerLink`, brokers, and `HistoryReplayer`.
- `src/host.ts` implementing `EngineAdapter`
  ([Engine adapter contract](../reference/engines/adapter-contract.md)).
- `test/` with a deterministic fake engine fixture under `test/fixtures/` plus
  unit, host, and CLI tests.

### 2. Update every place outside `wrapper/<engine>/` that names engines

Bundled engine names are not yet in a single file across TypeScript, Elixir,
Svelte, and shell scripts. Re-run this search from the repository root before
finishing to verify no new site was added since this guide was written
(verified against `develop` at `0ba45dd1`):

```sh
git grep -l -E '\b(grok|muse)\b' -- \
  protocol/ runner/ server/ dashboard/ scripts/ \
  wrapper/core/ wrapper/agent-common/ wrapper/package.json \
  .github/ package.json pnpm-workspace.yaml \
  ':!**/test/**' ':!*_test.exs' ':!*.test.ts' ':!*.test.mjs' \
  ':!dashboard/src/lib/i18n/**'
```

Update each applicable site below. Rows marked **Required** apply to every
bundled engine; rows marked **Conditional** apply only when the engine uses
that feature.

#### Workspace, build, and release

| File | Scope | What to update |
|---|---|---|
| `pnpm-workspace.yaml` | Required | Add `wrapper/<engine>` as a direct child of `wrapper/`, together with the `wrapper/package.json` row below. CI's `grok` lane runs `@kaoiro/grok` and its `rest` lane runs the other workspace members directly under `wrapper/`; the union of the two lanes equals the packages that local `pnpm test` runs (the names in `wrapper/package.json`) only when both are updated. |
| `wrapper/package.json` | Required | Add `--filter @kaoiro/<engine>` to `build`, `typecheck`, and `test`. |
| `runner/package.json` | Required | Add `"@kaoiro/<engine>": "workspace:*"` to dependencies. |
| `scripts/dev.sh` and `scripts/dogfood.sh` | Required | Add `--filter '@kaoiro/<engine>'` to the wrapper build command and add `<engine>` to the generated default `capabilities` list. |
| `scripts/test-isolation/selection.mjs` | Required | Add `"wrapper/<engine>"` so CI's `test-isolation` job covers the package. |
| `runner/deploy/verify-release.mjs` | Required | Add `node_modules/@kaoiro/<engine>/dist/cli.js` to `SENTINELS`. `ENTRY_PACKAGES` currently lists `@kaoiro/claude-code`, `@kaoiro/codex`, `@kaoiro/antigravity`, and `@kaoiro/grok` (`@kaoiro/muse` ships in the runner bundle and `SENTINELS` without being in `ENTRY_PACKAGES`); confirm with the director whether a new engine should be added to `ENTRY_PACKAGES`. |
| `scripts/build-release-manifest.mjs` | Conditional | Keep `ENTRY_PACKAGES` identical to `runner/deploy/verify-release.mjs` whenever a package is added there. |
| `.github/workflows/ci.yml` | Conditional | Update only if the engine is not a direct child of `wrapper/` (compare the union of the packages the two `wrapper` lanes select with the `wrapper/package.json` list), if `@kaoiro/grok` is renamed (the `grok` lane filter and the `!@kaoiro/grok` exclusion of the `rest` lane name it), or if the engine requires CI-specific environment or step changes. |

#### Protocol and shared wrapper

| File | Scope | What to update |
|---|---|---|
| `protocol/src/index.ts` | Required | Add `"<engine>"` to `EngineKind`. Add `WrapperConfig` fields only if the runner relays engine-specific launch config. |
| `wrapper/agent-common/src/delivery_modes.ts` | Required | Add `{ engine: "<engine>", enabled: false, default: false }` to `DELIVERY_ENGINE_SETTINGS` (or `true` if in-flight delivery is implemented). |

#### Runner

| File | Scope | What to update |
|---|---|---|
| `runner/src/engines.ts` | Required | Register `<engine>` in `ENGINES` with `verbs: { run: ... }` (and any helper verbs such as `probe`, `bridge`, or `hook`, plus `artifactName` if using the engine store). |
| `runner/src/config.ts` | Required | Add `"<engine>"` to `BUNDLED_ENGINES` and push its catalog entry in `buildRegister()` (include `launch_permission_axes` if applicable). Add a config-block parser only if the engine has host settings. |
| `runner/src/behaviour-settings.ts` | Required | Add `"<engine>"` to `ALL_ENGINES`. Add to `BehaviourBlock` and the settings table only if the engine has watchdog or behaviour settings. |
| `runner/src/resume_snapshot.ts` | Required | Add `<engine>` to `P0_FIELDS_BY_ENGINE` (`[]` if the engine has no P0 privilege axes, or its axis list). |
| `runner/src/setup.ts` and `runner/runner.config.example.json` | Required | Add `"<engine>"` to `CAPABILITY_CHOICES` and the example `capabilities` array. |
| `runner/src/sessions.ts` | Conditional | Wire `listSessions` and `sessionExists` (plus a `runner/src/<engine>_sessions.ts` helper) if the engine supports native session enumeration/resume. |
| `runner/src/runner-cli.ts` and `runner/src/engine_catalog_refresh.ts` | Conditional | Wire startup and refresh catalog probes (plus `runner/src/<engine>-catalog.ts` / `*_probe.ts`) if the engine probes models live. |
| `runner/src/supervisor.ts` and `runner/src/kaoiro.ts` | Conditional | Only if the engine requires custom spawn/recovery handling or CLI error formatting (e.g., `GrokLaunchError` in `kaoiro.ts`). |
| `runner/test-tiers.json` | Conditional | Classify any new runner integration or native test files. |

#### Server

| File | Scope | What to update |
|---|---|---|
| `server/lib/kaoiro_server/external_engine.ex` | Required | Add `<engine>` to `@bundled`. (`agents_channel.ex` and `runner_channel.ex` delegate bundled-engine checks to `ExternalEngine.bundled?/1`.) |
| `server/lib/kaoiro_server_web/channels/wrapper_channel.ex` | Required | Add `"<engine>"` to the `engine in [...]` guard in `record_permission_observation/2` so confirmed `ext.permission_control` updates are recorded when used. |

#### Dashboard

| File | Scope | What to update |
|---|---|---|
| `dashboard/src/lib/protocol.ts` | Required | Add `"<engine>"` to `bundledEngine(id)`. |
| `dashboard/src/lib/LaunchDialog.svelte` | Conditional | Only if the engine needs a custom display label or launch-form behavior (otherwise the dialog displays the engine ID directly). |
| `dashboard/src/lib/AgentDetail.svelte` | Conditional | Only for engine-specific diagnostics (such as `dashboard/src/lib/GrokPermissionPolicy.svelte`). Do not gate standard controls on `ext.engine`. |

#### Documentation

Update `CLAUDE.md`, `README.md`, `wrapper/README.md`, `docs/README.md`,
`docs/reference/protocol/capabilities.md`,
`docs/reference/engines/personality-injection.md`,
`docs/reference/configuration/runner.md`, and
`docs/operations/high-risk-change-release.md`, and add an engine reference page
under `docs/reference/engines/` (for example `docs/reference/engines/<engine>-acp.md`
such as `muse-acp.md` or `grok-acp.md`).

## Capabilities and graceful degradation

UI and server feature gates rely on `ext.session_capabilities`, never on
`ext.engine` ([ADR-0034](../adr/0034-session-capabilities-advertisement.md) F3).
See [Session capabilities](../reference/protocol/capabilities.md) for the exact
field contract.

- **Stamp on the first `state_change` immediately after spawn.** Do not wait
  for lazy session initialization, or the dashboard will show fail-closed
  defaults until the first turn.
- **Fail closed when absent or `false`.** Missing or `false` capabilities hide
  or disable the corresponding UI control and cause the server/wrapper to reject
  the command explicitly rather than failing silently:
  - `supports_attachments` (+ optional `attachment_types: ("image" | "text")[]`):
    `false` disables the composer attach button.
  - `supports_user_input_dialog`: `false` disables `ask_user_question`.
  - `supports_model_switch` / `supports_effort_switch`: `false` hides the
    mid-session selectors.
  - `supports_permission_switch` (+ optional `permission_switch_axes`) and
    `supports_permission_mode_switch`: `false` hides runtime permission
    switching. For external engines, the server strips permission-axis fields
    and forces both flags `false`.
  - `supports_session_reset` (+ `session_reset_modes: ("new" | "clear")[]`):
    `false` disables operator reset and answers `unsupported_session_reset` to
    `request_peer_session_reset`.
  - `supports_context_usage`: three-state — omit to hide the context row, set
    `false` to show "unsupported", or set `true` only when the adapter stamps
    authoritative `ext.context` snapshots.
- **Startup reporting.** Before the first turn, report `ext.rate_limits`,
  `ext.context`, `ext.model` / `ext.effective`, `ext.cwd`, and `ext.permission`
  without starting a model turn (for external engines, the server strips
  `ext.permission`, `ext.permission_mode`, and `ext.permission_control` via
  `KaoiroServer.ExternalEngine.project_envelope/2`). Omit any field that is
  unavailable or fails to read — never report zero or a guess — and document
  engine-specific gaps on the engine's reference page under
  `docs/reference/engines/` (for example `muse-acp.md` or `opencode-acp.md`; see
  [Startup reporting](../reference/engines/adapter-contract.md#startup-reporting)).

## Verification and release classification

### 1. Measure engine premises first

Before committing to an adapter design, verify the real engine binary's behavior
(process lifecycle, `SIGTERM` shutdown timing, sandbox/permission boundaries,
MCP transport under sandbox, session resume, catalog probing) and record dated
measurements, commands, negative controls, and limits under
`docs/evidence/<engine>/` (see
[Grok ACP premises](../evidence/grok/2026-10-14-premises.md) for the format).

### 2. Automated and isolated tests

- Provide a deterministic fake engine fixture under
  `wrapper/<engine>/test/fixtures/` so `wrapper`, `runner`, and `test-isolation`
  CI jobs run without installing the real engine binary.
- Follow
  [Shared-host process discipline](../specs/agent-operations.md#shared-host-process-discipline):
  signal only PIDs spawned by the test, and isolate any process-group kill
  tests in a user/PID namespace (see `scripts/run-grok-test-namespace.py`).
- Run `test-isolation` for any new bundled package
  ([Test isolation](test-isolation.md)) and use a draft PR for pre-landing CI
  ([CI before landing on develop](ci-before-landing.md)). The separate
  `python-tests` job runs committed `scripts/test/*.test.py` entries.

### 3. Native tests outside CI

The `test-isolation` jobs run on `ubuntu-26.04` without real engine CLIs
installed. See [Native checks](ci-before-landing.md#native-checks-outside-ci).
Add opt-in native tests against the real engine binary (for example
`wrapper/<engine>/test/native*.test.ts` or `runner/test/*native.test.ts` listed
under `"native"` in `runner/test-tiers.json`) and run them on a host with the
engine installed before claiming native readiness.

### 4. High-risk change release classification

Evaluate every engine change against the two questions in
[High-risk change release](../operations/high-risk-change-release.md#1-is-the-change-high-risk)
(**FS**: fleet start; **TL**: turn lifecycle):

- **Adding a bundled engine** modifies runner start/config/release files
  (`runner/src/engines.ts`, `runner/src/config.ts`,
  `runner/deploy/verify-release.mjs`, etc.) and shared wrapper files
  (`wrapper/agent-common/src/delivery_modes.ts`), so it is **FS + TL, engines
  affected: all, B5: plain shell only**. Run the production-shape start gate
  before release and add the engine's permanent start/turn paths and standby
  row to
  [High-risk change release](../operations/high-risk-change-release.md#1-is-the-change-high-risk).
- **Adding an external engine** without changing runner or shared wrapper code
  is outside FS/TL for the existing fleet; test its `describe` and `run` paths
  with its capability enabled separately (the runner start gate enables only
  `claude-code`). If an external-engine change also touches `wrapper/core/` or
  `wrapper/agent-common/`, classify it as **TL, engines affected: all, B5:
  plain shell only**.

## Related

- [Launch contract between the runner and a wrapper](../reference/protocol/launch-contract.md)
- [Engine adapter contract](../reference/engines/adapter-contract.md)
- [Session capabilities](../reference/protocol/capabilities.md)
- [OpenCode external ACP engine](../reference/engines/opencode-acp.md)
- [High-risk change release](../operations/high-risk-change-release.md)
- [ADR-0075 — The launch contract between the runner and an engine](../adr/0075-runner-engine-launch-contract.md)
