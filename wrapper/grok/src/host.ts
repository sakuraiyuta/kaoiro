import { RequestError } from "@agentclientprotocol/sdk";
import type { RecoveryReporter } from "@kaoiro/wrapper-core";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionSelection as Selection, PermissionSubmission, PermissionSyncMessage,
  PermissionGateExt, SwitchErrorExt, WrapperPermissionLifecycleMessage } from "@kaoiro/protocol";
import { createPermissionState, setPermissionSyncSupport, requestPermission,
  applyPermissionSyncState, capturePermission, beginPermissionExecution,
  permissionLaneFailed, permissionObservationApplied, permissionObservationFailed,
  withinCeiling, effectiveNetworkAccess, type PermissionState } from "./permission_state.js";
import type * as acp from "@agentclientprotocol/sdk";
import {
  clipText,
  computeResumeDrift,
  effectiveStatusEnvelopeFields,
  effectiveStatusWhoamiFields,
  initialMachineState,
  logEntryToPayload,
  makeInstructionRejected,
  makeLog,
  makeResult,
  makeTask,
  permissionSyncFailure,
  makeStateChange,
  stepState,
  writeRedactedStderr,
  type AdapterEvent,
  type EffectiveStatusSnapshot,
  type EngineAdapter,
  type Envelope,
  type MachineState,
  type ModelSource,
  type PendingPermissionExt,
  type PendingQuestionExt,
  type PermissionMode,
  type PermissionSelection,
  type ResolvedSnapshotExt,
  type ToolDescriptor,
  type WrapperConfig,
} from "@kaoiro/agent-common";
import { AcpSession } from "./acp/session.js";
import { connectAcp } from "./acp/connection.js";
import { withTrialApiKey } from "./grok/api_key.js";
import { GrokProcess } from "./grok/process.js";
import {
  backgroundedTask,
  cancellationKind,
  imageDroppedNotes,
  promptIdOf,
  queueRunning,
  selfStartedReason,
  taskKilled,
  turnCompletion,
  updateEvents,
  updatePromptId,
} from "./grok/events.js";
import { PromptOwnership } from "./grok/ownership.js";
import { isMeasuredBuild, ownToolAllowOnce } from "./grok/own_tools.js";
import { SubagentObserver } from "./grok/subagent_observer.js";
import {
  grokExtension,
  grokKillTask,
  grokPromptMeta,
  grokSessionMeta,
  type GrokWireMetadata,
} from "./grok/wire.js";
import {
  childEnvironment,
  inspectPolicy,
  sandboxProfile,
  type PermissionPolicyExt,
  type SandboxProfile,
} from "./grok/policy.js";
import { formatTurnWatchdogLine, PermissionSyncTimeoutError } from "@kaoiro/wrapper-core";
import { resolveTurnWatchdogSettings } from "./settings.js";
import { GrokLaunchError, NEEDS_SIGN_IN, needsSignIn, providerRefusal } from "./grok/errors.js";
import { GrokRateLimitReader, type GrokRateLimits } from "./grok/rate_limits.js";
import { stateChangeKey } from "./grok/state_key.js";
import {
  parseModelState,
  parseSelection,
  promptTokens,
  reportedSelection,
  type GrokModel,
} from "./grok/usage.js";
import { MCP_NOT_CONNECTED, ToolHost, type ToolHostStats } from "@kaoiro/agent-common/dist/toolhost.js";
import {
  attachmentDirPrefix,
  buildAttachmentParts,
  DefaultOfficeTextExtractor,
  isPdfPart,
  pdfLink,
  PROMPT_BYTE_LIMIT,
  removeAttachmentDir,
  sweepAttachmentDirs,
  type BuildResult,
  type OfficeTextExtractor,
  type PromptPart,
  type StagedRecord,
  type UploadIntake,
} from "./upload.js";

export interface GrokHostOptions {
  recovery?: RecoveryReporter;
  config: WrapperConfig;
  cwd: string;
  personaPrompt: string;
  send: (envelope: Envelope) => void;
  toolDescriptors?: ToolDescriptor[];
  decidePermission: (
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{
    allow: boolean;
    cause?: "operator" | "timeout" | "aborted" | "closed";
  }>;
  executable?: string;
  env?: NodeJS.ProcessEnv;
  /** How long to wait, after the session exists, for Grok to list the kaoiro
   *  tools. Startup fails with the reason when it does not. */
  mcpReadyTimeoutMs?: number;
  /** The stored session the first lane attaches to with `session/resume`. */
  resumeSessionId?: string;
  /** The snapshot the runner relayed with a resume, for `resume_drift`. */
  resumeSnapshot?: ResolvedSnapshotExt;
  platform?: NodeJS.Platform;
  permissionSyncSupported?: boolean;
  waitForPermissionSync?: () => Promise<void>;
  permissionGateTimeoutMs?: number;
  /** How long one `session/set_config_option` may take before the host
   *  fails; the request normally answers in milliseconds. */
  switchTimeoutMs?: number;
  onPermissionLifecycle?: (event: WrapperPermissionLifecycleMessage) => void;
  /** The CLI's upload intake. `interrupt` and `close` drop what it holds
   *  before anything else (ADR-0025 F11). */
  intake?: UploadIntake;
  officeExtractor?: OfficeTextExtractor;
  /** Where a running turn's PDFs are written; the OS temp directory unless
   *  a test points it elsewhere. */
  attachmentRoot?: string;
  /** A synchronization seam for lifecycle tests; production has no observer. */
  onLaneStep?: (step: LaneStep, pid?: number) => Promise<void> | void;
  onSessionId?: (id: string) => void;
  onMetadata?: (metadata: GrokWireMetadata) => void;
  /** Runs synchronously when a queued turn is taken for its prompt. A
   *  value replaces the turn's text and conversations; `null` skips the
   *  prompt and resolves the turn's `send()`; `undefined` (a turn unknown to
   *  the caller) runs it unchanged. */
  prepareInput?: (turnToken: string) =>
    { text: string; conversationIds: readonly string[] } | null | undefined;
  onTurnStart?: (turn: { turnToken: string }) => void;
  onTurnEnd?: (turn: {
    turnToken: string;
    conversationIds: string[];
    error?: { detail?: string; reason?: string };
    /** Present for a turn that was sent to Grok. `authoritative` only when
     *  Grok answered the prompt with a stop reason other than `cancelled`. */
    settled?: { authoritative: boolean; why?: string };
  }) => void;
}
/** Grok connects to the MCP server within about a second of session/new
 *  (measured at most 1.1 s); this is far past that and inside the 30 s startup
 *  deadline, so a missing connection reports its own reason first. */
const MCP_READY_TIMEOUT_MS = 15_000;
// Metadata held per loading generation until promotion; a memory bound, well
// above the few dozen lines a start-up sends.
const LOADING_METADATA_LIMIT = 256;
const SWITCH_TIMEOUT_MS = 15_000;
// session/load replays the history as session/update and Grok's own records,
// past hook executions included, as _x.ai/session/update.
const LOAD_REPLAY_METHODS = new Set(["session/update", "_x.ai/session/update"]);
type LaneStep = "stopping" | "inspect" | "spawn" | "initialize" | "load" | "readiness" | "promotion";
interface Generation {
  role: "current" | "loading" | "retired";
  process: GrokProcess;
  session: AcpSession;
  toolHost: ToolHost;
  profile: SandboxProfile;
  policy: PermissionPolicyExt;
  /** Grok's names for the tools of `toolHost`; empty unless this process is
   *  a build whose requests for them can be recognized. */
  ownTools: ReadonlySet<string>;
  failure?: Error;
  failed: Promise<never>;
  fail: (error: Error) => void;
  held: GrokWireMetadata[];
  heldDropped: number;
  models: GrokModel[];
  rateLimitsReader: GrokRateLimitReader;
  subagents: SubagentObserver;
  /** Requests whose refusal line was written where they arrived. */
  refusalsLogged: Set<unknown>;
}
class SwitchTimeout extends Error {
  constructor() { super("grok configuration request timed out"); }
}
class LaneFailure extends Error {
  constructor(readonly step: PermissionGateExt["step"] | "stopping") { super("grok restart failed"); }
}
type Axis = "model" | "effort";
/** A model or effort value waiting to be applied, with the source it will
 *  carry once Grok confirms it. `operator` marks a live switch, as opposed to
 *  the start selection (a launch pick or a resumed pair). */
interface AxisRequest {
  value: string;
  source: ModelSource;
  operator: boolean;
}
type AxisRecord = Partial<Record<Axis, AxisRequest>>;
interface Turn {
  text: string;
  token: string;
  conversations: string[];
  questionOpened?: boolean;
  /** The attachment blocks after the text block, PDFs still in memory. */
  parts?: PromptPart[];
  record?: StagedRecord;
  resolve: () => void;
  reject: (error: Error) => void;
}

export class GrokHost implements EngineAdapter {
  #machine: MachineState = initialMachineState();
  #current: Generation | undefined;
  #loading: Generation | undefined;
  #sessionId: string | undefined;
  #lane: Promise<void> = Promise.resolve();
  #draining = false;
  #wake: (() => void) | undefined;
  #permissions: PermissionState;
  readonly #ceiling: Selection;
  readonly #platform: NodeJS.Platform;
  #queue: Turn[] = [];
  #active: Turn | undefined;
  #operatorDenied = false;
  #signal: AbortController | undefined;
  #started = false;
  #closing = false;
  #revision = 0;
  #failure: Error | undefined;
  #completion: { sessionId: string; promptId: string } | undefined;
  readonly #ownership = new PromptOwnership();
  // The prompt Grok started on its own whose open log was sent, and its
  // assistant text not yet logged.
  #foreign: string | undefined;
  #foreignText = "";
  // An interrupt that arrived while the own prompt waited behind a
  // self-started one: cancel again once the own prompt runs.
  #cancelOnStart = false;
  // Tasks the own prompt moved to the background, and whether the operator
  // interrupted it; a cancelled turn asks Grok to kill only these.
  #tasks: { taskId: string; toolCallId: string }[] = [];
  #interruptRequested = false;
  readonly #lifetime = new AbortController();
  #starting = false;
  #pendingPermission: PendingPermissionExt | null = null;
  #pendingQuestion: PendingQuestionExt | null = null;
  /** Set while an ACP request opens its wait: the log is already cut. */
  #openingAcpWait = false;
  #text = "";
  #assistantText = "";
  #publishedState: string | undefined;
  // Model and effort as Grok holds them, read from its configOptions.
  #catalog: GrokModel[] = [];
  #selection: { model: string; effort: string | undefined } | undefined;
  #switchable = false;
  #modelSource: ModelSource = "default";
  #effortSource: ModelSource = "default";
  #pending: AxisRecord = {};
  #inflight: AxisRecord = {};
  // Axes an operator switch has set; resume_drift leaves them out.
  readonly #operatorSwitched = new Set<Axis>();
  // Start-selection axes that could not be applied (the restore hold, issue
  // #644). `effective` keeps the requested pair so the next start retries
  // it; the displayed fields show what Grok actually runs.
  #held: AxisRecord = {};
  #switchErrorOnce: SwitchErrorExt | undefined;
  #effortResetOnce = false;
  // The model-call prompt size of the running turn, and the last published
  // reading. A reading shows only while its generation is the current one.
  #turnTokens: number | undefined;
  #contextGeneration = 0;
  #context: { generation: number; used: number; max: number } | undefined;
  #rateLimits: GrokRateLimits | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #abortTimer: ReturnType<typeof setTimeout> | undefined;
  // The running turn's PDF directory.
  #attachmentDir: string | undefined;
  readonly #officeExtractor: OfficeTextExtractor;
  #resolveClosed!: () => void;
  readonly closed = new Promise<void>((resolve) => {
    this.#resolveClosed = resolve;
  });
  readonly #options: GrokHostOptions;
  readonly #settings;

