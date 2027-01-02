import type { RecoveryReporter } from "@kaoiro/wrapper-core";
import type { OperatorAnswer, OperatorAnswers, ReplyBasis, DetachedReplyBasis, ReplyOrigin } from "@kaoiro/agent-common";
import { markPush, pushWasRead, type PushMark } from "./push_evidence.js";
import { NativeTranscriptReader, type NativeAnchor } from "./native_transcript.js";
import { NotificationWait } from "./notification_wait.js";
import { ContinuationRegistry } from "./continuation_registry.js";
import { ContinuationProofs } from "./continuation_proof.js";
import { parseContinuationBlocks, shortenNativeSummary } from "./continuation_markers.js";
import { peerReportToken } from "./native_peer_opener.js";
import { machineInputUuid } from "./machine_input.js";
import { MAX_COALESCED_BYTES, MAX_COALESCED_MESSAGES, ToolOrigins, withAgentMarker } from "@kaoiro/agent-common";
import { DeliveryPolicyController } from "@kaoiro/wrapper-core";
// Agent host — runs a query() session, derives state from its message stream,
// and routes tool-permission requests through canUseTool so they surface as
// waiting_permission. Streaming input (send) and interrupt are wired here.
// Authentication is inherited from the local Claude Code runtime; no API key is
// required or handled here.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { offerFor, sessionUpdate, historyLine } from "./remember.js";
import { AbortError, query } from "@anthropic-ai/claude-agent-sdk";
import type {
  EffortLevel,
  HookInput,
  ModelInfo,
  Options,
  PermissionResult,
  Query,
  SDKRateLimitInfo,
  SDKMessage,
  SDKTaskStartedMessage,
  SDKTaskUpdatedMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AdapterEvent,
  AttachRejectedPayload,
  EffectiveStatusSnapshot,
  Envelope,
  InstructionRejectedPayload,
  KaoiroState,
  LogEntry,
  ModelSource,
  PendingPermissionExt,
  PendingQuestionExt,
  PermissionMode,
  PermissionSelection,
  Question,
  ResolvedSnapshotExt,
  ResultPayload,
  SwitchErrorExt,
  TaskPayload,
  WrapperConfig,
  WhoamiSnapshot,
} from "@kaoiro/agent-common";
import type {
  EngineAdapter,
  MachineState,
  PermissionDecision,
  QuestionDecision,
} from "@kaoiro/agent-common";
import {
  INTER_AGENT_TOOL_FQN,
  CLOSE_CONVERSATION_TOOL_FQN,
  validateCloseConversationInput,
  RECEIVE_HELD_INPUT_TOOL_FQN,
  initialMachineState,
  effectiveStatusEnvelopeFields,
  effectiveStatusWhoamiFields,
  makeAttachRejected,
  makeInstructionRejected,
  makeLog,
  makeResult,
  makeStateChange,
  makeTask,
  stepState,
} from "@kaoiro/agent-common";
import { boundErrorDetail, writeRedactedStderr } from "@kaoiro/agent-common";
import type {
  ModelFallbackNotice,
  TaskEvent,
} from "./adapter.js";
import {
  AUTO_MODE_UNCHECKED,
  cwdChangedHookToCwd,
  sdkMessageToCompactNotice,
  sdkMessageToModelFallback,
  sdkMessageToCost,
  isChildFrame,
  sdkMessageToEvents,
  sdkMessageToInitMeta,
  sdkMessageToLogs,
  sdkMessageToRateLimit,
  sdkMessageToResult,
  sdkMessageToResultMeta,
  sdkMessageToSessionId,
  sdkMessageToStatusMeta,
  sdkMessageToTask,
  sdkMessageToToolResultIds,
  sdkMessageToTerminalReason,
  sdkMessageToCommandsChanged,
} from "./adapter.js";
import {
  clipText,
  computeResumeDrift,
  logEntryToPayload,
} from "@kaoiro/agent-common";
import type {
  ContextBudgetExt,
  RefreshModelsFailReason,
} from "@kaoiro/protocol";
import { PERMISSION_MODE_AXES } from "./permission_axes.js";
import { claudeBootstrapCatalog, type SupportedModel } from "./catalog.js";
import { projectCommand } from "./probe.js";
import { runClaudeProbe, type ProbeOutcome, type ProbeSpawnDeps, type ProbeRateLimits } from "./probe-client.js";
import { DEFAULT_CHILD_KILL_DEADLINE_MS, spawnBoundedClaudeProcess } from "./bounded_spawn.js";
import {
  REQUEST_COMPACT_TOOL_FQN,
  validateRequestCompactInput,
} from "./request_compact.js";
import type { ContentBlock, PendingUpload, UploadMeta } from "./upload.js";
import {
  MAX_ATTACHMENTS_PER_INSTRUCTION,
  MAX_INFLIGHT_UPLOADS,
  PENDING_UPLOAD_GC_INTERVAL_MS,
  PENDING_UPLOAD_TTL_MS,
  PROTOCOL_FILE_SIZE_LIMIT_BYTES,
  TOTAL_REQUEST_BYTE_LIMIT,
  assembleBytes,
  blockWireSize,
  parseChunkPayload,
  renderAttachmentBlock,
  validateClose,
  validateOpen,
} from "./upload.js";

const FAILURE_REASONS = new Set([
  "blocking_limit", "rapid_refill_breaker", "prompt_too_long", "image_error", "model_error", "api_error",
  "malformed_tool_use_exhausted", "aborted_streaming", "aborted_tools", "stop_hook_prevented", "hook_stopped",
  "tool_deferred", "max_turns", "background_requested", "completed", "budget_exhausted",
  "structured_output_retry_exhausted", "tool_deferred_unavailable", "turn_setup_failed",
]);
const FAILURE_CLASSES = new Set([
  "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "billing_error",
  "rate_limit", "overloaded", "invalid_request", "model_not_found", "server_error", "unknown", "max_output_tokens",
  "cloud_credential_error", AUTO_MODE_UNCHECKED,
]);
const boundedFailureField = (value: string | undefined, allowed: ReadonlySet<string>): string =>
  value === undefined ? "absent" : allowed.has(value) ? value : "unknown";

/** Cap on queued user turns; send() throws beyond this (fail fast). */
const MAX_QUEUED_TURNS = 1000;

/** How long a pushed input may wait for its prompt hook after the old result.
 *  A healthy one took 5.4 s with a 160 MB transcript on a busy machine (issue
 *  #2264). */
export const PENDING_RECEIPT_ROOT_TIMEOUT_MS = 30_000;

/** Settles a canUseTool wait whose own turn was torn down before the
 *  operator answered. A symbol, not a decision shape, so racing it against
 *  the decider can never be mistaken for a real deny (issue #285). */
const ABANDONED_WAIT = Symbol("kaoiro:abandoned-wait");

/** Reason handed back to the SDK for a wait its turn outlived. Usually
 *  unread — the CLI has already dropped the control request by then. */
const ABANDONED_WAIT_MESSAGE =
  "kaoiro: this request was cancelled before it was answered";

/** States asserting the SDK is working inside a turn. `sending` is
 *  deliberately absent: it is raised when an instruction is accepted, which
 *  is before the input barrier yields that turn to the SDK. */
const TURN_BACKED_STATES: ReadonlySet<KaoiroState> = new Set<KaoiroState>([
  "thinking",
  "tool_running",
  "waiting_permission",
  "waiting_question",
]);

/** One open canUseTool wait, bound to the turn that triggered it. `owner` is
 *  the SDK-active turn token when the wait opened, or null when no
 *  wrapper-fed turn was active (fake-SDK drivers in tests). */
interface TurnBoundWait {
  owner: string | null;
  kind: "permission" | "question";
  /** Decider-side id of this request, so abandoning it can invalidate the
   *  broker entry too. null when no decider stamped a pending record. */
  requestId: string | null;
  /** An interrupt was requested while this wait was open. The engine ends
   *  such a wait; one that hangs never does, so it must not hold off the
   *  turn watchdog. */
  interruptRequested?: boolean;
  abandon: () => void;
}

/** Total supportedModels() attempts before the host stays silent per session
 *  (ADR-0037 F6). Counts the init-time fetch as trial 1 and each subsequent
 *  end-of-turn retry as one further trial, so the semantics are "trial cap =
 *  3", not "init + 3 retries". Manual retry (Phase 18-5) resets this. */
const MAX_MODEL_REFRESH_RETRIES = 3;

type ModelCatalogSource = "seed" | "startup_probe" | "manual_probe" | "live_query";
// A live Query is session authority, while an operator-started probe outranks
// the earlier fire-and-forget startup probe if their results cross in flight.
const MODEL_CATALOG_PRIORITY: Record<ModelCatalogSource, number> = {
  seed: 0,
  startup_probe: 1,
  manual_probe: 2,
  live_query: 3,
};

type SlashCommandsSource = "startup_probe" | "live_query";
const SLASH_COMMANDS_PRIORITY: Record<SlashCommandsSource, number> = {
  startup_probe: 1,
  live_query: 2,
};

type EffortCatalogErrorReason =
  | "effort_catalog_unavailable"
  | "effort_level_unsupported";

/** Minimum gap between two emitted `task` envelopes of kind="updated" for
 *  the SAME task_id (issue #170, ADR-0048 F2 — "一定間隔 + 差分閾値" left
 *  to段階1 implementation). A `task_progress` SDK message that arrives
 *  within this window of the last EMITTED update is dropped regardless of
 *  content — this is a hard rate cap, not a debounce (the next progress
 *  tick after the window reopens is evaluated normally, not deferred). */
const MIN_TASK_UPDATE_INTERVAL_MS = 3_000;

/** Minimum `usage.total_tokens` delta (from the last EMITTED update) that
 *  counts as "changed enough" on its own, alongside a `last_tool_name`
 *  change, to justify a throttled `updated` emission once
 *  {@link MIN_TASK_UPDATE_INTERVAL_MS} has elapsed (ADR-0048 F2). Both the
 *  interval AND a real content change are required — the interval alone
 *  must not produce a steady heartbeat of near-identical updates for a
 *  long-running subagent that has not meaningfully progressed. */
const TASK_UPDATE_TOKEN_DELTA_THRESHOLD = 500;


/** Tools whose calls take reply authority from the owning turn, so they are
 * bound through the prompt owner rather than by observation (issue #971). */
const ORIGIN_BOUND_TOOL_FQNS: ReadonlySet<string> = new Set([INTER_AGENT_TOOL_FQN, RECEIVE_HELD_INPUT_TOOL_FQN]);

export const CLAUDE_EFFORT_LEVELS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly EffortLevel[];

/** Status fields available before the Claude SDK starts.
 *  The CLI uses this for the initial idle state_change so ADR-0034's
 *  first-envelope capability contract does not depend on SDK init. Effort
 *  starts true because the adapter accepts set_effort; once the catalog is
 *  available #statusExt narrows it for models without effort support. */
export function initialStatusExt(): Record<string, unknown> {
  return {
    engine: "claude-code",
    session_capabilities: {
      supports_attachments: true,
      supports_user_input_dialog: true,
      supports_model_switch: true,
      supports_effort_switch: true,
      supports_session_reset: true,
      session_reset_modes: ["new", "clear"],
      supports_context_usage: true,
      supports_permission_mode_switch: true,
    },
    models: claudeBootstrapCatalog(),
  };
}

/** Init-time bounded retry delay for `#refreshContextUsageForInit` (ADR-0040,
 *  phase-21). Small backoff so a transient SDK control-request race at
 *  session init settles quickly, keeping the retry window well under a first
 *  user turn. Exported so tests can inspect without duplicating the constant. */
export const CONTEXT_INIT_RETRY_DELAY_MS = 100;

/** Context-usage share (percent) at or above which the wrapper tells the
 *  agent ONCE per context epoch that recovery is available (phase-28 B1,
 *  #158 決定 P3; threshold revised 70 -> 60 by issue #162 P4). The hybrid
 *  split: the wrapper does the machine judgement, the agent decides whether
 *  to act. Deliberately a constant — a config field would have to travel
 *  through WrapperConfig in @kaoiro/protocol, and Phase B is scoped to close
 *  inside the wrapper. TODO(#158 Phase C or a follow-up): make configurable
 *  once operators want per-agent thresholds.
 *
 *  NOTE (issue #162 Q2): this currently has the same numeric value as
 *  CONTEXT_WORK_BUDGET_DEFAULT_PERCENT, but they are distinct concepts. This
 *  threshold decides when to offer recovery; the work-budget constant chooses
 *  a soft token denominator. Never derive either constant from the other. */
export const CONTEXT_NOTICE_THRESHOLD_PERCENT = 60;

/** Default soft work budget, as a share of the SDK-reported context window
 * (issue #254). The runner can override it through
 * `context_work_budget_percent`; deriving the token denominator from the live
 * model window makes 1M- and 200k-token models comparable.
 *
 * NOTE (issue #162 Q2): this currently has the same numeric value as
 * CONTEXT_NOTICE_THRESHOLD_PERCENT, but they are distinct concepts. The
 * notice threshold decides when to offer recovery; this value chooses a soft
 * work-budget denominator. Never derive either constant from the other. */
export const CONTEXT_WORK_BUDGET_DEFAULT_PERCENT = 60;

/** How many context readings a freshly-opened epoch may take before the
 *  threshold notice is re-enabled regardless of the numbers (phase-28 BR
 *  MF1-R). This is the liveness half of the settling gate: the magnitude
 *  test can miss its window entirely, so something bounded has to end the
 *  suppression or a legitimate warning is lost for the rest of the epoch.
 *
 *  3 was chosen against Track S, which saw exactly ONE stale reading after a
 *  boundary — the refresh the boundary itself kicks. That leaves a full turn
 *  of margin beyond the observed behaviour while capping a false notice at
 *  "one turn late", the direction that costs an approval dialog rather than
 *  a missed warning. */
export const CONTEXT_EPOCH_SETTLE_READINGS = 3;

/** The turn injected when usage first crosses the threshold in an epoch.
 *  Wording is load-bearing (P3: context anxiety): it states the fact, names
 *  the one action available, explicitly removes urgency, and promises not to
 *  repeat — an agent told "you are running out" every turn starts optimizing
 *  for the meter instead of the work. */
function contextBudgetFor(
  usedTokens: number,
  maxTokens: number,
  configuredPercent: number | undefined,
): ContextBudgetExt {
  const budgetPercent =
    configuredPercent ?? CONTEXT_WORK_BUDGET_DEFAULT_PERCENT;
  // A token denominator must remain positive even for an anomalously tiny
  // SDK window plus a valid fractional config (e.g. max=1, budget=1%).
  const work_budget_tokens = Math.max(
    1,
    Math.round((maxTokens * budgetPercent) / 100),
  );
  return {
    work_budget_tokens,
    work_budget_percentage: Math.round(
      (usedTokens / work_budget_tokens) * 100,
    ),
  };
}

function contextNoticeText(
  usedTokens: number,
  maxTokens: number,
  usedPercentage: number,
  contextBudget: ContextBudgetExt,
): string {
  return (
    `[kaoiro] Context usage: ${usedTokens} tokens — raw context window: ` +
    `${usedPercentage}% (${usedTokens}/${maxTokens} tokens); work budget: ` +
    `${contextBudget.work_budget_percentage}% ` +
    `(${usedTokens}/${contextBudget.work_budget_tokens} tokens). If you ` +
    "judge that headroom is starting to limit " +
    "the work, you can call request_compact to ask the operator to approve " +
    "compacting it. There is no need to act now — finish what you are " +
    "doing and decide at a natural break, or ignore this if the remaining " +
    "room is enough. This notice is not repeated until the next compaction " +
    "or conversation reset."
  );
}

export function receiptRootClockPaused(kind: "resume" | "fold" | "cut", native: boolean, foreign: boolean): boolean {
  return native || (kind === "resume" && foreign);
}

/** The turn injected once a `request_compact` `resume_prompt` reservation
 *  fires on `compact_boundary` (ADR-0055, phase-33 Stage A). The prefix is a
 *  FIXED literal — matching the `/compact` MUST just above it in the spec —
 *  so the only agent-authored text in the injected turn is `resumePrompt`
 *  itself, appended verbatim and unparsed. Two things the prefix has to
 *  state (docs/reference/inter-agent/session-tools.md "resume_prompt の発火規約"): where the
 *  note came from (this agent's own past self, not the operator or another
 *  agent), and that resuming is not urgent (P3 register, same as
 *  `contextNoticeText` above) — a demand to "resume immediately at full
 *  speed" would be exactly the kind of pressure #158 P3 already rejected for
 *  the threshold notice, and there is no reason resume_prompt should differ. */
export function resumeInjectionText(resumePrompt: string): string {
  return (
    "[kaoiro] Compaction has finished. Before requesting it, you left " +
    "yourself the resume note below (via request_compact's resume_prompt) " +
    "to pick up where you left off. There is no need to resume at full " +
    "speed right away — get your bearings first, then continue at " +
    "whatever pace the current state actually calls for.\n\n" +
    resumePrompt
  );
}

/** `session_lifecycle` event kinds this host can produce (ADR-0055,
 *  phase-33 Stage B; protocol.md "session_lifecycle"). Server-produced
 *  kinds (disconnected / reconnecting / reconnected / session_reset_*)
 *  are merged into the same timeline server-side and never appear here. */
export type SessionLifecycleKind =
  | "compacting"
  | "compact_boundary"
  | "compact_failed"
  | "resume_reserved"
  | "resume_fired"
  | "threshold_notice"
  | "conversation_reset";

/** `session_lifecycle`'s `trigger` field, present only for
 *  `compact_boundary` (ADR-0055 phase-33 Stage B, director裁定 2026-08-31):
 *  `"request_compact"` when the host's own FIFO reservation queue had an
 *  entry for this boundary (Stage A's delivery semantics ARE the ground
 *  truth for this label — see `#resolveCompactTrigger`); otherwise the
 *  SDK's own `compact_metadata.trigger` verbatim (`"sdk_auto"` for
 *  `"auto"`, `"manual"` for an operator-typed `/compact` or any other
 *  non-request_compact manual trigger the SDK cannot further
 *  distinguish); omitted when neither is determinable. */
export type SessionLifecycleTrigger = "request_compact" | "sdk_auto" | "manual";

// PermissionDecision / QuestionDecision moved to @kaoiro/agent-common with
// the brokers (phase-13); re-exported here so the host's public surface is
// unchanged.
export type {
  PermissionDecision,
  QuestionDecision,
} from "@kaoiro/agent-common";

/** Why native continuations closed for the rest of a host lifetime. */
export type NativeUnavailableReason =
  | "session_or_path_changed"
  | "evidence_unreadable"
  | "tool_session_mismatch"
  | "acquisition_failed"
  | "dispatch_evidence_unreadable"
  | "terminal_origin_conflict";

export function nativeUnavailableMessage(reason: NativeUnavailableReason): string {
  return `[kaoiro] native continuations are unavailable for the rest of this wrapper lifetime (${reason}): ` +
    "task and subagent completion reports cannot send; ordinary input continues; " +
    "relaunch the wrapper to restore native coordination";
}

/** The `UserPromptSubmit` prompt the pinned CLI (2.1.358) gives for array
 * content with two or more text blocks: the text blocks in order, joined by a
 * newline, the whole trimmed. Undefined for any other content, which keeps the
 * per-block rule. */
export function renderedTextPrompt(content: SDKUserMessage["message"]["content"]): string | undefined {
  if (typeof content === "string") return undefined;
  const texts = content.flatMap(block => block.type === "text" ? [block.text] : []);
  return texts.length >= 2 ? texts.join("\n").trim() : undefined;
}

interface YieldCutReservation {
  ownerToken: string;
  sessionId: string;
  query: Query;
  generation: string;
}

export interface AgentHostOptions {
  recovery?: RecoveryReporter;
  nativeContinuations?: boolean;
  nativeReplyBasis?: ReplyBasis;
  /** Called once when native continuations close for the rest of this
   *  lifetime because their evidence failed while no native turn held a
   *  lease. Ordinary input continues. */
  onNativeUnavailable?: (info: { reason: NativeUnavailableReason }) => void;
  deliveryPolicy?: DeliveryPolicyController;
  /** Invoked on every state transition with the common envelope. */
  onState: (envelope: Envelope) => void;
  /**
   * Invoked with each relayed log / result envelope (the agent's reply
   * stream, protocol.md / ADR-0012). Separate from onState so a
   * reply does not trip state-driven logic (e.g. close-on-waiting_input).
   * Omitted = replies are not relayed.
   */
  onLog?: (envelope: Envelope) => void;
  /** Invoked with each subagent/workflow task lifecycle envelope (issue
   *  #170, ADR-0019 F2 / ADR-0047 F1). Separate from onLog/onState — a
   *  dedicated envelope type per ADR-0019 F2, so it must not ride either
   *  existing channel. Omitted = task envelopes are not emitted (unit
   *  tests only; production always wires it). */
  onTask?: (envelope: Envelope) => void;
  /** Invoked for each `session_lifecycle` event this host produces (ADR-0055,
   *  phase-33 Stage B — compaction start/complete/failed, resume
   *  reserved/fired, threshold-notice firing, conversation_reset). `at` is
   *  this host's own observation timestamp, not a server receipt time.
   *  Fire-and-forget by design (no reply, no peer notification) — omitted =
   *  events are not reported (unit tests only; production always wires it). */
  onSessionLifecycle?: (
    kind: SessionLifecycleKind,
    trigger: SessionLifecycleTrigger | undefined,
    at: string,
  ) => void;
  /** Invoked immediately before #input() yields an accepted wrapper turn to
   * the SDK. This is the actual SDK-turn start: a turn waiting in #queue has
   * not started and must not consume watchdog budget (issue #238). */
  onTurnStart?: (info: {
    turnToken: string;
    conversationIds: readonly string[];
    kind?: "wrapper_input" | "sdk_notification";
  }) => void;
  /** Confirms that a wrapper input reached the SDK's pre-model prompt hook. */
  onPromptAdmitted?: (turnToken: string) => void;
  /** Phase-2 receipt decisions are made only by the trusted prompt hook. */
  onPushedInputDecision?: (decision: {
    kind: "fold" | "root" | "unknown";
    pushKind: "fold" | "cut";
    turnToken?: string;
    reason?: string;
    envelopes: readonly Envelope[];
    ticketValues: readonly string[];
  }) => void;
  phase2RootScheduling?: () => boolean;
  answerSlot?: OperatorAnswers;
  pendingReceiptRootTimeoutMs?: number;
  resumeReceiptMaxWaitMs?: number;
  /** Lower bound of a resume note's idle budget, which is
   *  `max(pendingReceiptRootTimeoutMs, this)`. The CLI can take more than two
   *  seconds to read the note after compaction (issue #1158). Absent or
   *  invalid falls back to 30 seconds. */
  resumeReceiptIdleFloorMs?: number;
  /** Synchronous final check before an input is yielded to the SDK. Undefined
   * keeps the queued input; null consumes it without starting a turn. */
  prepareInput?: (turnToken: string) => { text: string; conversationIds: readonly string[] } | null | undefined;
  /** Invoked for each real SDK stream frame while a wrapper-fed turn is
   * active. It deliberately excludes server instructions and wrapper-local
   * timers: only SDK output is evidence that the blocked SDK turn progressed
   * (issue #238). */
  onTurnProgress?: (info: { turnToken: string }) => void;
  /** Invoked when a permission or question wait of this turn ended, whatever
   * ended it. {@link AgentHost.hasOpenWait} tells whether another is open. */
  onTurnWaitEnded?: (info: { turnToken: string }) => void;
  /** Invoked for an SDK ResultMessage, alongside (not instead of) onLog's
   *  result envelope (issue #127; extended issue #211 段階3 direction 2 for
   *  coalescing), OR for a stream-end cancellation of an accepted wrapper
   *  turn that never reached such a ResultMessage. `conversationIds` is the
   *  inter-agent conversation(s) that turn's injection came from (the value passed as
   *  send()'s third argument for that turn) — empty for an ordinary
   *  operator-instruction turn, one entry for an ordinary inter-agent turn,
   *  MULTIPLE entries when several same-peer pending messages were coalesced
   *  into this one turn — must-fix 1: turn-scoped, so the CLI never resolves
   *  a conversation the current turn was not actually answering. `error` is
   *  present only when the turn ended with is_error=true: `reason` is the
   *  SDK's terminal_reason when reported, `detail` mirrors the turn's
   *  error_detail. The CLI feeds `error` into the shared inter-agent error
   *  classifier and resolves exactly this turn's conversation(s) via
   *  InterAgentTool#resolveTurnEnd — on error, EVERY conversationId in the
   *  list gets its own peer_error notice (the wrapper cannot tell which one
   *  message in a coalesced batch caused the failure). Omitted = no notice
   *  is ever emitted (unit tests only — production always wires it).
   *
   *  `cancellation` is present only for the latter case. `started=false`
   *  means the token was still in the host queue; it is a settlement notice,
   *  not an SDK turn boundary. Consumers which require a real SDK boundary
   *  (for example session-reset coordination) must act only when it is
   *  absent. */
  onTurnEnd?: (info: {
    /** Opaque generation identity for the exact queued SDK turn. Omitted
     * only for an SDK result that arrived without a wrapper-fed input. */
    turnToken?: string;
    kind?: "wrapper_input" | "sdk_notification";
    conversationIds: readonly string[];
    error?: { reason?: string; detail?: string };
    cancellation?: { kind: "stream_eof" | "watchdog_fail_stop" | "admission_fail_stop" | "receipt_timeout_fail_stop"; started: boolean };
  }) => void;
  /** Invoked when the inactivity watchdog's abort grace expires, or when the
   * watchdog detects a token-attribution invariant failure. The host stops
   * admitting future turns, cancels every never-started queue entry, but
   * intentionally retains the current active token: without a
   * ResultMessage/EOF its terminal outcome is not attributable. */
  onWatchdogFailStop?: (info: {
    /** Present when AgentHost still knows the current active token. */
    turnToken?: string;
    conversationIds: readonly string[];
    attribution: "exact" | "unattributed";
  }) => void;
  /** An SDK result cannot be assigned to the live wrapper input after a
   * competing notification prompt was rejected without a result origin. */
  onAdmissionFailStop?: (info: { turnToken?: string; conversationIds: readonly string[] }) => void;
  /** Invoked exactly once after the host has terminally settled every turn it
   *  accepted (including queued cancellations). It runs before the CLI closes
   *  its ServerLink, so ownership layers outside AgentHost can synchronously
   *  settle work that was accepted but had not reached the host queue yet and
   *  enqueue its terminal notices (issue #236). This callback does not await
   *  transport delivery; link shutdown may instead leave the server's
   *  disconnected notice as the recipient-visible fallback. */
  onHostEnd?: (info: {
    kind: "stream_eof" | "closed_before_query";
    error: { reason?: string; detail?: string };
  }) => void;
  /** Serialises a wrapper-initiated injection behind everything already
   *  queued (phase-28 BR MF2). cli.ts owns one promise chain for operator
   *  instructions, inter-agent deliveries and the B2 `/compact`; the B1
   *  threshold notice must ride the same chain or it can reach the SDK input
   *  stream ahead of a turn that was queued first. `task` re-checks its own
   *  preconditions when the chain reaches it, so a queue this deep is free to
   *  delay it arbitrarily. Omitted = the task runs inline (unit tests,
   *  embedders); production always wires it. */
  enqueueInjection?: (task: () => Promise<void>) => Promise<void>;
  /** Invoked when wrapper rejects an individual upload (file-upload spec /
   *  ADR-0025 F9). Omitted = rejections are not relayed (validation still
   *  runs, the message just does not leave the host). */
  onAttachRejected?: (envelope: Envelope) => void;
  /** Invoked when wrapper rejects a whole instruction (file-upload spec /
   *  ADR-0025 F9). Omitted = the message does not leave the host. */
  onInstructionRejected?: (envelope: Envelope) => void;
  /**
   * Invoked when the SDK first reports a conversation session_id, and again
   * whenever it changes (init / result, ADR-0014 phase-0). The wrapper
   * forwards it to ServerLink, which stamps it onto outgoing envelopes so the
   * server can group history by session. Omitted = the id is not reported.
   */
  onSessionId?: (sessionId: string) => void;
  /**
   * Decides a pending tool permission; its awaited duration is the
   * waiting_permission window. Defaults to deny (fail-closed) when omitted.
   */
  decidePermission?: (
    toolName: string,
    input: Record<string, unknown>,
    remember?: PendingPermissionExt["remember"],
  ) => Promise<PermissionDecision> | PermissionDecision;
  /**
   * Decides a pending AskUserQuestion (ADR-0027); its awaited duration is the
   * waiting_question window. When omitted, AskUserQuestion falls through to
   * decidePermission (allow/deny) — the pre-#78 behaviour.
   */
  decideQuestion?: (
    questions: Question[],
  ) => Promise<QuestionDecision> | QuestionDecision;
  /**
   * Invalidates a decider-side request whose wait the host has abandoned
   * (issue #285). Settling the wait locally is not enough: the broker keeps
   * its registry entry until someone answers, and ADR-0022 F6 makes waiting
   * forever the default, so a late answer would clear the authoritative
   * pending record of whatever request is in flight by then.
   */
  cancelDecision?: (kind: "permission" | "question", requestId: string) => void;
  /**
   * Conversation-unit auto-allow for `send_to_agent` (issue #165, ADR-0044
   * F2 追補 — 案 B). When it returns true for the call's
   * `(conversation_id, to)` pair, `#canUseTool` allows the call without
   * invoking `decidePermission` at all — no dialog, no waiting_permission
   * transition. A different recipient on the same conversation does
   * not match. Without this hook, send calls that reach `#canUseTool`
   * go through the normal `decidePermission` path.
   */
  interAgentAutoAllow?: (conversationId: string, to: string) => boolean;
  /**
   * Extra query options (tools, allowedTools, cwd, model, …). Merged over the
   * defaults; canUseTool is reserved by the host and cannot be overridden.
   */
  queryOptions?: Partial<Options>;
  /**
   * Origin of the model resolved by the CLI at startup (ADR-0032 F4bc
   * addendum, phase-15). "launch" / "env" / "config" means the wrapper
   * received an explicit pick and keeps that source stamped even after the
   * SDK confirms the value; leave undefined when no explicit pick was made
   * so #applyInitMeta stamps "default" on the first init report.
   */
  modelSource?: ModelSource;
  /** Origin of an explicit startup effort. Undefined means SDK default. */
  effortSource?: ModelSource;
  /**
   * Resume snapshot from the server (ADR-0014 F1 追補, phase-15 D8): the
   * "last effective" resolved values captured before this relaunch. Only
   * set on a resume launch; absent on a fresh spawn. When set, the host
   * stamps ext.resume_snapshot and ext.resume_drift on every state_change
   * alongside ext.effective.
   */
  resumeSnapshot?: ResolvedSnapshotExt;
  /**
   * Persona personality prompt appended to the SDK systemPrompt via the
   * preset's `append` field (persona-personality-injection spec /
   * ADR-0029). Composed server-side (personality + common footer) and
   * delivered over the WS handshake; cli.ts awaits it and threads it in
   * here. Omitted = no `append` field is emitted (defensive default;
   * production always supplies it).
   */
  appendSystemPrompt?: string;
  /**
   * Delay Query construction until the first queued user turn. Production
   * idle-wait wrappers enable this so model / effort controls selected from
   * a fresh AgentDetail become first-Query Options instead of racing an SDK
   * control request whose initialization also waits for that first turn.
   */
  deferQueryUntilFirstInput?: boolean;
  /** SDK query() factory; injectable for tests. Defaults to the real SDK. */
  queryFn?: typeof query;
  /** Null disables the wrapper-owned CLI SIGKILL deadline in process tests. */
  childKillDeadlineMs?: number | null;
  /** Injectable short-lived catalog probe (ADR-0039 F9 v2 = 藤 review D1b).
   *  Called by `refreshCatalogFor()` when `#query` is null (fresh idle).
   *  Defaults to the real child-subprocess probe shared with runner. */
  probeFn?: (deps?: ProbeSpawnDeps) => Promise<ProbeOutcome>;
  /** ISO-8601 timestamp source; injectable for tests. */
  now?: () => string;
  /** Wall-clock epoch-ms source for the pending_uploads TTL GC sweep,
   *  injectable for tests. Defaults to `Date.now`. */
  nowMs?: () => number;
  /** Diagnostic sink for fail-visible anomalies that must not silently
   *  vanish but also must not corrupt derived state (issue #170, こはく
   *  指示 2026-08-09 — an unrecognized `task_*` subtype/status, or a
   *  `task_progress`/`task_notification` for a task_id this host never
   *  saw `task_started` for). Injectable for tests. Defaults to
   *  `writeRedactedStderr`, mirroring `IaSidecar`'s `warn` option
   *  (@kaoiro/agent-common). */
  warn?: (message: string) => void;
}

/** One queued SDK input together with its immutable correlation metadata.
 * Keeping this as one record — rather than parallel queues plus a mutable
 * "current" tag — prevents an eager SDK input pull from retagging an earlier
 * turn before its result is observed (issue #236). */
interface QueuedTurn {
  kind?: "wrapper_input";
  message: SDKUserMessage;
  turnToken: string;
  conversationIds: readonly string[];
  inputSource?: "operator" | "peer" | "synthetic";
  urgent?: boolean;
  inputEnvelopes?: readonly Envelope[];
  operatorFolded?: boolean;
  turnOriginUncertain?: boolean;
  resumeId?: string;
  questionId?: string;
  /** issue #1564: an assistant, tool-result or stream frame arrived while this
   *  turn was the active one. Frames cannot be attributed to a root, so any
   *  such frame keeps #raiseSendingAfterShownResult off (conservative). */
  modelFrameSeen?: boolean;
  /** issue #1564: interrupt() ran while this turn was active. The control ACK
   *  does not close the turn, so a later success result must not read as
   *  resumed work. */
  interrupted?: boolean;
}

interface PushedReceipt {
  policyRevision?: number;
  foldId: string;
  digest: string;
  sessionId: string;
  generation: string;
  query: Query;
  eligibleOwner: string;
  ownerPromptId: string;
  kind: "fold" | "cut";
  message: SDKUserMessage;
  envelopes: readonly Envelope[];
  ticketValues: readonly string[];
  conversationIds: readonly string[];
  operatorInput?: boolean;
  written: boolean;
}

interface ResumeReceipt {
  kind: "resume";
  foldId: string;
  digest: string;
  sessionId: string;
  generation: string;
  query: Query;
  written: true;
  turn: QueuedTurn;
  deadline: number;
}

interface NotificationTurn {
  kind: "sdk_notification";
  turnToken: string;
  conversationIds: readonly [];
  promptId: string;
}

