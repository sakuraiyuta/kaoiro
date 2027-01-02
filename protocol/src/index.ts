// kaoiro shared protocol types (TS source of truth).
//
// The on-the-wire envelope and the wrapper init contract, spoken by every
// wrapper variant (Claude/codex/...) and the runner. Mirrors
// docs/specs/protocol.md and the related ADRs. SDK-coupled and adapter-internal
// types stay in each wrapper, not here.

export * from "./work.js";
export * from "./delivery-policy.js";
import type { DeliveryPolicyView, InFlightDefaults, LaunchDeliveryPolicyMetadata } from "./delivery-policy.js";
import type { DeliveryAuthority, DeliveryIntent, DeliveryModes, WorkControl, WorkControlResult, WorkStamp } from "./work.js";

/** State set v0 (protocol.md), plus `sending` which a wrapper raises
 *  locally when it accepts an instruction (#32). `disconnected` is derived
 *  server-side and is therefore not handled by a wrapper. */
export type KaoiroState =
  | "idle"
  | "sending"
  | "thinking"
  | "tool_running"
  | "waiting_permission"
  | "waiting_question"
  | "waiting_input"
  | "done"
  | "error";

/** log payload kind (protocol.md). assistant=model speech, tool_use=tool
 *  call, tool_result=tool output, user=operator instruction echoed into the
 *  transcript (#31), system=session-level event the wrapper observed rather
 *  than anything either party said (context compaction, conversation reset —
 *  phase-28 A1 / #158). thinking is intentionally not relayed.
 *
 *  `system` is deliberately its own kind: relaying these as `assistant` would
 *  put wrapper-authored notices into the operator's "latest reply" timeline
 *  as though the model had said them. */
export type LogKind =
  | "assistant"
  | "tool_use"
  | "tool_result"
  | "user"
  | "system";

/** payload of a type="log" envelope (protocol.md). The fields present
 *  depend on `kind`; `truncated` flags wrapper-side size clipping. */
export interface LogPayload {
  kind: LogKind;
  text?: string;
  tool_name?: string;
  /** Links a tool_use to its tool_result so clients can pair them (#40).
   *  Present on tool_use / tool_result lines when the SDK supplied an id. */
  tool_use_id?: string;
  input?: Record<string, unknown>;
  output?: string;
  truncated?: boolean;
}

/** payload of a type="result" envelope (protocol.md): the turn's final
 *  reply, with is_error marking an error termination. The notice of unread
 *  instructions (issue #2289) also uses it, without being a turn's reply. */
export interface ResultPayload {
  text?: string;
  is_error?: boolean;
  /** Error termination subtype (issue #123). Codex also reports its own
   *  `watchdog_interrupted` cause. Set on error results only
   *  so the UI can differentiate max_turns / during_execution / max_budget /
   *  max_structured_output_retries. Wire-typed as a plain string here so
   *  this shared type stays SDK-agnostic; wrapper-side callers narrow to
   *  their ResultSubtype union. Absent on success. */
  error_subtype?: string;
  /** SDK error termination detail (issue #123): the free-form message the
   *  SDK returned alongside is_error (e.g. tool error text). Absent on
   *  success; may be omitted on error if the SDK provided no text. NOT
   *  masked or summarized (clipped only, protocol.md); the client should
   *  prefer `error_summary` for the primary display line and treat this as
   *  the optional detail-expansion (issue #287). */
  error_detail?: string;
  /** Machine-readable error class (issue #287), e.g. the SDK's own
   *  `authentication_failed` / `rate_limit` / ... enum. Set only when the
   *  wrapper's underlying SDK classified the failure at the API level, or
   *  by the wrapper itself as `auto_mode_unchecked` (issue #2257)
   *  (distinct from `error_subtype`, which is the turn-termination
   *  subtype); absent otherwise, including on success. Wire-typed as a
   *  plain string so an SDK enum value the wrapper does not yet recognize
   *  still round-trips instead of being dropped. */
  error_code?: string;
  /** Bounded, human-readable summary of `error_code` (issue #287). Built by
   *  the wrapper from a closed, wrapper-owned code/reason -> text table; NEVER a
   *  copy of raw SDK output, so the client may render it directly with no
   *  further masking/clipping. Present only alongside `error_code`, except in
   *  the notice of unread instructions (issue #2289). */
  error_summary?: string;
  /** Suggested recovery action for `error_code` (issue #287), e.g. for
   *  authentication failure: re-authenticate on the host and restart the
   *  session. Same closed-table provenance as `error_summary` — no raw SDK
   *  text. Present only when the wrapper has a hint for the code. */
  recovery_hint?: string;
}

/** Coarse subagent/workflow lifecycle status (ADR-0019 F3). Distinct from
 *  the wider status enum the SDK's own `task_updated` message carries
 *  (pending/running/completed/failed/killed/paused) — #170 review (実測
 *  2026-08-09、SDK 0.3.220) confirmed `task_notification` is reliably
 *  emitted on every exercised termination path, so the wire-facing status
 *  stays limited to this 4-value set; a `killed` SDK-side intermediate
 *  always surfaces here as `stopped`. */
export type TaskStatus = "running" | "completed" | "failed" | "stopped";

/** payload of a type="task" envelope (ADR-0047 F1-F4, issue #170).
 *  `kind` distinguishes lifecycle events sharing this one type (ADR-0047
 *  F1); `agent_id`/`task_id`/`task_type`/`status` are required on every
 *  kind (F2); the rest are optional progress meta present only when the
 *  originating SDK message carried them (F3). `task_type` is an open,
 *  extensible string (F4, initial values `subagent` | `workflow`) — the
 *  real SDK (0.3.220) emits its OWN internal vocabulary
 *  (`local_agent` / `local_workflow` / `local_bash` and possibly others,
 *  not verbatim `subagent`/`workflow`), relayed through unmodified per
 *  F4's "受信側は未知値を汎用表示へフォールバック" design — no renaming
 *  layer exists here. Deliberately excludes two SDK fields outside this
 *  enumerated set (host has them, does not wire them):
 *  `task_started.prompt` (the subagent's full instructions,
 *  content-bearing) and `task_notification.output_file` (a local
 *  filesystem path). */
export interface TaskPayload {
  kind: "started" | "updated" | "completed";
  agent_id: string;
  task_id: string;
  task_type: string;
  status: TaskStatus;
  subagent_type?: string;
  workflow_name?: string;
  description?: string;
  usage?: { total_tokens: number; tool_uses: number; duration_ms: number };
  last_tool_name?: string;
  summary?: string;
  skip_transcript?: boolean;
}

/** Wire-safe subset of Persona used in every network-facing type
 *  (Envelope, RunnerRegister, SpawnMessage, and any future wire shape). */
export interface WirePersona {
  id: string;
  name: string;
  sprite_set: string;
}

/** Flat build identity reported by a connected wrapper after channel join. */
export interface WrapperBuildInfoPayload {
  build_revision: string;
  build_dirty: boolean;
  build_version: string;
  build_channel: "dev" | "release";
  build_branch?: string;
}

/** Nested, allow-listed wrapper identity exposed by peer directory tools. */
export interface WrapperBuildIdentity {
  revision: string;
  dirty: boolean;
  version: string;
  channel: WrapperBuildInfoPayload["build_channel"];
  branch?: string;
}

/** Assigned persona (protocol.md / ADR-0003). Under the server-集約 SoT
 *  model (ADR-0029) the wrapper carries only the wire-safe identifiers;
 *  the personality prompt is fetched from the server via WS handshake,
 *  not the config file. */
export type Persona = WirePersona;

/** Wrapper init config. agent_id is a stable id, constant across restarts.
 *  server_url points the wrapper at the kaoiro server's wrapper socket
 *  (ws:// or wss://) and is required — the wrapper cannot open its SDK
 *  session without the server-pushed personality prompt (ADR-0029 F3
 *  fail-closed). Shared with the runner, which resolves it to spawn a
 *  wrapper (ADR-0023). */
