---
title: "Runner configuration"
status: implemented
last_updated: 2026-12-08
---

# Runner configuration

## Applying host configuration

The runner reads `runner.config.json` once per process. Registration,
reconnections and all wrapper launches (including resumes and crash relaunches)
use that startup configuration. A save takes effect at the next runner start.
This includes server URL, allowed directories, capabilities, model declarations
and permission or delivery ceilings. A tighter restriction applies only after
the old runner stops. Server-managed settings follow their own activation rules.

1. Keep the last working file. Review the complete new configuration, drain
   work on this host and confirm its agents are idle.
2. Save the file and restart the runner in a maintenance window. Stopping the
   runner stops every supervised agent on this host. Pending work and approvals
   may be interrupted. Muse loses its per-child recovery checkpoint.
3. Check the new invocation in the service journal and the new host registration
   in the dashboard. Verify the edited field in the host details or with a
   controlled launch, then restore the intended agents explicitly.
4. If the new file prevents startup, restore the last working file, restart and
   repeat the registration and launch checks before restoring agents.

The journal prints a reminder at startup and when the first matching save is
observed, including an atomic replacement. Detection is best effort. A save
through a symlink target can escape the directory watch. Silence does not
confirm activation. Dashboard-only operators need the host maintainer to
schedule a restart. Saving identical bytes also leaves Antigravity's startup
model catalog and CLI version in place.

## Coverage