interface NotificationCandidate {
  sessionId: string;
  taskId: string;
  toolUseId?: string;
  taskType: string;
  status: string;
  outputFile?: string;
  summary: string;
  timeout: ReturnType<typeof setTimeout> | null;
}

/** A task whose completion may become a notification prompt. `runId` ties
 * later frames to this run; `background` is true once the task runs in the
 * background, from its start or from a later promotion. Records belong to
 * the host's current session: a frame naming another session clears them
 * before any task frame is applied. */
interface TaskRecord {
  runId?: string;
  taskType: "local_bash" | "local_agent" | "local_workflow";
  background: boolean;
}

const MAX_TASK_RECORDS = 64;

interface ForeignOccupancy {
  /** null while only root frames (no prompt hook) evidence the interval. */
  promptId: string | null;
}

interface RetiredResult {
  sessionId: string;
  resultIndex: number;
  /** Canonical fingerprint of the terminal's native identity. */
  identity: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** What makes a result the same terminal: its UUID, its complete origin (peer
 * sender and hand-back flags included) and its outcome. An unchanged UUID
 * does not make conflicting native fields identical. */
function resultIdentity(message: SDKMessage): string {
  if (message.type !== "result") return "";
  return canonicalJson([message.uuid, message.origin ?? null, message.subtype, message.is_error, message.terminal_reason ?? null]);
}

const MAX_RETIRED_RESULTS = 64;

interface ParsedNotification {
  taskId: string;
  toolUseId?: string;
  status: string;
  outputFile?: string;
  outputFilePresent: boolean;
  summary?: string;
  result?: string;
}

function parseNotificationPrompt(prompt: string): ParsedNotification[] | null {
  const blocks = [...prompt.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)];
  if (blocks.length === 0 || blocks.length > 16 || prompt.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, "").trim()) return null;
  const field = (body: string, name: string): string | undefined => {
    const matches = [...body.matchAll(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, "g"))];
    return matches.length === 1 ? matches[0]![1] : undefined;
  };
  const parsed = blocks.map(([, body]) => {
    const outputFileTags = [...body!.matchAll(/<\s*\/?\s*output-file\b/gi)];
    const outputFileMatches = [...body!.matchAll(/<output-file>([\s\S]*?)<\/output-file>/g)];
    const outputFilePresent = outputFileTags.length > 0;
    const outputFileValid = !outputFilePresent ||
      (outputFileTags.length === 2 && outputFileMatches.length === 1 && !!outputFileMatches[0]![1]);
    return {
      taskId: field(body!, "task-id"),
      toolUseId: field(body!, "tool-use-id"),
      status: field(body!, "status"),
      outputFile: outputFileMatches[0]?.[1],
      outputFilePresent,
      outputFileValid,
      summary: field(body!, "summary"),
      result: field(body!, "result"),
    };
  });
  if (parsed.some((item) => !item.taskId || !item.status || !item.outputFileValid)) return null;
  return parsed as ParsedNotification[];
}

function xmlEscape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** The CLI XML-escapes `&`, `<` and `>` in a notification's summary and
 * Agent result, but not in its IDs or output file. The prompt value is never
 * decoded: it must equal the SDK's raw text or that text escaped once. */
function notificationTextMatches(trusted: string, shown: string | undefined): boolean {
  return shown !== undefined && (shown === trusted || shown === xmlEscape(trusted));
}

/** A completion summary may also be shown in the CLI's shortened form, which
 * is escaped after it is shortened. */
function notificationSummaryMatches(trusted: string, shown: string | undefined): boolean {
  return notificationTextMatches(trusted, shown) || shown === xmlEscape(shortenNativeSummary(trusted));
}

/**
 * Hosts a single agent session. `run` drives the message loop until the input
 * stream is closed; `send` feeds follow-up turns, `interrupt` stops the current
 * one. State derivation is funneled through one synchronous apply step, so the
 * message loop and the permission callback never interleave mid-update.
 */
/** Every window a `rate_limit_event` can name. Usage-scoped rows never write
 *  or remove one of these keys. The Record type turns a new SDK value into a
 *  type error until it is listed here. */
const EVENT_OWNED_WINDOWS: ReadonlySet<string> = new Set(Object.keys({
  five_hour: true,
  seven_day: true,
  seven_day_opus: true,
  seven_day_sonnet: true,
  seven_day_overage_included: true,
  overage: true,
} satisfies Record<NonNullable<SDKRateLimitInfo["rateLimitType"]>, true>));

/** A usage-scoped row becomes a window only when its name is one word of
 *  ASCII letters and digits. The name is never rewritten, so two names cannot
 *  merge into one key, and `seven_day_` plus 22 characters stays within the
 *  32-byte window key of the directory projection (issue #1090). */
const SCOPED_WINDOW_NAME = /^[A-Za-z][A-Za-z0-9]{0,21}$/;

/** Waits before the second and the third usage read of an idle start (issue
 *  #2246). One rule for every failure: a timeout can hide an HTTP 429 too, and
 *  after that the CLI itself does not ask again for 300 s. */
const STARTUP_READ_GAPS_MS = [6 * 60_000, 20 * 60_000] as const;

/** Converts one `/usage` window (0..100 percent, ISO 8601 reset) to the
 *  `ext.rate_limits` convention (0..1, Unix seconds). An unusable field is
 *  omitted; undefined when neither field is usable. */
function usageWindowValue(
  reported: { utilization?: unknown; resets_at?: unknown },
): { utilization?: number; resets_at?: number } | undefined {
  const utilization =
    typeof reported.utilization === "number" &&
    Number.isFinite(reported.utilization) &&
    reported.utilization >= 0 &&
    reported.utilization <= 100
      ? reported.utilization / 100
      : undefined;
  const parsedReset =
    typeof reported.resets_at === "string"
      ? Date.parse(reported.resets_at)
      : Number.NaN;
  const resets_at = Number.isFinite(parsedReset)
    ? Math.floor(parsedReset / 1000)
    : undefined;
  if (utilization === undefined && resets_at === undefined) return undefined;
  return {
    ...(utilization === undefined ? {} : { utilization }),
    ...(resets_at === undefined ? {} : { resets_at }),
  };
}

export class AgentHost implements EngineAdapter {
  readonly #config: WrapperConfig;
  /** Last-applied display_name sync revision (issue #187 段階3, D15,
   *  renamed issue #209 D19/D23). Starts at 0 to match the baseline
   *  `AgentDirectory` gives a freshly-spawned agent (never renamed), so
   *  the join-time sync for a never-renamed agent is correctly a no-op
   *  (0 <= 0) rather than a spurious re-emit. See `renameDisplayName`
   *  for the comparison this guards. */
  #displayNameRevision = 0;
  readonly #options: AgentHostOptions;
  readonly #deliveryPolicy: DeliveryPolicyController;
  readonly #queryFn: typeof query;
  readonly #probeFn: (deps?: ProbeSpawnDeps) => Promise<ProbeOutcome>;
  readonly #now: () => string;
  readonly #nowMs: () => number;
  readonly #receiptNow: () => number;
  /** setInterval handle for the TTL GC sweep, cleared in close(). null
   *  between construction and run() (sweep doesn't start until run). */
  #gcTimer: ReturnType<typeof setInterval> | null = null;