export interface WrapperConfig {
  /** Optional executable used by the Claude or Codex engine. */
  engine_executable?: string;
  /** The wrapper's first turn. The runner writes it only into the launch file
   *  of the launch a `spawn` starts, never on a relaunch (ADR-0076). */
  initial_prompt?: string;
  /** The engine session this launch continues (ADR-0076). */
  resume_session_id?: string;
  recovery_checkpoint_path?: string;
  recovery_resume_kind?: "candidate";
  muse_persona_delivered?: boolean;
  in_flight_delivery_enabled?: boolean;
  agent_id: string;
  persona: Persona;
  /** Initial `display_name` (ADR-0050 D1, issue #209 D19/D20). Set by the
   *  server at spawn/restore time — the spawn custom name if the operator
   *  gave one, else `persona.name`'s value at that moment (created-time
   *  persistence: the wrapper's own copy never re-derives from `persona`
   *  again, so a later pack rename cannot silently change it). */
  display_name: string;
  server_url: string;
  /** Wrapper auth token, paired with agent_id on the server (ADR-0011). */
  server_token?: string;
  /** permission_request and operator-question no-response window before
   *  the default deny or cancellation (ADR-0011 / ADR-0022). Omitted = each
   *  consumer's default: no deadline for most, while the Codex bridge gate
   *  and the Grok and Muse session-reset approvals keep their own caps
   *  (docs/reference/configuration/runner.md). */
  permission_timeout_ms?: number;
  /** Turn watchdog: SDK silence tolerated before the turn is interrupted.
   *  Relayed from runner.config.json (issue #469); omitted = 30 minutes
   *  (Muse first reads its own environment variable). */
  turn_watchdog_inactivity_ms?: number;
  /** Codex model-wait inactivity limit, capped by the general limit. */
  turn_watchdog_model_wait_ms?: number;
  /** Turn watchdog: wait for the interrupt before the fail-stop. Omitted =
   *  the engine's default (60 seconds; Grok and Muse 3 seconds, Muse first
   *  reading its own environment variable). */
  turn_watchdog_abort_grace_ms?: number;
  /** Antigravity absolute bound on one tool step. Relayed to Antigravity
   *  wrappers only; omitted = no such bound. */
  antigravity_tool_timeout_ms?: number;
  /** Obsolete Antigravity idle-epoch lifetime. Relayed to Antigravity
   *  wrappers only, which accept and ignore it. */
  antigravity_epoch_idle_ms?: number;
  /** Global opt-in for the Codex approval axis; false is the same as absent. */
  approval_axis?: boolean;
  /** Claude phase-2 server claim wait. Omitted defaults to 2,000 ms. */
  yield_claim_timeout_ms?: number;
  /** Claude phase-2 wait for the root hook after the old result. */
  pending_receipt_root_timeout_ms?: number;
  /** Maximum consecutive urgent peer roots while ordinary peer input waits. */
  urgent_overtake_limit?: number;
  /** Maximum pushed fold batches reserved for one live Claude turn. */
  folds_per_turn?: number;
  /** Optional soft work-budget denominator as a percentage of the SDK's
   * authoritative context window. The Claude adapter defaults this to 60
   * when absent, then derives the actual token denominator from each
   * `getContextUsage().maxTokens` reading. Keeping the configured value as a
   * ratio, rather than a fixed token count, gives 1M- and 200k-token models
   * the same "natural break" semantics (issue #254). */
  context_work_budget_percent?: number;
  /** Initial SDK permission mode (#58). Omitted = `default`. The server may
   *  override this on join by pushing the last operator-persisted choice for
   *  this agent_id. `bypassPermissions` requires explicit config opt-in:
   *  the wrapper sets `allowDangerouslySkipPermissions: true` only when this
   *  field is `bypassPermissions` at startup; a mid-session switch INTO
   *  bypass via the dashboard fails closed unless the wrapper was started
   *  with it. */
  permission_mode?: PermissionMode;
  /** Tool-permission ceiling passed to the SDK as allowedTools. Local
   *  config only — cannot be widened from the server side
   *  (docs/reference/security/enforcement-boundaries.md). Omitted = the CLI's read-only default. */
  allowed_tools?: string[];
  /** Launch-time model pick relayed from SpawnMessage (ADR-0032 F4bc).
   *  Omitted = engine default. */
  model?: string;
  /** Launch-time effort pick relayed from SpawnMessage. */
  effort?: string;
  /** Bundled engines receive "launch" for explicit spawn picks. An
   *  applied snapshot supplies the effective pair instead (ADR-0014 F1).
   *  Prefer this source over inferring "config" from the transport. */
  model_source?: ModelSource;
  /** Provenance of `effort`, same semantics as `model_source`. */
  effort_source?: ModelSource;
  /** Runner-detected Codex auth context used to resolve the adapter catalog. */
  codex_auth_mode?: "chatgpt" | "apikey" | "unknown";
  /** Operator-declared ChatGPT plan. Ignored under API-key auth. */
  codex_chatgpt_plan?:
    | "free"
    | "go"
    | "plus"
    | "pro"
    | "prolite"
    | "promax"
    | "business"
    | "enterprise";
  /** Codex sub-agent override from codex.internal_subagents (ADR-0038 F2).
   * Omission delegates to Codex. True overrides features.multi_agent, and
   * false disables agents. */
  codex_internal_subagents?: boolean;
  /** Runner-local launch selection. Omitted = app-server; never sourced from spawn. */
  codex_backend?: "exec" | "app-server";
  /** Runner-owned private home for Codex agent tool shells. Never a server setting. */
  codex_tool_home?: string;
  /** Operator-declared extra models from `runner.config.json`'s
   *  `codex.extra_models` (issue #292), already merged by the runner's
   *  `buildRegister` into the launch catalog it advertises. Relayed here so
   *  the wrapper applies the SAME merge to its own catalog resolution
   *  (`resolveCodexCatalog`) — ext.models, effort-switch availability, and
   *  `setModel` validation must all recognise a declared model too, not
   *  only the register's launch-time list. Absent / empty = no declarations
   *  (a pre-#292 runner, or an operator who set none). */
  codex_extra_models?: EngineModelInfo[];
  /** Operator-declared extra models from `runner.config.json`'s
   *  `antigravity.extra_models` (issue #292), already merged by the
   *  runner's `buildRegister` into the launch catalog it advertises.
   *  Relayed here so the wrapper applies the SAME merge to its own catalog
   *  (`antigravityCatalogSnapshot()` / the live `agy models` probe result)
   *  — ext.models and `setModel` validation must both recognise a declared
   *  model too, not only the register's launch-time list. Absent / empty
   *  = no declarations (a pre-#292 runner, or an operator who set none). */
  antigravity_extra_models?: EngineModelInfo[];
  /** Runner-local resolved Antigravity executable. This is never supplied by
   * the server or dashboard. */
  antigravity_cli_path?: string;
  /** Runner-local 0600 Gemini API key file path for `gemini-api-key` auth.
   * Never supplied by the server or dashboard; the wrapper reads it per
   * turn and gives `agy` the key only in ACP `authenticate` `_meta.apiKey`.
   * `agy` then exports it to the processes it starts. */
  antigravity_api_key_file?: string;
  /** Timeout for Antigravity readiness probes only, in milliseconds. */
  antigravity_probe_timeout_ms?: number;
  /** Set by the runner only for a personal sign-in launch: the wrapper reads
   *  `agy usage --json` in the background to fill `ext.rate_limits` (issue
   *  #1340). Never supplied by the server or dashboard; absent means the
   *  wrapper starts no usage read. */
  antigravity_usage_read?: true;
  /** Claude-only: live-probed engine catalog snapshot from the runner's
   *  memory cache (ADR-0039 F9 追補). When set, the Claude adapter seeds
   *  its #models with this rich list instead of the ADR-0037 F1 single
   *  `default` bootstrap floor, so AgentDetail's model/effort switch is
   *  populated on the FIRST state_change — before the SDK's own
   *  supportedModels() runs (fresh-idle wrappers deferring Query
   *  construction never even reach that call). Absent = the wrapper falls
   *  back to `claudeBootstrapCatalog()`; the SDK's own catalog still
   *  overrides both once `#refreshSupportedModels()` succeeds. */
  claude_engine_catalog?: EngineModelInfo[];
  /** Codex-only: the runner's cached live `model/list` catalog
   *  (`projectCodexModelList`), before any merge (issue #1560, ADR-0083).
   *  The wrapper passes it to `resolveCodexCatalog` as `liveModels`, the
   *  same input the runner's register uses, so a new agent's model switch
   *  starts from the launch dialog's catalog. It is resolved once at start;
   *  a later refresh does not reach a running wrapper. Used only under
   *  ChatGPT auth. Absent = no live catalog yet; the wrapper resolves the
   *  curated plan catalog. */
  codex_engine_catalog?: EngineModelInfo[];
  /** Codex / Antigravity sandbox axis (ADR-0033 F3, ADR-0057 F4c); Claude
   *  ignores it. Omitted = "workspace-write". */
  sandbox?: PermissionAxesExt["sandbox"];
  /** Codex / Antigravity network toggle for workspace-write sandboxes. */
  network_access?: boolean;
  /** Antigravity-only launch approval axis (ADR-0057 F4c); Codex and
   *  Claude ignore it (Codex's approval is launch-fixed to "never" via
   *  `sandbox` alone, ADR-0033 F3). "on-failure" is rejected by the server
   *  / runner at spawn even though the type admits it (wire compatibility
   *  with the shared `PermissionAxesExt["approval"]` enum). Omitted =
   *  "on-request". */
  approval?: PermissionAxesExt["approval"];
  /** Per-axis runtime permission-switch ceiling (ADR-0057 F4c Stage B0,
   *  issue #359). Runner-resolved and relayed to the antigravity wrapper,
   *  which advertises them verbatim as
   *  `session_capabilities.permission_switch_axes` (source of truth) and
   *  re-checks fail-closed as the final gate before applying a
   *  server-originated `set_permission`. The runner resolves each ceiling
   *  from the operator's `antigravity.max_*` config and the launch value:
   *  an explicit ceiling narrower (less permissive) than the launch value
   *  is a contradiction and rejected at spawn; when the operator declares
   *  none, the default ceiling is `permissive_max(launch, "local")` for
   *  approval and the launch value itself for sandbox / network_access
   *  (no widening by default). Codex and Claude ignore these; absent on a
   *  legacy runner or non-antigravity engine (no advertised clamp). */
  max_sandbox?: PermissionAxesExt["sandbox"];
  max_network_access?: boolean;
  max_approval?: PermissionAxesExt["approval"];
  /** Resume snapshot relayed by the runner on a resume launch only
   *  (ADR-0014 F1 追補, phase-15 D8). Absent on fresh spawn. When present,
   *  the wrapper stamps it as ext.resume_snapshot and computes ext.resume_drift
   *  against the values it is enforcing this run. */
  resume_snapshot?: ResolvedSnapshotExt;
  /** Session-transition correlation id relayed from the spawn / restore /
   *  reset command that launched this wrapper (phase-27, #150). The wrapper
   *  echoes it verbatim in its channel join params so the server can tell
   *  "the connection this transition produced" from any other join — a
   *  session_id cannot, because a same-session resume reuses the old one.
   *  Absent on a legacy runner, in which case the server declines to
   *  activate the pending transition and omits the affected activity
   *  metadata; spawn / restore themselves are unaffected. */
  transition_id?: string;
}

/** Closed enum of SDK PermissionMode values (#58). Mirrors the SDK union
 *  type so the wrapper, server, and dashboard share one definition. The
 *  protocol package is types-only (no runtime exports); consumers that need
 *  the value list duplicate it locally (wrapper/core/src/persona.ts,
 *  agents_channel.ex). */
export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan"
  | "dontAsk"
  | "auto";

/** Engine ID on the wire. The receiver validates external IDs and their operations. */
export type EngineId = string;

/** Bundled implementation keys known to this runner. */
export type EngineKind = "claude-code" | "codex" | "antigravity" | "grok" | "muse";

/** ext.permission — the agent's current permission posture as the
 *  engine-neutral two-axis form (ADR-0033 F1). Claude adapters derive it
 *  from permissionMode via a wire projection (ADR-0033 F2);
 *  the codex adapter projects its observed sandbox with approval
 *  pinned to "never" (ADR-0033 F3); the antigravity adapter reports both
 *  axes as operator-selected at spawn (ADR-0057 F4c). D-A's planned removal
 *  of `ext.permission_mode` has not happened. The Claude dashboard reads it;
 *  change that data source before removing the field (ADR-0033 F4). */
export interface PermissionAxesExt {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  /** `on-failure` is a deprecated upstream alias of `on-request`; kaoiro
   *  wrappers never emit it but the enum keeps wire compatibility with
   *  the Codex SDK vocabulary. `local` stays in the enum for stored
   *  selections; Antigravity refuses it as a cell it cannot run. */
  approval: "untrusted" | "on-request" | "local" | "on-failure" | "never";
  /** Adapter enforcement mechanism (ADR-0057 F4/F4c). While the current
   *  policy is unobserved, permission_control.constraints carries it without
   *  inventing a sandbox observation. Absence does not authorize a selector:
   *  `"os"` for Codex (OS sandbox), `"mode"` for Claude (the sandbox value
   *  is a projection of permissionMode, ADR-0033 F2), `"advisory"` for
   *  Antigravity — `agy`'s own mode and `--sandbox` decide each call and
   *  are not a boundary against the model (ADR-0080). The dashboard shows
   *  Claude mode descriptions instead of projected axes (ADR-0033 F4). */
  enforcement?: "os" | "mode" | "advisory";
}

/** Raw operator configuration; network_access is not the normalized effective
 * value. See protocol.md, "Permission changes at an execution boundary".
 *
 * `approval` is present only for an engine that carries approval as a MUTABLE
 * axis (Antigravity, ADR-0057 F4c Stage B0 / issue #359; Codex on the
 * app-server backend when the axis is advertised, ADR-0064). Otherwise Codex
 * keeps its fixed `never` in `constraints.approval` and never sets it here. Additive: an old wrapper/server omits it and the Codex sandbox/
 * network four-quadrant flow is unchanged. */
export interface PermissionConfiguration {
  sandbox: PermissionAxesExt["sandbox"];
  network_access: boolean;
  approval?: PermissionAxesExt["approval"];
}

export interface PermissionSelection {
  revision: number;
  requested: PermissionConfiguration;
}

/** Immutable selection captured by the wrapper for one exec, not a server
 * reconstruction from its requested pair and a reported execution_id. */
export interface PermissionSubmission extends PermissionSelection {
  execution_id: string;
}

export interface PermissionObservation extends PermissionSubmission {
  session_id: string;
  /** Engine-observed turn identity. Omitted ONLY by an advisory engine that
   * has no per-turn identifier of its own (Antigravity resumes by conversation
   * and emits no turn id, ADR-0057 F4c). Codex/Claude Code keep it required —
   * fabricating one from a session id or a wrapper token is forbidden
   * (see protocol.md, "engine-observed identities"). The engine that may omit
   * it is the wrapper's self-reported one, so the server relaxes the audit
   * shape only for that engine (issue #359 M1). */
  turn_id?: string;
  permission: PermissionAxesExt;
  /** Normalized observation; requested.network_access remains the raw toggle. */
  network_access: boolean;
}

/** Fixed adapter constraints survive periods without an observed sandbox.
 * These describe the configured contract, not a current execution observation. */
export interface PermissionConstraints {
  approval: PermissionAxesExt["approval"];
  enforcement: NonNullable<PermissionAxesExt["enforcement"]>;
}

export type PermissionControlStatus =
  | "pending"
  | "applying"
  | "applied"
  | "failed"
  | "unknown";

/** The latest request may be newer than submitted/effective. Only effective
 * describes the current execution; last_effective is historical evidence. */
export interface PermissionControlBase extends PermissionSelection {
  constraints: PermissionConstraints;
  last_effective?: PermissionObservation;
}