The [managed engine environment](wrapper.md#managed-engine-environment)
documents the wrapper's `KAOIRO_AGENT` output for user-side hooks. It is not
a runner setting and needs no entry in `runner.config.json` or `runner.env`.

This page covers the connection fields in `runner.config.json` (`host_id` /
`server_url` / `cwd_allowlist` / `capabilities` / tokens, below), the Codex
and Antigravity engine-specific blocks, and the Codex backend selector.
See [Codex backend retirement](../../operations/codex-backend-switch.md). The
per-spawn config fields the runner relays to the wrapper process itself
are in [Wrapper configuration](wrapper.md).

## `runner.config.json` example (`wss://` required)

For prod deployments through nginx, `server_url` must be `wss://` (`ws://`
direct connections receive 301 under the [1.4](../../operations/network-and-login.md#14-nginx-reverse-proxy) constraint). Only the direct VPN
deployment ([1.5](../../operations/network-and-login.md#15-direct-vpn-deployment-no-nginx-plain-http-2026-07-26)) uses `ws://<PHX_HOST>:<PORT>/runner`. Make `host_id` unique per
host: the server's `HostRegistry` registers by host ID, so duplicates overwrite
one host with the other.

```json
{
  "host_id": "lab-pc-1",
  "server_url": "wss://kaoiro.example.com/runner",
  "cwd_allowlist": ["/home/agent/repos"],
  "capabilities": ["claude-code", "codex", "antigravity", "grok"]
}
```

Set `KAOIRO_RUNNER_TOKEN=<token issued in 1.1>` in `runner.env` (pair it with
`<host_id>:<token>` in server-side `KAOIRO_RUNNER_TOKENS`) and run `chmod 600`.
Set `server_url` in `runner.config.json`. The deprecated variable
`KAOIRO_RUNNER_SERVER_URL` still overrides it (see below).

For local launchers, `runner/runner.env` is a separate gitignored file that
contains only `KAOIRO_RUNNER_TOKEN=<64 lowercase hex>`. `scripts/dev.sh` and
`scripts/dogfood.sh` create it with mode 0600 when absent and append its pair
to the server list for the configured host; a preset environment token wins
after validation.

### Runner credential and child processes

The runner reads `KAOIRO_RUNNER_TOKEN` once at start and then removes it from
its own environment. No process it starts inherits it: not a wrapper, an engine
probe, an engine, or a tool an agent runs. Changing the token needs a runner
restart.

The runner removes two more names in the same step, `KAOIRO_RUNNER_TOKENS` and
`KAOIRO_LAUNCHER_RUNNER_TOKENS`. It never reads them. The local launchers
export them to hand the server its list, and that list holds this host's
token. A launcher started from an agent's shell therefore finds no preset
token and uses `runner/runner.env`.

This stops inheritance and nothing else:

- A process of the same OS user can still read `runner.env` and the runner's
  initial environment (`/proc/<pid>/environ`, or `ps` with its environment
  option).
- A value that a login shell profile or an engine's own configuration exports
  again does not come from the runner, and the runner does not remove it.

The deprecated `KAOIRO_RUNNER_SERVER_URL` overrides `server_url` at startup
when non-empty and must begin with `ws://` or `wss://`. An invalid override
fails startup. The runner warns when the variable is set and when it hides a
different file value. Move the destination into the file and remove the variable
from `runner.env` before restarting. Wrappers receive the runner's effective
URL. See [Runner install](../../operations/runner-install.md).

## Engine store

Release installations share `<install-root>/engines/<name>@<version>/`.
Old-layout releases prefer a present store pin and otherwise use their
bundled engine. The bundled JavaScript release needs a stored executable
for Claude Code and Codex. A missing pin fails that engine's wrapper
spawn, and a missing Claude pin fails the Claude catalog probe.
Antigravity and Grok are not store pins. The launch shim supplies the store
location. Acquiring a different pin leaves the running release's choice
unchanged.

Runner restart, switch and rollback do not acquire pins. Keep pins
used by retained rollback targets. When enabling an engine later or replacing
a damaged version, follow the [re-acquisition procedure][engine-reacquisition].

[engine-reacquisition]: ../../operations/runner-update-and-rollback.md#re-acquire-an-engine-pin

## Other `runner.config.json` and env fields

`context_work_budget_percent` is the soft working budget percentage relative to
Claude's context window, defaulting to `60`. Because the wrapper derives the
token denominator from `maxTokens` returned by the SDK for each model, the
working budget is 600k for a 1M window and 120k for a 200k window. It accepts
only finite numbers satisfying `0 < value <= 100`, and changes take effect
on the first spawn after a runner restart. The raw window utilization and
this working budget ratio are reported together with their denominators in the
dashboard and wrapper context notifications (issue #254).

The runner's Phoenix wire log omits periodic heartbeat pushes and corresponding
replies by default. Other transport / reconnect / error / control messages
continue to be emitted as before. Set `"log_phoenix_heartbeats": true` in
`runner.config.json` only when full logging is required for connection-level
investigation. The change takes effect at the next runner start. The
deprecated variable `KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS` still overrides the
key (exactly `1` keeps heartbeats; any other set value omits them). For
temporary dogfood investigation, launching with
`KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS=1 scripts/dogfood.sh` also emits the full
log to `tmp/dogfood-logs/runner.log`.

## Host delivery ceilings and defaults

`in_flight_delivery` uses canonical engine IDs, including the hyphen in
`claude-code`. Each engine accepts optional boolean `enabled` and `default`
keys. Omitted keys resolve independently:

| Engine | Config prefix | `enabled` | `default` |
| --- | --- | --- | --- |
| `claude-code` | `in_flight_delivery.claude-code` | `true` | `true` |
| `codex` | `in_flight_delivery.codex` | `true` | `true` |
| `antigravity` | `in_flight_delivery.antigravity` | `false` | `false` |
| `grok` | `in_flight_delivery.grok` | `false` | `false` |
| `muse` | `in_flight_delivery.muse` | `false` | `false` |

`enabled: false` is a launch ceiling: it disables every in-flight mechanism
for that engine, regardless of retired flags or persona lists. `true`
declares Claude fold/yield and Codex steering on app-server without legacy opt-ins. Antigravity has no
in-flight mechanism even with an explicit true ceiling. `default` seeds a new
server policy row when launch has no explicit choice; it never rewrites a stored
row and cannot enable a mechanism beyond the ceiling.

Unknown engine/key names, non-object blocks, arrays, null and non-boolean
values in the delivery block reject startup. Existing engine blocks retain
their parsing rules. Wrapper config, register defaults, launch metadata and
catalog refreshes use the same startup delivery settings.

The removed inputs `KAOIRO_CLAUDE_PHASE2_DELIVERY`,
`KAOIRO_CLAUDE_PHASE2_DELIVERY_PERSONAS`, `KAOIRO_CODEX_OPERATOR_STEER` and
`KAOIRO_CODEX_OPERATOR_STEER_PERSONAS` are no longer read or warned about.
Neither `codex.operator_steer` nor `claude_code.phase2_delivery` is parsed or
relayed; like other unknown engine-block keys, they are silently ignored,
even if their values are not booleans. They cannot restrict delivery.
Use the engine's ceiling, new-row default or per-agent live policy instead.
Approval-axis controls, including `KAOIRO_CODEX_APPROVAL_AXIS_PERSONAS`, remain.

The runner explicitly registers every advertised engine's resolved default and
bounded [launch metadata](../protocol/runner-control.md#launch-delivery-metadata).

## Behaviour settings

`KAOIRO_MUSE_TRUST_WORKSPACE` is an environment opt-in for Muse processes
on the host; unset or unrecognized values mean false. When set in `runner.env`,
changes require restarting the runner and restarting the affected wrappers.
Muse does not start MCP servers in untrusted workspaces, so using kaoiro's
tools requires this opt-in for a workspace the operator trusts. Enabling it
also loads that workspace's skills and rules.
The service launcher reads `runner.env` each time it starts the runner.

Behaviour settings of the runner and its wrappers live in `runner.config.json`
(issue #469). Settings are per host; engine settings go in the engine's block
(`claude_code`, `codex`, `antigravity` or `grok`) and settings for every engine
are top-level keys. A wrapper started by hand reads the same settings from the
fields of its launch file.

Numeric settings in `runner.config.json` require JSON numbers.
`log_phoenix_heartbeats` requires a JSON boolean and `server_url` a string.
Invalid values reject startup. All wrapper launches use the settings from that
runner invocation.

| Config key | Type | Range | Default | Reader |
| --- | --- | --- | --- | --- |
| `claude_code.yield_claim_timeout_ms` | integer | 1..60000 | 2000 | Claude wrapper (`parseConfig`) |
| `claude_code.pending_receipt_root_timeout_ms` | integer | 1..60000 | 2000 (a resume note after compaction uses at least 30000) | Claude wrapper (`parseConfig`) |
| `claude_code.urgent_overtake_limit` | integer | 1..64 | 2 | Claude wrapper (`parseConfig`) |
| `claude_code.folds_per_turn` | integer | 1..64 | 3 | Claude wrapper (`parseConfig`) |
| `grok.turn_watchdog_inactivity_ms` | integer | 60000..2147483647 | 1800000 | Grok wrapper (`readTurnWatchdogSettings`) |
| `grok.turn_watchdog_abort_grace_ms` | integer | 1..2147483647 | 3000 | Grok wrapper (`readTurnWatchdogSettings`) |
| `claude_code.turn_watchdog_inactivity_ms` | integer | 60000..2147483647 | 1800000 | Claude wrapper (`resolveTurnWatchdogSettings`) |
| `claude_code.turn_watchdog_abort_grace_ms` | integer | 1..2147483647 | 60000 | Claude wrapper (`resolveTurnWatchdogSettings`) |
| `codex.turn_watchdog_inactivity_ms` | integer | 60000..2147483647 | 1800000 | Codex wrapper (`resolveTurnWatchdogSettings`) |
| `codex.turn_watchdog_abort_grace_ms` | integer | 1..2147483647 | 60000 | Codex wrapper (`resolveTurnWatchdogSettings`) |
| `antigravity.turn_watchdog_inactivity_ms` | integer | 60000..2147483647 | 1800000 | Antigravity wrapper (`resolveTurnWatchdogSettings`) |
| `antigravity.turn_watchdog_abort_grace_ms` | integer | 1..2147483647 | 60000 | Antigravity wrapper (`resolveTurnWatchdogSettings`) |
| `antigravity.tool_timeout_ms` | integer | 1000..2147483647 | 600000 | Antigravity wrapper (`resolveTurnWatchdogSettings`) |
| `antigravity.epoch_idle_ms` | integer | 1000..2147483647 | none | none: obsolete, accepted and ignored |
| `permission_timeout_ms` | integer | 1..2147483647 | none (wait for the operator) | every wrapper (`parseConfig`) |
| `codex.approval_axis` | boolean | `true` / `false` | `false` | Codex wrapper (`flagArgument`) |
| `server_url` | string | `ws://` or `wss://` URL | required | the runner |
| `log_phoenix_heartbeats` | boolean | `true` / `false` | `false` | the runner at startup |

**Deprecated variables.** The variables below still override their key. Each logs a deprecation warning
and will be removed in a later release. Any other variable named after a key
above is no longer read, by the runner or by a wrapper, and is ignored even
when its value is invalid.

Precedence is variable, then `runner.config.json`, then the default. The
runner does not copy a variable into the wrapper config: when a variable is
set (not undefined and not the empty string), the runner relays nothing for
that key and the wrapper reads the inherited variable through its own reader.
At startup, the runner validates variables for enabled engines with the
wrapper's own grammar. An invalid value (including whitespace alone) stops
startup and identifies the variable. Variables for disabled engines are ignored.
The runner warns when a variable hides a file value.

| Variable | Config key | Precedence |
| --- | --- | --- |
| `KAOIRO_GROK_TURN_WATCHDOG_INACTIVITY_MS` | `grok.turn_watchdog_inactivity_ms` | variable > file > default |
| `KAOIRO_GROK_TURN_WATCHDOG_ABORT_GRACE_MS` | `grok.turn_watchdog_abort_grace_ms` | variable > file > default |
| `KAOIRO_CLAUDE_TURN_WATCHDOG_INACTIVITY_MS` | `claude_code.turn_watchdog_inactivity_ms` | variable > file > default |
| `KAOIRO_CLAUDE_TURN_WATCHDOG_ABORT_GRACE_MS` | `claude_code.turn_watchdog_abort_grace_ms` | variable > file > default |
| `KAOIRO_CODEX_TURN_WATCHDOG_INACTIVITY_MS` | `codex.turn_watchdog_inactivity_ms` | variable > file > default |
| `KAOIRO_CODEX_TURN_WATCHDOG_ABORT_GRACE_MS` | `codex.turn_watchdog_abort_grace_ms` | variable > file > default |
| `KAOIRO_ANTIGRAVITY_TURN_WATCHDOG_INACTIVITY_MS` | `antigravity.turn_watchdog_inactivity_ms` | variable > file > default |
| `KAOIRO_ANTIGRAVITY_TURN_WATCHDOG_ABORT_GRACE_MS` | `antigravity.turn_watchdog_abort_grace_ms` | variable > file > default |
| `KAOIRO_ANTIGRAVITY_TOOL_TIMEOUT_MS` | `antigravity.tool_timeout_ms` | variable > file > default |
| `KAOIRO_ANTIGRAVITY_EPOCH_IDLE_MS` | `antigravity.epoch_idle_ms` | variable > file |
| `KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS` | `permission_timeout_ms` | variable > file > default |
| `KAOIRO_CODEX_APPROVAL_AXIS` | `codex.approval_axis` | set variable beats file; only `1` or file `true` is global, else the persona list |
| `KAOIRO_RUNNER_SERVER_URL` | `server_url` | variable > file |
| `KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS` | `log_phoenix_heartbeats` | variable > file > default |

The turn watchdog interrupts a turn whose SDK stream has been silent for
`turn_watchdog_inactivity_ms`, then stops the wrapper if the interrupt has not
ended the turn within `turn_watchdog_abort_grace_ms`. A variable for it is read
with a digits-only grammar (`"1e3"` is rejected); the permission timeout
variable uses `Number()` (`"1e3"` is accepted). Whitespace-only values are
invalid for every numeric variable. What each Claude scheduler key controls is
in [Wrapper configuration](wrapper.md).

`antigravity.tool_timeout_ms` is the absolute bound on one Antigravity tool
step. `antigravity.epoch_idle_ms` is obsolete: the runner still checks the key
and its variable (digits-only, 1000..2147483647) and relays the key, but the
Antigravity wrapper ignores it, because no `agy` process outlives its prompt
([ADR-0078](../../adr/0078-antigravity-over-acp.md)). `server_url` and `log_phoenix_heartbeats` are acted on
by the runner itself and are never relayed to a wrapper.

## Codex home

`CODEX_HOME` in `runner.env` selects the Codex state directory (auth, sessions,
state databases) for the whole runner. It is an environment variable, not a
`runner.config.json` key: the runner, Codex wrappers and the
`codex app-server` child retain it for state and resume. Claude Code and
Antigravity wrapper children receive an environment without it. Codex shell
tools receive a separate private home through `shell_environment_policy.set`.
The runner removes that tool home when its wrapper exits. The value is read
once at startup (restart the runner after changing it).

- Unset or empty means `~/.codex`, as for the Codex CLI itself.
- It must be an absolute path of an existing directory. Otherwise the runner
  logs `runner: error — CODEX_HOME=... ; Codex launches are refused until it is
  fixed` at startup and refuses every Codex launch (spawn, restart, reset,
  switch and crash relaunch) with a `runner: codex launch refused for <agent>`
  line; other engines are unaffected. A refused spawn, resume, switch or restart
  is reported to the server as a failed result (`error`, under the command's
  request id, so a restart's planned-downtime window is closed and the running
  wrapper stays). A refused crash relaunch has no command to answer: the agent
  stays offline and the journal line is the only signal.
- The directory is checked at every launch, so creating a missing directory
  needs no restart; changing the value does (it is read at startup).
- The runner logs `runner: codex home=<path>` at startup and each Codex wrapper
  logs `codex: home=<path>`.
- Readers: the runner's resume scan (`sessions.ts`) and the wrapper's rollout
  readers (`rollout.ts`) resolve the directory through `codexHome()`
  (`wrapper/codex/src/codex_home.ts`); no other source file may spell the
  default path (a test scans for it).

Operator procedure, verification and rollback:
[Codex home for production](../../operations/codex-home.md).

## Codex backend

Codex uses `app-server`. Omit `codex.backend` or specify `"app-server"`.
Explicit `"exec"` is rejected at runner startup. Direct wrapper
configuration rejects `codex_backend: "exec"` too. The refusal explains the
pre-retirement preparation procedure. Startup rejects the entire runner, including
other engines and hosts whose `capabilities` excludes Codex. There is no warning-only release,
automatic conversion, fallback, reset, or cross-backend resume.

The runner relays only its local selection as `codex_backend`; environment
variables, command-line backend flags, dashboard selectors, spawn payloads and
resume snapshots cannot select a backend. Wrapper lifetimes use the backend
selected at runner startup.

To restart a Codex peer in a new session, use the dashboard reset or launch
controls; no backend-switching CLI remains. See
[Codex backend retirement](../../operations/codex-backend-switch.md).

### Codex backend selection

Only omitted or `"app-server"` is supported. `auth_mode: "apikey"` remains
accepted; account model/effort defaults and credential lifecycle under API-key
authentication are unmeasured. A local provider with an explicit model does not
establish them.

## Codex configuration

`runner.config.json`'s `codex` block passes Codex-engine-specific settings.

- `auth_mode` (`"chatgpt"` / `"apikey"`) — explicit declaration of the auth mode
  used for Codex catalog resolution. The runner does not run `codex doctor`.
  When Codex is enabled and `auth_mode` is omitted, the runner resolves
  `"unknown"` and logs a guidance warning: the standard Codex model catalog is
  empty while any declared `codex.extra_models` remain. To advertise the
  standard catalog, set `"apikey"`, or set `"chatgpt"` together with
  `chatgpt_plan`. Restart the runner to publish the catalog and use it for
  wrapper launches.
  This is only declarative metadata for catalog selection; the runner neither
  attaches nor modifies credentials, and never infers `auth_mode` from
  `chatgpt_plan`. A misdeclaration drifts the catalog from actual entitlements,
  causing explicit requests for unsupported models / efforts to fail loudly on
  the SDK side and fall back to the existing `switch_error` rollback.
- `chatgpt_plan` — operator-declared ChatGPT plan (used for catalog resolution;
  ignored under API-key auth).
- `extra_models` (`EngineModelInfo[]`, issue #292) — lets the operator
  declare a model kaoiro's curated catalog
  (`wrapper/codex/src/catalog.ts`, ADR-0035 H3) has not caught up with yet,
  without waiting for a kaoiro release. Only `value` is required; every
  field accepts only `EngineModelInfo`'s INPUT subset — `resolved_model`
  is upstream-derived metadata and is never read from config.
  `display_name` defaults to `value`; omitting `effort_levels` means no
  effort UI is offered (ADR-0035's "never infer an effort level" rule). A
  matching `value` overrides the curated catalog's entry; a new `value` is
  appended (`mergeExtraModels`). The same merge applies both to the
  runner's register (LaunchDialog) and to the wrapper's own catalog
  resolution (`ext.models` / effort-switch / `setModel`). This does not
  bypass entitlement — declaring a model the account cannot actually use
  still hits the SDK's usual 400/404, surfaced as the existing
  `switch_error` rollback (or a launch failure for a fresh spawn).

  ```json
  "extra_models": [
    { "value": "gpt-6-astra", "display_name": "GPT-6-Astra",
      "effort_levels": ["low", "medium", "high", "xhigh", "max", "ultra"],
      "default_effort": "low" }
  ]
  ```

- `internal_subagents` (boolean, default `true`) — whether Codex internal
  subagents may be spawned. A strict boolean (not merely truthy) where `true` is
  force-enable, `false` disables them, and omission yields the effective default
  of `true`.
  The wrapper always injects the effective value as `features.multi_agent` into
  the per-run config
  ([ADR-0038](../../adr/0038-codex-internal-subagents-toggle.md)).

**precedence**: the runner option is SoT and ranks **above** user-global Codex
config (`~/.codex/config.toml`, etc.). Because the effective value (= configured
?? true) is always written into the per-run config, the runner's intent takes
precedence regardless of global settings (only `false` actually disables, while
`true` / omission is also explicitly injected).

## Antigravity configuration

`runner.config.json`'s `antigravity` block passes Antigravity-engine-specific
settings (phase-34 Stage B6, issue #292).

- `auth` selects `google-cloud-adc`, `google-cloud-sign-in`, or `personal-sign-in`. An unrecognized value reports
  `engine_auth_invalid`; other engines keep running. Omission
  refuses Antigravity launches and selects the snapshot catalog. Set
  `AGY_ADC_AUTH=true` for ADC. If `GOOGLE_APPLICATION_CREDENTIALS` is set,
  it must name a readable regular file. Otherwise the runner checks
  `~/.config/gcloud/application_default_credentials.json`. All three methods
  require HOME and refuse a nonempty `GEMINI_API_KEY`. Configure Cloud
  project sign-in only after selecting a Cloud project with Pay As You Go.
  Personal sign-in requires the subscriber's own CLI profile and refuses
  `AGY_ADC_AUTH=true` or a nonempty `GOOGLE_APPLICATION_CREDENTIALS`.
  A personal sign-in launch also starts the wrapper's usage read
  ([ADR-0081](../../adr/0081-antigravity-usage-read.md)); no other setting
  controls it.
  At startup the runner extracts `AGY_ADC_AUTH` and
  `GOOGLE_APPLICATION_CREDENTIALS` from its process environment and injects
  them only into Antigravity processes (the Antigravity wrapper, `agy`, and
  tools `agy` runs); other wrappers and non-Antigravity probes do not inherit
  either variable. This stops environment-based ADC discovery by other
  engines, does not prevent default-location lookup when
  `~/.config/gcloud/application_default_credentials.json` exists under the
  runner home, and is not a same-OS-user confidentiality boundary (credential
  files and `/proc/<pid>/environ` on Linux remain readable to that user).
  When avoiding default-location lookup by other agents, prefer an explicit
  `GOOGLE_APPLICATION_CREDENTIALS` path outside the default ADC location with
  the runner home's user ADC file absent (a recommendation, not an
  access-control guarantee).
  See [authentication setup](../../operations/runner-install.md#antigravity-authentication).
- `cli_path` is an optional absolute path to `agy`. It is used unchanged for
  the model probe, hook registration, and every Antigravity turn. When it is
  absent, the runner searches only absolute directories in its own `PATH`.
  A bad explicit path never falls back to `PATH`; a newly spawned Antigravity
  wrapper is refused while existing wrappers retain their launch snapshot.
- `probe_timeout_ms` is an optional integer from 1000 through 120000, with a
  default of 30000. It bounds only `agy models` and `/hooks` probes, not a
  model turn or permission deadline. `KAOIRO_NODE` selects Node for runner
  helpers and is unrelated to this executable path.
- `pre_tool_use_guards` is a retired key. Like other unknown keys it is
  silently ignored without validation; it does not configure a guard. Register
  an operator guard as a hook in `agy`'s own user-level hooks file instead
  ([Operator guards](../engines/antigravity-tools-permissions.md#operator-guards)).
  An older runner may reject a malformed value after a rollback; use a
  configuration accepted by the target release.

- `extra_models` (`EngineModelInfo[]`) — the same operator-declaration
  mechanism as Codex's `extra_models` above, reusing the identical
  `parseExtraModels` / `mergeExtraModels` helpers: lets the operator
  declare a model that the register-time `agy models` probe (or the static
  snapshot from `antigravityCatalogSnapshot()`) does not yet return,
  without waiting for a kaoiro release. Only `value` is required; every field accepts only
  `EngineModelInfo`'s INPUT subset — `resolved_model` is upstream-derived
  metadata and is never read from config. `display_name`
  defaults to `value`; omitting `effort_levels` means no effort UI is
  offered (ADR-0035's "never infer an effort level" rule, which this
  engine follows too even though Antigravity itself has no effort switch
  today). A matching `value` overrides the resolved base catalog's entry;
  a new `value` is appended. The same merge applies both to the runner's
  register (LaunchDialog) and to the wrapper's own catalog (`ext.models`,
  `setModel`), and is re-applied on every live probe refresh so a
  refreshed catalog does not silently drop a declared model.

  ```json
  "antigravity": {
    "extra_models": [
      { "value": "gemini-4-nova", "display_name": "Gemini 4 Nova" }
    ]
  }
  ```

- `max_sandbox` (`"read-only" | "workspace-write" | "danger-full-access"`),
  `max_approval` (`"untrusted" | "on-request" | "local" | "never"`), and
  `max_network_access` (boolean) are host-local runtime permission-switch
  ceilings ([ADR-0057](../../adr/0057-antigravity-adapter.md) F4c Stage B0,
  issue #359). Each optional axis caps how far a server-originated
  `set_permission` may widen this agent's cell beyond its launch value. An
  absent axis defaults to the launch value (`sandbox` / `network_access`) or
  `permissive_max(launch, "local")` (`approval`). A ceiling narrower than the
  launch value is a contradiction and is rejected at spawn. Relayed to the
  wrapper as `WrapperConfig.max_sandbox` / `max_approval` /
  `max_network_access`.

  ```json
  "antigravity": {
    "max_sandbox": "workspace-write",
    "max_approval": "on-request",
    "max_network_access": false
  }
  ```

The runner resolves the executable at startup. After repairing it, restart the
runner to probe again. A fallback catalog preserves model choices. Verify that
the next wrapper can launch.

## Grok runner configuration

Add `grok` to capabilities to expose its launch catalog, which the runner
reads at register time from a short-lived Grok `initialize` (see the
[launch catalog](../engines/grok-acp.md#launch-catalog)). The `grok`
block supports `turn_watchdog_inactivity_ms` and `turn_watchdog_abort_grace_ms`
through the same behaviour registry; deprecated environment overrides are
`KAOIRO_GROK_TURN_WATCHDOG_INACTIVITY_MS` and
`KAOIRO_GROK_TURN_WATCHDOG_ABORT_GRACE_MS`. The Grok CLI must be on PATH.
Session enumeration and the resume existence check run a short-lived Grok
over ACP `session/list` (see the
[Grok engine reference](../engines/grok-acp.md#cold-resume-and-session-discovery)).

## Muse runner configuration

Add `muse` to capabilities to expose the Muse engine. The Muse
Code CLI must be on PATH and logged in (`muse login`). The runner loads the
[launch catalog](../engines/muse-acp.md#launch-model-and-effort) at startup.
The wrapper passes the operator's environment through
unchanged. Two environment variables are read by the Muse wrapper
itself: `KAOIRO_MUSE_TURN_WATCHDOG_INACTIVITY_MS` and
`KAOIRO_MUSE_TURN_WATCHDOG_ABORT_GRACE_MS` (same ranges and defaults as
the Grok pair), and `KAOIRO_MUSE_TRUST_WORKSPACE` opts in to launching
with `--trust-workspace` (off by default; see the
[Muse engine reference](../engines/muse-acp.md)). Session enumeration
and the resume existence check run a short-lived `muse acp` over ACP
`session/list`, sharing the Grok probe's tracking and teardown.

### External engines

See the [OpenCode example](../engines/opencode-acp.md) for an opt-in ACP
wrapper built from a checkout.

Register a trusted local executable with an optional `external_engines` array:

```json
{"external_engines":[{"id":"sample-engine","command":["/usr/bin/python3","/opt/example engines/sample.py"]}]}
```

Each row accepts exactly `id` and `command`. The ID starts with a lowercase
ASCII letter, contains only lowercase letters, digits or hyphens, and is at
most 64 bytes. Bundled IDs and `claude` are reserved. The first argv element
must be an absolute executable path. No shell or PATH lookup is involved.
Fixed arguments retain their boundaries, including empty strings.

With no explicit `capabilities`, the runner selects bundled engines and up
to 16 valid external rows in file order. An explicit capability list also
filters external rows **before execution**. A capability alone supplies no
command. Duplicates disable every row with that ID. A bad row or declaration
is reported by ID (or array index) and omitted. An invalid configuration
file still fails validation. Discovery occurs once at startup. Restart to
add, edit or repair a command. Catalog refresh and reconnect reuse the startup
declarations. See the [launch contract](../protocol/launch-contract.md).
