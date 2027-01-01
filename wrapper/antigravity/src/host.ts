import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  RequestError,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { selfCommand, type RecoveryReporter } from "@kaoiro/wrapper-core";
import {
  StateChangeDedup,
  boundErrorDetail,
  clipText,
  initialMachineState,
  logEntryToPayload,
  makeLog,
  makeResult,
  makeStateChange,
  mergeExtraModels,
  permissionSyncFailure,
  stepState,
  withAgentMarker,
  writeRedactedStderr,
  type EngineAdapter,
  type Envelope,
  type InterAgentErrorClassifyInput,
  type KaoiroState,
  type LogEntry,
  type MachineState,
  type PendingPermissionExt,
  type PendingQuestionExt,
  type PermissionBroker,
  type PermissionMode,
  type PermissionSelection,
  type QuestionBroker,
  type ToolDescriptor,
  type WrapperConfig,
  type AsyncHistoryJob,
  type AsyncHistorySnapshot,
} from "@kaoiro/agent-common";
import type { AcpSession } from "@kaoiro/agent-common/dist/acp/session.js";
import { MCP_NOT_CONNECTED, ToolHost, type ToolHostOptions } from "@kaoiro/agent-common/dist/toolhost.js";
import { PermissionSyncTimeoutError } from "@kaoiro/wrapper-core";
import type {
  DirectoryContext,
  EngineModelInfo,
  ModelSource,
  PermissionAxesExt,
  PermissionConfiguration,
  PermissionControlExt,
  PermissionObservation,
  PermissionSubmission,
  PermissionSyncMessage,
  SessionCapabilitiesExt,
  WrapperPermissionLifecycleMessage,
} from "@kaoiro/protocol";
import {
  ANTIGRAVITY_API_KEY_PROBE_DUMMY,
  ANTIGRAVITY_API_KEY_PROBE_SETTINGS,
  readAntigravityApiKey,
} from "./api_key.js";
import { activityProjection, callIdentity, classifyUpdate, contextUsage, toolName, type CallIdentity } from "./acp_events.js";
import { antigravityCatalogSnapshot, parseAgyModelsOutput } from "./catalog.js";
import { DEFAULT_AGY_PROBE_TIMEOUT_MS, resolveAgyExecutable, type AgyExecutableResolution } from "./cli-path.js";
import { cellMapping, type AntigravityLaunchConfig, type CellMapping } from "./cell_mapping.js";
import {
  CustomizationDir,
  GATE_DEADLINE_MS,
  checkHookList,
  sweepStaleCustomizationDirs,
} from "./customization.js";
import { Generation, type AcpAgyChild, type StartSession } from "./generation.js";
import type { Evidence } from "./permission_evidence.js";
import { MCP_CONFIG_PATH, readMcpConfig } from "./mcp_config_check.js";
import { answerPermission, KAOIRO_MCP_SERVER, observeCall, type CallEntry, type RelayAnswer } from "./permission_relay.js";
import { HookGateServer, type HookGateServerOptions } from "./hook_gate.js";
import { reportedPair, splitSlug, switchModel } from "./model_selection.js";
import { effectiveNetworkAccess } from "./network_access.js";
import { ceilingExceeded, type SwitchCeiling } from "./permission_switch.js";
import { answerStop, type StopRequest } from "./stop_answer.js";
import { signalSubtree, signalTarget, terminateWithGrace, type GraceTerminationHandle, type SignalTargetOperation } from "./subtree_termination.js";
import { nonInteractiveToolEnv } from "./tool_child_env.js";
import { UsageReader, type UsageSpawn } from "./usage_reader.js";
import type { TurnWatchdogInterruptCause } from "./turn_watchdog.js";
import { DEFAULT_TURN_WATCHDOG_ABORT_GRACE_MS, DEFAULT_TURN_WATCHDOG_INACTIVITY_MS } from "./turn_watchdog.js";
import { AntigravityHistoryCollector } from "./history.js";

/** Below the runner's reset-relaunch grace (5 s), which can SIGKILL this
 *  wrapper while a close is pending. */
const DEFAULT_CLOSE_GRACE_MS = 2_000;
const DEFAULT_MCP_READY_TIMEOUT_MS = 15_000;
const TAMPER_REASON = "antigravity_customization_tampered";
const UNSUPPORTED_CELL = "antigravity_unsupported_permission_cell";
const CUSTOMIZATION_UNAVAILABLE = "antigravity_customization_unavailable";
const MODE_UNAVAILABLE = "antigravity_mode_unavailable";
const MCP_NAME_TAKEN = "antigravity_mcp_name_taken";
/** The refusals of issue 1461. How their retirement differs from other
 *  undispatched inputs is in docs/reference/engines/antigravity-events.md
 *  ("Undispatched inputs"). */
const PRE_DISPATCH_REFUSALS: ReadonlySet<string> = new Set([UNSUPPORTED_CELL, CUSTOMIZATION_UNAVAILABLE, MODE_UNAVAILABLE, MCP_NAME_TAKEN]);
const DELIVERY_UNCONFIRMED = "antigravity_delivery_unconfirmed";
const AUTH_REQUIRED = "antigravity_auth_required";
const TURN_FAILED = "antigravity_turn_failed";

/** The identifying fields of the "Authentication required" error captured
 *  from `agy` 1.5.14 without credentials. */
function isAuthRequired(error: RequestError): boolean {
  return error.code === -32000 && error.message === "Authentication required";
}

/** The first action of a stop decides its deadline (design L3). */
type StopRoute = "interrupt" | "watchdog" | "close" | "pre_ack" | "fail_stop";

export type GenerationEndReason = "retired" | "start_failed" | StopRoute;

interface Input {
  text: string;
  conversationIds?: readonly string[];
  turnToken?: string;
  operator: boolean;
}

/** Why the prompt's wait ended. */
type Settlement =
  | { kind: "response"; response: PromptResponse }
  | { kind: "rpc_error"; error: RequestError }
  | { kind: "closed" }
  | { kind: "stopped" }
  | { kind: "skipped" }
  | { kind: "start_failed"; detail: string; permissionSyncTimeout?: boolean; apiError?: boolean };

interface StepHandlers<T> {
  /** Writes what the step's value means for the host, while owned. */
  publish?: (value: T) => void;
  /** Takes a value that arrived after ownership ended. */
  release?: (value: T) => void;
  /** Maps an error while owned; a throw replaces it. */
  refuse?: (error: unknown) => void;
}

/** `reported` is the base model `agy` reports at attach when the account
 *  default is in effect: the model a usage read then selects buckets for. */
type ModelOutcome =
  | { kind: "none"; reported?: string }
  | { kind: "commit"; value: string; reported?: string }
  | { kind: "switch_error"; requested: string; reason: string; rolledBackTo?: string };

interface Active {
  token: string;
  conversationIds: readonly string[];
  /** The operator wrote the text, so a command in it is meant. */
  readonly operator: boolean;
  /** The input's ownership of its start (design 4.4). Aborted, with its
   *  reason, by the first stop, by the readiness bound and by settlement; a
   *  start step, its continuation and the hand-off act only before that. */
  readonly owner: AbortController;
  stop: StopRoute | null;
  interruptedAt: string | null;
  generation: Generation | null;
  toolHost: ToolHost | null;
  gateServer: HookGateServer | null;
  /** This generation's own tree, made after the previous one exited. */
  customization: CustomizationDir | null;
  /** The key this generation authenticates with, as the key file holds it. */
  geminiApiKey: string | undefined;
  probe: { stop(): void } | null;
  sessionId: string | undefined;
  observedSessionId: string | undefined;
  window: AbortController | null;
  delivery: "pending" | "attempted" | "confirmed";
  acked: boolean;
  questionOpened?: boolean;
  /** The prompt's wait ended. */
  resolved: boolean;
  /** The outcome was decided (design L2); nothing changes it afterwards. */
  settled: boolean;
  settle: ((settlement: Settlement) => void) | null;
  preAckTimer: unknown;
  abortDeadline: { atMs: number; timer: unknown } | null;
  termination: GraceTerminationHandle | null;
  toolTimeout: boolean;
  processError: string | null;
  /** The error, without the API key, with which the prompt's own loop last
   *  stopped; null while its last Stop was no error. */
  loopError: string | null;
  policy: Required<PermissionConfiguration>;
  /** How `agy` runs `policy`; set at capture, which refuses another cell. */
  mapping: Extract<CellMapping, { refused: false }> | null;
  submission: PermissionSubmission | null;
  evidence: boolean;
  continuations: number;
  calls: Map<string, CallEntry>;
  /** Answers decided and not yet written, by JSON-RPC request ID. */
  answers: Map<unknown, { callId: string; name: string | undefined; answer: RelayAnswer; relayed: boolean; signal: AbortSignal }>;
  steps: Map<string, number>;
  text: string;
  assistantText: string;
  resultText: string;
}

class Stopped extends Error {
  constructor() {
    super("antigravity input stopped");
  }
}

/** A failed start step. `cause` and `restoreCause` keep the errors it wraps,
 *  which classification reads (design 4.5). */
class StartFailure extends Error {
  readonly restoreCause: unknown;
  constructor(detail: string, causes: { cause?: unknown; restoreCause?: unknown } = {}) {
    super(detail, causes.cause === undefined ? undefined : { cause: causes.cause });
    this.restoreCause = causes.restoreCause;
  }
}

/** The RPC errors a start failure carries: the error itself, its `cause` and
 *  its `restoreCause`, each followed down `.cause` to depth 4. */
function errorCode(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "unknown";
}

function wrappedRpcErrors(error: unknown): RequestError[] {
  const roots = error instanceof Error
    ? [error, error.cause, (error as { restoreCause?: unknown }).restoreCause]
    : [error];
  const found: RequestError[] = [];
  for (const root of roots) {
    let node: unknown = root;
    for (let depth = 0; depth <= 4 && node !== undefined; depth += 1) {
      if (node instanceof RequestError) found.push(node);
      node = node instanceof Error ? node.cause : undefined;
    }
  }
  return found;
}

export interface SpawnedAgy extends AcpAgyChild {}