/** Applying/applied/unknown bind submitted to this control's revision and raw
 * requested pair; applied also binds effective to that submission and exec.
 * Pending/failed may carry another selection's evidence. After a mismatch use
 * failed + policy_mismatch, preserve actual evidence, omit rolled_back_to and
 * retain the authorized next selection with dispatch blocked.
 * Optional fields are omitted on the wire, never encoded as null. Required
 * and forbidden fields follow the selected union arm. */
export type PermissionControlExt = PermissionControlBase & (
  | {
      status: "pending";
      submitted?: PermissionSubmission;
      effective?: PermissionObservation;
      reason?: never;
      rolled_back_to?: never;
    }
  | {
      status: "applying";
      submitted: PermissionSubmission;
      effective?: never;
      reason?: never;
      rolled_back_to?: never;
    }
  | {
      status: "applied";
      submitted: PermissionSubmission;
      effective: PermissionObservation;
      reason?: never;
      rolled_back_to?: never;
    }
  | {
      status: "failed";
      submitted?: PermissionSubmission;
      effective?: PermissionObservation;
      reason: string;
      /** Definitive pre-application rejection only. The server derives this
       * pair and sync.next from the accepted prior-next selection bound into
       * the request's ledger entry, never from a wrapper-named pair or the
       * highest lower revision. Referenced recovery targets survive pruning. */
      rolled_back_to?: PermissionConfiguration;
    }
  | {
      status: "unknown";
      submitted: PermissionSubmission;
      effective?: never;
      reason: string;
      rolled_back_to?: never;
    }
);

/** At least one mutable axis must be present. `approval` is accepted only for
 * an agent whose session advertises it mutable in `permission_switch_axes`
 * (issue #359); the server rejects an unadvertised axis or an over-ceiling
 * value. */
export type SetPermissionRequest = {
  version: "0";
  agent_id: string;
} & (
  | { sandbox: PermissionConfiguration["sandbox"]; network_access?: boolean; approval?: PermissionConfiguration["approval"] }
  | { sandbox?: PermissionConfiguration["sandbox"]; network_access: boolean; approval?: PermissionConfiguration["approval"] }
  // `approval` is required on this arm, so it MUST exclude undefined: indexing
  // the optional `PermissionConfiguration["approval"]` would admit undefined
  // and let an axis-less `{approval: undefined}` type-check yet serialise empty
  // (issue #359 S1). See src/set_permission_request.type-test.ts.
  | { sandbox?: PermissionConfiguration["sandbox"]; network_access?: boolean; approval: NonNullable<PermissionConfiguration["approval"]> }
);

export interface SetPermissionMessage extends PermissionConfiguration {
  version: "0";
  revision: number;
}

export interface SetPermissionAck extends PermissionSelection {
  status: "pending";
}

export type SetPermissionErrorReason =
  | "forbidden"
  | "invalid_payload"
  | "unknown_agent"
  | "agent_unavailable"
  | "unsupported_permission_switch"
  | "permission_not_ready"
  | "session_reset_pending"
  | "revision_exhausted"
  | "persistence_failed"
  /** A requested axis would widen past the launch ceiling advertised in
   *  `permission_switch_axes` (ADR-0057 F4c Stage B0 clamp, issue #359). */
  | "exceeds_launch_ceiling";

/** An after-join barrier, including when no settings have been saved.
 * Pre-application rejection retains failed control and restores the ledger's
 * acceptance-time prior-next target. Mismatch retains authorized next, failed
 * control and its block. Unknown retains next, submitted, reason and its block;
 * it is never rounded to pending. Applying/applied project to pending without
 * submitted/effective; confirmed history stays in last_effective. A block is
 * cleared only by a newer accepted next.revision, not a newer failed control.
 * Null/null means no saved settings; nested optional fields must be omitted. */
export type PermissionSyncMessage = {
  version: "0";
} & (
  | { control: null; next: null }
  | { control: PermissionControlExt; next: PermissionSelection }
);

export interface PermissionSyncJoinRequest {
  permission_sync?: { engine: EngineId };
}

export interface PermissionSyncJoinReply {
  permission_sync?: true;
}

/** Server-derived principal reference, never a credential or a client claim. */
export interface PermissionAuditActor {
  kind: "user";
  id: string;
}

export interface PermissionRequestedDetails extends PermissionSelection {
  actor: PermissionAuditActor;
  previous?: PermissionObservation;
}

export interface PermissionAppliedDetails extends PermissionObservation {
  previous?: PermissionObservation;
}

export interface PermissionFailedDetails extends PermissionSelection {
  reason: string;
  execution_id?: string;
  rolled_back_to?: PermissionConfiguration;
}

export type PermissionLifecycleEvent =
  | { kind: "permission_requested"; at: string; details: PermissionRequestedDetails }
  | { kind: "permission_applied"; at: string; details: PermissionAppliedDetails }
  | { kind: "permission_failed"; at: string; details: PermissionFailedDetails };

export type WrapperPermissionLifecycleMessage = { version: "0" } & Exclude<
  PermissionLifecycleEvent,
  { kind: "permission_requested" }
>;

export type SessionLifecycleEvent =
  | {
      kind: "compact_boundary";
      at: string;
      trigger?: "request_compact" | "sdk_auto" | "manual" | null;
    }
  | {
      kind:
        | "compacting"
        | "compact_failed"
        | "resume_reserved"
        | "resume_fired"
        | "threshold_notice"
        | "conversation_reset"
        | "reconnecting"
        | "reconnected"
        | "session_reset_completed";
      at: string;
      trigger?: null;
    }
  | {
      kind: "session_reset_started";
      at: string;
      trigger?: null;
      /** Server-authored attribution (issue #677); absent on rows written
       *  before it existed. Wrapper ingress cannot author this kind. */
      details?: SessionResetAttribution;
    }
  | {
      kind: "disconnected";
      at: string;
      trigger?: null;
      details?: DisconnectExt;
    }
  | (PermissionLifecycleEvent & { trigger?: null });

export type SessionLifecycleEventKind = SessionLifecycleEvent["kind"];

export type SessionResetAttributionView =
  | { origin: "operator" | "agent_self" }
  | {
      origin: "director";
      requested_by: { kind: "agent"; id: string };
      work_id: string;
      work_title?: string;
    };

/** Query projection only: persisted/broadcast event types stay closed. */
export type SessionLifecycleEventView =
  | {
      status: "ok";
      kind: SessionLifecycleEventKind;
      at: string;
      trigger: string | null;
      resetAttribution: SessionResetAttributionView | null;
      disconnect: DisconnectExt | null;
    }
  | { status: "malformed"; rawKind: string | null; rawAt: string | null };

export interface SessionLifecycleEventList {
  events: SessionLifecycleEventView[];
  incomplete: boolean;
}

/** One launch-selectable model of an engine (ADR-0032 F4bc). Same shape as
 *  the `ext.models[]` entries the Claude adapter already publishes (#54),
 *  reused for the LaunchDialog's engine -> model -> effort cascade. */
export interface EngineModelInfo {
  value: string;
  display_name: string;
  description?: string;
  effort_levels?: string[];
  /** Preferred launch effort when this model is explicitly selected. Must be
   *  one of effort_levels when present (ADR-0035 F2, phase-16). */
  default_effort?: string;
  /** Canonical wire model ID this entry resolves to, mirrored from the
   *  upstream ModelInfo.resolvedModel (e.g. the concrete id an alias like
   *  `default` maps to). Read-only metadata; absent = unknown. */
  resolved_model?: string;
  /** Lowest Codex CLI version that can execute this model. Omitted for
   *  operator-declared models whose compatibility is not known to kaoiro. */
  minimal_client_version?: string;
}

/** Launch catalog for one engine, sent by the runner in its register
 *  payload so the dashboard can build the three-stage launch select before
 *  any wrapper process exists (ADR-0032 F4bc). */
export interface EngineCatalogEntry<Id extends EngineId = EngineId> {
  operations?: {
    version: 1;
    spawn?: boolean;
    resume?: boolean;
    enumerate_sessions?: boolean;
    refresh_engine_catalog?: boolean;
  };
  launch_delivery_policy?: LaunchDeliveryPolicyMetadata;
  id: Id;
  models: EngineModelInfo[];
  /** Launch-time permission axes this engine offers as operator-selectable
   *  LaunchDialog controls, pre-spawn (ADR-0033 F3, ADR-0057 F4c) — declared
   *  here so the dashboard reads a value instead of inferring capability
   *  from `id` (ADR-0034 F3, round 2 SF-R2-4). Absent = a pre-metadata
   *  runner; callers fall back to their own engine-name allowlist. */
  launch_permission_axes?: {
    /** sandbox (read-only/workspace-write/danger-full-access) picker, plus
     *  the workspace-write network_access toggle. */
    sandbox: boolean;
    /** approval (untrusted/on-request/local/never) picker. */
    approval: boolean;
  };
}

export type RememberItem =
  | { tool: "Bash"; match: "exact" | "prefix"; value: string }
  | { tool: "Read"; match: "directory"; value: string }
  | { tool: "WebFetch"; match: "domain"; value: string }
  | { tool: "WebSearch"; match: "any" };

export interface RememberOffer {
  id: string;
  scope: "session";
  allows: RememberItem[];
}

/** state_change.ext.pending_permission shape (ADR-0022, #59). The
 *  authoritative pending-permission record carried on every state_change
 *  while waiting_permission, so a permission dialog survives any other
 *  envelope arriving in between. Mirrors the legacy permission_request
 *  envelope's payload (kept as initial-notification per ADR-0022 F2). */
export interface PendingPermissionExt {
  remember?: RememberOffer;
  request_id: string;
  tool_name: string;
  input?: Record<string, unknown>;
  truncated?: boolean;
  ts: string;
}

/** One option of an AskUserQuestion question (SDK AskUserQuestionInput,
 *  ADR-0027). `preview` is optional rich content for the option. */
export interface QuestionOption {
  label: string;
  description: string;
  preview?: string;
}

/** One AskUserQuestion question (SDK AskUserQuestionInput). 1..4 per
 *  request, each with 2..4 options; `multiSelect` allows several picks. */
