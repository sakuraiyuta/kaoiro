import type { RecoveryReporter } from "@kaoiro/wrapper-core";
import { type OperatorAnswer, type OperatorAnswers, permissionSyncFailure } from "@kaoiro/agent-common";
import { AppServerContextMeter } from "./app_server_context.js";
// CodexHost owns the persistent app-server session, state machine, tool bridge
// and delivery accounting for a wrapper lifetime.

import type { AppServerHistoryJob } from "./app_server_replay.js";
import { AppServerAdmissionError, AppServerHostRuntime, type AppServerHostRuntimeOptions } from "./app_server_host_runtime.js";
import { AppServerSession } from "./app_server_session.js";
import { AppServerConnectionError, type RpcWriteState } from "./app_server_rpc.js";
import { AppServerTurnStartUnknownError, type AppServerApprovalOptions, type AppServerForeignTurn } from "./app_server_transport.js";
import { APPROVAL_POLICIES, isApprovalPolicy, type ApprovalPolicy } from "./app_server_approval.js";
import { SteerRecord, type SteerOutcome, type SteerResponse } from "./app_server_steer.js";
import type { AppServerRateLimits } from "./app_server_telemetry.js";
import { codexAccountRateLimits, readStartupRateLimits, type StartupRateLimitTransportFactory } from "./startup_rate_limits.js";
import { type CodexPermissionAssessment } from "./app_server_permission.js";
import { successfulResetEffort, AppServerSettingsError } from "./app_server_settings.js";
import { prepareCodexToolHome } from "./tool_home.js";
export { BRIDGE_TOOL_TIMEOUT_SEC } from "./bridge_policy.js";
import { randomUUID } from "node:crypto";
import type {
  PermissionObservation,
  PermissionSelection,
  PermissionSubmission,
  PermissionSyncMessage,
  WrapperPermissionLifecycleMessage,
} from "@kaoiro/protocol";
import { DeliveryPolicyController, PermissionSyncTimeoutError } from "@kaoiro/wrapper-core";
import { StateChangeDedup, initialMachineState, makeAttachRejected, makeInstructionRejected, makeLog, makeTask, makeResult, makeStateChange, stepState } from "@kaoiro/agent-common";
import type { AdapterEvent, EffectiveStatusSnapshot, EngineAdapter, Envelope, KaoiroState, MachineState, ModelSource, PendingPermissionExt, PendingQuestionExt, PermissionMode, AttachRejectedPayload, InstructionRejectedPayload, ResolvedSnapshotExt, ResultPayload, SwitchErrorExt, ToolDescriptor, WhoamiSnapshot, WrapperConfig } from "@kaoiro/agent-common";
import { writeRedactedStderr } from "@kaoiro/agent-common";
import { clipText, computeResumeDrift, effectiveStatusEnvelopeFields, effectiveStatusWhoamiFields } from "@kaoiro/agent-common";
import { codexExecFailureRelay } from "./adapter.js";
import {
  assertCuratedModelCompatible,
  CodexClientVersionTooOldError,
  effortLevelsForModel,
  resolveCodexCatalog,
} from "./catalog.js";
import { effectiveNetworkAccess } from "./network_access.js";
import {
  applyPermissionSyncState,
  beginPermissionExecution,
  canSubmitPermission,
  createPermissionState,
  permissionObservationApplied,
  permissionObservationFailed,
  projectPermissionState,
  requestPermission,
  setPermissionSyncSupport,
  type PermissionState,
} from "./permission_state.js";
import { codexRateLimitsFromRolloutIn, codexRolloutsRoot, type CodexRateLimitSnapshot, type CodexRateLimitWindow, type CodexPermissionRolloutCursor } from "./rollout.js";
import { codexTurnTraceCaptureDir, defaultCodexTurnTraceDir, pruneCodexTurnTraceCaptureDirs } from "./turn_diagnostics.js";
import {
  MAX_ATTACHMENTS_PER_INSTRUCTION,
  MAX_INFLIGHT_UPLOADS,
  PENDING_UPLOAD_GC_INTERVAL_MS,
  PENDING_UPLOAD_TTL_MS,
  PROTOCOL_FILE_SIZE_LIMIT_BYTES,
  cleanupLocalImages,
  materializeLocalImages,
  parseChunkPayload,
  sweepOrphanLocalImages,
  type PendingUpload,
  type MaterializeLifecycle,
  type UploadMeta,
  validateClose,
  validateOpen,
} from "./upload.js";

type CodexCatalog = ReturnType<typeof resolveCodexCatalog>;
const DEFAULT_PERMISSION_SYNC_WARNING_MS = 10_000;
/** app-server child process shutdown timeout (issue #391). AppServerRpc's
 *  own default (5000ms, `app_server_rpc.ts`) matches the runner's
 *  `RESET_TERMINATION_GRACE_MS` (`runner/src/supervisor.ts`) almost exactly,
 *  leaving no margin for the wrapper's own close() to finish before the
 *  runner's SIGKILL lands. Set below that grace so the app-server child's
 *  SIGKILL escalation (if the child ignores SIGTERM) completes with room to
 *  spare. */
const APP_SERVER_SHUTDOWN_TIMEOUT_MS = 2_000;
/** Bounds an unstarted turn's hang, rather than budgeting human recovery time. */
export const DEFAULT_PERMISSION_GATE_TIMEOUT_MS = 30_000;
const PERMISSION_GATE_RECOVERY = "Permission dispatch is blocked. The operator can reapply the same permission values to allocate a new revision, then resend the cancelled instruction. No automatic resend occurs.";

type PermissionDispatchWait = {
  generation: number;
  deadline: number | null;
  blocked: { revision: number; reason: string } | null;
};

/** Why a live host turn was abandoned from outside before its own end.
 *  Every entry point that invalidates the turn scope for such a reason
 *  records one of these (`#abandonTurn`), and `onTurnEnd` reports it next
 *  to the SDK terminal it may still deliver — the terminal is then an
 *  observation, never a boundary a deferred reset may ride (issue #347
 *  reviews R2 / R3). */
export type TurnAbandonment =
  | "operator_interrupt"
  | "watchdog_interrupt"
  | "watchdog_fail_stop"
  | "host_close";

export type CodexLifecycleEvent =
  | { kind: "turn_start"; turnToken: string }
  | { kind: "sdk_event"; turnToken: string; type: string }
  | {
      kind: "terminal";
      turnToken: string;
      type: "turn.completed" | "turn.failed";
      authoritative: boolean;
    }
  | { kind: "stream_eof"; turnToken: string; terminalSeen: boolean }
  | {
      kind: "permission_gate_blocked" | "permission_gate_released" | "permission_gate_timeout";
      turnToken: string;
      revision: number;
      reason: string;
    };

type AttemptedTurnSettings = {
  effortFromStartup: boolean;
  appServer?: { resolvedEffort?: string; switchFailureReason?: AppServerSettingsError["reason"] };
  model: string | null;
  effort: string | null;
  effortReset: boolean;
  accountDefault: boolean;
  resolutionGeneration: number;
  permission: {
    submission: PermissionSubmission;
    cursor: CodexPermissionRolloutCursor;
  } | null;
};

/** The app-server approval axis (ADR-0064). An advertisement fixes every axis
 * it omits, so sandbox and network are advertised at their most permissive
 * value, which keeps them as unclamped as without an advertisement. */
export const CODEX_APPROVAL_SWITCH_AXES = Object.freeze({
  sandbox: { max: "danger-full-access" },
  network_access: { max: true },
  approval: { max: "never", values: [...APPROVAL_POLICIES] },
});

/** The trial fixes sandbox and network by leaving them out (ADR-0064 D6). */
export const CODEX_TRIAL_SWITCH_AXES = Object.freeze({
  approval: CODEX_APPROVAL_SWITCH_AXES.approval,
});

function initialStatusExtFromCatalog(
  catalog: CodexCatalog,
  model: string | null,
  permissionSyncSupported = false,
  approvalAxis = false,
  standalone = false,
): Record<string, unknown> {
  return {
    engine: "codex",
    session_capabilities: {
      supports_attachments: true,
      attachment_types: ["image"],
      supports_user_input_dialog: true,
      supports_model_switch: catalog.length > 0,
      // Phase-23 dogfood 再回帰対策 (藤 修正版方針 3): exact match の
      // effort_levels 、無ければ catalog intersection (fail-closed) の
      // length で判定。model=null (account default 経路 / 前回セッション
      // が turn 未完了で snapshot 未 stamp) でも catalog に共通 effort
      // levels があれば true を stamp、UI 側 effort switch button が
      // 有効化される (dashboard も同じ helper 相当の 2 段階 fallback)。
      supports_effort_switch:
        effortLevelsForModel(catalog, model).length > 0,
      supports_session_reset: true,
      session_reset_modes: ["new", "clear"],
      supports_context_usage: true,
      supports_permission_switch: permissionSyncSupported,
      ...(permissionSyncSupported && approvalAxis
        ? { permission_switch_axes: standalone ? CODEX_TRIAL_SWITCH_AXES : CODEX_APPROVAL_SWITCH_AXES }
        : {}),
    },
    ...(catalog.length > 0 ? { models: catalog } : {}),
  };
}

/** Who produced a `send()`; only operator input may be steered. */
export type CodexSendSource = "operator" | "synthetic" | "reset_notice";
export interface CodexSendOptions {
  source?: CodexSendSource;
  intent?: "early" | "normal";
  pendingRow?: PendingUserRow;
}
/** `waiting` says that the row's input has not started and still will. */
export interface PendingUserRow { row: Envelope; images: boolean; waiting: boolean; }

type QueuedTurn = {
  input: string | Array<{ type: "text"; text: string } | { type: "local_image"; path: string }>;
  tempDir?: string;
  conversationIds?: readonly string[];
  turnToken?: string;
  source?: CodexSendSource;
  arrival?: number;
  pendingRow?: PendingUserRow | undefined;
  /** A precondition-rejected steer holds its receive-order slot until its
   * fallback decision is known. Dispatch must never consume the placeholder. */
  placeholder?: true;
  questionId?: string;
};

function isPeerRoot(turn: QueuedTurn): boolean {
  return turn.source === undefined && turn.conversationIds !== undefined &&
    turn.placeholder !== true;
}

interface ActiveSteer {
  record: SteerRecord;
  token: string;
  turnId: string;
  text: string;
  arrival: number;
  placeholder?: QueuedTurn;
  pendingRow?: PendingUserRow;
  ia?: CodexInterAgentSteerHooks;
  response?: SteerResponse;
  writeState?: () => RpcWriteState;
  itemConflict?: boolean;
  observed?: boolean;
  terminal?: "T" | "X";
}

const MAX_STEERS_PER_TURN = 8;
const MAX_IA_STEERS_PER_TURN = 3;
const MAX_IA_OVERTAKES_PER_TURN = 2;

export interface CodexInterAgentSteerHooks {
  admit: (turnToken: string, arrival: number) => string | null;
  onAdmit: (turnToken: string, batchId: string) => void;
  onPrecondition: (turnToken: string, batchId: string, arrival: number) => boolean;
  onResponse: (turnToken: string, batchId: string, response: SteerResponse) => void;
  onItem: (turnToken: string, batchId: string) => void;
  onTerminal: (turnToken: string, batchId: string) => void;
  onSettle: (turnToken: string, batchId: string, response: SteerResponse, observed: boolean,
    writeState: RpcWriteState, itemConflict: boolean, terminal: "T" | "X") => void;
}