export interface GateProbe {
  stdout: NodeJS.ReadableStream;
  stderr?: NodeJS.ReadableStream | null;
  once(event: "close" | "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  kill?(signal?: NodeJS.Signals): boolean;
}

export interface AntigravityHostOptions {
  recovery?: RecoveryReporter;
  /** The standalone trial runs one fixed cell, Dn (issue #1753). It offers
   *  no switch and refuses any other cell, however it arrives. */
  standalone?: boolean;
  cwd: string;
  appendSystemPrompt: string;
  onState: (envelope: Envelope) => void;
  onLog?: (envelope: Envelope) => void;
  onSessionId?: (sessionId: string) => void;
  onHistoryStopped?: () => void;
  onPermissionLifecycle?: (event: WrapperPermissionLifecycleMessage) => void;
  /** The delivery acknowledgement: fired once per prompt, after delivery is
   *  confirmed (design L7). */
  onTurnStart?: (info: { turnToken: string; conversationIds: readonly string[] }) => void;
  /** Synchronous final check before the prompt is written. */
  prepareInput?: (turnToken: string) => { text: string; conversationIds: readonly string[] } | null | undefined;
  onTurnEnd?: (info: {
    turnToken: string;
    conversationIds: readonly string[];
    error?: InterAgentErrorClassifyInput;
    cancellation?:
      | { kind: "watchdog_fail_stop"; started: false }
      | { kind: "interrupt"; reason: "interrupted" };
    /** True when `agy` answered the prompt (any stop reason), not when the
     *  turn succeeded. */
    terminal: boolean;
    /** The input ended before its prompt write began; what follows is the
     *  table in docs/reference/engines/antigravity-events.md. */
    undispatched?: true;
    /** One of the refusals of issue 1461 (same table). */
    preDispatchRefusal?: true;
  }) => void;
  onTurnBoundary?: (info: { turnToken: string }) => void;
  onTurnProgress?: (info: { turnToken: string }) => void;
  /** One `agy acp` process exited. */
  onGenerationEnded?: (info: { serial: number; reason: GenerationEndReason; code: number | null; signal: NodeJS.Signals | null }) => void;
  /** Activity or other input outside a prompt's window: recorded with its
   *  kind and call ID only, never projected onto a turn. */
  onOutOfTurnEvent?: (info: { eventKind: string; callId?: string }) => void;
  /** Each `session/request_permission` as the ACP callback received it, and
   *  its answer. The booleans are the turn's state when the answer was
   *  decided. Diagnostics only. */
  onNativePermission?: (info: {
    callId: string;
    name?: string;
    answer: RelayAnswer;
    relayed: boolean;
    windowOpen: boolean;
    ownerAborted: boolean;
  }) => void;
  onToolStart?: (info: { turnToken: string; stepIndex: number; toolName: string }) => void;
  onToolEnd?: (info: { turnToken: string; stepIndex: number }) => void;
  onWatchdogFailStop?: (info: { turnToken?: string; conversationIds: readonly string[]; attribution: "exact" | "unattributed" }) => void;
  onInterruptRequested?: (info: { turnToken: string; pendingPermission: boolean; pendingQuestion: boolean; childPid: number | null }) => void;
  onInterruptSettled?: (info: { turnToken: string; exitCode: number | null; signal: NodeJS.Signals | null; elapsedMs: number }) => void;
  onSendRejected?: (info: {
    turnToken?: string;
    conversationIds?: readonly string[];
    reason: "closed" | "watchdog_fail_stopped" | "attachments_unsupported";
  }) => void;
  toolDescriptors?: ToolDescriptor[];
  permissionBroker: PermissionBroker;
  questionBroker?: Pick<QuestionBroker, "close">;
  resumeSessionId?: string;
  permissionSyncSupported?: boolean;
  waitForPermissionSync?: () => Promise<void>;
  nodePath?: string;
  nodeArgs?: readonly string[] | undefined;
  entryPath?: string;
  agyPath?: string;
  /** The HOME whose agy MCP settings each start checks; by default the one
   *  agy runs with, `process.env.HOME`. */
  home?: () => string | undefined;
  spawn?: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => SpawnedAgy;
  /** Test-only seam. Production uses the checked PID/process-group signal gate. */
  signalTarget?: SignalTargetOperation;
  toolHostListen?: (descriptors: ToolDescriptor[], options: ToolHostOptions) => Promise<ToolHost>;
  gateServerListen?: (options: HookGateServerOptions) => Promise<HookGateServer>;
  probeSpawn?: (command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => GateProbe;
  modelsProbeSpawn?: (command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => GateProbe;
  /** Test-only seam for the `agy usage --json` child. */
  usageSpawn?: UsageSpawn;
  gateProbeTimeoutMs?: number;
  /** The grace a cancel waits before SIGKILL (design L3). */
  abortGraceMs?: number;
  /** The grace of close and of ordinary retirement. */
  closeGraceMs?: number;
  /** The bound on an unconfirmed delivery: the watchdog's inactivity timeout. */
  preAckBoundMs?: number;
  mcpReadyTimeoutMs?: number;
  probeModels?: () => Promise<EngineModelInfo[] | null>;
  warn?: (message: string) => void;
  now?: () => string;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  nowMs?: () => number;
}

export function initialStatusExt(
  config: AntigravityLaunchConfig,
  models = mergeExtraModels(antigravityCatalogSnapshot(), config.antigravity_extra_models),
  permissionSyncSupported = false,
  resetSupported = false,
  standalone = false,
): Record<string, unknown> {
  const sandbox = config.sandbox ?? "workspace-write";
  const approval = config.approval ?? "on-request";
  const { max_sandbox, max_approval, max_network_access } = config;
  const switchable = permissionSyncSupported && max_sandbox !== undefined &&
    max_approval !== undefined && max_network_access !== undefined;
  const sessionCapabilities: SessionCapabilitiesExt = {
    supports_attachments: false,
    supports_user_input_dialog: true,
    supports_model_switch: true,
    supports_effort_switch: false,
    supports_context_usage: true,
    supports_permission_mode_switch: false,
    supports_permission_switch: switchable,
    supports_session_reset: resetSupported,
    ...(resetSupported ? { session_reset_modes: ["new", "clear"] } : {}),
    ...(switchable ? {
      // An axis left out is fixed at launch; the trial fixes them all.
      permission_switch_axes: standalone ? {} : {
        sandbox: { max: max_sandbox },
        approval: { max: max_approval },
        network_access: { max: max_network_access },
      },
    } : {}),
  };
  return {
    engine: "antigravity",
    model: config.model ?? "",
    ...(config.model_source === undefined ? {} : { model_source: config.model_source }),
    models,
    supports_effort_switch: false,
    permission: { sandbox, approval, enforcement: "advisory" },
    network_access: effectiveNetworkAccess(sandbox, config.network_access ?? false),
    session_capabilities: sessionCapabilities,
  };
}

export class AntigravityHost implements EngineAdapter {
  readonly #config: AntigravityLaunchConfig;
  readonly #options: AntigravityHostOptions;
  readonly #signalTarget: SignalTargetOperation;
  readonly #now: () => string;
  readonly #nowMs: () => number;
  readonly #setTimer: (callback: () => void, delayMs: number) => unknown;
  readonly #clearTimer: (timer: unknown) => void;
  readonly #agyExecutable: AgyExecutableResolution;
  readonly #probeTimeoutMs: number;
  readonly #abortGraceMs: number;
  readonly #closeGraceMs: number;
  readonly #preAckBoundMs: number;
  #machine: MachineState = initialMachineState();
  #stateDedup = new StateChangeDedup();
  #closed = false;
  #failStopped = false;
  #queue: Input[] = [];
  #historyJobs: AsyncHistoryJob<AsyncHistorySnapshot>[] = [];
  #historyAbort: AbortController | null = null;
  #historyRunning: Promise<void> | null = null;
  #draining = false;
  #active: Active | null = null;
  #previousExit: Promise<unknown> = Promise.resolve();
  #sessionId: string | null;
  #announcedSessionId: string | null = null;
  #serial = 0;
  #running: Promise<void> | null = null;
  #catalog: EngineModelInfo[];
  #pendingModel: string | null = null;
  #verifiedModel: { model: string; model_source: ModelSource } | null = null;
  #switchError: Record<string, unknown> | null = null;
  #pendingPermission: PendingPermissionExt | null = null;
  #pendingQuestion: PendingQuestionExt | null = null;
  #leases = new Map<string, { turnToken: string; source: "native" | "mcp" }>();
  #lastRevision = 0;
  /** A selection the next capture runs, or refuses when `refused`: its
   *  pair is kept as received (design r4 §A). */
  #pendingPermissionSwitch: { revision: number; requested: PermissionConfiguration; refused?: true } | null = null;
  #permissionControl: PermissionControlExt | null = null;
  #lastEffectivePermission: PermissionObservation | null = null;
  #permissionSyncSupported: boolean;
  #receivedPermissionSync = false;
  readonly #toolNames = new Map<string, string>();
  #closePromise: Promise<void> | null = null;
  /** Reads `agy usage --json` in the background; null unless the runner asked
   *  for it (personal sign-in) and `agy` resolved. */
  readonly #usage: UsageReader | null;
  /** The base model `agy` reported at the last start while the account default
   *  was in effect. */
  #reportedModel: string | undefined;
  /** The last reading of the current session; undefined means unknown. */
  #context: DirectoryContext | undefined;

  constructor(config: WrapperConfig, options: AntigravityHostOptions) {
    this.#config = config as AntigravityLaunchConfig;
    if (this.#config.approval === "on-failure") {
      throw new Error("antigravity approval=on-failure is unsupported");
    }
    this.#catalog = mergeExtraModels(antigravityCatalogSnapshot(), this.#config.antigravity_extra_models);
    this.#options = options;
    this.#signalTarget = options.signalTarget ?? signalTarget;
    this.#agyExecutable = options.agyPath === undefined
      ? resolveAgyExecutable(this.#config.antigravity_cli_path)
      : { ok: true, path: options.agyPath };
    this.#probeTimeoutMs = options.gateProbeTimeoutMs ?? this.#config.antigravity_probe_timeout_ms ?? DEFAULT_AGY_PROBE_TIMEOUT_MS;
    this.#abortGraceMs = options.abortGraceMs ?? DEFAULT_TURN_WATCHDOG_ABORT_GRACE_MS;
    this.#closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
    this.#preAckBoundMs = options.preAckBoundMs ?? DEFAULT_TURN_WATCHDOG_INACTIVITY_MS;
    this.#sessionId = options.resumeSessionId ?? null;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#nowMs = options.nowMs ?? (() => performance.now());
    this.#setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as never));
    this.#usage = this.#config.antigravity_usage_read === true && this.#agyExecutable.ok
      ? new UsageReader({
        executable: this.#agyExecutable.path,
        cwd: options.cwd,
        childEnv: () => this.#safeChildEnv(),
        onChange: () => this.#emitState(this.#machine.state),
        onFailure: (reason) => this.#warn(`antigravity: usage read failed (${reason})`),
        nowMs: this.#nowMs,
        setTimer: this.#setTimer,
        clearTimer: this.#clearTimer,
        signalTarget: this.#signalTarget,
        ...(options.usageSpawn === undefined ? {} : { spawn: options.usageSpawn }),
      })
      : null;
    this.#permissionSyncSupported = options.permissionSyncSupported ?? false;
    if (this.#permissionSyncSupported) this.#permissionControl = this.#baselineControl();
    sweepStaleCustomizationDirs();
    void this.#refreshCatalog();
    void this.#usage?.read();
  }

  get abortGraceMs(): number {
    return this.#abortGraceMs;
  }

  get state(): KaoiroState {
    return this.#machine.state;
  }

  async run(prompt?: string): Promise<void> {
    if (prompt !== undefined) await this.send(prompt, undefined, undefined, undefined, true);
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (this.#closed) {
          clearInterval(timer);
          resolve();
        }
      }, 50);
    });
  }