  constructor(options: GrokHostOptions) {
    this.#options = options;
    this.#officeExtractor = options.officeExtractor ?? new DefaultOfficeTextExtractor();
    this.#platform = options.platform ?? process.platform;
    const sandbox = options.config.sandbox ?? "workspace-write";
    this.#ceiling = { revision: 0, requested: { sandbox,
      network_access: options.config.network_access ?? sandbox !== "read-only" } };
    this.#permissions = createPermissionState(this.#ceiling,
      this.#platform === "linux" && options.permissionSyncSupported === true);
    // The start selection is pending from the first status on, so no status
    // can publish the session's previous model as if it were the choice.
    // The source order is Codex's: a relayed source wins, else `config`.
    // `default` is no request, except when a snapshot relays it as an
    // operator's pick: that is Grok's Auto, which has this id.
    const { model, model_source, effort, effort_source } = options.config;
    if (model !== undefined && (model !== "default" || model_source === "config"))
      this.#pending.model = { value: model, source: model_source ?? "config", operator: false };
    if (effort !== undefined)
      this.#pending.effort = { value: effort, source: effort_source ?? "config", operator: false };
    const resolved = resolveTurnWatchdogSettings(
      writeRedactedStderr,
      options.config,
    );
    this.#settings = resolved.settings;
    writeRedactedStderr(formatTurnWatchdogLine(
      "grok", process.pid, resolved, options.config.permission_timeout_ms,
    ));
  }

  get state() {
    return this.#machine.state;
  }
  get processId() {
    return this.#current?.process.child.pid;
  }
  /** For tests: what the tool server has seen. It never holds the token. */
  toolHostStats(): ToolHostStats | undefined {
    return this.#current?.toolHost.stats();
  }
  activeInterAgentTurnToken() {
    return this.#active?.token ?? null;
  }
  statusExtSnapshot(): Record<string, unknown> {
    const { status, permission } = this.#effectiveStatus();
    const switching = this.#platform === "linux" && this.#permissions.syncSupported;
    const pair = this.#ceiling.requested;
    const envelope = this.#showHeldEffort(effectiveStatusEnvelopeFields(status));
    // An empty `effective` would clear the stored effort (the server replaces
    // effort as a pair), so it rides only with something to persist.
    if (Object.keys(status.resolved).length === 0) delete envelope.effective;
    const snapshot = this.#options.resumeSnapshot;
    return {
      ...envelope,
      ...this.#selectionFields(),
      cwd: this.#options.cwd,
      ...(snapshot ? { resume_snapshot: snapshot, resume_drift: this.#resumeDrift(snapshot, status.resolved) } : {}),
      ...(permission ? { permission } : {}),
      ...(this.#current ? { permission_policy: this.#current.policy } : {}),
      ...(this.#current && this.#rateLimits ? { rate_limits: this.#rateLimits } : {}),
      ...(this.#permissions.latest ? { permission_control: this.#permissions.latest } : {}),
      ...(this.#permissions.gate ? { permission_gate: this.#permissions.gate } : {}),
      session_capabilities: {
        supports_model_switch: this.#switchable,
        supports_effort_switch: this.#switchable && this.#selection?.effort !== undefined,
        supports_permission_switch: switching,
        supports_permission_mode_switch: false,
        supports_attachments: true,
        supports_user_input_dialog: true,
        supports_session_reset: true,
        session_reset_modes: ["new", "clear"],
        supports_context_usage: this.#switchable,
        permission_switch_axes: switching ? { sandbox: { max: pair.sandbox }, network_access: { max: pair.network_access } } : {},
      },
      delivery_modes: { early: "none", yield: "none" },
      ...(this.#pendingPermission
        ? { pending_permission: this.#pendingPermission }
        : {}),
      ...(this.#pendingQuestion
        ? { pending_question: this.#pendingQuestion }
        : {}),
    };
  }
  /** The values this run enforces, for state_change.ext and whoami alike.
   *  Model and effort are known once Grok's configOptions are adopted;
   *  sandbox and network only when the permission is known. */
  #effectiveStatus(): { status: EffectiveStatusSnapshot; permission: EffectiveStatusSnapshot["permission"] } {
    const profile = this.#current?.profile;
    const observed = this.#permissions.current?.observation;
    // issue #620: the launch profile is not projected over an unknown
    // execution. Two roles are checked and kept apart: `latest` is the newest
    // operator control, and `current` is the captured execution. A refused
    // successor makes `latest` failed while the captured execution stays
    // unknown, so both must be clear before the profile is projected.
    const projectProfile = (!this.#permissions.latest || !this.#permissions.lastEffective)
      && this.#permissions.latest?.status !== "unknown"
      && this.#permissions.current?.status !== "unknown";
    const projectedSandbox: NonNullable<ResolvedSnapshotExt["sandbox"]> = profile === "off" ? "danger-full-access"
      : profile === "workspace" ? "workspace-write" : "read-only";
    const permission = observed?.permission ?? (projectProfile && profile ? {
      sandbox: projectedSandbox, approval: "on-request",
      ...(profile === "off" ? {} : { enforcement: "os" }),
    } : undefined);
    const effective = observed ? { sandbox: observed.permission.sandbox, network_access: observed.network_access }
      : projectProfile && profile ? { sandbox: projectedSandbox, network_access: profile !== "read-only" } : undefined;
    const selection = this.#switchable ? this.#selection : undefined;
    const { model: heldModel, effort: heldEffort } = this.#held;
    const resolved: ResolvedSnapshotExt = {
      ...(selection ? { model: selection.model, model_source: this.#modelSource } : {}),
      ...(selection?.effort === undefined ? {} : { effort: selection.effort, effort_source: this.#effortSource }),
      ...(heldModel ? { model: heldModel.value, model_source: heldModel.source } : {}),
      ...(heldEffort ? { effort: heldEffort.value, effort_source: heldEffort.source } : {}),
      ...(effective ?? {}),
    };
    // A held model shows what Grok runs, as the `fallback` source (the
    // displayed_model contract of issue #363); without a selection that is
    // the account default.
    const displayed = heldModel ? { displayed_model: selection?.model ?? "default" } : {};
    return { status: { engine: "grok", resolved, ...(permission ? { permission } : {}), ...displayed }, permission };
  }
  // The shared projection copies the effort from `resolved`; a held effort
  // shows Grok's actual one instead, or none when Grok reports no selection.
  #showHeldEffort<T extends Record<string, unknown>>(fields: T): T {
    if (!this.#held.effort) return fields;
    const selection = this.#switchable ? this.#selection : undefined;
    const shown: Record<string, unknown> = { ...fields };
    delete shown.effort;
    delete shown.effort_source;
    return (selection?.effort === undefined ? shown : { ...shown, effort: selection.effort, effort_source: "default" }) as T;
  }
  // A field an operator switched on purpose is not drift; neither is a
  // permission after an operator control, nor a value not read yet.
  #resumeDrift(snapshot: ResolvedSnapshotExt, resolved: ResolvedSnapshotExt) {
    return computeResumeDrift(snapshot, resolved).filter((entry) => {
      if (entry.field === "sandbox" || entry.field === "network_access")
        return !this.#permissions.latest && entry.now !== undefined;
      const axis = entry.field.startsWith("effort") ? "effort" : entry.field.startsWith("model") ? "model" : undefined;
      if (!axis) return true;
      // The effort came with the model the operator picked.
      if (axis === "effort" && entry.prev === undefined && this.#operatorSwitched.has("model")) return false;
      if (this.#operatorSwitched.has(axis) || this.#pending[axis] || this.#inflight[axis]) return false;
      return entry.now !== undefined;
    });
  }
  statusSnapshot() {
    const ext = this.statusExtSnapshot();
    const whoami = this.#showHeldEffort({ ...effectiveStatusWhoamiFields(this.#effectiveStatus().status) });
    return {
      ...whoami,
      ...(whoami.model === undefined ? { model: ext.model, model_source: ext.model_source } : {}),
      ...(ext.context ? { context: ext.context } : {}),
      ...(ext.rate_limits ? { rate_limits: ext.rate_limits } : {}),
    };
  }
  // Until a configOptions reading passes the checks of #adoptGeneration the
  // catalog stays the account default, so the switch capabilities stay off.
  // A value waiting to apply, or being applied, shows as pending throughout:
  // the server keeps no snapshot while it does.
  #selectionFields(): Record<string, unknown> {
    const selection = this.#switchable ? this.#selection : undefined;
    const pendingModel = (this.#pending.model ?? this.#inflight.model)?.value;
    const pendingEffort = (this.#pending.effort ?? this.#inflight.effort)?.value;
    const pending = {
      ...(pendingModel === undefined ? {} : { pending_model: pendingModel }),
      ...(pendingEffort === undefined ? {} : { pending_effort: pendingEffort }),
    };
    if (!selection) {
      return {
        models: [{ value: "default", display_name: "Account default" }],
        // A held model is already displayed as the fallback.
        ...(this.#held.model ? {} : { model: "default", model_source: "default" }),
        ...pending,
        ...(this.#switchErrorOnce ? { switch_error: this.#switchErrorOnce } : {}),
      };
    }
    const context = this.#context;
    return {
      models: this.#catalog.map(({ window: _window, effort_levels, ...info }) => ({
        ...info,
        ...(effort_levels.length > 0 ? { effort_levels } : {}),
      })),
      ...pending,
      ...(this.#effortResetOnce ? { effort_reset: true } : {}),
      ...(this.#switchErrorOnce ? { switch_error: this.#switchErrorOnce } : {}),
      ...(context && context.generation === this.#contextGeneration ? {
        context: {
          used_tokens: context.used,
          max_tokens: context.max,
          used_percentage: (100 * context.used) / context.max,
        },
      } : {}),
    };
  }
  #state(state: MachineState["state"], peerResult = false) {
    this.#machine = { ...this.#machine, state };
    // A switch error or an effort reset is reported once. Each is published
    // even when it repeats the last envelope.
    const once = this.#switchErrorOnce !== undefined || this.#effortResetOnce;
    const envelope = makeStateChange(
      this.#options.config,
      state,
      new Date().toISOString(),
      {},
      {
        ...this.statusExtSnapshot(),
        ...(peerResult ? { turn_origin: "peer" } : {}),
      },
    );
    this.#switchErrorOnce = undefined;
    this.#effortResetOnce = false;
    const key = stateChangeKey(envelope);
    if (key === this.#publishedState && !once) return;
    this.#publishedState = key;
    this.#options.send(envelope);
  }
  #event(event: AdapterEvent, peerResult = false) {
    if (event.kind === "assistant" && this.#machine.pendingToolUses.size > 0) {
      event = {
        ...event,
        blocks: [...event.blocks, "tool_use"],
        toolUseIds: [
          ...new Set([
            ...this.#machine.pendingToolUses,
            ...(event.toolUseIds ?? []),
          ]),
        ],
      };
    }
    const { next, emitted } = stepState(this.#machine, event);
    this.#machine = next;
    for (const state of emitted) {
      this.#state(
        this.#pendingPermission
          ? "waiting_permission"
          : this.#pendingQuestion
            ? "waiting_question"
            : state,
        peerResult && state === "waiting_input" &&
          this.#pendingPermission === null && this.#pendingQuestion === null,
      );
    }
  }

  async run(prompt?: string): Promise<void> {
    if (this.#started || this.#starting || this.#closing) {
      throw new Error("grok host already started");
    }
    const config = this.#options.config;
    if (config.permission_mode)
      throw new Error("grok permission mode is unsupported");
    sweepAttachmentDirs(this.#attachmentRoot(), config.agent_id, writeRedactedStderr);
    try {
      this.#starting = true;
      sandboxProfile(config, this.#options.cwd, this.#options.env ?? process.env, this.#platform);
      await this.#inLane(() => this.#replace(this.#ceiling));
      // Shutdown needs the lane to retire the reader while we wait.
      const generation = this.#current;
      if (generation) await this.#refreshRateLimits(generation);
      if (!this.#closing) {
        if (!generation || generation !== this.#current)
          throw new Error("grok generation lost during startup");
        this.#state("waiting_input");
        // Input may already be queued. The launch prompt owns the first turn.
        if (prompt !== undefined)
          void this.#sendText(prompt, randomUUID(), [], true).catch(() => {});
        this.#started = true;
        void this.#drain();
      }
      this.#starting = false;
      await this.closed;
      if (this.#failure) throw this.#failure;
    } catch (error) {
      this.#starting = false;
      const stopping = this.#closing && !this.#failure;
      if (!stopping) this.#state("error");
      if (error instanceof GrokLaunchError) {
        this.#options.send(makeLog(config, this.state, new Date().toISOString(),
          { kind: "system", text: error.message }));
      }
      this.close();
      await this.closed;
      if (!stopping) throw error;
    }
  }

  #inLane(action: () => Promise<void>): Promise<void> {
    const result = this.#lane.then(action);
    this.#lane = result.catch(() => {});
    return result;
  }
  async #retire(generation: Generation | undefined) {
    if (!generation) return;
    generation.role = "retired";
    generation.rateLimitsReader.retire();
    generation.held = [];
    generation.heldDropped = 0;
    if (this.#current === generation) {
      this.#current = undefined;
      this.#rateLimits = undefined;
    }
    if (this.#loading === generation) this.#loading = undefined;
    generation.session.connection.close();
    generation.toolHost.close();
    await generation.process.close();
  }
  #generationFailed(generation: Generation, error: Error) {
    if (generation.role === "retired") return;
    if (generation.role === "loading") {
      generation.failure ??= error;
      generation.fail(error);
      return;
    }
    if (!this.#closing) {
      this.#failure = error;
      this.close();
    }
  }
  async #replace(selection: Selection) {
    let step: LaneStep = "stopping";
    let generation: Generation | undefined;
    let toolHost: ToolHost | undefined;
    let expired = false;
    const abort = new AbortController();
    const signal = AbortSignal.any([this.#lifetime.signal, abort.signal]);
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error("grok lane aborted"));
      else signal.addEventListener("abort", () => reject(new Error("grok lane aborted")), { once: true });
    });
    void aborted.catch(() => {});
    const check = () => {
      if (this.#closing || signal.aborted) throw new Error("grok lane aborted");
    };
    const wait = async <T>(promise: Promise<T>): Promise<T> => {
      const value = await Promise.race([promise, aborted, ...(generation ? [generation.failed] : [])]);
      check();
      return value;
    };
    const at = async (value: LaneStep) => {
      step = value;
      check();
      if (this.#options.onLaneStep) {
        const observed = Promise.resolve(this.#options.onLaneStep(value, generation?.process.child.pid));
        if (value === "promotion") await Promise.race([observed, aborted]);
        else await wait(observed);
      }
      check();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await at("stopping");
      await this.#retire(this.#current);
      check();
      timer = setTimeout(() => { expired = true; abort.abort(); }, 30_000);
      await at("inspect");
      const profile = sandboxProfile(selection.requested, this.#options.cwd,
        this.#options.env ?? process.env, this.#platform);
      const env = childEnvironment(this.#options.env ?? process.env, profile);
      const executable = this.#options.executable ?? "grok";
      const policy = await wait(inspectPolicy(executable, this.#options.cwd, env, profile, signal));
      // Always collect the listener even if close won while listen was pending.
      toolHost = await ToolHost.listen(this.#options.toolDescriptors ?? [],
        // A question outside a turn can still be answered.
        { turnSignal: (name) => this.#signal?.signal ??
          (name === "ask_user_question" ? undefined : null) });
      check();
      await at("spawn");
      const childProcess = new GrokProcess(executable, this.#options.cwd, withTrialApiKey(env));
      let fail!: (error: Error) => void;
      const failed = new Promise<never>((_, reject) => { fail = reject; });
      void failed.catch(() => {});
      const connection = connectAcp<GrokWireMetadata>(childProcess.child, {
        update: (notification) => { if (generation?.role === "current") this.#update(notification); },
        permission: (request, requestSignal, id) => generation?.role === "current"
          ? this.#permission(request, requestSignal, generation.refusalsLogged.delete(id))
          : Promise.resolve({ outcome: { outcome: "cancelled" as const } }),
        metadata: (metadata) => {
          if (generation?.role === "current") this.#options.onMetadata?.(metadata);
          else if (generation?.role === "loading") this.#hold(generation, metadata);
        },
      }, grokExtension(
        (notification) => { if (generation?.role === "current") this.#vendor(notification, generation); },
        (params) => { if (generation?.role === "current") this.#queueChanged(params); },
        (params) => { if (generation?.role === "current") this.#taskBackgrounded(params); },
        (params, id) => {
          if (generation?.role === "current" && this.#cutAtRequest(params)) generation.refusalsLogged.add(id);
        },
      ));
      generation = { role: "loading", process: childProcess, session: new AcpSession(connection), toolHost,
        profile, policy, ownTools: new Set(), failed, fail, held: [], heldDropped: 0, models: [],
        subagents: new SubagentObserver(), refusalsLogged: new Set(),
        rateLimitsReader: new GrokRateLimitReader({
          request: (cancellationSignal) => connection.agent.request(
            "_x.ai/billing", {}, { cancellationSignal },
          ),
          diagnostic: (line) => writeRedactedStderr(`${line}\n`),
        }) };
      this.#loading = generation;
      const owned = generation;
      void connection.closed.then(() => this.#generationFailed(owned, new Error("grok ACP connection closed unexpectedly")));
      void childProcess.exited.then(() => this.#generationFailed(owned, new Error("grok child exited unexpectedly")),
        (error: Error) => this.#generationFailed(owned, error));
      await at("initialize");
      const initialized = await wait(generation.session.initialize());
      if (initialized.agentCapabilities?.mcpCapabilities?.http !== true)
        throw new GrokLaunchError("grok does not support HTTP MCP servers");
      generation.models = parseModelState(initialized._meta);
      if (isMeasuredBuild(policy.grok_version, initialized._meta?.agentVersion))
        generation.ownTools = new Set((this.#options.toolDescriptors ?? []).map((d) => `kaoiro__${d.name}`));
      await at("load");
      const resumeId = this.#options.resumeSessionId;
      if (this.#sessionId) {
        if (initialized.agentCapabilities?.loadSession !== true) throw new Error("grok session load unsupported");
        await wait(generation.session.load(this.#sessionId, this.#options.cwd, [toolHost.mcpServer()]));
        if (this.#options.recovery?.confirm(this.#sessionId) === false) throw this.#options.recovery.failure;
      } else if (resumeId !== undefined) {
        if (initialized.agentCapabilities?.sessionCapabilities?.resume == null)
          throw new GrokLaunchError("grok does not support session resume");
        try {
          await wait(generation.session.resume(resumeId, this.#options.cwd, [toolHost.mcpServer()]));
          if (this.#options.recovery?.confirm(resumeId) === false) throw this.#options.recovery.failure;
        } catch (error) {
          check();
          if (!generation.failure && error instanceof RequestError && error.code === -32603) this.#options.recovery?.refuseLaunch();
          // Grok answers -32603 for an unknown id and for a session bound to
          // another cwd; neither carries detail worth relaying.
          throw generation.failure || needsSignIn(error) ? error
            : new GrokLaunchError("grok could not resume the session");
        }
      } else {
        await wait(generation.session.newSession(this.#options.cwd, [toolHost.mcpServer()],
          grokSessionMeta(this.#options.personaPrompt)));
        if (generation.session.sessionId !== undefined && this.#options.recovery?.observe(generation.session.sessionId) === false) throw this.#options.recovery.failure;
      }
      await at("readiness");
      await wait(toolHost.listed(this.#options.mcpReadyTimeoutMs ?? MCP_READY_TIMEOUT_MS)
        .catch(() => { throw new GrokLaunchError(MCP_NOT_CONNECTED); }));
      await at("promotion");
      check();
      if (generation.failure) throw new LaneFailure("loading_exit");
      generation.role = "current";
      this.#current = generation;
      this.#loading = undefined;
      this.#sessionId = generation.session.sessionId;
      this.#completion = undefined;
      this.#ownership.setRunning(undefined);
      this.#closeForeign();
      this.#adoptGeneration(generation);
      this.#flushHeld(generation);
      this.#options.onSessionId?.(this.#sessionId!);
    } catch (error) {
      if (!this.#sessionId) throw needsSignIn(error) ? new GrokLaunchError(NEEDS_SIGN_IN) : error;
      throw error instanceof LaneFailure ? error : new LaneFailure(expired ? "deadline" :
        (step as LaneStep) === "promotion" ? "loading_exit" : step as Exclude<LaneStep, "promotion">);
    } finally {
      clearTimeout(timer);
      if (generation && generation.role !== "current") await this.#retire(generation);
      else if (!generation) toolHost?.close();
    }
  }

  async #refreshRateLimits(generation: Generation) {
    if (this.#closing || generation.role !== "current" || this.#current !== generation) return;
    const reading = await generation.rateLimitsReader.read();
    if (this.#closing || generation.role !== "current" || this.#current !== generation) return;
    if (reading.kind === "reading") {
      const previous = this.#rateLimits?.seven_day;
      this.#rateLimits = reading.value;
      if (this.#started &&
          (previous?.utilization !== reading.value.seven_day.utilization ||
           previous?.resets_at !== reading.value.seven_day.resets_at))
        this.#state(this.state);
    } else if ((reading.kind === "invalid_shape" || reading.kind === "unsupported") && this.#rateLimits) {
      this.#rateLimits = undefined;
      this.#state(this.state);
    }
  }

  /** Resolves when the turn settles. An instruction with a staged record can
   *  also end without a turn: dropped by an interrupt or close, or refused
   *  while it is built; both resolve. Bare upload ids (the EngineAdapter
   *  shape) are refused: uploads reach a turn only through the intake. */
  send(
    text: string,
    attachments?: StagedRecord | readonly string[],
    conversations: string[] = [],
    token: string = randomUUID(),
  ): Promise<void> {
    if (Array.isArray(attachments) && attachments.length > 0)
      return Promise.reject(new Error("grok attachments must be staged by the upload intake"));
    const record = Array.isArray(attachments) ? undefined : attachments as StagedRecord | undefined;
    if (record) return this.#sendStaged(text, record, conversations, token);
    return this.#sendText(text, token, conversations, false);
  }
  #sendText(text: string, token: string, conversations: string[], initial: boolean) {
    if (this.#closing) return Promise.reject(new Error("grok host is closed"));
    const size = this.#promptBytes(text, []);
    if (size > PROMPT_BYTE_LIMIT) {
      this.#options.send(makeInstructionRejected(this.#options.config, this.state,
        new Date().toISOString(),
        { reason: "total_request_over", detail: `bytes=${size} limit=${PROMPT_BYTE_LIMIT}` }));
      return Promise.reject(new Error("grok instruction is over the size limit"));
    }
    return this.#enqueue({ text, token, conversations }, initial);
  }
  async #sendStaged(text: string, record: StagedRecord, conversations: string[], token: string) {
    let built: BuildResult;
    try {
      built = await buildAttachmentParts(record.uploads, this.#officeExtractor);
    } catch {
      built = { ok: false, reason: "sdk_error", detail: "attachment rendering failed" };
    }
    // G1: an instruction dropped while it waited or was built is never queued.
    if (record.dropped) return;
    if (!built.ok) {
      record.refuse(built.reason, built.detail);
      return;
    }
    const size = this.#promptBytes(text, built.parts);
    if (size > PROMPT_BYTE_LIMIT) {
      record.refuse("total_request_over", `bytes=${size} limit=${PROMPT_BYTE_LIMIT}`);
      return;
    }
    return this.#enqueue({ text, token, conversations, parts: built.parts, record });
  }
  #enqueue(fields: Omit<Turn, "resolve" | "reject">, initial = false): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      const turn: Turn = { ...fields, resolve, reject };
      if (initial) this.#queue.unshift(turn);
      else this.#queue.push(turn);
      // Only #drain removes the turn from the queue; a drop settles it here.
      if (turn.record) turn.record.onDrop = () => {
        resolve();
        this.#options.onTurnEnd?.({ turnToken: turn.token, conversationIds: turn.conversations,
          error: { detail: "grok instruction interrupted" } });
      };
    });
    if (this.#started) void this.#drain();
    return promise;
  }
  // A PDF counts as its link. Its directory does not exist yet, so a name of
  // the same length stands in for the six characters mkdtemp adds.
  #promptBytes(text: string, parts: readonly PromptPart[]): number {
    const dir = join(this.#attachmentRoot(),
      `${attachmentDirPrefix(this.#options.config.agent_id)}XXXXXX`);
    const blocks = [{ type: "text", text },
      ...parts.map((part) => isPdfPart(part) ? pdfLink(join(dir, part.file), part.name) : part)];
    return Buffer.byteLength(JSON.stringify(blocks));
  }
  #attachmentRoot() {
    return this.#options.attachmentRoot ?? tmpdir();
  }
  // Synchronous, so nothing runs between creating the directory and sending
  // the prompt; the event loop waits for the writes.
  #promptBlocks(text: string, parts: readonly PromptPart[]): acp.ContentBlock[] {
    const blocks: acp.ContentBlock[] = [{ type: "text", text }];
    let dir: string | undefined;
    for (const part of parts) {
      if (!isPdfPart(part)) {
        blocks.push(part);
        continue;
      }
      dir ??= this.#attachmentDir = mkdtempSync(join(this.#attachmentRoot(),
        attachmentDirPrefix(this.#options.config.agent_id)));
      const path = join(dir, part.file);
      writeFileSync(path, part.bytes, { mode: 0o600 });
      blocks.push(pdfLink(path, part.name));
    }
    if (dir) this.#progress();
    return blocks;
  }
  #removeAttachments() {
    const dir = this.#attachmentDir;
    this.#attachmentDir = undefined;
    if (dir) removeAttachmentDir(dir, writeRedactedStderr);
  }
  // G3: a queued turn that will not run is reported and settled once. A
  // dropped record's instruction was reported as interrupted when dropped.
  #reportsUnrun(turn: Turn): boolean {
    if (turn.record?.dropped) return false;
    turn.record?.finish();
    return true;
  }

  async #awaitDispatch(): Promise<boolean> {
    let deadline: number | undefined;
    while (!this.#closing) {
      if (this.#permissions.gate) {
        deadline ??= Date.now() + (this.#options.permissionGateTimeoutMs ?? 30_000);
        this.#state("waiting_permission");
      }
      if (deadline !== undefined && Date.now() >= deadline) return false;
      let wake!: () => void;
      const awakened = new Promise<false>((resolve) => { wake = () => resolve(false); });
      this.#wake = wake;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (deadline !== undefined) timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
      try {
        const ready = await Promise.race([
          (this.#options.waitForPermissionSync?.() ?? Promise.resolve()).then(() => true), awakened,
        ]);
        if (this.#closing) return false;
        if (!ready) continue;
        if (!this.#permissions.gate && this.#permissions.next) return true;
        if (deadline === undefined) {
          deadline = Date.now() + (this.#options.permissionGateTimeoutMs ?? 30_000);
          this.#state("waiting_permission");
          timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
        }
        await awakened;
      } finally { clearTimeout(timer); this.#wake = undefined; }
    }
    return false;
  }
  async #drain() {
    if (this.#draining || !this.#started || this.#closing) return;
    this.#draining = true;
    try {
      while (!this.#closing) {
        // An empty queue is an idle boundary: send what the operator chose.
        if (!this.#queue.length) {
          // A send() during this await saw #draining and did not start a
          // pass, so its turn is picked up here or it would wait for the next.
          if (!await this.#applyPending() && !this.#queue.length) break;
          continue;
        }
        const turn = this.#queue[0]!;
        let ready: boolean;
        let syncTimeout = false;
        try { ready = await this.#awaitDispatch(); }
        catch (error) {
          if (!(error instanceof PermissionSyncTimeoutError)) throw error;
          ready = false;syncTimeout = true;
        }
        if (!ready) {
          if (this.#closing) return;
          this.#queue.shift();
          const reason = syncTimeout ? "permission_sync_timeout" : "permission_gate_blocked";
          const error = syncTimeout ? new PermissionSyncTimeoutError() : new Error(reason);
          const reports = this.#reportsUnrun(turn);
          if (reports) this.#options.send(makeResult(this.#options.config, new Date().toISOString(),
            syncTimeout ? permissionSyncFailure() : { text: "", is_error: true, error_code: reason }));
          if (syncTimeout) this.#state("error");
          if (reports) {
            this.#options.onTurnEnd?.({ turnToken: turn.token, conversationIds: turn.conversations,
              error: { detail: reason, reason } });
            turn.reject(error);
          }
          this.#state("waiting_input");
          continue;
        }
        const submission = capturePermission(this.#permissions, turn.token);
        if (!submission) continue;
        let profile: SandboxProfile | undefined;
        try {
          profile = sandboxProfile(submission.requested, this.#options.cwd,
            this.#options.env ?? process.env, this.#platform);
        } catch {
          this.#permissions = permissionLaneFailed(this.#permissions, submission,
            undefined, new Date().toISOString(), "unsupported_permission_pair");
          this.#reportFailed(submission, "unsupported_permission_pair");
          this.#state(this.state);
          continue;
        }
        if (profile !== this.#current?.profile) {
          try { await this.#inLane(() => this.#replace(submission)); }
          catch (error) {
            if (this.#closing) return;
            const failedStep = error instanceof LaneFailure ? error.step : "spawn";
            // The wire has no stopping step; omit it instead of reporting a different phase.
            this.#permissions = permissionLaneFailed(this.#permissions, submission,
              failedStep === "stopping" ? undefined : failedStep, new Date().toISOString());
            this.#reportFailed(submission, "restart_failed");
            this.#state(this.state);
            continue;
          }
        }
        await this.#applyPending();
        if (this.#closing) return;
        this.#queue.shift();
        // G2: a turn dropped while it waited in the queue never runs.
        if (turn.record?.dropped) {
          if (!this.#queue.length) this.#state("waiting_input");
          continue;
        }
        const prepared = this.#options.prepareInput?.(turn.token);
        if (prepared === null) {
          turn.resolve();
          if (!this.#queue.length) this.#state("waiting_input");
          continue;
        }
        if (prepared !== undefined) {
          turn.text = prepared.text;
          turn.conversations = [...prepared.conversationIds];
        }
        await this.#execute(turn, submission);
      }
    } finally { this.#draining = false; }
  }
  async #execute(turn: Turn, submission: PermissionSubmission) {
    // From here the uploads go to Grok and an interrupt no longer drops them.
    turn.record?.finish();
    this.#permissions = beginPermissionExecution(this.#permissions, submission);
    this.#active = turn;
    this.#operatorDenied = false;
    this.#signal = new AbortController();
    this.#text = "";
    this.#assistantText = "";
    this.#turnTokens = undefined;
    this.#event({ kind: "user_send" });
    if (turn.conversations.length === 0) {
      this.#options.send(
        makeLog(this.#options.config, this.state, new Date().toISOString(), {
          kind: "user",
          text: turn.text,
        }),
      );
    }
    this.#options.onTurnStart?.({ turnToken: turn.token });
    this.#progress();
    let peerResult = false;
    let error: Error | undefined;
    let interrupted = false;
    let permissionRejected = false;
    let operatorRefusal = false;
    let settled: { authoritative: boolean; why?: string } = {
      authoritative: false,
      why: "the turn failed",
    };
    const promptId = `kaoiro-${randomUUID()}`;
    this.#tasks = [];
    this.#interruptRequested = false;
    this.#ownership.begin(promptId);
    try {
      const prompt = turn.parts ? this.#promptBlocks(turn.text, turn.parts) : turn.text;
      const response = await this.#current!.session.prompt(prompt, grokPromptMeta(promptId));
      if (promptIdOf(response._meta) !== promptId)
        writeRedactedStderr("[kaoiro] grok answered under another prompt id; its updates were not attributed to the turn\n");
      this.#observe(submission, promptIdOf(response._meta));
      this.#settleContext(response._meta);
      const completed =
        this.#completion?.sessionId === this.#sessionId &&
        this.#completion?.promptId === promptIdOf(response._meta);
      const rejected =
        response.stopReason === "cancelled" &&
        cancellationKind(response._meta) === "rejected";
      operatorRefusal = rejected && this.#operatorDenied &&
        !this.#interruptRequested && !this.#closing;
      permissionRejected = rejected;
      if (rejected && !operatorRefusal)
        throw new Error("grok permission rejected");
      interrupted = response.stopReason === "cancelled" && !rejected;
      if (interrupted && this.#interruptRequested) this.#requestKills(promptId);
      this.#flushAssistantLog();
      if (!rejected && !interrupted && this.#sessionId !== undefined) {
        this.#options.recovery?.confirm(this.#sessionId);
        if (this.#options.recovery?.failure) return;
      }
      settled = interrupted || operatorRefusal
        ? { authoritative: false, why: operatorRefusal
          ? "a permission request in the turn was rejected" : "the turn was interrupted" }
        : { authoritative: true };
      peerResult = !interrupted && turn.conversations.length > 0 &&
        !turn.questionOpened &&
        promptIdOf(response._meta) === promptId;
      this.#event({ kind: "result", subtype: "success" }, peerResult);
      this.#options.send(
        makeResult(
          this.#options.config,
          new Date().toISOString(),
          {
            text: clipText(this.#text).text,
            is_error: false,
          },
          {
            stop_reason: response.stopReason,
            completion_source: completed ? "vendor" : "prompt_response",
            ...(interrupted ? { interrupted: true } : {}),
            ...(operatorRefusal ? { grok_permission_rejected: true } : {}),
          },
        ),
      );
      turn.resolve();
    } catch (cause) {
      error = cause instanceof Error ? cause : new Error("grok turn failed");
      if (permissionRejected)
        settled = {
          authoritative: false,
          why: "a permission request in the turn was rejected",
        };
      if (this.#permissions.current?.submission.execution_id === submission.execution_id &&
        this.#permissions.current.status === "applying") this.#observe(submission, undefined);
      this.#flushAssistantLog();
      this.#event({ kind: "result", subtype: "error_during_execution" });
      const reason = providerRefusal(cause);
      this.#options.send(
        makeResult(this.#options.config, new Date().toISOString(), {
          text: "",
          is_error: true,
          error_code: permissionRejected
            ? "permission_rejected"
            : "grok_turn_failed",
          ...(reason === undefined ? {} : { error_summary: reason }),
        }),
      );
      turn.reject(error);
    } finally {
      this.#removeAttachments();
      clearTimeout(this.#timer);
      clearTimeout(this.#abortTimer);
      // First: a wait that the abort closes must not arm the watchdog again.
      this.#active = undefined;
      this.#signal?.abort();
      this.#operatorDenied = false;
      this.#ownership.end();
      this.#cancelOnStart = false;
      // A cancel is the interrupted notice. A thrown failure and a
      // shutdown keep the errors they already reported.
      const endError = error !== undefined
        ? { detail: "grok turn failed" }
        : (interrupted || operatorRefusal) && !this.#closing
          ? { reason: "interrupted" }
          : undefined;
      const ended = {
        turnToken: turn.token,
        conversationIds: turn.conversations,
        ...(endError === undefined ? {} : { error: endError }),
        settled: this.#closing
          ? { authoritative: false, why: "the wrapper is shutting down" }
          : settled,
      };
      try { this.#options.onTurnEnd?.(ended); } finally { this.#signal = undefined; }
      if (!this.#closing) this.#state("waiting_input", peerResult);
      const generation = this.#current;
      if (!this.#closing && generation) void this.#refreshRateLimits(generation);
    }
  }

  #progress() {
    clearTimeout(this.#timer);
    if (
      !this.#active ||
      this.#closing ||
      this.#pendingPermission ||
      this.#pendingQuestion
    )
      return;
    this.#timer = setTimeout(() => {
      this.close();
    }, this.#settings.inactivityMs);
  }
  #update(notification: acp.SessionNotification) {
    if (notification.sessionId !== this.#sessionId) return;
    if (notification.update.sessionUpdate === "config_option_update") {
      const selection = parseSelection(notification.update.configOptions);
      if (selection) this.#confirmSelection(selection.model, selection.effort);
      return;
    }
    const explicit = updatePromptId(notification);
    if (notification.update.sessionUpdate === "tool_call" && explicit !== undefined)
      this.#ownership.recordToolCall(notification.update.toolCallId, explicit);
    const prompt = this.#ownership.promptOf(explicit);
    if (!this.#ownership.isOwn(prompt)) {
      // An update can be handled before the queue notification that
      // announced its prompt, so an explicit foreign id opens the display too.
      if (explicit !== undefined && explicit !== this.#foreign && this.#ownership.isOpenForeign(explicit))
        this.#openForeign(explicit);
      if (prompt !== undefined && prompt === this.#foreign) this.#foreignUpdate(notification);
      return;
    }
    if (!this.#active) return;
    this.#progress();
    const update = updateEvents(notification);
    if (update.log && update.log.kind !== "assistant") this.#flushAssistantLog();
    for (const event of update.events) this.#event(event);
    if (update.text) {
      this.#text += update.text;
      this.#assistantText += update.text;
    }
    if (update.log)
      this.#options.send(
        makeLog(
          this.#options.config,
          this.state,
          new Date().toISOString(),
          update.log,
        ),
      );
  }
  #flushAssistantLog() {
    const text = this.#assistantText;
    this.#assistantText = "";
    if (!text) return;
    this.#options.send(
      makeLog(
        this.#options.config,
        this.state,
        new Date().toISOString(),
        logEntryToPayload({ kind: "assistant", text }, new Map()),
      ),
    );
  }
  #systemLog(text: string) {
    this.#options.send(makeLog(this.#options.config, this.state, new Date().toISOString(),
      logEntryToPayload({ kind: "system", text }, new Map())));
  }
  // A self-started turn is shown as logs only: it never enters a kaoiro
  // turn's result, events or state.
  #foreignUpdate(notification: acp.SessionNotification) {
    this.#progress();
    const update = updateEvents(notification);
    if (update.text) this.#foreignText += update.text;
    if (!update.log) return;
    this.#flushForeignText();
    this.#options.send(makeLog(this.#options.config, this.state, new Date().toISOString(), update.log));
  }
  #flushForeignText() {
    const text = this.#foreignText;
    this.#foreignText = "";
    if (text) this.#options.send(makeLog(this.#options.config, this.state, new Date().toISOString(),
      logEntryToPayload({ kind: "assistant", text }, new Map())));
  }
  #openForeign(id: string) {
    this.#closeForeign();
    this.#foreign = id;
    this.#systemLog(`Grok started a turn on its own (${selfStartedReason(id)})`);
  }
  #closeForeign() {
    if (this.#foreign === undefined) return;
    this.#flushForeignText();
    this.#ownership.closeForeign(this.#foreign);
    this.#foreign = undefined;
    this.#systemLog("Grok's own turn ended");
  }
  #taskBackgrounded(params: Record<string, unknown>) {
    const task = backgroundedTask(params);
    if (!task || task.sessionId !== this.#sessionId || this.#ownership.own === undefined) return;
    this.#tasks.push({ taskId: task.taskId, toolCallId: task.toolCallId });
  }
  // Sends the kills and returns at once: the turn's ending has no await, so
  // nothing of the turn can interleave with a kill. The ownership check and
  // the sends share this synchronous step; a conflict that arrives later
  // cannot recall a kill already sent.
  #requestKills(promptId: string) {
    const generation = this.#current;
    const sessionId = this.#sessionId;
    if (!generation || sessionId === undefined) return;
    for (const { taskId, toolCallId } of this.#tasks) {
      if (this.#ownership.promptOfCall(toolCallId) !== promptId) continue;
      let done = false;
      const report = (failure: string | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (failure === undefined || this.#closing || this.#current !== generation) return;
        writeRedactedStderr(`[kaoiro] grok could not stop a background task: ${failure}\n`);
        this.#systemLog(`Could not stop a background task of the interrupted turn (${failure})`);
      };
      const timer = setTimeout(() => report("no answer within 2 s"), 2_000);
      try {
        grokKillTask(generation.session.connection, sessionId, taskId).then(
          (result) => report(taskKilled(result) ? undefined : "unexpected answer"),
          () => report("the request failed"),
        );
      } catch {
        report("the request failed");
      }
    }
  }
  #queueChanged(params: Record<string, unknown>) {
    const queue = queueRunning(params, this.#sessionId);
    if (!queue) return;
    this.#ownership.setRunning(queue.running);
    if (this.#foreign !== undefined && queue.running !== this.#foreign) this.#closeForeign();
    if (queue.running === undefined) return;
    if (this.#ownership.isOwn(queue.running)) {
      if (this.#cancelOnStart) {
        this.#cancelOnStart = false;
        void this.#cancelOwn();
      }
      return;
    }
    if (queue.running !== this.#foreign && this.#ownership.isOpenForeign(queue.running))
      this.#openForeign(queue.running);
  }
  // Grok sends the session_start hook after the session/new or session/load
  // response, often while the generation is still loading (issue #633). Its
  // metadata is held and published only if the generation is promoted. The
  // load replay is not held.
  #hold(generation: Generation, metadata: GrokWireMetadata) {
    if (metadata.method && LOAD_REPLAY_METHODS.has(metadata.method)) return;
    if (generation.held.length < LOADING_METADATA_LIMIT) generation.held.push(metadata);
    else generation.heldDropped += 1;
  }
  #flushHeld(generation: Generation) {
    const held = generation.held;
    const dropped = generation.heldDropped;
    generation.held = [];
    generation.heldDropped = 0;
    if (dropped > 0) held.push({ direction: "in", loading_lines_dropped: dropped });
    for (const metadata of held) {
      try {
        this.#options.onMetadata?.(metadata);
      } catch {
        /* Diagnostics must not fail the promotion. */
      }
    }
  }
  #vendor(notification: Record<string, unknown>, generation: Generation) {
    try {
      generation.subagents.observe(notification, this.#sessionId, (payload) => {
        this.#options.send(makeTask(this.#options.config, this.state,
          new Date().toISOString(), payload));
      });
    } catch {
      try { writeRedactedStderr("[kaoiro] grok subagent observation failed\n"); }
      catch { /* Observation must not change the parent turn. */ }
    }
    for (const note of imageDroppedNotes(notification, this.#sessionId))
      this.#systemLog(`Grok: ${note}`);
    const completion = turnCompletion(notification, this.#sessionId);
    if (completion) this.#completion = completion;
    const sessionId = notification.sessionId ?? notification.session_id;
    if (sessionId !== this.#sessionId) return;
    const tokens = promptTokens(notification);
    if (tokens !== undefined) this.#ownership.recordReading(tokens);
    if (completion) {
      const reading = this.#ownership.takeReading(completion.promptId);
      if (this.#ownership.isOwn(completion.promptId)) {
        if (reading !== undefined && this.#active) this.#turnTokens = reading;
      } else {
        if (reading !== undefined) this.#settleReading(reading, undefined);
        if (completion.promptId === this.#foreign) this.#closeForeign();
      }
    }
    const reported = reportedSelection(notification);
    if (reported) this.#confirmSelection(reported.model, reported.effort);
  }
  // model_changed and config_option_update only confirm what a request
  // returned. A disagreement is logged and the returned value stays.
  #confirmSelection(model: string | undefined, effort: string | undefined) {
    const held = this.#selection;
    if (!held || !this.#switchable || this.#inflight.model || this.#inflight.effort) return;
    if ((model !== undefined && model !== held.model) || (effort !== undefined && effort !== held.effort))
      writeRedactedStderr("[kaoiro] grok reported a model or effort other than the one it last returned\n");
  }
  // The reading of a turn is its last model call's prompt size, against the
  // window of the model the turn ran on. A turn that made no call keeps the
  // last reading.
  #settleContext(meta: unknown) {
    const tokens = this.#turnTokens;
    this.#turnTokens = undefined;
    if (tokens !== undefined) this.#settleReading(tokens, meta);
  }
  #settleReading(tokens: number, meta: unknown) {
    const model = this.#selection?.model;
    if (!this.#switchable || model === undefined) return;
    const reported = (meta as Record<string, unknown> | null | undefined)?.modelId;
    if (typeof reported === "string" && reported !== model) {
      writeRedactedStderr("[kaoiro] grok ran a turn on a model other than the selected one; its context reading is withdrawn\n");
      this.#contextGeneration += 1;
      return;
    }
    const max = this.#catalog.find((entry) => entry.value === model)?.window;
    if (max === undefined) return;
    this.#context = { generation: this.#contextGeneration, used: tokens, max };
  }
  // Cuts the log where a request arrived; true if its refusal line is written.
  #cutAtRequest(params: Record<string, unknown>): boolean {
    const call = params.toolCall as acp.ToolCallUpdate | undefined;
    if (params.sessionId !== this.#sessionId || typeof call?.toolCallId !== "string") return false;
    if (this.#ownership.permissionIsOwn(call.toolCallId)) {
      this.#flushAssistantLog();
      return false;
    }
    // A call another prompt announced never becomes own, so this is final. An
    // unannounced one still can: #permission decides and writes its line.
    if (this.#ownership.promptOfCall(call.toolCallId) === undefined) return false;
    this.#flushAssistantLog();
    this.#flushForeignText();
    this.#logRefusal(call.title);
    return true;
  }
  #logRefusal(title: string | null | undefined) {
    this.#systemLog(`Refused a permission request from a turn Grok started on its own: ${title ?? "grok tool"}`);
  }
  async #permission(
    request: acp.RequestPermissionRequest,
    signal: AbortSignal,
    refusalLogged: boolean,
  ): Promise<acp.RequestPermissionResponse> {
    const toolCallId = request.toolCall.toolCallId;
    if (!this.#ownership.permissionIsOwn(toolCallId)) {
      // A request no own tool_call accounts for never reaches the operator,
      // and a refused call is never allowed later.
      this.#ownership.refuse(toolCallId);
      if (!refusalLogged && request.sessionId === this.#sessionId)
        this.#logRefusal(request.toolCall.title);
      return { outcome: { outcome: "cancelled" } };
    }
    if (!this.#active || request.sessionId !== this.#sessionId) {
      return { outcome: { outcome: "cancelled" } };
    }
    const turn = this.#active;
    const alive = AbortSignal.any([signal, this.#signal!.signal]);
    // Grok asks before every kaoiro tool call. Tools with a dialog of their own
    // (operatorApprovalGated) still show it when the call arrives.
    if (this.#current && !alive.aborted && !this.#interruptRequested) {
      const optionId = ownToolAllowOnce(request, this.#sessionId, this.#current.ownTools);
      if (optionId !== undefined) return { outcome: { outcome: "selected", optionId } };
    }
    const raw = request.toolCall.rawInput;
    const input =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    // The broker reports the wait inside decide(): mark that call, not the await.
    let answer: ReturnType<GrokHostOptions["decidePermission"]>;
    this.#openingAcpWait = true;
    try {
      answer = this.#options.decidePermission(
        request.toolCall.title ?? "grok tool",
        { ...input, tool_call_id: request.toolCall.toolCallId },
        alive,
      );
    } finally {
      this.#openingAcpWait = false;
    }
    const decision = await answer;
    const kind = decision.allow ? "allow_once" : "reject_once";
    const option = request.options.find((o) => o.kind === kind);
    if (option && !decision.allow && decision.cause === "operator" &&
        this.#active === turn && !alive.aborted) this.#operatorDenied = true;
    return option
      ? { outcome: { outcome: "selected", optionId: option.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }
  async interrupt() {
    // The drop step runs before the first await; a queued text-only turn stays.
    this.#options.intake?.interrupt();
    const running = this.#ownership.running;
    // An update can open a self-started turn before the queue notice that
    // makes it the running prompt; the open turn counts as running too.
    const foreignRunning = (running !== undefined && !this.#ownership.isOwn(running)) ||
      (this.#foreign !== undefined && !this.#ownership.isOwn(this.#foreign));
    if (!this.#active) {
      // Stops a turn Grok started on its own; nothing of kaoiro's to wait for.
      if (foreignRunning) await this.#current?.session.cancel();
      return;
    }
    this.#interruptRequested = true;
    if (foreignRunning) {
      // session/cancel stops only the running prompt; the own prompt waits
      // behind it and is cancelled when it starts.
      this.#cancelOnStart = true;
      await this.#current?.session.cancel();
      return;
    }
    await this.#cancelOwn();
  }
  #cancelOwn() {
    clearTimeout(this.#abortTimer);
    this.#abortTimer = setTimeout(
      () => this.close(),
      Math.min(this.#settings.abortGraceMs, 3_000),
    );
    return this.#current?.session.cancel() ?? Promise.resolve();
  }
  close() {
    if (this.#closing) return;
    this.#closing = true;
    this.#options.intake?.close();
    this.#removeAttachments();
    this.#lifetime.abort();
    clearTimeout(this.#timer);
    clearTimeout(this.#abortTimer);
    this.#signal?.abort();
    for (const turn of this.#queue.splice(0)) {
      if (!this.#reportsUnrun(turn)) continue;
      turn.reject(new Error("grok host is closed"));
      this.#options.onTurnEnd?.({
        turnToken: turn.token,
        conversationIds: turn.conversations,
        error: { detail: "grok host closed" },
      });
    }
    this.#wake?.();
    void this.#inLane(async () => {
      await this.#retire(this.#loading);
      await this.#retire(this.#current);
    }).finally(() => this.#resolveClosed());
  }

  async setModel(value: string) {
    const selection = this.#requireSwitchable("model");
    if (!this.#catalog.some((entry) => entry.value === value))
      return this.#rejectSwitch("model", value, selection.model);
    this.#pending = { ...this.#pending, model: { value, source: "config", operator: true } };
    this.#state(this.state);
    void this.#drain();
  }
  async setEffort(value: string) {
    const selection = this.#requireSwitchable("effort");
    const target = this.#pending.model?.value ?? this.#inflight.model?.value ?? selection.model;
    const levels = this.#catalog.find((entry) => entry.value === target)?.effort_levels ?? [];
    if (!levels.includes(value)) return this.#rejectSwitch("effort", value, selection.effort);
    this.#pending = { ...this.#pending, effort: { value, source: "config", operator: true } };
    this.#state(this.state);
    void this.#drain();
  }
  #requireSwitchable(kind: "model" | "effort") {
    if (this.#closing) throw new Error("grok host is closed");
    if (!this.#switchable || !this.#selection) throw new Error(`grok ${kind} switching is unsupported`);
    return this.#selection;
  }
  #rejectSwitch(kind: "model" | "effort", requested: string, rolledBackTo: string | undefined) {
    this.#switchErrorOnce = { kind, requested, reason: "control_rejected",
      ...(rolledBackTo === undefined ? {} : { rolled_back_to: rolledBackTo }) };
    this.#state(this.state);
  }
  // Takes what Grok reports for a generation as the truth: the catalog from
  // initialize, the selection from configOptions. Switching is offered only
  // when both selects exist and every model they list has a catalog entry.
  #adoptGeneration(generation: Generation) {
    const selection = parseSelection(generation.session.configOptions);
    const known = new Set(generation.models.map((entry) => entry.value));
    const switchable = selection !== undefined && known.size > 0 && selection.models.every((value) => known.has(value))
      && known.has(selection.model);
    const previous = this.#switchable ? this.#selection : undefined;
    this.#catalog = generation.models;
    this.#switchable = switchable;
    this.#setSelection(switchable ? { model: selection.model, effort: selection.effort } : undefined);
    if (!switchable) {
      this.#dropUnappliable();
      return;
    }
    // A later generation (session/load after a permission switch) keeps each
    // source unless Grok now holds a different value than it last returned.
    for (const axis of ["model", "effort"] as const)
      this.#reconcile(axis, previous?.[axis], selection[axis], "after a restart");
    const model = this.#pending.model;
    if (model && !known.has(model.value)) {
      // Not in the catalog: rejected without a request, as setModel would.
      const { model: _rejected, ...rest } = this.#pending;
      this.#pending = rest;
      this.#switchErrorOnce = { kind: "model", requested: model.value, reason: "control_rejected", rolled_back_to: selection.model };
      if (!model.operator) {
        // The start effort was chosen for that model; it is held with it.
        this.#holdAxis("model", model);
        const effort = this.#pending.effort;
        if (effort && !effort.operator) {
          const { effort: _effort, ...remaining } = this.#pending;
          this.#pending = remaining;
          this.#holdAxis("effort", effort);
        }
      }
    }
    // A requested value Grok already holds needs no request; it takes its
    // source now. The effort waits while a model change is pending, because
    // the change can reset it.
    if (this.#pending.model?.value === selection.model) this.#settle("model");
    if (!this.#pending.model && this.#pending.effort?.value === selection.effort) this.#settle("effort");
  }
  // An axis this host did not just set: a held axis is released once Grok
  // holds the requested value; otherwise a value that changed since Grok last
  // returned it no longer has the source recorded for the old one.
  // With no value after it, on a model without effort levels, there is nothing
  // to compare; #setSelection has reset its source.
  #reconcile(axis: Axis, before: string | undefined, after: string | undefined, when: string) {
    if (after === undefined) return;
    const held = this.#held[axis];
    if (held?.value === after) {
      this.#release(axis);
      this.#setSource(axis, held.source);
      return;
    }
    if (before !== undefined && before !== after && !this.#pending[axis] && !held) {
      writeRedactedStderr(`[kaoiro] grok holds a different ${axis} ${when} than it returned before\n`);
      this.#setSource(axis, "default");
    }
  }
  #settle(axis: Axis) {
    const request = this.#pending[axis];
    if (!request) return;
    const { [axis]: _settled, ...rest } = this.#pending;
    this.#pending = rest;
    this.#release(axis);
    this.#setSource(axis, request.source);
    if (request.operator) this.#operatorSwitched.add(axis);
  }
  #holdAxis(axis: Axis, request: AxisRequest) {
    this.#held = { ...this.#held, [axis]: request };
  }
  #release(axis: Axis) {
    const { [axis]: _released, ...rest } = this.#held;
    this.#held = rest;
  }
  #setSource(axis: Axis, source: ModelSource) {
    if (axis === "model") this.#modelSource = source;
    else this.#effortSource = source;
  }
  // Without usable configOptions nothing can be applied.
  #dropUnappliable() {
    if (!this.#pending.model && !this.#pending.effort) return;
    writeRedactedStderr("[kaoiro] grok offers no model or effort selection; the requested one is not applied\n");
    const request = this.#pending.model ?? this.#pending.effort!;
    this.#switchErrorOnce = { kind: this.#pending.model ? "model" : "effort", requested: request.value,
      reason: "control_rejected", rolled_back_to: "default" };
    for (const axis of ["model", "effort"] as const) {
      const pending = this.#pending[axis];
      if (pending && !pending.operator) this.#holdAxis(axis, pending);
    }
    this.#pending = {};
  }
  // A different model withdraws the context reading until a turn finishes on it.
  // An effort that is gone loses its source, whatever is pending or held: what
  // Grok returns later is Grok's. A held effort keeps its own source.
  #setSelection(next: { model: string; effort: string | undefined } | undefined) {
    if (this.#selection && this.#selection.model !== next?.model) this.#contextGeneration += 1;
    if (next && next.effort === undefined) this.#effortSource = "default";
    this.#selection = next;
  }
  async #applyPending(): Promise<boolean> {
    const generation = this.#current;
    if (!generation || this.#loading || this.#active || this.#closing || !this.#switchable) return false;
    if (this.#pending.model === undefined && this.#pending.effort === undefined) return false;
    // Claim the values before the first await, so no second entry sends them.
    const claimed = (this.#inflight = this.#pending);
    this.#pending = {};
    try {
      await this.#sendSwitch(generation, claimed);
    } finally {
      this.#inflight = {};
    }
    if (!this.#closing) this.#state(this.state);
    return true;
  }
  async #sendSwitch(generation: Generation, claimed: AxisRecord) {
    const held = this.#selection!;
    const target = claimed.model?.value ?? held.model;
    if (target !== held.model) {
      const failure = await this.#setOption(generation, "model", target);
      if (failure === "closing") return;
      if (failure) {
        this.#switchErrorOnce = { kind: "model", requested: target, reason: "control_rejected", rolled_back_to: held.model };
        // A start pick that failed is held, with the effort chosen for it.
        if (claimed.model && !claimed.model.operator) this.#holdAxis("model", claimed.model);
        if (claimed.effort && !claimed.effort.operator) this.#holdAxis("effort", claimed.effort);
        // Unit 4's failure contract: an operator effort is dropped unsent.
        return;
      }
    }
    if (claimed.model) this.#confirmAxis("model", claimed.model);
    const now = this.#selection!;
    if (now.effort === undefined) {
      // The model has no effort levels, so there is nothing to send. A start
      // effort is held; an operator's gives way to the model picked with it.
      if (claimed.effort && !claimed.effort.operator) {
        this.#switchErrorOnce ??= { kind: "effort", requested: claimed.effort.value, reason: "control_rejected" };
        this.#holdAxis("effort", claimed.effort);
      }
      return;
    }
    const entry = this.#catalog.find((candidate) => candidate.value === now.model);
    // Coming from a model without levels, Grok's own effort stands.
    let effort = claimed.effort?.value ?? held.effort ?? now.effort;
    let reset = false;
    if (entry && entry.effort_levels.length > 0 && !entry.effort_levels.includes(effort) && entry.default_effort) {
      effort = entry.default_effort;
      reset = true;
    }
    if (effort !== now.effort) {
      const failure = await this.#setOption(generation, "reasoning_effort", effort);
      if (failure === "closing") return;
      if (failure) {
        this.#switchErrorOnce ??= { kind: "effort", requested: effort,
          reason: reset ? "effort_reset_failed" : "control_rejected", rolled_back_to: now.effort };
        if (!reset && claimed.effort && !claimed.effort.operator) this.#holdAxis("effort", claimed.effort);
        return;
      }
    }
    // A substitution is recorded whether or not Grok needed a request for it.
    if (reset) {
      // Unit 4's reset contract: the substituted default is a config value.
      this.#release("effort");
      this.#effortSource = "config";
      this.#effortResetOnce = true;
    } else if (claimed.effort) {
      this.#confirmAxis("effort", claimed.effort);
    } else if (effort !== now.effort) {
      this.#confirmAxis("effort", { value: effort, source: "config", operator: true });
    }
  }
  #confirmAxis(axis: Axis, request: AxisRequest) {
    this.#release(axis);
    this.#setSource(axis, request.source);
    if (request.operator) this.#operatorSwitched.add(axis);
  }
  // Sends one request and adopts the configOptions it returns. Resolves to
  // why it did not apply, or undefined when it did.
  async #setOption(generation: Generation, id: "model" | "reasoning_effort", value: string): Promise<"failed" | "closing" | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SwitchTimeout()),
        this.#options.switchTimeoutMs ?? SWITCH_TIMEOUT_MS);
    });
    try {
      await Promise.race([generation.session.setConfigOption(id, value), expired]);
      const selection = parseSelection(generation.session.configOptions);
      if (!selection || (id === "reasoning_effort" && selection.effort === undefined))
        throw new Error("grok returned no model or effort selection");
      const before = this.#selection;
      this.#setSelection({ model: selection.model, effort: selection.effort });
      const unsent = id === "model" ? "effort" : "model";
      this.#reconcile(unsent, before?.[unsent], selection[unsent], `after a ${id} switch`);
      return undefined;
    } catch (error) {
      if (this.#closing) return "closing";
      if (error instanceof SwitchTimeout) {
        this.#generationFailed(generation, error);
        return "closing";
      }
      return "failed";
    } finally {
      clearTimeout(timer);
    }
  }
  async setPermission(value: PermissionSelection) {
    if (this.#platform !== "linux" || !this.#permissions.syncSupported)
      throw new Error("grok permission switching was not negotiated; permissions are fixed");
    if (value.revision <= (this.#permissions.latest?.revision ?? 0)) return;
    let refusal: string | undefined;
    if (!withinCeiling(value, this.#ceiling)) refusal = "exceeds_launch_ceiling";
    else {
      try { sandboxProfile(value.requested, this.#options.cwd, this.#options.env ?? process.env, this.#platform); }
      catch { refusal = "unsupported_permission_pair"; }
    }
    this.#permissions = requestPermission(this.#permissions, value, refusal);
    if (refusal) this.#reportFailed(value, refusal);
    this.#state(this.state);
    this.#wake?.();
  }
  setPermissionSyncSupported(supported: boolean) {
    this.#permissions = setPermissionSyncSupport(this.#permissions, this.#platform === "linux" && supported);
    this.#state(this.state);
    this.#wake?.();
  }
  applyPermissionSync(message: PermissionSyncMessage) {
    this.#permissions = applyPermissionSyncState(this.#permissions, message, this.#ceiling, new Date().toISOString());
    this.#state(this.state);
    this.#wake?.();
  }
  #reportFailed(selection: Selection, reason: string) {
    if (selection.revision > 0 || reason === "observation_unavailable")
      this.#options.onPermissionLifecycle?.({ version: "0",
      kind: "permission_failed", at: new Date().toISOString(),
      details: { revision: selection.revision, requested: selection.requested, reason } });
  }
  #observe(submission: PermissionSubmission, promptId: unknown) {
    if (!this.#permissions.latest) return;
    if (typeof promptId === "string" && promptId.length > 0) {
      const observation = { ...submission, session_id: this.#sessionId!, turn_id: promptId,
        permission: { sandbox: submission.requested.sandbox, approval: "on-request" as const,
          ...(this.#current!.profile === "off" ? {} : { enforcement: "os" as const }) },
        network_access: effectiveNetworkAccess(submission.requested) };
      const applied = permissionObservationApplied(this.#permissions, observation);
      this.#permissions = applied.state;
      if (applied.emitAudit) this.#options.onPermissionLifecycle?.({ version: "0",
        kind: "permission_applied", at: new Date().toISOString(), details: observation });
    } else {
      const previousGate = this.#permissions.gate;
      this.#permissions = permissionObservationFailed(this.#permissions, submission, new Date().toISOString());
      this.#reportFailed(submission, "observation_unavailable");
      const gate = this.#permissions.gate;
      if (!this.#closing && previousGate === null &&
        gate?.status === "blocked" && gate.reason === "observation_unavailable" &&
        gate.revision === submission.revision) {
        this.#systemLog("Grok could not confirm the permission outcome. " +
          "Later turns are held until you select permission again. " +
          "Resend any instruction that is rejected with permission_gate_blocked; " +
          "resend the failed turn too if needed.");
      }
    }
    this.#state(this.state);
  }
  async setPermissionMode(_value: PermissionMode) {
    throw new Error("grok permission mode is unsupported");
  }
  setPendingPermission(pending: PendingPermissionExt | null) {
    // Cut when a wait opens; an ACP request already cut at #cutAtRequest.
    if (pending && !this.#pendingPermission && !this.#openingAcpWait) this.#flushAssistantLog();
    this.#pendingPermission = pending;
    if (pending) {
      clearTimeout(this.#timer);
      this.#event({ kind: "permission_request" });
    } else if (this.#active) {
      this.#event({ kind: "permission_resolved" });
      this.#progress();
    }
  }
  setPendingQuestion(pending: PendingQuestionExt | null) {
    if (pending) {
      if (this.#active) this.#active.questionOpened = true;
      this.#flushAssistantLog();
    }
    this.#pendingQuestion = pending;
    // The host's close and a turn's end close the questions one by one. None of
    // these steps shows; #execute sends the last state of a turn.
    if (this.#closing || (!this.#active && this.#signal)) return;
    if (pending) {
      clearTimeout(this.#timer);
      this.#event({ kind: "question_request" });
    } else if (this.#active) {
      this.#event({ kind: "question_resolved" });
      this.#progress();
    } else {
      this.#state(this.state === "waiting_question" ? "waiting_input" : this.state);
    }
  }
  renameDisplayName(name: string, revision: number) {
    if (revision <= this.#revision) return;
    this.#revision = revision;
    this.#options.config.display_name = name;
    this.#state(this.state);
  }
}