export interface CodexHostOptions {
  /** Every shown instruction, also one that `send()` has not received yet. */
  pendingRows?: readonly PendingUserRow[];
  recovery?: RecoveryReporter;
  deliveryPolicy?: DeliveryPolicyController;
  appServerSessionFactory?: AppServerHostRuntimeOptions["createSession"];
  /** Invoked on every state transition with the common envelope. */
  onState: (envelope: Envelope) => void;
  onTask?: (envelope: Envelope) => void;
  /** Invoked per relayable log line (assistant text / tool call / result). */
  onLog?: (envelope: Envelope) => void;
  /** Settles only this token's conversations. SDK failures carry free-form
   * detail; unstarted cancellations carry a structured reason. The CLI maps
   * both through the shared safe classifier before resolving peer notices. */
  onTurnEnd?: (info: {
    /** Immutable identity of this exact host turn. */
    turnToken: string;
    conversationIds: readonly string[];
    error?: { reason?: string; detail?: string };
    /** Set when the turn's input was possibly handed to the engine but its
     * outcome could not be established, so it must not be reported as a
     * failure before handoff. `reason` is a current value, not a contract. */
    handoff?: { outcome: "unknown"; reason: string };
    cancellation?: { kind: "watchdog_fail_stop" | "permission_gate"; started: false };
    /** Set only when the SDK itself declared the turn's end. A stream that
     * merely ended, a rejected run, or a cancellation never sets it, so a
     * consumer that must act only on a real turn boundary (the deferred
     * session reset, ADR-0043 D3) reads this rather than inferring from
     * `error` (issue #347 M1). */
    terminal?: "turn.completed" | "turn.failed";
    /** Set when the turn was abandoned from outside before its end (see
     * `TurnAbandonment`). Kept separate from `terminal`: the SDK may still
     * deliver a terminal it had already produced, and that observation must
     * not make an abandoned turn eligible for a deferred reset. */
    abandoned?: TurnAbandonment;
  }) => void;
  /** The exact boundary at which an already-queued input begins an SDK turn.
   * Queue insertion intentionally does not count as dispatch (#237). */
  onTurnStart?: (info: { turnToken: string; conversationIds: readonly string[] }) => void;
  /** Exec: the first child stdout event proves stdin was written and closed.
   * App-server: the validated turn/start response proves the input was
   * accepted. Neither proves the model saw it. */
  onInputHandedOff?: (info: { turnToken: string; handoff: "exec_input_written" | "turn_start_accepted" }) => void;
  /** Synchronous final input check. Undefined preserves the queued input;
   * null skips it without starting an SDK turn. */
  prepareInput?: (turnToken: string) => { text: string; conversationIds: readonly string[] } | null | undefined;
  /** Wrapper-local lifecycle evidence for the Codex stream. This is kept out
   * of transcript envelopes because it exists to diagnose SDK wedges. */
  onLifecycle?: (event: CodexLifecycleEvent) => void;
  /** Exact SDK boundary, before lifecycle telemetry or failure persistence.
   * This is intentionally separate from the fail-soft observation sink. */
  onTurnBoundary?: (info: { turnToken: string }) => void;
  /** Invoked after this host turn has fully left or been dropped from the
   * stream path. Unlike stream_eof, this also covers timeout cleanup, stream
   * rejection, and queued fail-stop cancellation. */
  onTurnFinalized?: (info: { turnToken: string }) => void;
  /** Accepted projection while the exact SDK turn is active. */
  onTurnProgress?: (info: { turnToken: string; modelWaiting: boolean }) => void;
  /** Acknowledgement or broker transition without a progress projection. */
  onTurnWaitMode?: (info: { turnToken: string; modelWaiting: boolean }) => void;
  /** An approval or a question of the active turn is not open any more. */
  onTurnWaitEnded?: (info: { turnToken: string }) => void;
  /** Called when watchdog grace expires. The active token is deliberately not
   * settled: its outcome remains owned by supervisor recovery. */
  onWatchdogFailStop?: (info: {
    turnToken?: string;
    conversationIds: readonly string[];
    attribution: "exact" | "unattributed";
  }) => void;
  /** Server-composed personality + common footer (ADR-0029 F5), injected as
   *  a developer-role message via config.developer_instructions (ADR-0032
   *  F3, verified 2026-07-10). */
  appendSystemPrompt: string;
  /** instruction_rejected sink (file-upload spec). */
  onInstructionRejected?: (envelope: Envelope) => void;
  /** Present when the wrapper declares the operator-steer mechanism (app-server
   * backend, host ceiling not off); `available` reads whether the current join
   * echoed operator_input_modes. */
  operatorSteer?: { available: () => boolean };
  interAgentSteer?: { available: () => boolean };
  /** Present only when the app-server approval axis is opted in for this
   * persona (ADR-0064); `decide` is the shared permission broker. */
  appServerApprovals?: AppServerApprovalOptions;
  /** The standalone trial (ADR-0064 D6): turns start at approval `untrusted`
   * and approval is the only axis the operator can switch. */
  standalone?: boolean;
  /** Synchronous: true while a join or rejoin's permission sync is unresolved. */
  permissionSyncPending?: () => boolean;
  /** Synchronous: true while a session reset is reserved, dispatching or accepted. */
  liveInputBlocked?: () => boolean;
  answerSlot?: OperatorAnswers;
  /** attach_rejected sink for malformed / unsupported upload frames. */
  onAttachRejected?: (envelope: Envelope) => void;
  /** Reports the thread id (kaoiro session_id) once known (ADR-0014). */
  onSessionId?: (sessionId: string) => void;
  /** Common tools served to codex through the MCP bridge (ADR-0032 F5):
   *  inter-agent tools + ask_user_question. Empty/omitted = no bridge. */
  toolDescriptors?: ToolDescriptor[];
  /** Origin of the model resolved by the CLI at startup (ADR-0032 F4bc
   *  addendum, phase-15). "launch" / "env" / "config" means the wrapper
   *  received an explicit pick and stays with that source; leave undefined
   *  when config.model is unset so account default applies. */
  modelSource?: ModelSource;
  /** Origin of the effort resolved by the CLI at startup. Same semantics
   *  as modelSource; undefined when config.effort is unset. */
  effortSource?: ModelSource;
  /** Resume pointer: an existing codex thread id (UUIDv7). */
  resumeSessionId?: string;
  /** Resume snapshot from the server (ADR-0014 F1 追補, phase-15 D8):
   *  the "last effective" resolved values captured before this relaunch.
   *  Only set on a resume launch; absent on a fresh spawn. When set, the
   *  host stamps ext.resume_snapshot and ext.resume_drift on every
   *  state_change alongside ext.effective. */
  resumeSnapshot?: ResolvedSnapshotExt;
  /** Resolves the latest per-window rate-limit snapshots from the Codex
   *  rollout. Injectable so tests can script snapshots without a rollout
   *  file. Defaults to `codexRateLimitsFromRolloutIn(codexRolloutsRoot(), …)`. */
  rateLimitResolver?: (
    sessionId: string,
  ) => Promise<Map<CodexRateLimitWindow, CodexRateLimitSnapshot>>;
  startupRateLimitResolver?: (signal: AbortSignal) => Promise<Map<CodexRateLimitWindow, CodexRateLimitSnapshot>>;
  startupRateLimitTransportFactory?: StartupRateLimitTransportFactory;
  /** ISO timestamp source; injectable for tests. */
  now?: () => string;
  /** Epoch clock for deterministic upload TTL tests. */
  nowMs?: () => number;
  /** Overrides the bundled CLI version for deterministic compatibility tests. */
  codexClientVersion?: string;
  /** Whether the current server join negotiated the permission selector. */
  permissionSyncSupported?: boolean;
  /** Gates each successor turn while a negotiated join awaits its sync. */
  waitForPermissionSync?: () => Promise<void>;
  /** Warns after this wait without releasing the barrier. */
  permissionSyncWarningMs?: number;
  /** Deadline override for deterministic dispatch-gate tests. */
  permissionGateTimeoutMs?: number;
  /** Rollout root used for per-turn permission confirmation. */
  permissionRolloutRoot?: string;
  /** Persists a wrapper-observed permission lifecycle event. */
  onPermissionLifecycle?: (event: WrapperPermissionLifecycleMessage) => void;
  /** Test seam for deterministic materialization lifecycle races. */
  materializeImages?: (
    agentId: string,
    uploads: PendingUpload[],
    lifecycle: MaterializeLifecycle,
  ) => Promise<{ dir: string; paths: string[] }>;
  /** Test seam for ordering the startup sweep against image materialization. */
  sweepImages?: typeof sweepOrphanLocalImages;
  /** Local directory for failure-only Codex turn traces. Production defaults
   * to ~/.kaoiro/codex-turn-traces; tests inject a temporary directory. */
  turnTraceDir?: string;
}

/** Ceiling on an operator approval wait opened from inside a bridge tool
 *  call (issue #347). Below `BRIDGE_TOOL_TIMEOUT_SEC` on purpose: codex
 *  cancels the call at that point, which can cross the answer, so a wait
 *  that outlived it could be answered "allow" for a call the model has
 *  already seen fail. The wrapper denies first instead. The turn-scope
 *  abort (see `#turnScope`) covers the other ways a call dies; this bound
 *  is only for the timeout codex applies on its own. */
export const CODEX_APPROVAL_TIMEOUT_MS = 300_000;

function rateLimitsDiffer(
  a: Map<CodexRateLimitWindow, CodexRateLimitSnapshot>,
  b: Map<CodexRateLimitWindow, CodexRateLimitSnapshot>,
): boolean {
  if (a.size !== b.size) return true;
  for (const [window, next] of b) {
    const prev = a.get(window);
    if (prev === undefined) return true;
    if (
      prev.utilization !== next.utilization ||
      prev.resets_at !== next.resets_at
    ) {
      return true;
    }
  }
  return false;
}

export class CodexHost implements EngineAdapter {
  readonly #config: WrapperConfig;
  /** Last-applied display_name sync revision (issue #187 段階3, D15,
   *  renamed issue #209 D19/D23) — see `AgentHost`'s identical field in
   *  `@kaoiro/claude-code` for the reasoning shared across both
   *  engines. */
  #displayNameRevision = 0;
  readonly #options: CodexHostOptions;
  readonly #deliveryPolicy: DeliveryPolicyController;
  readonly #contextMeter = new AppServerContextMeter();
  #compacting = false;
  #compactOwner: { threadId: string; turnId: string } | null = null;
  #pendingCompact: { threadId: string; turnId: string; active: boolean }
    | null = null;

  #setCompacting(active: boolean): void {
    // Do not refresh duplicate notices after the state dedup's 30s window.
    if (this.#compacting === active) return;
    this.#compacting = active;
    this.#emitState(this.#machine.state);
  }