  readonly #queue: QueuedTurn[] = [];
  readonly #pushedQueue: PushedReceipt[] = [];
  /** Operator pushes that no prompt hook has settled as a fold or a root. */
  readonly #unreadPushes = new Map<string, PushMark | undefined>();
  /** Operator instructions in #queue when the host first closed. A wait that
   *  the close ends can still take one out of the queue, to no reader. */
  #unsentInstructions: number | null = null;
  #pendingPushedReceipt: PushedReceipt | ResumeReceipt | null = null;
  readonly #receiptWaiters = new Set<() => void>();
  #yieldCutReservation: YieldCutReservation | null = null;
  readonly #mcpCalls = new Map<string, YieldCutReservation>();
  readonly #mcpWaiters = new Set<() => void>();
  readonly #hostRunGeneration = randomUUID();
  #pendingRootDeadline: number | null = null;
  #pendingRootRemaining: number | null = null;
  #pendingRootTimer: ReturnType<typeof setTimeout> | null = null;
  #resumeResetGeneration = 0;
  #resumeBoundaryWaiters = new Set<() => void>();
  #terminalReduction: { done: Promise<void>; finish: () => void } | null = null;
  #receiptTimeoutCount = 0;
  #notificationClockPauses = 0;
  #urgentRootStreak = 0;
  readonly #foldsUsedByTurn = new Map<string, number>();
  /** The one SDK input currently awaiting its terminal result or explicit
   * abort. #input() will not yield another queued input until this becomes
   * null, applying wrapper-side backpressure to the SDK's eager pull. */
  #activeTurn: QueuedTurn | NotificationTurn | null = null;
  #nativeRegistry: ContinuationRegistry | undefined;
  #nativeProofs: ContinuationProofs | undefined;
  #nativeReader: NativeTranscriptReader | undefined;
  #nativeUnavailable: NativeUnavailableReason | null = null;
  #nativeEpoch = 0;
  #pendingNative: { promptId: string; sessionId: string; prompt: string; basis: DetachedReplyBasis; controller: AbortController; claimsLive: () => boolean } | undefined;
  readonly #nativeCallDeadlines = new Map<string, {
    deadline: number;
    origin?: ReplyOrigin;
  }>();
  readonly #nativeLeases = new Map<string, { anchor: NativeAnchor; origin: Record<string, unknown>; sources: ReadonlyArray<{ taskId: string; runId: string }>; epoch: number }>();
  readonly #notificationCandidates = new Map<string, NotificationCandidate>();
  /** null without native continuations, where the candidates above wait. */
  readonly #notificationWait: NotificationWait | null;
  readonly #taskRecords = new Map<string, TaskRecord>();
  #taskRecordsFullWarned = false;
  readonly #promptOwners = new Map<string, { sessionId: string; token: string; kind: "wrapper_input" | "sdk_notification"; tainted?: boolean; transcriptPath?: string }>();
  readonly #retiredPromptIds = new Set<string>();
  #turnBoundaryNotify: (() => void) | null = null;
  #notify: (() => void) | null = null;
  #answerLast = false;
  #closed = false;
  /** A fail-stop blocks future admission while preserving an active token
   * whose result cannot safely be assigned to it. */
  #admissionFailStopped = false;
  #unattributedTerminalFrozen = false;
  /** Set when the host saw more than one root interval it cannot tell apart
   * (a fresh-ID root prompt hook while an owner or a foreign occupancy is
   * live). While set, no terminal may settle or release anything. Lives on
   * the live interval, so it is cleared with it. */
  #intervalAmbiguous = false;
  /** The one session the live interval (wrapper turn, admitted notification
   * turn or foreign occupancy) belongs to: the host's known session when the
   * interval opened, else the first session any hook or frame names. Later
   * evidence is checked against it, never used to replace it; null only while
   * the interval has produced no evidence at all. */
  #intervalSession: string | null = null;
  /** A root interval the host cannot name the opener of (for example a
   * hand-back turn). It holds the input barrier and grants no send
   * authority. Mutually exclusive with #activeTurn. */
  #foreignOccupancy: ForeignOccupancy | null = null;
  /** Highest result_index seen in this host run; a foreign drain must exceed it. */
  #lastResultIndex: number | null = null;
  readonly #retiredResults: RetiredResult[] = [];
  #hostEnded = false;
  #query: Query | null = null;
  /** Forwarded to `Options.abortController` so `close()` and the admission
   *  and receipt-timeout fail-stops can bound the SDK's own subprocess
   *  teardown (issue #391). Constructed once per `run()` — the wrapper
   *  drives a single long-lived Query, unlike Codex's per-turn
   *  AbortController. Aborting it triggers the SDK's internal stdin-EOF ->
   *  SIGTERM after 2000ms -> SIGKILL 5000ms later escalation
   *  (`ProcessTransport.close()`; the SIGTERM was measured at 2.00s on
   *  `@anthropic-ai/claude-agent-sdk` 0.3.327, and bounded_spawn tries its
   *  own SIGKILL first); an unhandled `return` of the prompt generator alone
   *  only closes stdin, with no escalation if the child never exits on its
   *  own. */
  #abort: AbortController | null = null;
  #machine: MachineState = initialMachineState();
  /** tool_use_id -> tool_name, so a tool_result log can name its tool.
   *  Cleared each turn (every tool is settled by the result). */
  readonly #toolNames = new Map<string, string>();
  readonly #warn: (message: string) => void;

  /** task_id -> what may be sent about the task, decided at each
   *  `task_started` (issue #170, issue #805, ADR-0047 F2). `task_progress` /
   *  `task_notification` SDK messages
   *  have no `task_type` of their own (verified against the installed
   *  SDK's type declarations), so later `updated`/`completed` envelopes
   *  backfill it from here. Entries are removed once a `completed`
   *  envelope is emitted for that task_id (mirrors the +1/-1 concurrency
   *  accounting of ADR-0019 F4 — this map's size IS the count) so a
   *  long-lived session cannot grow it unbounded across many finished
   *  tasks. A `task_progress`/`task_notification` for a task_id missing
   *  here (never saw `task_started`, or already completed) is logged via
   *  `#warn` and dropped — fail-visible, never silently counted. */
  readonly #taskCache = new Map<
    string,
    Pick<TaskPayload, "task_type" | "subagent_type" | "workflow_name" | "description" | "skip_transcript">
  >();
  /** tool_use_id -> the description the agent wrote on a Bash or Monitor call,
   *  kept until a `task_started` uses it or its tool result arrives
   *  (issue #805). */
  readonly #taskCallDescriptions = new Map<string, string>();
  /** task_id -> the last EMITTED `updated` envelope's throttle inputs
   *  (issue #170, ADR-0048 F2). Absent entry = no `updated` has been
   *  emitted yet for this task_id (the next `task_progress` always
   *  emits, unthrottled). Cleared alongside `#taskCache` on `completed`. */
  readonly #taskThrottle = new Map<
    string,
    { emittedAtMs: number; totalTokens: number; lastToolName?: string }
  >();
  /** Latest Claude Code status meta (#16), stamped into state_change ext:
   *  active model, working directory, context-window usage, and per-window
   *  rate limits. All best-effort — absent until the SDK surfaces them.
   *  With an explicit #modelSource the model is the operator's pick in the
   *  spelling it was given (issue #363): it is what ext.effective, the
   *  resume snapshot and switch_error.requested carry, and no engine report
   *  rewrites it — only setModel / the persist validation do. */
  #model: string | null = null;
  /** Source of #model (ADR-0032 F4bc addendum, phase-15). Set by the
   *  constructor from options.modelSource; auto-becomes "default" when
   *  #applyInitMeta stamps a model without a prior explicit source. */
  #modelSource: ModelSource | null = null;
  /** The latest model the engine says it runs (issue #363): an init or
   *  context-usage report, or the target of a session-scope refusal
   *  fallback notice. Kept apart from #model so an explicit pick survives
   *  every report; the display-only divergence between the two is derived
   *  by #engineFallbackModel() whenever a snapshot is taken, so a catalog
   *  that lands late judges this latest report and never an earlier one. */
  #engineModel: { model: string; from_notice: boolean } | null = null;
  #effort: string | null = null;
  #effortPending: string | null = null;
  #effortLastGood: string | null = null;
  #effortLastGoodSource: ModelSource | null = null;
  #effortSource: ModelSource | null = null;
  #effortResetPending = false;
  #effortResetOnce = false;
  #switchErrorOnce: SwitchErrorExt | null = null;
  readonly #operatorSwitchedFields = new Set<keyof ResolvedSnapshotExt>();
  /** Resume snapshot (ADR-0014 F1 追補, phase-15 D8), set by the
   *  constructor from options.resumeSnapshot; null on a fresh spawn.
   *  When non-null, #statusExt emits ext.resume_snapshot + ext.resume_drift
   *  alongside ext.effective on every state_change. */
  readonly #resumeSnapshot: ResolvedSnapshotExt | null = null;
  #cwd: string | null = null;
  /** Slash commands the SDK reported at session init (#34); surfaced so the
   *  dashboard can offer `/` completion. */
  #slashCommands: string[] | null = null;
  #slashCommandsSource: SlashCommandsSource | null = null;
  /** Current Claude Code permission mode (#57). Init carries it as required;
   *  SDKStatusMessage updates it on mid-session changes (e.g. `/mode`), and
   *  so does an operator switch once the SDK accepted it.
   *  Stamped into ext.permission_mode. */
  #permissionMode: string | null = null;
  #appliedMode: PermissionMode | undefined;
  #sendApprovalEpoch = Symbol();
  readonly #pendingApprovals = new Map<string, symbol>();

  get sendApprovalEpoch(): symbol {
    return this.#sendApprovalEpoch;
  }

  takeSendApprovalEpoch(id: unknown): symbol | undefined {
    if (typeof id !== "string") return undefined;
    const epoch = this.#pendingApprovals.get(id);
    this.#pendingApprovals.delete(id);
    return epoch;
  }

  /** Fast mode state (#57) — `off` / `cooldown` / `on`. Updated from init and
   *  every result message (cooldown only ever surfaces via result). Stamped
   *  into ext.fast_mode. */
  #fastMode: string | null = null;
  /** SDK error-class string from the most recent assistant.error (issue
   *  #287), pending until the turn's result message consumes it as
   *  error_code. Set when an "assistant" event carries `error`; cleared
   *  unconditionally on the next result message (success or error) so a
   *  stale code can never leak onto an unrelated later turn. */
  #pendingAssistantErrorCode: string | undefined = undefined;
  /** Snapshot of the persisted model alias supplied at construction (spawn
   *  config / env / resume snapshot). #model tracks the *effective* value
   *  which init overwrites with what the SDK is actually running (host.ts:
   *  around L1231), so we keep the original request separately to validate it
   *  against the SDK's measured catalog once available (ADR-0037 F8). Null
   *  when no persist alias was supplied. Consumed once by the first
   *  refresh-success run of #validatePersistModelAgainstCatalog — manual
   *  refresh (refreshCatalogFor) does NOT re-seed this snapshot, which is
   *  intentional: re-validating on manual retry would suppress the
   *  legitimate first-success path when the catalog only becomes reachable
   *  after a retry. */
  #persistedModel: string | null = null;
  /** Selectable models with per-model effort levels (#54, ADR-0020). The
   *  runner/bootstrap seed is refined by the idle probe, a manual pre-Query
   *  refresh, or the live Query in increasing authority order. */
  #models: SupportedModel[];
  #modelsCatalogSource: ModelCatalogSource = "seed";
  /** True while a supportedModels() call is in flight; guards concurrent
   *  fetches triggered by overlapping init / result messages within the same
   *  turn. Cleared in finally. */
  #modelsInflight = false;
  /** Number of supportedModels() attempts made in this session (successful or
   *  failed). Compared against MAX_MODEL_REFRESH_RETRIES to enforce the F6
   *  bounded retry; incremented at each attempt (see #refreshSupportedModels
   *  for the exact contract). */
  #modelsRetryCount = 0;
  /** Once supportedModels() has resolved successfully, further fetches are
   *  suppressed for the session — the SDK's catalog is static per session
   *  (ADR-0020). Phase 18-5's manual retry resets this together with the
   *  counter to force a re-fetch. */
  #modelsSucceeded = false;
  #context: {
    used_tokens: number;
    max_tokens: number;
    used_percentage: number;
  } | null = null;
  /** In-flight guard for `#refreshContextUsage()` (ADR-0040 phase-21,
   *  藤 review turn-3 must-fix C). Concurrent triggers (init / result /
   *  model switch) coalesce; a caller that hits the guard sets
   *  `#contextRefreshPending` so a follow-up runs after the current
   *  completion, avoiding a stall until the next natural trigger. */
  #contextInflight = false;
  /** Set when a refresh call landed while another was in flight
   *  (ADR-0040 phase-21 must-fix C). The `finally` block re-kicks
   *  `#refreshContextUsage()` once so the queued caller gets serviced. */
  #contextRefreshPending = false;
  /** Monotonic generation for context refreshes (ADR-0040 phase-21,
   *  Codex pattern parallel: `#modelResolutionGeneration`). Incremented on
   *  model switch (context window semantics differ per model). A refresh's
   *  captured generation is compared against the current value on completion;
   *  a mismatch discards the result so stale data cannot overwrite a fresh
   *  post-switch snapshot. */
  #contextGeneration = 0;
  /** True once this context epoch's threshold notice has been queued
   *  (phase-28 B1). Cleared by `#invalidateContextEpoch()`, so a compaction
   *  or a conversation reset re-arms it and nothing else does — that is the
   *  whole dedup: one notice per epoch, never a per-turn nag (P3). */
  #contextNoticeSent = false;
  /** Queue token of the last threshold notice, so that the end of its epoch
   *  can take it out while it still waits in the queue (issue #2258). */
  #contextNoticeToken = "";
  /** Settling gate for a context epoch that has just opened (phase-28 BR
   *  MF1 / MF1-R). Non-null means a compaction or reset happened and
   *  `getContextUsage()` has not yet been shown to reflect it — Track S
   *  measured the call right after a boundary still reporting the PRE-compact
   *  total, and a threshold notice computed from that stale figure warns the
   *  agent about usage it just compacted away.
   *
   *  Two independent ways out, because neither alone is sound:
   *
   *  - `atOrBelow` — a reading no larger than this proves the measurement
   *    reflects the new epoch. It comes from the boundary metadata, the only
   *    authoritative statement of what the context became: `post_tokens` when
   *    the boundary reported it, otherwise `pre_tokens - 1` (anything at or
   *    above `pre_tokens` is indistinguishable from the stale reading).
   *    Null when the event carried no usable numbers at all — a
   *    `conversation_reset`, or a boundary whose metadata did not parse.
   *  - `readings` — a hard cap of `CONTEXT_EPOCH_SETTLE_READINGS`
   *    measurements. Magnitude alone cannot settle the gate: readings are
   *    discrete, so an epoch can jump from below `atOrBelow` to above it
   *    between two samples and never be seen in between (BR MF1-R). Without
   *    this cap such an epoch would be muted for its whole life. */
  #contextEpochGate: { atOrBelow: number | null; readings: number } | null =
    null;
  /** FIFO queue of `request_compact` reservations, one entry per
   *  SUCCESSFUL `/compact` it actually queued (ADR-0055, phase-33 Stage A
   *  — a singleton here would drop the 1:1 correspondence between a
   *  reservation and the specific compaction it was made for). `null`
   *  means that `/compact` carried no `resume_prompt`. Consumption:
   *  `compact_boundary` shifts the head and fires it if non-null;
   *  `compact_result:"failed"` shifts the head with no fire — the
   *  compaction never happened, but the slot must still be retired or it
   *  would fire on some LATER, unrelated boundary; `conversation_reset`
   *  discards the whole queue — every entry was written for a
   *  conversation that no longer exists. Wrapper-local memory only, per
   *  spec — a wrapper crash mid-compaction loses it, and nothing
   *  re-derives it from anywhere else. */
  readonly #resumeReservations: (string | null)[] = [];
  readonly #rateLimits = new Map<
    string,
    { status?: string; utilization?: number; resets_at?: number }
  >();
  /** Windows a native source (event or live `/usage`) has set. A startup
   *  probe reading never replaces one of them. */
  readonly #nativeWindows = new Set<string>();
  /** Usage-scoped keys and the exact `display_name` that published each. */
  readonly #scopedNames = new Map<string, string>();
  /** Scoped keys seen under two names; unpublished for the wrapper lifetime. */
  readonly #ambiguousScoped = new Set<string>();
  readonly #nativeScopedKeys = new Set<string>();
  #nativeScopedEmptySeen = false;
  #probeSettlement: Promise<void> | undefined;
  readonly #probeTasks = new Set<Promise<ProbeOutcome>>();
  readonly #startupProbeAbort = new AbortController();
  #startupReads = 0;
  #startupReadTimer: ReturnType<typeof setTimeout> | undefined;
  /** Latched by the first accepted input and by every end of the host. */
  #startupReadsOver = false;
  /** The SDK's in-stream rate_limit_event is deliberately sparse for an
   *  allowed subscription (it can carry just five_hour status + reset). The
   *  /usage control request is the authoritative complete snapshot, so
   *  coalesce concurrent event/init/result refreshes rather than issuing a
   *  control request for every message. */
  #rateLimitsInflight = false;
  #rateLimitsRefreshPending = false;
  /** Authoritative pending-permission record (ADR-0022, #59). Set by the
   *  broker via setPendingPermission() so every state_change emitted while
   *  waiting_permission carries it in ext, surviving any intermediate
   *  envelope arrival. null when no decision is in flight. */
  #pendingPermission: PendingPermissionExt | null = null;
  /** Authoritative pending-question record (ADR-0027). Question twin of
   *  #pendingPermission: set by the question broker via setPendingQuestion()
   *  so every state_change emitted while waiting_question carries it in ext.
   *  null when no question is in flight. */
  #pendingQuestion: PendingQuestionExt | null = null;
  /** Open canUseTool waits (issue #285). The SDK holds a tool call until its
   *  callback returns, so a wait must never outlive the turn that opened it:
   *  an answer arriving afterwards would re-enter a busy state that no SDK
   *  frame will ever leave. */
  readonly #turnBoundWaits = new Set<TurnBoundWait>();
  /** Whether the input barrier has ever yielded a turn to the SDK. Gates the
   *  turn-backed-state invariant so it only judges hosts that actually route
   *  their turns through #input(). */
  #everStartedTurn = false;
  /** Latest SDK conversation session id (ADR-0014 phase-0). Mirrored locally
   *  so the whoami snapshot can include it without coupling to ServerLink. */
  #sessionId: string | null = null;
  /** In-memory chunk buffers for in-flight uploads (file-upload spec /
   *  ADR-0025 F3 — pure-memory, disk-unreachable). One entry per accepted
   *  attach_open; entries are consumed when their upload_id appears in an
   *  instruction's attachment_ids. */
  readonly #pendingUploads = new Map<string, PendingUpload>();

  constructor(config: WrapperConfig, options: AgentHostOptions) {
    this.#config = config;
    this.#options = options;
    this.#notificationWait = options.nativeContinuations
      ? new NotificationWait(() => this.#rootLive(), () => this.#wakeTurnBoundary()) : null;
    this.#deliveryPolicy = options.deliveryPolicy ?? new DeliveryPolicyController();
    this.#queryFn = options.queryFn ?? query;
    this.#probeFn = options.probeFn ?? runClaudeProbe;
    this.#startupProbeAbort.signal.addEventListener(
      "abort", () => this.#endStartupReads(), { once: true });
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#nowMs = options.nowMs ?? Date.now;
    this.#receiptNow = options.nowMs ?? (() => performance.now());
    this.#warn = (message): void => {
      if (options.warn !== undefined) {
        options.warn(boundErrorDetail(message));
        return;
      }
      writeRedactedStderr(`${message}\n`);
    };
    // ADR-0039 F9 追補: prefer the runner-transported catalog so fresh
    // idle wrappers (deferQueryUntilFirstInput=true, #query still null,
    // supportedModels() unreachable) already surface a rich model +
    // effort_levels list to AgentDetail. Falls back to the bootstrap floor
    // when the spawn carried nothing (runner cache miss / cold start).
    this.#models =
      config.claude_engine_catalog !== undefined
        ? (config.claude_engine_catalog as SupportedModel[])
        : claudeBootstrapCatalog();
    // Optimistic stamp (phase-15 15-4b): surface the wrapper-known model /
    // permission_mode from the first state_change onward, before the SDK
    // init reports them. Fields the wrapper cannot know at startup
    // (fast_mode has no launch-time source; slash_commands / context /
    // rate_limits are SDK-reported only) stay null.
    this.#modelSource = options.modelSource ?? null;
    this.#effort = options.queryOptions?.effort ?? null;
    this.#effortSource = options.effortSource ?? null;
    this.#effortLastGood = this.#effort;
    this.#effortLastGoodSource = this.#effortSource;
    this.#resumeSnapshot = options.resumeSnapshot ?? null;
    if (options.queryOptions?.model !== undefined) {
      this.#model = options.queryOptions.model;
      this.#persistedModel = options.queryOptions.model;
    }
    // Phase-23 dogfood 回帰対策 (ADR-0014 F1 追補 P1「launch pin vs display
    // hint」): runner の 5-case pair rule Case 2 (source=default) は
    // config.model / config.effort を unset するので queryOptions にも
    // 届かない。しかし wrapper の display / catalog resolve には前回セッションの
    // value が必要 — resume_snapshot の (value, source="default") ペアを
    // display hint として復元し、`this.#model` / `this.#effort` に反映する。
    // explicit queryOptions/options が既に set の場合はそちらが優先。
    // Claude effort は SDK の effort enum との drift 対策として
    // CLAUDE_EFFORT_LEVELS で再 validation し、外れなら value / source
    // ともに drop + stderr warn (pair drop invariant を wrapper 境界でも維持)。
    if (this.#resumeSnapshot !== null) {
      if (
        this.#model === null &&
        this.#resumeSnapshot.model !== undefined &&
        this.#resumeSnapshot.model_source === "default"
      ) {
        this.#model = this.#resumeSnapshot.model;
        // #persistedModel は明示 spawn/env/Case3 alias の SDK-measured catalog
        // 検証用 (`#validatePersistModelAgainstCatalog` が persist_alias_unknown
        // rollback を出す)。SDK default の historical hint はその validation
        // 対象外なので null 維持 — hint が現 catalog に無いだけで
        // switch_error を出す穴を塞ぐ (藤 3 次 review R4)。
        this.#modelSource = "default";
      }
      if (
        this.#effort === null &&
        this.#resumeSnapshot.effort !== undefined &&
        this.#resumeSnapshot.effort_source === "default"
      ) {
        const hintEffort = this.#resumeSnapshot.effort;
        if ((CLAUDE_EFFORT_LEVELS as readonly string[]).includes(hintEffort)) {
          this.#effort = hintEffort;
          this.#effortLastGood = hintEffort;
          this.#effortLastGoodSource = "default";
          this.#effortSource = "default";
        } else {
          writeRedactedStderr(
            `resume: unsupported claude-code effort hint ` +
              `'${hintEffort}', dropped (value and source both)\n`,
          );
        }
      }
    }
    if (config.permission_mode !== undefined) {
      this.#permissionMode = config.permission_mode;
    }
  }

  get state(): KaoiroState {
    return this.#machine.state;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Opaque identity of the SDK turn currently executing, if any. The common
   * inter-agent tool uses this as a lease when a model sends a reply. */
  readonly toolOrigins = new ToolOrigins();

  activeInterAgentTurnToken(): string | null {
    return this.#activeTurn?.turnToken ?? null;
  }

  canPushLiveInput(reservation?: YieldCutReservation): boolean {
    return !this.#closed && !this.#admissionFailStopped &&
      this.#activeTurn !== null && this.#activeTurn.kind !== "sdk_notification" &&
      this.#query !== null && this.#sessionId !== null &&
      this.#pendingPushedReceipt === null && this.#pushedQueue.length === 0 &&
      (!this.#liveYieldCut() || this.#yieldCutReservation === reservation) &&
      [...this.#promptOwners.values()].some(owner =>
        owner.token === this.#activeTurn?.turnToken &&
        owner.sessionId === this.#sessionId && !owner.tainted);
  }

  captureLiveInputContext(ownerToken: string): { sessionId: string; query: Query } | null {
    if (this.#activeTurn?.turnToken !== ownerToken || !this.canPushLiveInput()) return null;
    return { sessionId: this.#sessionId!, query: this.#query! };
  }

  matchesLiveInputContext(ownerToken: string, context: { sessionId: string; query: Query }): boolean {
    return !this.#closed && !this.#admissionFailStopped &&
      this.#activeTurn?.turnToken === ownerToken &&
      this.#sessionId === context.sessionId && this.#query === context.query &&
      [...this.#promptOwners.values()].some(owner =>
        owner.token === ownerToken && owner.sessionId === context.sessionId && !owner.tainted);
  }

  #liveYieldCut(): boolean {
    const cut = this.#yieldCutReservation;
    return cut !== null && cut.generation === this.#hostRunGeneration &&
      this.matchesLiveInputContext(cut.ownerToken, cut);
  }

  reserveYieldCut(ownerToken: string, context: {
    sessionId: string; query: Query;
  }): YieldCutReservation | null {
    if (this.#liveYieldCut() ||
        !this.matchesLiveInputContext(ownerToken, context))
      return null;
    const cut = { ownerToken, ...context, generation: this.#hostRunGeneration };
    this.#yieldCutReservation = cut;
    return cut;
  }

  releaseYieldCut(cut: YieldCutReservation | null): void {
    if (cut !== null && this.#yieldCutReservation === cut)
      this.#yieldCutReservation = null;
    this.#wakeReceiptWaiters();
  }

  hasRunningMcp(cut: YieldCutReservation): boolean {
    return [...this.#mcpCalls.values()].some(call =>
      call.ownerToken === cut.ownerToken && call.sessionId === cut.sessionId &&
      call.query === cut.query && call.generation === cut.generation);
  }

  async waitForMcp(cut: YieldCutReservation): Promise<void> {
    if (!this.hasRunningMcp(cut)) return;
    await new Promise<void>(resolve => {
      const check = (): void => {
        if (!this.matchesLiveInputContext(cut.ownerToken, cut) ||
            !this.hasRunningMcp(cut)) {
          this.#mcpWaiters.delete(check);
          resolve();
        }
      };
      this.#mcpWaiters.add(check);
      check();
    });
  }

  #mcpAdmissionClosed(call: YieldCutReservation): boolean {
    const opening = this.#sessionId === null &&
      this.#activeTurn?.turnToken === call.ownerToken &&
      this.#query === call.query &&
      [...this.#promptOwners.values()].some(owner => !owner.tainted &&
        owner.token === call.ownerToken && owner.sessionId === call.sessionId);
    return this.#closed || this.#admissionFailStopped ||
      call.generation !== this.#hostRunGeneration ||
      (!opening && !this.matchesLiveInputContext(call.ownerToken, call)) ||
      (this.#pendingPushedReceipt?.kind === "cut" &&
        this.#pendingPushedReceipt.eligibleOwner === call.ownerToken);
  }

  #reserveMcp(input: HookInput): YieldCutReservation | null | undefined {
    if (input.hook_event_name !== "PreToolUse" || input.agent_id ||
        !input.tool_name.startsWith("mcp__") || !input.prompt_id) return;
    if (this.#retiredPromptIds.has(input.prompt_id)) return null;
    const owner = this.#promptOwners.get(input.prompt_id);
    if (!owner || owner.tainted || owner.sessionId !== input.session_id ||
        this.#activeTurn?.kind === "sdk_notification" ||
        this.#activeTurn?.turnToken !== owner.token || !this.#query) return;
    const call = { ownerToken: owner.token, sessionId: input.session_id,
      query: this.#query, generation: this.#hostRunGeneration };
    if (!this.#mcpAdmissionClosed(call))
      this.#mcpCalls.set(input.tool_use_id, call);
    return call;
  }

  hasPendingPushedReceipt(): boolean {
    return this.#pendingPushedReceipt !== null;
  }

  async waitForPushedReceipt(ownerToken: string, timeoutMs: number): Promise<boolean> {
    if (this.#pendingPushedReceipt === null) return this.#activeTurn?.turnToken === ownerToken && !this.#closed;
    return await new Promise<boolean>(resolve => {
      const finish = (ready: boolean): void => {
        clearTimeout(timer);
        this.#receiptWaiters.delete(check);
        resolve(ready);
      };
      const check = (): void => {
        if (this.#activeTurn?.turnToken !== ownerToken || this.#closed) finish(false);
        else if (this.#pendingPushedReceipt === null) finish(true);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.#receiptWaiters.add(check);
      check();
    });
  }

  #wakeReceiptWaiters(): void {
    for (const check of [...this.#receiptWaiters]) check();
    for (const check of [...this.#mcpWaiters]) check();
  }

  /** The scheduler settings this host acts on, defaults applied. */
  get foldsPerTurn(): number {
    return this.#config.folds_per_turn ?? 3;
  }

  get urgentOvertakeLimit(): number {
    return this.#config.urgent_overtake_limit ?? 2;
  }

  get pendingReceiptRootTimeoutMs(): number {
    return this.#options.pendingReceiptRootTimeoutMs ?? PENDING_RECEIPT_ROOT_TIMEOUT_MS;
  }

  get resumeReceiptMaxWaitMs(): number {
    const value = this.#options.resumeReceiptMaxWaitMs;
    return Number.isSafeInteger(value) && value! > 0 && value! <= 2_147_483_647 ? value! : 1_800_000;
  }

  get resumeReceiptIdleLimitMs(): number {
    const floor = this.#options.resumeReceiptIdleFloorMs;
    return Math.max(this.pendingReceiptRootTimeoutMs,
      Number.isSafeInteger(floor) && floor! > 0 && floor! <= 2_147_483_647 ? floor! : 30_000);
  }

  canFoldLiveInput(): boolean {
    const token = this.#activeTurn?.turnToken;
    return token !== undefined && this.canPushLiveInput() &&
      (this.#foldsUsedByTurn.get(token) ?? 0) < this.foldsPerTurn;
  }

  removeQueuedInput(turnToken: string): boolean {
    const index = this.#queue.findIndex(turn => turn.turnToken === turnToken);
    if (index < 0) return false;
    this.#queue.splice(index, 1);
    return true;
  }

  hasQueuedInput(turnToken: string): boolean {
    return this.#queue.some(turn => turn.turnToken === turnToken);
  }

  yieldEligibility(workId: string): "no_work_input" | "mixed_turn" | "continuation_turn" | null {
    const turn = this.#activeTurn;
    if (turn === null || turn.kind === "sdk_notification") return "continuation_turn";
    if (turn.inputSource === "operator" || turn.operatorFolded) return "mixed_turn";
    const linked = (turn.inputEnvelopes ?? []).map(envelope =>
      (envelope.payload as { work?: { work_id?: unknown } }).work?.work_id)
      .filter((value): value is string => typeof value === "string");
    if (!linked.includes(workId)) return "no_work_input";
    return linked.some(link => link !== workId) ? "mixed_turn" : null;
  }

  canReserveYieldOvertake(): boolean {
    return this.#urgentRootStreak < this.urgentOvertakeLimit ||
      !this.#queue.some(turn => turn.inputSource === "peer" && !turn.urgent);
  }

  pushedInputFits(text: string, envelopeCount: number): boolean {
    return envelopeCount <= MAX_COALESCED_MESSAGES && Buffer.byteLength(text, "utf8") <= MAX_COALESCED_BYTES;
  }

  pushLiveInput(options: {
    kind: "fold" | "cut";
    text: (foldId: string) => string;
    envelopes: readonly Envelope[];
    ticketValues?: readonly string[];
    conversationIds: readonly string[];
    operatorInput?: boolean;
    machineInput?: boolean;
    cutReservation?: YieldCutReservation;
  }): { kind: "pushed"; policyRevision?: number } | { kind: "declined"; reason: "local_policy_disabled" | "ineligible" } {
    if (!this.canPushLiveInput(options.kind === "cut"
      ? options.cutReservation : undefined))
      return { kind: "declined", reason: "ineligible" };
    if (options.kind === "cut" && options.cutReservation &&
        (this.#yieldCutReservation !== options.cutReservation ||
          !this.#liveYieldCut() || this.hasRunningMcp(options.cutReservation)))
      return { kind: "declined", reason: "ineligible" };
    const active = this.#activeTurn!;
    if (options.kind === "fold" && (this.#foldsUsedByTurn.get(active.turnToken) ?? 0) >= this.foldsPerTurn) return { kind: "declined", reason: "ineligible" };
    const ownerPromptId = [...this.#promptOwners].find(([, owner]) =>
      owner.token === active.turnToken && owner.sessionId === this.#sessionId && !owner.tainted)?.[0];
    if (ownerPromptId === undefined) return { kind: "declined", reason: "ineligible" };
    const foldId = randomBytes(16).toString("hex");
    const text = options.text(foldId);
    if (!text.includes(foldId)) throw new Error("pushed input lacks its receipt identifier");
    if (!this.pushedInputFits(text, options.envelopes.length)) return { kind: "declined", reason: "ineligible" };
    const policy = this.#deliveryPolicy.decision();
    if (!policy.allowed) return { kind: "declined", reason: "local_policy_disabled" };
    const message: SDKUserMessage = {
      type: "user",
      session_id: "",
      parent_tool_use_id: null,
      message: { role: "user", content: text },
      ...(options.kind === "cut" ? { priority: "now" as const } : {}),
      ...(options.machineInput ? { uuid: machineInputUuid() } : {}),
    };
    const receipt: PushedReceipt = {
      foldId,
      digest: createHash("sha256").update(text, "utf8").digest("hex"),
      sessionId: this.#sessionId!,
      generation: this.#hostRunGeneration,
      query: this.#query!,
      eligibleOwner: active.turnToken,
      ownerPromptId,
      kind: options.kind,
      message,
      envelopes: options.envelopes,
      ticketValues: options.ticketValues ?? [],
      conversationIds: options.conversationIds,
      ...(options.operatorInput === undefined ? {} : { operatorInput: options.operatorInput }),
      written: false,
      ...(policy.revision === undefined ? {} : { policyRevision: policy.revision }),
    };
    this.#pendingPushedReceipt = receipt;
    if (options.cutReservation) this.releaseYieldCut(options.cutReservation);
    if (options.kind === "fold") {
      this.#foldsUsedByTurn.set(active.turnToken, (this.#foldsUsedByTurn.get(active.turnToken) ?? 0) + 1);
      if (active.kind !== "sdk_notification") active.inputEnvelopes = [...(active.inputEnvelopes ?? []), ...options.envelopes];
      if (active.kind !== "sdk_notification" && options.operatorInput) active.operatorFolded = true;
    }
    this.#pushedQueue.push(receipt);
    if (options.operatorInput) this.#unreadPushes.set(foldId, markPush(this.#promptOwners.get(ownerPromptId)?.transcriptPath));
    writeRedactedStderr(`[kaoiro] ${JSON.stringify({ event: "claude_live_input_accepted", kind: receipt.kind,
      fold_id: receipt.foldId, policy_revision: receipt.policyRevision })}\n`);
    this.#wakeTurnBoundary();
    this.#wake();
    return { kind: "pushed", ...(policy.revision === undefined ? {} : { policyRevision: policy.revision }) };
  }

  receiptDiagnostics(): { root_hook_timeout: number; notification_clock_pauses: number } {
    return { root_hook_timeout: this.#receiptTimeoutCount, notification_clock_pauses: this.#notificationClockPauses };
  }

  /** Snapshot of the calling agent's identity and current status (used by the
   *  `mcp__kaoiro__whoami` tool, docs/reference/inter-agent/directory.md). Reads only
   *  local state — no server round-trip, since the wrapper holds the freshest
   *  view of these fields. Omits keys whose SDK has not yet reported a value
   *  so consumers can distinguish "unknown" from a stale stub. */
  statusSnapshot(): WhoamiSnapshot {
    const out: WhoamiSnapshot = {
      agent_id: this.#config.agent_id,
      persona: this.#config.persona,
      state: this.#machine.state,
      ...effectiveStatusWhoamiFields(this.#effectiveStatusSnapshot()),
    };
    if (this.#cwd !== null) out.cwd = this.#cwd;
    if (this.#sessionId !== null) out.session_id = this.#sessionId;
    // phase-28 A2 (#158): the agent's own context usage, in the same shape
    // peers already read via list_agents. Null (never fetched, or dropped by
    // a model switch) omits the key so absent keeps meaning unknown.
    if (this.#context !== null) out.context = this.#context;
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

  /** Single engine-neutral SoT for both state_change.ext and whoami (#109). */
  #effectiveStatusSnapshot(): EffectiveStatusSnapshot {
    const axes = PERMISSION_MODE_AXES[this.#permissionMode as PermissionMode];
    const fallbackModel = this.#engineFallbackModel();
    return {
      engine: "claude-code",
      // Display-only divergence (issue #363): the top-level index and whoami
      // show the engine's model; `resolved` (ext.effective, the snapshot)
      // keeps the explicit pick so a relaunch re-sends it.
      ...(fallbackModel !== null ? { displayed_model: fallbackModel } : {}),
      resolved: {
        ...(this.#model !== null ? { model: this.#model } : {}),
        ...(this.#modelSource !== null
          ? { model_source: this.#modelSource }
          : {}),
        ...(this.#effort !== null ? { effort: this.#effort } : {}),
        ...(this.#effortSource !== null
          ? { effort_source: this.#effortSource }
          : {}),
        ...(this.#permissionMode !== null
          ? { permission_mode: this.#permissionMode as PermissionMode }
          : {}),
        ...(axes === undefined ? {} : { sandbox: axes.sandbox }),
      },
      // enforcement: "mode" (ADR-0057 F4/F4c addendum) — the sandbox value
      // here is a permissionMode display projection (ADR-0033 F2), not an
      // independently enforced axis.
      ...(axes === undefined
        ? {}
        : { permission: { ...axes, enforcement: "mode" as const } }),
      ...(this.#fastMode === null ? {} : { fast_mode: this.#fastMode }),
    };
  }

  /** Enqueue a user turn for the streaming input. When `attachmentIds` are
   *  provided, the host resolves each id against pending_uploads, assembles
   *  bytes, fits to SDK and renders content blocks (file-upload spec /
   *  ADR-0025 F1 & F10), and atomically rejects the whole turn if any id is
   *  missing, incomplete, or unfittable. Successful resolution consumes the
   *  uploads. Async because the PDF fit-to-SDK pass is async; cli.ts
   *  serialises onInstruction calls through a promise chain so async render
   *  cost does not reorder concurrent instructions on the SDK queue.
   *
   *  `interAgentConversationIds` (issue #127 must-fix 1; extended issue #211
   *  段階3 direction 2) tags this specific queued turn with the inter-agent
   *  conversation(s) it was injected to answer — cli.ts passes it only from
   *  the inter-agent injection path, never for an ordinary operator
   *  instruction. A single-entry array is the ordinary (non-coalesced) case;
   *  multiple entries mean cli.ts bundled several same-peer pending messages
   *  into this one turn. `turnToken` is the opaque generation identity that
   *  owns that correlation in the CLI; ordinary callers omit it and the host
   *  creates one. Queue entry, token, and CIDs stay indivisible through the
   *  result barrier (issue #236). `machineInput` marks a text that the wrapper
   *  wrote itself, so that a restore does not show it as an instruction. */
  async send(
    text: string,
    attachmentIds?: string[],
    interAgentConversationIds?: readonly string[],
    turnToken: string = randomUUID(),
    inputPolicy?: { source: "operator" | "peer" | "synthetic"; urgent?: boolean; envelopes?: readonly Envelope[] },
    machineInput = false,
  ): Promise<void> {
    this.#assertCanQueue();

    let content: string | ContentBlock[] = text;
    if (attachmentIds && attachmentIds.length > 0) {
      if (attachmentIds.length > MAX_ATTACHMENTS_PER_INSTRUCTION) {
        // F6 cap: bounce the turn before consuming any staged upload so the
        // operator can re-pick within the limit (count_over is an atomic
        // pre-flight failure, not a partial send).
        this.#emitInstructionRejected({
          attachment_ids: attachmentIds,
          reason: "count_over",
          detail: `count=${attachmentIds.length} cap=${MAX_ATTACHMENTS_PER_INSTRUCTION}`,
        });
        return;
      }
      const resolved = this.#resolveAttachments(attachmentIds);
      if (!resolved) return; // emitInstructionRejected already fired.
      const blocks: ContentBlock[] = [];
      for (const entry of resolved) {
        const result = await renderAttachmentBlock(
          entry.meta,
          assembleBytes(entry),
        );
        if (!result.ok) {
          // Stamp the per-upload reject for ALL render-failure reasons so
          // the dashboard chip identifies which file broke, not just
          // "the turn failed" (instruction_rejected only carries the id
          // list). sdk_error covers corrupt PDFs et al., and like the
          // unfittable_* family the same bytes will fail the same way on
          // retry — so drop the entry from pending_uploads here too,
          // matching attachChunk/size_over and attachClose/failure which
          // delete on failure. Already-rendered siblings stay so the
          // operator can retry the turn without the broken file.
          this.#emitAttachRejected({
            upload_id: entry.meta.upload_id,
            reason: result.reason,
            ...(result.reason === "sdk_error"
              ? { detail: `render failed for mime=${entry.meta.mime}` }
              : {}),
          });
          this.#pendingUploads.delete(entry.meta.upload_id);
          this.#emitInstructionRejected({
            attachment_ids: attachmentIds,
            reason: result.reason,
          });
          return;
        }
        blocks.push(result.block);
      }
      // Include the matchable instruction line in the request byte budget.
      blocks.push({
        type: "text", text: text.trim() === "" ? "(attachment file only)" : text,
      });
      // Per-instruction total request size check (Stage A IN2: Anthropic's
      // 32 MB ceiling counts base64-encoded media + raw text). Run AFTER
      // each block has been fit-to-SDK so e.g. a downsized 30 MB JPEG
      // counts against the budget at its reduced size, not the raw upload.
      // No uploads consumed on overflow so the operator can re-pick a
      // smaller subset without re-uploading anything.
      const totalSize = blocks.reduce((acc, b) => acc + blockWireSize(b), 0);
      if (totalSize > TOTAL_REQUEST_BYTE_LIMIT) {
        this.#emitInstructionRejected({
          attachment_ids: attachmentIds,
          reason: "total_request_over",
          detail: `total=${totalSize} cap=${TOTAL_REQUEST_BYTE_LIMIT}`,
        });
        return;
      }
      content = blocks;
      // renderAttachmentBlock() awaits. EOF/close or another sender can
      // change the host state while it is suspended; do not consume uploads
      // or append a turn after that terminal boundary (issue #236).
      this.#assertCanQueue();
      // Consume — uploads are one-shot per instruction.
      for (const id of attachmentIds) this.#pendingUploads.delete(id);
    }

    this.#enqueueTurn({
      message: {
        type: "user",
        // Empty by design (ADR-0014 phase-0): in streaming-input mode the SDK
        // owns the conversation and issues the session id itself. We capture the
        // real id from init/result (sdkMessageToSessionId) and report it on
        // envelopes; resume targets a session via options.resume, not here.
        session_id: "",
        parent_tool_use_id: null,
        // The SDK's MessageParam accepts string | content blocks; the cast
        // narrows our local ContentBlock union to the SDK's wider shape.
        message: { role: "user", content: content as never },
        ...(machineInput ? { uuid: machineInputUuid() } : {}),
      },
      turnToken,
      conversationIds: interAgentConversationIds ?? [],
      ...(inputPolicy === undefined ? {} : {
        inputSource: inputPolicy.source,
        urgent: inputPolicy.urgent === true,
        inputEnvelopes: inputPolicy.envelopes ?? [],
      }),
    });
  }

  #enqueueTurn(turn: QueuedTurn): void {
    this.#assertCanQueue();
    this.#endStartupReads();
    this.#queue.push(turn);
    // Optimistic `sending` state (#32): raised here, where the host knows the
    // instruction was accepted, rather than waiting for an SDK message that
    // may not land until the model's first token.
    if (this.#willReachSdk(turn)) this.#apply({ kind: "user_send" });
    this.#wake();
  }

  /** A context notice can still be taken back, so only its hand-over in
   *  #input() raises `sending`. */
  #willReachSdk(turn: QueuedTurn): boolean {
    return turn.turnToken !== this.#contextNoticeToken;
  }

  /** Registers a new upload from `attach_open`; emits `attach_rejected`
   *  immediately on the in-flight cap, MIME, or size mismatch (no entry is
   *  created in that case so a subsequent attach_chunk for the same id is
   *  dropped silently). */
  attachOpen(meta: UploadMeta): void {
    if (this.#pendingUploads.size >= MAX_INFLIGHT_UPLOADS) {
      // F6 in-flight cap: refuse the open before allocating a pending entry
      // so a misbehaving client cannot exhaust pending_uploads memory by
      // opening uploads it never closes / never references.
      this.#emitAttachRejected({
        upload_id: meta.upload_id,
        reason: "count_over",
        detail: `in-flight=${this.#pendingUploads.size} cap=${MAX_INFLIGHT_UPLOADS}`,
      });
      return;
    }
    const result = validateOpen(meta);
    if (!result.ok) {
      this.#emitAttachRejected({
        upload_id: meta.upload_id,
        reason: result.reason,
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
      });
      return;
    }
    this.#pendingUploads.set(meta.upload_id, {
      meta,
      chunks: new Map(),
      sealed: false,
      accumulatedBytes: 0,
      addedAt: this.#nowMs(),
    });
  }

  /** Parses an `attach_chunk` binary payload and appends bytes to the
   *  matching pending upload, enforcing the per-upload cap incrementally
   *  (security: a misbehaving client cannot stream past meta.size or
   *  PROTOCOL_FILE_SIZE_LIMIT_BYTES). Unknown id, sealed entry, malformed header,
   *  or out-of-bounds chunk_index is dropped silently — a stray chunk
   *  after a successful attach_close or rejected open is not an error. */
  attachChunk(payload: ArrayBuffer | ArrayBufferView): void {
    let parsed;
    try {
      parsed = parseChunkPayload(payload);
    } catch {
      return;
    }
    const entry = this.#pendingUploads.get(parsed.upload_id);
    if (!entry || entry.sealed) return;
    if (parsed.chunk_index >= entry.meta.chunks) return;
    const existing = entry.chunks.get(parsed.chunk_index);
    const newTotal =
      entry.accumulatedBytes -
      (existing?.byteLength ?? 0) +
      parsed.bytes.byteLength;
    if (
      newTotal > entry.meta.size ||
      newTotal > PROTOCOL_FILE_SIZE_LIMIT_BYTES
    ) {
      this.#pendingUploads.delete(parsed.upload_id);
      this.#emitAttachRejected({
        upload_id: parsed.upload_id,
        reason: "size_over",
        detail: `accumulated=${newTotal} declared=${entry.meta.size} cap=${PROTOCOL_FILE_SIZE_LIMIT_BYTES}`,
      });
      return;
    }
    entry.chunks.set(parsed.chunk_index, parsed.bytes);
    entry.accumulatedBytes = newTotal;
  }

  /** Verifies an upload is complete (all chunks landed, assembled size
   *  matches declared); incomplete or oversize emits attach_rejected and
   *  drops the entry. On success the entry is `sealed` so post-close chunks
   *  cannot rewrite already-validated bytes. */
  attachClose(uploadId: string): void {
    const entry = this.#pendingUploads.get(uploadId);
    if (!entry) return;
    const result = validateClose(entry);
    if (!result.ok) {
      this.#pendingUploads.delete(uploadId);
      this.#emitAttachRejected({
        upload_id: uploadId,
        reason: result.reason,
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
      });
      return;
    }
    entry.sealed = true;
  }

  /** Resolves `attachment_ids` to their pending uploads, validating each
   *  that has not been sealed by attachClose. Returns the entries in caller
   *  order, or null after emitting instruction_rejected (atomic — first
   *  failure aborts the turn). */
  #resolveAttachments(ids: string[]): PendingUpload[] | null {
    const entries: PendingUpload[] = [];
    for (const id of ids) {
      const entry = this.#pendingUploads.get(id);
      if (!entry) {
        this.#emitInstructionRejected({
          attachment_ids: ids,
          reason: "timeout",
          detail: `unknown upload_id ${id}`,
        });
        return null;
      }
      // Sealed entries already passed validateClose; re-running it is
      // redundant and would scan the chunks map again for nothing.
      if (!entry.sealed) {
        const check = validateClose(entry);
        if (!check.ok) {
          this.#emitInstructionRejected({
            attachment_ids: ids,
            reason: check.reason,
            ...(check.detail !== undefined ? { detail: check.detail } : {}),
          });
          return null;
        }
      }
      entries.push(entry);
    }
    return entries;
  }

  #emitAttachRejected(payload: AttachRejectedPayload): void {
    const onReject = this.#options.onAttachRejected;
    if (!onReject) return;
    onReject(
      makeAttachRejected(
        this.#config,
        this.#machine.state,
        this.#now(),
        payload,
      ),
    );
  }

  #emitInstructionRejected(payload: InstructionRejectedPayload): void {
    const onReject = this.#options.onInstructionRejected;
    if (!onReject) return;
    onReject(
      makeInstructionRejected(
        this.#config,
        this.#machine.state,
        this.#now(),
        payload,
      ),
    );
  }

  /** Close the input stream; the session ends once the current turn drains.
   *  Clears the TTL GC interval so the host does not keep the Node event
   *  loop alive after the session has settled. */
  close(): Promise<void> {
    this.#setCompacting(false);
    this.#pendingApprovals.clear();
    this.#cancelResumeReceipt("close");
    this.#terminalReduction?.finish();
    this.#invalidateNative();
    this.toolOrigins.retire();
    if (this.#activeTurn?.kind === "sdk_notification") this.toolOrigins.retireIndependent(this.#activeTurn.turnToken);
    this.#clearNotificationCandidates();
    this.#notificationWait?.clear();
    this.#countUnsent();
    this.#closed = true;
    this.#options.answerSlot?.close();
    this.#wakeReceiptWaiters();
    this.#startupProbeAbort.abort();
    if (this.#gcTimer !== null) {
      clearInterval(this.#gcTimer);
      this.#gcTimer = null;
    }
    // If no later queued turn exists, the input iterator may close even while
    // the current SDK turn is still draining. Do not clear #activeTurn: a
    // late tool_result/result for that same turn must retain its token.
    if (this.#queue.length === 0) this.#wakeTurnBoundary();
    this.#wake();
    // issue #391: bound the SDK-managed `claude` CLI subprocess. Returning
    // the prompt generator only closes stdin, and on SDK 0.3.327 the CLI
    // stays until its background tasks end. Aborting triggers the SDK's
    // stdin-EOF -> SIGTERM -> SIGKILL escalation regardless of queue state.
    this.#abort?.abort();
    return this.settleProbes();
  }

  /** Drop pending_uploads whose age exceeds PENDING_UPLOAD_TTL_MS
   *  (file-upload spec F13), emitting attach_rejected{reason="timeout"}
   *  for each so the dashboard chip surfaces the drop. Called by the
   *  setInterval started in run() and exposed for tests to trigger
   *  deterministically without waiting on a real timer. */
  tickGC(): void {
    const cutoff = this.#nowMs() - PENDING_UPLOAD_TTL_MS;
    for (const [uploadId, entry] of this.#pendingUploads) {
      if (entry.addedAt < cutoff) {
        this.#emitAttachRejected({
          upload_id: uploadId,
          reason: "timeout",
          detail: `ttl exceeded (added_at=${entry.addedAt} cutoff=${cutoff})`,
        });
        this.#pendingUploads.delete(uploadId);
      }
    }
  }

  /** Interrupt the current turn (streaming-input control request) AND
   *  drop any uploads still resident in pending_uploads, emitting
   *  `attach_rejected{reason="interrupted"}` per dropped id (file-upload
   *  spec F11). Operates even when no turn is in progress: an interrupt
   *  with staged uploads but no live SDK call clears the wrapper-side
   *  build-up so the operator can rebuild from scratch instead of
   *  inheriting half-staged state. With no pending uploads the loop is a
   *  no-op, preserving the legacy interrupt-only behaviour. */
  async interrupt(): Promise<void> {
    const interrupted = this.#activeTurn;
    if (interrupted !== null && interrupted.kind !== "sdk_notification") interrupted.interrupted = true;
    for (const wait of this.#turnBoundWaits) {
      if (wait.owner !== null && wait.owner === interrupted?.turnToken) wait.interruptRequested = true;
    }
    const control = this.#nativeRegistry?.beginInterrupt();
    this.#pendingNative?.controller.abort();
    this.toolOrigins.retire();
    if (this.#activeTurn?.kind === "sdk_notification") this.toolOrigins.retireIndependent(this.#activeTurn.turnToken);
    this.#clearNotificationCandidates();
    for (const uploadId of this.#pendingUploads.keys()) {
      this.#emitAttachRejected({
        upload_id: uploadId,
        reason: "interrupted",
      });
    }
    this.#pendingUploads.clear();
    try {
      await this.#query?.interrupt();
      if (control !== undefined) this.#nativeRegistry?.endInterrupt(control, true);
    } catch (error) {
      if (control !== undefined) this.#nativeRegistry?.endInterrupt(control, false);
      throw error;
    }
    // The control ACK precedes the buffered ResultMessage. The active turn
    // and input barrier remain owned until that message or stream EOF.
  }

  async stopTask(taskId: string): Promise<void> {
    this.#nativeRegistry?.stopTask(taskId);
    await this.#query?.stopTask(taskId);
  }

  /** Whether this exact turn waits for the operator, for the turn watchdog.
   * A wait that an interrupt should already have ended does not count; one
   * that opened after the request does. */
  hasOpenWait(turnToken: string): boolean {
    for (const wait of this.#turnBoundWaits) {
      if (wait.owner === turnToken && !wait.interruptRequested) return true;
    }
    return false;
  }

  /** Requests an interrupt only when this exact watchdog token still owns the
   * SDK input barrier. The control ACK is deliberately not a terminal event:
   * a buffered ResultMessage must still settle this token before another turn
   * can begin (issue #236 / #238). */
  requestInterruptForTurn(turnToken: string): boolean {
    if (this.#activeTurn?.turnToken !== turnToken || this.#admissionFailStopped) {
      return false;
    }
    void this.interrupt().catch((err: unknown) => {
      this.#warn(`[kaoiro] watchdog interrupt request failed: ${String(err)}`);
    });
    return true;
  }

  /** Closes admission after an exact active token survived both the
   * inactivity limit and interrupt grace. Never settle #activeTurn here: in
   * the absence of a ResultMessage/EOF, attributing an outcome to it would be
   * a correctness bug. The CLI receives a distinct callback to stop its
   * unstarted coordinator work and escalate to the operator (issue #238). */
  failStopTurnForWatchdog(turnToken: string): boolean {
    const activeTurn = this.#activeTurn;
    if (
      activeTurn?.turnToken !== turnToken ||
      this.#admissionFailStopped ||
      this.#hostEnded
    ) {
      return false;
    }
    return this.#failStopForWatchdog(activeTurn, "exact");
  }

  /** Fallback for a watchdog correlation invariant failure. It must not
   * guess that the stale watched token is still active; use the host's
   * current token if there is one, otherwise freeze all admission without an
   * ownership claim (issue #238 must-fix 1). */
  failStopForWatchdogAttributionUnknown(): boolean {
    if (this.#admissionFailStopped || this.#hostEnded) return false;
    return this.#failStopForWatchdog(this.#activeTurn, "unattributed");
  }

  #failStopForWatchdog(
    activeTurn: QueuedTurn | NotificationTurn | null,
    attribution: "exact" | "unattributed",
  ): boolean {
    const detail = attribution === "exact"
      ? "turn watchdog interrupt grace expired; host admission stopped pending operator recovery"
      : "turn watchdog token attribution unavailable; host admission stopped pending operator recovery";
    return this.#failStopAdmission(activeTurn, detail, "watchdog_fail_stop", () => {
      this.#options.onWatchdogFailStop?.({
        ...(activeTurn === null ? {} : { turnToken: activeTurn.turnToken }),
        conversationIds: activeTurn?.conversationIds ?? [],
        attribution,
      });
    });
  }

  /** Fail-stop at a terminal that cannot be attributed. The live owner, if
   * any, keeps its token until teardown; with none, the null-capable
   * primitive is used directly. */
  #failStopLive(detail: string): void {
    if (this.#admissionFailStopped) return;
    const activeTurn = this.#activeTurn;
    this.#unattributedTerminalFrozen = true;
    this.#warn(`[kaoiro] ${detail}`);
    this.#failStopAdmission(activeTurn, detail, "admission_fail_stop", () => {
      this.#options.onAdmissionFailStop?.({
        ...(activeTurn === null ? {} : { turnToken: activeTurn.turnToken }),
        conversationIds: activeTurn?.conversationIds ?? [],
      });
    });
  }

  /** issue #1564: records that the active wrapper root reached the model. The
   * adapter's own notion of model activity (assistant, tool_result) plus a raw
   * stream_event, which the adapter maps to no state change. */
  #noteModelFrame(message: SDKMessage, events: readonly AdapterEvent[]): void {
    const turn = this.#activeTurn;
    if (turn === null || turn.kind === "sdk_notification") return;
    if (isChildFrame(message)) return;
    if (message.type === "stream_event" || events.some(event => event.kind === "assistant" || event.kind === "tool_result")) {
      turn.modelFrameSeen = true;
    }
  }

  /** issue #1564: every `user_send` this change adds goes through here, so the
   * closed-host exclusion exists once. `user_send` is inert unless the machine
   * is at rest, and #apply already withholds it after a fail-stop (which also
   * sets #closed). A host that ended on stream EOF reads no more messages and
   * yields no more roots, so no sibling check is needed. */
  #raiseSending(): void {
    if (this.#closed) return;
    this.#apply({ kind: "user_send" });
  }

  /** issue #1564 (Q1): the reducer has already turned a shown-only success
   * result into done / waiting_input, so a wrapper root that has not reached
   * the model yet would read at rest and its next init would derive idle.
   * Excluded: an error result, a root that saw a frame or was interrupted, and
   * a root with a live permission or question wait. */
  #raiseSendingAfterShownResult(result: ResultPayload): void {
    const turn = this.#activeTurn;
    if (result.is_error === true || turn === null || turn.kind === "sdk_notification" ||
        turn.modelFrameSeen === true || turn.interrupted === true) return;
    for (const wait of this.#turnBoundWaits) if (wait.owner === turn.turnToken) return;
    this.#raiseSending();
  }

  /** A busy root frame with no owner and no hook seen is still a root interval
   * the host cannot name. Child frames never establish one. Evaluated before
   * #apply so the establishing frame's own busy state is already backed. */
  #observeRootFrame(message: SDKMessage, events: readonly AdapterEvent[], knownBeforeFrame: string | null): void {
    if (this.#activeTurn !== null || this.#foreignOccupancy !== null || !this.#everStartedTurn ||
        this.#closed || events.length === 0) return;
    if (message.type !== "assistant" && message.type !== "user") return;
    if (message.parent_tool_use_id !== null) return;
    let machine = this.#machine;
    for (const event of events) machine = stepState(machine, event).next;
    if (!TURN_BACKED_STATES.has(machine.state)) return;
    const sessionId = sdkMessageToSessionId(message) ?? this.#sessionId;
    if (sessionId === null) return;
    this.#beginForeignOccupancy(null, sessionId, knownBeforeFrame);
  }

  #openInterval(known: string | null = this.#sessionId): void {
    this.#nativeRegistry?.tick(true);
    this.#notificationWait?.sync();
    this.#intervalSession = known;
  }

  /** A session claim made inside a live interval is checked against its
   * binding. A conflict is kept as interval ambiguity and settles nothing;
   * it never re-binds and never picks a side. */
  #noteIntervalSession(id: string | null): void {
    if (id === null || (this.#activeTurn === null && this.#foreignOccupancy === null)) return;
    if (this.#intervalSession === null) this.#intervalSession = id;
    else if (id !== this.#intervalSession) this.#intervalAmbiguous = true;
  }

  #matchRetiredResult(message: SDKMessage): "none" | "duplicate" | "conflict" {
    if (message.type !== "result" || typeof message.result_index !== "number") return "none";
    const record = this.#retiredResults.find(item =>
      item.sessionId === message.session_id && item.resultIndex === message.result_index);
    if (record === undefined) return "none";
    return record.identity === resultIdentity(message) ? "duplicate" : "conflict";
  }

  #isPeerResult(message: SDKMessage): boolean {
    const turn = this.#activeTurn;
    return message.type === "result" && message.origin === undefined &&
      turn !== null && turn.kind !== "sdk_notification" &&
      turn.inputSource === "peer" && !turn.operatorFolded && !turn.interrupted &&
      !turn.turnOriginUncertain && this.#pendingPushedReceipt === null &&
      this.#foreignOccupancy === null && !this.#intervalAmbiguous &&
      !this.#unattributedTerminalFrozen &&
      this.#matchRetiredResult(message) === "none" &&
      this.#resultIndexAdvances(message) &&
      [...this.#promptOwners.values()].some(owner =>
        owner.kind === "wrapper_input" && !owner.tainted &&
        owner.token === turn.turnToken && owner.sessionId === message.session_id);
  }

  /** The run's index boundary only moves up: a stale result must not lower it. */
  #noteResultIndex(message: SDKMessage): void {
    if (message.type === "result" && typeof message.result_index === "number" &&
        (this.#lastResultIndex === null || message.result_index > this.#lastResultIndex)) {
      this.#lastResultIndex = message.result_index;
    }
  }

  /** A result under a live interval (owner or occupancy) must carry an index
   * above every one seen in this run. */
  #resultIndexAdvances(message: SDKMessage): boolean {
    if (message.type !== "result") return true;
    const index = message.result_index;
    return typeof index === "number" && (this.#lastResultIndex === null || index > this.#lastResultIndex);
  }

  /** The only exit of a foreign occupancy: a result whose session and index
   * the caller has already validated. The result is displayed but settles no
   * admitted token. */
  #drainForeignOccupancy(message: SDKMessage, result: ResultPayload): void {
    this.#nativeRegistry?.tick(false);
    const occupancy = this.#foreignOccupancy!;
    if (message.type !== "result") return;
    this.#setCompacting(false);
    this.#emitResult(result, sdkMessageToCost(message));
    this.#retiredResults.push({ sessionId: message.session_id, resultIndex: message.result_index!, identity: resultIdentity(message) });
    if (this.#retiredResults.length > MAX_RETIRED_RESULTS) this.#retiredResults.shift();
    if (occupancy.promptId !== null) this.#retiredPromptIds.add(occupancy.promptId);
    this.#foreignOccupancy = null;
    this.#resumePendingRootClock();
    this.#intervalAmbiguous = false;
    for (const candidate of this.#notificationCandidates.values()) this.#armNotificationCandidate(candidate);
    this.#notificationWait?.sync();
    this.#wakeTurnBoundary();
  }

  #countUnsent(): void {
    this.#unsentInstructions ??= this.#queue.filter(turn =>
      turn.inputSource === "operator" && turn.questionId === undefined).length;
  }

  /** Tells the operator about instructions that the CLI ended without reading. */
  #reportUnread(): void {
    try {
      const unread = (this.#unsentInstructions ?? 0) +
        [...this.#unreadPushes].filter(([id, mark]) => !pushWasRead(id, mark)).length;
      this.#unreadPushes.clear();
      if (unread === 0) return;
      this.#emitResult({ is_error: true, error_summary: `The agent process ended, and ${unread === 1 ? "an instruction" : `${unread} instructions`} ` +
        "you sent may not have reached the model. Check the last reply, and send it again if it still applies." }, null);
    } catch {
      // The rest of the cleanup must run, and a stream error must stay the one reported.
      try { this.#warn("[kaoiro] could not report unread operator instructions"); } catch { /* nothing left to tell */ }
    }
  }

  #failStopAdmission(
    activeTurn: QueuedTurn | NotificationTurn | null,
    detail: string,
    cancellationKind: "watchdog_fail_stop" | "admission_fail_stop" | "receipt_timeout_fail_stop",
    onFreeze: () => void,
  ): boolean {
    this.#cancelResumeReceipt("admission_fail_stop");
    this.#terminalReduction?.finish();
    this.#invalidateNative();
    this.#setCompacting(false);
    this.#admissionFailStopped = true;
    this.#countUnsent();
    this.#closed = true;
    this.#options.answerSlot?.close();
    this.#wakeReceiptWaiters();
    // The terminal owner remains unresolved, but its send authority must end now.
    this.toolOrigins.freeze();
    this.#clearNotificationCandidates();
    this.#notificationWait?.clear();
    this.#startupProbeAbort.abort();
    if (this.#gcTimer !== null) {
      clearInterval(this.#gcTimer);
      this.#gcTimer = null;
    }
    // Withdraw before the error envelope so it carries a cleared ext rather
    // than advertising a dialog this host will never act on again (#285).
    this.#abandonTurnBoundWaits(activeTurn?.turnToken);
    this.#machine = initialMachineState("error");
    this.#emitState("error");

    // These turns have not reached #input(), so exact cancellation is safe.
    // The active token remains held until an attributable terminal boundary
    // or stream teardown; it must never move to a later generation.
    const queuedTurns = this.#queue.splice(0);
    const error = { detail };
    for (const turn of queuedTurns) {
      this.#options.onTurnEnd?.({
        turnToken: turn.turnToken,
        conversationIds: turn.conversationIds,
        error,
        cancellation: { kind: cancellationKind, started: false },
      });
    }
    onFreeze();
    this.#wakeTurnBoundary();
    this.#wake();
    // Closing the input alone leaves the CLI alive while a background task
    // runs, so this wrapper never exits and the runner never relaunches it.
    // The watchdog fail-stop writes a blocked recovery checkpoint and is left
    // to the operator, so it keeps the CLI.
    if (cancellationKind !== "watchdog_fail_stop") this.#abort?.abort();
    return true;
  }

  /** Switch the model for subsequent turns (#54, ADR-0020). `value` accepts
   *  either a supportedModels alias (e.g. "opus[1m]", "sonnet", "default")
   *  or its resolved canonical ID. Input representation is preserved: the
   *  exact string received is sent to the SDK and stored in #model; catalog
   *  lookup only determines the compatible effort domain. Next-message
   *  granularity — the active turn is unaffected. Before run(), buffers that
   *  same string into the first Query's Options. */
  async setModel(value: string): Promise<void> {
    const current = this.#query;
    const nextModels = this.#findPinnedCatalogEntries(value);
    const nextEffortLevels = this.#effortLevelsForCatalogEntries(nextModels);
    const invalidEffort =
      this.#effort !== null &&
      nextModels.length > 0 &&
      !nextEffortLevels.includes(this.#effort as EffortLevel);
    // Before run(), commit into the fields used to construct query Options.
    // This closes the fresh-idle race where the dashboard can send set_model
    // after the CLI's idle announce but before #query exists.
    if (current === null) {
      if (nextModels.length === 0) {
        this.#switchErrorOnce = {
          kind: "model",
          requested: value,
          reason: "model_catalog_unavailable",
        };
        this.#emitState(this.#machine.state);
        throw new Error(`unknown bootstrap model: ${value}`);
      }
      this.#model = value;
      this.#modelSource = "config";
      // An explicit pick supersedes any SDK-side divergence (issue #363);
      // the next init / usage report is judged against the new pick.
      this.#engineModel = null;
      this.#operatorSwitchedFields.add("model");
      this.#operatorSwitchedFields.add("model_source");
      if (invalidEffort) {
        this.#effort = null;
        this.#effortSource = null;
        this.#effortLastGood = null;
        this.#effortLastGoodSource = null;
        this.#operatorSwitchedFields.add("effort");
        this.#operatorSwitchedFields.add("effort_source");
        this.#effortResetOnce = true;
      }
      this.#switchErrorOnce = null;
      this.#emitState(this.#machine.state);
      return;
    }
    if (invalidEffort) {
      this.#effortPending = null;
      this.#effortResetPending = true;
      this.#effortResetOnce = true;
      this.#emitState(this.#machine.state);
    }
    let modelApplied = false;
    try {
      await current.setModel(value);
      modelApplied = true;
      this.#model = value;
      this.#modelSource = "config";
      // An explicit pick supersedes any SDK-side divergence (issue #363);
      // the next init / usage report is judged against the new pick.
      this.#engineModel = null;
      this.#operatorSwitchedFields.add("model");
      this.#operatorSwitchedFields.add("model_source");
      // Invalidate the cached context snapshot AS SOON AS the model has been
      // applied on the SDK side (ADR-0040 phase-21, 藤 review turn-5 must-fix
      // R1). Different Claude models can have different context windows
      // (opus[1m] vs sonnet), so the previous percentage is stale the moment
      // setModel resolves. If we deferred this bump past the effort_reset
      // step, an applyFlagSettings reject would throw before it landed —
      // leaving #context pointing at the old model's window while the SDK
      // is already on the new one. Bump the generation FIRST so any
      // in-flight refresh's captured generation mismatches on completion
      // and its pre-switch result is discarded.
      this.#contextGeneration += 1;
      this.#context = null;
      if (invalidEffort) {
        // SDK 0.3.187: null clears the flag layer; undefined is dropped by
        // JSON serialisation and would silently leave the old effort active.
        await current.applyFlagSettings({ effortLevel: null });
        this.#effort = null;
        this.#effortSource = null;
        this.#effortLastGood = null;
        this.#effortLastGoodSource = null;
        this.#effortResetPending = false;
        this.#operatorSwitchedFields.add("effort");
        this.#operatorSwitchedFields.add("effort_source");
      }
      this.#switchErrorOnce = null;
      this.#emitState(this.#machine.state);
      void this.#refreshContextUsage();
    } catch (error) {
      this.#effortResetPending = false;
      this.#switchErrorOnce = {
        kind: modelApplied && invalidEffort ? "effort" : "model",
        requested: modelApplied && invalidEffort ? "default" : value,
        reason:
          modelApplied && invalidEffort
            ? "effort_reset_failed"
            : "control_rejected",
        ...(modelApplied && invalidEffort && this.#effort !== null
          ? { rolled_back_to: this.#effort }
          : {}),
      };
      this.#emitState(this.#machine.state);
      // R1: model apply が成功していれば context refresh を kick する。
      // 失敗 path (effort_reset_failed) の envelope は switch_error 経由で
      // 旧 context を絶対に含まない (#context は既に null 済) — ここでの
      // refresh kick が新 model の値を後続 state_change に届ける。
      // setModel 自体 reject (modelApplied=false) の場合は SDK model 変化
      // していないため refresh 不要 (二重 refresh 防止)。
      if (modelApplied) {
        void this.#refreshContextUsage();
      }
      throw error;
    }
  }

  /** Switch the reasoning effort for subsequent turns (#54, ADR-0020) via the
   *  apply_flag_settings control request. `level` arrives as a wire string
   *  (an effort_levels entry); symmetric with setModel, the SDK is the
   *  validator. The persisted Settings.effortLevel type stops at "xhigh", but
   *  the runtime accepts the full domain including "max" (#54 実機検証;
   *  docs/reference/engines/claude-events.md model/effort 検証メモ), so the cast widens it
   *  deliberately. Next-message granularity. */
  async setEffort(level: string): Promise<void> {
    const validationReason = this.#effortCatalogError(level);
    if (validationReason !== null) {
      this.#switchErrorOnce = {
        kind: "effort",
        requested: level,
        reason: validationReason,
      };
      this.#emitState(this.#machine.state);
      throw new Error(`claude-code: effort rejected locally: ${validationReason}`);
    }

    const current = this.#query;
    if (current === null) {
      this.#effort = level;
      this.#effortSource = "config";
      this.#effortLastGood = level;
      this.#effortLastGoodSource = "config";
      this.#operatorSwitchedFields.add("effort");
      this.#operatorSwitchedFields.add("effort_source");
      this.#switchErrorOnce = null;
      this.#emitState(this.#machine.state);
      return;
    }
    this.#effortPending = level;
    this.#effortResetPending = false;
    this.#emitState(this.#machine.state);
    try {
      await current.applyFlagSettings({
        effortLevel: level as "low" | "medium" | "high" | "xhigh",
      });
      this.#effort = level;
      this.#effortSource = "config";
      this.#effortLastGood = level;
      this.#effortLastGoodSource = "config";
      this.#effortPending = null;
      this.#operatorSwitchedFields.add("effort");
      this.#operatorSwitchedFields.add("effort_source");
      this.#switchErrorOnce = null;
      this.#emitState(this.#machine.state);
    } catch (error) {
      this.#effort = this.#effortLastGood;
      this.#effortSource = this.#effortLastGoodSource;
      this.#effortPending = null;
      this.#switchErrorOnce = {
        kind: "effort",
        requested: level,
        reason: "control_rejected",
        ...(this.#effortLastGood === null
          ? {}
          : { rolled_back_to: this.#effortLastGood }),
      };
      this.#emitState(this.#machine.state);
      throw error;
    }
  }

  async setPermission(_selection: PermissionSelection): Promise<void> {
    throw new Error("claude-code: sandbox/network switching is unsupported");
  }

  /** Switch the permission mode for subsequent turns (#58). Two paths:
   *  - No query yet (`#query` null): seeds the initial mode used at SDK
   *    open. Server's after-join push lands here, before the first turn.
   *  - MID-session: forwards to `query.setPermissionMode`. The reported mode
   *    changes only once the SDK accepted, so no envelope claims a mode that
   *    it may still refuse (e.g. a switch INTO bypassPermissions when the
   *    session was not opened with allowDangerouslySkipPermissions).
   *    A refusal is published through the one-shot switch error. */
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    const query = this.#query;
    if (!query) return this.#reportPermissionMode(mode);
    const before = this.#permissionMode ?? "default";
    try {
      await query.setPermissionMode(mode);
    } catch (err) {
      // Closing rejects every open request; that is not a refusal.
      if (!this.#closed) {
        const current = this.#permissionMode ?? this.#appliedMode;
        this.#switchErrorOnce = {
          kind: "permission_mode",
          requested: mode,
          reason: "control_rejected",
          ...(current === undefined ? {} : { rolled_back_to: current }),
        };
        this.#emitState(this.#machine.state);
      }
      throw err;
    }
    // A status echo can precede success, and requests can overlap.
    if (mode !== before || mode !== this.#appliedMode) {
      this.#sendApprovalEpoch = Symbol();
    }
    this.#appliedMode = mode;
    this.#reportPermissionMode(mode);
  }

  /** Publishes a changed mode at once: an idle session can otherwise sit
   *  indefinitely before its next envelope. Before run() the CLI's first
   *  idle envelope carries the value. */
  #reportPermissionMode(mode: string): void {
    if (mode === this.#permissionMode) return;
    this.#permissionMode = mode;
    if (this.#gcTimer !== null) {
      this.#emitState(this.#machine.state);
    }
  }

  /** Applies a `display_name_sync` push (issue #209 D22) through this
   *  one call (issue #187 段階3, renamed from `renamePersona`
   *  in issue #209 D19/D23): the server's authoritative current display
   *  name, sent on every join (fresh AND reconnect, D14 acceptance 1)
   *  and on a live `rename_agent`.
   *
   *  `revision` is a monotonic per-agent_id counter
   *  (`AgentDirectory.rename/2`); a push whose revision is not STRICTLY
   *  newer than the last one applied is dropped. This is what makes the
   *  method safe to call with pushes arriving in EITHER order — the
   *  cases that matter are a stale relay from an out-of-order broadcast
   *  (D15: two `rename_agent` calls racing on the server can complete
   *  their broadcasts in either order), and a join-time sync that simply
   *  confirms the name this session already has (revision unchanged —
   *  no re-emit needed).
   *
   *  Only `display_name` is mutable here — `persona.id` / `name` /
   *  `sprite_set` and the injected personality prompt stay fixed for the
   *  session's lifetime (ADR-0029 F9, ADR-0030 D2 — issue #209 removed
   *  the D2 carve-out this method used to require by moving the mutable
   *  field OUT of `persona` entirely). Re-emits `state_change`
   *  immediately rather than waiting for the next natural turn event,
   *  because an idle/waiting_input session can otherwise sit
   *  indefinitely before its next envelope (D14 acceptance 2). */
  renameDisplayName(displayName: string, revision: number): void {
    if (revision <= this.#displayNameRevision) return;
    this.#displayNameRevision = revision;
    this.#config.display_name = displayName;
    this.#emitState(this.#machine.state);
  }

  /** Receives the pending-permission record from the broker (ADR-0022).
   *  Called synchronously inside the decider before #canUseTool transitions
   *  the state machine, so the resulting state_change(waiting_permission)
   *  carries ext.pending_permission directly; called again with null on
   *  resolve / timeout / close so the next state_change(tool_running) has
   *  a cleared ext. No envelope is emitted here — the next #apply does it. */
  setPendingPermission(pending: PendingPermissionExt | null): void {
    this.#pendingPermission = pending;
  }

  /** Question twin of setPendingPermission (ADR-0027): the question broker
   *  stamps the pending-question record so the state_change(waiting_question)
   *  carries ext.pending_question, and clears it on resolve / cancel / close. */
  setPendingQuestion(pending: PendingQuestionExt | null): void {
    this.#pendingQuestion = pending;
    const turn = this.#activeTurn;
    if (pending && turn && turn.kind !== "sdk_notification") {
      turn.turnOriginUncertain = true;
    }
  }

  /** Updates #cwd from a CwdChanged hook (#64) so the next state_change
   *  stamps the new path into ext.cwd. Mirrors the pending_permission
   *  piggyback (ADR-0022): no envelope is emitted here — the next #apply
   *  carries it. cwd changes always happen mid-turn (Bash `cd`) and are
   *  followed by another state transition, so a same-turn re-emit would
   *  only add a duplicate state_change without surfacing the change sooner. */
  #applyCwdChanged(input: HookInput): void {
    const cwd = cwdChangedHookToCwd(input);
    if (cwd !== null) this.#cwd = cwd;
  }

  #recordTaskStart(message: SDKTaskStartedMessage): void {
    // Only the admission path without native continuations reads the records.
    if (this.#options.nativeContinuations) return;
    let background: boolean;
    let taskType: TaskRecord["taskType"];
    if (message.task_type === "local_bash" || message.task_type === "local_agent") {
      taskType = message.task_type;
      background = message.is_backgrounded === true;
    } else if (message.task_type === "local_workflow") {
      // The SDK sends no is_backgrounded for workflows, which launch in the
      // background; one launched by a subagent never reaches the root prompt.
      if (message.is_backgrounded === false || message.parent_task_id !== undefined) return;
      taskType = message.task_type;
      background = true;
    } else {
      return;
    }
    const existing = this.#taskRecords.get(message.task_id);
    if (existing) {
      if (existing.runId === message.run_id) {
        existing.background ||= background;
        return;
      }
      // Run ids of one task sort in the order the runs opened; an older or
      // one-sided run id cannot replace the current run.
      if (existing.runId === undefined || message.run_id === undefined || message.run_id <= existing.runId) return;
    } else if (this.#taskRecords.size >= MAX_TASK_RECORDS) {
      if (!this.#taskRecordsFullWarned) {
        this.#taskRecordsFullWarned = true;
        this.#warn(`[kaoiro] task record limit reached; task_id=${message.task_id} is not tracked for notifications`);
      }
      return;
    }
    this.#taskRecords.set(message.task_id, {
      ...(message.run_id !== undefined ? { runId: message.run_id } : {}),
      taskType,
      background,
    });
  }

  /** Applies a move to or from the background, measured only for Bash. */
  #recordTaskUpdate(message: SDKTaskUpdatedMessage): void {
    const backgrounded = message.patch.is_backgrounded;
    if (typeof backgrounded !== "boolean") return;
    const record = this.#taskRecords.get(message.task_id);
    if (!record || record.taskType !== "local_bash" || record.runId !== message.run_id) return;
    record.background = backgrounded;
  }

  #deleteTaskRecord(taskId: string): void {
    this.#taskRecords.delete(taskId);
    this.#taskRecordsFullWarned = false;
  }

  #rememberNotification(message: SDKMessage): void {
    if (this.#options.nativeContinuations || message.type !== "system" || message.subtype !== "task_notification") return;
    const record = this.#taskRecords.get(message.task_id);
    // A notification from another run leaves the current run's record in
    // place for its own notification.
    if (!record || record.runId !== message.run_id) return;
    this.#deleteTaskRecord(message.task_id);
    if (!record.background) return;
    if (this.#notificationCandidates.size >= 16) return;
    const taskId = message.task_id;
    const previous = this.#notificationCandidates.get(taskId);
    if (previous?.timeout) clearTimeout(previous.timeout);
    const candidate: NotificationCandidate = {
      sessionId: message.session_id,
      taskId,
      ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
      taskType: record.taskType,
      status: message.status,
      ...(message.output_file ? { outputFile: message.output_file } : {}),
      summary: message.summary,
      timeout: null,
    };
    this.#notificationCandidates.set(taskId, candidate);
    if (this.#activeTurn === null && this.#foreignOccupancy === null) this.#armNotificationCandidate(candidate);
  }

  #armNotificationCandidate(candidate: NotificationCandidate): void {
    if (candidate.timeout) return;
    candidate.timeout = setTimeout(() => {
      if (this.#notificationCandidates.get(candidate.taskId) !== candidate) return;
      this.#notificationCandidates.delete(candidate.taskId);
      this.#wakeTurnBoundary();
    }, 10_000);
  }

  /** The native registry already tells a background run from a foreground one. */
  #waitForNotification(message: SDKMessage): void {
    if (!this.#notificationWait || message.type !== "system" || message.subtype !== "task_notification") return;
    const run = this.#nativeRegistry?.source(message.task_id);
    if (run?.background && run.runId === message.run_id) this.#notificationWait.completed(run.taskId, run.runId);
  }

  #clearNotificationCandidates(): void {
    for (const candidate of this.#notificationCandidates.values()) if (candidate.timeout) clearTimeout(candidate.timeout);
    this.#notificationCandidates.clear();
    this.#taskRecords.clear();
    this.#taskRecordsFullWarned = false;
    this.#wakeTurnBoundary();
  }

  async *#fenceTerminals(messages: AsyncIterable<SDKMessage>): AsyncGenerator<SDKMessage> {
    for await (const message of messages) {
      let reduction: { done: Promise<void>; finish: () => void } | null = null;
      if (message.type === "result") {
        let finish!: () => void;
        reduction = { done: new Promise<void>(resolve => { finish = resolve; }), finish: () => finish() };
        this.#terminalReduction = reduction;
      }
      // Iteration resumes only after the complete reducer, including its awaits
      // and early continues. A hook may wait only for this already-received frame.
      try { yield message; }
      finally { reduction?.finish(); this.#terminalReduction = null; }
    }
  }

  #recordResume(receipt: ResumeReceipt, event: string, detail: Record<string, unknown> = {}): void {
    const text = JSON.stringify({ event, receipt_id: receipt.foldId, turn_token: receipt.turn.turnToken,
      ...detail, generation: receipt.generation, submitted: true,
      active_turn_token: this.#activeTurn?.turnToken, foreign_prompt_id: this.#foreignOccupancy?.promptId,
      active_prompt_ids: [...this.#promptOwners].filter(([, owner]) => owner.token === this.#activeTurn?.turnToken).map(([id]) => id),
      occupancy_kind: this.#activeTurn?.kind ?? (this.#foreignOccupancy ? "foreign" : "none"),
      pause_count: this.#notificationClockPauses, total_limit_ms: this.resumeReceiptMaxWaitMs,
      elapsed_ms: this.#receiptNow() - receipt.deadline + this.resumeReceiptMaxWaitMs });
    writeRedactedStderr(`[kaoiro][claude-code-receipt] ${text}\n`);
    this.#emitLog({ kind: "system", text });
  }

  #finishResumeReceipt(receipt: ResumeReceipt, event: string, detail: Record<string, unknown> = {}): void {
    this.#recordResume(receipt, event, detail);
    this.#pendingPushedReceipt = null;
    this.#clearPendingRootClock();
    this.#wakeReceiptWaiters();
    this.#wakeTurnBoundary();
    this.#wake();
  }

  #cancelResumeReceipt(reason: string): void {
    const receipt = this.#pendingPushedReceipt;
    if (receipt?.kind === "resume") this.#finishResumeReceipt(receipt, "resume_receipt_cancelled", { reason });
  }

  #rejectResumeReceipt(receipt: ResumeReceipt, reason: string, detail: Record<string, unknown> = {}): void {
    this.#finishResumeReceipt(receipt, "resume_receipt_rejected", { ...detail, reason });
    this.#unattributedTerminalFrozen = true;
    this.#failStopLive(`resume receipt ${reason}; host admission stopped until this wrapper is relaunched`);
  }

  async #admitResume(input: HookInput): Promise<boolean> {
    if (input.hook_event_name !== "UserPromptSubmit" || input.agent_id) return false;
    const receipt = this.#pendingPushedReceipt;
    if (receipt?.kind !== "resume" || !input.prompt.includes(receipt.foldId)) return false;
    if (this.#closed || this.tickPendingReceiptRootTimeout()) return true;
    const fresh = !!input.prompt_id && !this.#promptOwners.has(input.prompt_id) &&
      this.#foreignOccupancy?.promptId !== input.prompt_id && !this.#retiredPromptIds.has(input.prompt_id);
    if (fresh && (this.#terminalReduction !== null || this.#activeTurn !== null || this.#foreignOccupancy !== null)) {
      let timer: ReturnType<typeof setTimeout> | undefined, notify: (() => void) | undefined;
      const deadline = this.#receiptNow() + 5_000;
      const expired = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 5_000); });
      try {
        while (this.#terminalReduction !== null || this.#activeTurn !== null || this.#foreignOccupancy !== null) {
          const boundary = new Promise<true>(resolve => { notify = () => resolve(true); this.#resumeBoundaryWaiters.add(notify); });
          const reduction = this.#terminalReduction;
          const settled = await Promise.race([boundary, expired, ...(reduction ? [reduction.done.then(() => true)] : [])]);
          this.#resumeBoundaryWaiters.delete(notify!);
          if (this.#closed || this.#pendingPushedReceipt !== receipt || this.tickPendingReceiptRootTimeout()) return true;
          if (!settled || this.#receiptNow() >= deadline) { this.#rejectResumeReceipt(receipt, "terminal_fence_timeout", { prompt_id: input.prompt_id }); return true; }
        }
      } finally { clearTimeout(timer); if (notify) this.#resumeBoundaryWaiters.delete(notify); }
    }
    if (receipt.sessionId !== input.session_id || receipt.query !== this.#query || receipt.generation !== this.#hostRunGeneration) {
      this.#rejectResumeReceipt(receipt, "context_mismatch", { prompt_id: input.prompt_id,
        context_dimension: receipt.sessionId !== input.session_id ? "session" : receipt.query !== this.#query ? "query" : "generation" });
    } else if (createHash("sha256").update(input.prompt, "utf8").digest("hex") !== receipt.digest) {
      this.#rejectResumeReceipt(receipt, "digest_mismatch");
    } else if (!input.prompt_id || this.#retiredPromptIds.has(input.prompt_id) || this.#retiredPromptIds.size >= 8192 ||
        this.#activeTurn !== null || this.#foreignOccupancy !== null) {
      this.#rejectResumeReceipt(receipt, "owner_still_live_or_fold_refused", { prompt_id: input.prompt_id });
    } else {
      const turn = receipt.turn;
      this.#activeTurn = turn;
      this.#openInterval(input.session_id);
      this.toolOrigins.begin(turn.turnToken);
      this.#everStartedTurn = true;
      this.#promptOwners.set(input.prompt_id, { sessionId: input.session_id, token: turn.turnToken, kind: "wrapper_input", transcriptPath: input.transcript_path });
      this.#finishResumeReceipt(receipt, "admitted_root", { prompt_id: input.prompt_id });
      this.#options.onTurnStart?.({ turnToken: turn.turnToken, conversationIds: turn.conversationIds });
      this.#options.onPromptAdmitted?.(turn.turnToken);
    }
    return true;
  }

  async #admitHook(input: HookInput, signal: AbortSignal): Promise<void> {
    const wait = this.#notificationWait, session = this.#sessionId;
    const settle = input.hook_event_name === "UserPromptSubmit" && !input.agent_id ? wait?.arrived(input.prompt, signal) : undefined;
    await this.#observeNativeHook(input);
    // The CLI has already ended an aborted prompt, and a prompt of a replaced
    // session: no result would close the interval it opens here.
    if (wait && (signal.aborted || (this.#sessionId !== session && this.#sessionId !== input.session_id))) return;
    this.#admitPrompt(input);
    settle?.();
  }

  #rootLive(): boolean { return this.#activeTurn !== null || this.#foreignOccupancy !== null; }

  #admitPrompt(input: HookInput): void {
    if (input.hook_event_name !== "UserPromptSubmit" || !input.prompt_id || input.agent_id || this.#closed ||
        this.#retiredPromptIds.has(input.prompt_id) || this.#retiredPromptIds.size >= 8192) return;
    const pushed = this.#pendingPushedReceipt?.kind === "resume" ? null : this.#pendingPushedReceipt;
    let rejectedPushedReceipt = false;
    if (pushed?.written && input.prompt.includes(pushed.foldId)) {
      const sameContext = pushed.sessionId === input.session_id &&
        pushed.generation === this.#hostRunGeneration && pushed.query === this.#query;
      const sameText = createHash("sha256").update(input.prompt, "utf8").digest("hex") === pushed.digest;
      if (!sameContext || !sameText) {
        this.#resolvePushedReceipt(pushed, "unknown", sameText ? "receipt_context_mismatch" : "digest_mismatch");
        rejectedPushedReceipt = true;
      } else {
        if (input.prompt_id === pushed.ownerPromptId &&
            this.#activeTurn?.turnToken === pushed.eligibleOwner && pushed.kind === "fold") {
          this.#resolvePushedReceipt(pushed, "fold", undefined, pushed.eligibleOwner);
          return;
        }
        if (input.prompt_id !== pushed.ownerPromptId && this.#activeTurn === null) {
          const turnToken = randomUUID();
          const turn: QueuedTurn = {
            kind: "wrapper_input",
            turnToken,
            conversationIds: pushed.conversationIds,
            message: pushed.message,
            inputSource: pushed.operatorInput ? "operator" : "peer",
            inputEnvelopes: pushed.envelopes,
          };
          this.#activeTurn = turn;
          this.#openInterval();
          if (!pushed.operatorInput) this.#urgentRootStreak += 1;
          this.toolOrigins.begin(turnToken);
          this.#everStartedTurn = true;
          this.#resolvePushedReceipt(pushed, "root", undefined, turnToken);
          this.#promptOwners.set(input.prompt_id, { sessionId: input.session_id, token: turnToken, kind: "wrapper_input", transcriptPath: input.transcript_path });
          this.#options.onTurnStart?.({ turnToken, conversationIds: pushed.conversationIds, kind: "wrapper_input" });
          this.#options.onPromptAdmitted?.(turnToken);
          return;
        }
        this.#resolvePushedReceipt(pushed, "unknown", "owner_still_live");
        rejectedPushedReceipt = true;
      }
    }
    const active = this.#activeTurn;
    const owner = this.#promptOwners.get(input.prompt_id);
    if (active?.kind !== "sdk_notification" && active?.resumeId && input.prompt.includes(active.resumeId) &&
        [...this.#promptOwners].some(([id, entry]) => entry.token === active.turnToken && id !== input.prompt_id)) {
      this.#failStopLive("resume receipt claimed a second prompt identity");
      return;
    }
    const wrapperContent = active?.kind !== "sdk_notification" ? active?.message.message.content : undefined;
    const wrapperMatch = active !== null && active.kind !== "sdk_notification" &&
      ((typeof wrapperContent === "string" && wrapperContent === input.prompt) ||
        (Array.isArray(wrapperContent) && (wrapperContent.some(block => block.type === "text" && block.text === input.prompt) ||
          renderedTextPrompt(wrapperContent) === input.prompt)));
    const notifications = parseNotificationPrompt(input.prompt);
    const candidates = notifications?.map((item) => this.#notificationCandidates.get(item.taskId));
    const notificationMatch = !this.#options.nativeContinuations && notifications !== null && candidates !== undefined &&
      new Set(notifications.map(item => item.taskId)).size === notifications.length && candidates.every((candidate, index) =>
      candidate !== undefined && candidate.sessionId === input.session_id && candidate.toolUseId === notifications[index]!.toolUseId &&
      candidate.status === notifications[index]!.status && (
        candidate.taskType === "local_bash"
          ? notifications[index]!.outputFilePresent && candidate.outputFile !== undefined &&
            candidate.outputFile === notifications[index]!.outputFile &&
            notificationSummaryMatches(candidate.summary, notifications[index]!.summary) && notifications[index]!.result === undefined
          : candidate.taskType === "local_agent"
            ? candidate.outputFile !== undefined &&
              (!notifications[index]!.outputFilePresent || candidate.outputFile === notifications[index]!.outputFile) &&
              notificationTextMatches(candidate.summary, notifications[index]!.result) && notifications[index]!.summary !== undefined
            // A workflow's <result> is its script's return value with no SDK
            // counterpart, so it is never compared.
            : candidate.taskType === "local_workflow" &&
              candidate.outputFile !== undefined && candidate.outputFile === notifications[index]!.outputFile &&
              notificationSummaryMatches(candidate.summary, notifications[index]!.summary)
      ));
    // The one definition of a uniquely recognized wrapper input: every
    // precedence exception and the registration below use it, so a hook that
    // fails any clause cannot obtain either.
    const uniqueWrapper = wrapperMatch && !notificationMatch && input.source !== "system" &&
      (this.#intervalSession === null || this.#intervalSession === input.session_id);
    this.#noteIntervalSession(input.session_id);
    if (owner) {
      if (!wrapperMatch && active && active.kind !== "sdk_notification" &&
          owner.token === active.turnToken) {
        active.turnOriginUncertain = true;
      }
      if (this.#options.nativeContinuations && !wrapperMatch) {
        this.#reserveNativeFold(input.prompt, input.prompt_id);
        return;
      }
      if (input.prompt.includes("<task-notification>")) {
        if (notificationMatch && !wrapperMatch && !owner.tainted && owner.kind === "wrapper_input" &&
            owner.token === active?.turnToken && owner.sessionId === input.session_id &&
            this.#sessionId === input.session_id) {
          this.#consumeNotificationCandidates(candidates!);
          this.#wakeTurnBoundary();
        } else if (!(uniqueWrapper && owner.token === active?.turnToken)) {
          owner.tainted = true;
        }
      }
      return;
    }
    const occupancy = this.#foreignOccupancy;
    if (occupancy !== null) {
      if (this.#options.nativeContinuations) this.#reserveNativeFold(input.prompt, input.prompt_id);
      this.#observeHookUnderOccupancy(occupancy, input.prompt_id, notificationMatch ? candidates! : null);
      return;
    }
    if (active !== null && !uniqueWrapper) this.#intervalAmbiguous = true;
    if (!rejectedPushedReceipt) {
      if (uniqueWrapper) {
        this.#promptOwners.set(input.prompt_id, { sessionId: input.session_id, token: active!.turnToken, kind: "wrapper_input", transcriptPath: input.transcript_path });
        this.#options.onPromptAdmitted?.(active!.turnToken);
        if (active?.questionId) {
          this.#options.answerSlot?.accepted(active.questionId);
          delete active.questionId;
        }
        return;
      }
      if (notificationMatch && !wrapperMatch && active === null && input.source !== "sdk") {
        this.#admitNotification(input.session_id, input.prompt_id, candidates!);
        return;
      }
    }
    if (active === null) {
      this.#beginForeignOccupancy(input.prompt_id, input.session_id);
      // The pinned CLI omits hook source; the transcript proves system origin before any grant.
      if (this.#options.nativeContinuations && input.source !== "sdk" && !rejectedPushedReceipt && this.#options.nativeReplyBasis) {
        this.#pendingNative = { promptId: input.prompt_id, sessionId: input.session_id, prompt: input.prompt,
          basis: this.#options.nativeReplyBasis.exportCompleted(), controller: new AbortController(), claimsLive: this.#pendingClaimGuard(input.prompt) };
      }
    }
  }

  #consumeNotificationCandidates(candidates: ReadonlyArray<NotificationCandidate | undefined>): void {
    for (const candidate of candidates) {
      if (candidate!.timeout) clearTimeout(candidate!.timeout);
      this.#notificationCandidates.delete(candidate!.taskId);
    }
  }

  #admitNotification(sessionId: string, promptId: string, candidates: ReadonlyArray<NotificationCandidate | undefined>): void {
    this.#consumeNotificationCandidates(candidates);
    const turn: NotificationTurn = { kind: "sdk_notification", turnToken: randomUUID(), conversationIds: [], promptId };
    this.#activeTurn = turn;
    this.#openInterval();
    this.#pausePendingRootClock();
    this.#everStartedTurn = true;
    this.toolOrigins.beginIndependent(turn.turnToken);
    this.#promptOwners.set(promptId, { sessionId, token: turn.turnToken, kind: turn.kind });
    this.#options.onTurnStart?.({ turnToken: turn.turnToken, conversationIds: [], kind: turn.kind });
  }

  /** A root interval whose opener the host cannot name holds the input
   * barrier and grants no send authority; see #drainForeignOccupancy for its
   * only exit. */
  #beginForeignOccupancy(promptId: string | null, sessionId: string, known: string | null = this.#sessionId): void {
    this.#foreignOccupancy = { promptId };
    this.#intervalAmbiguous = false;
    this.#openInterval(known);
    this.#noteIntervalSession(sessionId);
    if (this.#pendingPushedReceipt?.kind === "resume") this.#pausePendingRootClock();
    else if (this.#pendingPushedReceipt !== null) {
      this.#resolvePushedReceipt(this.#pendingPushedReceipt, "unknown", "foreign_occupancy");
    }
    // Paused, not dropped: a candidate is rearmed in full at the drain.
    for (const candidate of this.#notificationCandidates.values()) {
      if (candidate.timeout) clearTimeout(candidate.timeout);
      candidate.timeout = null;
    }
  }

  #observeHookUnderOccupancy(
    occupancy: ForeignOccupancy,
    promptId: string,
    matched: ReadonlyArray<NotificationCandidate | undefined> | null,
  ): void {
    if (occupancy.promptId === null || occupancy.promptId === promptId) {
      // The first hook of a frame-only record only names its prompt; a
      // repeat of the recorded ID is the same interval.
      occupancy.promptId = promptId;
      if (matched !== null) {
        this.#consumeNotificationCandidates(matched);
        this.#wakeTurnBoundary();
      }
      return;
    }
    this.#intervalAmbiguous = true;
  }

  #resolvePushedReceipt(
    receipt: PushedReceipt | ResumeReceipt,
    kind: "fold" | "root" | "unknown",
    reason?: string,
    turnToken?: string,
  ): void {
    if (this.#pendingPushedReceipt !== receipt) return;
    if (receipt.kind === "resume") {
      this.#rejectResumeReceipt(receipt, reason ?? "unknown");
      return;
    }
    this.#pendingPushedReceipt = null;
    if (kind !== "unknown") this.#unreadPushes.delete(receipt.foldId);
    this.#wakeReceiptWaiters();
    this.#clearPendingRootClock();
    this.#options.onPushedInputDecision?.({
      kind,
      pushKind: receipt.kind,
      ...(turnToken === undefined ? {} : { turnToken }),
      ...(reason === undefined ? {} : { reason }),
      envelopes: receipt.envelopes,
      ticketValues: receipt.ticketValues,
    });
    this.#wakeTurnBoundary();
    this.#wake();
  }

  #clearPendingRootClock(): void {
    if (this.#pendingRootTimer !== null) clearTimeout(this.#pendingRootTimer);
    this.#pendingRootTimer = null;
    this.#pendingRootDeadline = null;
    this.#pendingRootRemaining = null;
  }

  #startPendingRootClock(): void {
    if (this.#pendingPushedReceipt === null || this.#admissionFailStopped) return;
    if (this.#pendingRootRemaining === null) {
      this.#pendingRootRemaining = this.#pendingPushedReceipt.kind === "resume"
        ? this.resumeReceiptIdleLimitMs : this.pendingReceiptRootTimeoutMs;
    }
    this.#resumePendingRootClock();
  }

  #pausePendingRootClock(): void {
    if (this.#pendingRootDeadline === null) return;
    this.#pendingRootRemaining = Math.max(0, this.#pendingRootDeadline - this.#receiptNow());
    this.#pendingRootDeadline = null;
    if (this.#pendingRootTimer !== null) clearTimeout(this.#pendingRootTimer);
    this.#pendingRootTimer = null;
    this.#scheduleReceiptTimer();
    this.#notificationClockPauses += 1;
    writeRedactedStderr(`[kaoiro][claude-code-receipt] ${JSON.stringify({ event: "notification_clock_pause", count: this.#notificationClockPauses })}\n`);
  }

  #resumePendingRootClock(): void {
    if (this.#pendingPushedReceipt === null || this.#pendingRootRemaining === null ||
        receiptRootClockPaused(this.#pendingPushedReceipt.kind, this.#activeTurn?.kind === "sdk_notification", this.#foreignOccupancy !== null)) return;
    this.#pendingRootDeadline = this.#receiptNow() + this.#pendingRootRemaining;
    this.#scheduleReceiptTimer();
  }

  #scheduleReceiptTimer(): void {
    if (this.#pendingRootTimer !== null) clearTimeout(this.#pendingRootTimer);
    const receipt = this.#pendingPushedReceipt;
    const deadline = Math.min(this.#pendingRootDeadline ?? Infinity,
      receipt?.kind === "resume" ? receipt.deadline : Infinity);
    if (deadline === Infinity) return;
    this.#pendingRootTimer = setTimeout(() => {
      if (!this.tickPendingReceiptRootTimeout()) this.#scheduleReceiptTimer();
    }, Math.max(1, Math.ceil(deadline - this.#receiptNow())));
    this.#pendingRootTimer.unref?.();
  }

  tickPendingReceiptRootTimeout(): boolean {
    const resume = this.#pendingPushedReceipt;
    if (resume?.kind === "resume" && !this.#closed && this.#receiptNow() >= Math.min(resume.deadline, this.#pendingRootDeadline ?? Infinity)) {
      const reason = this.#receiptNow() >= resume.deadline ? "starved" : "missing_hook";
      this.#receiptTimeoutCount += 1;
      this.#recordResume(resume, "root_hook_timeout", { reason });
      this.#rejectResumeReceipt(resume, reason);
      return true;
    }
    // A closed host ignores hooks, so a missing root hook decides nothing.
    if (this.#pendingRootDeadline === null || this.#receiptNow() < this.#pendingRootDeadline ||
        this.#pendingPushedReceipt === null || this.#closed) return false;
    const receipt = this.#pendingPushedReceipt;
    this.#receiptTimeoutCount += 1;
    writeRedactedStderr(`[kaoiro][claude-code-receipt] ${JSON.stringify({ event: "root_hook_timeout", count: this.#receiptTimeoutCount })}\n`);
    this.#resolvePushedReceipt(receipt, "unknown", "root_hook_timeout");
    this.#pushedQueue.length = 0;
    this.#unattributedTerminalFrozen = true;
    this.#failStopAdmission(this.#activeTurn,
      "pushed input root hook timed out; host admission stopped until this wrapper is relaunched",
      "receipt_timeout_fail_stop", () => {
        this.#options.onAdmissionFailStop?.({
          ...(this.#activeTurn === null ? {} : { turnToken: this.#activeTurn.turnToken }),
          conversationIds: this.#activeTurn?.conversationIds ?? [],
        });
      });
    return true;
  }

  #invalidateNative(): void {
    this.#nativeEpoch++;
    this.#nativeRegistry?.invalidate();
    this.#nativeReader?.invalidate();
    this.#pendingNative?.controller.abort();
    this.#pendingNative = undefined;
    this.#nativeLeases.clear();
  }

  #nativeLeaseHeld(): boolean {
    const turn = this.#activeTurn;
    return turn !== null && turn.kind === "sdk_notification" && this.#nativeLeases.has(turn.turnToken);
  }

  /** Every native evidence failure is judged by the state when it is
   *  detected, never the state before an await: a native turn holding a lease
   *  depends on this evidence, so the host stops; otherwise only native
   *  continuations close and ordinary input continues (issue #426). */
  #nativeEvidenceFailed(reason: NativeUnavailableReason, detail: string): void {
    if (this.#nativeLeaseHeld()) {
      const bindingFailure = ["terminal_origin_conflict", "tool_session_mismatch", "session_or_path_changed"].includes(reason);
      if (bindingFailure) this.#options.recovery?.block("session_binding");
      this.#failStopLive(detail);
      if (bindingFailure) this.#options.recovery?.stop("session_binding");
      return;
    }
    this.#degradeNative(reason);
  }

  #degradeNative(reason: NativeUnavailableReason): void {
    // close() has already invalidated native; a failure it causes is no news.
    if (this.#nativeUnavailable !== null || this.#admissionFailStopped || this.#closed) return;
    this.#nativeUnavailable = reason;
    this.#invalidateNative();
    this.#warn(nativeUnavailableMessage(reason));
    // The notice is diagnostic: its failure must not keep a refusal from completing.
    try { this.#options.onNativeUnavailable?.({ reason }); } catch { /* reported by the warning above */ }
  }

  async #observeNativeHook(input: HookInput): Promise<void> {
    if (!this.#options.nativeContinuations || input.agent_id || this.#closed || this.#admissionFailStopped ||
        this.#nativeUnavailable !== null || input.hook_event_name !== "UserPromptSubmit" || !input.prompt_id) return;
    if (!this.#nativeRegistry) {
      this.#nativeRegistry = new ContinuationRegistry(input.session_id, this.#warn);
      if (this.#options.nativeReplyBasis) this.#nativeProofs = new ContinuationProofs(this.#nativeRegistry, this.#options.nativeReplyBasis);
      this.#nativeReader = new NativeTranscriptReader(input.transcript_path, input.session_id);
    }
    if (this.#nativeRegistry.sessionId !== input.session_id || this.#nativeReader?.path !== input.transcript_path) {
      this.#nativeEvidenceFailed("session_or_path_changed", "native continuation session or transcript path changed"); return;
    }
    this.#nativeRegistry.tick(this.#activeTurn !== null || this.#foreignOccupancy !== null);
    try { await this.#nativeReader.capture(input.prompt_id); }
    catch { this.#nativeEvidenceFailed("evidence_unreadable", "native transcript evidence damaged; restart required"); }
  }

  #reserveNativeFold(prompt: string, occurrence: string): void {
    if (prompt.includes("<task-notification>")) {
      this.#nativeProofs?.reserveCompletionFold(prompt, occurrence);
      return;
    }
    const token = peerReportToken(prompt);
    if (token) this.#nativeRegistry?.quarantine(token, occurrence);
  }

  #pendingClaimGuard(prompt: string): () => boolean {
    const registry = this.#nativeRegistry!;
    const blocks = parseContinuationBlocks(prompt);
    const caps = blocks ? blocks.map(block => registry.byTask(block.taskId)).filter(cap => cap !== undefined) : prompt.includes("<task-notification>") ? [] :
      [peerReportToken(prompt)].map(token => token ? registry.byToken(token) : undefined).filter(cap => cap !== undefined);
    const runs = blocks?.map(block => registry.source(block.taskId)).filter(run => run !== undefined) ?? [];
    // These text-derived hints can only cancel a wait; the native row still proves every grant.
    return () => caps.every(cap => cap.state !== "closed" && (cap.state === "prepared" || registry.eligible(cap))) &&
      runs.every(run => registry.source(run.taskId) === run && !run.uncertain && !run.explicitStop && run.stops.size === 0);
  }

  async #acquireNativePrompt(promptId: string, callId: string, signal: AbortSignal): Promise<void> {
    const pending = this.#pendingNative;
    if (!pending || pending.promptId !== promptId || !this.#nativeReader || !this.#nativeProofs) return;
    const acquisition = this.#nativeCallDeadlines.get(callId) ??
      { deadline: performance.now() + 5000 };
    this.#nativeCallDeadlines.set(callId, acquisition);
    const { deadline } = acquisition;
    const epoch = this.#nativeEpoch;
    const live = () => this.#pendingNative === pending && !pending.controller.signal.aborted && !signal.aborted &&
      !this.#closed && !this.#admissionFailStopped && !this.#intervalAmbiguous && epoch === this.#nativeEpoch &&
      this.#foreignOccupancy?.promptId === promptId && this.#activeTurn === null && pending.claimsLive();
    try {
      while (live() && performance.now() < deadline) {
        const anchor = await this.#nativeReader.capture(promptId);
        if (anchor) {
          const result = this.#nativeProofs.prove(anchor, pending.prompt, pending.basis);
          if ("reason" in result) {
            this.#warn(`native continuation refused: ${result.reason}`); break;
          }
          await this.#nativeReader.validate(anchor);
          // A reset during the await outdates the basis: refuse this root before the slot is spent.
          if (!live() || performance.now() >= deadline || !this.#options.nativeReplyBasis!.isCurrentDetached(result.proof.basis) ||
              !result.proof.commit()) break;
          const turn: NotificationTurn = { kind: "sdk_notification", turnToken: randomUUID(), conversationIds: [], promptId };
          const reader = this.#nativeReader;
          this.#options.nativeReplyBasis!.beginDetached(turn.turnToken, result.proof.basis, async () => {
            if (!this.#nativeLeaseLive(turn.turnToken, epoch)) return "stale_native_lease";
            try { await reader.validate(anchor); }
            catch {
              // The turn may have completed and dropped its lease during the await.
              this.#nativeEvidenceFailed("dispatch_evidence_unreadable",
                "native transcript evidence damaged before dispatch; restart required");
              return "native_evidence_damaged";
            }
            return this.#nativeLeaseLive(turn.turnToken, epoch) ? undefined : "stale_native_lease";
          }, undefined, () => this.#nativeLeaseLive(turn.turnToken, epoch));
          this.#pendingNative = undefined;
          this.#foreignOccupancy = null;
          this.#activeTurn = turn;
          this.#nativeLeases.set(turn.turnToken, { anchor, origin: result.proof.origin, sources: result.proof.sources, epoch });
          this.#pausePendingRootClock();
          this.#everStartedTurn = true;
          this.toolOrigins.beginIndependent(turn.turnToken);
          this.#promptOwners.set(promptId, { sessionId: pending.sessionId, token: turn.turnToken, kind: turn.kind });
          this.#options.onTurnStart?.({ turnToken: turn.turnToken, conversationIds: [], kind: turn.kind });
          return;
        }
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); pending.controller.signal.removeEventListener("abort", done); resolve(); };
          const timer = setTimeout(done, Math.min(50, Math.max(0, deadline - performance.now())));
          signal.addEventListener("abort", done, { once: true }); pending.controller.signal.addEventListener("abort", done, { once: true });
        });
      }
    } catch {
      this.#nativeEvidenceFailed("acquisition_failed", "native transcript acquisition failed; restart required");
    }
    this.toolOrigins.reject(callId);
    pending.controller.abort();
    this.#warn("native continuation proof acquisition refused; call cannot revive");
  }

  #nativeLeaseLive(token: string, epoch: number): boolean {
    return !this.#closed && !this.#admissionFailStopped && !this.#intervalAmbiguous &&
      this.#nativeEpoch === epoch && this.#activeTurn?.turnToken === token && this.#nativeLeases.has(token);
  }

  #nativeTerminalMatches(origin: Record<string, unknown>, sources: ReadonlyArray<{ taskId: string; runId: string }>, message: SDKMessage): boolean {
    if (message.type !== "result") return false;
    const terminal = message.origin as Record<string, unknown> | undefined;
    if (!terminal || terminal.kind !== origin.kind) return false;
    if (terminal.runId !== undefined && !sources.some(source => source.runId === terminal.runId &&
        (terminal.taskId === undefined || source.taskId === terminal.taskId))) return false;
    if (terminal.taskId !== undefined && !sources.some(source => source.taskId === terminal.taskId)) return false;
    if (origin.kind === "peer") return terminal.senderTaskId === origin.senderTaskId && terminal.from === origin.from && terminal.handback === true;
    return terminal.kind === "task-notification" && (terminal.producer === undefined || terminal.producer === "session-task");
  }

  async #nativePreTool(input: HookInput, callId: string | undefined, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
    if (!this.#options.nativeContinuations || input.hook_event_name !== "PreToolUse" || !callId || callId !== input.tool_use_id ||
        this.#admissionFailStopped || this.#closed) return undefined;
    if (this.#nativeUnavailable !== null) {
      // An unowned root can no longer earn a native origin: refuse its send
      // now rather than let the origin wait out its deadline.
      if (!input.agent_id && input.prompt_id && ORIGIN_BOUND_TOOL_FQNS.has(input.tool_name) && !this.#promptOwners.has(input.prompt_id)) {
        this.toolOrigins.reject(callId);
        this.#warn("native continuation refused: native_unavailable");
      }
      return undefined;
    }
    const registry = this.#nativeRegistry;
    if (!registry) return undefined;
    if (input.session_id !== registry.sessionId) {
      this.#nativeEvidenceFailed("tool_session_mismatch", "native tool session mismatch"); return undefined;
    }
    if (!input.tool_input || typeof input.tool_input !== "object" || Array.isArray(input.tool_input)) return undefined;
    const toolInput = input.tool_input as Record<string, unknown>;
    registry.observeCall(callId, input.tool_name, toolInput);
    if (input.tool_name === "TaskStop" && typeof toolInput.task_id === "string") registry.stopAttempt(callId, toolInput.task_id);
    if (input.agent_id || !input.prompt_id) return undefined;
    await this.#acquireNativePrompt(input.prompt_id, callId, signal);
    const owner = this.#promptOwners.get(input.prompt_id);
    if (!owner || owner.tainted || owner.token !== this.#activeTurn?.turnToken || owner.sessionId !== input.session_id || signal.aborted) return undefined;
    const basis = this.#options.nativeReplyBasis?.exportConfirmed({ token: owner.token });
    return basis ? registry.prepare(callId, input.tool_name, toolInput, input.prompt_id, basis) : undefined;
  }

  #nativePostTool(input: HookInput): void {
    if (input.hook_event_name === "PostToolUse" ||
        input.hook_event_name === "PostToolUseFailure") {
      this.#pendingApprovals.delete(input.tool_use_id);
    }
    if (!this.#options.nativeContinuations || this.#nativeUnavailable !== null ||
        (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") ||
        input.session_id !== this.#nativeRegistry?.sessionId) return;
    if (!input.tool_input || typeof input.tool_input !== "object" || Array.isArray(input.tool_input)) return;
    const toolInput = input.tool_input as Record<string, unknown>;
    const failed = input.hook_event_name === "PostToolUseFailure";
    const response = input.hook_event_name === "PostToolUse" ? input.tool_response : undefined;
    this.#nativeRegistry.outcome(input.tool_use_id, toolInput, response, failed);
    if (input.tool_name === "TaskStop") {
      const result = response as { task_id?: unknown; message?: unknown } | undefined;
      // The pinned TaskStop success has its exact target, not a generic hook success bit.
      if (!failed && result && result.task_id === toolInput.task_id && typeof result.message === "string" &&
          result.message.startsWith(`Successfully stopped task: ${String(toolInput.task_id)} `)) {
        this.#nativeRegistry.stopOutcome(input.tool_use_id, true);
      } else if (input.hook_event_name === "PostToolUseFailure" && input.is_interrupt === false) {
        this.#nativeRegistry.stopOutcome(input.tool_use_id, false);
      }
    }
  }

  async resolveToolOrigin(id: unknown): Promise<ReplyOrigin | undefined> {
    if (!this.#options.nativeContinuations || typeof id !== "string") return this.toolOrigins.resolveBound(id);
    if (!this.#nativeCallDeadlines.has(id) && this.#nativeCallDeadlines.size >= 8192) { this.toolOrigins.reject(id); return undefined; }
    const acquisition = this.#nativeCallDeadlines.get(id) ??
      { deadline: performance.now() + 5000 };
    this.#nativeCallDeadlines.set(id, acquisition);
    const { deadline } = acquisition;
    const origin = await this.toolOrigins.resolveBound(id,
      acquisition.origin ? 0 : Math.max(0, deadline - performance.now()));
    // Approval may outlast acquisition, but cannot outlive this exact binding.
    if (acquisition.origin) {
      return origin === acquisition.origin && !origin.signal?.aborted
        ? origin : undefined;
    }
    if (!origin || origin.signal?.aborted || performance.now() >= deadline) { this.toolOrigins.reject(id); return undefined; }
    acquisition.origin = origin;
    return origin;
  }

  #observePromptTool(input: HookInput, toolUseId: string | undefined): void {
    if (this.#admissionFailStopped || input.hook_event_name !== "PreToolUse" || input.agent_id || !ORIGIN_BOUND_TOOL_FQNS.has(input.tool_name) ||
        !input.prompt_id || !toolUseId || toolUseId !== input.tool_use_id) return;
    const owner = this.#promptOwners.get(input.prompt_id);
    if (!owner || owner.tainted || owner.sessionId !== input.session_id || this.#activeTurn?.turnToken !== owner.token) return;
    this.toolOrigins.bind(toolUseId, owner.token);
  }

  #observePromptStop(input: HookInput): void {
    if ((input.hook_event_name !== "Stop" && input.hook_event_name !== "StopFailure") || !input.prompt_id || input.agent_id) return;
    const owner = this.#promptOwners.get(input.prompt_id);
    if (owner?.sessionId === input.session_id && owner.token === this.#activeTurn?.turnToken) {
      this.#options.onTurnProgress?.({ turnToken: owner.token });
    }
  }

  /**
   * Start the session and consume messages until closed. With
   * `initialPrompt` the first turn starts immediately; without it the
   * session waits until `send` delivers the first turn. Production enables
   * deferQueryUntilFirstInput so fresh-idle model / effort picks can still
   * become startup Options before the SDK Query is constructed.
   */
  async run(initialPrompt?: string): Promise<void> {
    if (initialPrompt !== undefined) await this.send(initialPrompt);
    // Start the TTL GC sweep. unref() so the timer never blocks process
    // shutdown — close() also clears it explicitly, but a stray uncaught
    // path otherwise would keep Node alive.
    this.#gcTimer = setInterval(() => {
      this.tickGC();
    }, PENDING_UPLOAD_GC_INTERVAL_MS);
    if (typeof this.#gcTimer.unref === "function") this.#gcTimer.unref();
    if (
      initialPrompt === undefined &&
      this.#options.deferQueryUntilFirstInput === true
    ) {
      await this.#waitForFirstInput();
      if (this.#closed) {
        this.#finishHost("closed_before_query");
        await this.settleProbes();
        return;
      }
    }
    // Merge CwdChanged into any user-supplied hooks instead of overwriting,
    // so #64's cwd refresh composes with the consumer's own hooks. CwdChanged
    // is the only mid-session cwd source (init carries it once, never updates).
    const userHooks = this.#options.queryOptions?.hooks ?? {};
    // permissionMode source order (#58): server-pushed last-choice >
    // config.permission_mode > `default`. setPermissionMode() before run()
    // sets #permissionMode; that overrides config.permission_mode here so
    // the SDK opens the session in the chosen mode without a mid-session flip.
    // allowDangerouslySkipPermissions is opt-in by mode: enabled only when
    // the session STARTS in bypassPermissions. A later switch into bypass
    // via the dashboard fails at the SDK boundary unless the wrapper was
    // started with that mode.
    const initialMode: PermissionMode =
      (this.#permissionMode as PermissionMode | null) ??
      this.#config.permission_mode ??
      "default";
    this.#appliedMode = initialMode;
    const childEnv = withAgentMarker(this.#options.queryOptions?.env ?? process.env);
    delete childEnv.CODEX_HOME;
    this.#abort = new AbortController();
    const options: Options = {
      permissionMode: initialMode,
      ...(initialMode === "bypassPermissions"
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(this.#options.appendSystemPrompt !== undefined
          ? { append: this.#options.appendSystemPrompt }
          : {}),
      },
      ...this.#options.queryOptions,
      ...(this.#config.engine_executable === undefined ? {} : {
        pathToClaudeCodeExecutable: this.#config.engine_executable,
      }),
      env: childEnv,
      // PRE-run model / effort switches override the constructor snapshot;
      // queryOptions alone would retain the spawn-time values and silently
      // lose a fresh-idle dashboard choice.
      //
      // Phase-23 dogfood 回帰対策 (ADR-0014 F1 追補 P1「launch pin vs display
      // hint」): source="default" は SDK 委任継続で non-pin。resume_snapshot
      // 経由の hint 復元でこのフィールドが set されていても、初回 Query に
      // は渡さず SDK が自ら default を選ぶ (これが Case 2 の semantics)。
      // operator setModel / setEffort は #modelSource / #effortSource を
      // "config" に上書きするため gate 通過し、explicit choice は従来通り
      // Options に載る。
      ...(this.#model !== null && this.#modelSource !== "default"
        ? { model: this.#model }
        : {}),
      ...(this.#effort !== null && this.#effortSource !== "default"
        ? { effort: this.#effort as EffortLevel }
        : {}),
      hooks: {
        ...userHooks,
        UserPromptSubmit: [
          ...(userHooks.UserPromptSubmit ?? []),
          { hooks: [async (input, _toolUseId, { signal }) => { if (!await this.#admitResume(input)) await this.#admitHook(input, signal); return {}; }] },
        ],
        PreToolUse: [
          ...(userHooks.PreToolUse ?? []),
          { hooks: [async (input, toolUseId, context) => {
            // Stamp before any await, including calls the SDK permits
            // directly and calls without a prompt owner.
            if (input.hook_event_name === "PreToolUse" &&
                input.tool_name === INTER_AGENT_TOOL_FQN &&
                toolUseId && toolUseId === input.tool_use_id &&
                !this.#pendingApprovals.has(toolUseId)) {
              if (this.#pendingApprovals.size >= 8192) {
                const oldest = this.#pendingApprovals.keys().next().value!;
                this.#pendingApprovals.delete(oldest);
              }
              this.#pendingApprovals.set(toolUseId, this.#sendApprovalEpoch);
            }
            const call = this.#reserveMcp(input);
            const update = await this.#nativePreTool(input, toolUseId, context.signal);
            if (call === null || (call && this.#mcpAdmissionClosed(call))) {
              if (toolUseId) this.#pendingApprovals.delete(toolUseId);
              return { hookSpecificOutput: {
                hookEventName: "PreToolUse" as const,
                permissionDecision: "deny" as const,
                permissionDecisionReason: "director yield retired this call",
              } };
            }
            this.#observePromptTool(input, toolUseId);
            return update ? { hookSpecificOutput: { hookEventName: "PreToolUse" as const, updatedInput: update } } : {};
          }] },
        ],
        PostToolUse: [
          ...(userHooks.PostToolUse ?? []),
          { hooks: [async input => { this.#nativePostTool(input); return {}; }] },
        ],
        PostToolUseFailure: [
          ...(userHooks.PostToolUseFailure ?? []),
          { hooks: [async input => { this.#nativePostTool(input); return {}; }] },
        ],
        PermissionDenied: [
          ...(userHooks.PermissionDenied ?? []),
          { hooks: [async input => {
            if (input.hook_event_name === "PermissionDenied") {
              this.#pendingApprovals.delete(input.tool_use_id);
            }
            if (this.#options.nativeContinuations && input.hook_event_name === "PermissionDenied" &&
                input.session_id === this.#nativeRegistry?.sessionId) this.#nativeRegistry.rejectCall(input.tool_use_id);
            return {};
          }] },
        ],
        Stop: [
          ...(userHooks.Stop ?? []),
          { hooks: [async (input) => { this.#observePromptStop(input); return {}; }] },
        ],
        StopFailure: [
          ...(userHooks.StopFailure ?? []),
          { hooks: [async (input) => { this.#observePromptStop(input); return {}; }] },
        ],
        CwdChanged: [
          ...(userHooks.CwdChanged ?? []),
          {
            hooks: [
              async (input) => {
                this.#applyCwdChanged(input);
                return {};
              },
            ],
          },
        ],
      },
      // Set last so queryOptions can never override the hook that drives
      // waiting_permission.
      canUseTool: async (toolName, input, options) => {
        const deny = (message: string) => {
          this.#pendingApprovals.delete(options.toolUseID);
          return { behavior: "deny" as const, message };
        };
        const call = this.#mcpCalls.get(options.toolUseID);
        this.#mcpCalls.delete(options.toolUseID);
        this.#wakeReceiptWaiters();
        let signal = options.signal;
        if (ORIGIN_BOUND_TOOL_FQNS.has(toolName) && this.#options.queryOptions?.mcpServers?.kaoiro) {
          const origin = await this.resolveToolOrigin(options.toolUseID);
          if (!origin?.signal || origin.signal.aborted || signal.aborted)
            return deny("unbound or retired inter-agent tool call");
          signal = AbortSignal.any([origin.signal, signal]);
        }
        // The descriptor owns the approval even if SDK policy skips this hook.
        const validation = toolName === CLOSE_CONVERSATION_TOOL_FQN
          ? validateCloseConversationInput(input) : undefined;
        const decision: PermissionResult = validation === undefined
          ? await this.#canUseTool(toolName, input, signal, options)
          : validation.ok
            ? { behavior: "allow", updatedInput: input }
            : { behavior: "deny", message: validation.message };
        if (call && decision.behavior === "allow") {
          if (signal.aborted || this.#mcpAdmissionClosed(call))
            return deny("director yield retired this call");
          this.#mcpCalls.set(options.toolUseID, call);
        }
        if (decision.behavior === "deny") {
          this.#pendingApprovals.delete(options.toolUseID);
          this.#nativeRegistry?.rejectCall(options.toolUseID);
        }
        return decision;
      },
      // Set last, same reasoning as canUseTool above: close() depends on
      // aborting THIS controller (issue #391), so a caller-supplied
      // queryOptions.abortController must never silently replace it.
      abortController: this.#abort,
      // The SDK's own final SIGKILL comes after runner reset's five-second
      // grace. Hold the direct CLI handle and finish within that boundary.
      spawnClaudeCodeProcess: (spawnOptions) =>
        spawnBoundedClaudeProcess(spawnOptions, {
          hostAbort: this.#abort!.signal,
          deadlineMs:
            this.#options.childKillDeadlineMs === undefined
              ? DEFAULT_CHILD_KILL_DEADLINE_MS
              : this.#options.childKillDeadlineMs,
          ...(this.#options.queryOptions?.spawnClaudeCodeProcess === undefined
            ? {}
            : { spawnOverride: this.#options.queryOptions.spawnClaudeCodeProcess }),
          ...(this.#options.queryOptions?.stderr === undefined
            ? {}
            : { stderr: this.#options.queryOptions.stderr }),
          warn: this.#warn,
        }),
    };
    try {
      const session = this.#queryFn({ prompt: this.#input(), options });
      this.#query = session;
      // The SDK stamps a session_id on every message; report it before deriving
      // state so the envelopes this message produces already carry it. Forward
      // only on change — the id is stable within a conversation (ADR-0014).
      let sawSystemInit = false;
      const resumeRequested = this.#options.queryOptions?.resume;
      let requestedAttach = resumeRequested;
      for await (const message of this.#fenceTerminals(session)) {
        for (const id of sdkMessageToToolResultIds(message)) {
          this.#mcpCalls.delete(id);
          this.#taskCallDescriptions.delete(id);
        }
        this.#wakeReceiptWaiters();
        if (!sawSystemInit && resumeRequested !== undefined && message.type === "result" &&
            message.is_error === true && message.subtype === "error_during_execution") {
          this.#options.recovery?.refuseLaunch();
          if (this.#options.recovery?.failure) break;
        }
        const nativeInit = message.type === "system" && message.subtype === "init";
        if (nativeInit) sawSystemInit = true;
        if (message.type === "assistant") {
          for (const block of message.message.content) if (block.type === "tool_use" && !ORIGIN_BOUND_TOOL_FQNS.has(block.name)) this.toolOrigins.observe(block.id);
        }
        // A received SDK frame is the watchdog's only progress signal. Do
        // not feed server instructions, permission callbacks, or local timer
        // activity here: those can continue while the SDK turn is wedged.
        const activeTurn = this.#activeTurn;
        if (activeTurn !== null) {
          this.#options.onTurnProgress?.({ turnToken: activeTurn.turnToken });
        }
        const id = sdkMessageToSessionId(message);
        const knownBeforeFrame = this.#sessionId;
        // Checked before the rebind cleanup below erases per-session state.
        // Every message's session is evidence for the live interval's binding,
        // and this is the only place the host learns a session, so nothing can
        // teach the host a session that the binding has not seen. An occupancy
        // that sees another session, and a result without a session, stop
        // admission at once; any other conflict (a result included) is kept as
        // ambiguity, which the rebind cleanup must not erase and the terminal
        // gate turns into a fail-stop. Only a result that follows no hook,
        // frame or known session at all (a startup error) supplies the
        // binding itself.
        if (this.#foreignOccupancy !== null && id !== null && this.#intervalSession !== null && id !== this.#intervalSession) {
          this.#options.recovery?.block("session_binding");
          this.#failStopLive("session changed under a foreign root interval; host admission stopped until this wrapper is relaunched");
          this.#options.recovery?.stop("session_binding");
        } else if (message.type === "result" && (this.#foreignOccupancy !== null || this.#activeTurn !== null)) {
          if (id === null) {
            this.#options.recovery?.block("session_binding");
            this.#failStopLive("terminal under a live interval lacks its session; host admission stopped until this wrapper is relaunched");
            this.#options.recovery?.stop("session_binding");
          }
        }
        this.#noteIntervalSession(id);
        if (nativeInit && id !== null && requestedAttach !== undefined) {
          if (this.#options.recovery?.accept(id, requestedAttach) === false) break;
          requestedAttach = undefined;
        }
        if (id !== null && id !== this.#sessionId) {
          const errorIdentity = message.type === "result" && (message.subtype !== "success" || message.is_error === true);
          if (!errorIdentity && this.#options.recovery?.observe(id) === false) break;
          const hadPriorSession = this.#sessionId !== null;
          if (this.#nativeRegistry && this.#nativeRegistry.sessionId !== id) this.#invalidateNative();
          if (hadPriorSession) {
            this.#setCompacting(false);
            if (this.#pendingPushedReceipt !== null) {
              this.#resolvePushedReceipt(this.#pendingPushedReceipt, "unknown", "session_changed");
              if (this.#admissionFailStopped) continue;
            }
            this.#clearNotificationCandidates();
            this.#notificationWait?.clear();
            this.#promptOwners.clear();
            this.#retiredPromptIds.clear();
            this.#retiredResults.length = 0;
            this.#pendingApprovals.clear();
            this.toolOrigins.reset();
            this.#taskCallDescriptions.clear();
          }
          this.#sessionId = id;
          this.#options.onSessionId?.(id);
        }

        // Capture Claude Code status meta (#16) before deriving state, so the
        // next state_change envelope carries the latest. Rate-limit events
        // arrive inline; context usage is pulled fire-and-forget so the control
        // round-trip never blocks (or stalls) the message loop.
        const initMeta = sdkMessageToInitMeta(message);
        if (initMeta) {
          this.#applyInitMeta(initMeta);
          // The session is initialized once init meta lands, so the
          // supportedModels control request can resolve; fetch it once (#54).
          void this.#refreshSupportedModels();
          void this.#refreshSupportedCommands();
          // Context usage is also reachable once init lands (ADR-0040 phase-21).
          // Use the init-time bounded-retry helper so a transient control-request
          // race gets one more shot before we fall back to result-time refresh
          // — otherwise the "ctx" meter would spin until the first turn ends.
          void this.#refreshContextUsageForInit();
          // rate_limit_event is only a sparse notification: for an allowed
          // account it currently omits utilization and may omit seven_day
          // altogether. The SDK's /usage control request carries the complete
          // subscription snapshot, including both windows.
          void this.#refreshRateLimits();
        }
        const rateLimit = sdkMessageToRateLimit(message);
        if (rateLimit) {
          this.#applyRateLimit(rateLimit);
          // SDK 0.3.220's rate_limit_event may omit both utilization and the
          // seven_day window even though its /usage control response has them.
          // Refresh on an event as well as the normal init/result opportunities
          // so a sparse push cannot leave the dashboard stuck at a zero-width
          // meter until a later turn.
          void this.#refreshRateLimits();
        }
        const statusMeta = sdkMessageToStatusMeta(message);
        if (statusMeta?.permission_mode !== undefined) {
          this.#reportPermissionMode(statusMeta.permission_mode);
        }
        const resultMeta = sdkMessageToResultMeta(message);
        if (resultMeta?.fast_mode !== undefined) {
          this.#fastMode = resultMeta.fast_mode;
        }
        const changedCommands = sdkMessageToCommandsChanged(message);
        if (changedCommands !== null) {
          const projected = changedCommands
            .map(projectCommand)
            .filter((c): c is string => c !== null);
          if (this.#applySlashCommands(projected, "live_query")) {
            this.#emitState(this.#machine.state);
          }
        }
        if (message.type === "result") {
          void this.#refreshContextUsage();
          void this.#refreshRateLimits();
          // Turn-boundary retry for supportedModels() when init-time fetch or
          // an earlier retry failed. Guarded internally against overrun of
          // MAX_MODEL_REFRESH_RETRIES and post-success no-ops.
          void this.#refreshSupportedModels();
          void this.#refreshSupportedCommands();
        }

        // issue #287: stash the assistant-level SDK error class so the
        // following result message can surface it as error_code. Read
        // directly off `message` (not the adapter event) since this is a
        // host-local carry, not state-machine input.
        if (message.type === "assistant" && message.error && !isChildFrame(message)) {
          this.#pendingAssistantErrorCode = message.error;
        }
        // State first, so a log envelope carries the state this message
        // settled into; then relay the message's reply lines.
        const events = sdkMessageToEvents(message);
        this.#noteModelFrame(message, events);
        this.#observeRootFrame(message, events, knownBeforeFrame);
        const peerResult = this.#isPeerResult(message);
        for (const event of events) this.#apply(event, peerResult);
        for (const entry of sdkMessageToLogs(message)) this.#emitLog(entry);
        // Subagent/workflow task lifecycle (issue #170, ADR-0019 F2 / ADR-0047
        // F1) — deliberately does NOT feed #apply()/state derivation above:
        // ADR-0019 F2 requires task info to stay off the parent's own
        // KaoiroState / state_change entirely.
        this.#noteTaskCalls(message);
        const taskEvent = sdkMessageToTask(message);
        this.#nativeRegistry?.tick(this.#activeTurn !== null || this.#foreignOccupancy !== null);
        this.#nativeRegistry?.observeFrame(message as unknown as Record<string, unknown>);
        if (message.type === "system" && message.subtype === "task_started") this.#recordTaskStart(message);
        if (message.type === "system" && message.subtype === "task_updated") this.#recordTaskUpdate(message);
        this.#rememberNotification(message);
        this.#waitForNotification(message);
        if (taskEvent) {
          this.#applyTaskEvent(taskEvent);
        } else if (
          message.type === "system" &&
          message.subtype !== "task_updated" &&
          typeof (message as { subtype?: unknown }).subtype === "string" &&
          (message as { subtype: string }).subtype.startsWith("task_")
        ) {
          // Fail-visible (こはく指示 2026-08-09): a task_* subtype
          // sdkMessageToTask() does not recognize (any future addition;
          // task_updated is known and has no place in the task envelope) —
          // or a task_notification whose status fell outside
          // completed/failed/stopped — must not vanish silently, and must
          // not be allowed to skew the active-task count either.
          this.#warn(
            `[kaoiro] unrecognized task_* message: subtype=${(message as { subtype: string }).subtype}`,
          );
        }
        // Compaction / conversation-reset notices (phase-28 A1, #158). Emitted
        // as their own log line rather than folded into sdkMessageToLogs: that
        // mapper is shared with resume history reconstruction (history.ts), and
        // these are live-session observations, not transcript content.
        const compact = sdkMessageToCompactNotice(message);
        if (compact) {
          this.#setCompacting(compact.kind === "compacting");
          this.#emitLog({ kind: "system", text: compact.text });
          // A boundary or a reset ENDS the context epoch the current reading
          // belongs to; `compacting` / a failed `compact_result` do not (nothing
          // was discarded yet). 藤 review MF1.
          if (
            compact.kind === "compact_boundary" ||
            compact.kind === "conversation_reset"
          ) {
            if (compact.kind === "conversation_reset") {
              // The public SDK contract does not establish conversation_reset
              // as a no-ResultMessage terminal boundary. Until that is measured,
              // conservatively retain the active correlation: only the actual
              // ResultMessage or stream EOF opens the input barrier. This avoids
              // letting a buffered A result settle a newly-yielded B (#236).
              // ADR-0055 Stage A (code-review-assessment round 1): every
              // reservation still queued was written for a conversation
              // that no longer exists. Left uncleared, the head would sit
              // and fire on some LATER, unrelated compact_boundary —
              // injecting a note claiming "you left yourself this" into a
              // context that never wrote it. The WHOLE queue is discarded,
              // not just the head: a reset ends every outstanding
              // reservation's conversation alike. Symmetric with
              // #invalidateContextEpoch just below, which already treats
              // compact_boundary and conversation_reset alike.
              this.#resumeReservations.length = 0;
              this.#resumeResetGeneration++;
              for (const turn of this.#queue.filter(turn => turn.resumeId)) {
                this.#emitLog({ kind: "system", text: JSON.stringify({ event: "resume_receipt_cancelled", receipt_id: turn.resumeId, reason: "reset_before_write", submitted: false }) });
              }
              this.#queue.splice(0, this.#queue.length, ...this.#queue.filter(turn => !turn.resumeId));
              if (this.#pendingPushedReceipt?.kind === "resume") this.#rejectResumeReceipt(this.#pendingPushedReceipt, "reset_after_write");
              this.#emitSessionLifecycle("conversation_reset");
            }
            this.#invalidateContextEpoch(compact.tokens);
            // ADR-0055 Stage A: fires ONLY on an actual compaction boundary,
            // never on conversation_reset (see #maybeFireResumeReservation's
            // own doc for why).
            if (compact.kind === "compact_boundary") {
              // Trigger is resolved BEFORE the FIFO shift below: the queue's
              // current (pre-shift) state is what tells us whether THIS
              // boundary's own /compact was queued by request_compact.
              this.#emitSessionLifecycle(
                "compact_boundary",
                this.#resolveCompactTrigger(compact.sdkTrigger),
              );
              this.#maybeFireResumeReservation();
            }
          } else if (compact.kind === "compact_result") {
            // ADR-0055 Stage A: a failed compaction never reaches
            // compact_boundary, so its FIFO slot has to be retired
            // here instead — otherwise it would fire on some later,
            // unrelated SUCCESSFUL boundary. Does not touch the context
            // epoch: nothing was discarded (藤 review MF1, same reasoning
            // as `compacting` just above).
            this.#consumeFailedResumeReservation();
            this.#emitSessionLifecycle("compact_failed");
          } else if (compact.kind === "compacting") {
            this.#emitSessionLifecycle("compacting");
          }
        }
        // An SDK-side model switch (issue #363): a safeguard refusal retried
        // on another model. Surfaced on stderr and in the transcript, and —
        // for a session-scope swap — as the display-only fallback model so
        // the operator can see it and decide whether to switch back.
        const fallback = sdkMessageToModelFallback(message);
        if (fallback) this.#applyModelFallback(fallback);
        const sdkErrorClass = this.#pendingAssistantErrorCode;
        const result = sdkMessageToResult(message, sdkErrorClass);
        if (result) {
          // issue #287: every result message closes the turn, so the
          // pending code must not survive to a later, unrelated turn —
          // clear it whether or not this result actually consumed it
          // (e.g. a plain success has no error_code to carry).
          this.#pendingAssistantErrorCode = undefined;
          if (this.#unattributedTerminalFrozen) continue;
          const retired = this.#matchRetiredResult(message);
          if (retired === "duplicate") continue;
          if (retired === "conflict") {
            this.#failStopLive("a retired result index was reused with a different identity; host admission stopped until this wrapper is relaunched");
            continue;
          }
          this.#pendingNative?.controller.abort();
          this.#pendingNative = undefined;
          const lease = this.#activeTurn ? this.#nativeLeases.get(this.#activeTurn.turnToken) : undefined;
          if (lease && !this.#nativeTerminalMatches(lease.origin, lease.sources, message)) {
            // The active turn holds this lease, so the common decision stops the host here.
            this.#nativeEvidenceFailed("terminal_origin_conflict", "native continuation terminal origin conflicts with its opener");
            continue;
          }
          const notificationResult = lease !== undefined || (message as { origin?: { kind?: string } }).origin?.kind === "task-notification";
          const ownerKind = this.#activeTurn?.kind;
          const liveInterval = this.#foreignOccupancy !== null || this.#activeTurn !== null;
          if (liveInterval && !this.#resultIndexAdvances(message)) {
            this.#failStopLive("terminal under a live root interval has a missing or regressing result index; host admission stopped until this wrapper is relaunched");
          } else if (this.#intervalAmbiguous) {
            this.#failStopLive(this.#foreignOccupancy !== null
              ? "foreign root interval identity ambiguous at its terminal; host admission stopped until this wrapper is relaunched"
              : "notification result ownership ambiguous; host admission stopped until this wrapper is relaunched");
          } else if (this.#foreignOccupancy !== null) {
            this.#drainForeignOccupancy(message, result);
          } else if (notificationResult && ownerKind !== "sdk_notification") {
            // A late SDK continuation must never settle a newly yielded wrapper input.
            // result.origin has no prompt ID, so even a tagged result cannot
            // prove which rejected prompt ended or clear an earlier collision.
            this.#emitResult(result, sdkMessageToCost(message));
            this.#clearNotificationCandidates();
            this.#raiseSendingAfterShownResult(result);
          } else if (!notificationResult && ownerKind === "sdk_notification") {
            this.#failStopLive("notification result lacks task-notification ownership; host admission stopped until this wrapper is relaunched");
          } else if (!liveInterval && this.#pendingPushedReceipt?.kind === "resume") {
            this.#rejectResumeReceipt(this.#pendingPushedReceipt, "unowned_terminal", {
              result_index: message.type === "result" ? message.result_index : undefined, session_id: this.#sessionId });
          } else if (result.is_error) {
            this.#emitResult(result, sdkMessageToCost(message));
            const terminalReason = sdkMessageToTerminalReason(message);
            this.#warn(`[kaoiro] claude turn failure: ${JSON.stringify({ terminal_reason: boundedFailureField(terminalReason, FAILURE_REASONS), assistant_error_class: boundedFailureField(result.error_code, FAILURE_CLASSES) })}`);
            const rateLimit = message.type === "result" && message.subtype === "success" && message.is_error &&
              terminalReason === "api_error" && result.error_code === "rate_limit";
            this.#completeActiveTurn(
              {
                ...(!rateLimit && terminalReason !== undefined ? { reason: terminalReason === "blocking_limit" ? "prompt_too_long"
                  : sdkErrorClass === undefined && result.error_code === AUTO_MODE_UNCHECKED ? AUTO_MODE_UNCHECKED : terminalReason } : {}),
                ...(rateLimit ? { detail: "rate limit" } : result.error_detail !== undefined
                  ? { detail: result.error_detail }
                  : {}),
              },
              true,
            );
          } else {
            if (this.#sessionId !== null) {
              this.#options.recovery?.confirm(this.#sessionId);
              if (this.#options.recovery?.failure) break;
            }
            this.#emitResult(result, sdkMessageToCost(message));
            this.#completeActiveTurn(undefined, true);
          }
          this.#noteResultIndex(message);
          this.#toolNames.clear();
        }

      }
    } catch (err) {
      // issue #391: aborting #abort makes the SDK reject the in-flight
      // readMessages() iteration with its own exported `AbortError`
      // ("Operation aborted" on @anthropic-ai/claude-agent-sdk 0.3.327).
      // That rejection is an expected SIDE EFFECT of our own abort, not a
      // failure — propagating it would make a runner-initiated SIGTERM
      // report disconnectReason="crash" and a non-zero exit code for what
      // is an ordinary, requested shutdown.
      //
      // Narrowly scoped to avoid masking a real fault: `this.#closed` alone
      // is not enough — #failStopForWatchdog also sets it (deliberately
      // leaving this same loop running per its own contract), so a genuine
      // SDK/transport error arriving after a watchdog fail-stop must still
      // propagate. `this.#abort` is aborted only by close() and by the
      // admission and receipt-timeout fail-stops, so pairing the error's type
      // with the signal's state identifies a rejection caused by our own
      // abort. Once aborted, the SDK rejects with AbortError however the CLI
      // ends, so a CLI crash after such a fail-stop also ends as a stop.
      if (!(err instanceof AbortError) || this.#abort?.signal.aborted !== true) {
        throw err;
      }
    } finally {
      this.#invalidateNative();
      // A stream can end without a result (for example when its process dies),
      // and query construction/iteration can throw before a ResultMessage.
      // Both are hard terminal boundaries for every accepted turn.
      this.#pendingApprovals.clear();
      this.#finishHost("stream_eof");
      await this.settleProbes();
    }
  }

  /** Opens a canUseTool wait owned by the currently SDK-active turn. The
   *  returned `abandoned` promise settles only if that turn is torn down
   *  first, so the caller races it against the operator's decision. */
  #beginTurnBoundWait(
    kind: "permission" | "question",
    signal?: AbortSignal,
  ): {
    abandoned: Promise<typeof ABANDONED_WAIT>;
    ownsActiveTurn: () => boolean;
    unowned: boolean;
    /** Drops the authoritative pending record if it is still this wait's. */
    clearPending: () => void;
    release: () => void;
  } {
    const owner = this.#activeTurn?.turnToken ?? null;
    let abandon!: () => void;
    const abandoned = new Promise<typeof ABANDONED_WAIT>((resolve) => {
      abandon = () => resolve(ABANDONED_WAIT);
    });
    const pending =
      kind === "permission" ? this.#pendingPermission : this.#pendingQuestion;
    const wait: TurnBoundWait = {
      owner,
      kind,
      requestId: pending?.request_id ?? null,
      abandon,
    };
    this.#turnBoundWaits.add(wait);
    // The CLI cancels an outstanding can_use_tool control request and the SDK
    // aborts this signal (measured 2026-09-05: 2ms after Query.interrupt()).
    // That also covers a request cancelled while its turn keeps running,
    // which no turn boundary would ever settle. It routes through the SAME
    // primitive as the boundary: abandoning without invalidating the decider
    // request leaves an answerable id whose late answer clears a LATER
    // request's slot (issue #285 review round 1, M1).
    const onAbort = (): void => {
      this.#abandonWait(wait);
    };
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    return {
      abandoned,
      unowned: owner === null && this.#everStartedTurn,
      // A wait with no owner cannot legitimately resume anything once this
      // host has started routing turns through #input(): there is no turn to
      // return to. Hosts driven without the input barrier keep the plain
      // comparison so their unowned waits behave as before. A background
      // subagent does ask while the parent is at rest (measured with CLI
      // 2.1.358); #settleUnownedWait ends such a wait.
      ownsActiveTurn: () =>
        owner === null && this.#everStartedTurn
          ? false
          : (this.#activeTurn?.turnToken ?? null) === owner,
      clearPending: () => {
        this.#clearPendingFor(wait);
      },
      release: () => {
        signal?.removeEventListener("abort", onAbort);
        // Removal only: a wait that reached its own settlement legitimately
        // must NOT invalidate the decider request it just answered.
        this.#turnBoundWaits.delete(wait);
        // Every way out of a wait ends in its caller's `finally`.
        if (owner !== null) this.#options.onTurnWaitEnded?.({ turnToken: owner });
      },
    };
  }

  /** The one way a wait is abandoned, whichever side noticed first: the SDK
   *  cancelling its control request, or the turn ending under it. Idempotent
   *  through Set membership, so the decider request is invalidated exactly
   *  once even when both fire. Returns whether this call was the one that
   *  abandoned it. */
  #abandonWait(wait: TurnBoundWait): boolean {
    if (!this.#turnBoundWaits.delete(wait)) return false;
    if (wait.requestId !== null) {
      this.#options.cancelDecision?.(wait.kind, wait.requestId);
    }
    this.#clearPendingFor(wait);
    wait.abandon();
    return true;
  }

  /** Drops the authoritative pending record ONLY when it is still this
   *  wait's own. The slot is single (ADR-0022 / ADR-0027) and a concurrent
   *  call may already hold it; clearing then hides a dialog that is still
   *  live and answerable. A wait with no request id predates any decider
   *  that stamps one, so it keeps the original unconditional clear. */
  #clearPendingFor(wait: TurnBoundWait): void {
    if (wait.kind === "permission") {
      if (
        wait.requestId === null ||
        this.#pendingPermission?.request_id === wait.requestId
      ) {
        this.#pendingPermission = null;
      }
      return;
    }
    if (
      wait.requestId === null ||
      this.#pendingQuestion?.request_id === wait.requestId
    ) {
      this.#pendingQuestion = null;
    }
  }

  /** Abandons every wait the given turn owns and withdraws their operator
   *  dialog records. Returns whether anything was withdrawn, so the caller
   *  can decide whether a state_change is owed to drop the dialog. */
  #abandonTurnBoundWaits(turnToken: string | undefined): boolean {
    if (turnToken === undefined) return false;
    let withdrew = false;
    for (const wait of [...this.#turnBoundWaits]) {
      if (wait.owner !== turnToken) continue;
      if (this.#abandonWait(wait)) withdrew = true;
    }
    return withdrew;
  }

  async approveConversationClose(
    input: Record<string, unknown>, signal?: AbortSignal,
  ): Promise<PermissionDecision> {
    const turn = this.#activeTurn;
    if (!turn || this.#closed || this.#admissionFailStopped || signal?.aborted) {
      return { allow: false };
    }
    const decision = await this.#canUseTool(CLOSE_CONVERSATION_TOOL_FQN, input, signal);
    return { allow: decision.behavior === "allow" && this.#activeTurn === turn &&
      !this.#closed && !this.#admissionFailStopped && !signal?.aborted };
  }

  async #canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    options?: Parameters<typeof offerFor>[2],
  ): Promise<PermissionResult> {
    // AskUserQuestion arrives via canUseTool too, but needs a structured
    // dialog and a structured answer, not allow/deny (ADR-0027). Branch to the
    // question path when a decider is wired; else fall through to allow/deny.
    const decideQuestion = this.#options.decideQuestion;
    if (toolName === "AskUserQuestion" && decideQuestion) {
      return this.#askUserQuestion(decideQuestion, input, signal);
    }
    // The server's acceptance of a send establishes the conversation
    // and recipient pair, even if SDK policy skipped the dialog.
    // Only a matching pair in the current epoch can skip the broker.
    const autoAllow = this.#options.interAgentAutoAllow;
    if (toolName === INTER_AGENT_TOOL_FQN && autoAllow) {
      const conversationId = input.conversation_id;
      const to = input.to;
      if (
        typeof conversationId === "string" &&
        typeof to === "string" &&
        autoAllow(conversationId, to)
      ) {
        return { behavior: "allow", updatedInput: input };
      }
    }
    // ADR-0055 phase-33 Stage A: an oversized request_compact input would
    // otherwise reach the broker's approval dialog, which silently drops
    // the payload past its own serialized ceiling — the operator would be
    // approving a call whose body they cannot actually read. Denying here,
    // before decide() runs, means that dialog never appears at all rather
    // than appearing truncated.
    if (toolName === REQUEST_COMPACT_TOOL_FQN) {
      const validation = validateRequestCompactInput(input);
      if (!validation.ok) {
        return { behavior: "deny", message: validation.message };
      }
    }
    if (this.#refusesWait(signal)) return { behavior: "deny", message: ABANDONED_WAIT_MESSAGE };
    const decide = this.#options.decidePermission;
    // Kick off the decider FIRST so it (synchronously, in the broker
    // case) calls setPendingPermission before we transition the state
    // machine. The resulting state_change(waiting_permission) then carries
    // ext.pending_permission in a single envelope (ADR-0022 F3) — no
    // empty-then-stamped flicker. Fail closed: deny when no decider is
    // wired.
    let offer: ReturnType<typeof offerFor> = null;
    try {
      if (options) offer = offerFor(toolName, input, options);
    } catch {
      this.#warn("[kaoiro] session permission offer unavailable");
    }
    const offerId = offer?.public.id;
    const decisionPromise: Promise<PermissionDecision> = decide
      ? Promise.resolve(offer
        ? decide(toolName, input, offer.public) : decide(toolName, input))
      : Promise.resolve({ allow: false });
    // A decider that rejects after the wait was abandoned has no awaiter
    // left below; keep the rejection handled either way.
    void decisionPromise.catch(() => {});
    const wait = this.#beginTurnBoundWait("permission", signal);
    this.#apply({ kind: "permission_request" });
    try {
      const decision = await Promise.race([decisionPromise, wait.abandoned]);
      if (decision === ABANDONED_WAIT) {
        return { behavior: "deny", message: ABANDONED_WAIT_MESSAGE };
      }
      if (!decision.allow) {
        return { behavior: "deny", message: decision.message ?? "denied" };
      }
      if (decision.remember === undefined) {
        return { behavior: "allow", updatedInput: input };
      }
      if (!offer || decision.remember !== offerId || signal?.aborted) {
        return { behavior: "deny", message: "invalid permission offer" };
      }
      const update = sessionUpdate(offer.rules);
      this.#emitLog({ kind: "system", text: historyLine(offer.rules) });
      return { behavior: "allow", updatedInput: input,
        updatedPermissions: [update] };
    } catch {
      // A throwing decider denies safely rather than crashing the session.
      return { behavior: "deny", message: "permission decision failed" };
    } finally {
      wait.release();
      // Broker has already moved the slot on in its settle path; the
      // permission_resolved state_change just needs to emit. A decider
      // that did NOT touch pending leaves the prior value untouched, so
      // belt-and-braces clear it here too — but only when the slot is still
      // this wait's own (issue #285 review round 1, M2).
      wait.clearPending();
      // issue #285: only the turn that asked may resume. permission_resolved
      // re-enters tool_running unconditionally, so letting a wait whose turn
      // already ended emit it strands the agent in a busy state that no SDK
      // frame will ever leave.
      if (wait.ownsActiveTurn()) this.#apply({ kind: "permission_resolved" });
      else if (wait.unowned) this.#settleUnownedWait();
    }
  }

  /** AskUserQuestion branch of #canUseTool (ADR-0027). Mirrors the permission
   *  path: kick off the decider first (it stamps ext.pending_question via
   *  setPendingQuestion), transition to waiting_question, then return the
   *  operator's answers to the SDK as updatedInput.answers — or deny on
   *  cancellation / error. */
  async #askUserQuestion(
    decide: (
      questions: Question[],
    ) => Promise<QuestionDecision> | QuestionDecision,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PermissionResult> {
    if (this.#refusesWait(signal)) return { behavior: "deny", message: ABANDONED_WAIT_MESSAGE };
    const questions = Array.isArray(input.questions)
      ? (input.questions as Question[])
      : [];
    const decisionPromise = Promise.resolve(decide(questions));
    void decisionPromise.catch(() => {});
    const wait = this.#beginTurnBoundWait("question", signal);
    this.#apply({ kind: "question_request" });
    try {
      const decision = await Promise.race([decisionPromise, wait.abandoned]);
      if (decision === ABANDONED_WAIT) {
        return { behavior: "deny", message: ABANDONED_WAIT_MESSAGE };
      }
      if (decision.cancelled) {
        return { behavior: "deny", message: "kaoiro: question cancelled" };
      }
      return {
        behavior: "allow",
        updatedInput: { ...input, answers: decision.answers ?? {} },
      };
    } catch {
      return { behavior: "deny", message: "question decision failed" };
    } finally {
      wait.release();
      wait.clearPending();
      // Same ownership rule as the permission path (issue #285).
      if (wait.ownsActiveTurn()) this.#apply({ kind: "question_resolved" });
      else if (wait.unowned) this.#settleUnownedWait();
    }
  }

  #apply(event: AdapterEvent, peerResult = false): void {
    // The SDK stream still has to be consumed after a watchdog fail-stop so a
    // late ResultMessage/EOF can settle its exact token. Its ordinary state
    // transitions must not overwrite the operator-visible sticky error,
    // including permission/question finally callbacks that also use #apply.
    if (this.#admissionFailStopped) return;
    // The next root's init must not hide a request that is still open.
    if (event.kind === "session_init" && this.#showsOpenWait(this.#machine.state)) return;
    const { next, emitted } = stepState(this.#machine, event);
    this.#machine = next;
    for (const state of emitted) {
      this.#emitState(state, peerResult && state === "waiting_input");
    }
  }

  /** A request that is already over opens no dialog and shows no wait. A turn
   *  that still drains after close() may ask. */
  #refusesWait(signal?: AbortSignal): boolean {
    return signal?.aborted === true || this.#admissionFailStopped || (this.#closed && this.#activeTurn === null);
  }

  #showsOpenWait(state: KaoiroState): boolean {
    return this.#turnBoundWaits.size > 0 && (state === "waiting_permission" || state === "waiting_question");
  }

  /** A wait that no turn owned has ended: a background subagent asked while
   *  the parent was at rest (issue #2263). Publishes the record without it, and
   *  leaves the wait state unless the parent's own frames already did. A
   *  foreign interval is left to its own frames. */
  #settleUnownedWait(): void {
    if (this.#admissionFailStopped || this.#closed) return;
    const { state } = this.#machine;
    if (state === "waiting_permission" || state === "waiting_question") {
      const left = [...this.#turnBoundWaits].at(-1);
      if (left) this.#machine = { ...this.#machine, state: left.kind === "permission" ? "waiting_permission" : "waiting_question" };
      else if (this.#foreignOccupancy === null) {
        this.#machine = initialMachineState(this.#activeTurn !== null || this.#pendingPushedReceipt !== null ||
          this.#queue.some(turn => this.#willReachSdk(turn)) ? "sending" : "waiting_input");
      }
    }
    this.#emitState(this.#machine.state);
  }

  /** issue #285: a busy state with no SDK-active turn is unreachable by
   *  design — no SDK frame is coming, so nothing will ever leave it and the
   *  agent reads as working forever. Warn rather than throw: the operator
   *  still needs whatever output remains, and killing the wrapper would not
   *  recover the turn either. Gated on a turn having ever started, because a
   *  host driven without the input barrier (fake-SDK tests) legitimately has
   *  no owner for any state it emits. */
  #assertTurnBackedState(state: KaoiroState): void {
    if (this.#activeTurn !== null || this.#foreignOccupancy !== null || !this.#everStartedTurn) return;
    if (!TURN_BACKED_STATES.has(state) || this.#showsOpenWait(state)) return;
    this.#warn(
      `[kaoiro] invariant: ${state} emitted with no active turn; ` +
        "no SDK frame can leave this state",
    );
  }

  #emitState(state: KaoiroState, peerResult = false): void {
    this.#assertTurnBackedState(state);
    this.#options.onState(
      makeStateChange(
        this.#config,
        state,
        this.#now(),
        {},
        {
          ...this.#statusExt(true),
          ...(peerResult ? { turn_origin: "peer" } : {}),
        },
      ),
    );
  }

  /** Non-consuming ext snapshot for the CLI's synthetic initial idle
   * envelope. Unlike initialStatusExt(), this includes resolved startup and
   * resume fields already known by the constructed host. */
  statusExtSnapshot(): Record<string, unknown> {
    return this.#statusExt(false);
  }

  /** Current Claude Code status meta as an ext object (#16). Empty keys are
   *  omitted so an envelope only carries what the SDK has surfaced so far.
   *  pending_permission is the authoritative pending-record (ADR-0022)
   *  carried while waiting_permission is in flight. */
  #compacting = false;

  #setCompacting(active: boolean): void {
    if (active && this.#closed) return;
    if (this.#compacting === active) return;
    this.#compacting = active;
    this.#emitState(this.#machine.state);
  }

  #statusExt(consumeOneShot = false): Record<string, unknown> {
    const effectiveStatus = this.#effectiveStatusSnapshot();
    const ext: Record<string, unknown> = {
      ...initialStatusExt(),
      ...(this.#compacting ? { compacting: true } : {}),
      ...effectiveStatusEnvelopeFields(effectiveStatus),
    };
    // Session capabilities (ADR-0034 F1/F4, phase-15 15-14): advertised
    // from the first state_change onward (no SDK init await). Claude Code
    // accepts uploads and provides the SDK's
    // native AskUserQuestion — both true unconditionally today. If the
    // SDK later attaches conditions, split the constants into fields
    // and update them from init / status meta.
    // supports_session_reset (ADR-0036 F5, phase-17 17-6 flip): with the
    // runner supervisor's fresh relaunch + rollback + snapshot re-apply
    // (17-5) and the server's SessionResets orchestration + two-phase
    // completion (17-4/5) landed, the session now provides the F2
    // fresh-relaunch + completion handshake required to advertise this
    // as `true`. Both modes are supported: `new` keeps the log ring +
    // adds a boundary marker, `clear` resets the display projection
    // before appending its boundary. The dashboard's Composer intercept
    // (chunk δ 17-8) is the last piece; until that lands the ordinary
    // send_instruction path handles `/new`・`/clear` as reserved-command
    // rejects, so the capability=true stamp is safely observable but
    // does not yet reach a user-triggerable code path.
    if (this.#effortPending !== null) ext.pending_effort = this.#effortPending;
    if (this.#effortResetOnce) {
      ext.effort_reset = true;
      if (consumeOneShot) this.#effortResetOnce = false;
    }
    if (this.#switchErrorOnce !== null) {
      ext.switch_error = this.#switchErrorOnce;
      if (consumeOneShot) this.#switchErrorOnce = null;
    }
    const activeEffortLevels = this.#effortLevelsForCatalogEntries(
      this.#effortCatalogEntriesForActiveModel(),
    );
    const caps = ext.session_capabilities as Record<string, unknown>;
    ext.session_capabilities = {
      ...caps,
      supports_effort_switch: activeEffortLevels.length > 0,
    };
    if (this.#cwd !== null) ext.cwd = this.#cwd;
    if (this.#slashCommands !== null) ext.slash_commands = this.#slashCommands;
    if (this.#models !== null) ext.models = this.#models;
    // Keep this persistent so reconnecting clients know the live Query retry
    // cap remains exhausted even when a probe catalog is available.
    if (
      this.#modelsRetryCount >= MAX_MODEL_REFRESH_RETRIES &&
      !this.#modelsSucceeded
    ) {
      ext.models_error = true;
    }
    if (this.#context !== null) {
      ext.context = this.#context;
      ext.context_budget = contextBudgetFor(
        this.#context.used_tokens,
        this.#context.max_tokens,
        this.#config.context_work_budget_percent,
      );
    }
    if (this.#rateLimits.size > 0) {
      ext.rate_limits = Object.fromEntries(this.#rateLimits);
    }
    if (this.#pendingPermission !== null) {
      ext.pending_permission = this.#pendingPermission;
    }
    if (this.#pendingQuestion !== null) {
      ext.pending_question = this.#pendingQuestion;
    }
    if (this.#resumeSnapshot !== null) {
      ext.resume_snapshot = this.#resumeSnapshot;
      ext.resume_drift = computeResumeDrift(
        this.#resumeSnapshot,
        effectiveStatus.resolved,
      ).filter((entry) => !this.#operatorSwitchedFields.has(entry.field));
    }
    return ext;
  }

  #applySlashCommands(commands: string[], source: SlashCommandsSource): boolean {
    const currentPriority =
      this.#slashCommandsSource !== null
        ? SLASH_COMMANDS_PRIORITY[this.#slashCommandsSource]
        : 0;
    const newPriority = SLASH_COMMANDS_PRIORITY[source];
    if (newPriority < currentPriority) {
      return false;
    }
    const unchanged =
      this.#slashCommands !== null &&
      this.#slashCommands.length === commands.length &&
      this.#slashCommands.every((c, i) => c === commands[i]);
    this.#slashCommands = commands;
    this.#slashCommandsSource = source;
    return !unchanged;
  }

  /** Records the active model, working directory, and slash commands from
   *  session init (#16, #34). */
  #applyInitMeta(meta: {
    model?: string;
    cwd?: string;
    slash_commands?: string[];
    permission_mode?: string;
    fast_mode?: string;
  }): void {
    if (meta.model !== undefined) this.#observeReportedModel(meta.model);
    if (meta.cwd !== undefined) this.#cwd = meta.cwd;
    if (meta.slash_commands !== undefined) {
      this.#applySlashCommands(meta.slash_commands, "live_query");
    }
    if (meta.permission_mode !== undefined) {
      this.#permissionMode = meta.permission_mode;
    }
    if (meta.fast_mode !== undefined) this.#fastMode = meta.fast_mode;
  }

  /** Records the model the engine says it runs (issue #363): an init or
   *  context-usage report, or — `fromNotice` — the target of a session-scope
   *  refusal fallback. Without an explicit pick the host follows the engine
   *  as before. With one, #model is left alone whatever the report says;
   *  the divergence the operator sees is derived by #engineFallbackModel. */
  #observeReportedModel(reported: string, fromNotice = false): void {
    this.#engineModel = { model: reported, from_notice: fromNotice };
    if (this.#hasExplicitPick()) return;
    // SDK-delegated: this is the engine's own default (or a mid-session
    // setModel confirmation); stamp "default" so ext.model never ships
    // without ext.model_source.
    this.#model = reported;
    if (this.#modelSource === null) this.#modelSource = "default";
  }

  /** An operator / config / env pick is in force, as opposed to the host
   *  following whatever the engine reports (source "default"). */
  #hasExplicitPick(): boolean {
    return (
      this.#model !== null &&
      this.#modelSource !== null &&
      this.#modelSource !== "default"
    );
  }

  /** The display-only fallback model (issue #363): the engine's latest
   *  report when it names a model other than the explicit pick, else null.
   *  Derived on every snapshot rather than stored, so the verdict always
   *  reflects the current catalog and the latest report: a catalog that
   *  lands after a fallback judges the fallback, not the report before it.
   *  An undecidable report (catalog cannot resolve the pick yet) shows
   *  nothing — an alias reported in its resolved spelling must not read as
   *  a switch — unless it came from a fallback notice, which is
   *  authoritative for the swap on its own. */
  #engineFallbackModel(): string | null {
    const engine = this.#engineModel;
    if (engine === null || !this.#hasExplicitPick()) return null;
    switch (this.#compareWithPin(engine.model)) {
      case "same":
        return null;
      case "different":
        return engine.model;
      case "unknown":
        return engine.from_notice ? engine.model : null;
    }
  }

  /** Identity of what the model index projects (issue #363), for the emit
   *  dedups that run outside a state transition — context usage and catalog
   *  arrival: a reading that only moves the displayed model must still reach
   *  the dashboard before the next transition. */
  #modelViewKey(): string {
    return JSON.stringify([
      this.#model,
      this.#modelSource,
      this.#engineFallbackModel(),
    ]);
  }

  /** Whether `reported` names the same model as the explicit pick #model.
   *  SDK 0.3.289 reports `claude-opus-5-5[1m]` from init/context usage while
   *  its catalog exposes only the base `opus` alias row. For `[1m]` picks,
   *  require the exact lowercase suffix on both sides, then compare the
   *  suffix-free report with the selected alias row's resolved ID. Without a
   *  resolvable pick (the bootstrap catalog's bare `default` row), the answer
   *  remains "unknown", never "different". A report matching none of the
   *  selected row's spellings is different even when the catalog omits it; a
   *  safeguard fallback may target an older generation absent from the list. */
  #compareWithPin(reported: string): "same" | "different" | "unknown" {
    const pin = this.#model;
    if (pin === null || pin === reported) return "same";
    const pinIsOneM = pin.endsWith("[1m]");
    const reportedIsOneM = reported.endsWith("[1m]");
    // The SDK may strip [1m] from its catalog alias while retaining it in
    // init/context reports. Treat the suffix as part of model identity: only
    // compare the base IDs when both sides carry the exact lowercase suffix.
    if (pinIsOneM !== reportedIsOneM) return "different";
    const pinRows = this.#findPinnedCatalogEntries(pin);
    const ids = new Set<string>();
    let resolvable = false;
    const comparisonId = (value: string): string =>
      pinIsOneM && value.endsWith("[1m]") ? value.slice(0, -4) : value;
    for (const row of pinRows) {
      ids.add(comparisonId(row.value));
      if (typeof row.resolved_model === "string" && row.resolved_model !== "") {
        ids.add(comparisonId(row.resolved_model));
        resolvable = true;
      }
    }
    if (!resolvable) return "unknown";
    if (pinIsOneM) {
      return ids.has(comparisonId(reported)) ? "same" : "different";
    }
    const reportedRows = this.#findCatalogEntries(reported);
    if (reportedRows.length === 0) return "different";
    return reportedRows.some(
      (row) =>
        ids.has(row.value) ||
        (typeof row.resolved_model === "string" && ids.has(row.resolved_model)),
    )
      ? "same"
      : "different";
  }

  /** Surfaces an SDK refusal fallback (issue #363): stderr diagnostic,
   *  transcript line, and — for a session-scope swap — the one-shot
   *  switch_error plus the fallback model as the engine's latest report,
   *  which the display shows even while the catalog cannot resolve the pick.
   *  A local (subagent-only) swap leaves the session model alone and is
   *  only logged. */
  #applyModelFallback(notice: ModelFallbackNotice): void {
    this.#warn(
      `[kaoiro] model refusal ${notice.kind === "refusal_fallback" ? "fallback" : "without fallback"}: ` +
        `scope=${notice.scope} original=${notice.original_model ?? "?"} ` +
        `fallback=${notice.fallback_model ?? "-"} category=${notice.category ?? "-"}`,
    );
    this.#emitLog({ kind: "system", text: notice.text });
    if (notice.kind !== "refusal_fallback" || notice.scope !== "session") return;
    const fallbackModel = notice.fallback_model;
    if (fallbackModel === undefined) return;
    const requested = this.#model ?? notice.original_model ?? "?";
    this.#switchErrorOnce = {
      kind: "model",
      requested,
      reason: "sdk_fallback",
      rolled_back_to: fallbackModel,
    };
    this.#observeReportedModel(fallbackModel, true);
    this.#emitState(this.#machine.state);
  }

  /** Records the latest rate-limit snapshot for its window (#16). */
  #applyRateLimit(info: SDKRateLimitInfo): void {
    // The CLI's own usage screen labels `seven_day_overage_included` as the
    // Fable meter, so folding it into `seven_day` would mix two meters. Its
    // fields are ignored; the refresh after every event reads that meter from
    // the usage reply as a scoped window (issue #1090).
    if (info.rateLimitType === "seven_day_overage_included") return;
    const window = info.rateLimitType;
    if (window === undefined) return;
    const previous = this.#rateLimits.get(window);
    const nextReset =
      typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt)
        ? info.resetsAt
        : undefined;
    // A reset timestamp identifies the quota window. A partial event without
    // it is an update to that known window, so retaining utilization is safe.
    // Conversely, a finite new timestamp denotes a new window: never carry
    // old utilization into it unless this event provides a fresh value.
    const resetChanged = nextReset !== undefined && previous?.resets_at !== nextReset;
    const snapshot: {
      status?: string;
      utilization?: number;
      resets_at?: number;
    } = resetChanged ? { status: info.status } : { ...previous, status: info.status };
    // `allowed` refreshes commonly omit both utilization and resetsAt. Such a
    // no-reset partial update keeps the last measured value; a reset change
    // above intentionally starts a fresh snapshot instead.
    if (typeof info.utilization === "number" && Number.isFinite(info.utilization)) {
      snapshot.utilization = info.utilization;
    }
    if (nextReset !== undefined) {
      snapshot.resets_at = nextReset;
    }
    this.#rateLimits.set(window, snapshot);
    this.#nativeWindows.add(window);
  }

  #runOwnedProbe(includeUsage = false): Promise<ProbeOutcome> {
    let resolve!: (outcome: ProbeOutcome) => void;
    let reject!: (error: unknown) => void;
    const pending = new Promise<ProbeOutcome>((ok, fail) => {
      resolve = ok; reject = fail;
    });
    this.#probeTasks.add(pending);
    try {
      void this.#probeFn({ includeUsage, superviseProcessTree: true,
        engineExecutable: this.#config.engine_executable,
        signal: this.#startupProbeAbort.signal }).then(resolve, reject);
    } catch (error) { reject(error); }
    void pending.finally(() => this.#probeTasks.delete(pending))
      .catch(() => {});
    return pending;
  }

  /** Aborts host probes and waits for cleanup. Never rejects: signal/recovery
   * callers may discard this barrier without causing unhandled rejection. */
  settleProbes(): Promise<void> {
    this.#startupProbeAbort.abort();
    return this.#probeSettlement ??= Promise.allSettled([...this.#probeTasks])
      .then((results) => {
        if (results.some((result) => result.status === "rejected")) {
          try { writeRedactedStderr("[kaoiro] probe cleanup failed\n"); }
          catch {}
        }
      });
  }

  /** Reads the catalog and the usage limits before the first turn. A limits
   *  read that brought no current window is repeated while the host is idle;
   *  the catalog comes from the first read only. */
  async probeRateLimits(): Promise<void> {
    const first = ++this.#startupReads === 1;
    let outcome: ProbeOutcome | undefined;
    try {
      outcome = await this.#runOwnedProbe(true);
      if (this.#closed) return;
      let stateChanged = false;
      if (
        first && outcome.ok &&
        outcome.models !== undefined &&
        this.#applyProbeCatalog(outcome.models, "startup_probe")
      ) {
        stateChanged = true;
      }
      if (
        first && outcome.ok &&
        outcome.commands !== undefined &&
        outcome.commands.length > 0 &&
        this.#applySlashCommands(outcome.commands, "startup_probe")
      ) {
        stateChanged = true;
      }
      if (stateChanged) {
        this.#emitState(this.#machine.state);
      }
      if (outcome.rate_limits !== undefined) {
        this.#applyUsageRateLimits(outcome.rate_limits, false);
      }
    } catch {
      // Probe failure leaves the last accepted catalog and telemetry intact.
    }
    this.#planStartupRead(outcome);
  }

  #endStartupReads(): void {
    this.#startupReadsOver = true;
    clearTimeout(this.#startupReadTimer);
  }

  #startupReadWanted(): boolean {
    const now = Date.now() / 1000;
    return !this.#startupReadsOver && ![...this.#rateLimits.values()].some(
      ({ utilization, resets_at }) => utilization !== undefined &&
        (resets_at === undefined || resets_at > now));
  }

  #planStartupRead(outcome: ProbeOutcome | undefined): void {
    if (!this.#startupReadWanted()) return;
    let line = "claude-code: startup usage not offered";
    if (outcome?.usage_gap !== "not_offered") {
      // A probe that was not seen to end may still run: never start another.
      const ended = outcome?.retired === true;
      const gap = ended ? STARTUP_READ_GAPS_MS[this.#startupReads - 1] : undefined;
      const delay = gap === undefined ? undefined : gap * (1 + Math.random() / 5);
      if (delay !== undefined) {
        this.#startupReadTimer = setTimeout(() => {
          // Nothing awaits between this check and the spawn.
          if (this.#startupReadWanted()) void this.probeRateLimits();
        }, delay);
        this.#startupReadTimer.unref();
      }
      const why = outcome?.usage_gap ??
        (outcome?.rate_limits ? "no_window" : outcome?.reason ?? "invalid_output");
      line = `claude-code: startup usage read failed (${why}${ended ? "" : ", end not seen"}), ` +
        `${this.#startupReads} of ${STARTUP_READ_GAPS_MS.length + 1}, ` +
        (delay === undefined ? "none before the first turn" : `next in ${(delay / 60_000).toFixed(1)} min`);
    }
    try { this.#warn(line); } catch { /* A diagnostic must not change the reads. */ }
  }

  #applyUsageRateLimits(rateLimits: ProbeRateLimits, native: boolean): void {
    let changed = false;
    for (const window of ["five_hour", "seven_day"] as const) {
      const reported = rateLimits[window];
      if (reported === null || reported === undefined) continue;
      const value = usageWindowValue(reported);
      if (value === undefined) continue;
      // A startup probe reading never replaces a window that a native
      // source has set; other windows still take it (issue #1090).
      if (!native && this.#nativeWindows.has(window)) continue;
      if (native) this.#nativeWindows.add(window);

      const previous = this.#rateLimits.get(window);
      // Only native sources update a window in parts. A startup read stands
      // alone: an earlier one may have read another period.
      const next = { ...(native ? previous : undefined), ...value };
      if (
        previous?.status === next.status &&
        previous?.utilization === next.utilization &&
        previous?.resets_at === next.resets_at
      ) continue;
      this.#rateLimits.set(window, next);
      changed = true;
    }
    if (this.#applyScopedRows(rateLimits.model_scoped, native)) changed = true;
    if (changed) this.#emitState(this.#machine.state);
  }

  /** Applies the usage reply's per-model weekly rows (`model_scoped`) as
   *  `seven_day_<name>` windows. Returns whether `#rateLimits` changed.
   *
   *  - Key: only a one-word ASCII name; never an event-owned key.
   *  - Identity: a key keeps the exact name that published it. A second
   *    spelling, from either source or twice in one reply, hides the key for
   *    the wrapper lifetime, so a changed name never shows a wrong value.
   *  - Value: the last observed one. A new reset without a usable
   *    utilization drops the old utilization. A probe row replaces the whole
   *    window.
   *  - Removal: only an explicitly empty native array, which lists no
   *    per-model window at all. An absent or non-empty array removes nothing.
   *  - Precedence: a probe row applies only to a key no native row has set,
   *    and never after an explicitly empty native array. */
  #applyScopedRows(raw: unknown, native: boolean): boolean {
    if (!Array.isArray(raw)) return false;
    let changed = false;
    if (raw.length === 0) {
      if (!native) return false;
      this.#nativeScopedEmptySeen = true;
      for (const key of this.#scopedNames.keys()) {
        if (this.#rateLimits.delete(key)) changed = true;
      }
      this.#scopedNames.clear();
      return changed;
    }
    const rows = new Map<
      string,
      { name: string; value: { utilization?: number; resets_at?: number } }
    >();
    const repeated = new Set<string>();
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const row = item as Record<string, unknown>;
      const name = row.display_name;
      if (typeof name !== "string" || !SCOPED_WINDOW_NAME.test(name)) continue;
      const key = `seven_day_${name.toLowerCase()}`;
      if (EVENT_OWNED_WINDOWS.has(key)) continue;
      const value = usageWindowValue(row);
      if (value === undefined) continue;
      if (rows.has(key)) repeated.add(key);
      else rows.set(key, { name, value });
    }
    for (const [key, { name, value }] of rows) {
      if (this.#ambiguousScoped.has(key)) continue;
      const known = this.#scopedNames.get(key);
      if (repeated.has(key) || (known !== undefined && known !== name)) {
        this.#ambiguousScoped.add(key);
        this.#scopedNames.delete(key);
        if (this.#rateLimits.delete(key)) changed = true;
        continue;
      }
      if (
        !native &&
        (this.#nativeScopedEmptySeen || this.#nativeScopedKeys.has(key))
      ) continue;
      if (native) this.#nativeScopedKeys.add(key);
      this.#scopedNames.set(key, name);

      const previous = this.#rateLimits.get(key);
      const resetChanged =
        value.resets_at !== undefined && previous?.resets_at !== value.resets_at;
      const next = { ...(native && !resetChanged ? previous : {}), ...value };
      if (
        previous?.utilization === next.utilization &&
        previous?.resets_at === next.resets_at
      ) continue;
      this.#rateLimits.set(key, next);
      changed = true;
    }
    return changed;
  }

  /**
   * Fetches the complete subscription-limit snapshot exposed by the SDK's
   * experimental `/usage` control request.
   *
   * `rate_limit_event` is not a complete snapshot: on SDK 0.3.220 an allowed
   * account emits only `{status, resetsAt, rateLimitType: "five_hour"}`. In
   * particular it omits both utilization and seven_day, although this control
   * response reports both. Keep the protocol's existing 0..1 utilization
   * convention by converting the control response's documented 0..100 percent
   * before stamping it into `ext.rate_limits`.
   *
   * The API is explicitly experimental, so failure and an unavailable plan are
   * best-effort no-ops. Existing sparse event data remains visible in either
   * case. */
  async #refreshRateLimits(): Promise<void> {
    if (this.#rateLimitsInflight) {
      this.#rateLimitsRefreshPending = true;
      return;
    }
    this.#rateLimitsInflight = true;
    try {
      // skipBehaviors skips the local transcript scan, which only feeds the
      // unused `behaviors` field (about 1.9 s per pre-turn call, issue #1090).
      const usage =
        await this.#query?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
          skipBehaviors: true,
        });
      if (
        this.#closed ||
        usage === undefined ||
        !usage.rate_limits_available ||
        usage.rate_limits === null
      ) {
        return;
      }

      this.#applyUsageRateLimits(usage.rate_limits, true);
    } catch {
      // Experimental optional telemetry must never disrupt the agent session.
    } finally {
      this.#rateLimitsInflight = false;
      const shouldReRun = this.#rateLimitsRefreshPending;
      this.#rateLimitsRefreshPending = false;
      if (shouldReRun && !this.#closed) void this.#refreshRateLimits();
    }
  }

  /** Fetches the selectable model list (#54, ADR-0020, ADR-0037 F6). Called
   *  fire-and-forget from init (first-chance) and from every result message
   *  (turn-driven retry). A single success caches the catalog for the rest of
   *  the session; failures count toward MAX_MODEL_REFRESH_RETRIES trials, and
   *  once the cap is reached the host stays silent until Phase 18-5's manual
   *  retry resets it. #query being unavailable is not counted as a trial —
   *  the SDK Query is racy at startup and a missing query is not a failure.
   *  `announce: false` is for a caller that emits the state itself. */
  async #refreshSupportedModels(announce = true): Promise<void> {
    if (this.#modelsSucceeded) return;
    if (this.#modelsInflight) return;
    if (this.#modelsRetryCount >= MAX_MODEL_REFRESH_RETRIES) return;
    const current = this.#query;
    if (!current) return;
    this.#modelsInflight = true;
    this.#modelsRetryCount += 1;
    try {
      const models = await current.supportedModels();
      if (!models || models.length === 0) return;
      const viewBefore = this.#modelViewKey();
      const catalogBefore = JSON.stringify(this.#models);
      this.#models = models.map((m) => ({
        value: m.value,
        display_name: m.displayName,
        description: m.description,
        ...(m.supportedEffortLevels
          ? { effort_levels: m.supportedEffortLevels }
          : {}),
        // Read-only metadata (ADR-0037 追補): absent when the SDK omits
        // resolvedModel, so ext.models keeps its pre-field shape. `""` is
        // not a canonical wire ID and collapses to absent (unknown) too.
        ...(typeof m.resolvedModel === "string" && m.resolvedModel.length > 0
          ? { resolved_model: m.resolvedModel }
          : {}),
      }));
      this.#modelsCatalogSource = "live_query";
      this.#modelsSucceeded = true;
      this.#validatePersistModelAgainstCatalog();
      // The account catalog can settle a report that was undecidable against
      // the bootstrap one (issue #363) or roll a stale persisted pick back;
      // either moves the model index, so announce it now rather than at the
      // next transition. A catalog that serialises differently changes what
      // ext.models shows under the same model, so it is announced too.
      if (
        announce &&
        (this.#modelViewKey() !== viewBefore ||
          JSON.stringify(this.#models) !== catalogBefore)
      ) {
        this.#emitState(this.#machine.state);
      }
    } catch {
      if (this.#modelsRetryCount >= MAX_MODEL_REFRESH_RETRIES) {
        // Diagnostic breadcrumb for dogfood: after the cap the host stays
        // silent, so surface the give-up moment once. Per-retry noise is
        // intentionally omitted.
        writeRedactedStderr(
          "claude-code: supportedModels() failed " +
            `${MAX_MODEL_REFRESH_RETRIES}× in a row; giving up until manual retry\n`,
        );
      }
    } finally {
      this.#modelsInflight = false;
    }
  }

  /** Fetches the available slash commands from the live Query (issue #424).
   *  Called fire-and-forget from init (first-chance) and turn boundary.
   *  When resolved, updates #slashCommands with live_query priority and emits
   *  state_change if the list changed. */
  async #refreshSupportedCommands(): Promise<void> {
    const current = this.#query;
    if (!current || typeof current.supportedCommands !== "function") return;
    try {
      const commands = await current.supportedCommands();
      if (!Array.isArray(commands) || commands.length === 0) return;
      const projected = commands
        .map(projectCommand)
        .filter((c): c is string => c !== null);
      if (this.#applySlashCommands(projected, "live_query")) {
        this.#emitState(this.#machine.state);
      }
    } catch {
      // Control request failure leaves last-known slash commands intact.
    }
  }

  /** Resolves a requested model against the measured catalog, with one
   *  compatibility case for persisted 1M aliases. SDK 0.3.289 can omit a
   *  [1m] alias row such as `opus[1m]` from supportedModels() while startup
   *  options and reports retain the suffix; use the exact base alias row for
   *  metadata without rewriting the requested string. Canonical rows do not
   *  qualify as aliases. */
  #findPinnedCatalogEntries(key: string): SupportedModel[] {
    const matches = this.#findCatalogEntries(key);
    if (matches.length > 0 || !key.endsWith("[1m]")) return matches;
    const base = key.slice(0, -4);
    const row = this.#models.find((model) => model.value === base);
    if (
      row === undefined ||
      typeof row.resolved_model !== "string" ||
      row.value === row.resolved_model
    ) {
      return [];
    }
    return [row];
  }

  /** Validates a persisted `#model` (spawn config / env / resume snapshot)
   *  against a measured catalog once a probe or #refreshSupportedModels() has
   *  populated it (ADR-0037 F8, phase-18-7). A persisted alias or canonical
   *  ID that the account no longer entitles — Anthropic drops a model, the
   *  operator's plan changes, a resume snapshot outlives its catalog — is dropped to
   *  `"default"` (BOOTSTRAP floor, always in the SDK catalog) and reported
   *  once via `#switchErrorOnce` for UI feedback. A successful idle probe can
   *  validate the pick before the first turn. Operator-explicit setModel with a floor-out value at
   *  pre-init stays a loud throw (`setModel` L717-725) — that is a dashboard
   *  bug path, not a persist path, and warrants fail-fast. */
  #validatePersistModelAgainstCatalog(): void {
    if (this.#persistedModel === null) return;
    const requested = this.#persistedModel;
    // Consume once — the snapshot represents a spawn-time input, not a
    // running state, so we should not re-fire on a later manual-retry
    // refresh cycle. Manual retry that legitimately wants to re-validate
    // could re-seed #persistedModel; the current UX has no such path.
    this.#persistedModel = null;
    if (this.#findPinnedCatalogEntries(requested).length > 0) return;
    this.#model = "default";
    // Paired reset: the explicit source (config / env / launch) that
    // supplied the alias no longer owns the effective value, mirroring the
    // #model / #modelSource pair that #applyInitMeta and setModel's
    // invalidEffort branch both maintain. Without this, ext.model_source
    // would keep reporting the original source even though its choice was
    // silently discarded, misleading whoami / dashboard consumers.
    this.#modelSource = "default";
    this.#switchErrorOnce = {
      kind: "model",
      requested,
      reason: "persist_alias_unknown",
      rolled_back_to: "default",
    };
  }

  /** Finds the catalog rows for an alias or the canonical model ID reported
   *  by the SDK. A value-exact hit is one row and always wins. Otherwise all
   *  non-empty resolved_model matches are returned so callers can derive a
   *  conservative shared effort domain. Keep this metadata-only — callers
   *  continue sending the string they were given to the SDK. */
  #findCatalogEntries(key: string): SupportedModel[] {
    const exact = this.#models.find((model) => model.value === key);
    if (exact !== undefined) return [exact];
    return this.#models.filter(
      (model) =>
        typeof model.resolved_model === "string" &&
        model.resolved_model.length > 0 &&
        model.resolved_model === key,
    );
  }

  /** Derives the effort domain for catalog matches. A value-exact lookup has
   *  one row; canonical fallback can have several and only exposes their
   *  intersection. Missing effort_levels in any canonical row fails closed. */
  #effortLevelsForCatalogEntries(models: readonly SupportedModel[]): EffortLevel[] {
    const first = models[0];
    if (first === undefined || first.effort_levels === undefined) return [];
    if (models.length === 1) return [...first.effort_levels];
    if (models.some((model) => model.effort_levels === undefined)) return [];
    return first.effort_levels.filter((level) =>
      models.slice(1).every((model) => model.effort_levels?.includes(level)),
    );
  }

  #effortCatalogEntriesForActiveModel(): SupportedModel[] {
    // The bootstrap row's optimistic levels do not identify the account model.
    if (
      this.#models.length === 1 &&
      this.#models[0]?.value === "default"
    ) {
      return [];
    }
    return this.#findPinnedCatalogEntries(this.#model ?? "default");
  }

  #effortCatalogError(level: string): EffortCatalogErrorReason | null {
    const activeModels = this.#effortCatalogEntriesForActiveModel();
    if (activeModels.length === 0) return "effort_catalog_unavailable";
    return this.#effortLevelsForCatalogEntries(activeModels).includes(
      level as EffortLevel,
    )
      ? null
      : "effort_level_unsupported";
  }

  #applyProbeCatalog(
    models: NonNullable<ProbeOutcome["models"]>,
    source: "startup_probe" | "manual_probe",
  ): boolean {
    if (
      MODEL_CATALOG_PRIORITY[this.#modelsCatalogSource] >
      MODEL_CATALOG_PRIORITY[source]
    ) {
      return false;
    }
    if (models.length === 0) return false;
    this.#models = models.map((model) => ({
      value: model.value,
      display_name: model.display_name,
      description: model.description,
      ...(model.effort_levels ? { effort_levels: [...model.effort_levels] } : {}),
      ...(model.default_effort ? { default_effort: model.default_effort } : {}),
      ...(typeof model.resolved_model === "string" && model.resolved_model.length > 0
        ? { resolved_model: model.resolved_model }
        : {}),
    })) as SupportedModel[];
    this.#modelsCatalogSource = source;
    this.#validatePersistModelAgainstCatalog();
    return true;
  }

  /** In-flight dedup for `refreshCatalogFor` (ADR-0039 F9 v2). Concurrent
   *  manual refresh callers coalesce onto ONE execution but each caller
   *  gets its own `refresh_models_result` envelope emitted by cli.ts. */
  #refreshInFlight: Promise<{
    ok: boolean;
    reason?: RefreshModelsFailReason;
    models_count?: number;
  }> | null = null;

  /** Manual `refresh_models` completion path (ADR-0039 F9 v2 = 藤 review
   *  turn-7 D2a). Concurrency-safe: dedups to a single execution; each
   *  caller receives the shared outcome, cli.ts emits a per-request
   *  refresh_models_result envelope. On success: replaces `#models`,
   *  clears the retry cap, and emits a fresh state_change so the paired
   *  AgentDetail's model/effort switches repopulate WITHOUT waiting for
   *  the next natural state transition (fresh-idle wrappers otherwise
   *  never move). On failure: keeps the previous `#models` (last-known
   *  good) so the operator does not regress to the bootstrap floor. */
  async refreshCatalogFor(): Promise<{
    ok: boolean;
    reason?: RefreshModelsFailReason;
    models_count?: number;
  }> {
    if (this.#refreshInFlight !== null) return this.#refreshInFlight;
    this.#refreshInFlight = this.#executeManualRefresh().finally(() => {
      this.#refreshInFlight = null;
    });
    return this.#refreshInFlight;
  }

  async #executeManualRefresh(): Promise<{
    ok: boolean;
    reason?: RefreshModelsFailReason;
    models_count?: number;
  }> {
    // Reset the retry cap so a fresh attempt runs even after the auto-retry
    // path gave up.
    this.#modelsRetryCount = 0;
    this.#modelsSucceeded = false;

    if (this.#query !== null) {
      // Live Query available → SDK.supportedModels() is authoritative.
      // #refreshSupportedModels swallows errors internally and sets
      // #modelsSucceeded on success. We inspect that flag rather than
      // duplicating the SDK call here.
      try {
        await this.#refreshSupportedModels(false);
      } catch {
        // Belt-and-braces: #refreshSupportedModels already catches internally,
        // but never-reject contract (藤 review turn-10 must-fix 2) means
        // we must not surface a stray throw either.
      }
      if (this.#modelsSucceeded) {
        this.#emitState(this.#machine.state);
        return { ok: true, models_count: this.#models.length };
      }
      return { ok: false, reason: "cli_error" };
    }

    // Fresh-idle wrapper (#query still null under deferQueryUntilFirstInput):
    // fall back to the shared short-lived probe subprocess so the SAME
    // AgentDetail can be updated without waiting for the operator's first
    // instruction. Reuses wrapper/claude-code/src/probe-client to keep the
    // launcher single-sourced across runner and wrapper (藤 D1b).
    //
    // Wrap in try/catch so an injected probeFn (test) or a real subprocess
    // throw is converted to a structured failure — never-reject contract
    // per 藤 review turn-10 must-fix 2. Without this, refreshCatalogFor()'s
    // shared promise would reject, `#refreshInFlight`'s `.finally` still
    // clears state so the NEXT call retries, but the current caller's
    // paired refresh_models_result envelope would never emit and the client
    // spinner would spin until the 45s client-side timeout.
    let outcome: ProbeOutcome;
    try {
      outcome = await this.#runOwnedProbe();
    } catch (err) {
      return {
        ok: false,
        reason: "cli_error",
        models_count: this.#models.length,
        // Reason vocab is the closed set; the raw message goes nowhere.
        // Last-known catalog is preserved because `#models` was never
        // reassigned in this branch.
        ...(err instanceof Error ? {} : {}),
      };
    }
    if (
      !this.#closed && outcome.ok &&
      outcome.models !== undefined &&
      this.#applyProbeCatalog(outcome.models, "manual_probe")
    ) {
      this.#emitState(this.#machine.state);
      return { ok: true, models_count: this.#models.length };
    }
    if (outcome.ok && outcome.models !== undefined && outcome.models.length > 0) {
      return { ok: true, models_count: this.#models.length };
    }
    return {
      ok: false,
      reason: (outcome.reason as RefreshModelsFailReason) ?? "cli_error",
    };
  }

  /** Pulls the current context-window usage (#16, ADR-0040 phase-21).
   *  Best-effort: the SDK control request can be unavailable, so any failure
   *  is swallowed.
   *
   *  Concurrency contract (藤 review turn-3 must-fix C):
   *  - inflight guard: only one live call at a time; overlapping triggers
   *    (init / result / model switch) set `#contextRefreshPending` and the
   *    `finally` re-kicks so no caller stalls until the next natural trigger.
   *  - generation guard: on completion, compare captured generation vs
   *    `#contextGeneration`; a mismatch (model switch happened while we
   *    awaited) drops the result. The re-kick in `finally` then fetches
   *    the fresh generation.
   *  - dedup: `#emitState` fires ONLY when the snapshot actually changed,
   *    so a same-value refresh does not spam state_change envelopes.
   *  - close guard: never re-kick after `close()`. */
  async #refreshContextUsage(): Promise<void> {
    if (this.#contextInflight) {
      this.#contextRefreshPending = true;
      return;
    }
    this.#contextInflight = true;
    const generation = this.#contextGeneration;
    try {
      const usage = await this.#query?.getContextUsage();
      // Stale result: model switched (or session closed) while we awaited.
      // Discard so a fresh-generation refresh (queued by the finally block)
      // is the one that lands in `#context`.
      if (this.#closed || generation !== this.#contextGeneration) return;
      if (!usage) return;
      const next = {
        used_tokens: usage.totalTokens,
        max_tokens: usage.maxTokens,
        used_percentage: usage.percentage,
      };
      // The reading also names the model (issue #363): a report that only
      // moves the model index counts as a change for the emit below, or the
      // fallback display would wait for the next transition.
      const viewBefore = this.#modelViewKey();
      if (typeof usage.model === "string" && usage.model !== "") {
        this.#observeReportedModel(usage.model);
      }
      const prev = this.#context;
      const changed =
        prev === null ||
        prev.used_tokens !== next.used_tokens ||
        prev.max_tokens !== next.max_tokens ||
        prev.used_percentage !== next.used_percentage ||
        this.#modelViewKey() !== viewBefore;
      this.#context = next;
      // Runs on EVERY successful reading of this generation, deliberately
      // ahead of the equality dedup (BR MF1-R2). The settling gate counts
      // MEASUREMENTS, not value changes: a compaction that leaves usage
      // pinned at the same high number produces identical readings, and
      // gating this on `changed` would stall the liveness bound exactly in
      // the case it exists for. Re-notification is already bounded by
      // `#contextNoticeSent`, so the notice cannot spam either.
      this.#maybeNotifyContextThreshold(next);
      // The emit, by contrast, IS deduped — a same-value refresh has nothing
      // new to announce and would only spam state_change envelopes.
      if (!changed) return;
      // Authoritative stamp rides #statusExt on every state_change (L1233);
      // this explicit re-emit satisfies the "取得成功時の即時反映" contract
      // (藤 review turn-3 S7) without waiting for the next natural transition.
      this.#emitState(this.#machine.state);
    } catch {
      // Context usage is optional telemetry; never disrupt the session.
    } finally {
      this.#contextInflight = false;
      // Re-run if a caller hit the guard while we were awaiting, OR the
      // generation moved (our result was stale-dropped above; a fresh fetch
      // is needed for the current generation).
      const shouldReRun =
        this.#contextRefreshPending ||
        generation !== this.#contextGeneration;
      this.#contextRefreshPending = false;
      if (shouldReRun && !this.#closed) {
        void this.#refreshContextUsage();
      }
    }
  }

  /** Closes the current context-usage epoch and opens the next one
   *  (phase-28 A1, 藤 review MF1). Same three steps setModel() runs when the
   *  model — and with it the context window — changes, in the same order:
   *
   *  1. bump `#contextGeneration` FIRST, so any refresh already awaiting the
   *     SDK mismatches on completion and its pre-boundary reading is dropped
   *     instead of landing in `#context` after the epoch it measured ended;
   *  2. null `#context`, so `#statusExt` stops stamping the stale number;
   *  3. re-emit state when there WAS a reading, retracting `ext.context` from
   *     the operator's view. Without this a failed follow-up refresh would
   *     leave the pre-compact figure on screen and in whoami indefinitely —
   *     "unknown" is the honest reading between epochs, not the old value.
   *
   *  The follow-up refresh is the eventual meter update only: Track S measured
   *  `getContextUsage()` right after a boundary still reporting the PRE-compact
   *  total, so the freed-token numbers the operator reads come from the
   *  boundary metadata in the log line, not from here. */
  #invalidateContextEpoch(tokens?: { pre?: number; post?: number }): void {
    const hadReading = this.#context !== null;
    // Arm the settling gate for the epoch now opening (BR MF1-R). The bound
    // comes from the boundary's own metadata, never from a cached reading:
    // a cached reading may be missing or itself stale, whereas the event
    // states what the context became. post_tokens is the exact new total, so
    // a reading at or below it is proof; with only pre_tokens the best that
    // can be said is "not the stale value", hence pre - 1.
    this.#contextEpochGate = {
      atOrBelow:
        tokens?.post ?? (tokens?.pre !== undefined ? tokens.pre - 1 : null),
      readings: 0,
    };
    this.#contextGeneration += 1;
    this.#context = null;
    // New epoch, new notice budget (phase-28 B1). The old epoch's notice may
    // still wait in the input queue.
    this.removeQueuedInput(this.#contextNoticeToken);
    this.#contextNoticeSent = false;
    if (hadReading) this.#emitState(this.#machine.state);
    void this.#refreshContextUsage();
  }

  /** Reports one `session_lifecycle` event to `onSessionLifecycle`, stamped
   *  with this host's own observation timestamp (ADR-0055, phase-33 Stage
   *  B). A thin wrapper so every call site supplies `kind` (and `trigger`
   *  where it applies) without repeating the timestamp/callback plumbing. */
  #emitSessionLifecycle(
    kind: SessionLifecycleKind,
    trigger?: SessionLifecycleTrigger,
  ): void {
    this.#options.onSessionLifecycle?.(kind, trigger, this.#now());
  }

  /** Resolves the `trigger` recorded for a `compact_boundary` lifecycle
   *  event (ADR-0055 phase-33 Stage B, director裁定 2026-08-31). MUST be
   *  called with the FIFO queue in its PRE-shift state — the caller's own
   *  presence in the queue is the primary signal, more precise than the
   *  SDK's `sdkTrigger` because it specifically distinguishes
   *  request_compact from any other manual `/compact` (which the SDK
   *  cannot). Falls back to the SDK's own account only when this host's
   *  queue has nothing to say about this boundary. */
  #resolveCompactTrigger(
    sdkTrigger: "auto" | "manual" | undefined,
  ): SessionLifecycleTrigger | undefined {
    if (this.#resumeReservations.length > 0) return "request_compact";
    if (sdkTrigger === "auto") return "sdk_auto";
    if (sdkTrigger === "manual") return "manual";
    return undefined;
  }

  /** Records one `request_compact` reservation as the new FIFO tail
   *  (ADR-0055, phase-33 Stage A). Public: wired from cli.ts's
   *  `requestCompactDescriptor` option, called exactly once
   *  per `/compact` the tool actually queued via its own
   *  `send(COMPACT_COMMAND)` — never for a compaction that was never
   *  queued, which would let this entry fire on some LATER, unrelated
   *  boundary instead. `null` records "this /compact carried no
   *  resume_prompt" so the queue stays 1:1 with real compactions even when
   *  most of them are silent. */
  reserveResume(prompt: string | null): void {
    this.#resumeReservations.push(prompt);
    // ADR-0055 phase-33 Stage B: a null entry recorded "this /compact
    // carried no resume_prompt" for the FIFO's own bookkeeping, but there
    // is nothing to call a RESERVATION in the lifecycle-timeline sense —
    // that /compact's occurrence is already recorded by its own
    // compact_boundary (trigger="request_compact", resolved from this same
    // queue).
    if (prompt !== null) this.#emitSessionLifecycle("resume_reserved");
  }

  /** Fires the head `resume_prompt` reservation, if any and if non-null, on
   *  THIS `compact_boundary` observation (ADR-0055, phase-33 Stage A — the
   *  original problem this closes: an agent does not return to work on its
   *  own after compaction). The head is shifted off unconditionally so a
   *  later boundary with an empty queue, or a null head, stays silent —
   *  matching the B1 notice's one-shot budget just below. Deliberately NOT
   *  called for `conversation_reset`: that is a full session wipe, not a
   *  compaction, and a resume note written for "after compacting" would
   *  misdescribe what just happened (its reservations are discarded
   *  wholesale where `conversation_reset` is handled instead). */
  #maybeFireResumeReservation(): void {
    if (this.#resumeReservations.length === 0) return;
    const prompt = this.#resumeReservations.shift() ?? null;
    if (prompt === null) return;
    const text = resumeInjectionText(prompt);
    const resetGeneration = this.#resumeResetGeneration;
    const resumeId = `[kaoiro-resume:${randomUUID()}]`;
    void this.#enqueueInjection(async () => {
      if (this.#closed || resetGeneration !== this.#resumeResetGeneration) {
        this.#emitLog({ kind: "system", text: JSON.stringify({ event: "resume_receipt_cancelled", receipt_id: resumeId,
          reason: this.#closed ? "close" : "reset_before_write", submitted: false }) });
        return;
      }
      this.#enqueueTurn({ turnToken: randomUUID(), conversationIds: [], inputSource: "synthetic", resumeId,
        message: { type: "user", session_id: "", parent_tool_use_id: null, priority: "later", uuid: machineInputUuid(),
          message: { role: "user", content: text.replace("\n\n", `\n${resumeId}\n\n`) } } });
      this.#emitSessionLifecycle("resume_fired");
    }).catch((err: unknown) => {
      // Closed or full queue. The reservation is already consumed above —
      // unlike the B1 notice, there is no budget to re-arm: a fired-but-
      // undelivered resume note re-injected later would land detached from
      // the boundary it was meant to follow.
      writeRedactedStderr(`resume_prompt injection not queued: ${String(err)}\n`);
    });
  }

  /** Retires the head FIFO reservation with no fire, on a `compact_result`
   *  `"failed"` observation (ADR-0055, phase-33 Stage A). The `/compact`
   *  that made this reservation WAS queued 1:1 by `reserveResume`, but a
   *  failure never reaches `compact_boundary` — leaving the slot in place
   *  would let it fire on some later, unrelated SUCCESSFUL boundary
   *  instead, misattributing that note to a compaction it was never
   *  written for. No-op when the queue is empty (a failure observed with
   *  no outstanding reservation, e.g. an operator-typed `/compact`). */
  #consumeFailedResumeReservation(): void {
    this.#resumeReservations.shift();
  }

  /** Queues the one threshold notice this context epoch is allowed
   *  (phase-28 B1, #158 P3). Called from `#refreshContextUsage` on every
   *  reading that actually changed, so the notice lands the first time usage
   *  crosses the line and never again until the epoch ends.
   *
   *  Two guards beyond the per-epoch dedup (BR MF1 / MF1-R / MF2):
   *
   *  - a freshly-opened epoch is muted until `#settleContextEpoch` says its
   *    readings can be believed; right after a compaction the SDK still
   *    reports the pre-compact total, and warning on that would nag the agent
   *    about usage it just compacted away;
   *  - the injection rides the caller-supplied serialization (cli.ts's
   *    instruction chain — the same one operator / inter-agent / B2 turns use)
   *    and re-checks the epoch when the chain reaches it, so a notice queued
   *    behind a slow send is dropped rather than carried across a boundary.
   *
   *  It is still an ordinary queued turn: nothing interrupts and nothing is
   *  injected mid-turn (ADR-0036 F6 stays intact). */
  #maybeNotifyContextThreshold(reading: {
    used_tokens: number;
    max_tokens: number;
    used_percentage: number;
  }): void {
    if (!this.#settleContextEpoch(reading.used_tokens)) return;
    if (this.#contextNoticeSent) return;
    if (reading.used_percentage < CONTEXT_NOTICE_THRESHOLD_PERCENT) return;
    // Claim the budget BEFORE the async send so two refreshes resolving in
    // the same tick cannot both queue a notice.
    this.#contextNoticeSent = true;
    const generation = this.#contextGeneration;
    const text = contextNoticeText(
      reading.used_tokens,
      reading.max_tokens,
      reading.used_percentage,
      contextBudgetFor(
        reading.used_tokens,
        reading.max_tokens,
        this.#config.context_work_budget_percent,
      ),
    );
    let queued = false;
    void this.#enqueueInjection(async () => {
      // The chain may have held us across a compaction the agent already
      // acted on. Injecting now would deliver the old epoch's warning into
      // the new one, which is exactly what the operator just fixed.
      if (this.#closed || generation !== this.#contextGeneration) return;
      this.#contextNoticeToken = randomUUID();
      await this.send(text, undefined, undefined, this.#contextNoticeToken, undefined, true);
      queued = true;
      // ふじ Stage B round 1 must-fix B4 (2026-08-31): emit AFTER the
      // guards and the actual `send()`, not before queueing — see
      // #maybeFireResumeReservation's identical fix for the false-
      // positive this closes (a record with no injection delivered).
      this.#emitSessionLifecycle("threshold_notice");
    }).catch((err: unknown) => {
      // Closed or full queue. Re-arm rather than burning the epoch's one
      // notice on a send that never reached the model — but only while the
      // epoch that claimed the budget is still current. A late rejection
      // from a previous epoch must not unset the flag the new epoch owns. Nor
      // after a failed record: a second notice would take over the token.
      if (!queued && generation === this.#contextGeneration) {
        this.#contextNoticeSent = false;
      }
      try {
        writeRedactedStderr(
          `context threshold notice not ${queued ? "recorded" : "queued"}: ${String(err)}\n`,
        );
      } catch { /* A diagnostic must not reject with nobody to handle it. */ }
    });
  }

  /** Answers whether this reading can be trusted to describe the current
   *  context epoch, consuming one of the gate's allowance in the process
   *  (phase-28 BR MF1-R). True once the epoch has settled — which is the
   *  steady state, so the ordinary path is a single null check.
   *
   *  A settled epoch NEVER re-arms here: only `#invalidateContextEpoch()`
   *  opens a gate, so a later reading cannot silently re-mute the notice. */
  #settleContextEpoch(usedTokens: number): boolean {
    const gate = this.#contextEpochGate;
    if (gate === null) return true;
    gate.readings += 1;
    const provenFresh = gate.atOrBelow !== null && usedTokens <= gate.atOrBelow;
    // Liveness backstop: readings are discrete samples, so an epoch can grow
    // past `atOrBelow` between two of them and never be caught below it.
    // Without this the gate would stay shut for the whole epoch (BR MF1-R).
    const allowanceSpent = gate.readings >= CONTEXT_EPOCH_SETTLE_READINGS;
    if (!provenFresh && !allowanceSpent) return false;
    this.#contextEpochGate = null;
    return true;
  }

  /** Runs `task` on the caller-supplied injection queue when one was wired
   *  (cli.ts serialises every instruction through a single promise chain so a
   *  slow render cannot let a later turn reach the SDK input stream first).
   *  With no queue — unit tests, embedders — it runs inline, which preserves
   *  the pre-MF2 behaviour. */
  #enqueueInjection(task: () => Promise<void>): Promise<void> {
    const enqueue = this.#options.enqueueInjection;
    return enqueue ? enqueue(task) : task();
  }

  /** Init-time refresh with a small bounded retry (ADR-0040 phase-21,
   *  藤 review turn-3 must-fix D). One initial attempt + one retry after
   *  CONTEXT_INIT_RETRY_DELAY_MS if the first came back empty. Bounded so
   *  a persistent SDK failure falls back cleanly to the result-time refresh
   *  (host.ts run() loop L1049); scoped to the captured generation so a
   *  model switch or close() aborts the retry cleanly. */
  async #refreshContextUsageForInit(): Promise<void> {
    const generation = this.#contextGeneration;
    await this.#refreshContextUsage();
    if (
      this.#closed ||
      generation !== this.#contextGeneration ||
      this.#context !== null
    ) {
      return;
    }
    await new Promise<void>((resolve) =>
      setTimeout(resolve, CONTEXT_INIT_RETRY_DELAY_MS),
    );
    if (this.#closed || generation !== this.#contextGeneration) return;
    await this.#refreshContextUsage();
  }

  #noteTaskCalls(message: SDKMessage): void {
    if (message.type !== "assistant") return;
    for (const block of message.message.content) {
      if (block.type !== "tool_use" || (block.name !== "Bash" && block.name !== "Monitor")) continue;
      const description = (block.input as { description?: unknown } | null)?.description;
      if (typeof description === "string" && description.trim() !== "") {
        this.#taskCallDescriptions.set(block.id, description);
      }
    }
  }

  /** Routes one {@link TaskEvent} to the task cache / throttle / emission
   *  logic (issue #170, ADR-0019/0047/0048). Never touches `#machine` or
   *  `#apply()` — task envelopes are independent of `KaoiroState` by
   *  design (ADR-0019 F2). */
  #applyTaskEvent(event: TaskEvent): void {
    switch (event.kind) {
      case "started": {
        if (event.task_type === undefined) {
          // ADR-0047 F2 requires task_type on every emitted envelope, and
          // there is nothing to backfill it from for a brand-new task_id
          // — fail-visible rather than guessing a default.
          this.#warn(
            `[kaoiro] task_started for task_id=${event.task_id} carried no task_type — dropped`,
          );
          return;
        }
        // Only subagents and workflows are titled by the engine. For every
        // other type the engine may put the command line there.
        const description = event.task_type === "local_agent" || event.task_type === "local_workflow"
          ? event.description
          : this.#taskCallDescriptions.get(event.tool_use_id ?? "");
        this.#taskCallDescriptions.delete(event.tool_use_id ?? "");
        this.#taskCache.set(event.task_id, {
          task_type: event.task_type,
          ...(event.subagent_type !== undefined
            ? { subagent_type: event.subagent_type }
            : {}),
          ...(event.workflow_name !== undefined
            ? { workflow_name: event.workflow_name }
            : {}),
          ...(description !== undefined ? { description } : {}),
          ...(event.skip_transcript !== undefined
            ? { skip_transcript: event.skip_transcript }
            : {}),
        });
        this.#taskThrottle.delete(event.task_id); // fresh task_id: no prior throttle state
        const payload: Omit<TaskPayload, "agent_id"> = {
          kind: "started",
          task_id: event.task_id,
          task_type: event.task_type,
          status: "running",
        };
        if (event.subagent_type !== undefined) {
          payload.subagent_type = event.subagent_type;
        }
        if (event.workflow_name !== undefined) {
          payload.workflow_name = event.workflow_name;
        }
        if (description !== undefined) payload.description = description;
        if (event.skip_transcript !== undefined) {
          payload.skip_transcript = event.skip_transcript;
        }
        this.#emitTask(payload);
        return;
      }
      case "updated": {
        const cached = this.#taskCache.get(event.task_id);
        if (!cached) {
          this.#warn(
            `[kaoiro] task_progress for unknown task_id=${event.task_id} (no prior task_started, or already completed) — dropped`,
          );
          return;
        }
        if (!this.#shouldEmitTaskUpdate(event)) return;
        this.#taskThrottle.set(event.task_id, {
          emittedAtMs: this.#nowMs(),
          totalTokens: event.usage?.total_tokens ?? 0,
          ...(event.last_tool_name !== undefined
            ? { lastToolName: event.last_tool_name }
            : {}),
        });
        const payload: Omit<TaskPayload, "agent_id"> = {
          kind: "updated",
          task_id: event.task_id,
          task_type: cached.task_type,
          status: "running",
        };
        if (cached.subagent_type !== undefined) {
          payload.subagent_type = cached.subagent_type;
        }
        if (cached.workflow_name !== undefined) {
          payload.workflow_name = cached.workflow_name;
        }
        if (cached.description !== undefined) {
          payload.description = cached.description;
        }
        if (cached.skip_transcript !== undefined) {
          payload.skip_transcript = cached.skip_transcript;
        }
        if (event.usage !== undefined) payload.usage = event.usage;
        if (event.last_tool_name !== undefined) {
          payload.last_tool_name = event.last_tool_name;
        }
        this.#emitTask(payload);
        return;
      }
      case "completed": {
        // M2 fix-round (2026-08-09): an unrecognized SDK status still
        // reaches this branch (adapter.ts falls back to status="failed"
        // rather than dropping the event) — warn with the raw value so
        // it is not silently swallowed, but still close out the cache/
        // count below exactly like a recognized status would.
        if (event.raw_status !== undefined) {
          this.#warn(
            `[kaoiro] task_notification for task_id=${event.task_id} had unrecognized status=${event.raw_status} — treated as failed`,
          );
        }
        const cached = this.#taskCache.get(event.task_id);
        if (!cached) {
          this.#warn(
            `[kaoiro] task_notification for unknown task_id=${event.task_id} (no prior task_started, or already completed) — dropped`,
          );
          return;
        }
        // Remove BEFORE emitting: `completed` is always emitted (ADR-0048
        // F2, never throttled), so there is no re-entrancy window where a
        // caller could observe the cache still holding this task_id.
        this.#taskCache.delete(event.task_id);
        this.#taskThrottle.delete(event.task_id);
        const payload: Omit<TaskPayload, "agent_id"> = {
          kind: "completed",
          task_id: event.task_id,
          task_type: cached.task_type,
          status: event.status,
        };
        if (cached.subagent_type !== undefined) {
          payload.subagent_type = cached.subagent_type;
        }
        if (cached.workflow_name !== undefined) {
          payload.workflow_name = cached.workflow_name;
        }
        if (event.usage !== undefined) payload.usage = event.usage;
        if (cached.skip_transcript !== undefined) {
          payload.skip_transcript = cached.skip_transcript;
        }
        this.#emitTask(payload);
        return;
      }
    }
  }

  /** ADR-0048 F2 throttle decision for one `task_progress` (kind="updated")
   *  event: a hard {@link MIN_TASK_UPDATE_INTERVAL_MS} rate cap, AND
   *  (within that cap) a real content change — `last_tool_name` changed or
   *  `usage.total_tokens` moved by at least
   *  {@link TASK_UPDATE_TOKEN_DELTA_THRESHOLD} — so a long-running task
   *  with nothing new to report does not produce a steady no-op heartbeat
   *  once the interval reopens. The FIRST update for a task_id (no prior
   *  throttle entry) always emits, unthrottled — an operator watching a
   *  freshly-started task should see its first progress tick immediately,
   *  not wait out the interval. */
  #shouldEmitTaskUpdate(event: {
    task_id: string;
    usage?: { total_tokens: number };
    last_tool_name?: string;
  }): boolean {
    const prior = this.#taskThrottle.get(event.task_id);
    if (!prior) return true;
    const intervalOk =
      this.#nowMs() - prior.emittedAtMs >= MIN_TASK_UPDATE_INTERVAL_MS;
    if (!intervalOk) return false;
    const toolChanged =
      event.last_tool_name !== undefined &&
      event.last_tool_name !== prior.lastToolName;
    const tokenDelta =
      event.usage !== undefined
        ? Math.abs(event.usage.total_tokens - prior.totalTokens)
        : 0;
    return toolChanged || tokenDelta >= TASK_UPDATE_TOKEN_DELTA_THRESHOLD;
  }

  /** Builds the task envelope and relays it via onTask (issue #170). */
  #emitTask(payload: Omit<TaskPayload, "agent_id">): void {
    const onTask = this.#options.onTask;
    if (!onTask) return;
    onTask(makeTask(this.#config, this.#machine.state, this.#now(), payload));
  }

  /** Builds the log payload (size-clipped) and relays it via onLog. */
  #emitLog(entry: LogEntry): void {
    const onLog = this.#options.onLog;
    if (!onLog) return;
    onLog(
      makeLog(
        this.#config,
        this.#machine.state,
        this.#now(),
        logEntryToPayload(entry, this.#toolNames),
      ),
    );
  }

  /** Relays the turn's final reply via onLog (result envelope). The session's
   *  cumulative cost, when known, rides along in ext.cost (#8). */
  #emitResult(payload: ResultPayload, cost: number | null): void {
    const onLog = this.#options.onLog;
    if (!onLog) return;
    const out: ResultPayload = {};
    // result payload has no truncated flag (protocol.md); clip silently
    // to stay under the server's envelope cap.
    if (typeof payload.text === "string")
      out.text = clipText(payload.text).text;
    if (payload.is_error) out.is_error = true;
    // issue #123/#287: only forward error metadata on error results. The
    // adapter never sets these on success, but the guard keeps the wire
    // payload minimal even if a future caller reuses this shape.
    if (typeof payload.error_subtype === "string") {
      out.error_subtype = payload.error_subtype;
    }
    // issue #300 round 3 (M-B, クロエ review): masking+clipping moved
    // INTO makeResult (@kaoiro/agent-common's state.ts) itself, since
    // that is the one function EVERY engine's result path funnels
    // through unconditionally -- antigravity had no #emitResult-shaped
    // choke point at all, so per-engine enumeration (this file's own
    // #emitResult, codex's own, antigravity's own) kept missing one.
    // `boundErrorDetail` no longer needs calling here; `out.error_detail`
    // is passed through raw and makeResult applies it.
    if (typeof payload.error_detail === "string") {
      out.error_detail = payload.error_detail;
    }
    // issue #287: error_code is the SDK's OWN error-class string, forwarded
    // verbatim (NOT wrapper-generated — see assistantErrorSummary's own doc
    // for why it must never be spliced into error_summary/recovery_hint).
    // error_summary/recovery_hint themselves ARE bounded, wrapper-generated
    // text from a closed table — never raw SDK output — so no clipText on
    // any of the three here, unlike error_detail above.
    if (typeof payload.error_code === "string") {
      out.error_code = payload.error_code;
    }
    if (typeof payload.error_summary === "string") {
      out.error_summary = payload.error_summary;
    }
    if (typeof payload.recovery_hint === "string") {
      out.recovery_hint = payload.recovery_hint;
    }
    const ext = cost !== null ? { cost } : {};
    onLog(makeResult(this.#config, this.#now(), out, ext));
  }

  async *#input(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      const pushed = this.#pushedQueue.shift();
      if (pushed !== undefined) {
        if (this.#pendingPushedReceipt !== pushed || this.#closed) continue;
        pushed.written = true;
        yield pushed.message;
        continue;
      }
      if (this.#activeTurn !== null) {
        if (this.#closed && this.#queue.length === 0) return;
        await this.#waitForTurnBoundary(this.#activeTurn.turnToken);
        continue;
      }
      if (this.#pendingPushedReceipt !== null) {
        // A closed host ignores hooks, so no hook can settle this receipt, and
        // after a fail-stop the stream ends only once this iterator returns.
        // Unlike the active-turn branch, queued roots do not keep it open: the
        // receipt bars them, and stream end cancels them unstarted.
        if (this.#closed) return;
        await new Promise<void>((resolve) => {
          if (this.#pendingPushedReceipt === null) resolve();
          else this.#turnBoundaryNotify = resolve;
        });
        continue;
      }
      if (this.#slotOpen()) {
        await this.#fillSlot();
        continue;
      }
      if (this.#queue.length > 0) {
        await this.#waitForNotificationBoundary();
        // The wait can outlive a context notice that was alone in the queue.
        if (this.#queue.length === 0) continue;
        if (this.#slotOpen()) continue;
        const turn = this.#pickNextRoot();
        const prepared = this.#options.prepareInput?.(turn.turnToken);
        if (prepared === null) {
          if (turn.resumeId) this.#emitLog({ kind: "system", text: JSON.stringify({ event: "resume_receipt_cancelled", receipt_id: turn.resumeId, reason: "prepare_cancelled", submitted: false }) });
          if (this.#queue.length === 0 && !this.#closed) {
            this.#machine = initialMachineState("waiting_input");
            this.#emitState("waiting_input");
          }
          continue;
        }
        if (prepared !== undefined) {
          turn.message.message.content = prepared.text;
          turn.conversationIds = prepared.conversationIds;
        }
        if (turn.resumeId) {
          const receipt: ResumeReceipt = { kind: "resume", foldId: turn.resumeId, turn, written: true,
            digest: createHash("sha256").update(turn.message.message.content as string, "utf8").digest("hex"),
            sessionId: this.#sessionId ?? "", query: this.#query!, generation: this.#hostRunGeneration,
            deadline: this.#receiptNow() + this.resumeReceiptMaxWaitMs };
          this.#pendingPushedReceipt = receipt;
          this.#recordResume(receipt, "resume_pending", { idle_limit_ms: this.resumeReceiptIdleLimitMs });
          this.#startPendingRootClock();
          yield turn.message;
          continue;
        }
        if (turn.inputSource === "peer") {
          if (turn.urgent) this.#urgentRootStreak += 1;
          else this.#urgentRootStreak = 0;
        }
        if (turn.questionId) this.#answerLast = true;
        else if (turn.inputSource === "peer") this.#answerLast = false;
        this.#activeTurn = turn;
        this.#openInterval();
        this.toolOrigins.begin(turn.turnToken);
        this.#everStartedTurn = true;
        // This is the watchdog's only start point. In particular, dispatch
        // and queue insertion are not starts: an earlier SDK turn can keep a
        // later input waiting here indefinitely without consuming its budget.
        this.#options.onTurnStart?.({
          turnToken: turn.turnToken,
          conversationIds: turn.conversationIds,
        });
        // issue #1564 (Q2): a root queued during a running turn, or behind a
        // notification candidate or a foreign root, starts from a rest state.
        this.#raiseSending();
        yield turn.message;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => {
        this.#notify = resolve;
      });
    }
  }

  /** The answer slot may go before peer input, and before nothing else. */
  #slotOpen(): boolean {
    // #input has already drained pushed writes, active turns and receipts.
    return this.#options.answerSlot?.wanted(
      this.#foreignOccupancy !== null || this.#notificationPending(),
    ) === true &&
      this.#queue.every(turn => turn.inputSource === "peer") &&
      !(this.#answerLast && this.#queue.length > 0);
  }

  async #fillSlot(): Promise<void> {
    const answer = await this.#options.answerSlot!.claim(
      late => this.#queueAnswer(late, true),
    );
    if (answer) this.#queueAnswer(answer, false);
  }

  #queueAnswer({ id, text }: OperatorAnswer, late: boolean): void {
    if (this.#closed || (late && this.#queue.length >= MAX_QUEUED_TURNS)) return;
    const turn: QueuedTurn = {
      message: { type: "user", session_id: "", parent_tool_use_id: null,
        message: { role: "user", content: text } },
      turnToken: randomUUID(), conversationIds: [],
      inputSource: "operator", questionId: id,
    };
    // Only the conversation gets the body. Reserve the head for a timely
    // reply even if other inputs have filled the queue during the wait.
    process.stdout.write("  operator answer: " + id + "\n");
    this.#options.onLog?.(makeLog(this.#config, this.state, this.#now(),
      { kind: "user", text }));
    if (late) this.#enqueueTurn(turn);
    else {
      this.#endStartupReads();
      this.#queue.unshift(turn);
      this.#apply({ kind: "user_send" });
    }
  }

  wakeForAnswer(): void { this.#wake(); }

  #pickNextRoot(): QueuedTurn {
    // Establish the resume receipt barrier before input accumulated during compact.
    const resumeIndex = this.#queue.findIndex(turn => turn.resumeId !== undefined);
    if (resumeIndex >= 0) return this.#queue.splice(resumeIndex, 1)[0]!;
    if (!this.#options.phase2RootScheduling?.()) return this.#queue.shift()!;
    const operatorIndex = this.#queue.findIndex(turn => turn.inputSource === "operator");
    const ordinaryIndex = this.#queue.findIndex(turn => turn.inputSource === "peer" && !turn.urgent);
    const urgentIndex = this.#queue.findIndex(turn => turn.inputSource === "peer" && turn.urgent);
    const selectedIndex = operatorIndex >= 0 ? operatorIndex
      : ordinaryIndex >= 0 && this.#urgentRootStreak >= this.urgentOvertakeLimit ? ordinaryIndex
      : urgentIndex >= 0 ? urgentIndex
      : ordinaryIndex >= 0 ? ordinaryIndex : 0;
    return this.#queue.splice(selectedIndex, 1)[0]!;
  }

  /** Wait without consuming the first queued turn. #input() will drain it
   * after Query construction; close() shares #wake and ends the idle wait. */
  async #waitForFirstInput(): Promise<void> {
    while (this.#queue.length === 0 && !this.#closed) {
      if (this.#slotOpen()) {
        await this.#fillSlot();
        continue;
      }
      await new Promise<void>((resolve) => {
        this.#notify = resolve;
      });
    }
  }

  #wake(): void {
    const notify = this.#notify;
    this.#notify = null;
    notify?.();
  }

  async #waitForTurnBoundary(turnToken: string): Promise<void> {
    while (this.#activeTurn?.turnToken === turnToken) {
      if (this.#pushedQueue.length > 0) return;
      // close() ends the input stream after the current turn drains. A fake
      // SDK used by tests may model that drain by merely consuming input and
      // returning (without a result); allow that iterator to finish, while
      // retaining the active token for a real late result. If later queued
      // inputs exist, keep the barrier closed until this turn really ends.
      if (this.#closed && this.#queue.length === 0) return;
      await new Promise<void>((resolve) => {
        // A result or close can arrive between the loop check and installing
        // the waiter. Re-check in the same turn so no wake is missed.
        if (
          this.#activeTurn?.turnToken !== turnToken ||
          this.#pushedQueue.length > 0 ||
          (this.#closed && this.#queue.length === 0)
        ) {
          resolve();
          return;
        }
        this.#turnBoundaryNotify = resolve;
      });
    }
  }

  #notificationPending(): boolean {
    return this.#notificationCandidates.size > 0 || this.#notificationWait?.waiting === true;
  }

  async #waitForNotificationBoundary(): Promise<void> {
    while (this.#notificationPending() || this.#activeTurn?.kind === "sdk_notification" ||
        this.#foreignOccupancy !== null) {
      if (this.#closed && this.#queue.length === 0) return;
      await new Promise<void>((resolve) => {
        if (!this.#notificationPending() && this.#activeTurn?.kind !== "sdk_notification" &&
            this.#foreignOccupancy === null) resolve();
        else this.#turnBoundaryNotify = resolve;
      });
    }
  }

  /** Completes the current token and opens the next-input barrier. Result
   * messages with no wrapper-fed input preserve the legacy empty callback. */
  #completeActiveTurn(
    error: { reason?: string; detail?: string } | undefined,
    notifyWhenAbsent: boolean,
    cancellation?: {
      kind: "stream_eof" | "watchdog_fail_stop" | "admission_fail_stop" | "receipt_timeout_fail_stop";
      started: boolean;
    },
  ): void {
    this.#setCompacting(false);
    const turn = this.#activeTurn;
    // The SDK has stopped waiting on this turn's tool calls, so its open
    // permission/question waits are dead too. Withdraw them here rather than
    // leaving an operator dialog whose answer can no longer be used (#285).
    // Runs BEFORE #activeTurn is cleared: the withdrawal re-emits the current
    // state, and at stream EOF that state is still waiting_permission — after
    // the clear it would read as a busy state with no turn behind it and trip
    // the invariant on an ordinary teardown (review round 1, S1).
    if (this.#abandonTurnBoundWaits(turn?.turnToken) && !this.#admissionFailStopped) {
      this.#emitState(this.#machine.state);
    }
    if (turn?.kind === "sdk_notification") this.toolOrigins.retireIndependent(turn.turnToken);
    else this.toolOrigins.retire();
    if (turn !== null) {
      for (const [promptId, owner] of this.#promptOwners) if (owner.token === turn.turnToken) {
        this.#promptOwners.delete(promptId);
        this.#retiredPromptIds.add(promptId);
        this.#nativeRegistry?.retirePrompt(promptId);
      }
    }
    this.#activeTurn = null;
    for (const [id, call] of this.#mcpCalls)
      if (call.ownerToken === turn?.turnToken) this.#mcpCalls.delete(id);
    if (this.#yieldCutReservation?.ownerToken === turn?.turnToken)
      this.releaseYieldCut(this.#yieldCutReservation);
    this.#nativeRegistry?.tick(this.#foreignOccupancy !== null);
    if (turn) this.#nativeLeases.delete(turn.turnToken);
    this.#wakeReceiptWaiters();
    if (turn !== null) this.#foldsUsedByTurn.delete(turn.turnToken);
    if (this.#pendingPushedReceipt !== null) {
      if (turn?.kind === "sdk_notification") this.#resumePendingRootClock();
      else this.#startPendingRootClock();
    }
    this.#intervalAmbiguous = false;
    for (const candidate of this.#notificationCandidates.values()) this.#armNotificationCandidate(candidate);
    this.#notificationWait?.sync();
    if (turn !== null) {
      this.#options.onTurnEnd?.({
        turnToken: turn.turnToken,
        ...(turn.kind ? { kind: turn.kind } : {}),
        conversationIds: turn.conversationIds,
        ...(error === undefined ? {} : { error }),
        ...(cancellation === undefined ? {} : { cancellation }),
      });
    } else if (notifyWhenAbsent) {
      this.#options.onTurnEnd?.({
        conversationIds: [],
        ...(error === undefined ? {} : { error }),
      });
    }
    this.#wakeTurnBoundary();
  }

  /** An abnormal terminal boundary only matters if this host had an active
   * wrapper-fed turn; unlike a result, it has no untracked legacy callback. */
  #abortActiveTurn(error: { reason?: string; detail?: string }): void {
    if (this.#activeTurn === null) return;
    this.#completeActiveTurn(error, false, { kind: "stream_eof", started: true });
  }

  #assertCanQueue(): void {
    if (this.#closed) throw new Error("agent host is closed");
    // Fail fast instead of growing without bound when nothing drains.
    if (this.#queue.length >= MAX_QUEUED_TURNS) {
      throw new Error("agent host input queue is full");
    }
  }

  /** EOF is terminal for the host, not merely its current SDK input. Mark
   * closed before notifying callbacks so they observe terminal admission. */
  #abortAllTurnsAtStreamEnd(error: { reason?: string; detail?: string }): void {
    this.#terminalReduction?.finish();
    if (this.#pendingPushedReceipt?.kind === "resume") this.#rejectResumeReceipt(this.#pendingPushedReceipt, "stream_eof");
    if (this.#foreignOccupancy !== null) {
      this.#failStopLive("SDK stream ended under a foreign root interval; host admission stopped until this wrapper is relaunched");
    }
    this.#countUnsent();
    this.#closed = true;
    this.#options.answerSlot?.close();
    if (this.#pendingPushedReceipt !== null) {
      this.#resolvePushedReceipt(this.#pendingPushedReceipt, "unknown", "stream_eof");
    }
    this.#pushedQueue.length = 0;
    this.#clearNotificationCandidates();
    this.#notificationWait?.clear();
    this.#startupProbeAbort.abort();
    this.#abortActiveTurn(error);
    this.#reportUnread();
    const queuedTurns = this.#queue.splice(0);
    for (const turn of queuedTurns) {
      this.#options.onTurnEnd?.({
        turnToken: turn.turnToken,
        conversationIds: turn.conversationIds,
        error,
        cancellation: { kind: "stream_eof", started: false },
      });
    }
    this.#wakeTurnBoundary();
    this.#wake();
  }

  /** Runs the one host-lifetime terminal pathway. This intentionally sits
   * outside the SDK stream loop so query construction and iteration errors,
   * and a close while waiting for the first input, cannot strand an accepted
   * inter-agent batch outside #queue (issue #236). */
  #finishHost(kind: "stream_eof" | "closed_before_query"): void {
    if (this.#hostEnded) return;
    this.#setCompacting(false);
    this.#hostEnded = true;
    const error = {
      detail:
        kind === "stream_eof"
          ? "SDK stream ended before terminal result"
          : "agent host closed before SDK query started",
    };
    this.#abortAllTurnsAtStreamEnd(error);
    if (this.#gcTimer !== null) {
      clearInterval(this.#gcTimer);
      this.#gcTimer = null;
    }
    this.#options.onHostEnd?.({ kind, error });
  }

  #wakeTurnBoundary(): void {
    for (const wake of this.#resumeBoundaryWaiters) wake();
    this.#resumeBoundaryWaiters.clear();
    const notify = this.#turnBoundaryNotify;
    this.#turnBoundaryNotify = null;
    notify?.();
    if (this.#notify && this.#options.answerSlot?.wanted()) this.#wake();
  }
}
