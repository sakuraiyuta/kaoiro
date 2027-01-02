---
title: "Runner configuration"
status: implemented
last_updated: 2027-01-03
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
Set `server_url` in `runner.config.json`; it is the only connection target
(see below).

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

`KAOIRO_RUNNER_SERVER_URL` is no longer read: the runner and the update
preflight connect to `server_url` in `runner.config.json` even when the
variable is set, and nothing is logged about it. A host that still relies on
the variable connects to the file's URL, and sends its token there, so put the
intended destination in `server_url` and remove the variable. Wrappers receive
the URL derived from `server_url`. See
[Runner install](../../operations/runner-install.md).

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
successful replies by default. Other transport / reconnect / error / control
messages continue to be emitted as before. Set `"log_phoenix_heartbeats": true`
in `runner.config.json` only when the heartbeats are required for
connection-level investigation. The change takes effect at the next runner
start. For temporary dogfood investigation, set the key in the generated
`runner/runner.config.json` before launching `scripts/dogfood.sh`; the log then
goes to `tmp/dogfood-logs/runner.log`. The variable
`KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS` is no longer read.

The wire log has two sorts of lines. A `push` or `receive` line is about one
message: its topic, its event, its refs if it has any, and its payload. A
`transport` or `channel` line is about the connection: a short text, and a
payload if Phoenix gives one.

```text
runner: phoenix push: runner:my-host sessions (5, 8) {"version":"0","host_id":"my-host","sessions":"<12 items>"}
runner: phoenix receive: runner:my-host stop  {"version":"0","agent_id":"my-host.a"}
runner: phoenix transport: close {}
runner: phoenix channel: error runner:my-host {"source":"transport","reason":"connection_closed"}
```

In a payload, ids and settings are written as they are, up to 256 characters
each. They are known by the name of their field, at any depth. All other text is
written as its size, such as `"initial_prompt":"<812 bytes>"`: instructions,
session summaries, display names, tokens, and the text of events and fields that
the runner does not know. Text that a client puts under the name of an id or a
setting is still written, also inside an object in one of these fields. The
comment of `createPhoenixWireLogger` in `runner/src/transport.ts` has the exact
rule.

The log keeps field names of 1 to 40 ASCII letters or underscores. It writes
other names as `?`. Each object keeps only the last such field under `?`,
independently of other objects on the same line.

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