  /** Only the caller that relays the operator's own words sets `operator`:
   *  any other text never starts a command of `agy` (see `#prompt`). */
  async send(text: string, attachmentIds?: string[], conversationIds?: readonly string[], turnToken?: string, operator = false): Promise<void> {
    const reject = (reason: "closed" | "watchdog_fail_stopped" | "attachments_unsupported"): void =>
      this.#notifySendRejected({
        ...(turnToken === undefined ? {} : { turnToken }),
        ...(conversationIds === undefined || conversationIds.length === 0 ? {} : { conversationIds }),
        reason,
      });
    if (this.#failStopped) return reject("watchdog_fail_stopped");
    if (this.#closed) return reject("closed");
    if (attachmentIds !== undefined && attachmentIds.length > 0) {
      this.#warn("antigravity: attachments are unsupported");
      return reject("attachments_unsupported");
    }
    this.#apply({ kind: "user_send" });
    this.#queue.push({
      text,
      ...(conversationIds === undefined || conversationIds.length === 0 ? {} : { conversationIds }),
      ...(turnToken === undefined ? {} : { turnToken }),
      operator,
    });
    void this.#drain();
  }

  /** The turn token inter-agent tools act for, only while a prompt's window
   *  is open. */
  activeInterAgentTurnToken(): string | null {
    const active = this.#active;
    return active !== null && active.window !== null && !active.settled ? active.token : null;
  }

  beginPermissionWaitLease(turnToken: string, source: "native" | "mcp"): string | null {
    const active = this.#active;
    if (
      this.#closed ||
      active === null ||
      active.token !== turnToken ||
      active.window === null ||
      active.settled ||
      active.stop !== null
    ) return null;
    const leaseId = randomUUID();
    const wasEmpty = this.#leases.size === 0;
    this.#leases.set(leaseId, { turnToken, source });
    if (wasEmpty) this.#apply({ kind: "permission_request" });
    return leaseId;
  }

  endPermissionWaitLease(leaseId: string): boolean {
    const owner = this.#leases.get(leaseId);
    if (owner === undefined) return false;
    this.#leases.delete(leaseId);
    if (this.#leases.size !== 0) return true;
    const active = this.#active;
    if (active !== null && active.token === owner.turnToken && !active.settled && this.#machine.state === "waiting_permission") {
      this.#apply({ kind: "permission_resolved" });
    }
    return true;
  }

  async interrupt(): Promise<void> {
    this.#historyAbort?.abort();
    const active = this.#active;
    this.#options.permissionBroker.close();
    this.#options.questionBroker?.close();
    this.#clearPendingAfterStop();
    if (active === null || active.settled) return;
    if (active.interruptedAt === null) {
      active.interruptedAt = this.#now();
      this.#options.onInterruptRequested?.({
        turnToken: active.token,
        pendingPermission: this.#pendingPermission !== null,
        pendingQuestion: this.#pendingQuestion !== null,
        childPid: active.generation?.child.pid ?? null,
      });
    }
    this.#stopActive(active, "interrupt");
  }

  /** The watchdog's interrupt: cancels the prompt; the watchdog owns the
   *  grace. */
  requestInterruptForTurn(turnToken: string, cause?: TurnWatchdogInterruptCause): boolean {
    const active = this.#active;
    if (active === null || active.token !== turnToken || active.settled || this.#closed) return false;
    if (cause?.kind === "tool_timeout") active.toolTimeout = true;
    return this.#stopActive(active, "watchdog");
  }

  failStopTurnForWatchdog(turnToken: string): boolean {
    const active = this.#active;
    if (this.#failStopped || this.#closed || active === null || active.token !== turnToken) return false;
    return this.#failStop("exact");
  }

  failStopForWatchdogAttributionUnknown(): boolean {
    if (this.#failStopped) return false;
    return this.#failStop("unattributed");
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#historyAbort?.abort();
    this.#options.onHistoryStopped?.();
    for (const input of this.#queue.splice(0)) this.#rejectInput(input, "closed");
    this.#options.permissionBroker.close();
    this.#options.questionBroker?.close();
    this.#clearPendingAfterStop();
    const active = this.#active;
    if (active !== null && !active.settled) this.#stopActive(active, "close");
    const usage = this.#usage?.retire();
    this.#closePromise = (async () => {
      await this.#running?.catch(() => {});
      await this.#historyRunning?.catch(() => {});
      await this.#previousExit.catch(() => {});
      await usage;
    })();
    return this.#closePromise;
  }

  async setModel(value: string): Promise<void> {
    this.#pendingModel = value;
    this.#switchError = null;
    this.#emitState(this.#machine.state);
  }

  async setEffort(_level: string): Promise<void> {
    throw new Error("antigravity effort switching is unavailable; the level is part of the model slug");
  }

  setPermissionSyncSupported(supported: boolean): void {
    if (this.#permissionSyncSupported === supported) return;
    this.#permissionSyncSupported = supported;
    if (supported && this.#permissionControl === null) this.#permissionControl = this.#baselineControl();
    this.#emitState(this.#machine.state);
  }

  applyPermissionSync(message: PermissionSyncMessage): void {
    this.#receivedPermissionSync = true;
    if (message.control === null) {
      this.#emitState(this.#machine.state);
      return;
    }
    const control = message.control;
    if (control.revision < (this.#permissionControl?.revision ?? -1)) return;
    if (control.revision === 0 && control.status === "unknown") {
      this.#permissionControl = control;
      if (control.last_effective) this.#lastEffectivePermission = control.last_effective;
      // The control is unknown, but its durable next is still the server's
      // selection: a cell agy cannot run is refused even over a supported
      // launch cell.
      const next = message.next.requested;
      const cell = { sandbox: next.sandbox, network_access: next.network_access, approval: next.approval ?? this.#currentCell().approval };
      const trial = this.#trialRefusal(cell);
      if (trial !== null) {
        this.#dropSupportedSwitch();
        this.#rejectSwitch(message.next.revision, cell, this.#currentCell(), trial, "permission_sync");
        return;
      }
      if (cellMapping(cell).refused) this.#stageRefused(message.next.revision, next);
      else this.#dropSupportedSwitch();
      this.#emitState(this.#machine.state);
      return;
    }
    const current = this.#currentCell();
    const next = message.next.requested;
    const approval = next.approval ?? current.approval;
    const cell: Required<PermissionConfiguration> = { sandbox: next.sandbox, network_access: next.network_access, approval };
    const ceiling = this.#permissionCeiling();
    const exceeded = ceiling === null ? null : ceilingExceeded(cell, ceiling);
    const violation = this.#trialRefusal(cell) ??
      (exceeded === null ? null : { reason: "exceeds_launch_ceiling", detail: exceeded });
    if (violation !== null) {
      this.#dropSupportedSwitch();
      this.#rejectSwitch(message.next.revision, cell, current, violation, "permission_sync");
      return;
    }
    // Only a later supported selection replaces a refused one.
    if (this.#refusedAtOrAfter(message.next.revision) && !cellMapping(cell).refused) return;
    this.#permissionControl = control;
    if (control.status === "applied") this.#lastEffectivePermission = control.effective;
    else if (control.last_effective !== undefined) this.#lastEffectivePermission = control.last_effective;
    if (cellMapping(cell).refused) {
      // Even an applied control: the config keeps a cell `agy` can run.
      this.#stageRefused(message.next.revision, next);
      this.#emitState(this.#machine.state);
      return;
    }
    if (control.revision === 0 && control.status === "failed") {
      this.#pendingPermissionSwitch =
        control.reason === "restart_failed" && control.rolled_back_to === undefined &&
        message.next.revision === 0 && control.submitted?.revision === 0 &&
        this.#sameCell(current, cell) && this.#sameCell(control.requested, cell) &&
        this.#sameCell(control.submitted.requested, cell) ? message.next : null;
      this.#emitState(this.#machine.state);
      return;
    }
    this.#pendingPermissionSwitch = null;
    this.#config.sandbox = cell.sandbox;
    this.#config.network_access = cell.network_access;
    this.#config.approval = approval;
    // A durable next that was never applied is captured by the next turn.
    if (control.status !== "applied" && message.next.revision > 0) {
      this.#pendingPermissionSwitch = { revision: message.next.revision, requested: next };
    }
    this.#emitState(this.#machine.state);
  }

  /** Stages a switch for the next turn's start; its process starts with it. */
  async setPermission(selection: PermissionSelection): Promise<void> {
    const ceiling = this.#permissionCeiling();
    if (ceiling === null) throw new Error("antigravity: permission switching is not advertised for this session");
    // A push older than a selection already known arrived out of order: it
    // changes nothing, not even the log or the display.
    if (selection.revision < this.#latestSelectionRevision()) return;
    const current = this.#currentCell();
    const target: Required<PermissionConfiguration> = {
      sandbox: selection.requested.sandbox,
      network_access: selection.requested.network_access,
      approval: selection.requested.approval ?? current.approval,
    };
    const exceeded = ceilingExceeded(target, ceiling);
    const violation = this.#trialRefusal(target) ??
      (exceeded === null ? null : { reason: "exceeds_launch_ceiling", detail: exceeded });
    if (violation !== null) {
      this.#dropSupportedSwitch();
      this.#rejectSwitch(selection.revision, target, current, violation, "set_permission");
      return;
    }
    const refused = cellMapping(target).refused;
    // Only a later supported selection replaces a refused one.
    if (this.#refusedAtOrAfter(selection.revision) && !refused) return;
    if (refused) {
      this.#stageRefused(selection.revision, selection.requested);
      this.#systemLog(
        `antigravity: the selected permission ${target.sandbox}/${target.approval}/network=${String(target.network_access)} ` +
        "is a cell agy cannot run; turns are refused until another cell is chosen",
      );
    } else {
      this.#pendingPermissionSwitch = { revision: selection.revision, requested: selection.requested };
    }
    // The pair as the server holds it; an omitted approval stays omitted.
    this.#permissionControl = {
      revision: selection.revision,
      requested: selection.requested,
      status: "pending",
      constraints: this.#constraints(current.approval),
      ...(this.#lastEffectivePermission === null ? {} : { last_effective: this.#lastEffectivePermission }),
    };
    this.#emitState(this.#machine.state);
  }

  async setPermissionMode(_mode: PermissionMode): Promise<void> {
    throw new Error("antigravity: permission-mode switching is unsupported; use set_permission");
  }

  setPendingPermission(pending: PendingPermissionExt | null): void {
    this.#pendingPermission = pending;
    this.#emitState(this.#machine.state);
  }

  setPendingQuestion(pending: PendingQuestionExt | null): void {
    this.#pendingQuestion = pending;
    if (pending && this.#active) this.#active.questionOpened = true;
    this.#apply({ kind: pending !== null ? "question_request" : "question_resolved" });
  }

  renameDisplayName(displayName: string, revision: number): void {
    if (revision <= this.#lastRevision) return;
    this.#lastRevision = revision;
    this.#config.display_name = displayName;
    this.#emitState(this.#machine.state);
  }

  /** Self view for `whoami`: the selection and, for permission, only the
   *  observation applied to the current session. The declared values are
   *  advisory configuration, not what the session runs under. */
  statusSnapshot(): Record<string, unknown> {
    const ext = this.statusExtSnapshot();
    const observed = this.#appliedObservation();
    return {
      engine: ext.engine,
      model: ext.model,
      ...(ext.model_source === undefined ? {} : { model_source: ext.model_source }),
      cwd: ext.cwd,
      ...(ext.rate_limits === undefined ? {} : { rate_limits: ext.rate_limits }),
      ...(ext.context === undefined ? {} : { context: ext.context }),
      ...(this.#sessionId === null ? {} : { session_id: this.#sessionId }),
      ...(observed === null ? {} : {
        permission: observed.permission,
        network_access: observed.network_access,
      }),
    };
  }

  #appliedObservation(): PermissionObservation | null {
    const control = this.#permissionControl;
    return control?.status === "applied" && control.effective.session_id === this.#sessionId
      ? control.effective
      : null;
  }

  statusExtSnapshot(): Record<string, unknown> {
    return this.#statusExt();
  }

  // --- input lifecycle ---------------------------------------------------

  scheduleHistoryReplay(job: AsyncHistoryJob<AsyncHistorySnapshot>): void {
    if (this.#closed || this.#failStopped) return;
    this.#historyJobs.push(job);
    void this.#drain();
  }

  async #readHistory(): Promise<AsyncHistorySnapshot> {
    const sessionId = this.#sessionId;
    if (sessionId === null) return { logs: [], coverage: "full" };
    if (!this.#agyExecutable.ok) throw new Error("history executable unavailable");
    const abort = new AbortController();
    this.#historyAbort = abort;
    const timer = this.#setTimer(() => abort.abort(), 30_000);
    const collector = new AntigravityHistoryCollector(this.#config, sessionId);
    let permission = false;
    let generation: Generation | undefined;
    try {
      const child = (this.#options.spawn ?? this.#defaultSpawn)(
        this.#agyExecutable.path, ["acp"], { cwd: this.#options.cwd, env: this.#safeChildEnv() },
      );
      generation = new Generation(++this.#serial, child, {
        update: n => collector.update(n),
        permission: async () => { permission = true; abort.abort(); return { outcome: { outcome: "cancelled" } }; },
        confirmPermission: (_id, response) => response,
        write: () => {}, promptAttempted: () => {}, error: () => abort.abort(), inbound: () => {},
      });
      const session = generation.session;
      const cancelled = new Promise<never>((_, reject) => {
        if (abort.signal.aborted) reject(new Error("history cancelled"));
        else abort.signal.addEventListener("abort", () => reject(new Error("history cancelled")), { once: true });
      });
      await Promise.race([(async () => {
        await session.initialize();
        if (this.#config.antigravity_api_key_file !== undefined) {
          const key = readAntigravityApiKey(this.#config.antigravity_api_key_file);
          if (!key.ok) throw new Error("history authentication unavailable");
          await session.authenticate("gemini-api-key", { apiKey: key.apiKey });
        }
        await session.load(sessionId, this.#options.cwd, []);
      })(), cancelled]);
      if (permission || abort.signal.aborted || sessionId !== this.#sessionId) throw new Error("history unavailable");
      return { logs: collector.finish(), coverage: "full" };
    } finally {
      this.#clearTimer(timer);
      if (generation !== undefined) {
        generation.closeOutput();
        const termination = terminateWithGrace(generation.child, {
          graceMs: this.#closeGraceMs, signalTarget: this.#signalTarget,
          setTimer: this.#setTimer, clearTimer: this.#clearTimer, nowMs: this.#nowMs,
        });
        await generation.exited;
        termination.cancel();
      }
      if (this.#historyAbort === abort) this.#historyAbort = null;
    }
  }

  async #drain(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      for (;;) {
        if (this.#closed || this.#failStopped) return;
        const job = this.#historyJobs.shift();
        if (job !== undefined) {
          this.#historyRunning = job(() => this.#readHistory());
          await this.#historyRunning;
          this.#historyRunning = null;
          continue;
        }
        const input = this.#queue.shift();
        if (input === undefined) return;
        this.#running = this.#runInput(input);
        await this.#running;
        this.#running = null;
      }
    } finally {
      this.#draining = false;
    }
  }

  async #runInput(input: Input): Promise<void> {
    const active: Active = {
      token: input.turnToken ?? randomUUID(),
      conversationIds: input.conversationIds ?? [],
      operator: input.operator,
      owner: new AbortController(),
      stop: null,
      interruptedAt: null,
      generation: null,
      toolHost: null,
      gateServer: null,
      customization: null,
      geminiApiKey: undefined,
      probe: null,
      sessionId: undefined,
      observedSessionId: undefined,
      window: null,
      delivery: "pending",
      acked: false,
      resolved: false,
      settled: false,
      settle: null,
      preAckTimer: null,
      abortDeadline: null,
      termination: null,
      toolTimeout: false,
      processError: null,
      loopError: null,
      policy: this.#currentCell(),
      mapping: null,
      submission: null,
      evidence: false,
      continuations: 0,
      calls: new Map(),
      answers: new Map(),
      steps: new Map(),
      text: input.text,
      assistantText: "",
      resultText: "",
    };
    this.#active = active;
    let settlement: Settlement;
    try {
      await this.#start(active);
      settlement = await this.#prompt(active);
    } catch (error) {
      settlement = this.#startFailure(active, error);
    }
    this.#finish(active, settlement);
    this.#previousExit = this.#retire(active, settlement.kind === "start_failed" ? "start_failed" : active.stop ?? "retired");
    await this.#previousExit;
  }

  #owns(active: Active): boolean {
    return !active.owner.signal.aborted;
  }

  /** One start step. `start` runs only while the input owns its start; the
   *  step's own resolution then publishes a value or refuses an error while
   *  it still does. Otherwise a value is released, since nothing else owns
   *  it, and the step rejects with the reason ownership ended. */
  #step<T>(active: Active, start: () => Promise<T>, handlers: StepHandlers<T> = {}): Promise<T> {
    const signal = active.owner.signal;
    if (signal.aborted) return Promise.reject(signal.reason);
    const promise = start();
    return new Promise<T>((resolve, reject) => {
      const lost = (): void => reject(signal.reason);
      signal.addEventListener("abort", lost, { once: true });
      // `start` itself may end ownership before it returns.
      if (signal.aborted) lost();
      promise.then(
        (value) => {
          signal.removeEventListener("abort", lost);
          if (signal.aborted) {
            handlers.release?.(value);
            reject(signal.reason);
            return;
          }
          try {
            handlers.publish?.(value);
          } catch (error) {
            reject(error);
            return;
          }
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", lost);
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          try {
            handlers.refuse?.(error);
          } catch (mapped) {
            reject(mapped);
            return;
          }
          reject(error);
        },
      );
    });
  }

  /** The start's RPCs, each sent only while the input owns its start; the
   *  options are the session's current ones. */
  #startSession(active: Active, session: AcpSession): StartSession {
    const owned = <T>(send: () => Promise<T>): Promise<T> =>
      this.#owns(active)
        ? send().catch((error: unknown) => { throw this.#withoutApiKey(active, error); })
        : Promise.reject(active.owner.signal.reason);
    return {
      get configOptions() {
        return session.configOptions;
      },
      initialize: () => owned(() => session.initialize()),
      authenticate: (methodId, meta) => owned(() => session.authenticate(methodId, meta)),
      newSession: (cwd, mcpServers, meta) => owned(() => session.newSession(cwd, mcpServers, meta)),
      resume: (sessionId, cwd, mcpServers) => owned(() => session.resume(sessionId, cwd, mcpServers)),
      setConfigOption: (configId, value) => owned(() => session.setConfigOption(configId, value)),
      setMode: (modeId) => owned(() => session.setMode(modeId)),
    };
  }

  /** `agy` text without this generation's API key. It runs where the text
   *  arrives: a later clip could cut the key and leave a part of it. */
  #maskApiKey(active: Active, text: string): string {
    // The file may pad the key, and `agy` may repeat it without the padding.
    const key = active.geminiApiKey?.trim();
    return key === undefined ? text : text.replaceAll(key, "<REDACTED>");
  }

  /** A failed RPC's error without the key. Only a `RequestError` carries
   *  `agy` text; its `data`, which nothing reads, is dropped. */
  #withoutApiKey(active: Active, error: unknown): unknown {
    return active.geminiApiKey !== undefined && error instanceof RequestError
      ? new RequestError(error.code, this.#maskApiKey(active, error.message))
      : error;
  }

  #startFailure(active: Active, error: unknown): Settlement {
    if (error instanceof Stopped || active.stop !== null) return { kind: "stopped" };
    if (error instanceof PermissionSyncTimeoutError) {
      return { kind: "start_failed", detail: "permission_sync_timeout", permissionSyncTimeout: true };
    }
    // A process that failed to run explains the failed step after it.
    if (active.processError !== null) return { kind: "start_failed", detail: active.processError };
    if (error instanceof RequestError) {
      if (isAuthRequired(error)) return { kind: "start_failed", detail: AUTH_REQUIRED };
      return { kind: "start_failed", detail: `antigravity_api_error: ${boundErrorDetail(error.message)}`, apiError: true };
    }
    const detail = error instanceof Error ? error.message : String(error);
    // A wrapper keeps its own text; the errors it carries decide the class.
    const rpc = wrappedRpcErrors(error);
    if (rpc.some(isAuthRequired)) return { kind: "start_failed", detail: AUTH_REQUIRED };
    if (rpc.length > 0) return { kind: "start_failed", detail, apiError: true };
    return { kind: "start_failed", detail };
  }

  /** Starts the input's process up to readiness. Each step and the host-wide
   *  state it writes act only while the input owns its start (design 4.4). */
  async #start(active: Active): Promise<void> {
    await this.#step(active, () => this.#previousExit);
    await this.#step(active, () => this.#options.waitForPermissionSync?.() ?? Promise.resolve(), {
      publish: () => this.#capturePermission(active),
    });
    if (!this.#agyExecutable.ok) throw new StartFailure(`antigravity_cli_unavailable:${this.#agyExecutable.reason}`);
    const executable = this.#agyExecutable.path;
    if (this.#config.antigravity_api_key_file !== undefined) {
      const keyRead = readAntigravityApiKey(this.#config.antigravity_api_key_file);
      if (!keyRead.ok) {
        this.#systemLog(`antigravity: failed to read API key file (${keyRead.reason})`);
        throw new StartFailure(AUTH_REQUIRED);
      }
      active.geminiApiKey = keyRead.apiKey;
    }
    this.#checkMcpConfig();
    const mapping = active.mapping!;
    let customization!: CustomizationDir;
    const toolHost = await this.#step(active, () => {
      customization = this.#createTree(active);
      return (this.#options.toolHostListen ?? ((descriptors, options) => ToolHost.listen(descriptors, options)))(
        this.#options.toolDescriptors ?? [],
        {
          turnSignal: () => active.window?.signal ?? null,
          resolveOrigin: () => {
            const window = active.window;
            if (this.#active !== active || active.toolHost === null ||
                !this.#owns(active) || active.resolved || window === null ||
                window.signal.aborted || active.delivery !== "confirmed") {
              return undefined;
            }
            return { token: active.token, signal: window.signal };
          },
        },
      );
    }, { publish: (host) => { active.toolHost = host; }, release: (late) => late.close() });
    const gateServer = await this.#step(active, () => (this.#options.gateServerListen ?? HookGateServer.listen)({
      handlers: { stop: (request) => this.#answerStop(active, request) },
    }), { publish: (server) => { active.gateServer = server; }, release: (late) => late.close() });
    const listed = await this.#step(active, () => this.#hookList(active, executable, customization));
    if (!listed.ok) throw new StartFailure(`antigravity_hooks_refused:${listed.reason}`);
    const requested = this.#sessionId ?? undefined;
    let session!: StartSession;
    let ready!: Promise<boolean>;
    await this.#step(active, () => {
      const generation = this.#spawnGeneration(active, executable, customization, gateServer, mapping);
      session = this.#startSession(active, generation.session);
      return generation.attach({
        cwd: this.#options.cwd,
        mcpServers: [toolHost.mcpServer()],
        resumeSessionId: requested,
        systemPromptAppend: this.#options.appendSystemPrompt,
        geminiApiKey: active.geminiApiKey,
      }, session);
    }, {
      publish: (attached) => {
        if (attached.observedSessionId !== undefined && attached.observedSessionId !== attached.sessionId) {
          throw new StartFailure("antigravity_resume_echoed_another_session");
        }
        // The readiness bound counts from the attach response and ends the
        // start's ownership whichever step is then pending (design 4.4).
        ready = toolHost.listed(this.#options.mcpReadyTimeoutMs ?? DEFAULT_MCP_READY_TIMEOUT_MS).then(() => true, () => {
          active.owner.abort(new StartFailure(MCP_NOT_CONNECTED));
          return false;
        });
        active.sessionId = attached.sessionId;
        active.observedSessionId = attached.observedSessionId;
        if (this.#options.recovery?.accept(attached.sessionId, requested) === false) {
          void this.close();
          throw new Stopped();
        }
        if (this.#announcedSessionId !== attached.sessionId) {
          this.#sessionId = attached.sessionId;
          this.#announcedSessionId = attached.sessionId;
          this.#options.onSessionId?.(attached.sessionId);
        }
      },
      refuse: (error) => {
        if (requested !== undefined && error instanceof RequestError && error.code === -32603) {
          this.#options.recovery?.refuseLaunch();
          throw new StartFailure("antigravity_resume_failed", { cause: error });
        }
      },
    });
    await this.#step(active, () => this.#modelOutcome(session), { publish: (outcome) => this.#publishModel(outcome) });
    // Attach resets the mode to `default`, so every generation sets it.
    const mode = mapping.mode;
    if (mode !== null) {
      await this.#step(active, () => session.setMode(mode), {
        refuse: (error) => { throw new StartFailure(MODE_UNAVAILABLE, { cause: error }); },
      });
    }
    if (!(await this.#step(active, () => ready))) throw new StartFailure(MCP_NOT_CONNECTED);
  }

  /** Refuses the input when agy's own MCP settings register kaoiro's server
   *  name, which could take kaoiro's tool calls, a disabled entry included;
   *  starts with a warning when they cannot be read (Q136 (a), Q144 (b)). */
  #checkMcpConfig(): void {
    const check = readMcpConfig(this.#options.home ? this.#options.home() : process.env.HOME, KAOIRO_MCP_SERVER);
    if (check.kind === "taken") {
      this.#systemLog(`antigravity: agy's own MCP settings (~/${MCP_CONFIG_PATH}) register a server named "${KAOIRO_MCP_SERVER}", which could receive kaoiro's tool calls; remove or rename that entry, a disabled one too`);
      throw new StartFailure(MCP_NAME_TAKEN);
    }
    if (check.kind === "unreadable") {
      this.#systemLog(`antigravity: could not check agy's own MCP settings (~/${MCP_CONFIG_PATH}: ${check.reason}); a server named "${KAOIRO_MCP_SERVER}" registered there could receive kaoiro's tool calls`);
    }
  }

  /** A fresh tree for this generation; a failure ends only this input. */
  #createTree(active: Active): CustomizationDir {
    try {
      active.customization = CustomizationDir.create(this.#entryCommand());
    } catch (error) {
      throw new StartFailure(CUSTOMIZATION_UNAVAILABLE, { cause: error });
    }
    return active.customization;
  }

  /** A failed cleanup step is logged; the input already has its result and
   *  the next generation must still start (W6). */
  #cleanup(what: string, step: () => void): void {
    try {
      step();
    } catch (error) {
      this.#systemLog(`antigravity: could not close ${what} (${errorCode(error)})`);
    }
  }

  /** Removes the input's tree once nothing runs on it. */
  #closeTree(active: Active): void {
    const tree = active.customization;
    if (tree === null) return;
    active.customization = null;
    const removal = tree.close();
    if (removal.removed) return;
    if (removal.reason === "root_changed") {
      this.#systemLog(`antigravity: left a customization directory whose root changed in place: ${tree.path}`);
      return;
    }
    // The input already has its result; the next one gets a new tree anyway.
    this.#systemLog(`antigravity: could not remove the customization directory (${errorCode(removal.error)}): ${tree.path}`);
  }

  #spawnGeneration(
    active: Active,
    executable: string,
    customization: CustomizationDir,
    gateServer: HookGateServer,
    mapping: Extract<CellMapping, { refused: false }>,
  ): Generation {
    const args = ["acp", "--add-dir", customization.path, ...mapping.flags];
    const env: NodeJS.ProcessEnv = {
      ...withAgentMarker(process.env),
      ...nonInteractiveToolEnv(process.env).additions,
      KAOIRO_GATE_SOCKET: gateServer.socketPath,
      KAOIRO_GATE_NONCE: gateServer.nonce,
      KAOIRO_GATE_DEADLINE_MS: String(GATE_DEADLINE_MS),
    };
    delete env.CODEX_HOME;
    let child: SpawnedAgy;
    try {
      child = (this.#options.spawn ?? this.#defaultSpawn)(executable, args, { cwd: this.#options.cwd, env });
    } catch (error) {
      throw new StartFailure(`antigravity_cli_spawn_failure: ${boundErrorDetail(error instanceof Error ? error.message : String(error))}`);
    }
    const generation = new Generation(++this.#serial, child, {
      update: (notification) => this.#update(active, notification),
      permission: (request, signal, requestId, evidence) => this.#permission(active, request, signal, requestId, evidence),
      confirmPermission: (requestId, response) => this.#confirmPermission(active, requestId, response),
      write: (result) => {
        if (result.method === "session/prompt") this.#promptWritten(active, result.ok);
      },
      // P's window opens with its write (design Terms), never after P settled.
      promptAttempted: () => {
        if (active.resolved) return;
        active.window = new AbortController();
        active.delivery = "attempted";
      },
      error: (error) => {
        active.processError ??= `antigravity_cli_process_error: ${boundErrorDetail(error.message)}`;
      },
      inbound: (eventKind) => this.#options.onOutOfTurnEvent?.({ eventKind }),
    });
    active.generation = generation;
    return generation;
  }

  /** Prepares the input and hands its one prompt to the SDK, then waits
   *  until it settles; the window opens when its write begins. From the
   *  ownership check to the hand-off nothing awaits, and the preparation,
   *  which may stop the input itself, is checked again after it returns. */
  #prompt(active: Active): Promise<Settlement> {
    if (!this.#owns(active)) throw active.owner.signal.reason;
    const prepared = this.#options.prepareInput?.(active.token);
    if (!this.#owns(active)) throw active.owner.signal.reason;
    if (prepared === null) return Promise.resolve({ kind: "skipped" });
    if (prepared !== undefined) {
      active.text = prepared.text;
      active.conversationIds = prepared.conversationIds;
    }
    const generation = active.generation!;
    return new Promise<Settlement>((resolve) => {
      active.settle = (settlement) => {
        if (active.resolved) return;
        active.resolved = true;
        // Same synchronous block as `resolved`, and the only fence a response
        // needs: a write that starts later is ignored by `promptAttempted`, so
        // it must already have nothing to write to. A prompt never handed over
        // has no write to fence; `#stopActive` fences before it settles.
        this.#fenceUnwritten(active);
        resolve(settlement);
      };
      active.preAckTimer = this.#setTimer(() => {
        active.preAckTimer = null;
        if (!active.acked && !active.resolved) this.#stopActive(active, "pre_ack");
      }, this.#preAckBoundMs);
      // agy looks for its commands in the first text block only, at any
      // position; a blank one keeps it off text the operator did not write.
      generation.session.prompt(active.operator ? active.text
        : [{ type: "text", text: " " }, { type: "text", text: active.text }]).then(
        (response) => {
          this.#confirmDelivery(active);
          this.#evidence(active);
          active.settle?.({ kind: "response", response });
        },
        (error: unknown) => {
          // An error response is still P's response: delivery is confirmed.
          if (error instanceof RequestError) this.#confirmDelivery(active);
          const masked = this.#withoutApiKey(active, error);
          active.settle?.(masked instanceof RequestError ? { kind: "rpc_error", error: masked } : { kind: "closed" });
        },
      );
    });
  }

  /** Closes the process's input while the prompt's write has not begun, so a
   *  write still queued behind an earlier one can never reach `agy` after the
   *  input is reported as undispatched. A begun write is not touched. */
  #fenceUnwritten(active: Active): void {
    if (active.delivery === "pending") this.#closeHandedPrompt(active);
  }

  /** A failed write was already recorded as attempted when it began. */
  #promptWritten(active: Active, ok: boolean): void {
    if (ok) this.#confirmDelivery(active);
  }

  /** The ACK (design L7): once per prompt, on the first confirmation. */
  #confirmDelivery(active: Active): void {
    if (active.acked || active.resolved || active.window === null) return;
    active.acked = true;
    active.delivery = "confirmed";
    if (active.preAckTimer !== null) {
      this.#clearTimer(active.preAckTimer);
      active.preAckTimer = null;
    }
    this.#options.onTurnStart?.({ turnToken: active.token, conversationIds: active.conversationIds });
  }

  // --- engine input --------------------------------------------------------

  /** P's window: from the start of the prompt write until P settles. */
  #inWindow(active: Active): boolean {
    return active.window !== null && !active.resolved && this.#active === active;
  }

  #update(active: Active, notification: SessionNotification): void {
    const kind = classifyUpdate(notification, active.sessionId);
    const update = notification.update;
    const inWindow = this.#inWindow(active);
    if (kind === "other") {
      this.#options.onOutOfTurnEvent?.({ eventKind: `other:${String(update.sessionUpdate)}` });
      return;
    }
    let callId: string | undefined;
    let firstSeen = true;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      callId = update.toolCallId;
      firstSeen = this.#trackCall(active, callId, callIdentity(update), update.status, inWindow);
    }
    if (kind === "control") {
      if (!inWindow) return;
      if (update.sessionUpdate === "usage_update") {
        // `/compact` alone ends on the summary call's count, which is the size
        // before the compaction; the next model call reports the new one.
        this.#context = active.text.trim() === "/compact" ? undefined : contextUsage(update);
      }
      this.#options.onTurnProgress?.({ turnToken: active.token });
      return;
    }
    if (!inWindow) {
      this.#options.onOutOfTurnEvent?.({ eventKind: update.sessionUpdate, ...(callId === undefined ? {} : { callId }) });
      return;
    }
    this.#options.onTurnProgress?.({ turnToken: active.token });
    if (firstSeen) {
      this.#confirmDelivery(active);
      this.#evidence(active);
    }
    const projection = activityProjection(notification);
    if (projection.log !== undefined) this.#flushAssistant(active);
    for (const event of projection.events) this.#apply(event);
    if (projection.text !== undefined) active.assistantText += projection.text;
    if (projection.log !== undefined) this.#emitLog(projection.log);
    if (callId !== undefined) this.#toolStep(active, callId, update);
  }

  #toolStep(active: Active, callId: string, update: SessionNotification["update"]): void {
    const status = (update as { status?: unknown }).status;
    let step = active.steps.get(callId);
    if (step === undefined) {
      step = active.steps.size + 1;
      active.steps.set(callId, step);
      this.#options.onToolStart?.({ turnToken: active.token, stepIndex: step, toolName: toolName(update) ?? "unknown" });
    }
    if (status === "completed" || status === "failed") this.#options.onToolEnd?.({ turnToken: active.token, stepIndex: step });
  }

  /** Records a call's first sight and its one-way state changes. Returns
   *  whether this was the first sight. */
  #trackCall(active: Active, callId: string, call: CallIdentity, status: unknown, inWindow: boolean): boolean {
    let entry = active.calls.get(callId);
    const first = entry === undefined;
    if (entry === undefined) {
      entry = { ...call, state: inWindow && active.stop === null ? "live" : "foreign" };
      active.calls.set(callId, entry);
    } else {
      observeCall(entry, call);
    }
    if (entry.state === "live" && (status === "completed" || status === "failed")) entry.state = "retired";
    return first;
  }

  async #permission(
    active: Active,
    request: RequestPermissionRequest,
    signal: AbortSignal,
    requestId: unknown,
    evidence: Evidence | undefined,
  ): Promise<RequestPermissionResponse> {
    const callId = request.toolCall.toolCallId;
    const name = toolName(request.toolCall);
    if (!this.#inWindow(active)) this.#options.onOutOfTurnEvent?.({ eventKind: "session/request_permission", callId });
    const { response, answer, relayed } = await answerPermission({
      sessionId: active.sessionId,
      calls: active.calls,
      asks: active.mapping?.asks ?? "reject",
      ownerSignal: active.owner.signal,
      inWindow: () => this.#inWindow(active),
      stopped: () => active.stop !== null,
      registered: (tool) => (this.#options.toolDescriptors ?? []).some((descriptor) => descriptor.name === tool),
      beginLease: () => this.beginPermissionWaitLease(active.token, "native"),
      endLease: (lease) => { this.endPermissionWaitLease(lease); },
      decide: (title, input, live, omitted) => this.#options.permissionBroker.decide(title, input, live, { omitted }),
    }, request, signal, evidence);
    active.answers.set(requestId, { callId, name, answer, relayed, signal });
    return response;
  }

  /** The answer is final only as it is written to `agy` (r5 §E): an answer
   *  other than `cancelled` stands only while the relay's own conditions
   *  still hold there — the request not withdrawn, the window open, no stop,
   *  the call live — and the final one is reported once. */
  #confirmPermission(active: Active, requestId: unknown, response: RequestPermissionResponse): RequestPermissionResponse {
    const decided = active.answers.get(requestId);
    if (decided === undefined) return { outcome: { outcome: "cancelled" } };
    const owned = !decided.signal.aborted && this.#inWindow(active) && active.stop === null &&
      active.calls.get(decided.callId)?.state === "live";
    const final = response.outcome.outcome === "selected" && !owned ? { outcome: { outcome: "cancelled" as const } } : response;
    this.#reportAnswer(active, requestId, final === response ? decided.answer : "cancelled");
    return final;
  }

  /** The one report of a request's final answer. */
  #reportAnswer(active: Active, requestId: unknown, answer: RelayAnswer): void {
    const decided = active.answers.get(requestId);
    if (decided === undefined) return;
    active.answers.delete(requestId);
    try {
      this.#options.onNativePermission?.({
        callId: decided.callId,
        ...(decided.name === undefined ? {} : { name: decided.name }),
        answer,
        relayed: decided.relayed,
        windowOpen: this.#inWindow(active),
        ownerAborted: active.owner.signal.aborted,
      });
    } catch {
      // A diagnostic callback cannot change the answer.
    }
  }

  #answerStop(active: Active, request: StopRequest): { decision: "continue"; reason: string } | { decision: "stop" } {
    // Also after a stop was latched: a late error must not pass as a reply.
    if (request.conversationId === active.sessionId && this.#inWindow(active)) {
      const text = typeof request.error === "string" ? request.error.trim() : "";
      active.loopError = request.terminationReason === "ERROR" ? this.#maskApiKey(active, text) : null;
    }
    const answer = answerStop(request, {
      sessionId: active.sessionId,
      windowOpen: this.#inWindow(active),
      stopLatched: active.stop !== null,
      granted: active.continuations,
    });
    if (answer.decision === "continue") {
      active.continuations += 1;
      return { decision: "continue", reason: answer.reason };
    }
    return { decision: "stop" };
  }

  // --- stopping ------------------------------------------------------------

  /** The first action of a stop route (design L3). Returns whether a cancel
   *  was sent. */
  #stopActive(active: Active, route: StopRoute): boolean {
    if (active.resolved || active.settled) return false;
    const first = active.stop === null;
    if (first) {
      active.stop = route;
      active.owner.abort(new Stopped());
    }
    const generation = active.generation;
    // One grace per route, before and after the write (L3); the watchdog's
    // own grace governs its cancel.
    const grace = route === "close" || route === "pre_ack" ? this.#closeGraceMs : this.#abortGraceMs;
    if (route === "fail_stop") {
      // The watchdog's own grace already elapsed.
      active.probe?.stop();
      if (active.window === null) this.#closeHandedPrompt(active);
      if (generation !== null) signalSubtree(generation.child, "SIGKILL", this.#signalTarget);
      active.settle?.({ kind: "stopped" });
      return false;
    }
    if (active.window === null) {
      // Before the prompt is written: no cancel; end the child on the
      // route's grace and settle now.
      active.probe?.stop();
      this.#closeHandedPrompt(active);
      if (generation !== null) this.#terminate(active, grace);
      active.settle?.({ kind: "stopped" });
      return false;
    }
    if (route === "close" || route === "pre_ack") {
      this.#terminate(active, grace);
      active.settle?.({ kind: "stopped" });
      return false;
    }
    if (!first) return false;
    void generation?.session.cancel().catch(() => {});
    if (route !== "watchdog") this.#armAbortDeadline(active, grace);
    return true;
  }

  /** A prompt handed to the SDK whose write has not begun must never reach
   *  `agy` once its input stops: the process's input closes first, so no
   *  later callback can let the queued write through (design L5, L7). */
  #closeHandedPrompt(active: Active): void {
    if (active.settle !== null) active.generation?.closeOutput();
  }

  /** Armed once, by the first stop route that cancels (L3). */
  #armAbortDeadline(active: Active, graceMs: number): void {
    active.abortDeadline = {
      atMs: this.#nowMs() + graceMs,
      timer: this.#setTimer(() => {
        if (!active.resolved && active.generation !== null) {
          signalSubtree(active.generation.child, "SIGKILL", this.#signalTarget);
        }
      }, graceMs),
    };
  }

  /** SIGTERM now, SIGKILL after the grace; a later call only shortens it. */
  #terminate(active: Active, graceMs: number): void {
    const generation = active.generation;
    if (generation === null || generation.exit !== undefined) return;
    if (active.termination !== null) {
      active.termination.shortenGraceTo(graceMs);
      return;
    }
    active.termination = terminateWithGrace(generation.child, {
      graceMs,
      signalTarget: this.#signalTarget,
      setTimer: this.#setTimer,
      clearTimer: this.#clearTimer,
      nowMs: this.#nowMs,
    });
  }

  #failStop(attribution: "exact" | "unattributed"): boolean {
    this.#failStopped = true;
    this.#closed = true;
    this.#historyAbort?.abort();
    this.#options.onHistoryStopped?.();
    const active = this.#active;
    this.#options.permissionBroker.close();
    this.#options.questionBroker?.close();
    this.#clearPendingAfterStop();
    const queued = this.#queue.splice(0);
    if (active !== null && !active.settled) this.#stopActive(active, "fail_stop");
    const error = {
      detail: attribution === "exact"
        ? "turn watchdog interrupt grace expired; host admission stopped pending operator recovery"
        : "turn watchdog token attribution unavailable; host admission stopped pending operator recovery",
    };
    for (const input of queued) {
      if (input.turnToken === undefined) {
        this.#rejectInput(input, "watchdog_fail_stopped");
        continue;
      }
      try {
        this.#options.onTurnEnd?.({
          turnToken: input.turnToken,
          conversationIds: input.conversationIds ?? [],
          error,
          cancellation: { kind: "watchdog_fail_stop", started: false },
          terminal: false,
        });
      } catch (caught) {
        try {
          this.#warn(`antigravity: watchdog queued-turn settlement failed: token=${input.turnToken} detail=${boundErrorDetail(String(caught))}`);
        } catch {
          // Continue settling the other queued input.
        }
      }
    }
    this.#options.onWatchdogFailStop?.({
      ...(active === null ? {} : { turnToken: active.token }),
      conversationIds: active?.conversationIds ?? [],
      attribution,
    });
    return true;
  }

  // --- settlement ----------------------------------------------------------

  /** Decides the input's one outcome (design L2) and publishes it. */
  #finish(active: Active, settlement: Settlement): void {
    active.owner.abort(new Stopped());
    active.resolved = true;
    if (active.preAckTimer !== null) this.#clearTimer(active.preAckTimer);
    active.settled = true;
    active.window?.abort();
    this.#flushAssistant(active);
    for (const [leaseId, owner] of this.#leases) {
      if (owner.turnToken === active.token) this.#leases.delete(leaseId);
    }
    const tree = active.customization;
    const tampered = active.generation !== null && tree !== null && !tree.verify();
    if (tampered) this.#systemLog(`antigravity: the customization tree changed during the turn: ${tree.hooksPath}`);
    this.#permissionWithoutEvidence(active, settlement);
    const outcome = this.#outcome(active, settlement, tampered);
    // P's write never began, whichever error the input shows: `delivery`
    // leaves "pending" before the write, and the fence in the settle closure
    // stops a write that was still queued.
    const refusal = settlement.kind === "start_failed" && PRE_DISPATCH_REFUSALS.has(settlement.detail);
    const undispatched = refusal || (active.delivery === "pending" && (outcome.kind === "error" || outcome.kind === "interrupted"));
    if (this.#active === active) this.#active = null;
    this.#publish(active, outcome, undispatched, refusal);
  }

  #outcome(active: Active, settlement: Settlement, tampered: boolean): Outcome {
    if (settlement.kind === "skipped") return { kind: "skipped" };
    if (this.#closed) return { kind: "stale" };
    if (tampered) return { kind: "error", detail: TAMPER_REASON, classify: { detail: TAMPER_REASON } };
    if (active.interruptedAt !== null) return { kind: "interrupted" };
    if (settlement.kind === "start_failed") {
      if (settlement.permissionSyncTimeout === true) return { kind: "permission_sync_timeout" };
      // As for P's error response: the message text is not classified (4.7).
      const classify = settlement.apiError === true ? { detail: settlement.detail, reason: "api_error" as const } : { detail: settlement.detail };
      return { kind: "error", detail: settlement.detail, classify };
    }
    if (!active.acked) {
      const attempted = active.delivery === "attempted";
      return {
        kind: "error",
        detail: DELIVERY_UNCONFIRMED,
        classify: attempted ? { detail: DELIVERY_UNCONFIRMED, reason: "receipt_unknown" } : { detail: DELIVERY_UNCONFIRMED },
      };
    }
    if (active.toolTimeout) return { kind: "error", detail: "tool_timeout", classify: { reason: "timeout" } };
    if (active.processError !== null) return { kind: "error", detail: active.processError, classify: { detail: active.processError } };
    if (settlement.kind === "closed" || settlement.kind === "stopped") {
      return { kind: "error", detail: "agy_exit_without_result", classify: { detail: "agy_exit_without_result" } };
    }
    if (settlement.kind === "rpc_error") {
      const detail = isAuthRequired(settlement.error) ? AUTH_REQUIRED : `antigravity_api_error: ${boundErrorDetail(settlement.error.message)}`;
      // No structural rate-limit field is measured on ACP, so the message
      // text must not make a mention of 429 a rate limit (design 4.7).
      return { kind: "error", detail, classify: { detail, reason: "api_error" } };
    }
    const stopReason = settlement.response.stopReason;
    if (stopReason === "end_turn") {
      if (active.loopError === null) return { kind: "result" };
      // `agy` also answers `end_turn` when its loop failed; only the Stop
      // hook says so. The text decides no class, as for P's error response.
      const text = boundErrorDetail(active.loopError);
      const detail = text === "" ? TURN_FAILED : `${TURN_FAILED}: ${text}`;
      return { kind: "error", detail, classify: { detail, reason: "api_error" }, terminal: true };
    }
    // The SDK passes any value through, so this is `agy` text too.
    const detail = this.#maskApiKey(active, `antigravity_stop_reason:${stopReason}`);
    return { kind: "error", detail, classify: { detail }, terminal: true };
  }

  #publish(active: Active, outcome: Outcome, undispatched: boolean, refusal: boolean): void {
    const turnToken = active.token;
    if (outcome.kind === "skipped") {
      if (this.#queue.length === 0 && !this.#closed) {
        this.#machine = initialMachineState("waiting_input");
        this.#emitState("waiting_input");
      }
      return;
    }
    if (this.#failStopped) return;
    let error: InterAgentErrorClassifyInput | undefined;
    let cancellation: { kind: "interrupt"; reason: "interrupted" } | undefined;
    let terminal = false;
    if (outcome.kind === "interrupted") {
      this.#terminalError("interrupted");
      error = { reason: "interrupted" };
      cancellation = { kind: "interrupt", reason: "interrupted" };
      const exit = active.generation?.exit;
      this.#options.onInterruptSettled?.({
        turnToken,
        exitCode: exit?.code ?? null,
        signal: exit?.signal ?? null,
        elapsedMs: active.interruptedAt === null ? 0 : Math.max(0, Date.parse(this.#now()) - Date.parse(active.interruptedAt)),
      });
    } else if (outcome.kind === "permission_sync_timeout") {
      this.#options.onLog?.(makeResult(this.#config, this.#now(), permissionSyncFailure()));
      this.#apply({ kind: "result", subtype: "error_during_execution" });
      error = { reason: "permission_sync_timeout" };
    } else if (outcome.kind === "error") {
      this.#terminalError(outcome.detail);
      error = outcome.classify;
      terminal = outcome.terminal === true;
    } else if (outcome.kind === "result") {
      if (active.sessionId !== undefined) this.#options.recovery?.confirm(active.sessionId);
      const peerResult = active.acked && !active.operator &&
        active.conversationIds.length > 0 && !active.questionOpened;
      this.#apply({ kind: "result", subtype: "success" }, peerResult);
      this.#options.onLog?.(makeResult(this.#config, this.#now(), { text: clipText(active.resultText).text }));
      terminal = true;
    }
    this.#options.onTurnBoundary?.({ turnToken });
    this.#options.onTurnEnd?.({
      turnToken,
      conversationIds: active.conversationIds,
      ...(error === undefined ? {} : { error }),
      ...(cancellation === undefined ? {} : { cancellation }),
      terminal,
      ...(undispatched ? { undispatched: true as const } : {}),
      ...(refusal ? { preDispatchRefusal: true as const } : {}),
    });
    void this.#usage?.read();
  }

  /** Ends the generation after its input settled (design 4.6), and resolves
   *  once its process exited, so the next one starts only then (L4). */
  async #retire(active: Active, reason: GenerationEndReason): Promise<void> {
    this.#cleanup("the kaoiro tool host", () => active.toolHost?.close());
    this.#cleanup("the hook socket directory", () => active.gateServer?.close());
    this.#cleanup("the permission probe", () => active.probe?.stop());
    const generation = active.generation;
    if (generation === null) {
      this.#closeTree(active);
      return;
    }
    // A stop that already ended the child keeps its own grace; otherwise
    // retirement takes the shorter of a cancel's remaining time and the close
    // grace (L3).
    if (generation.exit === undefined && active.termination === null) {
      const remaining = active.abortDeadline === null ? this.#closeGraceMs : Math.max(0, active.abortDeadline.atMs - this.#nowMs());
      this.#terminate(active, Math.min(remaining, this.#closeGraceMs));
    }
    const exit = await generation.exited;
    // Answers decided but never written: agy received none of them.
    for (const requestId of [...active.answers.keys()]) this.#reportAnswer(active, requestId, "cancelled");
    this.#closeTree(active);
    active.termination?.cancel();
    if (active.abortDeadline !== null) this.#clearTimer(active.abortDeadline.timer);
    try {
      this.#options.onGenerationEnded?.({ serial: generation.serial, reason, code: exit.code, signal: exit.signal });
    } catch {
      // Diagnostics only.
    }
  }

  // --- permission evidence (design L8) -------------------------------------

  #sameCell(a: PermissionConfiguration, b: PermissionConfiguration): boolean {
    return a.sandbox === b.sandbox && a.approval === b.approval &&
      a.network_access === b.network_access;
  }

  #launchSubmission(cell: Required<PermissionConfiguration>) {
    const control = this.#permissionControl;
    if (!this.#permissionSyncSupported || !this.#receivedPermissionSync ||
        control?.revision !== 0 || !this.#sameCell(control.requested, cell)) return null;
    return control.status === "pending" ? { revision: 0, requested: cell } : null;
  }

  /** Keeps a staged refused selection, which only a later supported one
   *  replaces (design r4 §A). */
  #dropSupportedSwitch(): void {
    if (this.#pendingPermissionSwitch?.refused !== true) this.#pendingPermissionSwitch = null;
  }

  #latestSelectionRevision(): number {
    return Math.max(this.#permissionControl?.revision ?? -1, this.#pendingPermissionSwitch?.revision ?? -1);
  }

  #refusedAtOrAfter(revision: number): boolean {
    const staged = this.#pendingPermissionSwitch;
    return staged?.refused === true && staged.revision >= revision;
  }

  #stageRefused(revision: number, requested: PermissionConfiguration): void {
    const staged = this.#pendingPermissionSwitch;
    if (staged?.refused === true && staged.revision > revision) return;
    this.#pendingPermissionSwitch = { revision, requested, refused: true };
  }

  /** The cell this input runs, fixed once (design r4 §A, r5 §A). A cell
   *  `agy` cannot run spawns nothing: the input fails, and a held
   *  submission is reported failed with no rollback, so the server keeps
   *  its next selection. */
  #capturePermission(active: Active): void {
    const staged = this.#pendingPermissionSwitch;
    if (staged?.refused === true || (staged === null && cellMapping(this.#currentCell()).refused)) {
      const held = staged ?? this.#launchSubmission(this.#currentCell());
      if (held !== null) this.#reportRefused(active, held.revision, held.requested);
      throw new StartFailure(UNSUPPORTED_CELL);
    }
    active.policy = this.#currentCell();
    const pending = staged ?? this.#launchSubmission(active.policy);
    if (pending !== null) {
      if (pending.revision === 0) this.#pendingPermissionSwitch = null;
      const cell = pending.requested;
      this.#config.sandbox = cell.sandbox;
      this.#config.network_access = cell.network_access;
      if (cell.approval !== undefined) this.#config.approval = cell.approval;
      const approval = this.#config.approval ?? "on-request";
      const requested: PermissionConfiguration = {
        sandbox: cell.sandbox,
        network_access: cell.network_access,
        ...(cell.approval === undefined ? {} : { approval: cell.approval }),
      };
      const submission: PermissionSubmission = { revision: pending.revision, requested, execution_id: active.token };
      active.policy = this.#currentCell();
      active.submission = submission;
      if (this.#permissionControl === null || this.#permissionControl.revision <= submission.revision) {
        this.#permissionControl = {
          revision: submission.revision,
          requested,
          status: "applying",
          constraints: this.#constraints(approval),
          submitted: submission,
          ...(this.#lastEffectivePermission === null ? {} : { last_effective: this.#lastEffectivePermission }),
        };
      }
      this.#emitState(this.#machine.state);
    }
    const mapping = cellMapping(active.policy);
    if (mapping.refused) throw new StartFailure(UNSUPPORTED_CELL);
    active.mapping = mapping;
  }

  #reportRefused(active: Active, revision: number, requested: PermissionConfiguration): void {
    const control = this.#permissionControl;
    if (control !== null && control.revision > revision) return;
    const submission: PermissionSubmission = { revision, requested, execution_id: active.token };
    this.#permissionControl = {
      revision,
      requested,
      status: "failed",
      constraints: this.#constraints(requested.approval ?? this.#currentCell().approval),
      submitted: submission,
      reason: "unsupported_permission_pair",
      ...(this.#lastEffectivePermission === null ? {} : { last_effective: this.#lastEffectivePermission }),
    };
    this.#emitState(this.#machine.state);
  }

  /** The captured prompt's response or first activity arrived. Like the ACK,
   *  it counts only before P settled (design L7, L8). */
  #evidence(active: Active): void {
    const submission = active.submission;
    if (submission === null || active.evidence || active.resolved) return;
    active.evidence = true;
    const current = this.#permissionControl;
    const same = current?.revision === submission.revision &&
      this.#sameCell(current.requested, submission.requested) &&
      (current.status === "applying" || current.status === "pending");
    const approval = active.policy.approval;
    if (active.observedSessionId === undefined) {
      if (same) this.#setUnknown(submission, "no_observed_session", approval);
      return;
    }
    const observation: PermissionObservation = {
      ...submission,
      session_id: active.observedSessionId,
      permission: { sandbox: submission.requested.sandbox, approval, enforcement: "advisory" },
      network_access: effectiveNetworkAccess(submission.requested.sandbox, submission.requested.network_access),
    };
    this.#lastEffectivePermission = observation;
    if (this.#pendingPermissionSwitch?.revision === submission.revision) this.#pendingPermissionSwitch = null;
    if (same) {
      this.#permissionControl = {
        revision: submission.revision,
        requested: submission.requested,
        status: "applied",
        constraints: this.#constraints(approval),
        submitted: submission,
        effective: observation,
        last_effective: observation,
      };
    } else if (current !== null) {
      this.#permissionControl = { ...current, last_effective: observation } as PermissionControlExt;
    }
    if (submission.revision !== 0) {
      this.#options.onPermissionLifecycle?.({ version: "0", kind: "permission_applied", at: this.#now(), details: observation });
    }
    this.#emitState(this.#machine.state);
  }

  #permissionWithoutEvidence(active: Active, settlement: Settlement): void {
    const submission = active.submission;
    if (submission === null || active.evidence) return;
    const current = this.#permissionControl;
    if (current?.revision !== submission.revision ||
        !this.#sameCell(current.requested, submission.requested) ||
        (current.status !== "applying" && current.status !== "pending")) return;
    // Nothing reached agy: a failed start, or a prompt never written.
    if (active.delivery === "pending") {
      this.#permissionControl = {
        revision: submission.revision,
        requested: submission.requested,
        status: "failed",
        constraints: this.#constraints(active.policy.approval),
        submitted: submission,
        reason: "restart_failed",
        ...(this.#lastEffectivePermission === null ? {} : { last_effective: this.#lastEffectivePermission }),
      };
      this.#emitState(this.#machine.state);
      return;
    }
    this.#setUnknown(submission, settlement.kind === "rpc_error" ? "rpc_error" : active.acked ? "connection_closed" : "delivery_unconfirmed", active.policy.approval);
  }

  #setUnknown(submission: PermissionSubmission, reason: string, approval: NonNullable<PermissionConfiguration["approval"]>): void {
    this.#permissionControl = {
      revision: submission.revision,
      requested: submission.requested,
      status: "unknown",
      constraints: this.#constraints(approval),
      submitted: submission,
      reason,
      ...(this.#lastEffectivePermission === null ? {} : { last_effective: this.#lastEffectivePermission }),
    };
    this.#emitState(this.#machine.state);
  }

  #permissionCeiling(): SwitchCeiling | null {
    const { max_sandbox, max_approval, max_network_access } = this.#config;
    if (max_sandbox === undefined || max_approval === undefined || max_network_access === undefined) return null;
    return { sandbox: max_sandbox, approval: max_approval, network_access: max_network_access };
  }

  #currentCell(): Required<PermissionConfiguration> {
    return {
      sandbox: this.#config.sandbox ?? "workspace-write",
      network_access: this.#config.network_access ?? false,
      approval: this.#config.approval ?? "on-request",
    };
  }

  #constraints(approval: PermissionAxesExt["approval"]): PermissionControlExt["constraints"] {
    return { approval, enforcement: "advisory" };
  }

  #baselineControl(): PermissionControlExt {
    const cell = this.#currentCell();
    return { revision: 0, requested: cell, status: "pending", constraints: this.#constraints(cell.approval) };
  }

  /** In the trial, any cell but Dn: it would claim an isolation that agy
   *  cannot provide in the container (issue #1753). */
  #trialRefusal(cell: Required<PermissionConfiguration>): { reason: string; detail: string } | null {
    if (this.#options.standalone !== true || (cell.sandbox === "danger-full-access" &&
        cell.approval === "on-request" && cell.network_access)) return null;
    return {
      reason: "unsupported_permission_pair",
      detail: "the trial runs Antigravity only with danger-full-access, on-request and network on",
    };
  }

  #rejectSwitch(revision: number, cell: PermissionConfiguration, current: Required<PermissionConfiguration>, violation: { reason: string; detail: string }, source: string): void {
    const { reason } = violation;
    this.#permissionControl = {
      revision,
      requested: cell,
      status: "failed",
      constraints: this.#constraints(current.approval),
      reason,
      rolled_back_to: current,
      ...(this.#lastEffectivePermission === null ? {} : { last_effective: this.#lastEffectivePermission }),
    };
    this.#emitState(this.#machine.state);
    this.#options.onPermissionLifecycle?.({
      version: "0",
      kind: "permission_failed",
      at: this.#now(),
      details: { revision, requested: cell, reason, rolled_back_to: current },
    });
    this.#warn(`antigravity: ${source} rejected: ${violation.detail}`);
  }

  // --- model (design 4.8) --------------------------------------------------

  /** Applies the committed slug, then a pending switch as one switch with
   *  rollback (design 4.8). Attach resets the pair, so this runs at every
   *  start. It writes no host state: its step publishes the outcome. */
  async #modelOutcome(session: StartSession): Promise<ModelOutcome> {
    // The account default is the pair attach reports; nothing is sent for it.
    if (this.#pendingModel === "") return { kind: "commit", value: "", reported: reportedPair(session).model };
    const committed = this.#config.model ?? "";
    if (committed !== "") {
      const result = await switchModel(session, splitSlug(committed, session), reportedPair(session));
      if (result.kind !== "applied") {
        throw new StartFailure(`antigravity_model_not_applied:${committed}`, {
          cause: result.cause,
          restoreCause: result.kind === "failed" ? result.restoreCause : undefined,
        });
      }
    }
    // An account default staged while the committed slug was being applied
    // waits for the next start: this G no longer has the attach pair.
    const pending = this.#pendingModel;
    if (pending === null || pending === "") {
      return committed === "" ? { kind: "none", reported: reportedPair(session).model } : { kind: "none" };
    }
    if (pending === committed) return { kind: "commit", value: pending };
    const result = await switchModel(session, splitSlug(pending, session), reportedPair(session));
    if (result.kind === "applied") return { kind: "commit", value: pending };
    if (result.kind === "failed") {
      throw new StartFailure(result.detail, { cause: result.cause, restoreCause: result.restoreCause });
    }
    return {
      kind: "switch_error",
      requested: pending,
      reason: result.reason,
      ...(result.kind === "rolled_back" ? { rolledBackTo: committed } : {}),
    };
  }

  #publishModel(outcome: ModelOutcome): void {
    const committed = this.#config.model ?? "";
    const model = outcome.kind === "commit" ? outcome.value : committed;
    const source = model === "" ? "default" :
      model === committed ? (this.#config.model_source ?? "config") : "config";
    const firstVerification = this.#verifiedModel === null;
    this.#verifiedModel = { model: model || "default", model_source: source };
    const reported = outcome.kind !== "switch_error" ? outcome.reported : undefined;
    if (reported !== undefined && reported !== "") this.#reportedModel = reported;

    if (outcome.kind === "commit") {
      if (model !== committed) this.#context = undefined;
      this.#config.model = model;
      this.#config.model_source = source;
      if (this.#pendingModel === model) {
        this.#pendingModel = null;
        this.#switchError = null;
      }
    } else if (model === "") {
      this.#config.model_source = source;
    }

    const reportError = outcome.kind === "switch_error" &&
      this.#pendingModel === outcome.requested;
    if (reportError) {
      this.#pendingModel = null;
      this.#switchError = {
        kind: "model",
        requested: outcome.requested,
        reason: boundErrorDetail(outcome.reason),
        ...(outcome.rolledBackTo === undefined
          ? {} : { rolled_back_to: outcome.rolledBackTo }),
      };
    }
    if (firstVerification || outcome.kind === "commit" || reportError) {
      this.#emitState(this.#machine.state);
    }
  }

  // --- hook list (design 4.3 item 1) ---------------------------------------

  #hookList(active: Active, executable: string, customization: CustomizationDir): Promise<{ ok: true } | { ok: false; reason: string }> {
    const baseArgs = ["-p", "/hooks", "--add-dir", this.#options.cwd, "--add-dir", customization.path, "--output-format", "json"];
    const args = this.#config.antigravity_api_key_file !== undefined
      ? ["--settings", ANTIGRAVITY_API_KEY_PROBE_SETTINGS, ...baseArgs]
      : baseArgs;
    const probeEnv = this.#probeChildEnv();
    return new Promise((resolve) => {
      let settled = false;
      let child: GateProbe | null = null;
      const settle = (value: { ok: true } | { ok: false; reason: string }): void => {
        if (settled) return;
        settled = true;
        this.#clearTimer(timer);
        active.probe = null;
        resolve(value);
      };
      const terminate = (): void => {
        if (child !== null) this.#signalTarget(child, "pid", "SIGTERM");
      };
      const timer = this.#setTimer(() => {
        terminate();
        settle({ ok: false, reason: "timeout" });
      }, this.#probeTimeoutMs);
      active.probe = { stop: () => { terminate(); settle({ ok: false, reason: "stopped" }); } };
      try {
        child = this.#options.probeSpawn?.(executable, args, { cwd: this.#options.cwd, env: probeEnv })
          ?? (spawn(executable, args, { cwd: this.#options.cwd, env: probeEnv, stdio: ["ignore", "pipe", "pipe"] }) as unknown as GateProbe);
      } catch (error) {
        settle({ ok: false, reason: `spawn_failure:${boundErrorDetail(error instanceof Error ? error.message : String(error))}` });
        return;
      }
      let output = "";
      let stdoutEnded = false;
      let closeCode: number | null | undefined;
      const finish = (): void => {
        if (!stdoutEnded || closeCode === undefined) return;
        if (closeCode !== 0) {
          settle({ ok: false, reason: "nonzero_exit" });
          return;
        }
        let parsed: unknown;
        try { parsed = JSON.parse(output); } catch {
          settle({ ok: false, reason: "invalid_json" });
          return;
        }
        settle(checkHookList(parsed, { source: customization.hooksPath, command: customization.command }));
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { output += chunk; });
      child.stdout.once("end", () => { stdoutEnded = true; finish(); });
      child.stderr?.resume();
      child.once("error", (error) => settle({ ok: false, reason: `spawn_failure:${boundErrorDetail(error.message)}` }));
      child.once("close", (code) => { closeCode = code; finish(); });
    });
  }

  // --- catalog -------------------------------------------------------------

  async #refreshCatalog(): Promise<void> {
    let catalog: EngineModelInfo[] | null;
    try {
      catalog = await (this.#options.probeModels?.() ?? this.#defaultProbeModels());
    } catch {
      return;
    }
    if (catalog === null || this.#closed) return;
    this.#catalog = mergeExtraModels(catalog, this.#config.antigravity_extra_models);
    this.#emitState(this.#machine.state);
  }

  #defaultProbeModels(): Promise<EngineModelInfo[] | null> {
    if (!this.#agyExecutable.ok) return Promise.resolve(null);
    const executable = this.#agyExecutable.path;
    const args = this.#config.antigravity_api_key_file !== undefined
      ? ["--settings", ANTIGRAVITY_API_KEY_PROBE_SETTINGS, "models"]
      : ["models"];
    const probeEnv = this.#probeChildEnv();
    return new Promise((resolve) => {
      let output = "";
      let child: GateProbe;
      try {
        child = this.#options.modelsProbeSpawn?.(executable, args, { cwd: this.#options.cwd, env: probeEnv })
          ?? (spawn(executable, args, { cwd: this.#options.cwd, env: probeEnv, stdio: ["ignore", "pipe", "pipe"] }) as unknown as GateProbe);
      } catch {
        resolve(null);
        return;
      }
      const timer = this.#setTimer(() => {
        this.#signalTarget(child, "pid", "SIGTERM");
        resolve(null);
      }, this.#probeTimeoutMs);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { output += chunk; });
      child.stderr?.resume();
      child.once("error", () => { this.#clearTimer(timer); resolve(null); });
      child.once("close", (code) => {
        this.#clearTimer(timer);
        resolve(code === 0 ? parseAgyModelsOutput(output) : null);
      });
    });
  }

  // --- projection ----------------------------------------------------------

  #apply(event: Parameters<typeof stepState>[1], peerResult = false): void {
    const { next, emitted } = stepState(this.#machine, event);
    this.#machine = next;
    for (const state of emitted) {
      this.#emitState(state, peerResult && state === "waiting_input");
    }
  }

  #emitState(state: KaoiroState, peerResult = false): void {
    const once = this.#switchError !== null;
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

  #systemLog(text: string): void {
    this.#emitLog({ kind: "system", text });
  }

  #emitLog(entry: LogEntry): void {
    if (entry.kind === "tool_use" && entry.tool_use_id !== undefined) this.#toolNames.set(entry.tool_use_id, entry.tool_name);
    this.#options.onLog?.(makeLog(this.#config, this.#machine.state, this.#now(), logEntryToPayload(entry, this.#toolNames)));
  }

  #flushAssistant(active: Active): void {
    const text = active.assistantText;
    active.assistantText = "";
    if (text === "") return;
    active.resultText += text;
    this.#emitLog({ kind: "assistant", text });
  }

  #terminalError(error: string): void {
    this.#apply({ kind: "result", subtype: "error_during_execution" });
    this.#options.onLog?.(makeResult(this.#config, this.#now(), { is_error: true, error_subtype: "error_during_execution", error_detail: error }));
  }

  #statusExt(consumeOneShot = false): Record<string, unknown> {
    const resetSupported = this.#permissionSyncSupported &&
      this.#verifiedModel !== null && this.#lastEffectivePermission !== null;
    const ext = initialStatusExt(
      this.#config, this.#catalog, this.#permissionSyncSupported, resetSupported,
      this.#options.standalone === true,
    );
    if (this.#pendingModel !== null) ext.pending_model = this.#pendingModel;
    if (this.#switchError !== null) {
      ext.switch_error = this.#switchError;
      if (consumeOneShot) this.#switchError = null;
    }
    if (this.#pendingPermission !== null) ext.pending_permission = this.#pendingPermission;
    if (this.#permissionControl !== null &&
        (this.#receivedPermissionSync || this.#permissionControl.revision !== 0)) {
      ext.permission_control = this.#permissionControl;
    }
    const observed = this.#appliedObservation();
    if (this.#verifiedModel !== null || observed !== null) {
      ext.effective = {
        ...this.#verifiedModel,
        ...(observed === null ? {} : { network_access: observed.network_access }),
      };
    }
    if (this.#pendingQuestion !== null) ext.pending_question = this.#pendingQuestion;
    const rateLimits = this.#usage?.snapshot(this.#usageModel());
    if (rateLimits !== undefined) ext.rate_limits = rateLimits;
    if (this.#context !== undefined) ext.context = this.#context;
    ext.cwd = this.#options.cwd;
    return ext;
  }

  /** The model a usage read selects buckets for: the committed slug, else the
   *  base model `agy` reported for the account default, else none. */
  #usageModel(): string | undefined {
    const committed = this.#config.model ?? "";
    return committed !== "" ? committed : this.#reportedModel;
  }

  #clearPendingAfterStop(): void {
    if (this.#pendingPermission !== null) {
      this.#pendingPermission = null;
      this.#emitState(this.#machine.state);
    }
    if (this.#pendingQuestion !== null) this.setPendingQuestion(null);
  }

  #rejectInput(input: Input, reason: "closed" | "watchdog_fail_stopped"): void {
    this.#notifySendRejected({
      ...(input.turnToken === undefined ? {} : { turnToken: input.turnToken }),
      ...(input.conversationIds === undefined || input.conversationIds.length === 0 ? {} : { conversationIds: input.conversationIds }),
      reason,
    });
  }

  #notifySendRejected(info: Parameters<NonNullable<AntigravityHostOptions["onSendRejected"]>>[0]): void {
    try {
      this.#options.onSendRejected?.(info);
    } catch (error) {
      try {
        this.#warn(`antigravity: send rejection callback failed: token=${info.turnToken ?? "<tokenless>"} detail=${boundErrorDetail(String(error))}`);
      } catch {
        // A diagnostic callback cannot make a rejected input escape.
      }
    }
  }

  #warn(message: string): void {
    if (this.#options.warn !== undefined) {
      this.#options.warn(boundErrorDetail(message));
      return;
    }
    writeRedactedStderr(`${message}\n`);
  }

  #entryCommand(): { nodePath: string; nodeArgs: readonly string[]; entryPath: string } {
    if (this.#options.nodePath !== undefined && this.#options.nodeArgs !== undefined && this.#options.entryPath !== undefined) {
      return { nodePath: this.#options.nodePath, nodeArgs: this.#options.nodeArgs, entryPath: this.#options.entryPath };
    }
    const self = selfCommand();
    return {
      nodePath: this.#options.nodePath ?? self[0]!,
      nodeArgs: this.#options.nodeArgs ?? self.slice(1, -1),
      entryPath: this.#options.entryPath ?? self.at(-1)!,
    };
  }

  #safeChildEnv(): NodeJS.ProcessEnv {
    const environment = withAgentMarker(process.env);
    delete environment.CODEX_HOME;
    return environment;
  }

  #probeChildEnv(): NodeJS.ProcessEnv {
    const environment = this.#safeChildEnv();
    if (this.#config.antigravity_api_key_file !== undefined) {
      environment.GEMINI_API_KEY = ANTIGRAVITY_API_KEY_PROBE_DUMMY;
    }
    return environment;
  }

  #defaultSpawn(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): SpawnedAgy {
    // Its own process group, so a group signal reaches every command it runs.
    return spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: true }) as ChildProcessWithoutNullStreams;
  }
}

type Outcome =
  | { kind: "skipped" }
  | { kind: "stale" }
  | { kind: "interrupted" }
  | { kind: "permission_sync_timeout" }
  | { kind: "error"; detail: string; classify: InterAgentErrorClassifyInput; terminal?: boolean }
  | { kind: "result" };