export interface Question {
  question: string;
  header: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

/** state_change.ext.pending_question shape (ADR-0027). Question-side twin of
 *  {@link PendingPermissionExt}: the authoritative record carried on every
 *  state_change while waiting_question, so a question dialog survives any
 *  other envelope arriving in between. Mirrors the question_request envelope's
 *  payload (kept as initial-notification per ADR-0027 F3). */
export interface PendingQuestionExt {
  request_id: string;
  questions: Question[];
  ts: string;
}

/** Source of a launch-selectable value (model / effort) at wrapper start
 *  time (ADR-0032 F4bc addendum, phase-15). Explicit picks (launch / env /
 *  config) stay stamped after the SDK confirms the value — the field
 *  reports the value's origin, not the SDK's confirmation. Only "default"
 *  means the wrapper never received an explicit pick and is reporting the
 *  engine's own default. This is the config / launch / resume-snapshot
 *  vocabulary: every value here is a legitimate provenance the runner and
 *  server persist. */
export type ModelSource = "launch" | "env" | "config" | "default";

/** The top-level `ext.model_source` / whoami display index (issue #363).
 *  Adds "fallback": the engine switched the running model on its own (a
 *  Claude safeguard refusal fallback) away from an explicit pick. It rides
 *  only next to the engine-reported model in the display index;
 *  `ext.effective` — and therefore the resume snapshot — keeps the explicit
 *  pick and its {@link ModelSource}, so a relaunch comes back on the
 *  operator's model. Kept out of {@link ModelSource} on purpose: config
 *  parsing, the runner pair rule, and the server snapshot sanitizer must
 *  never accept it. */
export type DisplayedModelSource = ModelSource | "fallback";

/** Engine-neutral attachment category, mapped internally to SDK blocks. */
export type AttachmentType = "image" | "text";

/** state_change.ext.session_capabilities shape (ADR-0034 F1/F2). Advertised
 *  by the adapter from the first state_change onward (spawn-direct — the
 *  session_init events like Claude's SDKSystemMessage(init) or Codex's
 *  thread.started are NOT awaited, otherwise Codex's per-turn
 *  thread.started would delay capability visibility to the first turn).
 *  UI reads this alone for feature-availability decisions; the engine name
 *  (ext.engine) is display-only. Missing fields default to fail-closed
 *  ("not supported"). */
export interface SessionCapabilitiesExt {
  supports_attachments: boolean;
  /** Optional attachment type restriction. Absent preserves the original
   * supports_attachments=true meaning (all protocol-supported types). When
   * present, only listed types are accepted. */
  attachment_types?: AttachmentType[];
  supports_user_input_dialog: boolean;
  /** Optional constraint: dialog fires only in these permission modes /
   *  sandbox contexts. Absent / empty array = unconditional. */
  user_input_modes?: string[];
  /** Whether the active session supports changing model at a turn boundary.
   *  Absent / false = fail-closed unsupported (ADR-0035 F4, phase-16). */
  supports_model_switch?: boolean;
  /** Whether the active model supports changing reasoning effort at a turn
   *  boundary. Absent / false = fail-closed unsupported. */
  supports_effort_switch?: boolean;
  /** Absent/false rejects set_permission. Independent of Claude's mode
   * selector; enabled only with the permission sync and observation contract. */
  supports_permission_switch?: boolean;
  /** Per-axis mutability + launch ceiling for post-launch permission changes
   *  (ADR-0057 F4c Stage B0, issue #359). Presence of an axis key = that axis
   *  is mutable at an execution boundary; `max` is the launch ceiling the
   *  server must not let a change widen past (permissive order:
   *  read-only < workspace-write < danger-full-access;
   *  untrusted < on-request < local < never; false < true). An axis absent
   *  here is fixed at its launch value even when `supports_permission_switch`
   *  is true. The wrapper derives this from its runner-provided `max_*`
   *  config and is the source of truth; the server honours it (first gate)
   *  and the wrapper re-checks fail-closed (final gate). Absent whole field =
   *  no advertised clamp; only the legacy sandbox/network flow (issue #305)
   *  applies. */
  permission_switch_axes?: {
    sandbox?: { max: PermissionAxesExt["sandbox"] };
    network_access?: { max: boolean };
    /** `values`, when present, is the closed set of selectable approvals:
     *  non-empty, duplicate-free, within the approval enum and containing
     *  `max`; otherwise the axis is malformed and launch-fixed. Absent = every
     *  value of the permissive order up to `max` (the Antigravity default).
     *  Codex's app-server backend advertises
     *  `["untrusted", "on-request", "never"]` (ADR-0064). */
    approval?: { max: PermissionAxesExt["approval"]; values?: PermissionAxesExt["approval"][] };
  };
  /** Command availability, not an observed mode. True from Claude's first
   * state_change even without permission_mode; false overrides legacy metadata.
   * See protocol.md for the absent-capability compatibility rule. */
  supports_permission_mode_switch?: boolean;
  /** Whether the session accepts /new・/clear as first-class session-reset
   *  control (ADR-0036 F5, phase-17 17-2). Advertised true only when the
   *  wrapper/runner/server together provide the fresh-relaunch + completion
   *  handshake described in F2. Absent / false = fail-closed unsupported —
   *  the dashboard MUST NOT intercept typed exact commands, and the server
   *  MUST NOT relay the reset request. */
  supports_session_reset?: boolean;
  /** Which reset modes the session accepts when supports_session_reset is
   *  true (ADR-0036 F5, phase-17 17-2). Required and non-empty when
   *  supports_session_reset=true; a true+missing/empty combination is
   *  fail-closed as invalid advertisement. Omitted when supports=false. */
  session_reset_modes?: SessionResetMode[];
  /** Whether the active session exposes an authoritative context-window usage
   *  snapshot in `ext.context` (ADR-0040, phase-21). The three-state UI
   *  contract:
   *
   *  - **absent** — the wrapper predates this capability (rolling upgrade).
   *    UI hides the ctx row entirely; treating absent as "unsupported" would
   *    misinform operators on any older wrapper still on the fleet.
   *  - **explicit `false`** — the current adapter cannot produce a reliable
   *    exact snapshot. UI renders "未対応" so the operator stops waiting.
   *  - **explicit `true`** — the adapter will stamp `ext.context` when
   *    available. UI renders the meter when `ext.context` lands, and a
   *    "取得中" placeholder while it is still null.
   *
   *  Claude expects `true`: the SDK's `getContextUsage()` control_request
   *  is designed to return `totalTokens` / `maxTokens` / `percentage` at
   *  any point after the SDK's initialize control_response arrives.
   *  System-prompt + tools + MCP + memory-files should already consume
   *  context before turn 1, so an init-time call is expected to yield a
   *  non-zero snapshot — but this remains best-effort until confirmed by
   *  dogfood; failures are swallowed and the UI stays in "取得中".
   *
   *  Codex app-server sets `true` and publishes a qualified native response
   *  snapshot after settings commit; unknown intervals omit `ext.context`.
   *  Exec remains `false`: input-only usage has no native window companion
   *  (ADR-0040 app-server addendum). */
  supports_context_usage?: boolean;
}

/** Reset modes for /new・/clear (ADR-0036 F3 復元, 2026-07-24). `new` keeps
 *  the display log and appends a session_boundary marker at the end;
 *  `clear` narrows the agent's AgentStates history down to a single
 *  boundary marker and records a ClearWatermark. **Neither broadcasts
 *  `history_reset`** — that event is resume-replay only. Neither deletes
 *  the underlying session file either. */
export type SessionResetMode = "new" | "clear";

/** server -> dashboard transcript reset, sent ONLY when a resuming wrapper
 * rebuilds its display history from the SDK JSONL. The server sends
 * `preserve_inter_agent: false` for tabs opened before an update; the
 * bundled dashboard clears the agent's whole pane without reading it, and
 * the replay restores inter-agent rows through `replay_ia`. `/clear` does
 * not use this event (see {@link SessionResetMode}). */
export interface HistoryResetPayload {
  agent_id: string;
  preserve_inter_agent?: boolean;
  /** Pairs the reset with the `history_replay_complete` that closes the
   *  replay window (#121). The wrapper allocates it and sends it on its own
   *  `history_reset` push; the server echoes it into this broadcast when
   *  present. Absent keeps the pre-#121 wire shape readable. */
  replay_id?: string;
}

/** Closed vocabulary of session-reset failure reasons (ADR-0036 F7,
 *  phase-17 17-1). Loud values only — no silent fallback to prompt or
 *  old-session resume. `session_reset_pending` covers duplicate reset
 *  requests as well as instruction/model switches attempted while a
 *  reset is in flight. */
/** Who initiated a session reset (protocol.md, ADR-0043 D1). Added with the
 *  agent-initiated path; `operator` covers every pre-existing reset.
 *  `director` (issue #677) is a peer holding the active work grant that
 *  names the target as assignee. */
export type SessionResetOrigin = "operator" | "agent_self" | "director";

/** Closed `details` of a `session_reset_started` lifecycle row (issue #677).
 *  `requested_by` / `work_id` are present exactly when origin is
 *  `director`; the server re-extracts these keys and stores nothing else. */
export type SessionResetAttribution =
  | { origin: "operator" | "agent_self" }
  | { origin: "director"; requested_by: { kind: "agent"; id: string }; work_id: string };

/** wrapper -> server (issue #677). A director asks the server to reset the
 *  session of the peer it directs. Authority is the server-owned work
 *  grant: the sender must be `director` of `work_id`, `agent_id` its
 *  assignee, the grant active at `expected_authority_epoch`, and the two
 *  ids distinct. The target then passes the operator reset's own gates
 *  plus `agent_in_conversation` (an open conversation with a third agent).
 *  Reply ok: `{ request_id }`; error: `{ reason: PeerSessionResetErrorReason }`. */
export interface PeerSessionResetRequest {
  version: "0";
  agent_id: string;
  mode: SessionResetMode;
  work_id: string;
  expected_authority_epoch: number;
  reason?: string;
}

/** Closed reply vocabulary of `peer_session_reset_request`. One word for
 *  every authority failure so the reply never discloses which condition
 *  (grant, director, assignee, epoch) failed. `room_mismatch` and
 *  `rooms_unavailable` carry the same-room boundary instead, which is not
 *  authority: the grant stays valid. Server source of truth:
 *  `KaoiroServer.PeerSessionResetReplyReasons`. */
export type PeerSessionResetErrorReason =
  | "reset_not_authorized"
  | "work_control_unavailable"
  | "unknown_agent"
  | "unsupported_session_reset"
  | "agent_in_conversation"
  | "agent_busy"
  | "session_reset_pending"
  | "runner_unavailable"
  | "room_mismatch"
  | "rooms_unavailable";

/** server -> wrapper, pushed to the REQUESTER's topic (issue #677) when a
 *  director-origin reset reaches its terminal state, independent of any
 *  conversation between requester and target. Best effort like
 *  `work_notice`: a requester that disconnected in between misses it. */
export interface PeerSessionResetResult {
  version: "0";
  request_id: string;
  agent_id: string;
  mode: SessionResetMode;
  work_id: string;
  ok: boolean;
  /** Present when `ok` is false: the same closed vocabulary as
   *  `session_reset_failed`. */
  reason?: SessionResetErrorReason;
  /** Present when `ok` is true; null for Codex lazy thread assignment. */
  to_session_id?: string | null;
}

export type SessionResetErrorReason =
  | "agent_busy"
  | "unsupported_session_reset"
  | "session_reset_pending"
  | "runner_unavailable"
  | "spawn_failed"
  | "rollback_failed"
  | "timeout"
  | "engine_auth_invalid"
  | "engine_auth_unsupported"
  | "permission_ceiling_conflict";

/** Per-axis detail for a `permission_ceiling_conflict` reset refusal
 *  (issue #397): names the offending axis, the value the reset's resume
 *  snapshot would have applied, and the ceiling it exceeds -- so the
 *  operator sees which lever to narrow instead of a generic refusal.
 *  Discriminated on `axis` so `current` / `ceiling` carry the matching
 *  value type per axis. Antigravity-only (the ceiling itself is,
 *  ADR-0057 F4c Stage B0).
 *
 *  `approval`'s type reuses the full `PermissionAxesExt["approval"]` enum
 *  (5 values, including the deprecated `"on-failure"` alias), which is
 *  WIDER than the 4-value closed vocabulary the server's runner_channel.ex
 *  parser and the dashboard's `SELECTABLE_APPROVAL_VALUES` both actually
 *  accept for this field. No live path currently produces `"on-failure"`
 *  here -- the runner's `approvalRank` (`permission_ceiling.ts`) treats it
 *  as outside the closed order, so it can never be relayed as a ceiling or
 *  a current value in the first place -- but the type itself does not
 *  enforce the narrower 4-value set. */
export type PermissionCeilingConflictAxis =
  | {
      axis: "sandbox";
      current: PermissionAxesExt["sandbox"];
      ceiling: PermissionAxesExt["sandbox"];
    }
  | {
      axis: "approval";
      current: PermissionAxesExt["approval"];
      ceiling: PermissionAxesExt["approval"];
    }
  | { axis: "network_access"; current: boolean; ceiling: boolean };

/** Resolved launch/session-state snapshot used by D8 resume drift detection
 *  (ADR-0032 F4bc + ADR-0033 F4 addenda, phase-15). Same shape for both
 *  ext.resume_snapshot (the "last effective values" of the prior session,
 *  NOT the spawn-time values — mid-session operator switches via
 *  set_model / set_effort / set_permission_mode / set_permission land here so an intended
 *  change is not warned as drift) and ext.effective (the values the host
 *  is enforcing this run). Any field may be absent when it was never set. */
export interface ResolvedSnapshotExt {
  model?: string;
  model_source?: ModelSource;
  effort?: string;
  effort_source?: ModelSource;
  permission_mode?: PermissionMode;
  sandbox?: PermissionAxesExt["sandbox"];
  /** Codex-only ACTUAL network state this run enforces — distinct from
   *  `WrapperConfig.network_access` (the raw configured toggle, meaningful
   *  only for the `workspace-write` sandbox). Sandbox-aware: always `true`
   *  for `danger-full-access` (network is included in full access) and
   *  always `false` for `read-only`, regardless of the toggle (ADR-0033
   *  F3 追補, phase-22 dogfood 藤 audit). Claude ignores this field. */
  network_access?: boolean;
  /** Antigravity-only approval axis (ADR-0057 F4c). Stage A fixes both
   *  sandbox and approval at spawn (mid-session change is Stage B0), so
   *  the resume snapshot must carry approval too, not sandbox alone.
   *  Claude / Codex ignore this field. "local" enables Antigravity's
   *  restricted local-command allowlist. "on-failure" is a stale/invalid
   *  value the runner falls back from (see resume_snapshot.ts). */
  approval?: PermissionAxesExt["approval"];
}

/** One drifted field in a resume, comparing prev (resume_snapshot value)
 *  vs now (effective value). `unknown` on prev/now because different fields
 *  carry different value types (string / boolean / enum). */
export interface ResumeDriftEntry {
  field: keyof ResolvedSnapshotExt;
  prev: unknown;
  now: unknown;
}

/** state_change.ext.resume_drift shape: one entry per differing field
 *  between resume_snapshot and effective. Empty array = no drift observed,
 *  absent = not a resume launch (fresh spawn). */
export type ResumeDriftExt = ResumeDriftEntry[];

/** A failed model, effort or permission mode switch. The requested value never
 *  becomes effective; rolled_back_to is the value that stays in place
 *  (ADR-0035 F3, phase-16). */
export interface SwitchErrorExt {
  kind: "model" | "effort" | "permission_mode";
  requested: string;
  /** Machine-readable failure reason. Intentionally open for future
   *  adapter-specific loud-failure categories. Currently used:
   *  - `"turn_failed"` — mid-session model/effort switch rejected by SDK
   *    (ADR-0035 F3, phase-16).
   *  - `"client_version_too_old"` — requested model requires a newer bundled
   *    Codex CLI.
   *  - `"persist_alias_unknown"` — persisted model alias (from spawn config,
   *    env, or resume snapshot) not present in the SDK's measured catalog at
   *    startup; the wrapper falls back to `default` (ADR-0037 F8, phase-18-7).
   *    `rolled_back_to === "default"` in this case; `requested` carries the
   *    dropped alias for operator visibility.
   *  - `"sdk_fallback"` — the engine switched the running model on its own
   *    (Claude `model_refusal_fallback`, issue #363). `requested` is the
   *    explicit pick still held for relaunch; `rolled_back_to` is the model
   *    the session now runs on. One-shot; the persistent signal is the
   *    display-only `model_source: "fallback"`. */
  reason: string;
  rolled_back_to?: string;
}

/** Work-budget projection paired with the authoritative SDK context reading
 * in `ext.context` (issue #254). `work_budget_tokens` is the soft,
 * model-window-relative denominator; `work_budget_percentage` is the current
 * used-token share of that denominator and may exceed 100 after the soft
 * budget has been crossed. This is an extension of an already versioned
 * {@link Envelope}, never a standalone unversioned message (ADR-0015). */
export interface ContextBudgetExt {
  work_budget_tokens: number;
  work_budget_percentage: number;
}

export type DisconnectOrigin = "operator" | "runner" | "agent_self" | "unplanned";
export type DisconnectReason = "stop" | "quota_exhausted" | "crash" | "socket_lost";

/** Server-authored attribution for a terminal disconnected transition. */
export interface DisconnectExt {
  origin: DisconnectOrigin;
  reason: DisconnectReason;
}

/** Typed state_change extension fields. The index signature preserves v0's
 *  forward-compatible extension space while making established wire fields
 *  first-class to producers and consumers. */
export interface EnvelopeExt extends Record<string, unknown> {
  compacting?: true;
  disconnect?: DisconnectExt;
  permission_control?: PermissionControlExt;
  /** Operator-only; present only while a permission gate blocks dispatch
   *  (issue #612). See {@link PermissionGateExt}. */
  permission_gate?: PermissionGateExt;
  delivery_policy?: DeliveryPolicyView;
  context_budget?: ContextBudgetExt;
  pending_model?: string;
  pending_effort?: string;
  effort_reset?: boolean;
  switch_error?: SwitchErrorExt;
  /** Set when the wrapper has exhausted its bounded retry for
   *  `supportedModels()` and no cached catalog is available yet
   *  (ADR-0037 F6, phase-18-6). `ext.models` still carries a valid floor
   *  default (BOOTSTRAP, ADR-0037 F1) — this flag signals "catalog fetch
   *  gave up", NOT "ext.models is broken". Client one-shot dedup on the
   *  flag's rising edge; the wrapper keeps derive-always semantics so a
   *  late-connecting operator also sees the degraded state. Cleared by
   *  `refresh_models` (phase-18-5), which resets the retry counter. */
  models_error?: boolean;
}

/** `ext.permission_gate` (issue #612; design: issue #591 r5.1). Optional and
 *  operator-only. A wrapper publishes it while an agent's dispatch is blocked
 *  by a permission gate, and omits it otherwise. Grok is the only producer
 *  for now; Codex does not emit it. */
export type PermissionGateReason =
  | "awaiting_server_next"
  | "observation_unavailable";

/** The step of the permission switch at which the gate was raised. */
export type PermissionGateStep =
  | "inspect"
  | "spawn"
  | "initialize"
  | "load"
  | "readiness"
  | "loading_exit"
  | "deadline"
  | "next_over_ceiling";

export interface PermissionGateExt {
  status: "blocked";
  reason: PermissionGateReason;
  /** The revision whose outcome caused the stop. */
  revision: number;
  step?: PermissionGateStep;
  /** ISO time at which the stop began. */
  since: string;
}

/**
 * Common event envelope v0 (protocol.md) — **the shape a wrapper emits**.
 * The type enum fixes state_change / permission_request (ADR-0010/0011),
 * log / result (ADR-0012), and attach_rejected / instruction_rejected
 * (ADR-0025). payload stays loosely typed; the per-type shapes are
 * LogPayload / ResultPayload / Attach*Payload above.
 *
 * This is deliberately the PRODUCER type: `ServerLink.send`, the adapter
 * sinks, and the permission / question / inter-agent brokers all take it,
 * so every member of the union is something a wrapper is allowed to send.
 * Server-authored envelopes that ride the same channel event live in
 * {@link OperatorEnvelope} instead — widening this union would let an
 * adapter emit them and still typecheck.
 */
export interface Envelope {
  version: "0";
  agent_id: string;
  /** SDK conversation session id (protocol.md / ADR-0014; one agent_id : N
   *  session_id). Stamped by ServerLink at send time alongside seq; absent
   *  until the SDK reports one, and on envelopes that never go to a server. */
  session_id?: string;
  persona: WirePersona;
  /** Mutable instance-scoped display name (ADR-0050 D1 `Principal.
   *  display_name`, issue #209 D19/D23). `persona.name` above is the
   *  pack's canonical name and never changes for the session (ADR-0029
   *  F9, ADR-0030 D2); THIS is what an operator rename / spawn custom
   *  name actually mutates. Defaults to `persona.name` at spawn
   *  (created-time persistence, D20) and stays independent of it
   *  thereafter — a pack rename never changes an already-spawned
   *  agent's `display_name`. */
  display_name: string;
  ts: string;
  /** Wrapper-issued monotonic sequence (ADR-0011), stamped by ServerLink
   *  at send time; absent on envelopes that never go to a server. */
  seq?: number;
  type:
    | "state_change"
    | "permission_request"
    | "question_request"
    | "log"
    | "result"
    | "attach_rejected"
    | "instruction_rejected"
    | "inter_agent_message"
    /** Manual refresh_models completion (ADR-0039 F9 v2, 藤 review D2a).
     *  payload = { request_id, ok, reason?, models_count? }. Wrapper emits
     *  after refreshCatalogFor() settles so AgentDetail can pair server
     *  ack + actual result and settle its loading spinner. */
    | "refresh_models_result"
    /** subagent/workflow task lifecycle (issue #170, ADR-0019 F2 / ADR-0047
     *  F1). payload.kind = "started" | "updated" | "completed"; payload
     *  carries the ADR-0047 F2 required fields (agent_id/task_id/task_type/
     *  status) plus F3's optional progress meta. `agent_id` here is the
     *  PARENT (the wrapper's own agent_id, same as the envelope frame's own
     *  `agent_id` — ADR-0047 F2 keeps it in payload too so the field is
     *  self-contained for server aggregation/snapshot, which handles task
     *  envelopes independently of the outer frame). Reserved as a
     *  予約-status protocol row since ADR-0019; this is the first producer. */
    | "task";
  state: KaoiroState;
  payload: Record<string, unknown>;
  ext: EnvelopeExt;
}

/** The `session_boundary` marker envelope (ADR-0036 F3, phase-17 17-7).
 *  **Built and broadcast by the server** (`SessionResets` composes it and
 *  `AgentStates` appends it to the history ring), never by a wrapper — but
 *  it rides the same `envelope` channel event, so anything reading the wire
 *  must handle it. Kept out of {@link Envelope} so an adapter cannot emit
 *  one and still typecheck. */
export type SessionBoundaryEnvelope = Omit<Envelope, "type" | "payload"> & {
  type: "session_boundary";
  payload: SessionBoundaryMarker;
};

/** Every envelope shape an **operator** receives on `agents:lobby`: what the
 *  wrappers emit, plus the server-authored markers. Consumers that narrow on
 *  `type` should read this; producers keep taking {@link Envelope}.
 *
 *  Deliberately NOT "whatever a client receives" — the viewer projection
 *  (ADR-0021) is a different, narrower shape that these types do not model:
 *  `ext` is stripped from every type, `permission_request` is replaced by a
 *  synthetic `state_change`, and `session_boundary.payload` is sanitized
 *  down to `{ mode }` alone. Model that separately if a consumer ever needs
 *  it; do not read this union as covering it. */
export type OperatorEnvelope = Envelope | SessionBoundaryEnvelope;

/** reason enum for attach_rejected / instruction_rejected (file-upload spec,
 *  ADR-0025 F9). Single source of truth for both envelopes. */
export type FileUploadRejectReason =
  | "size_over"
  | "mime_denied"
  | "count_over"
  | "timeout"
  | "interrupted"
  | "unfittable_image"
  | "unfittable_pdf"
  | "text_too_large"
  | "total_request_over"
  | "sdk_error";

/** payload of a type="attach_rejected" envelope (file-upload spec / ADR-0025
 *  F9). Individual upload rejection. */
export interface AttachRejectedPayload {
  upload_id: string;
  reason: FileUploadRejectReason;
  detail?: string;
}

/** payload of a type="instruction_rejected" envelope (file-upload spec /
 *  ADR-0025 F9). Whole-instruction rejection (e.g. SDK error, total over). */
export interface InstructionRejectedPayload {
  attachment_ids?: string[];
  reason: FileUploadRejectReason;
  detail?: string;
}

/** Closed enum of inter-agent message kinds (docs/reference/inter-agent/messages.md). 9
 *  kinds derived from FIPA-ACL performatives, compressed to cover request /
 *  response / consultation (query+inform) / discussion
 *  (propose/accept/reject) plus tie-breaker (escalate-to-user) and
 *  termination (done). */
export type InterAgentMessageKind =
  | "request"
  | "response"
  | "query"
  | "inform"
  | "propose"
  | "accept"
  | "reject"
  | "escalate-to-user"
  | "done";

/** Peer-unresponsive-error attachment on an inter_agent_message (issue #127).
 *  `code` is an intentionally open string — the initial vocabulary is
 *  `rate_limit` / `context_overflow` / `api_error` / `timeout` /
 *  `interrupted` / `disconnected`; a classifier that cannot map its input to
 *  one of these degrades to `api_error`. `message` is a human-readable,
 *  secret-masked, length-clipped reason so the receiving agent can decide
 *  whether to retry, wait, or escalate to the operator. */
export interface InterAgentErrorPayload {
  affected_deliveries?: { delivery_seq: number; peer_turn_number: number; batch_id: string }[];
  reset_delay_seconds?: number;
  peer?: string;
  synthetic?: boolean;
  kind?: string;
  loss_id?: string;
  code: string;
  message: string;
  /** Present on server-authored disconnected notices. */
  origin?: DisconnectOrigin;
  reason?: DisconnectReason;
}

/** payload of a type="inter_agent_message" envelope (docs/reference/inter-agent/messages.md
 *  spec). The sender lives in the surrounding envelope's `agent_id`; `to`
 *  is the destination agent_id used by the server for routing. `meta.done`
 *  must be true from both owner-side agents for the conversation to
 *  complete; `meta.reject_reason` is required when `kind === "reject"`.
 *  `error` (issue #127) marks this envelope as a peer-unresponsive-error
 *  notice rather than an ordinary message: `kind` stays `"inform"` (no new
 *  enum value, so older receivers degrade gracefully) and `body` repeats the
 *  human-readable reason for clients that only render `body`. `meta.done` is
 *  always `false` on an error notice — ending the conversation is left to
 *  the receiving agent's judgement.
 *  `new_conversation` (issue #252) is true only when the CALLING agent's
 *  `send_to_agent` omitted `conversation_id` and this wrapper allocated a
 *  fresh one — the one case where the server has never seen this id and
 *  that is expected. Every other envelope this wrapper builds (a reply
 *  within a conversation it already knows, a peer-error / stale_turn
 *  notice) carries an id the server already tracks, so those set it
 *  false. The server rejects an explicit-but-unknown id (`false` and no
 *  entry exists) as `unknown_conversation_id` instead of silently opening
 *  a fresh, context-less thread under a mistyped or stale id. */
export interface InterAgentMessagePayload {
  in_reply_to?: number;
  /** `room_changed` is server-authored only (a status notice on a fresh
   *  conversation_id); the server refuses it from a wrapper. */
  notice_type?: "turn_failure" | "stale_delivery" | "room_changed";
  /** Server recovery notification identity, independent of ingress sequence. */
  loss_id?: string;
  to: string;
  conversation_id: string;
  turn_number: number;
  kind: InterAgentMessageKind;
  body: string;
  meta: {
    done: boolean;
    propose_next: string;
    confidence?: number;
    reject_reason?: string;
  };
  owner: {
    kind: "user" | "agent";
    id: string;
  };
  error?: InterAgentErrorPayload;
  new_conversation: boolean;
  /** Sender request; absent has the same meaning as normal. */
  delivery_intent?: DeliveryIntent;
  /** Required with a yield request and copied from observed work state. */
  work_id?: string;
  /** Caller-supplied expected epoch. The wrapper validates its shape and
   *  presence but does not prove the caller observed the value; the server
   *  enforces it against the current grant. */
  expected_authority_epoch?: number;
  /** Executed at admission and never relayed as an executable field. */
  work_control?: WorkControl;
  /** Server-owned fields; a sender-supplied value is rejected. */
  delivery_authority?: DeliveryAuthority;
  /** Server-stamped sender capability; clients cannot author this field. */
  notice_attribution?: "v1";
  work?: WorkStamp;
  work_control_result?: WorkControlResult;
}

/** A wrapper can request an operation but cannot author server stamps. */
export type OutboundInterAgentMessagePayload = Omit<
  InterAgentMessagePayload,
  "delivery_authority" | "notice_attribution" | "work" | "work_control_result"
> & {
  delivery_authority?: never;
  notice_attribution?: never;
  work?: never;
  work_control_result?: never;
};

/** Context usage as it reaches a peer through `directory_request`. The server
 * only projects this when the reporting wrapper advertised
 * `supports_context_usage: true`; an engine without the capability omits the
 * field entirely rather than sending a null or an estimate (ADR-0040).
 * App-server native snapshots may exceed their reported window; preserve the
 * finite ratio without treating the window as a provider admission limit. */
export interface DirectoryContext {
  used_tokens: number;
  max_tokens: number;
  used_percentage: number;
}

/** One rate-limit window as it reaches a peer through `directory_request`.
 * Every field is optional because the engine reports what it knows; a window
 * with none of them is dropped rather than sent empty. The snapshot is from
 * the peer's last turn and is not refreshed while it idles — read `resets_at`
 * against the current time and stop trusting `utilization` / `status` once it
 * has passed. */
export interface DirectoryRateLimitWindow {
  status?: string;
  utilization?: number;
  resets_at?: number;
}

/** Active inter-agent conversation state of a peer. A current server always
 * includes this (`{active: false, peers: []}` when idle); absence means the
 * server predates the feature, not that there is no conversation. */
export interface DirectoryConversation {
  /** The server keeps `conversation_id` private; peers are enough to show
   * the active relationship without making it a send target. */
  active: boolean;
  peers: string[];
}

/** Recipient-local dispatch confirmation watermark. It is an observation
 * ledger, not a retransmission guarantee; absence is unknown, never zero. */
export interface InterAgentDeliveryStatus {
  issued_seq: number;
  acked_seq: number;
  pending_since?: string;
  /** Explicit retirements are unresolved-delivery outcomes, not dispatches. */
  lost_count?: number;
  last_loss?: { at: string; first_seq: number; last_seq: number; count: number; reason: string };
  uncertain_count?: number;
  last_uncertain?: { at: string; incarnation: string; generation: string; delivery_seq: number; reason: string };
  /** Bounded resync response only; not part of directory snapshots. */
  skipped_ranges?: [number, number][];
}

/** The room an agent is in (docs/reference/inter-agent/rooms.md). `name` is
 * `null` only for the lobby while it has not been renamed. */
export interface DirectoryRoom {
  id: string;
  name: string | null;
}

/** One agent in the `directory_request` response. Runtime traits are optional
 * because an old or not-yet-initialized wrapper may not have stamped them.
 * Omitted situational fields mean unknown, never zero or fine. */
export interface DirectoryEntry {
  inter_agent_reply_basis?: "v1" | "legacy";
  delivery_modes?: DeliveryModes;
  agent_id: string;
  persona: { id?: string; name?: string; sprite_set?: string };
  /** Mutable, instance-scoped name; persona metadata remains the canonical
   * pack identity. */
  display_name?: string;
  state: string;
  engine?: string;
  model?: string;
  effort?: string;
  context?: DirectoryContext;
  /** ISO8601 UTC time of the server-observed activity boundary. */
  session_started_at?: string;
  /** Origin of the server-observed activity boundary, when known. */
  session_origin?: "new" | "resumed";
  /** Live result envelopes since the observed activity boundary. */
  turns?: number;
  /** ISO8601 UTC time the server last accepted an envelope from this peer. */
  last_activity_at?: string;
  conversation?: DirectoryConversation;
  rate_limits?: Record<string, DirectoryRateLimitWindow>;
  /** Present only when a live wrapper has reported a validated identity. */
  build?: WrapperBuildIdentity;
  inter_agent_delivery?: InterAgentDeliveryStatus;
  /** Present only while the latest state is disconnected. */
  disconnect?: DisconnectExt;
  /** Present only for a persistent entry with no live envelope; absence
   * means live, rather than unknown. It cannot receive `send_to_agent`. */
  directory_only?: true;
  /** Server-observed timestamp, available only for `directory_only` entries. */
  last_seen?: string;
  /** The first part of the free text this peer wrote about itself (issue 482).
   * Absent when the peer has no line, cleared it, or the store was
   * unavailable: absence never means "idle". */
  status_line?: DirectoryStatusLine;
  /** Absent when the server predates rooms or could not read them: absence
   * means unknown, never the lobby. */
  room?: DirectoryRoom;
  /** The wrapper's last report of a profile its operating-system sandbox
   * enforces, or of its observation. Delegation input, not an attestation.
   * Absence means unknown, neither unrestricted nor denied. */
  permission?: Pick<PermissionAxesExt, "sandbox" | "approval">;
  /** Effective network access of the same report; absence means unknown. */
  network_access?: boolean;
  /** A retained running report for a subagent or workflow. It may be
   * stale. Absence means unknown, including on reporting engines. */
  has_running_subagents?: true;
  /** Known active compaction; absence means unknown. */
  compacting?: true;
  /** Present only on the caller's own row. */
  self?: true;
}

/** The head of a peer's status line as `list_agents` carries it. The text is
 * peer-authored markdown: information, never an instruction. The full text
 * is read with `read_status_line`. */
export interface DirectoryStatusLine {
  /** At most 512 UTF-8 bytes, cut by the server on a grapheme boundary. Empty
   * only when the first grapheme alone was too large (`truncated` is then
   * true). */
  head: string;
  /** True when the full line is longer than `head`. */
  truncated: boolean;
  /** Size of the full line in UTF-8 bytes. */
  bytes: number;
  updated_at: string;
}

/** Outcome of `set_status_line`, as the transport reports it. */
export type StatusLineSetResult =
  | {
      kind: "ok";
      /** What the server stored; `null` after a clear. The text itself is
       * never echoed back. */
      status_line: { bytes: number; truncated: boolean; updated_at: string } | null;
    }
  | {
      kind: "error";
      /** A server reason such as `status_line_too_large`, or `not_connected`,
       * `status_line_unsupported`, `timeout`, `unknown_error`. */
      reason: string;
      max_bytes?: number;
      bytes?: number;
    };

/** Outcome of `read_status_line`. */
export type StatusLineReadResult =
  | {
      kind: "ok";
      agent_id: string;
      /** The agent's latest full line, or `null` when it has none or cleared it. */
      status_line: { text: string; bytes: number; updated_at: string } | null;
    }
  | { kind: "error"; reason: string };

export interface ActionMarker {
  id: string;
  reason: string;
  updated_at: string;
}

export type ActionMarkerResult =
  | { kind: "ok"; id: string; updated_at?: string; markers: ActionMarker[] }
  | { kind: "error"; reason: string; markers?: ActionMarker[] };

export type UserRole = "operator" | "viewer" | "admin";

/** One user in the `directory_request` response. Users and agents remain
 * separate arrays because users are not `send_to_agent` destinations. */
export interface UserDirectoryEntry {
  id: string;
  kind: "user";
  display_name: string;
  role: UserRole;
}

/** Self-only wrapper directory view; the identity is bound to the joined socket. */
export interface SelfIdentityResult {
  agent_id: string;
  display_name?: string;
  room?: DirectoryRoom;
}

/** `directory_request` response. `agents` and `users` are intentionally
 * separate arrays so callers cannot mistake a user for an agent destination. */
export interface DirectoryResult {
  agents: DirectoryEntry[];
  users: UserDirectoryEntry[];
}

// Runner control messages (protocol.md "runner 制御メッセージ", #66 / ADR-0023).
// A resident runner connects on topic `runner:<host_id>`, a separate system
// from the wrapper data path. `version` is the flat outer key (ADR-0015), "0"
// for now. The spawn/stop/restart/enumerate and sessions/spawn_result shapes
// are added with the phases that consume them.
//
// `version` on the opaque-relay messages
// --------------------------------------
// Most of these the server or the runner BUILDS, so they stamp `version`
// themselves. Four do not — StopMessage, RestartMessage, EnumerateSessions,
// RefreshEngineCatalog originate at a client, and the server forwards the
// payload after stripping `host_id`. For those the server's
// `relay_to_runner/4` normalizes `version` to "0" on the way out (warning
// first when the client declared anything else, absent included), so
// `version` is required here for every runner-bound message alike.
//
// ADR-0015's receiver rule is now enforced on both hops: the dashboard
// stamps these payloads (#172), the server warns on any non-"0" it relays,
// and the runner re-checks every message it receives before handing it to
// the supervisor (#171). RestartMessage is the one shape the bundled
// dashboard never sends — the server still accepts it for other clients, and
// an unstamped one warns like any other.

/** runner -> server, once per (re)connection: declares how much the host
 *  trusts the server's persona catalog (ADR-0031) and the operator-selectable
 *  cwd allow-list (#22). capabilities lists the engine kinds the host can
 *  run (e.g. ["claude"]).
 *
 *  Persona trust policy is expressed by exactly one of the following, or none
 *  (accept-all). More than one being set is a fail-loud invalid register:
 *
 *  - `allowed_personas`: allowlist by id — only these ids are spawnable
 *  - `blocked_personas`: blocklist by id — every server-known id EXCEPT these
 *    is spawnable
 *  - `personas` (legacy, deprecated): interpreted as an allowlist by the
 *    `id` field only; `name` / `sprite_set` are ignored since the server SoT
 *    (ADR-0029) owns display metadata. Emits a deprecation warning at the
 *    server; scheduled for removal in the next major release. */
export interface RunnerRegister<Id extends EngineId = EngineId> {
  in_flight_defaults?: InFlightDefaults<Id>;
  version: "0";
  host_id: string;
  personas?: WirePersona[];
  allowed_personas?: string[];
  blocked_personas?: string[];
  cwd_allowlist: string[];
  /** Engine IDs offered by this host. The server rejects the pre-rename
   *  value "claude" with invalid_capabilities; the runner renames a
   *  configured "claude" to "claude-code" before sending. */
  capabilities?: string[];
  /** Launch catalog per engine (ADR-0032 F4bc): the models (and their
   *  effort levels) the dashboard offers in the engine -> model -> effort
   *  cascade of LaunchDialog. Sourced from each engine package's
   *  EngineCapability by the runner at register time. */
  engines?: EngineCatalogEntry<Id>[];
  /** Build identity (issue #218) — distinct from `version` above, which is
   *  the ADR-0015 WIRE PROTOCOL version (message-shape compatibility).
   *  `build_revision` is the full 40-char git SHA the running runner
   *  artifact was built from ("unknown" when undeterminable), and
   *  `build_dirty` whether that build had uncommitted changes (tracked OR
   *  untracked). Absent = a runner build predating issue #218. Observability
   *  only: a mismatch against the server's own build revision is
   *  surfaced to the operator (dashboard), never used to reject the
   *  connection — docs-only commits, backports, and rolling deploy
   *  windows all make a legitimate SHA mismatch, and `version` above
   *  already carries the actual compatibility contract. */
  build_revision?: string;
  build_dirty?: boolean;
  /** CalVer project version and derived build channel (issue #288). Both
   *  are optional as a pair for pre-#288 runner compatibility. */
  build_version?: string;
  build_channel?: "dev" | "release";
  build_branch?: string;
  /** Current Antigravity CLI `agy --version` output (issue #410). Optional
   *  for older runners, disabled Antigravity, or an unavailable/invalid
   *  version probe; informational only. */
  antigravity_cli_version?: string;
}

/** runner -> server liveness ping; the topic carries the host_id, but it is
 *  sent in the payload too per the protocol.md schema. */
export interface RunnerHeartbeat {
  version: "0";
  host_id: string;
}

/** server -> runner, operator-only: launch a wrapper for agent_id. Under案A
 *  (ADR-0024) the server fills the sensitive fields: it allocates agent_id and
 *  mints the per-agent `token`; the operator only chose host/persona/cwd. cwd
 *  must be in the host's allow-list (T1). `server_url` is optional — when the
 *  server omits it, the runner supplies the wrapper socket URL from its own
 *  config (it already knows how to reach the server). `initial_prompt`, when
 *  set, is the wrapper's first turn. `resume_session_id` requests a resume
 *  (with the existence check (T3) and the local lock (F4)). */
export interface SpawnMessage {
  version: "0";
  agent_id: string;
  persona: WirePersona;
  /** Initial `display_name` (ADR-0050 D1, issue #209 D19/D20/MF-1). The
   *  operator's spawn custom name, or `persona.name`'s value at record
   *  time when none was given. Required: the runner refuses a spawn
   *  without it. */
  display_name: string;
  cwd: string;
  server_url?: string;
  token?: string;
  initial_prompt?: string;
  resume_session_id?: string;
  /** Engine to launch (ADR-0032 F4a, ADR-0057 F1). Omitted = "claude-code"
   *  (the pre-engine-select default), so old servers keep working. */
  engine?: EngineId;
  /** Launch-time model pick from the LaunchDialog cascade (ADR-0032
   *  F4bc), an EngineModelInfo.value. Omitted = engine default. */
  model?: string;
  /** Launch-time effort pick; one of the model's effort_levels.
   *  Omitted = model default. */
  effort?: string;
  /** Claude-only launch permission mode (ADR-0033 F4 追補, phase-15 D2).
   *  When present the runner relays this into the wrapper config so the
   *  session starts in this mode without waiting for the server's
   *  set_permission_mode push. Priority is "explicit spawn wins over the
   *  server-side store": the server records this into
   *  `KaoiroServer.PermissionModes` at spawn time so the persisted store
   *  matches the operator's latest intent. Restore paths (which do not
   *  pass through the LaunchDialog) omit this field and fall through to
   *  the persisted store value naturally. The Codex engine ignores it
   *  (sandbox/network changes use set_permission, ADR-0033 F3). */
  permission_mode?: PermissionMode;
  /** Codex / Antigravity launch permission: the sandbox axis (ADR-0033 F3,
   *  ADR-0057 F4c). On Codex the approval axis is pinned to "never" and
   *  not selectable; on Antigravity `approval` below is a separate,
   *  operator-selectable field. The Claude engine ignores this (its
   *  permission posture is the mode, pushed after join per #58). Omitted
   *  = "workspace-write". */
  sandbox?: PermissionAxesExt["sandbox"];
  /** Codex / Antigravity: allow network inside a workspace-write sandbox.
   *  Omitted = false. */
  network_access?: boolean;
  /** Antigravity-only launch approval axis (ADR-0057 F4c). Stage A fixes
   *  both sandbox and approval at spawn; mid-session change is Stage B0.
   *  Codex and Claude ignore this field. LaunchDialog offers four values
   *  for this engine; the server rejects "on-failure" even though the
   *  type admits it (wire compatibility with the shared
   *  `PermissionAxesExt["approval"]` enum). Omitted = "on-request". */
  approval?: PermissionAxesExt["approval"];
  /** Resume snapshot: the "last effective" resolved settings the server
   *  had cached for this agent (ADR-0014 F1 追補, phase-15 D8). Present
   *  either alongside `resume_session_id` (restore an existing SDK session
   *  and re-apply its snapshot) OR alongside `apply_resume_snapshot: true`
   *  (fresh-restore, phase-25: `/clear`/未発話で session_id が失われた
   *  agent を snapshot だけで同設定復元する). The runner relays this into
   *  the wrapper config so ext.resume_snapshot / ext.resume_drift can ride
   *  the wrapper's first state_change. */
  resume_snapshot?: ResolvedSnapshotExt;
  /** Fresh-restore flag (phase-25, ADR-0030 D8 / ADR-0014 F1 追補).
   *  Set to `true` on a spawn WITHOUT `resume_session_id` to request that
   *  the runner apply the accompanying `resume_snapshot` as if this were
   *  a resume operation — snapshot becomes SSOT for the engine-relevant
   *  privilege axes (5-case pair rule included). Absent / false = the
   *  ordinary fresh-spawn no-apply semantics from ADR-0014 F1 追補
   *  (藤 D1). Ignored (paired with resume_session_id) if both are set;
   *  the resume path already runs applyResumeSnapshot. */
  apply_resume_snapshot?: boolean;
  /** Session-transition correlation id, server-allocated per spawn
   *  (phase-27, #150). Mirrors the four-hop `request_id` discipline the
   *  session-reset flow already uses (ADR-0036 F7): the runner relays it
   *  into the wrapper config as `transition_id` and echoes it back on
   *  `SpawnResult`, so a late result and a join from an unrelated
   *  connection can both be discarded by CAS. Absent = legacy server;
   *  the runner passes nothing along and the spawn behaves as before. */
  request_id?: string;
}

/** server -> runner, operator-only: stop the wrapper for agent_id. */
export interface StopMessage {
  /** Stamped by the dashboard and re-normalized by the server's relay — see
   *  "version on the opaque-relay messages" above. */
  version: "0";
  agent_id: string;
}

/** server -> runner, operator-only: restart the wrapper for agent_id. */
export interface RestartMessage {
  /** The one relay shape the bundled dashboard never sends — see "version on
   *  the opaque-relay messages" above. Another client's restart is normalized
   *  to "0" by the server's relay, and an unstamped one warns like any other,
   *  so this is the relay path where the absent-version warning actually
   *  fires today. */
  version: "0";
  agent_id: string;
  /** Planned-disconnect correlation id (issue #256). New servers allocate
   *  it for each restart; new runners replace the entry's prior request id
   *  before relaunch so the wrapper echoes it as join `transition_id`.
   *  Optional for runner-first rolling deployment against an old server. */
  request_id?: string;
}

/** server -> runner, operator-only: switch a running agent to a different
 *  session_id under its bound cwd (ADR-0014, resume-swap). The runner keeps
 *  the SAME agent_id and cwd, retargets the resume pointer, and cycles the
 *  wrapper (kill -> relaunch) so the new session takes effect; the F4 local
 *  lock is transferred atomically from the old session_id to the new one.
 *  The wrapper channel's D5 reject-newcomer stays intact because the same
 *  agent_id relaunches only after the incumbent process has exited. */
export interface SwitchSessionMessage {
  version: "0";
  agent_id: string;
  resume_session_id: string;
  /** The agent's CURRENT `SessionPointers.snapshot`, attached by the server
   *  on a live switch (ADR-0014 F1 追補, phase-15 D8). Without it the
   *  relaunched wrapper would fall back to its original spawn-time snapshot
   *  and stamp a stale `ext.resume_snapshot` / `ext.resume_drift`. Absent
   *  when the pointer holds no snapshot yet, in which case the runner's
   *  apply helper is a no-op. */
  resume_snapshot?: ResolvedSnapshotExt;
  /** Session-transition correlation id, same semantics as
   *  {@link SpawnMessage.request_id} (phase-27, #150). A live switch
   *  reuses the SDK session id, so this is the only way to tell the
   *  connection this switch produced from the outgoing one. */
  request_id?: string;
}

/** Why a spawn failed (protocol.md). already_running = a live wrapper already
 *  owns the agent_id; cwd_not_found = the cwd is not in the host's allow-list;
 *  session_not_found = a resume/switch_session target failed the T3 existence
 *  check under the bound cwd; engine_auth_unsupported = Antigravity authentication
 *  declaration missing or markers refused; engine_auth_invalid = unrecognized
 *  Antigravity authentication declaration; permission_ceiling_conflict = an antigravity
 *  spawn declared an `antigravity.max_*` ceiling narrower than its own launch
 *  value (ADR-0057 F4c Stage B0, issue #359), rejected fail-closed; error =
 *  any other failure. */
export type SpawnFailReason =
  | "already_running"
  | "cwd_not_found"
  | "session_not_found"
  | "engine_auth_invalid"
  | "engine_auth_unsupported"
  | "permission_ceiling_conflict"
  | "error";

/** runner -> server: the outcome of a spawn; reason is set only on failure. */
export interface SpawnResult {
  version: "0";
  host_id: string;
  agent_id: string;
  ok: boolean;
  reason?: SpawnFailReason;
  /** Verbatim echo of {@link SpawnMessage.request_id} /
   *  {@link SwitchSessionMessage.request_id} (phase-27, #150). The server
   *  aborts a pending transition only when this matches the one it is
   *  holding, so a result that arrives after the transition was superseded
   *  or garbage-collected cannot tear down its successor. Absent = legacy
   *  runner (or a spawn the server issued without one); the server discards
   *  the correlation silently rather than acting on it. */
  request_id?: string;
}

/** operator -> server -> runner (Option E, ADR-0039): request a fresh probe
 *  of the engine's launch catalog (LaunchDialog "モデル一覧を再取得" button
 *  and cache-miss auto-refresh). host_id is derived from the topic; agent_id
 *  is intentionally absent — the catalog is per (host, engine), not per agent.
 *  The runner decides whether an actual probe runs by consulting its
 *  memory-only last-known-good cache: `force=true` bypasses the TTL check
 *  (button), `force=false`/omitted skips the probe if the cache entry is
 *  still fresh. On completion the runner emits an `EngineCatalogResult`
 *  addressed by `request_id`, and (on ok=true) re-registers the host so the
 *  usual `hosts` broadcast repaints LaunchDialog. */
export interface RefreshEngineCatalog {
  /** Stamped by the dashboard and re-normalized by the server's relay — see
   *  "version on the opaque-relay messages" above. */
  version: "0";
  /** Target engine. Currently only "claude-code" needs live probing —
   *  Codex advertises statically (ADR-0035 F1). */
  engine: EngineId;
  /** Correlation id for the paired EngineCatalogResult. Client-allocated
   *  UUIDv4; the runner echoes it verbatim. */
  request_id: string;
  /** True to bypass the runner's TTL check (manual refresh button); false
   *  or omitted honours the cache. */
  force?: boolean;
}

/** Closed vocabulary of catalog-probe failure reasons (ADR-0039). */
export type EngineCatalogFailReason =
  | "auth_failed"
  | "spawn_failed"
  | "cli_error"
  | "invalid_output"
  | "timeout"
  | "unsupported_engine"
  /** Codex `model/list` answered with the catalog bundled in the binary
   *  (signed out, offline, or a token that cannot be refreshed). */
  | "upstream_unavailable";

/** Closed vocabulary for a per-agent refresh_models completion (ADR-0039 F9
 *  v2, 藤 review turn-7 D2a). Superset-compatible with the shared probe
 *  failure vocabulary. Only the runner's `catalog_result` sends
 *  `unsupported_engine`: wrappers other than Claude Code do not register the
 *  control and send no refresh_models_result. */
export type RefreshModelsFailReason = EngineCatalogFailReason;

/** Payload of a `type: "refresh_models_result"` envelope (ADR-0039 F9 v2 =
 *  藤 review D2a). `agent_id` lives on the enclosing envelope frame — this
 *  payload MUST NOT duplicate it (see wrapper/agent-common/src/state.ts
 *  makeRefreshModelsResult, which builds the envelope). Only correlation
 *  fields go here so state_change latest-tracking is not affected — the
 *  envelope is transient (server.wrapper_channel skips AgentStates.put for
 *  it, client protocol.ts special-dispatches it before onEnvelope). The
 *  refreshed catalog itself arrives on the paired `state_change.ext.models`
 *  emitted immediately BEFORE the result envelope. */
export interface RefreshModelsResultPayload {
  request_id: string;
  ok: boolean;
  reason?: RefreshModelsFailReason;
  /** Present on success; size-only signal for the toast. */
  models_count?: number;
}

/** Legacy alias retained so consumers referencing `RefreshModelsResult` in
 *  a "flat" client-shaped view (agent_id merged in) keep compiling; the
 *  wire payload uses `RefreshModelsResultPayload` only. */
export interface RefreshModelsResult {
  agent_id: string;
  request_id: string;
  ok: boolean;
  reason?: RefreshModelsFailReason;
  models_count?: number;
}

/** runner -> server -> operator (agents:lobby, operator-only): completion
 *  report for a RefreshEngineCatalog request (ADR-0039). Failure carries a
 *  closed-vocab `reason`. `models_count` on success is a size-only signal
 *  for the operator UI toast; the actual catalog reaches the client via the
 *  refreshed `hosts` broadcast triggered by the runner's re-register. */
export interface EngineCatalogResult {
  version: "0";
  host_id: string;
  engine: EngineId;
  request_id: string;
  ok: boolean;
  reason?: EngineCatalogFailReason;
  models_count?: number;
}

/** server -> runner, operator-only: list the resume candidates under cwd
 *  (ADR-0014 F2). `engine` scopes the listing to one engine's session store
 *  (ADR-0032 F8, ADR-0057 F1); omitted = "claude-code".
 *
 *  This models what the RUNNER receives, which is not what the client sent:
 *  the server strips `host_id` and, when `cwd` was omitted, resolves it from
 *  SessionPointers via `agent_id` and puts it on the payload. So `cwd` is
 *  always present by the time it reaches the runner, while `agent_id`
 *  survives only on the detail-view path (the LaunchDialog path never sends
 *  one). The client must supply at least one of the two — sending both is
 *  accepted, and an explicit `cwd` simply wins. */
export interface EnumerateSessions {
  /** Stamped by the dashboard and re-normalized by the server's relay — see
   *  "version on the opaque-relay messages" above. */
  version: "0";
  /** Present when the operator opened the listing from an agent's detail
   *  view; absent on the LaunchDialog path. */
  agent_id?: string;
  cwd: string;
  engine?: EngineId;
}

/** Minimal per-session metadata (T2: minimal, operator-only). mtime is the
 *  JSONL file's last-modified time; summary is optional and may be absent. */
export interface SessionMeta {
  session_id: string;
  summary?: string;
  mtime?: string;
}

/** runner -> server: the resume candidates under cwd (response to
 *  enumerate_sessions, ADR-0014 F2). Forwarded operator-only by the server.
 *  `engine` echoes the request's engine so a dashboard awaiting one
 *  engine's list ignores a stale reply for another. */
export interface RunnerSessions {
  version: "0";
  host_id: string;
  cwd: string;
  sessions: SessionMeta[];
  engine?: EngineId;
  /** The runner omitted candidates or metadata to fit the relay limit.
   *  Engine-specific enumeration limits apply independently. */
  truncated?: true;
}

// Session-reset control flow (ADR-0036 F7, phase-17 17-1). The four-hop
// SSOT: client -> server (SessionResetRequest), server -> runner
// (ResetSessionCommand), runner -> server (SessionResetResult), then
// server -> clients (SessionResetStarted / Completed / Failed). Every hop
// carries the same `request_id` so late `session_reset_result` messages
// and stale broadcasts can be discarded by generation on the receiver.

/** client -> server, operator-only (ADR-0036 F1, phase-17 17-1). Sent
 *  only when the dashboard trims the composer input to an exact
 *  `/new` or `/clear` with no attachments. The server validates
 *  operator role / live agent / capability / state / pending lock
 *  before relaying to the runner. */
export interface SessionResetRequest {
  agent_id: string;
  mode: SessionResetMode;
}

/** server -> runner, operator-only (ADR-0036 F2/F7, phase-17 17-1/17-5).
 *  Instructs the runner supervisor to kill the current wrapper for
 *  agent_id and fresh-relaunch (no resume_session_id) while re-applying
 *  the last-effective snapshot from phase-15 D8. `previous_session_id`
 *  is the SessionPointer's current session_id at lock-acquire time —
 *  supplied by the server so the runner's rollback branch can resume
 *  the RIGHT session (not a possibly-stale spawn-time value that has
 *  since been switched via `switch_session`). Absent when the pointer
 *  has no session_id yet (fresh spawn edge case).
 *
 *  `resume_snapshot` (ADR-0014 F1 追補「resume 時の privilege 三軸再適用」,
 *  phase-22): the server attaches the CURRENT `SessionPointers.snapshot`
 *  at lock-acquire time so the runner re-applies the last-effective
 *  privilege axes (sandbox / network_access / permission_mode) to the
 *  fresh wrapper. Absent when the pointer has no snapshot yet (pre-D8
 *  legacy or fresh agent), in which case the runner's apply helper is
 *  a no-op and the fresh wrapper falls to engine defaults. */
export interface ResetSessionCommand {
  version: "0";
  agent_id: string;
  mode: SessionResetMode;
  request_id: string;
  previous_session_id?: string;
  resume_snapshot?: ResolvedSnapshotExt;
}

/** runner -> server (ADR-0036 F7, phase-17 17-1/17-5). Report of a reset
 *  attempt's outcome. `ok=true` marks fresh-relaunch success (the
 *  server keeps the reset in `:awaiting_connect` until the fresh
 *  wrapper's channel join). `ok=false` requires a `reason` from the
 *  closed vocabulary. `to_session_id` is the session_id the runner
 *  already knows (rarely populated — Claude reports its ID via init
 *  in the wrapper's own state_change, Codex's thread ID is lazy), so
 *  the field is optional / nullable and the server prefers the value
 *  the wrapper itself reports at join time. */
export interface SessionResetResult {
  version: "0";
  host_id: string;
  agent_id: string;
  mode: SessionResetMode;
  request_id: string;
  ok: boolean;
  reason?: SessionResetErrorReason;
  /** Present only when `reason === "permission_ceiling_conflict"` (issue
   *  #397): one entry per axis the reset's resume snapshot exceeded. */
  ceiling_conflict?: PermissionCeilingConflictAxis[];
  to_session_id?: string | null;
}

/** server -> clients (ADR-0036 F7, phase-17 17-1). Fired once the server
 *  accepts a reset request, before the runner replies. The UI shows
 *  "starting a new session" and disables the composer until Completed
 *  or Failed lands. */
export interface SessionResetStarted {
  request_id: string;
  agent_id: string;
  mode: SessionResetMode;
  /** Who asked (protocol.md / ADR-0043 D1). `agent_self` is the agent's own
   *  broker-approved `request_session_reset`; `operator` is the Composer's
   *  `/new` / `/clear`. Operator-only disclosure — this broadcast is role
   *  gated (ADR-0021), so viewers never see either this or `reason`. */
  origin: SessionResetOrigin;
  previous_session_id?: string;
  /** Present only on `agent_self` and `director`, and only when the agent
   *  supplied one: the sentence it gave in the approval dialog. Never
   *  echoed back into any engine input. */
  reason?: string;
  /** Present only on `director` (issue #677): the requesting agent and the
   *  work grant that authorized the request. */
  requested_by?: { kind: "agent"; id: string };
  work_id?: string;
}

/** server -> clients (ADR-0036 F7, phase-17 17-1). Fired once the runner
 *  reports a successful fresh relaunch. `to_session_id` is null when the
 *  new session ID has not been reported yet (Codex lazy採番); the
 *  matching boundary marker's `to_session_id` is patched later by the
 *  same request_id. */
export interface SessionResetCompleted {
  request_id: string;
  agent_id: string;
  mode: SessionResetMode;
  previous_session_id?: string;
  to_session_id: string | null;
}

/** server -> clients (ADR-0036 F7, phase-17 17-1). Fired on any reset
 *  failure. The reason names whether the rollback recovered the old
 *  session (`spawn_failed` / `timeout`) or not (`rollback_failed`). */
export interface SessionResetFailed {
  request_id: string;
  agent_id: string;
  mode: SessionResetMode;
  reason: SessionResetErrorReason;
  /** Present only when `reason === "permission_ceiling_conflict"` (issue
   *  #397): one entry per axis the reset's resume snapshot exceeded. */
  ceiling_conflict?: PermissionCeilingConflictAxis[];
}

/** session_boundary log-marker payload (ADR-0036 F3, phase-17 17-1).
 *  Appended to AgentStates on `new` (end of ring) and after a
 *  history_reset on `clear` (head of ring). `to_session_id` may be null
 *  when the fresh session's ID has not been reported yet; the same
 *  request_id lets the server patch it on the first ID report. */
export interface SessionBoundaryMarker {
  mode: SessionResetMode;
  request_id: string;
  ts: string;
  previous_session_id?: string;
  to_session_id?: string | null;
}

export * from "./work-settings.js";