  #clearCompacting(): void {
    this.#compactOwner = this.#pendingCompact = null;
    this.#setCompacting(false);
  }
  #appRuntime: AppServerHostRuntime | null = null;
  #appTurnToken: string | null = null;
  #peerTurn = false;
  #startupSettingsUncommitted = true;
  #appFailure: unknown = null;
  #historyJob: AppServerHistoryJob | null = null;
  readonly #now: () => string;
  #machine: MachineState = initialMachineState();
  #stateDedup = new StateChangeDedup();
  #sessionId: string | null = null;
  #model: string | null;
  #modelPending: string | null = null;
  #modelLastGood: string | null = null;
  #modelSource: ModelSource | null;
  #effort: string | null;
  #effortPending: string | null = null;
  #effortLastGood: string | null = null;
  #effortResetPending = false;
  #effortResetOnce = false;
  #switchErrorOnce: SwitchErrorExt | null = null;
  readonly #operatorSwitchedFields = new Set<keyof ResolvedSnapshotExt>();
  #effortSource: ModelSource | null;
  readonly #resumeSnapshot: ResolvedSnapshotExt | null;
  readonly #sandbox: NonNullable<WrapperConfig["sandbox"]>;
  readonly #networkAccess: boolean;
  #permissionState: PermissionState;
  #permissionCloseWake: (() => void) | null = null;
  #permissionDispatchWake: (() => void) | null = null;
  readonly #permissionSyncWarningMs: number;
  readonly #cwd: string = process.cwd();
  readonly #catalog: CodexCatalog;
  #pendingPermission: PendingPermissionExt | null = null;
  #pendingQuestion: PendingQuestionExt | null = null;
  #appServerWaitChanged: (() => void) | undefined;
  /** Queued SDK input. A local_image temp directory belongs to exactly one
   * turn and is deleted from #runAppServerTurn's finally path. `conversationIds`
   * (issue #127 must-fix 1; extended issue #211 段階3 direction 2 for
   * coalescing) tags a turn injected to answer inter-agent message(s);
   * undefined for an ordinary operator instruction, one entry for an
   * ordinary inter-agent turn, multiple entries when several same-peer
   * pending messages were coalesced into this one turn. Threaded through
   * #runAppServerTurn so onTurnEnd resolves exactly this turn's conversation(s). */
  readonly #queue: QueuedTurn[] = [];
  #arrivalSeq = 0;
  readonly #steers = new Map<string, ActiveSteer>();
  readonly #steerWritesByToken = new Map<string, number>();
  readonly #iaSteerWritesByToken = new Map<string, number>();
  readonly #iaOvertakesByToken = new Map<string, number>();
  readonly #pendingIaPreconditions = new Set<string>();
  readonly #iaPlaceholders = new Map<string, QueuedTurn>();
  readonly #pendingUploads = new Map<string, PendingUpload>();
  /** Includes dirs still being materialized, queued, or streaming. */
  readonly #activeTempDirs = new Set<string>();
  /** Incremented before interrupt/close cleanup; makes in-flight async
   * materialization observe cancellation before it can enqueue a turn. */
  #lifecycleGeneration = 0;
  readonly #nowMs: () => number;
  #gcTimer: ReturnType<typeof setInterval> | null = null;
  #wake: (() => void) | null = null;
  #abort: AbortController | null = null;
  /** Lifetime of the host turn as seen by bridge tool calls (issue #347
   * M2). Aborted on interrupt, watchdog stop, close, and at every terminal
   * path BEFORE the terminal state is emitted, so a handler waiting on the
   * operator settles (as a deny) while the machine is still in the state
   * that wait created. Distinct from `#abort`, the SDK-facing signal: that
   * one is only ever aborted to cut the SDK short, never on normal end. */
  #turnScope: AbortController | null = null;
  /** How the active turn was abandoned before its end, if it was. Set only
   * through `#abandonTurn`, synchronously at each entry point and before any
   * await there, and only while the turn scope is still live — the turn's
   * own ends (`#endTurnScope`: terminal, EOF, rejected run) close the scope
   * first, so an abandonment landing after the terminal was observed does
   * not retroactively mark a finished turn. Cleared when the next turn takes
   * the token. */
  #turnAbandoned: TurnAbandonment | null = null;
  /** Present only while the SDK is executing one host turn. */
  #activeTurnToken: string | null = null;
  #bridgeTurnApproval: { token: string; approval: ApprovalPolicy } | null = null;
  #activeTurnConversationIds: readonly string[] = [];
  #closed = false;
  #peerDue = false;
  #watchdogFailStopped = false;
  /** Fail-stop cleanup is started synchronously with queue removal, then
   * awaited by recovery/tests without ever including the active turn. */
  #watchdogQueuedCleanup: Promise<void> = Promise.resolve();
  /** Tail of the cleanups started by #dropQueuedTempTurns. close() does not
   * await its drop, so a later drop awaits this to keep run() from resolving
   * with image directories still being removed. */
  #droppedTempCleanup: Promise<void> = Promise.resolve();
  /** Invalidates an older turn's asynchronous account-default refresh. */
  #modelResolutionGeneration = 0;
  /** Latest per-window rate-limit snapshot (mirrors AgentHost's #rateLimits).
   *  Populated when a session id becomes known and after each terminal
   *  ThreadEvent — Codex has no in-stream rate_limit event, unlike Claude. */
  readonly #rateLimits = new Map<
    CodexRateLimitWindow,
    CodexRateLimitSnapshot
  >();
  /** In-flight guard for #refreshRateLimits(): coalesces multiple concurrent
   *  refresh triggers so a slow rollout tail cannot pile up work. */
  #rateLimitsInflight = false;
  /** Session whose startup rollout snapshot was already attempted. The CLI
   *  initializes resumed sessions before its first state, while run() also
   *  invokes the same method as a safety net; this keeps that startup read
   *  exactly once per session. */
  #rateLimitsInitializedSessionId: string | null = null;
  #nativeRateLimitsSeen = false;
  /** The fresh-idle account probe is one-shot; aborting it cannot be undone. */
  readonly #startupRateLimitAbort = new AbortController();
  #startupRateLimitProbe: Promise<void> | null = null;
  #imageOperation: Promise<void> = Promise.resolve();
  /** This process's private trace capture directory. It is derived without
   * filesystem I/O so a broken diagnostic path cannot prevent host startup. */
  readonly #turnTraceCaptureDir: string;
  readonly #turnTraceBaseDir: string;

  constructor(config: WrapperConfig, options: CodexHostOptions) {
    this.#config = config;
    this.#options = options;
    this.#deliveryPolicy = options.deliveryPolicy ?? new DeliveryPolicyController();
    this.#turnTraceBaseDir =
      options.turnTraceDir ?? defaultCodexTurnTraceDir();
    this.#turnTraceCaptureDir = codexTurnTraceCaptureDir(
      this.#turnTraceBaseDir,
      config.agent_id,
      randomUUID(),
    );
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#nowMs = options.nowMs ?? Date.now;
    this.#model = config.model ?? null;
    this.#modelSource = options.modelSource ?? null;
    this.#effort = config.effort ?? null;
    this.#effortSource = options.effortSource ?? null;
    this.#resumeSnapshot = options.resumeSnapshot ?? null;
    // Phase-23 dogfood 回帰対策 (ADR-0014 F1 追補 P1「launch pin vs display
    // hint」): runner の 5-case pair rule Case 2 (source=default) は
    // config.model / config.effort を unset するので、SDK には「委任」の
    // semantics で pin されない。しかし wrapper の display / catalog resolve
    // には前回セッションの value が必要 — resume_snapshot の (value,
    // source="default") ペアを display hint として復元し、`this.#model` /
    // `this.#effort` に反映する。config/option の explicit 値が既に set の
    // 場合はそちらが優先 (fallback は absent 時のみ)。pair 整合 pin: value
    // と source が両方揃った "default" ペアのみを対象にし、source-only や
    // explicit source pair は runner apply の管轄外なのでここでは扱わない。
    if (this.#resumeSnapshot !== null) {
      if (
        this.#model === null &&
        this.#resumeSnapshot.model !== undefined &&
        this.#resumeSnapshot.model_source === "default"
      ) {
        this.#model = this.#resumeSnapshot.model;
        this.#modelSource = "default";
      }
      if (
        this.#effort === null &&
        this.#resumeSnapshot.effort !== undefined &&
        this.#resumeSnapshot.effort_source === "default"
      ) {
        this.#effort = this.#resumeSnapshot.effort;
        this.#effortSource = "default";
      }
    }
    this.#sandbox = config.sandbox ?? "workspace-write";
    this.#networkAccess = config.network_access ?? false;
    this.#permissionState = createPermissionState({
      revision: 0,
      requested: {
        sandbox: this.#sandbox,
        network_access: this.#networkAccess,
        ...(options.standalone === true ? { approval: "untrusted" as const } : {}),
      },
    }, options.permissionSyncSupported ?? false);
    this.#permissionSyncWarningMs = Math.max(
      0,
      options.permissionSyncWarningMs ?? DEFAULT_PERMISSION_SYNC_WARNING_MS,
    );
    // issue #292: operator-declared codex_extra_models layer onto the
    // constructor's own catalog (ext.models / effort-switch / setModel).
    // issue #1560: the runner's live model/list catalog is the same input
    // its register used at spawn time. It is resolved once, here.
    this.#catalog = resolveCodexCatalog(
      config.codex_auth_mode ?? "unknown",
      config.codex_chatgpt_plan,
      config.codex_extra_models,
      options.codexClientVersion,
      config.codex_engine_catalog,
    );
    assertCuratedModelCompatible(
      this.#model,
      config.codex_extra_models,
      options.codexClientVersion,
    );
    this.#sessionId = options.resumeSessionId ?? null;
    // Phase-23 (ADR-0014 F1 追補 P1): a resume snapshot can restore both
    // model and effort into config even when the model has since been
    // catalogue-updated so effort_levels no longer include the persisted
    // effort. Mirror the setModel() code path: clear #effortPending and
    // route through the existing #effortResetPending / #effortResetOnce
    // one-shot so #finishTurn resets effort to the model's default_effort
    // on turn success and stamps ext.effort_reset once for UI feedback.
    //
    // Scope: RESUME PATH ONLY (`#resumeSnapshot !== null`). Fresh spawn
    // must retain the pre-Phase-23 behaviour — an operator-picked
    // incompatible effort passes through to the SDK unchanged, and the
    // turn result reports any failure. #finishTurn recalculates the reset
    // for the next attempt if the startup effort is absent from the model's
    // catalog levels.
    if (
      this.#resumeSnapshot !== null &&
      this.#model !== null &&
      this.#effort !== null
    ) {
      const modelInfo = this.#catalog.find(
        (entry) => entry.value === this.#model,
      );
      if (
        modelInfo?.effort_levels !== undefined &&
        !modelInfo.effort_levels.includes(this.#effort)
      ) {
        this.#effortPending = null;
        this.#effortResetPending = true;
        this.#effortResetOnce = true;
      }
    }
  }

  get state(): KaoiroState {
    return this.#published(this.#machine.state);
  }

  /** What to publish for a state of the turn: an open request shows over a
   * busy one, and an approval over a question. `#machine` itself follows the
   * app-server, which keeps sending while a request is open. */
  #published(state: KaoiroState): KaoiroState {
    if (state !== "thinking" && state !== "tool_running") return state;
    return this.#pendingPermission !== null ? "waiting_permission" :
      this.#pendingQuestion !== null ? "waiting_question" : state;
  }

  /** whoami snapshot (protocol-inter-agent), mirroring AgentHost's shape. */
  statusSnapshot(): WhoamiSnapshot {
    const out: WhoamiSnapshot = {
      agent_id: this.#config.agent_id,
      persona: this.#config.persona,
      state: this.state,
      ...effectiveStatusWhoamiFields(this.#effectiveStatusSnapshot()),
    };
    out.cwd = this.#cwd;
    if (this.#sessionId !== null) out.session_id = this.#sessionId;
    // issue #244: the agent's own rate limits, read from the SAME map that
    // feeds ext.rate_limits, so the two agree at the moment this host stamps
    // them. That is the whole claim — a peer's copy travels through the
    // directory projection (core's projectRateLimits, which drops malformed
    // windows and trims to a cap), so peer-visible values can still differ.
    // An empty map omits the key, keeping absent = unknown rather than "no
    // limit". An agent reads its own utilisation here; its own list_agents
    // row carries the copy peers see and can be missing.
    if (this.#rateLimits.size > 0) {
      out.rate_limits = Object.fromEntries(this.#rateLimits);
    }
    return out;
  }

  /**
   * Loads an already-written rollout snapshot before the CLI emits its
   * startup state. A fresh spawn has no session id yet, so this is a no-op
   * until thread.started establishes one in #runAppServerTurn.
   */
  async initializeRateLimits(): Promise<void> {
    const sessionId = this.#sessionId;
    if (
      sessionId === null ||
      this.#rateLimitsInitializedSessionId === sessionId
    ) {
      return;
    }
    this.#rateLimitsInitializedSessionId = sessionId;
    await this.#refreshRateLimits();
  }

  async probeAccountRateLimits(): Promise<void> {
    if (this.#startupRateLimitProbe !== null) return this.#startupRateLimitProbe;
    const probe = (async () => {
      try {
        const next = await (this.#options.startupRateLimitResolver === undefined
          ? readStartupRateLimits(
            this.#startupRateLimitAbort.signal,
            this.#config.engine_executable,
            this.#options.startupRateLimitTransportFactory,
          )
          : this.#options.startupRateLimitResolver(this.#startupRateLimitAbort.signal));
        if (this.#closed || this.#startupRateLimitAbort.signal.aborted || this.#nativeRateLimitsSeen || next.size === 0) return;
        if (rateLimitsDiffer(this.#rateLimits, next)) {
          this.#rateLimits.clear();
          for (const [window, snapshot] of next) this.#rateLimits.set(window, snapshot);
          this.#emitState(this.#machine.state);
        }
      } catch {
        // An unavailable account read is unknown, not a startup failure.
      }
    })();
    this.#startupRateLimitProbe = probe;
    try { await probe; }
    finally { if (this.#startupRateLimitProbe === probe) this.#startupRateLimitProbe = null; }
  }

  /** Two app-server children can collide while initializing SQLite in one
   * CODEX_HOME. The probe opens no thread, so no bridge grandchild can hold
   * its pipes; AppServerRpc escalates EOF to SIGKILL after five seconds. */
  async #finishStartupRateLimitProbe(): Promise<void> {
    const probe = this.#startupRateLimitProbe;
    if (probe === null) return;
    this.#startupRateLimitAbort.abort();
    await probe;
  }

  #serializeImageOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#imageOperation.then(operation);
    this.#imageOperation = result.then(() => {}, () => {});
    return result;
  }

  #applyAppServerRateLimits(account: AppServerRateLimits): void {
    const next = codexAccountRateLimits(account);
    if (next.size === 0) return;
    this.#nativeRateLimitsSeen = true;
    if (!rateLimitsDiffer(this.#rateLimits, next)) return;
    this.#rateLimits.clear();
    for (const [window, snapshot] of next) this.#rateLimits.set(window, snapshot);
    this.#emitState(this.#machine.state);
  }

  /** Single engine-neutral SoT for both state_change.ext and whoami (#109). */
  #effectiveStatusSnapshot(): EffectiveStatusSnapshot {
    const permission = projectPermissionState(this.#permissionState);
    const observed = permission.observation ??
      (permission.usesLegacyFallback
        ? {
          permission: {
            sandbox: this.#sandbox,
            approval: "never" as const,
            ...(this.#sandbox === "danger-full-access"
              ? {} : { enforcement: "os" as const }),
          },
          network_access: effectiveNetworkAccess(
            this.#sandbox,
            this.#networkAccess,
          ),
        }
        : null);
    return {
      engine: "codex",
      resolved: {
        ...(this.#model !== null ? { model: this.#model } : {}),
        ...(this.#modelSource !== null
          ? { model_source: this.#modelSource }
          : {}),
        ...(this.#effort !== null ? { effort: this.#effort } : {}),
        ...(this.#effortSource !== null
          ? { effort_source: this.#effortSource }
          : {}),
        ...(observed === null
          ? {}
          : {
              sandbox: observed.permission.sandbox,
              network_access: observed.network_access,
            }),
      },
      ...(observed === null ? {} : { permission: observed.permission }),
    };
  }

  async send(
    text: string,
    attachmentIds?: string[],
    interAgentConversationIds?: readonly string[],
    interAgentTurnToken?: string,
    options: CodexSendOptions = {},
  ): Promise<void> {
    const { pendingRow } = options;
    try {
    if (this.#closed) return;
    const arrival = ++this.#arrivalSeq;
    const source = interAgentConversationIds === undefined ? options.source ?? "synthetic" : undefined;
    if (source === "operator" && options.intent === "early" && this.#options.operatorSteer !== undefined && this.#appRuntime !== null) {
      const reason = attachmentIds !== undefined && attachmentIds.length > 0
        ? "attachments_not_steerable" : await this.#steerOperatorInput(text, arrival, pendingRow);
      if (reason === null || this.#closed) return;
      if (reason !== "idle") this.#systemLog(`Operator input queued for the next turn (${reason}).`);
    }
    if (
      attachmentIds !== undefined &&
      attachmentIds.length > MAX_ATTACHMENTS_PER_INSTRUCTION
    ) {
      this.#emitInstructionRejected({
        attachment_ids: attachmentIds,
        reason: "count_over",
        detail: `attachments=${attachmentIds.length} cap=${MAX_ATTACHMENTS_PER_INSTRUCTION}`,
      });
      return;
    }
    let input: string | Array<{ type: "text"; text: string } | { type: "local_image"; path: string }> = text;
    let tempDir: string | undefined;
    if (attachmentIds !== undefined && attachmentIds.length > 0) {
      const uploads = this.#resolveAttachments(attachmentIds);
      if (uploads === null) return;
      const generation = this.#lifecycleGeneration;
      const lifecycle: MaterializeLifecycle = {
        cancelled: () => this.#closed || generation !== this.#lifecycleGeneration,
        onDirectoryCreated: (dir) => this.#activeTempDirs.add(dir),
        onDirectoryDisposed: (dir) => this.#activeTempDirs.delete(dir),
        onFailed: () => { if (pendingRow) pendingRow.waiting = false; },
      };
      try {
        const materialize = this.#options.materializeImages ?? materializeLocalImages;
        const materialized = await this.#serializeImageOperation(async () => {
          const result = await materialize(this.#config.agent_id, uploads, lifecycle);
          this.#activeTempDirs.add(result.dir);
          return result;
        });
        if (lifecycle.cancelled()) {
          await this.#cleanupTempDir(materialized.dir);
          return;
        }
        tempDir = materialized.dir;
        input = [
          { type: "text", text },
          ...materialized.paths.map((path) => ({ type: "local_image" as const, path })),
        ];
      } catch (error) {
        if (lifecycle.cancelled()) return;
        this.#emitInstructionRejected({
          attachment_ids: attachmentIds,
          reason: "sdk_error",
          detail: `local_image materialization failed: ${String(error)}`,
        });
        return;
      }
      for (const upload of uploads) this.#pendingUploads.delete(upload.meta.upload_id);
    }
    this.#apply({ kind: "user_send" });
    this.#queue.push({
      input,
      ...(source === undefined ? {} : { source }),
      arrival,
      pendingRow,
      ...(tempDir === undefined ? {} : { tempDir }),
      ...(interAgentConversationIds === undefined
        ? {}
        : { conversationIds: interAgentConversationIds }),
      ...(interAgentTurnToken === undefined
        ? {}
        : { turnToken: interAgentTurnToken }),
    });
    this.#wake?.();
    } finally {
      // Refused, cancelled and steered inputs end here without a queue entry.
      if (pendingRow && !this.#queue.some(turn => turn.pendingRow === pendingRow)) pendingRow.waiting = false;
    }
  }

  /** Turn ownership capability consumed by InterAgentTool. It is intentionally
   * null outside SDK execution so a late tool result cannot clear another
   * turn's pending inbound lease. */
  activeInterAgentTurnToken(): string | null {
    return this.#activeTurnToken;
  }

  bridgeToolApproval(token: string | null): {
    turn: ApprovalPolicy | null; next: NonNullable<PermissionSelection["requested"]["approval"]>; blocked: boolean;
  } {
    const record = this.#bridgeTurnApproval;
    return {
      turn: token !== null && token === this.#activeTurnToken && record?.token === token
        ? record.approval : null,
      next: this.#approvalAxis ? (this.#permissionState.next.requested.approval ?? "never") : "never",
      blocked: this.#permissionState.blocked !== null,
    };
  }

  async interrupt(): Promise<void> {
    // Before the first await: an operator interrupt in the same task as
    // an operator "allow" must already have invalidated that allow when the
    // gated handler's continuation runs (issue #347 review R1). The SDK
    // controller is captured here too: #abort is replaced per turn, and the
    // run loop may start the next turn while the cleanup below is awaited.
    const appToken = this.#appTurnToken;
    const abort = this.#abort;
    this.#abandonTurn("operator_interrupt");
    this.#lifecycleGeneration += 1;
    // Queued, in preparation or not received yet: no image input survives this.
    for (const pending of this.#options.pendingRows ?? []) if (pending.images) pending.waiting = false;
    this.#permissionCloseWake?.();
    this.#permissionDispatchWake?.();
    this.#dropPendingUploads("interrupted");
    const interrupted = appToken === null ? undefined : this.#appRuntime?.interrupt(appToken);
    await this.#dropQueuedTempTurns();
    await interrupted;
    abort?.abort();
  }

  /** The single entry through which a live turn loses its deferred-reset
   * eligibility from outside. Records the cause only while the scope is
   * still live (see `#turnAbandoned`), then closes the scope so pending
   * bridge tool waits settle. */
  #abandonTurn(cause: TurnAbandonment): void {
    // Before the scope abort: an approval of this turn must be final before
    // anything the abort wakes can answer it.
    if (this.#appTurnToken !== null) this.#appRuntime?.abortApprovals(this.#appTurnToken);
    const scope = this.#turnScope;
    if (scope !== null && !scope.signal.aborted) this.#turnAbandoned = cause;
    scope?.abort();
  }

  /** The turn's own end: closes the scope without recording an abandonment.
   * Called at the top of every terminal / EOF / rejection path, before the
   * terminal state is emitted, and once more in `finally`. */
  #endTurnScope(): void {
    this.#turnScope?.abort();
  }

  /** Requests an interrupt only while this exact token owns the SDK turn.
   * The abort is a control signal, not a terminal acknowledgement. */
  requestInterruptForTurn(turnToken: string): boolean {
    if (
      this.#activeTurnToken !== turnToken ||
      (this.#appRuntime !== null && this.#appTurnToken !== turnToken) ||
      this.#watchdogFailStopped ||
      this.#closed
    ) {
      return false;
    }
    this.#abandonTurn("watchdog_interrupt");
    void this.#appRuntime?.interrupt(turnToken).catch(error => this.#stopAppServer(error));
    this.#abort?.abort();
    return true;
  }

  /** Closes admission after an exact active token survives the watchdog
   * interrupt grace. The active token is retained without a result or ack;
   * supervisor recovery owns that uncertain outcome. */
  failStopTurnForWatchdog(turnToken: string): boolean {
    if (
      this.#activeTurnToken !== turnToken ||
      this.#watchdogFailStopped ||
      this.#closed
    ) {
      return false;
    }
    return this.#failStopForWatchdog("exact");
  }

  /** Fail closed when the watchdog can no longer prove which token is active. */
  failStopForWatchdogAttributionUnknown(): boolean {
    if (this.#watchdogFailStopped) return false;
    return this.#failStopForWatchdog("unattributed");
  }

  #failStopForWatchdog(
    attribution: "exact" | "unattributed",
  ): boolean {
    this.#clearCompacting();
    this.#watchdogFailStopped = true;
    this.#contextMeter.close();
    this.#closed = true;
    this.#options.answerSlot?.close();
    this.#startupRateLimitAbort.abort();
    if (this.#gcTimer !== null) clearInterval(this.#gcTimer);
    this.#gcTimer = null;
    this.#abandonTurn("watchdog_fail_stop");
    void this.#appRuntime?.close();
    this.#machine = initialMachineState("error");
    this.#emitState("error");

    // These entries have not reached #runAppServerTurn. They are safe to discard and,
    // when they belong to inter-agent batches, must settle as cancellations so
    // the caller can report the drop without touching the active token.
    const queuedTurns = this.#queue.splice(0);
    this.#watchdogQueuedCleanup = this.#cleanupWatchdogQueuedTurns(
      queuedTurns,
    ).then(() => {
      for (const turn of queuedTurns) {
        if (turn.turnToken !== undefined) {
          this.#options.onTurnFinalized?.({ turnToken: turn.turnToken });
        }
      }
    });
    const error = {
      detail:
        attribution === "exact"
          ? "turn watchdog interrupt grace expired; host admission stopped pending operator recovery"
          : "turn watchdog token attribution unavailable; host admission stopped pending operator recovery",
    };
    for (const turn of queuedTurns) {
      if (turn.turnToken === undefined) continue;
      this.#options.onTurnEnd?.({
        turnToken: turn.turnToken,
        conversationIds: turn.conversationIds ?? [],
        error,
        cancellation: { kind: "watchdog_fail_stop", started: false },
      });
    }
    this.#options.onWatchdogFailStop?.({
      ...(this.#activeTurnToken === null
        ? {}
        : { turnToken: this.#activeTurnToken }),
      conversationIds: this.#activeTurnConversationIds,
      attribution,
    });
    this.#wake?.();
    return true;
  }

  /** Waits for local-image directories belonging to fail-stopped queued
   * turns. The active turn's directory is intentionally outside this set. */
  async waitForWatchdogCleanup(): Promise<void> {
    await this.#watchdogQueuedCleanup;
  }

  close(): void {
    this.#clearCompacting();
    this.#contextMeter.close();
    this.#closed = true;
    this.#options.answerSlot?.close();
    this.#startupRateLimitAbort.abort();
    this.#lifecycleGeneration += 1;
    this.#dropPendingUploads("interrupted");
    if (this.#gcTimer !== null) clearInterval(this.#gcTimer);
    this.#gcTimer = null;
    void this.#dropQueuedTempTurns();
    // Recorded before the SDK abort: a terminal the SDK already produced
    // may still be delivered, and it must not carry a reservation out of a
    // wrapper that is shutting down (issue #347 review R3).
    this.#abandonTurn("host_close");
    void this.#appRuntime?.close();
    this.#abort?.abort();
    this.#permissionCloseWake?.();
    this.#permissionDispatchWake?.();
    this.#wake?.();
  }

  attachOpen(meta: UploadMeta): void {
    if (this.#pendingUploads.size >= MAX_INFLIGHT_UPLOADS) {
      this.#emitAttachRejected({ upload_id: meta.upload_id, reason: "count_over", detail: `in-flight=${this.#pendingUploads.size} cap=${MAX_INFLIGHT_UPLOADS}` });
      return;
    }
    const result = validateOpen(meta);
    if (!result.ok) {
      this.#emitAttachRejected({ upload_id: meta.upload_id, reason: result.reason, ...(result.detail === undefined ? {} : { detail: result.detail }) });
      return;
    }
    this.#pendingUploads.set(meta.upload_id, { meta, chunks: new Map(), sealed: false, accumulatedBytes: 0, addedAt: this.#nowMs() });
  }

  attachChunk(payload: ArrayBuffer | ArrayBufferView): void {
    let parsed;
    try { parsed = parseChunkPayload(payload); } catch { return; }
    const upload = this.#pendingUploads.get(parsed.upload_id);
    if (!upload || upload.sealed || parsed.chunk_index >= upload.meta.chunks) return;
    const total = upload.accumulatedBytes - (upload.chunks.get(parsed.chunk_index)?.byteLength ?? 0) + parsed.bytes.byteLength;
    if (total > upload.meta.size || total > PROTOCOL_FILE_SIZE_LIMIT_BYTES) {
      this.#pendingUploads.delete(parsed.upload_id);
      this.#emitAttachRejected({ upload_id: parsed.upload_id, reason: "size_over", detail: `accumulated=${total} declared=${upload.meta.size} cap=${PROTOCOL_FILE_SIZE_LIMIT_BYTES}` });
      return;
    }
    upload.chunks.set(parsed.chunk_index, parsed.bytes);
    upload.accumulatedBytes = total;
  }

  attachClose(uploadId: string): void {
    const upload = this.#pendingUploads.get(uploadId);
    if (!upload) return;
    const result = validateClose(upload);
    if (!result.ok) {
      this.#pendingUploads.delete(uploadId);
      this.#emitAttachRejected({ upload_id: uploadId, reason: result.reason, ...(result.detail === undefined ? {} : { detail: result.detail }) });
      return;
    }
    upload.sealed = true;
  }

  tickGC(): void {
    const cutoff = this.#nowMs() - PENDING_UPLOAD_TTL_MS;
    for (const [uploadId, upload] of this.#pendingUploads) {
      if (upload.addedAt < cutoff) {
        this.#pendingUploads.delete(uploadId);
        this.#emitAttachRejected({ upload_id: uploadId, reason: "timeout", detail: `ttl exceeded (added_at=${upload.addedAt} cutoff=${cutoff})` });
      }
    }
  }

  async setModel(value: string): Promise<void> {
    // Applies from the next turn: each turn resumes the thread with fresh
    // ThreadOptions, so no live session state needs touching.
    try {
      assertCuratedModelCompatible(
        value,
        this.#config.codex_extra_models,
        this.#options.codexClientVersion,
      );
    } catch (error) {
      if (error instanceof CodexClientVersionTooOldError) {
        writeRedactedStderr(`codex: ${error.message}\n`);
        this.#switchErrorOnce = {
          kind: "model",
          requested: value,
          reason: "client_version_too_old",
          ...(this.#modelLastGood === null
            ? {}
            : { rolled_back_to: this.#modelLastGood }),
        };
        this.#emitState(this.#machine.state);
        return;
      }
      throw error;
    }
    this.#contextMeter.modelChanged();
    this.#modelPending = value;
    this.#effortResetPending = false;
    const model = this.#catalog.find((entry) => entry.value === value);
    const effort = this.#effortPending ?? this.#effort;
    if (
      effort !== null &&
      model?.effort_levels !== undefined &&
      !model.effort_levels.includes(effort)
    ) {
      this.#effortPending = null;
      this.#effortResetPending = true;
      this.#effortResetOnce = true;
    }
    this.#emitState(this.#machine.state);
  }

  async setEffort(level: string): Promise<void> {
    this.#effortPending = level;
    this.#effortResetPending = false;
    this.#emitState(this.#machine.state);
  }

  async setPermission(selection: PermissionSelection): Promise<void> {
    if (!this.#permissionState.syncSupported) {
      throw new Error("codex: permission switching is unavailable on this server");
    }
    // Final gate behind the server's clamp: approval is mutable only where
    // the axis is advertised, and only to an advertised value.
    const approval = selection.requested.approval;
    if (approval !== undefined && (!this.#approvalAxis || !isApprovalPolicy(approval))) {
      throw new Error(`codex: approval=${String(approval)} is not an advertised approval value`);
    }
    const state = requestPermission(this.#permissionState, selection);
    if (state === this.#permissionState) return;
    this.#permissionState = state;
    this.#emitState(this.#machine.state);
    this.#permissionDispatchWake?.();
    this.#wake?.();
  }

  /** Called by the CLI after each join reply. A legacy server cannot leave a
   * selector advertised from an earlier negotiated connection. */
  setPermissionSyncSupported(supported: boolean): void {
    const state = setPermissionSyncSupport(this.#permissionState, supported);
    if (state === this.#permissionState) return;
    this.#permissionState = state;
    this.#emitState(this.#machine.state);
  }

  /** Applies the server's current-join snapshot before a later exec crosses
   * the readiness barrier. A stale snapshot cannot replace a newer relay. */
  applyPermissionSync(message: PermissionSyncMessage): void {
    this.#permissionState = applyPermissionSyncState(this.#permissionState, message);
    this.#emitState(this.#machine.state);
    this.#permissionDispatchWake?.();
    this.#wake?.();
  }

  async setPermissionMode(_mode: PermissionMode): Promise<void> {
    throw new Error(
      "codex: permission-mode switching is unsupported; use set_permission for sandbox and network access (ADR-0033 F3)",
    );
  }

  /** See `AgentHost#renameDisplayName` in `@kaoiro/claude-code` —
   *  identical contract, both engines share the same `EngineAdapter`
   *  surface (issue #187 段階3, renamed issue #209 D19/D23). */
  renameDisplayName(displayName: string, revision: number): void {
    if (revision <= this.#displayNameRevision) return;
    this.#displayNameRevision = revision;
    this.#config.display_name = displayName;
    this.#emitState(this.#machine.state);
  }

  /** Permission twin of setPendingQuestion, and likewise the state driver
   *  on codex: the SDK never asks, so the permission dialogs are the ones a
   *  bridge tool handler opens itself through the broker
   *  (`operatorApprovalGated`, issue #347) and, with the app-server approval
   *  axis, the app-server's approval requests (ADR-0064). Guarded so a
   *  settle that lands after the turn already emitted its terminal state —
   *  a timeout or connection close racing the terminal — clears the stamped
   *  record without dragging a resting agent back into tool_running. */
  setPendingPermission(pending: PendingPermissionExt | null): void {
    if (pending !== null) {
      // Unreachable through the gate (a call outside a turn is denied
      // before it asks); kept fail-closed so a dialog nobody can answer is
      // never stamped onto a resting agent.
      if (this.#activeTurnToken === null) return;
      this.#noteRequest();
    } else if (this.#pendingPermission === null) return;
    this.#pendingPermission = pending;
    this.#requestsChanged(pending === null);
  }

  #requestsChanged(ended: boolean): void {
    this.#appServerWaitChanged?.();
    if (ended && this.#activeTurnToken !== null) {
      this.#options.onTurnWaitEnded?.({ turnToken: this.#activeTurnToken });
    }
    this.#emitState(this.#machine.state);
  }

  /** Whether this turn waits for the operator. The brokers settle the requests
   * of a turn when its scope ends, so an open one is its own. */
  hasOpenWait(turnToken: string): boolean {
    return this.#activeTurnToken === turnToken &&
      (this.#pendingPermission !== null || this.#pendingQuestion !== null);
  }

  /** A request can overtake the start of the tool that asks for it. The first
   * open one then stands for that start, so that an answer before any further
   * event returns to the tool. Nothing else about requests moves `#machine`.
   * A turn from the queue still has the state that the last one ended in. Its
   * scope tells it from a turn that is over, which keeps its token for a while. */
  #noteRequest(): void {
    if (this.#pendingPermission !== null || this.#pendingQuestion !== null) return;
    if (this.#turnScope?.signal.aborted === false ||
        ["idle", "sending", "thinking"].includes(this.#machine.state)) {
      this.#machine = { ...this.#machine, state: "tool_running" };
    }
  }

  /** Question twin of setPendingPermission — and, unlike the Claude host,
   *  ALSO the state driver: on codex the ask_user_question tool runs through
   *  the MCP bridge with no canUseTool hook, so the broker's pending change
   *  is the only signal that a question dialog opened/closed. */
  setPendingQuestion(pending: PendingQuestionExt | null): void {
    if (pending !== null) {
      this.#noteRequest();
      this.#peerTurn = false;
    }
    const ended = pending === null && this.#pendingQuestion !== null;
    this.#pendingQuestion = pending;
    this.#requestsChanged(ended);
  }

  get historyBackend(): "app-server" { return "app-server"; }

  /** Whether this host was built with the operator-steer mechanism. */
  get operatorSteerEnabled(): boolean { return this.#options.operatorSteer !== undefined; }

  /** What the approval axis acts on, or null when it is off. */
  get approvalAxisSettings(): { deadlineMs: number | null } | null {
    const approvals = this.#options.appServerApprovals;
    if (!this.#approvalAxis || approvals === undefined) return null;
    return { deadlineMs: approvals.deadlineMs ?? null };
  }

  get #approvalAxis(): boolean {
    return this.#options.appServerApprovals !== undefined;
  }

  scheduleHistoryReplay(job: AppServerHistoryJob): void {
    if (this.#closed) return;
    this.#historyJob = job;
    this.#wake?.();
  }

  async run(initialPrompt?: string): Promise<void> {
    const toolHome = prepareCodexToolHome(this.#config.codex_tool_home);
    try {
    // The CLI normally has already done this before its initial idle/sending
    // state. Keep the host self-sufficient for non-CLI callers; the per-
    // session guard makes the second call a no-op (issue #241).
    await this.initializeRateLimits();
    try {
      await pruneCodexTurnTraceCaptureDirs(
        this.#turnTraceBaseDir,
        this.#config.agent_id,
      );
    } catch (error) {
      // Retention is diagnostic-only; an unreadable trace root must not
      // prevent a real SDK turn or a default Codex factory from starting.
      writeRedactedStderr(`codex turn trace failed: ${String(error)}\n`);
    }
    this.#appRuntime = this.#createAppServerRuntime(toolHome.path);

    if (initialPrompt !== undefined) {
      this.#apply({ kind: "user_send" });
      this.#queue.push({ input: initialPrompt });
    }

    await this.#serializeImageOperation(() =>
      (this.#options.sweepImages ?? sweepOrphanLocalImages)(
        this.#config.agent_id,
        this.#warn,
        () => this.#activeTempDirs,
      ));
    this.#gcTimer = setInterval(() => this.tickGC(), PENDING_UPLOAD_GC_INTERVAL_MS);

    try {
      while (!this.#closed) {
        const history = this.#historyJob;this.#historyJob = null;
        if (history !== null && this.#appRuntime !== null) {
          try {
            await history(() => this.#sessionId === null
              ? Promise.resolve({ coverage: "full", logs: [] })
              : this.#appRuntime!.readHistory(this.#config, this.#now));
          } catch (error) { this.#stopAppServer(error); }
          continue;
        }
        const slot = this.#options.answerSlot;
        if (slot && !this.#appRuntime.inputStopped &&
            slot.wanted(this.#steers.size > 0 ||
            this.#permissionState.blocked !== null ||
            this.#options.permissionSyncPending?.() === true ||
            this.#options.liveInputBlocked?.() === true) &&
            this.#queue.every(isPeerRoot) &&
            !(this.#peerDue && this.#queue.length > 0)) {
          const answer = await slot.claim(late => this.#queueAnswer(late, true));
          if (answer) this.#queueAnswer(answer, false);
          continue;
        }
        const turn = this.#queue.shift();
        if (turn === undefined) {
          await new Promise<void>((resolve) => {
            this.#wake = resolve;
          });
          this.#wake = null;
          continue;
        }
        if (turn.placeholder) {
          this.#queue.unshift(turn);
          await new Promise<void>(resolve => { this.#wake = resolve; });
          this.#wake = null;
          continue;
        }
        if (turn.pendingRow) turn.pendingRow.waiting = false;
        if (turn.questionId && typeof turn.input === "string") {
          this.#peerDue = true;
          this.#options.onLog?.(makeLog(this.#config, this.state, this.#now(),
            { kind: "user", text: turn.input }));
        } else if (isPeerRoot(turn)) this.#peerDue = false;
        await this.#runAppServerTurn(turn, isPeerRoot(turn));
      }
    } finally {
      if (this.#gcTimer !== null) clearInterval(this.#gcTimer);
      this.#gcTimer = null;
      this.#dropPendingUploads("interrupted");
      await this.#dropQueuedTempTurns();
      await this.#watchdogQueuedCleanup;
      await this.#appRuntime?.close();
    }
    } finally {
      this.#options.answerSlot?.close();
      toolHome.cleanup();
    }
  }

  wakeForAnswer(): void { this.#wake?.(); }

  #queueAnswer({ id, text }: OperatorAnswer, late: boolean): void {
    if (this.#closed) return;
    this.#apply({ kind: "user_send" });
    const turn: QueuedTurn = {
      source: "operator", input: text, questionId: id, arrival: ++this.#arrivalSeq,
    };
    if (late) this.#queue.push(turn);
    else this.#queue.unshift(turn);
    this.#wake?.();
  }

  #createAppServerRuntime(toolHome: string): AppServerHostRuntime {
    return new AppServerHostRuntime({
      ...(this.#options.recovery === undefined ? {} : { recovery: this.#options.recovery }),
      session: {
        toolHome,
        thread: { cwd: this.#cwd, sandbox: this.#sandbox, developerInstructions: this.#options.appendSystemPrompt,
          ...(this.#model !== null && this.#modelSource !== "default" ? { model: this.#model } : {}) },
        tools: this.#options.toolDescriptors ?? [],
        ...(this.#config.codex_internal_subagents === undefined ? {} : {
          internalSubagents: this.#config.codex_internal_subagents,
        }),
        turnSignal: () => this.#turnScope?.signal ?? null,
        onChildTask: task => this.#options.onTask?.(
          makeTask(this.#config, this.#machine.state, this.#now(), task)),
        bridgeStderrPath: `${this.#turnTraceCaptureDir}/bridge.stderr.log`,
        onDisconnect: error => this.#stopAppServer(error),
        onForeignTurn: turn => this.#onForeignTurn(turn),
        enforceForeignTurn: this.#options.operatorSteer !== undefined || this.#options.interAgentSteer !== undefined,
        ...(this.#options.appServerApprovals === undefined ? {} : { approvals: this.#options.appServerApprovals }),
        transport: { shutdownTimeoutMs: APP_SERVER_SHUTDOWN_TIMEOUT_MS,
          ...(this.#config.engine_executable === undefined ? {} : {
            engineExecutable: this.#config.engine_executable,
          }) },
      },
      approvalAxis: this.#approvalAxis,
      effortIntent: this.#effort !== null && this.#effortSource !== "default" ? "explicit" : "default",
      ...(this.#sessionId === null ? {} : { resumeThreadId: this.#sessionId }),
      ...(this.#options.permissionRolloutRoot === undefined ? {} : { rolloutRoot: this.#options.permissionRolloutRoot }),
      createSession: async options => {
        await this.#finishStartupRateLimitProbe();
        if (this.#closed) throw new AppServerConnectionError("Codex host closed");
        return (this.#options.appServerSessionFactory ?? AppServerSession.create)(options);
      },
      onRateLimits: (account) => this.#applyAppServerRateLimits(account),
      onContext: event => {
        if (this.#closed) return;
        if (event.kind === "bound") this.#clearCompacting();
        if (event.kind === "compaction") {
          const active = event.phase === "started";
          if (this.#compactOwner === null) {
            this.#pendingCompact = { ...event, active };
          } else if (event.threadId === this.#compactOwner.threadId &&
              event.turnId === this.#compactOwner.turnId) {
            this.#setCompacting(active);
          }
        }
        if (!this.#closed && this.#contextMeter.observe(event)) this.#emitState(this.#machine.state);
      },
    });
  }

  #stopAppServer(error: unknown): void {
    if (this.#closed) return;
    this.#appFailure = error;
    const queued = this.#queue.splice(0);
    this.close();
    if (this.#appTurnToken === null) { this.#machine = initialMachineState("error");this.#emitState("error"); }
    this.#watchdogQueuedCleanup = this.#cleanupWatchdogQueuedTurns(queued).then(() => {
      for (const turn of queued) {
        if (turn.turnToken === undefined) continue;
        try { this.#options.onTurnEnd?.({ turnToken: turn.turnToken, conversationIds: turn.conversationIds ?? [], error: { detail: String(error) } }); }
        finally { this.#options.onTurnFinalized?.({ turnToken: turn.turnToken }); }
      }
    });
  }

  async #runAppServerTurn({
    input, tempDir, conversationIds = [], turnToken = randomUUID(), questionId,
  }: QueuedTurn, peerRoot: boolean): Promise<void> {
    const runtime = this.#appRuntime!;
    this.#turnAbandoned = null;
    const gate: PermissionDispatchWait = { generation: this.#lifecycleGeneration, deadline: null, blocked: null };
    let settled = false, boundary = false, started = false;
    let attempted: AttemptedTurnSettings | null = null;
    let effortFromStartup = false;
    let pending = { model: this.#modelPending, effort: this.#effortPending, effortReset: this.#effortResetPending };
    this.#appTurnToken = turnToken;
    this.#peerTurn = peerRoot;
    let acknowledged = false, protectedWork = false;
    const modelWaiting = () => acknowledged && !protectedWork &&
      this.#pendingPermission === null && this.#pendingQuestion === null;
    this.#appServerWaitChanged = () => {
      this.#options.onTurnWaitMode?.({ turnToken, modelWaiting: modelWaiting() });
    };
    const endBoundary = () => {
      if (boundary) return;
      boundary = true;
      this.#clearCompacting();
      this.#appServerWaitChanged = undefined;
      this.#appTurnToken = null;this.#endTurnScope();
      if (started && !this.#watchdogFailStopped) this.#options.onTurnBoundary?.({ turnToken });
    };
    const settle = (
      payload: ResultPayload,
      info: Parameters<NonNullable<CodexHostOptions["onTurnEnd"]>>[0],
      peerResult = false,
    ) => {
      if (settled || this.#watchdogFailStopped) return;
      settled = true;
      try {
        try { this.#emitResult(payload); }
        finally {
          this.#apply({
            kind: "result",
            subtype: payload.is_error ? "error_during_execution" : "success",
          }, peerResult);
        }
      }
      finally {
        if (this.#appFailure !== null) { this.#machine = initialMachineState("error");this.#emitState("error"); }
        this.#options.onTurnEnd?.(info);
      }
    };
    try {
      const completion = await runtime.run({ input, hostTurnToken: turnToken }, {
        prepareInput: () => {
          const prepared = this.#options.prepareInput?.(turnToken);
          if (prepared === null) return null;
          if (prepared === undefined) return undefined;
          conversationIds = prepared.conversationIds;
          return prepared.text;
        },
        snapshot: () => {
          // The runtime rechecks this snapshot just before dispatch.
          // A startup effort uses the same wire field as a pending switch.
          effortFromStartup = this.#startupSettingsUncommitted &&
            this.#effortPending === null && !this.#effortResetPending &&
            this.#effortSource !== "default" && this.#effort !== null;
          pending = { model: this.#modelPending,
            effort: effortFromStartup ? this.#effort : this.#effortPending,
            effortReset: this.#effortResetPending };
          return { pending, permission: this.#permissionState };
        },
        waitForPermissionSync: async () => {
          const reason = await this.#awaitPermissionDispatch(turnToken, gate);
          if (reason !== null) throw new AppServerAdmissionError(reason);
        },
        onDispatch: (attempt, identity) => {
          this.#contextMeter.begin(identity.threadId, turnToken, attempt.prepared.model ?? runtime.baseline?.model ?? null);
          started = true;
          this.#activeTurnToken = turnToken;this.#activeTurnConversationIds = conversationIds;
          this.#bridgeTurnApproval = attempt.bridgeApproval === null
            ? null : { token: turnToken, approval: attempt.bridgeApproval };
          this.#turnScope = new AbortController();this.#turnAbandoned = null;
          attempted = { ...attempt.pending, effortFromStartup,
            appServer: attempt.prepared.effort === undefined
              ? {} : { resolvedEffort: attempt.prepared.effort },
            accountDefault: attempt.pending.model === null && (this.#model === null || this.#modelSource === "default"),
            resolutionGeneration: ++this.#modelResolutionGeneration, permission: attempt.permission };
          if (this.#sessionId !== identity.threadId) { this.#sessionId = identity.threadId;this.#options.onSessionId?.(identity.threadId); }
          if (attempt.permission !== null) this.#beginPermissionExecution(attempt.permission.submission);
          this.#options.onLifecycle?.({ kind: "turn_start", turnToken });this.#options.onTurnStart?.({ turnToken, conversationIds });
        },
        // Reported even after a watchdog fail-stop: the acceptance already
        // happened. Must not throw; the runtime closes the session on an
        // unexpected error.
        onHandoff: identity => {
          this.#contextMeter.handoff(identity);
          this.#compactOwner = identity;
          const pendingCompact = this.#pendingCompact;
          this.#pendingCompact = null;
          if (!this.#closed && pendingCompact?.threadId === identity.threadId &&
              pendingCompact.turnId === identity.turnId) {
            this.#setCompacting(pendingCompact.active);
          }
          acknowledged = true;
          this.#appServerWaitChanged?.();
          if (questionId) this.#options.answerSlot?.accepted(questionId);
          try { this.#options.onInputHandedOff?.({ turnToken, handoff: "turn_start_accepted" }); }
          catch (error) { writeRedactedStderr(`codex input handoff report failed: ${String(error)}\n`); }
        },
        onTerminal: () => { this.#endSteers(turnToken, "T");endBoundary(); },
        onInputItem: event => this.#observeSteer(turnToken, event),
        onPermission: (assessment, attempt) => {
          if (!this.#watchdogFailStopped && attempt.permission) this.#applyPermissionAssessment(attempt.permission.submission, assessment);
        },
        onProjection: event => {
          if (this.#watchdogFailStopped) return;
          if (event.kind === "protected_work") protectedWork = event.active;
          this.#options.onTurnProgress?.({
            turnToken, modelWaiting: modelWaiting(),
          });
          if (event.kind === "adapter") this.#apply(event.event);
          if (event.kind === "log") this.#options.onLog?.(makeLog(this.#config, this.state, this.#now(), event.payload));
        },
      });
      if (this.#watchdogFailStopped) return;
      const { terminal, settingsCommitted } = completion;
      const baseline = runtime.baseline;
      this.#finishTurn(settingsCommitted, attempted!, baseline?.model);
      if (settingsCommitted && baseline) {
        this.#model = this.#modelLastGood = baseline.model;
        this.#modelSource ??= "default";
        this.#effort = this.#effortLastGood = baseline.effort;
        this.#effortSource = baseline.effortIntent === "default" ? "default" : (this.#effortSource ?? "config");
      }
      this.#contextMeter.finish(completion.identity, settingsCommitted, this.#model);
      if (terminal.status === "completed" && this.#sessionId !== null) {
        this.#options.recovery?.confirm(this.#sessionId);
        if (this.#options.recovery?.failure) return;
      }
      const terminalType = terminal.status === "interrupted" ? undefined : terminal.status === "completed" ? "turn.completed" : "turn.failed";
      if (terminalType) this.#options.onLifecycle?.({ kind: "terminal", turnToken, type: terminalType, authoritative: true });
      const watchdogInterrupted = terminal.status === "interrupted" &&
        this.#turnAbandoned === "watchdog_interrupt";
      const payload = watchdogInterrupted
        ? { ...terminal.payload, error_subtype: "watchdog_interrupted" }
        : terminal.payload;
      settle(payload, { turnToken, conversationIds,
        ...(terminalType === undefined ? {} : { terminal: terminalType }),
        ...(terminal.status === "completed" ? {} : { error: { detail: terminal.payload.error_detail ?? "App-server turn failed", ...(terminal.status === "interrupted" ? { reason: watchdogInterrupted ? "watchdog_interrupted" : "interrupted" } : {}) } }),
        ...(this.#turnAbandoned === null ? {} : { abandoned: this.#turnAbandoned }),
      }, acknowledged && this.#peerTurn && conversationIds.length > 0 &&
        terminal.status !== "interrupted");
    } catch (error) {
      this.#contextMeter.fail(turnToken);
      endBoundary();
      if (this.#watchdogFailStopped || settled) return;
      if (!started && error instanceof AppServerAdmissionError && error.reason === "input_skipped") {
        settled = true;
        if (this.#queue.length === 0 && !this.#closed) {
          this.#machine = initialMachineState("waiting_input");
          this.#emitState("waiting_input");
        }
      } else if (!started && error instanceof AppServerAdmissionError && this.#appFailure === null) {
        settled = true;
        if (error.reason === "permission_sync_timeout") {
          this.#emitResult(permissionSyncFailure());
          this.#apply({ kind: "result", subtype: "error_during_execution" });
        } else { this.#machine = initialMachineState("waiting_input");this.#emitState("waiting_input"); }
        this.#options.onTurnEnd?.({ turnToken, conversationIds, error: { reason: error.reason, detail: error.reason === "permission_sync_timeout" ? error.reason : PERMISSION_GATE_RECOVERY }, cancellation: { kind: "permission_gate", started: false } });
      } else {
        const failed: AttemptedTurnSettings = attempted ?? { ...pending,
          effortFromStartup, permission: null, accountDefault: false,
          resolutionGeneration: this.#modelResolutionGeneration };
        if (error instanceof AppServerSettingsError) failed.appServer = { switchFailureReason: error.reason };
        this.#finishTurn(false, failed, runtime.baseline?.model);
        // An unknown outcome means the app-server may still be running the turn:
        // the peer notice carries the timeout reason so it is told to wait, not to retry.
        const unknown = error instanceof AppServerTurnStartUnknownError ? error : null;
        settle({ is_error: true, ...codexExecFailureRelay(String(error)) }, { turnToken, conversationIds,
          error: { detail: String(error), ...(unknown === null ? {} : { reason: "timeout" }) },
          ...(unknown === null ? {} : { handoff: { outcome: "unknown" as const, reason: unknown.reason } }),
          ...(this.#turnAbandoned === null ? {} : { abandoned: this.#turnAbandoned }) });
      }
      if (runtime.closed || error instanceof AppServerConnectionError) this.#stopAppServer(error);
    } finally {
      this.#peerTurn = false;
      this.#endSteers(turnToken, "X");
      this.#endTurnScope();this.#turnScope = null;this.#activeTurnToken = null;this.#activeTurnConversationIds = [];this.#appTurnToken = null;
      try { if (tempDir !== undefined) await this.#cleanupTempDir(tempDir); }
      finally { this.#options.onTurnFinalized?.({ turnToken }); }
    }
  }

  #resolveAttachments(ids: string[]): PendingUpload[] | null {
    const uploads: PendingUpload[] = [];
    for (const id of ids) {
      const upload = this.#pendingUploads.get(id);
      if (!upload) {
        this.#emitInstructionRejected({ attachment_ids: ids, reason: "timeout", detail: `unknown upload_id ${id}` });
        return null;
      }
      const result = validateClose(upload);
      if (!result.ok) {
        this.#emitInstructionRejected({ attachment_ids: ids, reason: result.reason, ...(result.detail === undefined ? {} : { detail: result.detail }) });
        return null;
      }
      uploads.push(upload);
    }
    return uploads;
  }

  #dropPendingUploads(reason: "interrupted"): void {
    for (const uploadId of this.#pendingUploads.keys()) {
      this.#emitAttachRejected({ upload_id: uploadId, reason });
    }
    this.#pendingUploads.clear();
  }

  /** An interrupt drops not-yet-started image turns too: their local_image
   * paths must never outlive the cancelled instruction (ADR-0025 F3/F11).
   * Every queue edit happens before the first await: the run loop, a
   * placeholder removal and send() all touch the queue while cleanup runs. */
  async #dropQueuedTempTurns(): Promise<void> {
    const dirs: string[] = [];
    for (let index = this.#queue.length - 1; index >= 0; index -= 1) {
      const dir = this.#queue[index]!.tempDir;
      if (dir === undefined) continue;
      this.#queue.splice(index, 1);
      dirs.push(dir);
    }
    const earlier = this.#droppedTempCleanup;
    this.#droppedTempCleanup = (async () => {
      await earlier;
      for (const dir of dirs) await this.#cleanupTempDir(dir);
    })();
    await this.#droppedTempCleanup;
  }

  async #cleanupWatchdogQueuedTurns(
    turns: ReadonlyArray<{ tempDir?: string }>,
  ): Promise<void> {
    for (const turn of turns) {
      if (turn.tempDir !== undefined) await this.#cleanupTempDir(turn.tempDir);
    }
  }

  async #cleanupTempDir(dir: string): Promise<void> {
    await cleanupLocalImages(dir, this.#warn);
    this.#activeTempDirs.delete(dir);
  }

  #warn = (message: string): void => {
    writeRedactedStderr(`${message}\n`);
  };

  #beginPermissionExecution(submission: PermissionSubmission): void {
    this.#permissionState = beginPermissionExecution(
      this.#permissionState,
      submission,
    );
    this.#emitState(this.#machine.state);
  }

  async #awaitPermissionDispatch(
    turnToken: string,
    gate: PermissionDispatchWait,
  ): Promise<"permission_gate_blocked" | "interrupted" | "permission_sync_timeout" | null> {
    const cancelled = () => this.#closed || gate.generation !== this.#lifecycleGeneration;
    const noteBlocked = () => {
      const blocked = this.#permissionState.blocked;
      if (blocked === null) return;
      gate.deadline ??= performance.now() + Math.max(0,
        this.#options.permissionGateTimeoutMs ?? DEFAULT_PERMISSION_GATE_TIMEOUT_MS);
      if (gate.blocked?.revision !== blocked.revision || gate.blocked.reason !== blocked.reason) {
        gate.blocked = blocked;
        this.#machine = initialMachineState("waiting_permission");
        this.#emitState("waiting_permission");
        this.#options.onLifecycle?.({ kind: "permission_gate_blocked", turnToken, ...blocked });
      }
    };
    // Every wake rechecks transport readiness. A relay can clear the block
    // while a rejoin's sync barrier is still unresolved.
    for (;;) {
      if (cancelled()) return "interrupted";
      noteBlocked();
      if (gate.deadline !== null && performance.now() >= gate.deadline) {
        this.#options.onLifecycle?.({ kind: "permission_gate_timeout", turnToken, ...gate.blocked! });
        return "permission_gate_blocked";
      }
      let wake!: () => void;
      const awakened = new Promise<false>((resolve) => { wake = () => resolve(false); });
      this.#permissionDispatchWake = wake;
      this.#permissionCloseWake = wake;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (gate.deadline !== null) timer = setTimeout(wake, Math.max(0, gate.deadline - performance.now()));
      const warning = setTimeout(() => {
        writeRedactedStderr("codex: waiting for permission_sync; next dispatch remains gated\n");
      }, this.#permissionSyncWarningMs);
      try {
        const ready = await Promise.race([
          (this.#options.waitForPermissionSync?.() ?? Promise.resolve()).then(() => true),
          awakened,
        ]);
        clearTimeout(warning);
        if (cancelled()) return "interrupted";
        if (!ready) continue;
        noteBlocked();
        if (this.#permissionState.blocked === null) {
          if (gate.blocked !== null) {
            this.#options.onLifecycle?.({ kind: "permission_gate_released", turnToken, ...gate.blocked });
            this.#machine = initialMachineState("sending");
            this.#emitState("sending");
            gate.blocked = null;
            gate.deadline = null;
          }
          return null;
        }
        // The first sync may itself have supplied the block and its deadline.
        if (timer === undefined) timer = setTimeout(wake, Math.max(0, gate.deadline! - performance.now()));
        await awakened;
      } catch (error) {
        if (cancelled()) return "interrupted";
        if (error instanceof PermissionSyncTimeoutError) return "permission_sync_timeout";
        throw error;
      } finally {
        clearTimeout(warning);
        clearTimeout(timer);
        this.#permissionDispatchWake = null;
        this.#permissionCloseWake = null;
      }
    }
  }

  #applyPermissionAssessment(submission: PermissionSubmission, assessment: CodexPermissionAssessment): void {
    if (!assessment.applied) {
      if (assessment.diagnostic) writeRedactedStderr(assessment.diagnostic);
      this.#permissionObservationFailed(submission, assessment.reason, assessment.observation);
      return;
    }
    const observation = assessment.observation;
    const applied = permissionObservationApplied(this.#permissionState, observation);
    this.#permissionState = applied.state;
    if (applied.emitAudit) {
      this.#options.onPermissionLifecycle?.({
        version: "0",
        kind: "permission_applied",
        at: this.#now(),
        details: observation,
      });
    }
    this.#emitState(this.#machine.state);
  }

  #permissionObservationFailed(
    submission: PermissionSubmission,
    reason: string,
    observation?: PermissionObservation | null,
  ): void {
    this.#permissionState = permissionObservationFailed(
      this.#permissionState,
      submission,
      reason,
      observation ?? null,
    );
    if (submission.revision > 0) {
      this.#options.onPermissionLifecycle?.({
        version: "0",
        kind: "permission_failed",
        at: this.#now(),
        details: {
          revision: submission.revision,
          requested: submission.requested,
          reason,
          execution_id: submission.execution_id,
        },
      });
    }
    this.#emitState(this.#machine.state);
  }

  #emitAttachRejected(payload: AttachRejectedPayload): void {
    this.#options.onAttachRejected?.(
      makeAttachRejected(this.#config, this.state, this.#now(), payload),
    );
  }

  /** Returns null when the input was steered into the running turn, or the
   * reason it goes to the queue ("idle": no live turn, nothing to report). */
  async #steerOperatorInput(text: string, arrival: number, pendingRow?: PendingUserRow): Promise<string | null> {
    for (let waited = false; ; waited = true) {
      const runtime = this.#appRuntime, token = this.#appTurnToken;
      if (runtime === null || token === null || this.#closed) return "idle";
      const id = `kaoiro-steer:${randomUUID()}`;
      const attempt = runtime.steer({ hostTurnToken: token, input: text, clientUserMessageId: id,
        admit: turnId => this.#admitSteer(turnId, token, id, text, arrival) });
      if (attempt.kind === "starting") {
        if (waited) return "turn_starting";
        await attempt.ready;
        continue;
      }
      if (attempt.kind === "refused") return attempt.reason;
      if (attempt.kind === "declined") return attempt.reason;
      const steer = this.#steers.get(id);
      if (steer && pendingRow) { steer.pendingRow = pendingRow;pendingRow.waiting = false; }
      this.#steers.get(id)?.record.respond(await attempt.response);
      return null;
    }
  }

  /** A separate priority lease may attach to the current app-server turn.
   * The caller retains root-queue ownership until this returns `sent`. */
  async steerInterAgentInput(text: string, hooks: CodexInterAgentSteerHooks, batchId: string): Promise<
    { kind: "queued"; reason: string } | { kind: "sent"; turnToken: string; batchId: string }
  > {
    const arrival = ++this.#arrivalSeq;
    for (let waited = false; ; waited = true) {
      const runtime = this.#appRuntime, token = this.#appTurnToken;
      if (runtime === null || token === null || this.#closed) return { kind: "queued", reason: "idle" };
      const id = batchId;
      const attempt = runtime.steer({ hostTurnToken: token, input: text, clientUserMessageId: id,
        admit: turnId => this.#admitSteer(turnId, token, id, text, arrival, hooks) });
      if (attempt.kind === "starting") {
        if (waited) return { kind: "queued", reason: "turn_starting" };
        await attempt.ready;
        continue;
      }
      if (attempt.kind === "refused" || attempt.kind === "declined") return { kind: "queued", reason: attempt.reason };
      const steer = this.#steers.get(id);
      if (steer !== undefined) steer.writeState = attempt.writeState;
      void attempt.response.then(response => this.#steers.get(id)?.record.respond(response));
      return { kind: "sent", turnToken: token, batchId: id };
    }
  }

  replaceInterAgentPlaceholder(batchId: string, text: string, conversationIds: readonly string[], turnToken: string): boolean {
    const placeholder = this.#iaPlaceholders.get(batchId);
    if (placeholder === undefined || this.#closed || !this.#queue.includes(placeholder)) return false;
    this.#iaPlaceholders.delete(batchId);
    placeholder.input = text;
    placeholder.conversationIds = conversationIds;
    placeholder.turnToken = turnToken;
    delete placeholder.placeholder;
    this.#apply({ kind: "user_send" });
    this.#wake?.();
    return true;
  }

  createInterAgentPlaceholder(batchId: string, arrival: number): boolean {
    if (this.#closed || this.#iaPlaceholders.has(batchId)) return false;
    const placeholder: QueuedTurn = { input: "", arrival, placeholder: true };
    const index = this.#queue.findIndex(turn => (turn.arrival ?? 0) > arrival);
    this.#queue.splice(index === -1 ? this.#queue.length : index, 0, placeholder);
    this.#iaPlaceholders.set(batchId, placeholder);
    return true;
  }

  removeInterAgentPlaceholder(batchId: string): void {
    const placeholder = this.#iaPlaceholders.get(batchId);
    if (placeholder === undefined) return;
    this.#iaPlaceholders.delete(batchId);
    const index = this.#queue.indexOf(placeholder);
    if (index !== -1) this.#queue.splice(index, 1);
    this.#wake?.();
  }

  get pendingInterAgentPlaceholderCount(): number { return this.#iaPlaceholders.size; }

  /** The single commit point (design r3 §3): runs in the same synchronous
   * section as the `turn/steer` write, and is the only place the admission
   * guards decide. Creating the record here means it exists before the write. */
  #admitSteer(turnId: string, token: string, id: string, text: string, arrival: number,
    ia?: CodexInterAgentSteerHooks): string | null {
    if (ia === undefined && this.#options.operatorSteer?.available() !== true) return "operator_steer_unavailable";
    if (ia !== undefined && this.#options.interAgentSteer?.available() !== true) return "inter_agent_steer_unavailable";
    if (this.#pendingIaPreconditions.size > 0) return "behind_earlier_input";
    if (this.#queue.some(turn => turn.source !== "reset_notice" &&
        (ia === undefined || !isPeerRoot(turn)))) return "behind_earlier_input";
    const permission = this.#permissionState;
    if (this.#modelPending !== null || this.#effortPending !== null || this.#effortResetPending ||
        permission.blocked !== null || this.#options.permissionSyncPending?.() === true ||
        (permission.current === null ? permission.hasControl : !canSubmitPermission(permission, permission.current.submission))) {
      return "pending_settings";
    }
    if (this.#appTurnToken !== token || this.#turnAbandoned !== null || this.#turnScope?.signal.aborted !== false) return "turn_ending";
    if (this.#options.liveInputBlocked?.() === true || this.#queue.some(turn => turn.source === "reset_notice")) return "reset_pending";
    if ((this.#steerWritesByToken.get(token) ?? 0) >= MAX_STEERS_PER_TURN) return "steer_cap";
    if (ia !== undefined && (this.#iaSteerWritesByToken.get(token) ?? 0) >= MAX_IA_STEERS_PER_TURN) return "inter_agent_steer_cap";
    const overtakes = ia !== undefined && this.#queue.some(isPeerRoot);
    if (overtakes && (this.#iaOvertakesByToken.get(token) ?? 0) >= MAX_IA_OVERTAKES_PER_TURN) return "overtake_budget";
    if (!this.#deliveryPolicy.decision().allowed) return "local_policy_disabled";
    const leaseReason = ia?.admit(token, arrival);
    if (leaseReason !== undefined && leaseReason !== null) return leaseReason;
    const record = new SteerRecord(id, turnId, {
      onResponse: response => this.#onSteerResponse(id, response),
      onSettle: outcome => this.#onSteerSettled(id, outcome),
    });
    this.#steers.set(id, { record, token, turnId, text, arrival, ...(ia === undefined ? {} : { ia }) });
    this.#steerWritesByToken.set(token, (this.#steerWritesByToken.get(token) ?? 0) + 1);
    if (ia !== undefined) this.#iaSteerWritesByToken.set(token, (this.#iaSteerWritesByToken.get(token) ?? 0) + 1);
    if (overtakes) this.#iaOvertakesByToken.set(token, (this.#iaOvertakesByToken.get(token) ?? 0) + 1);
    if (ia === undefined) this.#peerTurn = false;
    ia?.onAdmit(token, id);
    return null;
  }

  #onSteerResponse(id: string, response: SteerResponse): void {
    const steer = this.#steers.get(id);
    if (steer === undefined) return;
    steer.response = response;
    if (steer.ia !== undefined) {
      if (response.kind === "P" && steer.ia.onPrecondition(steer.token, id, steer.arrival)) {
        this.#pendingIaPreconditions.add(id);
      }
      steer.ia.onResponse(steer.token, id, response);
      return;
    }
    if (response.kind === "A") this.#systemLog("Operator input accepted into the running turn.");
    if (response.kind !== "P") return;
    // The placeholder is created here, in the precondition rejection's
    // synchronous section; settlement only resolves or removes it.
    const placeholder: QueuedTurn = { input: steer.text, source: "operator", arrival: steer.arrival, placeholder: true, pendingRow: steer.pendingRow };
    const index = this.#queue.findIndex(turn => (turn.arrival ?? 0) > steer.arrival);
    this.#queue.splice(index === -1 ? this.#queue.length : index, 0, placeholder);
    steer.placeholder = placeholder;
  }

  #onSteerSettled(id: string, outcome: SteerOutcome): void {
    const steer = this.#steers.get(id);
    this.#steers.delete(id);
    this.#pendingIaPreconditions.delete(id);
    if (steer?.ia !== undefined) {
      const writeState = steer.writeState?.() ?? "unwritten";
      steer.ia.onSettle(steer.token, id, steer.response ?? { kind: "C" }, steer.observed === true,
        writeState, steer.itemConflict === true, steer.terminal ?? "X");
      this.#wake?.();
      return;
    }
    const placeholder = steer?.placeholder;
    if (placeholder !== undefined) {
      delete placeholder.placeholder;
      if (outcome.kind !== "requeued" || this.#closed) {
        const index = this.#queue.indexOf(placeholder);
        if (index !== -1) this.#queue.splice(index, 1);
      } else if (placeholder.pendingRow) placeholder.pendingRow.waiting = true;
    }
    switch (outcome.kind) {
      case "included":
        this.#systemLog("Operator input was included in the running turn.");
        break;
      case "requeued":
        this.#systemLog(this.#closed
          ? `Operator input was not delivered (${outcome.reason}) and was dropped because the host stopped.`
          : `Operator input was rejected by the app-server (${outcome.reason}) and queued for the next turn.`);
        break;
      case "refused":
        this.#systemLog("Operator input was refused by the app-server and was not delivered.");
        this.#emitInstructionRejected({ reason: "sdk_error", detail: `turn/steer refused: ${outcome.code} ${outcome.message}` });
        break;
      case "unknown":
        this.#systemLog(`Operator input delivery is unknown (${outcome.reason}); it will not be re-sent.`);
        break;
    }
    this.#wake?.();
  }

  #endSteers(token: string, terminal: "T" | "X"): void {
    for (const steer of [...this.#steers.values()]) if (steer.token === token) {
      if (steer.terminal !== undefined) continue;
      steer.terminal = terminal;
      steer.ia?.onTerminal(token, steer.record.clientUserMessageId);
      steer.record.end(terminal);
    }
    this.#steerWritesByToken.delete(token);
    this.#iaSteerWritesByToken.delete(token);
    this.#iaOvertakesByToken.delete(token);
  }

  #observeSteer(token: string, event: { clientId: string; phase: "started" | "completed"; text?: string }): void {
    const steer = this.#steers.get(event.clientId);
    if (steer?.token !== token) return;
    if (steer.ia === undefined) {
      if (event.phase === "started") steer.record.observe();
      return;
    }
    if (event.phase !== "completed") return;
    if (steer.itemConflict) return;
    if (event.text !== steer.text) { steer.itemConflict = true; return; }
    if (steer.record.observe()) {
      steer.observed = true;
      steer.ia.onItem(token, event.clientId);
    }
  }

  #onForeignTurn(turn: AppServerForeignTurn): void {
    const enforced = this.#options.operatorSteer !== undefined || this.#options.interAgentSteer !== undefined;
    writeRedactedStderr(`${JSON.stringify({ event: "codex_foreign_turn", thread_id: turn.threadId, turn_id: turn.turnId, enforced })}\n`);
    if (enforced) this.#systemLog("The app-server ran a turn this wrapper did not start; steering and new turns are stopped pending operator recovery.");
  }

  #systemLog(text: string): void {
    this.#options.onLog?.(makeLog(this.#config, this.state, this.#now(), { kind: "system", text }));
  }

  #emitInstructionRejected(payload: InstructionRejectedPayload): void {
    this.#options.onInstructionRejected?.(
      makeInstructionRejected(this.#config, this.state, this.#now(), payload),
    );
  }

  #finishTurn(
    success: boolean,
    attempted: AttemptedTurnSettings,
    threadModel: string | undefined,
  ): void {
    // A same-value switch queued after startup dispatch is still pending.
    if (!attempted.effortFromStartup &&
        this.#effortPending === attempted.effort) {
      this.#effortPending = null;
    }
    if (success) {
      if (attempted.model !== null) {
        this.#model = attempted.model;
        this.#modelSource = "config";
        this.#operatorSwitchedFields.add("model");
        this.#operatorSwitchedFields.add("model_source");
      } else if (attempted.accountDefault) {
        // Never retain the previous turn's account-default model when this
        // turn could not be resolved. Absence is the explicit "unknown"
        // state consumed by whoami and AgentDetail's 確認待ち transition.
        this.#model = null;
        this.#modelSource = null;
      }
      if (attempted.effort !== null) {
        this.#effort = attempted.effort;
        if (!attempted.effortFromStartup) {
          this.#effortSource = "config";
          this.#operatorSwitchedFields.add("effort");
          this.#operatorSwitchedFields.add("effort_source");
        }
      } else if (attempted.effortReset) {
        const model = attempted.model ?? this.#model;
        this.#effort = successfulResetEffort(attempted.appServer?.resolvedEffort,
          this.#catalog.find((entry) => entry.value === model)?.default_effort ?? null);
        this.#effortSource = "default";
        this.#operatorSwitchedFields.add("effort");
        this.#operatorSwitchedFields.add("effort_source");
      }
      this.#modelLastGood = this.#model;
      this.#effortLastGood = this.#effort;
      if (this.#modelPending === attempted.model) this.#modelPending = null;
      if (this.#effortResetPending === attempted.effortReset) {
        this.#effortResetPending = false;
      }
      this.#switchErrorOnce = null;
      this.#startupSettingsUncommitted = false;
      return;
    }

    const kind = attempted.model !== null ? "model" : "effort";
    const requested = attempted.model ??
      (attempted.effortFromStartup ? null : attempted.effort);
    if (requested !== null) {
      const rolledBackTo =
        kind === "model" ? this.#modelLastGood : this.#effortLastGood;
      this.#switchErrorOnce = {
        kind,
        requested,
        reason: attempted.appServer?.switchFailureReason ?? "turn_failed",
        ...(rolledBackTo === null ? {} : { rolled_back_to: rolledBackTo }),
      };
    }
    if (this.#modelPending === attempted.model) this.#modelPending = null;
    if (this.#startupSettingsUncommitted && this.#effortPending === null &&
        this.#effortSource !== "default") {
      const model = this.#modelPending ??
        (this.#modelSource === null || this.#modelSource === "default"
          ? threadModel : this.#model);
      const levels = this.#catalog
        .find((entry) => entry.value === model)?.effort_levels;
      const reset = this.#effort !== null && levels !== undefined &&
        !levels.includes(this.#effort);
      this.#effortResetOnce ||= reset && !this.#effortResetPending;
      this.#effortResetPending = reset;
    } else if (this.#effortResetPending === attempted.effortReset) {
      this.#effortResetPending = false;
    }
  }

  /** Refreshes #rateLimits from the rollout tail after a session becomes known
   *  and after a terminal ThreadEvent.
   *  Codex has no in-stream rate_limit event (unlike Claude's SDKRateLimitEvent),
   *  so this reads the JSONL the SDK's own `codex exec` subprocess writes.
   *  Fire-and-forget from the run loop; coalesces concurrent refreshes so a
   *  slow tail cannot pile up work. Emits a state_change only when the
   *  snapshot actually changes, matching #refreshAccountDefaultModel's
   *  eventual-consistency contract. */
  async #refreshRateLimits(): Promise<void> {
    if (this.#closed) return;
    if (this.#sessionId === null) return;
    if (this.#rateLimitsInflight) return;
    this.#rateLimitsInflight = true;
    const sessionId = this.#sessionId;
    try {
      const resolver =
        this.#options.rateLimitResolver ??
        ((id: string) =>
          Promise.resolve(codexRateLimitsFromRolloutIn(codexRolloutsRoot(), id)));
      let next: Map<CodexRateLimitWindow, CodexRateLimitSnapshot>;
      try {
        next = await resolver(sessionId);
      } catch {
        // Rollout tail I/O errors are optional telemetry — never disturb the
        // next turn. Absence stays absent.
        return;
      }
      if (this.#closed) return;
      if (next.size > 0) this.#nativeRateLimitsSeen = true;
      if (!rateLimitsDiffer(this.#rateLimits, next)) return;
      this.#rateLimits.clear();
      for (const [window, snapshot] of next) {
        this.#rateLimits.set(window, snapshot);
      }
      this.#emitState(this.#machine.state);
    } finally {
      this.#rateLimitsInflight = false;
    }
  }

  #apply(event: AdapterEvent, peerResult = false): void {
    if (event.kind === "user_send" && this.#machine.state === "waiting_permission") return;
    const { next, emitted } = stepState(this.#machine, event);
    this.#machine = next;
    for (const state of emitted) {
      this.#emitState(state, peerResult && state === "waiting_input");
    }
  }

  #emitState(machineState: KaoiroState, peerResult = false): void {
    const state = this.#published(machineState);
    const once = this.#effortResetOnce || this.#switchErrorOnce !== null;
    const ts = this.#now();
    const envelope = makeStateChange(
      this.#config,
      state,
      ts,
      {},
      {
        ...this.#statusExt(true),
        ...(peerResult ? { turn_origin: "peer" } : {}),
      },
    );
    const nowMs = Date.parse(ts);
    if (!this.#stateDedup.shouldPublish(envelope, Number.isFinite(nowMs) ? nowMs : Date.now(), once)) return;
    this.#options.onState(envelope);
  }

  /** Non-consuming ext snapshot for the CLI's synthetic initial idle. */
  statusExtSnapshot(): Record<string, unknown> {
    return this.#statusExt(false);
  }

  #resumeDrift(resolved: ResolvedSnapshotExt) {
    const permission = projectPermissionState(this.#permissionState);
    return computeResumeDrift(this.#resumeSnapshot!, resolved).filter((entry) => {
      if (entry.field !== "sandbox" && entry.field !== "network_access") {
        return !this.#operatorSwitchedFields.has(entry.field);
      }
      if (
        !this.#permissionState.syncSupported &&
        !this.#permissionState.hasControl
      ) return true;
      if (permission.observation === null) return false;
      return entry.field === "sandbox"
        ? !permission.intentional.sandbox
        : !permission.intentional.networkAccess;
    });
  }

  #statusExt(consumeOneShot = false): Record<string, unknown> {
    const effectiveStatus = this.#effectiveStatusSnapshot();
    const ext: Record<string, unknown> = {
      ...initialStatusExtFromCatalog(
        this.#catalog,
        this.#model,
        this.#permissionState.syncSupported,
        this.#approvalAxis,
        this.#options.standalone,
      ),
      ...effectiveStatusEnvelopeFields(effectiveStatus),
      ...(this.#compacting ? { compacting: true } : {}),
    };
    // Effective resolved settings this run (ADR-0014 F1 追補, phase-15 D8).
    // Rides every state_change so the D8 drift audit and any downstream
    // consumer sees "what am I enforcing right now". resume_snapshot /
    // resume_drift only appear when a resume relayed a snapshot.
    if (this.#resumeSnapshot !== null) {
      ext.resume_snapshot = this.#resumeSnapshot;
      ext.resume_drift = this.#resumeDrift(effectiveStatus.resolved);
    }
    // Session capabilities (ADR-0034 F1/F4, #108): advertised
    // from the first state_change onward (adapter-static values, no
    // thread.started await — that event fires only once a turn runs,
    // so an idle-wait agent would stay "not yet reported"). Codex accepts
    // image attachments only; SDK-specific local_image path mapping remains
    // inside this adapter. The MCP bridge exposes ask_user_question.
    // supports_model_switch /
    // supports_effort_switch are reserved for phase-16 (ADR-0035 F4).
    // supports_session_reset (ADR-0036 F5, phase-17 17-6 flip): the
    // Codex adapter now supports the F2 fresh-relaunch handshake, which
    // uses `startThread()` (not `resumeThread()`) after the runner's
    // kill + fresh spawn. Both modes ride the same runner path — the
    // display projection differences (`new` keeps log / `clear` resets)
    // are the server's AgentStates concern (chunk δ 17-7), not the
    // adapter's. Codex's thread ID is lazy: the fresh session's ID is
    // not established at `startThread()` time, so the runner reports
    // `to_session_id=null` and the server's `session_reset_completed`
    // broadcast rides that null; the ordinary envelope ingest path
    // stamps the pointer once the first turn produces one.
    if (this.#modelPending !== null) {
      ext.pending_model = this.#modelPending;
    }
    if (this.#effortPending !== null) {
      ext.pending_effort = this.#effortPending;
    }
    if (this.#effortResetOnce) {
      ext.effort_reset = true;
      if (consumeOneShot) this.#effortResetOnce = false;
    }
    if (this.#switchErrorOnce !== null) {
      ext.switch_error = this.#switchErrorOnce;
      if (consumeOneShot) this.#switchErrorOnce = null;
    }
    const context = this.#contextMeter.snapshot;
    if (context !== undefined) ext.context = context;
    ext.cwd = this.#cwd;
    // Only publish a model catalog when one exists (currently empty for
    // codex — the account default is used, see catalog.ts).
    if (this.#catalog.length > 0) ext.models = this.#catalog;
    if (this.#rateLimits.size > 0) {
      ext.rate_limits = Object.fromEntries(this.#rateLimits);
    }
    if (this.#pendingPermission !== null) {
      ext.pending_permission = this.#pendingPermission;
    }
    if (this.#pendingQuestion !== null) {
      ext.pending_question = this.#pendingQuestion;
    }
    const permission = projectPermissionState(this.#permissionState);
    if (permission.control !== null) {
      ext.permission_control = permission.control;
    }
    return ext;
  }

  #emitResult(payload: {
    text?: string;
    is_error?: boolean;
    // issue #253: SDK-agnostic result fields (ResultPayload, issue #123) —
    // Claude's adapter fills these from the SDK's own subtype/errors; Codex
    // has no SDK-native equivalent, so this host sets error_subtype only for
    // structured runtime and provider failures.
    error_subtype?: string;
    error_detail?: string;
    // issue #300: error_code is the codex-sdk exec-failure JSON's own
    // `error.code ?? error.type`, forwarded as-is (never wrapper-invented);
    // error_summary/recovery_hint are bounded, wrapper-generated text from
    // a closed table (adapter.ts's CODEX_ERROR_CODES) — never raw SDK
    // output — so, like claude-code's #emitResult, no clipText on any of
    // these three, unlike error_detail above.
    error_code?: string;
    error_summary?: string;
    recovery_hint?: string;
  }): void {
    const clipped: {
      text?: string;
      is_error?: boolean;
      error_subtype?: string;
      error_detail?: string;
      error_code?: string;
      error_summary?: string;
      recovery_hint?: string;
    } = { ...payload };
    if (clipped.text !== undefined) {
      const { text, truncated } = clipText(clipped.text);
      clipped.text = text;
      if (truncated) {
        // Match the log-payload truncation convention: clip, no marker field
        // on result (protocol.md result payload has no truncated flag).
      }
    }
    // issue #300 round 3 (M-B, クロエ review): masking+clipping moved
    // INTO makeResult (@kaoiro/agent-common's state.ts) itself, since
    // that is the one function EVERY engine's result path funnels
    // through unconditionally -- antigravity had no #emitResult-shaped
    // choke point at all, so per-engine enumeration (this file's own
    // #emitResult, claude-code's own, antigravity's own) kept missing
    // one. `clipped.error_detail` is left as the raw spread value from
    // `payload` above; makeResult applies `boundErrorDetail` to it.
    //
    // codexExecFailureRelay (adapter.ts) still masks upstream of here,
    // and that call is NOT made redundant by makeResult's own masking:
    // it runs BEFORE its own clipTail(4096) bounds the stderr tail, and
    // mask-before-clip is load-bearing there (a clip-then-mask order can
    // cut a secret's "sk-"/"api_key=" anchor away, leaving the surviving
    // fragment unmasked forever) -- makeResult's masking, downstream of
    // that clip, cannot recover an anchor already lost, so it is a
    // backstop for producers that bypass the relay, not a replacement for
    // the relay's own pre-clip masking.
    //
    // This means the relay's own path DOES run redactCredentials twice on
    // the same text. That double application is safe NOT because it is
    // idempotent -- it is not, for every shape (issue #300 round 5,
    // finding S-B: a credential followed by trailing prose, or a second
    // credential on the same line, can sweep in up to one more adjacent
    // TOKEN on a second pass) -- but because masking there only ever
    // WIDENS an already-masked span, never narrows or reveals one: a
    // second pass cannot un-mask anything the first pass already
    // redacted. Production applies this at most twice on any given text
    // (codexExecFailureRelay, adapter.ts:479, then makeResult,
    // state.ts:275 -- other engines only ever go through makeResult), so
    // the degradation from the relay's own first-pass result is at most
    // one more token. See redact.ts's own comment above the
    // Authorization/Bearer regex for why no shape-based guard closes this
    // instead.
    this.#options.onLog?.(
      makeResult(this.#config, this.#now(), clipped, this.#statusExt()),
    );
  }
}