`KAOIRO_MUSE_TRUST_WORKSPACE` decides for every Muse agent on the host whether
kaoiro passes Muse [trust in its folder](../engines/muse-acp.md), which kaoiro's
tools need. Unset, `1`, `true`, `yes` and `on` pass it. `0`, `false`, `no` and
`off` do not. Any other value, even an empty one, does not either and logs a
warning. Set it in the service's `runner.env`; after a change, restart the runner,
then the Muse agents. For `scripts/dev.sh` and `scripts/dogfood.sh`, export it:
their `runner/runner.env` holds only the token.
The service launcher reads `runner.env` each time it starts the runner.
The standalone trial turns it on only for a start whose setup record trusts the
exact shared folder ([standalone trial](../deployment/standalone-trial.md#engine-selection)).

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
| `claude_code.pending_receipt_root_timeout_ms` | integer | 1..60000 | 30000 (a resume note after compaction uses at least 30000, also when this is shorter) | Claude wrapper (`parseConfig`) |
| `claude_code.urgent_overtake_limit` | integer | 1..64 | 2 | Claude wrapper (`parseConfig`) |
| `claude_code.folds_per_turn` | integer | 1..64 | 3 | Claude wrapper (`parseConfig`) |
| `grok.turn_watchdog_inactivity_ms` | integer | 60000..2147483647 | 1800000 | Grok wrapper (`readTurnWatchdogSettings`) |
| `grok.turn_watchdog_abort_grace_ms` | integer | 1..2147483647 | 3000 | Grok wrapper (`readTurnWatchdogSettings`) |
| `claude_code.turn_watchdog_inactivity_ms` | integer | 60000..2147483647 | 1800000 | Claude wrapper (`resolveTurnWatchdogSettings`) |
| `claude_code.turn_watchdog_abort_grace_ms` | integer | 1..2147483647 | 60000 | Claude wrapper (`resolveTurnWatchdogSettings`) |
| `codex.turn_watchdog_inactivity_ms` | integer | 60000..2147483647 | 1800000 | Codex wrapper (`resolveTurnWatchdogSettings`) |
| `codex.turn_watchdog_model_wait_ms` | integer | 60000..2147483647 | 300000 | Codex wrapper, capped by its general inactivity limit |
| `codex.turn_watchdog_abort_grace_ms` | integer | 1..2147483647 | 60000 | Codex wrapper (`resolveTurnWatchdogSettings`) |
| `antigravity.turn_watchdog_inactivity_ms` | integer | 60000..2147483647 | 1800000 | Antigravity wrapper (`resolveTurnWatchdogSettings`) |
| `antigravity.turn_watchdog_abort_grace_ms` | integer | 1..2147483647 | 60000 | Antigravity wrapper (`resolveTurnWatchdogSettings`) |
| `antigravity.tool_timeout_ms` | integer | 1000..2147483647 | none | Antigravity wrapper (`resolveTurnWatchdogSettings`) |
| `antigravity.epoch_idle_ms` | integer | 1000..2147483647 | none | none: obsolete, accepted and ignored |
| `permission_timeout_ms` | integer | 1..2147483647 | consumer-specific (see below) | every wrapper (`parseConfig`) |
| `codex.approval_axis` | boolean | `true` / `false` | `false` | Codex wrapper |
| `server_url` | string | `ws://` or `wss://` URL | required | the runner |
| `log_phoenix_heartbeats` | boolean | `true` / `false` | `false` | the runner at startup |

No environment variable overrides these keys. The runner and the wrappers do
not read these variables and ignore them even when their values are invalid:
`KAOIRO_CLAUDE_{YIELD_CLAIM_TIMEOUT_MS,PENDING_RECEIPT_ROOT_TIMEOUT_MS,URGENT_OVERTAKE_LIMIT,FOLDS_PER_TURN}`,
`KAOIRO_{CLAUDE,CODEX,ANTIGRAVITY,GROK}_TURN_WATCHDOG_{INACTIVITY,ABORT_GRACE}_MS`,
`KAOIRO_ANTIGRAVITY_TOOL_TIMEOUT_MS`, `KAOIRO_ANTIGRAVITY_EPOCH_IDLE_MS`,
`KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS`, `KAOIRO_CODEX_APPROVAL_AXIS`,
`KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS` and `KAOIRO_RUNNER_SERVER_URL`. Muse's
`KAOIRO_MUSE_TURN_WATCHDOG_*` variables are still read: the runner has no Muse
watchdog key, so they are the only way to set Muse's watchdog for a runner
launch. A directly launched Muse wrapper's launch-file fields take precedence
over them.

The turn watchdog interrupts a turn whose SDK stream has been silent for
`turn_watchdog_inactivity_ms`, then stops the wrapper if the interrupt has not
ended the turn within `turn_watchdog_abort_grace_ms`. Codex labels a settled
watchdog interruption `watchdog_interrupted` in the peer notice and result.
For Codex, the model-wait limit starts after the turn is acknowledged and
applies while no protected item, synchronous hook, or operator dialog is
open. Its five-minute default also applies when the general inactivity limit
was explicitly set higher. Set `codex.turn_watchdog_model_wait_ms` to allow
a longer model wait, up to the general limit. A healthy turn can reach this
limit if it produces no accepted progress. The Codex startup settings line
shows the capped model-wait value. Its source identifies whether the
model-wait field was set explicitly (`config`) or omitted (`default`).
Other engines use their general inactivity limit throughout the active turn.

Time in which the turn itself waits for the operator, with an approval or a
question open, does not count in Claude Code, Codex, Grok and Muse. When the last
open one ends, the full limit starts again. Antigravity
still counts both: once such a turn has been silent for the general inactivity limit, the
watchdog requests its interruption, and the open request ends with the turn. On any
engine another deadline can come first: one of the request itself
(`permission_timeout_ms` below, or that of a
[session reset](../inter-agent/session-tools.md#request_session_reset-phase-28-c2)).
Where the wait does not count, an engine that hangs during it is noticed only
after somebody answers, interrupts or terminates the agent, and so is a tool
that hangs beside it. In Claude Code an interrupt request makes the time of
the waits that are open at that moment count again, because a hung engine
never ends them ([issue #2265](https://github.com/sakuraiyuta/kaoiro/issues/2265)).
A hung Codex process, or a hung bridge between it and the wrapper, also cannot
say that it gave up on a question. The question then stays open, and an answer
can be confirmed without reaching the model. Interrupt the turn to close it,
and have the agent ask again.

Losing the connection to the server does not by itself cancel an open request,
but its deadlines and the limits above go on. If it is still open when the
agent reconnects, it is shown again and has to be answered then: an answer
sent while the agent was disconnected is lost. If the server does not come
back, stop the agent on its host.

The same values also bound other waits of the same engine: the inactivity value
bounds the Claude wait for a resume receipt, an unconfirmed Antigravity delivery and Grok's
idle session; the abort grace bounds
an Antigravity operator interrupt and Grok's close after its own cancel (at
most 3 s). What each Claude scheduler key controls is in
[Wrapper configuration](wrapper.md).

When `permission_timeout_ms` is absent, each consumer applies its own default:
permission requests of Claude Code, Antigravity, Grok and Muse and Codex
app-server approvals wait without a deadline of their own, though the turn
watchdog of Antigravity can end one as described above; the Codex bridge gate waits at
most 300 s; Grok and Muse session-reset approvals keep their own cap. Questions
to the operator also have no deadline of their own. Codex wants a limit for the
[tool call that asks](../engines/codex-app-server-session.md#the-question-tool):
kaoiro sets seven days. In Grok, Muse and Antigravity a question closes, without an
answer, when the engine gives up on its call, by ending the request or by cancelling it.

How long they wait for a call was measured: 300 s in Muse Code 1.5.5, about 300 s in
Grok Build 2.0.21 and 180 s in Antigravity 1.6.7. Grok Build 1.0.52 documents 6,000 s
([issue #2311](https://github.com/sakuraiyuta/kaoiro/issues/2311)).

`antigravity.tool_timeout_ms` is the absolute bound on one Antigravity tool
step. Without it, no step ends for its length alone, and the inactivity
timeout still applies. Set `1800000` to keep the former default. A new
Antigravity session is told the limit that applies when it is created. After a
change and a runner restart the watchdog uses the current setting at once, but a
resumed session still states the limit resolved when it was created until the agent
starts a new session, for example a new agent or a session reset with mode
`new` ([system-prompt equivalent](../../architecture/antigravity-adapter.md#system-prompt-equivalent-persona-personality-injection)).
`antigravity.epoch_idle_ms` is obsolete: the runner still checks the key
(1000..2147483647) and relays it, but the Antigravity wrapper ignores it, because no `agy` process outlives its prompt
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
- `chatgpt_plan` — operator-declared ChatGPT plan. It selects the curated
  catalog used under ChatGPT auth until the runner has read the account's live
  `model/list` catalog, and whenever that read fails without an earlier live
  list ([ADR-0083](../../adr/0083-codex-live-model-catalog.md)). It does not
  filter a live list, and it is ignored under API-key auth.
- `extra_models` (`EngineModelInfo[]`, issue #292) — lets the operator
  declare a model that the advertised catalog (the live `model/list` list or
  the curated `wrapper/codex/src/catalog.ts`) lacks, such as a hidden one,
  without waiting for a kaoiro release. Only `value` is required; every
  field accepts only `EngineModelInfo`'s INPUT subset — `resolved_model`
  is upstream-derived metadata and is never read from config.
  `display_name` defaults to `value`; omitting `effort_levels` means no
  effort UI is offered (ADR-0035's "never infer an effort level" rule). A
  matching `value` overrides the advertised catalog's entry; a new `value` is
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

- `internal_subagents` (optional boolean) — override Codex sub-agent selection
  on subsequent launches. Omit it to use Codex's configuration and model
  catalog. `true` overrides `[features] multi_agent`, and
  `[agents] enabled = false` can still disable sub-agents. `false` disables
  sub-agents on both new and resumed threads. See
  [ADR-0038](../../adr/0038-codex-internal-subagents-toggle.md) for version
  selection and the effect of Codex's own settings.

## Antigravity configuration

`runner.config.json`'s `antigravity` block passes Antigravity-engine-specific
settings (phase-34 Stage B6, issue #292).

- `auth` selects `google-cloud-adc`, `google-cloud-sign-in`, `personal-sign-in`,
  or `gemini-api-key`. An unrecognized value reports
  `engine_auth_invalid`; other engines keep running. Omission
  refuses Antigravity launches and selects the snapshot catalog. Set
  `AGY_ADC_AUTH=true` for ADC. If `GOOGLE_APPLICATION_CREDENTIALS` is set,
  it must name a readable regular file. Otherwise the runner checks
  `~/.config/gcloud/application_default_credentials.json`. All four methods
  require HOME and refuse a nonempty `GEMINI_API_KEY` (`"unset GEMINI_API_KEY (use antigravity.api_key_file instead)"`
  when `auth` is `gemini-api-key`). Note: if `GEMINI_API_KEY` is accidentally
  set in the runner's startup environment, Antigravity refuses to launch or probe
  while sibling engines and `ExternalEngines.discover` continue with inherited
  process env. Configure Cloud project sign-in only after selecting a Cloud
  project with Pay As You Go. Personal sign-in requires the subscriber's own CLI
  profile and refuses `AGY_ADC_AUTH=true` or a nonempty
  `GOOGLE_APPLICATION_CREDENTIALS`. Gemini API key launches require
  `antigravity.api_key_file`, refuse `AGY_ADC_AUTH=true` and nonempty
  `GOOGLE_APPLICATION_CREDENTIALS`. kaoiro never puts the key in the wrapper's
  or a probe's environment (probes use `--settings '{"modelProvider":"gemini"}'`
  and fixed dummy `kaoiro-probe-dummy`), but during a conversation `agy` exports
  it to the commands, hooks and MCP servers it starts
  ([warning](../../operations/runner-install.md#antigravity-authentication)).
  If `GOOGLE_GEMINI_BASE_URL` is set in the runner environment, `agy` sends the
  key to that address, even over plain HTTP. The runner does not check this
  variable, so leave it unset. The other three auth methods refuse a
  configured `api_key_file`. A personal sign-in launch also starts the wrapper's
  usage read ([ADR-0081](../../adr/0081-antigravity-usage-read.md)); no other
  declaration starts it.
  At startup the runner extracts `AGY_ADC_AUTH` and
  `GOOGLE_APPLICATION_CREDENTIALS` from its process environment and injects
  them only into Antigravity processes (the Antigravity wrapper, `agy`, and
  tools `agy` runs); other wrappers and non-Antigravity probes do not inherit
  either variable. The runner logs the extracted variable names once at startup,
  without their values or credential paths, even on Antigravity-only hosts.
  No notice is emitted when neither variable is present. This is a current
  restriction under review in
  [issue #1706](https://github.com/sakuraiyuta/kaoiro/issues/1706).
  `AGY_ADC_AUTH` is Antigravity-only. Other engines, including those using
  Vertex, must rely on their own credential discovery; kaoiro does not promise
  which ADC sources an engine supports. The runner does not prevent
  default-location lookup when
  `~/.config/gcloud/application_default_credentials.json` exists under the
  runner home, and is not a same-OS-user confidentiality boundary (credential
  files and `/proc/<pid>/environ` on Linux remain readable to that user).
  Choose whether to keep the runner user's default ADC file:

  - If another engine needs that file, provision it for that engine's supported
    discovery method. Other engines and tools running as the same OS user may
    also discover and read it.
  - To avoid other engines discovering the Antigravity key at the default
    location, use an explicit `GOOGLE_APPLICATION_CREDENTIALS` path outside
    that location and leave the default ADC file absent. Other engines then
    cannot authenticate through that file; this does not rule out other
    engine-supported authentication methods.

  These are alternative file-placement choices, not an access-control guarantee.
  See [authentication setup](../../operations/runner-install.md#antigravity-authentication).
- `api_key_file` is an optional non-empty absolute path without NUL, required
  when `auth` is `gemini-api-key` and refused otherwise. It must name a
  user-owned `0600` regular file (not a symlink, FIFO, or directory; size
  `1..4096` bytes) containing one single-line API key. The runner validates the
  descriptor before stopping an existing wrapper on launch/restart/switch/reset
  and relays only the path to the wrapper via `WrapperConfig.antigravity_api_key_file`.
  The standalone trial's setup writes both fields and the file
  ([Gemini API key for Antigravity](../deployment/standalone-trial.md#gemini-api-key-for-antigravity)).
- `cli_path` is an optional absolute path to `agy`. It is used unchanged for
  the model probe, hook registration, and every Antigravity turn. When it is
  absent, the runner searches only absolute directories in its own `PATH`.
  A bad explicit path never falls back to `PATH`; a newly spawned Antigravity
  wrapper is refused while existing wrappers retain their launch snapshot.
  The standalone trial ignores this key and uses the build that its setup
  placed, also without a `PATH` fallback.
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
  `max_network_access`. In the standalone trial the relayed ceiling is the
  trial's one setting whatever these allow; a narrower one still refuses
  the launch ([standalone trial](../deployment/standalone-trial.md#antigravitys-one-setting)).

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
through the same behaviour registry. The Grok CLI must be on PATH.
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
the Grok pair), and `KAOIRO_MUSE_TRUST_WORKSPACE` can withhold
`--trust-workspace` (passed by default; see the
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
