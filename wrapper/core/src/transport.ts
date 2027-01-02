import type { WorkCapacityDiagnostic } from "@kaoiro/protocol";
import { parseWorkCapacityDiagnostic } from "./work_capacity.js";
// Server link — pushes envelopes to the kaoiro server over Phoenix Channels
// (ADR-0009: Channels only, wire vsn=2.0.0, which the official client speaks).
// The phoenix client owns reconnect/heartbeat; pushes made while disconnected
// are buffered and flushed on rejoin. The link also re-announces its latest
// state and active task entities after a reconnect, because WrapperChannel
// purges the server-side task table when the old channel terminates. Outbound
// envelopes get the wrapper's monotonic seq (ADR-0011: one assignment point
// for the whole series) and the current SDK session_id (protocol.md /
// ADR-0014 phase-0) stamped here;
// inbound pushes (instruction / permission_decision, protocol.md) are
// validated structurally and forwarded to the handlers.

import type { Channel, Push, Socket } from "phoenix";
import { randomUUID } from "node:crypto";
import type {
  DirectoryContext,
  DirectoryConversation,
  DisconnectExt,
  DirectoryEntry,
  DirectoryRateLimitWindow,
  DirectoryResult,
  DirectoryRoom,
  SelfIdentityResult,
  DirectoryStatusLine,
  StatusLineReadResult,
  StatusLineSetResult,
  ActionMarker,
  ActionMarkerResult,
  DeliveryAdvisory,
  DeliveryAuthority,
  DeliveryModes,
  DeliveryStageReport,
  DeliveryModesJoinRequest,
  OperatorInputModesJoinRequest,
  InterAgentSendReply,
  EngineKind,
  Envelope,
  InterAgentDeliveryStatus,
  PermissionAxesExt,
  PermissionConfiguration,
  PermissionControlExt,
  PermissionSelection,
  PermissionSyncMessage,
  WrapperPermissionLifecycleMessage,
  UserDirectoryEntry,
  UserRole,
  WorkControlResult,
  WorkOpResult,
  WorkOpResultRequest,
  WorkStatusRequest,
  WorkStatusResult,
  WorkNotice,
  DeliveryStatusRequest,
  DeliveryStatusResult,
  YieldClaimRequest,
  YieldClaimResult,
} from "@kaoiro/protocol";
import {
  isWrapperBuildIdentityValid,
  normalizeWrapperBuildInfo,
  type WrapperBuildInfo,
} from "./build_info.js";
import { writeRedactedStderr } from "./redact.js";
import { clipUtf16Head } from "./utf8_clip.js";
import { DeliveryRecovery, type DeliveryResyncRequest, type DeliveryResyncReply } from "./delivery_recovery.js";
import { ConnectionLog } from "./connection_log.js";
import { createPhoenixSocket, type PhoenixSocketOptions } from "./phoenix_socket.js";
import { DeliveryPolicyController, type DeliveryPolicyAck } from "./delivery_policy.js";

type ServerSocketFactory = (
  serverUrl: string,
  options: PhoenixSocketOptions,
) => Socket;

/** A client's permission decision relayed by the server (protocol.md).
 *  Defined here (the wire layer that parses it); the PermissionBroker in
 *  @kaoiro/agent-common consumes it. */
export interface PermissionDecisionMessage {
  remember?: string;
  request_id: string;
  allow: boolean;
  message?: string;
}

/** A client's answer relayed by the server (protocol.md question_response).
 *  Wire twin of {@link PermissionDecisionMessage} for the AskUserQuestion
 *  path (ADR-0027); consumed by the QuestionBroker in @kaoiro/agent-common. */
export interface QuestionResponseMessage {
  request_id: string;
  /** Selected answers keyed by question text; ignored when cancelled. */
  answers: Record<string, string>;
  /** true = the operator dismissed the dialog (deny). */
  cancelled?: boolean;
}

const USER_ROLES = [
  "operator",
  "viewer",
  "admin",
] as const satisfies readonly UserRole[];

type Assert<T extends true> = T;
type _UserRolesCoverProtocol = Assert<
  Exclude<UserRole, (typeof USER_ROLES)[number]> extends never ? true : false
>;

/** attach_open payload (protocol.md / file-upload spec, server -> wrapper
 *  relay). chunks is the advertised total chunk count for the upload. */
export interface AttachOpenMessage {
  upload_id: string;
  filename: string;
  mime: string;
  size: number;
  chunks: number;
}

/** Hydration verdict from the wrapper channel's JOIN REPLY (ADR-0051 D2).
 *  Structurally identical to `@kaoiro/agent-common`'s `HydrationVerdict`;
 *  redeclared here because agent-common already depends on this package and
 *  a back-import would close the cycle. */
export interface HydrationVerdictMessage {
  replay_required: boolean;
  replay_id?: string;
}

/** One restored inter-agent row on the `replay_ia` wire (ADR-0051 D3-3).
 *  Structural twin of agent-common's `SidecarRecord`, same reason. */
export interface ReplayIaItem {
  ingress_stamp: [number, number];
  envelope: Envelope;
}

interface DeliveryStageIdentity {
  incarnation: string;
  generation: string;
}

interface PendingDeliveryStage {
  report: Omit<DeliveryStageReport, "version">;
  inFlight: boolean;
}

/** What the server did with an outbound `inter_agent_message` push
 *  (ADR-0051 D3-2). `unknown` is the honest answer for a timeout or a lost
 *  ack: the message may well have been delivered, so the caller must not
 *  present it as a failure the model can safely retry. */
export type InterAgentAcceptance =
  | { kind: "accepted"; stamp: [number, number] | null; delivery_authority?: DeliveryAuthority; delivery?: { advisory: DeliveryAdvisory }; work_control_result?: WorkControlResult }
  | { kind: "rejected"; reason: string; disconnect?: DisconnectExt; send_not_attempted?: true; details?: { work_id?: string; capacity?: WorkCapacityDiagnostic; conversation_id?: string; expected_peer_turn?: number; supplied_basis?: number; operation_id?: string; delivery?: "recorded" | "not_recorded" | "unknown"; work_control_result?: WorkControlResult } }
  | { kind: "unknown"; reason: string };

/** Byte budget for ONE `replay_ia` push.
 *
 * ふじ 30-10 must-fix M4: the wrapper socket caps a frame at 8 MB
 * (endpoint.ex) while a single envelope may be 64 KiB (wrapper_channel
 * `@max_envelope_bytes`), so a full 200-row replay is ~12 MB of entirely
 * VALID data. The frame is rejected before it is decoded — the server's
 * own `Enum.take(200)` never runs — so `history_replay_complete` never
 * lands, the agent stays unhydrated, and the next join replays the same
 * oversized batch forever. Splitting on real JSON byte length is the only
 * thing that breaks that loop. 1 MB leaves the Phoenix frame wrapper an
 * order of magnitude of headroom. */
export const MAX_REPLAY_IA_PUSH_BYTES = 1_000_000;

/**
 * Bounds the reconnect-only cache of active task entities. The server's
 * TaskStates table applies the same two ceilings globally; this local cache
 * needs its own limits because a missing `completed` event (crash/kill) would
 * otherwise retain an entity for the entire wrapper process lifetime.
 *
 * The byte limit measures the cached envelope's actual JSON representation,
 * rather than estimating from a field such as `summary`. It therefore also
 * bounds future task payload extensions. These are cache limits, not a
 * promise that a concurrently busy multi-wrapper server will accept every
 * re-announcement — server ingress remains authoritative for that.
 */
export const MAX_ACTIVE_TASK_CACHE_ENTRIES = 5_000;
export const MAX_ACTIVE_TASK_CACHE_BYTES = 6_000_000;
export const MAX_PENDING_DELIVERY_STAGE_REPORTS = 4_096;

/** The protocol version this wrapper speaks (ADR-0015). Mirrors
 *  `RUNNER_PROTOCOL_VERSION` in `runner/src/transport.ts` — same rule,
 *  separate constant per party since each stamps its own outbound
 *  messages independently. */
const WRAPPER_PROTOCOL_VERSION = "0";

/** `version` is unvalidated wire input, so it is rendered bounded — same
 *  reason the server bounds its own inspect of the field. */
const MAX_LOGGED_VERSION_CHARS = 64;

function describeVersion(value: unknown): string {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" ? JSON.stringify(value) : String(value);
  return text.length > MAX_LOGGED_VERSION_CHARS
    ? clipUtf16Head(text, MAX_LOGGED_VERSION_CHARS) + "…"
    : text;
}

/** ADR-0015's receiver rule: only an exact match is normal, a mismatch is
 *  warned about, and the message is processed EITHER WAY (best-effort
 *  accept). Mirrors `warnOnVersionMismatch` in `runner/src/transport.ts`
 *  (issue #187 段階3, review finding MF-1: the display-name sync push
 *  predates this wrapper-side check entirely — the first server -> wrapper
 *  message on this topic to carry a `version` key at all). */
function warnOnVersionMismatch(event: string, version: unknown): void {
  if (version === WRAPPER_PROTOCOL_VERSION) return;
  writeRedactedStderr(
    `${event}: server declared protocol version ${describeVersion(version)}; ` +
      `accepting as ${JSON.stringify(WRAPPER_PROTOCOL_VERSION)} (ADR-0015 best-effort accept)\n`,
  );
}

/** Every server -> wrapper event `ServerLink` binds, mapped to how
 *  ADR-0015's receiver check applies to it (issue #208).
 *
 *  - `"checked"` — a JSON payload with a flat `version` frame key.
 *    `warnOnVersionMismatch` runs in front of the handler: exact match is
 *    silent, absent or differing warns and the message is processed either
 *    way (best-effort accept).
 *  - `"binaryFrame"` — a V2 binary frame: a fixed length-prefixed header
 *    plus raw bytes, with no JSON object to hold a `version` key. Stamping
 *    one would need a wire change (a protocol version bump), which #208
 *    rules out of scope, and running the check anyway would warn
 *    "(absent)" on every chunk of every upload. Recorded as a permanent
 *    exception in `docs/specs/protocol.md`.
 *
 *  Bindings go through `#bindServerEvent`, whose `event` parameter is typed
 *  as a key of this table — a new event cannot be bound without first
 *  declaring which side of the line it falls on. That is the whole point:
 *  before #208 the check was an independent line each handler had to
 *  remember, and the same omission became a must-fix twice (#88, #187
 *  段階3). `bindControlEvents` gives the runner the same guarantee with a
 *  loop; the wrapper needs a table because these handlers' payload shapes
 *  differ too much to share one callback signature. */
export const SERVER_EVENT_VERSION_POLICY = {
  // Phoenix lifecycle events carry no application protocol version.
  phx_error: "phoenixControl",
  phx_close: "phoenixControl",
  persona_prompt: "checked",
  instruction: "checked",
  permission_decision: "checked",
  question_response: "checked",
  interrupt: "checked",
  set_model: "checked",
  set_effort: "checked",
  set_permission: "checked",
  permission_sync: "checked",
  delivery_policy: "checked",
  refresh_models: "checked",
  set_permission_mode: "checked",
  display_name_sync: "checked",
  attach_open: "checked",
  attach_chunk: "binaryFrame",
  attach_close: "checked",
  envelope: "checked",
  delivery_status: "checked",
  work_notice: "checked",
  operator_question_waiting: "checked",
  session_reset_failed: "checked",
  peer_session_reset_result: "checked",
} as const satisfies Record<string, "checked" | "binaryFrame" | "phoenixControl">;

export type ServerEventName = keyof typeof SERVER_EVENT_VERSION_POLICY;

export const WRAPPER_CONTROL_EVENT_POLICY = {
  wrapper_build_info: "versioned",
  delivery_ack: "versioned",
  delivery_status_request: "versioned",
  delivery_stage: "versioned",
  delivery_policy_applied: "versioned",
  yield_claim: "versioned",
  work_op_result_request: "versioned",
  work_status_request: "versioned",
  delivery_resync: "versioned",
  disconnect_intent: "versioned",
  history_reset: "versioned",
  replay_ia: "versioned",
  history_replay_complete: "versioned",
  directory_request: "versioned",
  status_line_set: "versioned",
  operator_question_ask: "versioned",
  operator_question_withdraw: "versioned",
  operator_question_revise: "versioned",
  operator_question_read: "versioned",
  operator_question_claim: "versioned",
  operator_question_accepted: "versioned",
  sheet_target: "versioned",
  report_state: "versioned",
  put_panel: "versioned",
  action_marker_raise: "versioned",
  action_marker_withdraw: "versioned",
  status_line_get: "versioned",
  conversation_list_request: "versioned",
  conversation_close_request: "versioned",
  session_reset_request: "versioned",
  peer_session_reset_request: "versioned",
  session_lifecycle: "versioned",
  envelope: "envelopeFrame",
} as const satisfies Record<string, "versioned" | "envelopeFrame">;

export type WrapperControlEvent = keyof typeof WRAPPER_CONTROL_EVENT_POLICY;
export type VersionedWrapperEvent = {
  [K in WrapperControlEvent]: typeof WRAPPER_CONTROL_EVENT_POLICY[K] extends "versioned"
    ? K
    : never;
}[WrapperControlEvent];

interface ActiveTaskCacheEntry {
  envelope: Envelope;
  jsonBytes: number;
}

/** Splits replay rows into pushes that stay under `maxBytes` of JSON.
 *
 *  A single row that cannot fit the budget at all is DROPPED, not sent
 *  alone (ふじ 30-10 2 巡目 should). Sending it re-creates the very loop
 *  this function exists to break: the frame is rejected before decoding,
 *  `history_replay_complete` never lands, and the next join replays the
 *  same unsendable row forever. A host-local sidecar is the only thing
 *  that can produce such a row, and D3-2 already drops corrupt sidecar
 *  lines on the same fail-closed reasoning — one lost bubble against a
 *  permanently unhydrated pane. `sendReplayIa` warns about the loss. */
export function chunkReplayIaItems(
  items: readonly ReplayIaItem[],
  maxBytes: number = MAX_REPLAY_IA_PUSH_BYTES,
): ReplayIaItem[][] {
  const chunks: ReplayIaItem[][] = [];
  let current: ReplayIaItem[] = [];
  let size = 0;
  for (const item of items) {
    // +1 for the `,` this row adds to the JSON array.
    const bytes = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (bytes > maxBytes) continue;
    if (current.length > 0 && size + bytes > maxBytes) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export type OperatorQuestionAction =
  | "ask" | "withdraw" | "revise" | "read" | "claim" | "accepted";
export type OperatorQuestionReply =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: string; fields?: string[]; question?: unknown };

export type StateSheetReply =
  | { ok: true; value: Record<string, unknown> }
  | {
      ok: false; reason: string; field?: string; unit?: string; target?: string;
      actual?: number; limit?: number; revision?: number;
      panel_revision?: number; expected?: string;
    };

export interface ServerLinkOptions {
  operatorQuestions?: "v1";
  /** Counter-questions and revisions. Needs operatorQuestions as well. */
  operatorQuestionExchanges?: "v1";
  onOperatorQuestionWaiting?: () => void;
  /** Lets this agent report its state on the private sheet of its room. */
  stateSheet?: "v1";
  panels?: "v1";
  panelCatalog?: "v2";
  sheetMatter?: "v1";
  deliveryPolicy?: DeliveryPolicyController;
  interAgentReplyBasis?: "v1";
  noticeAttribution?: "v1";
  onNoticeAttributionMode?: (mode: "v1" | "legacy" | "pending") => void;
  interAgentDeliveryModes?: DeliveryModesJoinRequest;
  operatorInputModes?: OperatorInputModesJoinRequest;
  workControl?: "v1";
  onReplyBasisMode?: (mode: "v1" | "legacy" | "pending") => void;
  onInterAgentDeliveryModes?: (supported: boolean, modes: DeliveryModes | null) => void;
  onOperatorInputModes?: (supported: boolean) => void;
  onWorkControl?: (supported: boolean) => void;
  onWorkNotice?: (notice: WorkNotice) => void;
  /** persona.id declared to the server at join time (ADR-0029 F3).
   *  The server rejects the join when this id is not in its pack manifest
   *  (or the reserved `default`); the wrapper then never opens its SDK
   *  session. Required — there is no fallback under fail-closed. */
  personaId: string;
  /** Session-transition correlation id relayed from the command that
   *  launched this wrapper (`config.transition_id`, phase-27 / #150). Sent
   *  verbatim as a join param so the server can recognise the connection a
   *  spawn / restore / reset produced — a session_id cannot identify it,
   *  because a same-session resume reuses the old one. Absent on a legacy
   *  runner; the server then declines to activate the pending transition
   *  and omits the affected activity metadata. */
  transitionId?: string;
  /** Wrapper auth token (ADR-0011), sent as a connect param. */
  token?: string;
  /** Build identity read from this wrapper artifact. It is announced once
   *  after every successful channel join, including reconnects. */
  buildInfo?: WrapperBuildInfo;
  /** The server-composed personality + common footer (ADR-0029 F5)
   *  pushed once after join over the WS handshake. cli.ts awaits this
   *  before opening the SDK session — the SDK's systemPrompt.append is
   *  set once and never rewritten (F9 no hot-swap). */
  onPersonaPrompt?: (prompt: string) => void;
  /** An operator's instruction relayed by the server. `attachmentIds`, when
   *  present, lists prior uploads the wrapper should attach to this turn
   *  (file-upload spec). */
  onInstruction?: (text: string, attachmentIds?: string[], deliveryIntent?: "normal" | "early") => void;
  /** An operator's permission decision relayed by the server. */
  onPermissionDecision?: (decision: PermissionDecisionMessage) => void;
  /** An operator's AskUserQuestion answer relayed by the server (ADR-0027). */
  onQuestionResponse?: (response: QuestionResponseMessage) => void;
  /** An operator's interrupt request relayed by the server (protocol.md, #51).
   *  Payload is `{}` — the topic carries the agent_id. */
  onInterrupt?: () => void;
  /** An operator's model switch relayed by the server (protocol.md, #54).
   *  Payload is `{ model: string }` — an alias from ext.models. */
  onSetModel?: (value: string) => void;
  /** An operator's effort switch relayed by the server (protocol.md, #54).
   *  Payload is `{ effort: string }` — a level from a model's effort_levels. */
  onSetEffort?: (level: string) => void;
  /** A complete, server-issued raw permission pair for a later execution. */
  onSetPermission?: (selection: PermissionSelection) => void;
  /** Opts this wrapper into the permission-sync join contract. */
  permissionSync?: {
    engine: EngineKind;
    onNegotiated?: (supported: boolean) => void;
    onSync?: (message: PermissionSyncMessage, generation: number) => void;
  };
  /** An operator's manual model-catalog refresh relayed by the server
   *  (protocol.md, ADR-0037 F6, ADR-0039 F9 v2). The topic addresses the
   *  agent; `request_id` is the client's correlation id, echoed on the
   *  wrapper's `refresh_models_result` envelope. */
  onRefreshModels?: (payload: { request_id: string }) => void;
  /** An operator's permission-mode switch relayed by the server (#58). Also
   *  the carrier of the server's after-join push of the persisted last
   *  choice. Payload is `{ mode: string }` — one of the SDK PermissionMode
   *  values; validation lives in the wrapper. */
  onSetPermissionMode?: (mode: string) => void;
  /** The AUTHORITATIVE `display_name` state (issue #209 D19/D23 — renamed
   *  from `onRenamePersona`; `persona` canonical data is never mutated by
   *  the event this rides on), pushed by the server on every join (fresh
   *  AND reconnect, issue #187 段階3 D14 acceptance 1) and on a live
   *  `rename_agent` relay. `revision` is a monotonic per-agent_id counter
   *  (`AgentDirectory.rename/2`) — the handler MUST drop a push whose
   *  revision is <= the last one it applied (D15: two `rename_agent` calls
   *  racing on the server can broadcast in either order, and this is what
   *  lets the wrapper converge on the newer one regardless of arrival
   *  order). Fed by `display_name_sync` (`display_name` key, issue #209
   *  D22). */
  onRenameDisplayName?: (displayName: string, revision: number) => void;
  /** attach_open relayed by the server (file-upload spec / ADR-0025).
   *  Announces an upcoming upload; the wrapper registers a pending entry. */
  onAttachOpen?: (msg: AttachOpenMessage) => void;
  /** attach_chunk relayed by the server — a V2 binary frame payload. The
   *  wrapper parses the upload_id / chunk_index header and appends bytes. */
  onAttachChunk?: (payload: ArrayBuffer | ArrayBufferView) => void;
  /** attach_close relayed by the server. The wrapper verifies the upload
   *  is complete; an incomplete or oversize upload emits attach_rejected. */
  onAttachClose?: (uploadId: string) => void;
  /** Inbound inter_agent_message envelope (docs/reference/inter-agent/messages.md). The
   *  server pushes both routed messages (from peer wrapper) and synthesized
   *  ones (e.g. escalate-to-user on quota overshoot) to the receiving
   *  wrapper's topic — both flow through here. */
  onInterAgentMessage?: (envelope: Envelope) => void;
  /** Join/rejoin's recipient-local acknowledgement ledger. `null` means an
   * older server did not negotiate the capability, so callers must report it
   * as unknown rather than as an empty queue. */
  onInterAgentDeliveryStatus?: (status: InterAgentDeliveryStatus | null) => void;
  /** Acceptance ack for an OUTBOUND inter_agent_message (ADR-0051 D3-2).
   *  Fires when the server replies to the `envelope` push with the ingress
   *  stamp it allocated — the point at which the message is known to be
   *  accepted, projected and routed. This, not the MCP tool result, is the
   *  sender-side sidecar trigger: the tool result is a locally built string
   *  and, under `wait_for_response=true`, does not return until the peer
   *  replies, which can be a whole session generation later.
   *
   *  `envelope` is what actually went on the wire (seq / session_id
   *  stamped), so recording it verbatim keeps the restored sender copy
   *  identical to the live one. A reject, a timeout or a lost ack simply
   *  never fires this — that message is not restorable, which D7 (e)
   *  accepts. */
  onInterAgentAck?: (envelope: Envelope, stamp: [number, number]) => void;
  /** Terminal reset failure for this wrapper topic. The requesting process
   *  normally exits on success, so this is intentionally only the failure
   *  leg: it lets an old wrapper that could not be terminated tell its agent
   *  that the accepted reservation did not become a reset (#248). */
  onSessionResetFailed?: (failure: SessionResetFailure) => void;
  /** Terminal result of a director-requested peer reset (issue #677) that no
   *  `requestPeerSessionReset` call is waiting for: `wait=false`, or a result
   *  that arrived after the 70 s wait gave up or after a reply timeout. The
   *  adapter turns it into a root input for the model. */
  onPeerSessionResetResult?: (notice: PeerSessionResetNotice) => void;
  /** Hydration verdict from the join reply (ADR-0051 D2). Called on EVERY
   *  (re)join, with `null` when the reply carried no `hydration` key — a
   *  legacy server, where the wrapper keeps its old startup-replay
   *  behaviour. */
  onHydration?: (verdict: HydrationVerdictMessage | null) => void;
  onConnectionLost?: () => void;
}

/** Server acknowledgement of a self-initiated reset reservation. Acceptance
 *  is not completion: retain this id to correlate a later failure push. */
export interface SessionResetAccepted {
  requestId: string;
}

/** Narrowed server -> wrapper terminal failure. `reason` is a lifecycle
 *  vocabulary value, never free server text because it reaches a model turn. */
export interface SessionResetFailure {
  requestId: string;
  reason: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The reasons a `session_reset_request` reply may carry — exactly the four
 *  the server can answer with (protocol.md `session_reset_request`; the
 *  channel normalises malformed requests into `unsupported_session_reset`
 *  rather than minting new tokens). A whitelist, not a filter: anything
 *  outside it is a server the wrapper does not understand, and guessing at
 *  its wording is worse than admitting that.
 *
 *  `timeout` is deliberately absent — it is not a payload value. The
 *  transport raises it itself when the push never gets a reply, and the
 *  distinction matters to the caller (see SessionResetCoordinator: a
 *  timeout does not establish that nothing happened). */
const SESSION_RESET_ERROR_REASONS: ReadonlySet<string> = new Set([
  "agent_busy",
  "session_reset_pending",
  "unsupported_session_reset",
  "runner_unavailable",
]);

/** Lifecycle results use the broader closed vocabulary. They are delivered
 *  only as server-authored pushes on wrapper:<agent>, but still narrow them
 *  before they reach the reset coordinator and its model-facing notice. */
const SESSION_RESET_FAILURE_REASONS: ReadonlySet<string> = new Set([
  ...SESSION_RESET_ERROR_REASONS,
  "spawn_failed",
  "rollback_failed",
  "timeout",
]);

/** Collapses to this when the reply carries no recognised reason. */
export const SESSION_RESET_UNKNOWN_REASON = "unknown_error";

/** The reasons a `peer_session_reset_request` reply may carry (issue #677).
 *  Mirrors server `PeerSessionResetReplyReasons`; the CI step
 *  `check_peer_session_reset_reply_vocabulary.exs` fails on drift. */
const PEER_SESSION_RESET_ERROR_REASONS: ReadonlySet<string> = new Set([
  "reset_not_authorized",
  "work_control_unavailable",
  "unknown_agent",
  "unsupported_session_reset",
  "agent_in_conversation",
  "agent_busy",
  "session_reset_pending",
  "runner_unavailable",
  "room_mismatch",
  "rooms_unavailable",
]);

/** Upper bound on how long `requestPeerSessionReset(wait)` waits for the
 *  terminal result after the server accepted: the server's own 60 s reset
 *  timeout plus slack. Inside the Codex bridge tool timeout (310 s). */
export const PEER_SESSION_RESET_WAIT_MS = 70_000;

/** Results that arrive while a request's own reply is still in flight are
 *  held (a fast failure can overtake the reply). Bounded so a flood of
 *  unrelated results cannot grow it. */
const MAX_EARLY_PEER_RESET_NOTICES = 16;

/** Narrowed `peer_session_reset_result` (server -> requester topic). Every
 *  value reaches a model turn, so ids are bounded and `reason` is closed. */
export interface PeerSessionResetNotice {
  requestId: string;
  agentId: string;
  mode: "new" | "clear";
  workId: string;
  ok: boolean;
  /** Present when `ok` is false; outside the lifecycle vocabulary it is
   *  `SESSION_RESET_UNKNOWN_REASON`. */
  reason?: string;
  /** Present when `ok` is true; null for Codex lazy thread assignment. */
  toSessionId?: string | null;
}

export interface PeerSessionResetRequestInput {
  agentId: string;
  mode: "new" | "clear";
  workId: string;
  expectedAuthorityEpoch: number;
  reason?: string;
}

/** What `requestPeerSessionReset` settles with. `accepted` only when the
 *  caller did not ask to wait; `timeout` means the server accepted but no
 *  terminal result arrived within `PEER_SESSION_RESET_WAIT_MS`. */
export type PeerSessionResetCall =
  | { outcome: "accepted"; requestId: string }
  | { outcome: "completed"; requestId: string; toSessionId: string | null }
  | { outcome: "failed"; requestId: string; reason: string }
  | { outcome: "timeout"; requestId: string };

const MAX_PEER_RESET_AGENT_ID_BYTES = 256;
const MAX_PEER_RESET_WORK_ID_BYTES = 128;
const MAX_PEER_RESET_SESSION_ID_BYTES = 256;

function boundedString(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value !== "" &&
    Buffer.byteLength(value, "utf8") <= maxBytes;
}

function peerSessionResetNoticeFrom(payload: unknown): PeerSessionResetNotice | null {
  if (!isObject(payload) || payload.version !== "0") return null;
  const { request_id, agent_id, mode, work_id, ok } = payload;
  if (mode !== "new" && mode !== "clear") return null;
  if (
    !boundedString(request_id, MAX_PEER_RESET_SESSION_ID_BYTES) ||
    !boundedString(agent_id, MAX_PEER_RESET_AGENT_ID_BYTES) ||
    !boundedString(work_id, MAX_PEER_RESET_WORK_ID_BYTES) ||
    typeof ok !== "boolean"
  ) {
    return null;
  }
  const base: Pick<PeerSessionResetNotice, "requestId" | "agentId" | "mode" | "workId" | "ok"> = {
    requestId: request_id,
    agentId: agent_id,
    mode,
    workId: work_id,
    ok,
  };
  if (!ok) {
    const reason = payload.reason;
    return {
      ...base,
      reason: typeof reason === "string" && SESSION_RESET_FAILURE_REASONS.has(reason)
        ? reason
        : SESSION_RESET_UNKNOWN_REASON,
    };
  }
  const sessionId = payload.to_session_id;
  if (sessionId === undefined || sessionId === null) return { ...base, toSessionId: null };
  if (!boundedString(sessionId, MAX_PEER_RESET_SESSION_ID_BYTES)) return null;
  return { ...base, toSessionId: sessionId };
}

function peerSessionResetErrorReason(payload: unknown): string {
  if (isObject(payload)) {
    const reason = (payload as { reason?: unknown }).reason;
    if (typeof reason === "string" && PEER_SESSION_RESET_ERROR_REASONS.has(reason)) {
      return reason;
    }
  }
  return SESSION_RESET_UNKNOWN_REASON;
}

function peerSessionResetCallFrom(notice: PeerSessionResetNotice): PeerSessionResetCall {
  return notice.ok
    ? { outcome: "completed", requestId: notice.requestId, toSessionId: notice.toSessionId ?? null }
    : { outcome: "failed", requestId: notice.requestId, reason: notice.reason ?? SESSION_RESET_UNKNOWN_REASON };
}

/** Pulls the server's `reason` out of a `session_reset_request` error reply
 *  (`{reason: "agent_busy"}`). Anything outside the closed vocabulary — an
 *  unknown token, a non-object payload, an empty string — collapses to
 *  `unknown_error` rather than being echoed back. The value ends up in an
 *  operator log AND in a turn injected into the model, so it must not become
 *  a channel for arbitrary payload text. */
function sessionResetErrorReason(payload: unknown): string {
  if (isObject(payload)) {
    const reason = (payload as { reason?: unknown }).reason;
    if (typeof reason === "string" && SESSION_RESET_ERROR_REASONS.has(reason)) {
      return reason;
    }
  }
  return SESSION_RESET_UNKNOWN_REASON;
}

function sessionResetAcceptedFrom(
  payload: unknown,
): SessionResetAccepted | null {
  if (!isObject(payload) || typeof payload.request_id !== "string") return null;
  return payload.request_id === "" ? null : { requestId: payload.request_id };
}

function sessionResetFailureFrom(payload: unknown): SessionResetFailure | null {
  if (!isObject(payload)) return null;
  const requestId = payload.request_id;
  const reason = payload.reason;
  if (
    typeof requestId !== "string" ||
    requestId === "" ||
    typeof reason !== "string" ||
    !SESSION_RESET_FAILURE_REASONS.has(reason)
  ) {
    return null;
  }
  return { requestId, reason };
}

/** `isObject` answers true for arrays (`typeof [] === "object"`), which the
 *  projection must not accept: the server's Elixir side tests `is_map/1`, so
 *  `rate_limits: [{...}]` is rejected there but would arrive here as a window
 *  named "0". Projection uses this stricter test to keep the two sides
 *  admitting the same inputs. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isObject(value) && !Array.isArray(value);
}

/** Bounds mirrored from the server's own projection (phase-27, #150). The two
 *  sides MUST agree: a looser client would re-open the pass-through the
 *  server closed, since the model reads whatever survives here. */
const MAX_RATE_WINDOWS = 8;
const MAX_WINDOW_KEY_BYTES = 32;
const MAX_STATUS_BYTES = 64;
const WINDOW_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Windows every engine is expected to report; kept ahead of engine-specific
 *  ones when the count has to be trimmed, so the two that drive delegation
 *  decisions never get pushed out. */
const CANONICAL_WINDOWS = ["five_hour", "seven_day"];

const utf8Bytes = new TextEncoder();

/** Finite AND within +-(2^53-1). `Number.isFinite` alone admits values past
 *  the safe-integer range, where a JS number has already lost precision
 *  against the arbitrary-precision integer the Elixir side accepted — the two
 *  would then disagree about the same wire value. The magnitude bound is the
 *  agreed common ceiling for every numeric field (phase-27, #150). */
function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

/** Non-negative counters and Unix-second timestamps alike: a negative or
 *  fractional value is not one, and a value past the safe-integer range has
 *  already lost precision. */
function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export const PERMISSION_SANDBOXES = new Set<PermissionConfiguration["sandbox"]>([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export const PERMISSION_APPROVALS = new Set<PermissionAxesExt["approval"]>([
  "untrusted",
  "on-request",
  "local",
  "on-failure",
  "never",
]);
export const PERMISSION_ENFORCEMENTS = new Set<NonNullable<PermissionAxesExt["enforcement"]>>([
  "os",
  "mode",
  "advisory",
]);
const PERMISSION_CONTROL_STATUSES = new Set<PermissionControlExt["status"]>([
  "pending",
  "applying",
  "applied",
  "failed",
  "unknown",
]);

function permissionConfigurationFrom(
  value: unknown,
): PermissionConfiguration | null {
  if (!isPlainObject(value)) return null;
  if (
    !PERMISSION_SANDBOXES.has(value.sandbox as PermissionConfiguration["sandbox"]) ||
    typeof value.network_access !== "boolean"
  ) {
    return null;
  }
  // issue #359 (ADR-0057 F4c): `approval` is a MUTABLE axis on Antigravity.
  // Optional and additive — a Codex/Claude request omits it (kept absent);
  // present-but-invalid rejects the whole configuration (fail-closed, matching
  // the sandbox/network narrows above) rather than being silently dropped.
  if (
    value.approval !== undefined &&
    !PERMISSION_APPROVALS.has(value.approval as PermissionAxesExt["approval"])
  ) {
    return null;
  }
  return {
    sandbox: value.sandbox as PermissionConfiguration["sandbox"],
    network_access: value.network_access,
    ...(value.approval === undefined
      ? {}
      : { approval: value.approval as PermissionAxesExt["approval"] }),
  };
}

function permissionSelectionFrom(
  value: unknown,
  minimumRevision: number,
): PermissionSelection | null {
  if (!isPlainObject(value)) return null;
  const revision = nonNegativeInteger(value.revision);
  const requested = permissionConfigurationFrom(value.requested);
  if (revision === undefined || revision < minimumRevision || requested === null) {
    return null;
  }
  return { revision, requested };
}

function permissionObservationFrom(value: unknown): PermissionControlExt["last_effective"] | null {
  if (!isPlainObject(value)) return null;
  const selection = permissionSelectionFrom(value, 0);
  // issue #359 M1: turn_id is optional for an advisory engine with no per-turn
  // identity (Antigravity resumes by conversation and emits no turn id). Reject
  // a present-but-invalid value; accept its absence so a durable control relayed
  // back on reconnect still parses.
  const turnId = value.turn_id;
  if (
    selection === null ||
    typeof value.execution_id !== "string" ||
    value.execution_id === "" ||
    typeof value.session_id !== "string" ||
    value.session_id === "" ||
    (turnId !== undefined && (typeof turnId !== "string" || turnId === "")) ||
    !isPlainObject(value.permission) ||
    !PERMISSION_SANDBOXES.has(value.permission.sandbox as PermissionConfiguration["sandbox"]) ||
    !PERMISSION_APPROVALS.has(value.permission.approval as PermissionAxesExt["approval"]) ||
    (value.permission.enforcement !== undefined &&
      !PERMISSION_ENFORCEMENTS.has(value.permission.enforcement as NonNullable<PermissionAxesExt["enforcement"]>)) ||
    typeof value.network_access !== "boolean"
  ) {
    return null;
  }
  return {
    ...selection,
    execution_id: value.execution_id,
    session_id: value.session_id,
    ...(turnId === undefined ? {} : { turn_id: turnId }),
    permission: {
      sandbox: value.permission.sandbox as PermissionConfiguration["sandbox"],
      approval: value.permission.approval as PermissionAxesExt["approval"],
      ...(value.permission.enforcement === undefined
        ? {}
        : { enforcement: value.permission.enforcement as NonNullable<PermissionAxesExt["enforcement"]> }),
    },
    network_access: value.network_access,
  };
}

function permissionSubmissionFrom(value: unknown): PermissionControlExt["submitted"] | null {
  if (!isPlainObject(value)) return null;
  const selection = permissionSelectionFrom(value, 0);
  if (
    selection === null ||
    typeof value.execution_id !== "string" ||
    value.execution_id === ""
  ) {
    return null;
  }
  return { ...selection, execution_id: value.execution_id };
}

function samePermissionSelection(
  left: PermissionSelection,
  right: PermissionSelection,
): boolean {
  return left.revision === right.revision &&
    left.requested.sandbox === right.requested.sandbox &&
    left.requested.network_access === right.requested.network_access &&
    // issue #359: approval is a mutable axis on Antigravity, so an applied
    // observation whose approval disagrees with the submission is NOT the same
    // selection. Optional (both undefined on Codex/Claude = equal); a present
    // mismatch (submitted local / effective never) fails strict equality.
    left.requested.approval === right.requested.approval;
}

function permissionControlFrom(value: unknown): PermissionControlExt | null {
  if (!isPlainObject(value)) return null;
  const selection = permissionSelectionFrom(value, 0);
  if (
    selection === null ||
    !isPlainObject(value.constraints) ||
    !PERMISSION_APPROVALS.has(value.constraints.approval as PermissionAxesExt["approval"]) ||
    !PERMISSION_ENFORCEMENTS.has(
      value.constraints.enforcement as NonNullable<PermissionAxesExt["enforcement"]>,
    ) ||
    !PERMISSION_CONTROL_STATUSES.has(value.status as PermissionControlExt["status"])
  ) {
    return null;
  }
  const lastEffective = value.last_effective === undefined
    ? undefined
    : permissionObservationFrom(value.last_effective);
  if (lastEffective === null) return null;
  const submitted = value.submitted === undefined
    ? undefined
    : permissionSubmissionFrom(value.submitted);
  if (submitted === null) return null;
  const effective = value.effective === undefined
    ? undefined
    : permissionObservationFrom(value.effective);
  if (effective === null) return null;
  const base = {
    ...selection,
    constraints: {
      approval: value.constraints.approval as PermissionAxesExt["approval"],
      enforcement: value.constraints.enforcement as NonNullable<PermissionAxesExt["enforcement"]>,
    },
    ...(lastEffective === undefined ? {} : { last_effective: lastEffective }),
  };
  switch (value.status) {
    case "pending":
      return {
        ...base,
        status: "pending",
        ...(submitted === undefined ? {} : { submitted }),
        ...(effective === undefined ? {} : { effective }),
      };
    case "applying":
      return submitted === undefined || effective !== undefined
        ? null
        : { ...base, status: "applying", submitted };
    case "applied":
      return submitted === undefined || effective === undefined ||
          !samePermissionSelection(submitted, effective) ||
          submitted.execution_id !== effective.execution_id
        ? null
        : { ...base, status: "applied", submitted, effective };
    case "failed": {
      if (typeof value.reason !== "string" || value.reason === "") return null;
      const rolledBackTo = value.rolled_back_to === undefined
        ? undefined
        : permissionConfigurationFrom(value.rolled_back_to);
      if (rolledBackTo === null) return null;
      return {
        ...base,
        status: "failed",
        ...(submitted === undefined ? {} : { submitted }),
        ...(effective === undefined ? {} : { effective }),
        reason: value.reason,
        ...(rolledBackTo === undefined ? {} : { rolled_back_to: rolledBackTo }),
      };
    }
    case "unknown":
      return submitted === undefined || effective !== undefined ||
          typeof value.reason !== "string" || value.reason === ""
        ? null
        : { ...base, status: "unknown", submitted, reason: value.reason };
    default:
      return null;
  }
}

export const PERMISSION_SYNC_TIMEOUT_MS = 30_000;

export class PermissionSyncTimeoutError extends Error {
  constructor() { super("permission_sync_timeout"); }
}

function permissionSyncFrom(value: unknown): { message: PermissionSyncMessage } | { field: string } {
  if (!isPlainObject(value)) return { field: "payload" };
  if (typeof value.version !== "string") return { field: "version" };
  if (value.control === null && value.next === null) {
    return { message: { version: WRAPPER_PROTOCOL_VERSION, control: null, next: null } };
  }
  if ((value.control === null) !== (value.next === null)) return { field: "control/next" };
  const control = permissionControlFrom(value.control);
  if (control === null) return { field: "control" };
  const next = permissionSelectionFrom(value.next, 0);
  return next === null ? { field: "next" }
    : { message: { version: WRAPPER_PROTOCOL_VERSION, control, next } };
}

function setPermissionSelectionFrom(value: unknown): PermissionSelection | null {
  if (!isPlainObject(value) || typeof value.version !== "string") {
    return null;
  }
  return permissionSelectionFrom(
    {
      revision: value.revision,
      requested: {
        sandbox: value.sandbox,
        network_access: value.network_access,
        // issue #359: relay the mutable approval axis (Antigravity). Absent on
        // a Codex set_permission; permissionConfigurationFrom keeps it optional.
        ...(value.approval === undefined ? {} : { approval: value.approval }),
      },
    },
    1,
  );
}

export function deliveryStatusFrom(value: unknown): InterAgentDeliveryStatus | undefined {
  if (!isPlainObject(value)) return undefined;
  const issued = nonNegativeInteger(value.issued_seq);
  const acked = nonNegativeInteger(value.acked_seq);
  if (issued === undefined || acked === undefined || acked > issued) return undefined;
  if (value.pending_since != null && typeof value.pending_since !== "string") return undefined;
  if (issued === acked && value.pending_since != null) return undefined;
  if (issued > acked && typeof value.pending_since !== "string") return undefined;
  const lastLoss = lastLossFrom(value.last_loss);
  const lastUncertain = lastUncertainFrom(value.last_uncertain);
  return {
    issued_seq: issued,
    acked_seq: acked,
    ...(nonNegativeInteger(value.lost_count) === undefined ? {} : { lost_count: nonNegativeInteger(value.lost_count)! }),
    ...(lastLoss === undefined ? {} : { last_loss: lastLoss }),
    ...(nonNegativeInteger(value.uncertain_count) === undefined ? {} : { uncertain_count: nonNegativeInteger(value.uncertain_count)! }),
    ...(lastUncertain === undefined ? {} : { last_uncertain: lastUncertain }),
    ...(typeof value.pending_since === "string" ? { pending_since: value.pending_since } : {}),
  };
}

function lastLossFrom(value: unknown): InterAgentDeliveryStatus["last_loss"] {
  if (!isPlainObject(value) || typeof value.at !== "string" || typeof value.reason !== "string") return undefined;
  const firstSeq = nonNegativeInteger(value.first_seq);
  const lastSeq = nonNegativeInteger(value.last_seq);
  const count = nonNegativeInteger(value.count);
  if (firstSeq === undefined || lastSeq === undefined || count === undefined) return undefined;
  return { at: value.at, first_seq: firstSeq, last_seq: lastSeq, count, reason: value.reason };
}

function lastUncertainFrom(value: unknown): InterAgentDeliveryStatus["last_uncertain"] {
  if (
    !isPlainObject(value) || typeof value.at !== "string" || typeof value.incarnation !== "string" ||
    typeof value.generation !== "string" || typeof value.reason !== "string"
  ) {
    return undefined;
  }
  const deliverySeq = nonNegativeInteger(value.delivery_seq);
  if (deliverySeq === undefined || deliverySeq === 0) return undefined;
  return {
    at: value.at,
    incarnation: value.incarnation,
    generation: value.generation,
    delivery_seq: deliverySeq,
    reason: value.reason,
  };
}

const DIRECTORY_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/;

/** ISO8601 UTC in the forms the server emits (whole seconds, or a 1-6 digit
 *  fraction). The components must survive a UTC round trip, so a date the
 *  calendar normalizes (Feb 30 -> Mar 2) is rejected. `setUTCFullYear` keeps
 *  years 0-99, which `Date.UTC` would map to 1900-1999. */
function directoryTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = DIRECTORY_TIMESTAMP.exec(value);
  if (match === null) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as
    [number, number, number, number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day && date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute && date.getUTCSeconds() === second
    ? value
    : undefined;
}

/** Copies only the three canonical numbers. An unknown nested key is not
 *  carried over, and a malformed one drops the whole field rather than
 *  handing the model a partial reading it would compare against a full one. */
export function projectContext(value: unknown): DirectoryContext | undefined {
  if (!isPlainObject(value)) return undefined;
  const used_tokens = finiteNumber(value.used_tokens);
  const max_tokens = finiteNumber(value.max_tokens);
  const used_percentage = finiteNumber(value.used_percentage);
  if (
    used_tokens === undefined ||
    max_tokens === undefined ||
    used_percentage === undefined
  ) {
    return undefined;
  }
  return { used_tokens, max_tokens, used_percentage };
}

/** `utilization` is deliberately NOT range-checked to 0..1 here: #154 is
 *  still reconciling what the engines actually report, and clamping now
 *  would hide the very values that investigation needs. */
function projectRateLimitWindow(
  key: string,
  value: unknown,
): DirectoryRateLimitWindow | undefined {
  if (!isPlainObject(value)) return undefined;
  if (utf8Bytes.encode(key).length > MAX_WINDOW_KEY_BYTES) return undefined;
  if (!WINDOW_KEY_PATTERN.test(key)) return undefined;
  // Each field is optional, but a PRESENT one that fails validation drops the
  // whole window rather than just itself: a window reporting `utilization`
  // while silently discarding an out-of-spec `status` would read as a
  // complete picture when it is not.
  const window: DirectoryRateLimitWindow = {};
  if (value.status !== undefined) {
    if (typeof value.status !== "string") return undefined;
    if (utf8Bytes.encode(value.status).length > MAX_STATUS_BYTES) {
      return undefined;
    }
    window.status = value.status;
  }
  if (value.utilization !== undefined) {
    const utilization = finiteNumber(value.utilization);
    if (utilization === undefined) return undefined;
    window.utilization = utilization;
  }
  if (value.resets_at !== undefined) {
    const resetsAt = nonNegativeInteger(value.resets_at);
    if (resetsAt === undefined) return undefined;
    window.resets_at = resetsAt;
  }
  // No field at all — an empty window name tells a peer nothing.
  return Object.keys(window).length === 0 ? undefined : window;
}

function windowSortKey(key: string): [number, string] {
  const canonical = CANONICAL_WINDOWS.indexOf(key);
  return canonical === -1 ? [CANONICAL_WINDOWS.length, key] : [canonical, ""];
}

export function projectRateLimits(
  value: unknown,
): Record<string, DirectoryRateLimitWindow> | undefined {
  if (!isPlainObject(value)) return undefined;
  const valid: [string, DirectoryRateLimitWindow][] = [];
  for (const [key, raw] of Object.entries(value)) {
    const window = projectRateLimitWindow(key, raw);
    if (window !== undefined) valid.push([key, window]);
  }
  // Deterministic trim: canonical windows first, then the rest in ASCII
  // code-unit order, so which windows survive never depends on object key
  // order. NOT localeCompare — it is locale-dependent and orders case
  // differently from the server's binary sort ("Z" before "a" there, after
  // it under many locales), which would make the two keep different windows
  // once more than MAX_RATE_WINDOWS survive validation.
  valid.sort(([a], [b]) => {
    const [rankA, tieA] = windowSortKey(a);
    const [rankB, tieB] = windowSortKey(b);
    if (rankA !== rankB) return rankA - rankB;
    return tieA < tieB ? -1 : tieA > tieB ? 1 : 0;
  });
  const kept = valid.slice(0, MAX_RATE_WINDOWS);
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}

function projectConversation(
  value: unknown,
): DirectoryConversation | undefined {
  if (!isPlainObject(value)) return undefined;
  if (typeof value.active !== "boolean") return undefined;
  if (!Array.isArray(value.peers)) return undefined;
  if (!value.peers.every((peer): peer is string => typeof peer === "string")) {
    return undefined;
  }
  return { active: value.active, peers: value.peers };
}

/** The peer's effective permission axes. The server decides eligibility; this
 *  rebuilds the two documented leaves and drops the field on any other value. */
function directoryPermissionFrom(value: unknown): DirectoryEntry["permission"] {
  if (!isPlainObject(value)) return undefined;
  const sandbox = value.sandbox as PermissionAxesExt["sandbox"];
  const approval = value.approval as PermissionAxesExt["approval"];
  return PERMISSION_SANDBOXES.has(sandbox) && PERMISSION_APPROVALS.has(approval)
    ? { sandbox, approval }
    : undefined;
}

function disconnectFrom(value: unknown): DisconnectExt | undefined {
  if (!isPlainObject(value)) return undefined;
  const origin = value.origin;
  const reason = value.reason;
  const valid =
    (origin === "operator" && reason === "stop") ||
    (origin === "runner" && reason === "stop") ||
    (origin === "agent_self" &&
      (reason === "stop" || reason === "quota_exhausted" || reason === "crash")) ||
    (origin === "unplanned" && reason === "socket_lost");
  return valid ? { origin, reason } as DisconnectExt : undefined;
}

/** Structural narrow for a single `directory_request` entry. Asserts every
 *  field DirectoryEntry declares non-optional, so a server response that
 *  drops `persona` or `state` cannot smuggle a malformed entry through the
 *  type system.
 *
 *  The optional fields are projected one at a time: a malformed one is
 *  dropped on its own and its valid siblings still reach the model, matching
 *  the "omit what we cannot vouch for" rule the whole feature is built on.
 *
 *  `ownId` is this wrapper's own agent id: a `self` mark on any other row is
 *  dropped, so a wrong mark cannot hide a peer from name resolution. */
function directoryEntryFrom(value: unknown, ownId: string): DirectoryEntry | null {
  if (!isObject(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.agent_id !== "string" ||
    !isPlainObject(v.persona) ||
    typeof v.state !== "string"
  ) {
    return null;
  }
  const persona: DirectoryEntry["persona"] = {};
  for (const key of ["id", "name", "sprite_set"] as const) {
    const leaf = v.persona[key];
    if (typeof leaf === "string") persona[key] = leaf;
  }
  const entry: DirectoryEntry = {
    agent_id: v.agent_id,
    persona,
    state: v.state,
  };
  const delivery = deliveryStatusFrom(v.inter_agent_delivery);
  if (delivery !== undefined) entry.inter_agent_delivery = delivery;
  const deliveryModes = deliveryModesFrom(v.delivery_modes);
  if (deliveryModes !== undefined) entry.delivery_modes = deliveryModes;
  // issue #209 D19/D26: same value-level narrow used everywhere else on
  // this repo's display-name fields — a malformed value (overlong,
  // control chars) is omitted rather than passed through, matching this
  // function's own "omit what we cannot vouch for" rule for every other
  // optional field.
  if (typeof v.display_name === "string") {
    const displayName = validDisplayNameOrNull(v.display_name);
    if (displayName !== null) entry.display_name = displayName;
  }
  for (const key of ["engine", "model", "effort"] as const) {
    const field = v[key];
    if (typeof field === "string" && field !== "") entry[key] = field;
  }
  const context = projectContext(v.context);
  if (context !== undefined) entry.context = context;
  const startedAt = directoryTimestamp(v.session_started_at);
  if (startedAt !== undefined) entry.session_started_at = startedAt;
  if (v.session_origin === "new" || v.session_origin === "resumed") {
    entry.session_origin = v.session_origin;
  }
  // A non-negative integer; absent means "the server never observed this
  // session start", which is NOT the same as zero round-trips.
  const turns = nonNegativeInteger(v.turns);
  if (turns !== undefined) entry.turns = turns;
  const lastActivityAt = directoryTimestamp(v.last_activity_at);
  if (lastActivityAt !== undefined) entry.last_activity_at = lastActivityAt;
  const conversation = projectConversation(v.conversation);
  if (conversation !== undefined) entry.conversation = conversation;
  const rateLimits = projectRateLimits(v.rate_limits);
  if (rateLimits !== undefined) entry.rate_limits = rateLimits;
  if (isWrapperBuildIdentityValid(v.build)) {
    entry.build = {
      revision: v.build.revision,
      dirty: v.build.dirty,
      version: v.build.version,
      channel: v.build.channel,
    };
  }
  const disconnect = disconnectFrom(v.disconnect);
  if (v.state === "disconnected" && disconnect !== undefined) entry.disconnect = disconnect;
  // issue #259: server は true のときだけ載せる。それ以外の値 (false /
  // 文字列 / 数値) は「server が閉じたものを client が開け直さない」規約
  // に従って落とす。
  if (v.directory_only === true) entry.directory_only = true;
  const lastSeen = directoryTimestamp(v.last_seen);
  if (lastSeen !== undefined) entry.last_seen = lastSeen;
  const statusLine = statusLineFrom(v.status_line);
  if (statusLine !== undefined) entry.status_line = statusLine;
  const room = roomFrom(v.room);
  if (room !== undefined) entry.room = room;
  const permission = directoryPermissionFrom(v.permission);
  if (permission !== undefined) entry.permission = permission;
  if (typeof v.network_access === "boolean") entry.network_access = v.network_access;
  if (
    v.has_running_subagents === true &&
    entry.state !== "disconnected" &&
    !entry.directory_only
  ) {
    entry.has_running_subagents = true;
  }
  if (v.compacting === true && entry.state !== "disconnected" &&
      !entry.directory_only) entry.compacting = true;
  if (v["self"] === true && v.agent_id === ownId) entry["self"] = true;
  return entry;
}

/** Narrow for the room a directory entry or the self identity carries. A
 *  `null` name is the unrenamed lobby; any other name must pass the display
 *  name rule or the whole field is dropped (unknown, never the lobby). */
export function roomFrom(value: unknown): DirectoryRoom | undefined {
  if (!isObject(value) || typeof value.id !== "string" || value.id === "") return undefined;
  if (value.name === null) return { id: value.id, name: null };
  const name = typeof value.name === "string" ? validDisplayNameOrNull(value.name) : null;
  return name === null ? undefined : { id: value.id, name };
}

function actionMarkerRows(value: unknown): ActionMarker[] | null {
  if (!Array.isArray(value) || value.length > 3) return null;
  const markers: ActionMarker[] = [];
  for (const row of value) {
    if (!isObject(row) ||
        typeof row.id !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(row.id) ||
        typeof row.reason !== "string" || typeof row.updated_at !== "string") {
      return null;
    }
    const { id, reason, updated_at } = row;
    markers.push({ id, reason, updated_at });
  }
  return markers;
}

/** Longest head the server sends (issue 482). Mirrors the server's constant;
 *  a longer value is a malformed field, not something to cut here. */
const STATUS_LINE_HEAD_MAX_BYTES = 512;
/** Largest status line the server stores. */
const STATUS_LINE_MAX_BYTES = 16384;

/** C0 controls other than newline and tab, and DEL. Markdown needs the two;
 *  anything else in peer-authored text is not vouched for. */
const STATUS_LINE_FORBIDDEN_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** Narrow for a peer's status line as `directory_request` carries it. All four
 *  parts must hold or the whole field is dropped: a head that does not fit its
 *  own declared size, or a cleared line posing as a set one, is not something
 *  the model should be shown. An empty head is valid only when the server
 *  could not fit even the first grapheme (`truncated` is then true). */
function statusLineFrom(value: unknown): DirectoryStatusLine | undefined {
  if (!isObject(value)) return undefined;
  const { head, truncated, bytes, updated_at: updatedAt } = value;
  if (typeof head !== "string" || typeof truncated !== "boolean") return undefined;
  if (typeof bytes !== "number" || !Number.isInteger(bytes)) return undefined;
  if (typeof updatedAt !== "string" || updatedAt === "") return undefined;
  const headBytes = Buffer.byteLength(head, "utf8");
  if (headBytes > STATUS_LINE_HEAD_MAX_BYTES) return undefined;
  if (bytes < 1 || bytes > STATUS_LINE_MAX_BYTES || bytes < headBytes) return undefined;
  if (head === "" && !truncated) return undefined;
  if (STATUS_LINE_FORBIDDEN_CONTROLS.test(head)) return undefined;
  return { head, truncated, bytes, updated_at: updatedAt };
}

const STATUS_LINE_UNKNOWN_ERROR: StatusLineSetResult & StatusLineReadResult = {
  kind: "error",
  reason: "unknown_error",
};

function statusLineSetOkFrom(payload: unknown): StatusLineSetResult {
  if (!isObject(payload)) return STATUS_LINE_UNKNOWN_ERROR;
  const stored = payload.status_line;
  if (stored === null) return { kind: "ok", status_line: null };
  if (!isObject(stored)) return STATUS_LINE_UNKNOWN_ERROR;
  const { bytes, truncated, updated_at: updatedAt } = stored;
  if (
    typeof bytes !== "number" ||
    !Number.isInteger(bytes) ||
    bytes < 1 ||
    typeof truncated !== "boolean" ||
    typeof updatedAt !== "string" ||
    updatedAt === ""
  ) {
    return STATUS_LINE_UNKNOWN_ERROR;
  }
  return { kind: "ok", status_line: { bytes, truncated, updated_at: updatedAt } };
}

function statusLineReadOkFrom(payload: unknown, agentId: string): StatusLineReadResult {
  if (!isObject(payload) || payload.agent_id !== agentId) return STATUS_LINE_UNKNOWN_ERROR;
  if (payload.status_line === null) return { kind: "ok", agent_id: agentId, status_line: null };
  const { text, bytes, updated_at: updatedAt } = payload;
  if (
    typeof text !== "string" ||
    typeof bytes !== "number" ||
    !Number.isInteger(bytes) ||
    typeof updatedAt !== "string" ||
    updatedAt === ""
  ) {
    return STATUS_LINE_UNKNOWN_ERROR;
  }
  // The same vouching as the head: the text must fit its declared size, stay
  // within what the server stores, and carry no control the model should not
  // be shown as a peer's words.
  if (
    bytes < 1 ||
    bytes > STATUS_LINE_MAX_BYTES ||
    Buffer.byteLength(text, "utf8") !== bytes ||
    STATUS_LINE_FORBIDDEN_CONTROLS.test(text)
  ) {
    return STATUS_LINE_UNKNOWN_ERROR;
  }
  return { kind: "ok", agent_id: agentId, status_line: { text, bytes, updated_at: updatedAt } };
}

/** The server's reason, with the sizes it adds to `status_line_too_large`. A
 *  payload with no usable reason is `unknown_error`. */
function statusLineErrorFrom(payload: unknown): { kind: "error"; reason: string; max_bytes?: number; bytes?: number } {
  if (!isObject(payload) || typeof payload.reason !== "string" || payload.reason === "") {
    return { kind: "error", reason: "unknown_error" };
  }
  const result: { kind: "error"; reason: string; max_bytes?: number; bytes?: number } = {
    kind: "error",
    reason: payload.reason,
  };
  const maxBytes = nonNegativeInteger(payload.max_bytes);
  if (maxBytes !== undefined) result.max_bytes = maxBytes;
  const bytes = nonNegativeInteger(payload.bytes);
  if (bytes !== undefined) result.bytes = bytes;
  return result;
}

export function deliveryModesFrom(value: unknown): DeliveryModes | undefined {
  if (!isObject(value)) return undefined;
  const early = value.early;
  const yieldMode = value.yield;
  if (
    (early === "fold" || early === "steer" || early === "hook" || early === "none") &&
    (yieldMode === "tool_boundary" || yieldMode === "none") &&
    typeof value.stage_reports === "boolean"
  ) {
    return { early, yield: yieldMode, stage_reports: value.stage_reports };
  }
  return undefined;
}

// Same charset the server enforces for BOTH agent_id and user_id
// (issue #61, ADR-0050 D1 puts the two in one id space) —
// KaoiroServerWeb.AgentId's own single-source-of-truth regex, mirrored
// here since the two languages cannot share one literal.
const USER_ID_PATTERN = /^[A-Za-z0-9._-]{1,256}$/;

// C0 controls + DEL — same set `WrapperChannel.valid_display_name/1`
// rejects server-side (issue #187 段階2).
const DISPLAY_NAME_CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const DISPLAY_NAME_MAX_GRAPHEMES = 64;
// Grapheme-cluster segmentation, NOT locale-sensitive collation — the
// `undefined` locale arg just picks the runtime default locale, which
// does not affect where grapheme cluster boundaries fall (Unicode's
// extended grapheme cluster algorithm is locale-independent).
const displayNameSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

/** Same display_name contract the server enforces
 *  (`WrapperChannel.valid_display_name/1`, issue #187 段階2 ふじ MF-1
 *  レビュー指摘): trim-then-non-empty, no C0/DEL control chars, and — the
 *  part a plain-string check misses — **<= 64 GRAPHEME CLUSTERS**, not
 *  UTF-16 code units (JS's plain `.length`) and not Unicode code points
 *  (`[...s].length`). Both of those over-count a combining-character or
 *  ZWJ-emoji name relative to Elixir `String.length/1` (the unit the
 *  server actually bounds), which would make this narrow reject a value
 *  the server already accepted and sent — see docs/reference/inter-agent/directory.md's
 *  contract note for the measured divergence on one such string.
 *
 *  Returns the TRIMMED name on success (not merely `true`) and `null` on
 *  failure — the caller must forward the same value this validated, not
 *  the untrimmed original, or the boundary's own contract claim
 *  ("enforces the same trim contract the server enforces") would hold
 *  for the accept/reject decision only, not for the value that actually
 *  crosses it (code-review round finding, issue #187 段階2 MF-1
 *  follow-up: a well-behaved server always sends an already-trimmed
 *  value today, so this had no observable effect against it, but a
 *  malicious/legacy/future-buggy source sending e.g. `" Ao "` would
 *  otherwise pass validation while still forwarding the padding this
 *  bound exists to strip). */
export function validDisplayNameOrNull(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "" || DISPLAY_NAME_CONTROL_CHAR_PATTERN.test(trimmed)) {
    return null;
  }
  let graphemeCount = 0;
  for (const _segment of displayNameSegmenter.segment(trimmed)) {
    graphemeCount += 1;
    if (graphemeCount > DISPLAY_NAME_MAX_GRAPHEMES) return null;
  }
  return trimmed;
}

/** Structural narrow for a single `users` entry (issue #187 段階2). All
 *  four fields are non-optional on the wire (server-side allow-list,
 *  ADR-0021 F6-8), so unlike `directoryEntryFrom` there is no
 *  field-by-field partial projection: any field missing, off-type, or
 *  off-VALUE drops the WHOLE entry, matching the server's own "role is
 *  required, no per-field unknown" stance. `kind`/`role` are checked
 *  against the exact allow-listed literal/enum, not merely `typeof
 *  === "string"` (ふじ M2 レビュー指摘: a plain-string check let an
 *  unrecognised `kind`/`role` value — e.g. a future `"agent"`, or
 *  `"admin"` back when issue #188 had not yet added it — pass through
 *  unnoticed). `id` is checked against the
 *  same charset the server enforces, `display_name` against the same
 *  trim/length/control-char contract the server enforces
 *  (`validDisplayNameOrNull`, ふじ MF-1 レビュー指摘: this used to accept
 *  any non-empty string, leaving the server-side M5 bound unenforced at
 *  this boundary). The entry carries the TRIMMED name back
 *  (`validDisplayNameOrNull`'s return, not `v.display_name`) so the
 *  value forwarded matches the value actually validated. One malformed
 *  entry does not affect its siblings — the caller maps this over the
 *  array and filters nulls, so a single bad entry among many valid ones
 *  is dropped on its own. */
/** Runtime half of `USER_ROLES`. Widening to `readonly unknown[]` is the
 *  only way `includes` accepts an `unknown`; it widens the ARGUMENT type,
 *  never the set being matched, so the check stays exact. */
function isUserRole(value: unknown): value is UserRole {
  return (USER_ROLES as readonly unknown[]).includes(value);
}

function userDirectoryEntryFrom(value: unknown): UserDirectoryEntry | null {
  if (!isObject(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.id !== "string" ||
    !USER_ID_PATTERN.test(v.id) ||
    v.kind !== "user" ||
    typeof v.display_name !== "string" ||
    !isUserRole(v.role)
  ) {
    return null;
  }
  const displayName = validDisplayNameOrNull(v.display_name);
  if (displayName === null) return null;
  return { id: v.id, kind: v.kind, display_name: displayName, role: v.role };
}

/** Narrows the join reply's `hydration` object. Anything unexpected —
 *  absent, a non-object, `replay_required: true` without a usable id —
 *  collapses to `null` (treated as a legacy server), because guessing at a
 *  malformed verdict is worse than falling back to the old behaviour. */
export function hydrationVerdictFrom(
  reply: unknown,
): HydrationVerdictMessage | null {
  if (!isObject(reply)) return null;
  const hydration = (reply as { hydration?: unknown }).hydration;
  if (!isObject(hydration)) return null;
  const required = (hydration as { replay_required?: unknown }).replay_required;
  if (typeof required !== "boolean") return null;
  if (!required) return { replay_required: false };
  const replayId = (hydration as { replay_id?: unknown }).replay_id;
  if (typeof replayId !== "string" || replayId === "") return null;
  return { replay_required: true, replay_id: replayId };
}

/** Narrows the acceptance ack's `ingress_stamp` (protocol.md: a 2-element
 *  integer array). A malformed stamp is unusable — the server drops
 *  stampless rows fail-closed on replay — so it is dropped here. */
function ingressStampFrom(reply: unknown): [number, number] | null {
  if (!isObject(reply)) return null;
  const stamp = (reply as { ingress_stamp?: unknown }).ingress_stamp;
  if (
    !Array.isArray(stamp) ||
    stamp.length !== 2 ||
    !Number.isSafeInteger(stamp[0]) ||
    !Number.isSafeInteger(stamp[1])
  ) {
    return null;
  }
  return [stamp[0] as number, stamp[1] as number];
}

function interAgentSendReplyFields(reply: unknown): Pick<Extract<InterAgentAcceptance, { kind: "accepted" }>, "delivery_authority" | "delivery" | "work_control_result"> {
  if (!isObject(reply)) return {};
  const raw = reply as Partial<InterAgentSendReply>;
  const intents = ["normal", "early", "yield"] as const;
  const downgrades = ["unsupported_by_recipient", "yield_not_authorized", "yield_interval", "yield_capacity", "yield_token_unavailable", "early_quota", "recipient_legacy", "recipient_policy_off", "policy_unknown", "policy_unconfirmed"] as const;
  const authority = isObject(raw.delivery_authority) ? raw.delivery_authority : null;
  const requested = authority?.requested;
  const granted = authority?.granted;
  const validAuthority = authority !== null && intents.includes(requested as typeof intents[number]) &&
    intents.includes(granted as typeof intents[number]);
  const delivery = isObject(raw.delivery) && isObject(raw.delivery.advisory) ? raw.delivery.advisory : null;
  const advisoryGranted = delivery?.granted;
  const validAdvisory = delivery !== null && typeof delivery.recipient_state === "string" &&
    intents.includes(advisoryGranted as typeof intents[number]) &&
    Number.isSafeInteger(delivery.unresolved_count) && (delivery.unresolved_count as number) >= 0 &&
    typeof delivery.guidance === "string";
  const workResult = isObject(raw.work_control_result) ? raw.work_control_result : null;
  const validResult = workResult !== null && typeof workResult.op === "string" &&
    typeof workResult.operation_id === "string" && workResult.outcome === "applied";
  return {
    ...(validAuthority ? { delivery_authority: {
      requested: requested as DeliveryAuthority["requested"],
      granted: granted as DeliveryAuthority["granted"],
      ...(typeof authority?.downgrade === "string" && downgrades.includes(authority.downgrade as typeof downgrades[number])
        ? { downgrade: authority.downgrade as NonNullable<DeliveryAuthority["downgrade"]> }
        : {}),
      ...(typeof authority?.work_id === "string" ? { work_id: authority.work_id } : {}),
      ...(Number.isSafeInteger(authority?.authority_epoch) && (authority?.authority_epoch as number) >= 0
        ? { authority_epoch: authority.authority_epoch as number }
        : {}),
      ...(typeof authority?.yield_token === "string" ? { yield_token: authority.yield_token } : {}),
    } } : {}),
    ...(validAdvisory ? { delivery: { advisory: {
      recipient_state: delivery.recipient_state as string,
      granted: advisoryGranted as DeliveryAdvisory["granted"],
      ...(typeof delivery.downgrade === "string" && downgrades.includes(delivery.downgrade as typeof downgrades[number])
        ? { downgrade: delivery.downgrade as NonNullable<DeliveryAdvisory["downgrade"]> }
        : {}),
      mechanism: ["queue", "fold", "cut", "steer", "hook", "unknown"].includes(String(delivery.mechanism))
        ? delivery.mechanism as DeliveryAdvisory["mechanism"]
        : "unknown",
      unresolved_count: delivery.unresolved_count as number,
      guidance: delivery.guidance as string,
    } } } : {}),
    ...(validResult ? { work_control_result: {
      op: workResult.op as WorkControlResult["op"],
      operation_id: workResult.operation_id as string,
      outcome: "applied",
      ...(workResult.deduplicated === true ? { deduplicated: true } : {}),
      ...(isObject(workResult.work) ? { work: workResult.work as unknown as NonNullable<WorkControlResult["work"]> } : {}),
      ...(Array.isArray(workResult.claimed_yield_tokens) && workResult.claimed_yield_tokens.every(value => typeof value === "string")
        ? { claimed_yield_tokens: workResult.claimed_yield_tokens as string[] }
        : {}),
    } } : {}),
  };
}

/** Closed-vocabulary reason from a rejected push reply. The channel always
 *  answers `{reason: "..."}`; anything else is normalised rather than
 *  interpolated into the tool result verbatim. */
function pushRejection(reply: unknown): Omit<Extract<InterAgentAcceptance, { kind: "rejected" }>, "kind"> {
  if (!isObject(reply)) return { reason: "unknown" };
  const reason = (reply as { reason?: unknown }).reason;
  const result: Omit<Extract<InterAgentAcceptance, { kind: "rejected" }>, "kind"> = {
    reason: typeof reason === "string" && reason !== "" ? reason : "unknown",
  };
  if (reply.send_not_attempted === true) result.send_not_attempted = true;
  if (reason === "stale_reply_basis" && typeof reply.conversation_id === "string" &&
      Number.isSafeInteger(reply.expected_peer_turn) && Number.isSafeInteger(reply.supplied_basis)) {
    result.details = { conversation_id: reply.conversation_id, expected_peer_turn: reply.expected_peer_turn as number, supplied_basis: reply.supplied_basis as number };
  }
  const details = isObject(reply.details) ? reply.details : null;
  if (details && typeof details.work_id === "string") {
    result.details = { ...(result.details ?? {}), work_id: details.work_id };
  }
  if (details && typeof details.conversation_id === "string") {
    result.details = { ...(result.details ?? {}), conversation_id: details.conversation_id };
  }
  const capacity = reason === "work_capacity" ? parseWorkCapacityDiagnostic(details?.capacity) : null;
  if (capacity) result.details = { ...(result.details ?? {}), capacity };
  const workResult = details && isObject(details.work_control_result) ? details.work_control_result : null;
  if (workResult && typeof workResult.op === "string" && typeof workResult.operation_id === "string" && workResult.outcome === "applied") {
    result.details = {
      ...(result.details ?? {}),
      work_control_result: {
        op: workResult.op as WorkControlResult["op"],
        operation_id: workResult.operation_id,
        outcome: "applied",
        ...(workResult.deduplicated === true ? { deduplicated: true } : {}),
        ...(isObject(workResult.work) ? { work: workResult.work as unknown as NonNullable<WorkControlResult["work"]> } : {}),
        ...(Array.isArray(workResult.claimed_yield_tokens) && workResult.claimed_yield_tokens.every(value => typeof value === "string") ? { claimed_yield_tokens: workResult.claimed_yield_tokens as string[] } : {}),
      },
    };
  }
  if (details && typeof details.operation_id === "string") {
    result.details = { ...(result.details ?? {}), operation_id: details.operation_id };
  }
  if (details && (details.delivery === "recorded" || details.delivery === "not_recorded" || details.delivery === "unknown")) {
    result.details = { ...(result.details ?? {}), delivery: details.delivery };
  }
  const disconnect = disconnectFrom((reply as { disconnect?: unknown }).disconnect);
  return disconnect === undefined ? result : { ...result, disconnect };
}

export class ServerLink {
  readonly #deliveryPolicy: DeliveryPolicyController | undefined;
  #policyJoin = 0;
  #policyJoinRef: unknown = null;
  #noticeAttributionMode: "v1" | "legacy" | "pending" = "pending";
  readonly #onNoticeAttributionMode: ServerLinkOptions["onNoticeAttributionMode"];
  noticeAttributionMode(): "v1" | "legacy" | "pending" { return this.#noticeAttributionMode; }
  #replyBasisMode: "v1" | "legacy" | "pending" = "pending";
  #replyBasisGeneration = 0;
  readonly #protectReplyBasis: boolean;
  replyBasisGeneration(): number { return this.#replyBasisGeneration; }
  #replyBasisTerminal = false;
  readonly #onReplyBasisMode: ServerLinkOptions["onReplyBasisMode"];
  readonly #replyBasisWaiters = new Set<(mode: "v1" | "legacy" | "pending" | "closed") => void>();
  async waitForReplyBasisMode(signal?: AbortSignal): Promise<"v1" | "legacy" | "pending" | "closed"> {
    if (this.#replyBasisTerminal) return "closed";
    if (signal?.aborted) return "pending";
    if (this.#replyBasisMode !== "pending") return this.#replyBasisMode;
    if (this.#replyBasisWaiters.size >= 256) return "pending";
    return new Promise(resolve => {
      const release = (mode: "v1" | "legacy" | "pending" | "closed") => {
        clearTimeout(timer); this.#replyBasisWaiters.delete(release);
        signal?.removeEventListener("abort", abort); resolve(mode);
      };
      const abort = () => release("pending");
      // Recovery may never produce a join (clean socket close, repeated
      // authentication failure, or a silent peer). This deadline never slides.
      const timer = setTimeout(abort, 10_000);
      this.#replyBasisWaiters.add(release); signal?.addEventListener("abort", abort, { once: true });
    });
  }
  #failReplyBasis(terminal: boolean, releaseWaiters: boolean): void {
    this.#replyBasisGeneration++;
    this.#dropSheetQueue();
    this.#replyBasisMode = "pending";
    this.#noticeAttributionMode = "pending";
    this.#onNoticeAttributionMode?.("pending");
    this.#replyBasisTerminal ||= terminal;
    this.#onReplyBasisMode?.("pending");
    if (releaseWaiters || this.#replyBasisTerminal) {
      for (const release of this.#replyBasisWaiters) release(this.#replyBasisTerminal ? "closed" : "pending");
    }
  }
  readonly #deliveryGeneration = randomUUID();
  #deliveryRecovery: DeliveryRecovery;
  /** Incarnation the current recovery ledger belongs to. Unlike
   *  `#deliveryIncarnation` it survives a disconnect, so a rejoin can tell
   *  whether the server still recognises that ledger. */
  #deliveryRecoveryIncarnation: string | null = null;

  readonly #socket: Socket;
  readonly #connectionLog = new ConnectionLog();
  readonly #agentId: string;
  readonly #channel: Channel;
  #seq = 0;
  #lastEnvelope: Envelope | null = null;
  /** Active task entities by task_id. Unlike logs/results, these are current
   * state that must be re-announced after WrapperChannel purges the old
   * connection's TaskStates entry. `kind=completed` removes its entity.
   *
   * Map insertion order is a least-recently-updated queue. A wrapper can miss
   * a completion when a child crashes, so this cache may not grow without
   * bound while the process lives: `#rememberActiveTask` evicts its oldest
   * entry to the documented count/byte ceilings. Overflow writes a bounded
   * warning. */
  readonly #activeTasks = new Map<string, ActiveTaskCacheEntry>();
  #activeTaskCacheBytes = 0;
  #activeTaskCacheOverflowWarned = false;
  /** Latest SDK session id reported by the host (ADR-0014 phase-0); stamped
   *  onto every outgoing envelope until a newer one replaces it. */
  #sessionId: string | null = null;
  #historyJoinGeneration = 0;
  /** Kept because `send/1` needs it per push, unlike the inbound handlers
   *  which are bound once in the constructor. */
  readonly #onInterAgentAck: ServerLinkOptions["onInterAgentAck"];
  readonly #permissionSync: ServerLinkOptions["permissionSync"];
  #permissionSyncClosed = false;
  #permissionSyncExpired = false;
  #permissionSyncDeadline = 0;
  #permissionSyncTimer: ReturnType<typeof setTimeout> | undefined;
  #permissionSyncJoinRef: string | null = null;
  #rejectPermissionSync: ((error: Error) => void) | null = null;
  #deferredDisconnectedErrorResult: Envelope | null = null;
  #permissionSyncSupported = false;
  #permissionSyncGeneration = 0;
  #permissionSyncAccepting = false;
  #permissionSyncReady = true;
  #permissionSyncRequiresSynchronization = false;
  #permissionSyncBarrier: Promise<void> = Promise.resolve();
  #releasePermissionSyncBarrier: (() => void) | null = null;
  #permissionSyncNegotiated: Promise<boolean>;
  #resolvePermissionSyncNegotiated!: (supported: boolean) => void;
  #permissionSyncNegotiationSettled = false;
  #deliveryModes: DeliveryModes | null = null;
  #operatorInputModes: OperatorInputModesJoinRequest | null = null;
  #deliveryModesSettled = false;
  #workControlSupported = false;
  #operatorQuestions = false;
  #operatorQuestionExchanges = false;
  #stateSheet = false;
  #sheetMatter = false;
  #panels = false;
  #assignments = false;
  #sheetActive = false;
  readonly #sheetWaiting: (() => void)[] = [];
  readonly #joinRequests = new Set<Push>();
  #actionMarkerSupported = false;
  #statusLineSupported = false;
  #conversationToolsSupported = false;
  #onPeerSessionResetResult: ((notice: PeerSessionResetNotice) => void) | undefined;
  /** Requests whose own reply has not settled yet (issue #677). */
  #peerResetInflight = 0;
  readonly #peerResetWaiters = new Map<string, (notice: PeerSessionResetNotice) => void>();
  readonly #peerResetEarly = new Map<string, PeerSessionResetNotice>();
  #deliveryIncarnation: string | null = null;
  /** Highest `delivery_ack` watermark issued since the last join "ok". */
  #deliveryAckIssued = 0;
  #lastDeliveryStageIdentity: DeliveryStageIdentity | null = null;
  readonly #pendingDeliveryStages = new Map<string, PendingDeliveryStage>();
  #deliveryStageOverflowWarned = false;

  /**
   * @param serverUrl Socket endpoint, e.g. "ws://localhost:4000/wrapper"
   *   (the client appends "/websocket").
   * @param agentId Stable agent id; the channel topic is `wrapper:<agentId>`.
   */
  constructor(
    serverUrl: string,
    agentId: string,
    options: ServerLinkOptions,
    socketFactory: ServerSocketFactory = createPhoenixSocket,
  ) {
    this.#agentId = agentId;
    this.#onPeerSessionResetResult = options.onPeerSessionResetResult;
    this.#deliveryPolicy = options.deliveryPolicy;
    this.#policyJoin = this.#deliveryPolicy?.beginJoin() ?? 0;
    this.#onReplyBasisMode = options.onReplyBasisMode;
    this.#onNoticeAttributionMode = options.onNoticeAttributionMode;
    const createDeliveryRecovery = () => new DeliveryRecovery({
      request: (request) => this.requestInterAgentDeliveryResync(request),
      resolved: ({ delivery, skipped_ranges }) => options.onInterAgentDeliveryStatus?.({ ...delivery, skipped_ranges }),
      resendAck: (seq) => this.acknowledgeInterAgentDelivery(seq),
      unavailable: () => writeRedactedStderr("[kaoiro] delivery recovery unavailable: server did not negotiate skip-v1\n"),
    });
    this.#deliveryRecovery = createDeliveryRecovery();
    this.#onInterAgentAck = options.onInterAgentAck;
    this.#permissionSync = options.permissionSync;
    this.#beginPermissionSyncBarrier();
    this.#permissionSyncNegotiated = new Promise<boolean>((resolve) => {
      this.#resolvePermissionSyncNegotiated = resolve;
    });
    this.#socket = socketFactory(serverUrl, {
      params: options.token === undefined ? {} : { token: options.token },
    });
    this.#socket.connect();
    // persona_id rides join params (channel-level) so the server can
    // reject an unknown-persona join before it consumes any state
    // (ADR-0029 F3, protocol.md「人格プロンプト配送」). transition_id rides
    // the same params (phase-27, #150) so the server can tell this join
    // apart from any other connection for the agent; omitted entirely when
    // unknown, since the server reads a blank value as a mismatch rather
    // than as the legacy absent case.
    const joinParams = {
      ...(options.operatorQuestions ? { operator_questions: options.operatorQuestions } : {}),
      ...(options.operatorQuestionExchanges
        ? { operator_question_exchanges: options.operatorQuestionExchanges }
        : {}),
      ...(options.panels ? { panels: options.panels } : {}),
      ...(options.panelCatalog ? { panel_catalog: options.panelCatalog } : {}),
      ...(options.sheetMatter ? { sheet_matter: options.sheetMatter } : {}),
      ...(options.stateSheet ? { state_sheet: options.stateSheet } : {}),
      persona_id: options.personaId,
      ...(this.#deliveryPolicy === undefined ? {} : { delivery_policy: "v1" }),
      inter_agent_delivery_ack: "dispatch-v1",
      ...(options.interAgentReplyBasis ? { inter_agent_reply_basis: options.interAgentReplyBasis } : {}),
      ...(options.noticeAttribution ? { notice_attribution: options.noticeAttribution } : {}),
      ...(options.interAgentDeliveryModes
        ? { inter_agent_delivery_modes: options.interAgentDeliveryModes }
        : {}),
      ...(options.operatorInputModes
        ? { operator_input_modes: options.operatorInputModes }
        : {}),
      ...(options.workControl ? { work_control: options.workControl } : {}),
      ...(options.workControl && options.interAgentReplyBasis
        ? { work_done_waits: "v1" } : {}),
      delivery_generation: this.#deliveryGeneration,
      delivery_resync: "skip-v1",
      ...(this.#permissionSync === undefined
        ? {}
        : { permission_sync: { engine: this.#permissionSync.engine } }),
      ...(options.transitionId !== undefined && options.transitionId !== ""
        ? { transition_id: options.transitionId }
        : {}),
    };
    this.#channel = this.#socket.channel(`wrapper:${agentId}`, joinParams);
    let firstJoin = true;

    // ADR-0029 F5: the server pushes the ready-to-inject prompt (persona
    // personality + common footer) once after join. cli.ts's promise
    // resolves on this and starts the SDK session.
    this.#bindServerEvent("persona_prompt", (payload: unknown) => {
      if (isObject(payload) && typeof payload.prompt === "string") {
        options.onPersonaPrompt?.(payload.prompt);
      }
    });

    this.#bindServerEvent("delivery_policy", (payload: unknown, joinRef?: unknown) => {
      if (this.#deliveryPolicy === undefined) return;
      if (!this.#socket.isConnected() || this.#channel.state !== "joined") {
        this.#deliveryPolicy.disconnect();
        this.#policyJoinRef = null;
        return;
      }
      if (joinRef !== undefined && joinRef !== this.#policyJoinRef) return;
      const applied = this.#deliveryPolicy.apply(payload, this.#policyJoin);
      if (applied.diagnostic) {
        writeRedactedStderr(`[kaoiro] ${JSON.stringify(applied.diagnostic)}\n`);
      }
      if (applied.ack) this.#acknowledgePolicy(applied.ack);
    });

    this.#bindServerEvent("instruction", (payload: unknown) => {
      if (isObject(payload) && typeof payload.text === "string") {
        // attachment_ids is optional (file-upload spec); validate it as an
        // array of strings or drop it silently so a malformed list does
        // not poison the text-only path.
        const ids = Array.isArray(payload.attachment_ids)
          ? payload.attachment_ids.filter(
              (id): id is string => typeof id === "string",
            )
          : undefined;
        options.onInstruction?.(
          payload.text,
          ids && ids.length > 0 ? ids : undefined,
          payload.delivery_intent === "early" ? "early" : "normal",
        );
      }
    });
    this.#bindServerEvent("permission_decision", (payload: unknown) => {
      if (
        isObject(payload) &&
        typeof payload.request_id === "string" &&
        typeof payload.allow === "boolean"
      ) {
        const decision: PermissionDecisionMessage = {
          request_id: payload.request_id,
          allow: payload.allow,
        };
        if (typeof payload.message === "string") {
          decision.message = payload.message;
        }
        if ("remember" in payload) {
          if (typeof payload.remember !== "string") return;
          decision.remember = payload.remember;
        }
        options.onPermissionDecision?.(decision);
      }
    });
    // ADR-0027: server -> wrapper `question_response` carries the operator's
    // AskUserQuestion answers (or a cancel). `answers` is a string map keyed
    // by question text; malformed pushes are dropped.
    this.#bindServerEvent("question_response", (payload: unknown) => {
      if (isObject(payload) && typeof payload.request_id === "string") {
        const response: QuestionResponseMessage = {
          request_id: payload.request_id,
          answers: isObject(payload.answers)
            ? (payload.answers as Record<string, string>)
            : {},
        };
        if (payload.cancelled === true) response.cancelled = true;
        options.onQuestionResponse?.(response);
      }
    });
    // protocol.md (#51): server -> wrapper `interrupt` carries an empty
    // payload; the topic already addresses the agent. Fire the handler
    // unconditionally — extra keys are ignored for forward compat.
    this.#bindServerEvent("interrupt", (_payload: unknown) => {
      options.onInterrupt?.();
    });
    // protocol.md (#54): server -> wrapper `set_model` / `set_effort` carry
    // the operator's choice; the topic addresses the agent. Validate the one
    // string field structurally and forward; malformed pushes are dropped.
    this.#bindServerEvent("set_model", (payload: unknown) => {
      if (isObject(payload) && typeof payload.model === "string") {
        options.onSetModel?.(payload.model);
      }
    });
    this.#bindServerEvent("set_effort", (payload: unknown) => {
      if (isObject(payload) && typeof payload.effort === "string") {
        options.onSetEffort?.(payload.effort);
      }
    });
    this.#bindServerEvent("set_permission", (payload: unknown) => {
      const selection = setPermissionSelectionFrom(payload);
      if (selection !== null) {
        this.#permissionSyncRequiresSynchronization = true;
        options.onSetPermission?.(selection);
      }
    });
    this.#bindServerEvent("permission_sync", (payload: unknown, joinRef?: unknown) => {
      if (!this.#permissionSyncAccepting || !this.#permissionSyncJoinCurrent(joinRef)) return;
      const parsed = permissionSyncFrom(payload);
      if ("field" in parsed) {
        writeRedactedStderr(`[kaoiro] permission_sync rejected: field=${parsed.field}\n`);
        return;
      }
      const { message } = parsed;
      this.#expirePermissionSyncIfDue();
      this.#permissionSyncAccepting = false;
      if (message.next !== null && message.next.revision > 0) this.#permissionSyncRequiresSynchronization = true;
      const acceptedRef = this.#permissionSyncJoinRef;
      try { this.#permissionSync?.onSync?.(message, this.#permissionSyncGeneration); }
      catch {
        writeRedactedStderr("[kaoiro] permission_sync application failed\n");
        return;
      }
      if (acceptedRef === this.#permissionSyncJoinRef && this.#permissionSyncJoinCurrent(joinRef)) {
        this.#completePermissionSync();
      }
    });
    // protocol.md (ADR-0037 F6, ADR-0039 F9 v2): server -> wrapper
    // `refresh_models` carries the client's `request_id`. A message without a
    // string `request_id` has no `refresh_models_result` to pair with, so it
    // is dropped; extra keys are ignored for forward compat.
    this.#bindServerEvent("refresh_models", (payload: unknown) => {
      if (!isObject(payload) || typeof payload.request_id !== "string") return;
      options.onRefreshModels?.({ request_id: payload.request_id });
    });
    // protocol.md (#58): server -> wrapper `set_permission_mode` carries the
    // operator's mode pick AND the server's after-join push of the persisted
    // last choice. Mode-value validation lives in host.setPermissionMode.
    this.#bindServerEvent("set_permission_mode", (payload: unknown) => {
      if (isObject(payload) && typeof payload.mode === "string") {
        options.onSetPermissionMode?.(payload.mode);
      }
    });
    // protocol.md (issue #187 段階3): server -> wrapper `display_name_sync`
    // carries the authoritative current display name + revision, both on
    // join (fresh AND reconnect) and on a live `rename_agent`. The name gets
    // the SAME value-level narrow `userDirectoryEntryFrom` uses
    // (`validDisplayNameOrNull` — trim / <= 64 grapheme clusters / no
    // control chars), not just `typeof === "string"` (ふじ MF-4 レビュー
    // 指摘: a bare string check let an empty, overlong, or control-char
    // name flow straight into config/state_change/stdout). `revision`
    // must be a safe integer in `AgentDirectory.rename/2`'s actual output
    // domain (0 <= revision <= Number.MAX_SAFE_INTEGER — the server
    // fail-closes with `revision_exhausted` rather than ever emitting
    // past that ceiling). Two INDEPENDENT conditions reject the two
    // ends, deliberately not one — `Number.isSafeInteger` alone accepts
    // negative integers (its domain is symmetric,
    // -(2^53-1)..2^53-1), so it cannot do this job by itself:
    // `revision < 0` drops negatives (a domain check, not a poisoning
    // defense — the producer, `AgentDirectory.rename/2`, never emits
    // one, and `host.renamePersona`'s `revision <= #personaRevision`
    // guard starts from a baseline of 0, so a negative value could never
    // plant there in the first place), and `!Number.isSafeInteger(...)`
    // drops unsafe-large values, i.e. anything past MAX_SAFE_INTEGER
    // (ふじ MF-5 レビュー指摘: THIS is the actual poisoning risk this
    // narrow guards against — the server can hold an authoritative
    // revision this narrow keeps dropping, which would leave this
    // agent's persona permanently unable to converge even across
    // reconnects, if the server-side ceiling above did not already
    // prevent it from being emitted at all). The stale-vs-newer
    // comparison itself still happens in `host.renamePersona`, not
    // here — same division of labor `set_permission_mode` has with
    // `host.setPermissionMode`.
    //
    // ADR-0015 warn-then-accept (issue #187 段階3, ふじ MF-1 レビュー指摘):
    // a version mismatch/absence never blocks the rename itself, it only
    // logs. The check no longer lives in this closure — `#bindServerEvent`
    // runs it for every event (issue #208), which also means a push this
    // function drops as malformed still surfaces its version mismatch.
    const applyDisplayNameSync = (
      rawValue: unknown,
      rawRevision: unknown,
    ): void => {
      if (typeof rawValue !== "string") return;
      const displayName = validDisplayNameOrNull(rawValue);
      if (
        displayName === null ||
        typeof rawRevision !== "number" ||
        !Number.isSafeInteger(rawRevision) ||
        rawRevision < 0
      ) {
        return;
      }
      options.onRenameDisplayName?.(displayName, rawRevision);
    };

    this.#bindServerEvent("display_name_sync", (payload: unknown) => {
      if (!isObject(payload)) return;
      applyDisplayNameSync(payload.display_name, payload.revision);
    });
    // File-upload wire (file-upload spec / ADR-0025). attach_open declares an
    // upload, attach_chunk delivers a binary slice, attach_close finalises.
    // Malformed payloads are dropped — the wire is operator-only and the
    // server already vets shapes; a defensive drop is enough.
    this.#bindServerEvent("attach_open", (payload: unknown) => {
      if (
        isObject(payload) &&
        typeof payload.upload_id === "string" &&
        typeof payload.filename === "string" &&
        typeof payload.mime === "string" &&
        typeof payload.size === "number" &&
        typeof payload.chunks === "number"
      ) {
        options.onAttachOpen?.({
          upload_id: payload.upload_id,
          filename: payload.filename,
          mime: payload.mime,
          size: payload.size,
          chunks: payload.chunks,
        });
      }
    });
    this.#bindServerEvent("attach_chunk", (payload: unknown) => {
      // V2 binary frame: payload is an ArrayBuffer (browser) or a
      // Buffer/Uint8Array (Node ws). Anything else is malformed.
      if (payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)) {
        options.onAttachChunk?.(payload as ArrayBuffer | ArrayBufferView);
      }
    });
    this.#bindServerEvent("attach_close", (payload: unknown) => {
      if (isObject(payload) && typeof payload.upload_id === "string") {
        options.onAttachClose?.(payload.upload_id);
      }
    });
    // Inter-agent routing (docs/architecture/inter-agent-messaging.md): the server pushes the
    // full envelope (type=inter_agent_message) onto wrapper:<self> for every
    // message routed to this agent, including the server-synthesized
    // escalate-to-user on quota overshoot. Trust the topic for addressing —
    // payload.to is informational here, not a filter. Drop anything but
    // inter_agent_message defensively (the server never pushes other types
    // to wrapper:<self>, but a future broker should not see them).
    this.#bindServerEvent("envelope", (payload: unknown) => {
      if (!isObject(payload) || payload.type !== "inter_agent_message") return;
      const envelope = payload as unknown as Envelope;
      if (this.#deliveryRecovery.receive(envelope)) options.onInterAgentMessage?.(envelope);
    });
    this.#bindServerEvent("delivery_status", (payload: unknown) => {
      const status = deliveryStatusFrom(payload) ?? null;
      this.#deliveryRecovery.observe(status);
      options.onInterAgentDeliveryStatus?.(status);
    });
    this.#bindServerEvent("operator_question_waiting", (payload, ref) => {
      if (this.operatorQuestionsAvailable() && isObject(payload) &&
          payload.version === "0" && Object.keys(payload).length === 1 &&
          (ref === undefined || ref === this.#policyJoinRef)) {
        options.onOperatorQuestionWaiting?.();
      }
    });
    this.#bindServerEvent("work_notice", (payload: unknown) => {
      if (!isObject(payload) || payload.version !== "0" || !isObject(payload.work) ||
          typeof payload.op !== "string" || typeof payload.reason !== "string") return;
      options.onWorkNotice?.(payload as unknown as WorkNotice);
    });
    // #248: a self-reset's request reply proves only that the server acquired
    // its lock. If the runner later cannot terminate this old wrapper, the
    // server sends the terminal failure back to this topic. Correlation stays
    // in SessionResetCoordinator; a fresh wrapper ignores an old request id.
    this.#bindServerEvent("session_reset_failed", (payload: unknown) => {
      const failure = sessionResetFailureFrom(payload);
      if (failure !== null) options.onSessionResetFailed?.(failure);
    });
    this.#bindServerEvent("peer_session_reset_result", (payload: unknown) => {
      const notice = peerSessionResetNoticeFrom(payload);
      if (notice === null) return;
      this.#routePeerSessionResetNotice(notice);
    });

    // Re-announce the latest state and active tasks after a reconnect: the
    // server keeps them in memory only, and WrapperChannel discards TaskStates
    // when the old connection terminates. On the first open both caches are
    // empty. On reconnects pushes are buffered by the
    // client until the channel rejoins. send() stamps a fresh seq.
    this.#protectReplyBasis = options.interAgentReplyBasis === "v1";
    const invalidateReplyBasis = (terminal = false, releaseWaiters = false) => {
      this.#beginPermissionSyncBarrier();
      this.#deliveryPolicy?.disconnect();
      this.#policyJoinRef = null;
      this.#deliveryModes = null;
      this.#deliveryModesSettled = false;
      this.#operatorInputModes = null;
      this.#workControlSupported = false;
      this.#operatorQuestions = false;
      this.#stateSheet = false;
      this.#sheetMatter = false;
      this.#assignments = false;
      this.#actionMarkerSupported = false;
      this.#statusLineSupported = false;
      this.#conversationToolsSupported = false;
      this.#deliveryIncarnation = null;
      options.onInterAgentDeliveryModes?.(false, null);
      options.onWorkControl?.(false);
      this.#failReplyBasis(terminal, releaseWaiters);
      options.onConnectionLost?.();
    };
    this.#bindServerEvent("phx_error", () => invalidateReplyBasis());
    this.#bindServerEvent("phx_close", () => {
      this.#connectionLog.end("the server closed this agent's channel; not rejoining");
      invalidateReplyBasis(true, true);
    });
    this.#socket.onError(() => invalidateReplyBasis());
    this.#socket.onClose((event?: { code?: number }) => {
      this.#deliveryRecovery.disconnected();
      for (const pending of this.#pendingDeliveryStages.values()) pending.inFlight = false;
      // No close code is terminal: a stopping server ends the sockets it
      // could not drain with 1000. Only phx_close and close() end this link.
      invalidateReplyBasis();
      this.#connectionLog.closed(event?.code);
    });
    this.#socket.onOpen(() => {
      if (this.#replyBasisTerminal) return;
      this.#beginPermissionSyncBarrier();
      if (this.#lastEnvelope) this.send(this.#lastEnvelope);
      for (const task of [...this.#activeTasks.values()]) this.send(task.envelope);
    });

    // Surface join failures; the client retries the join on its own, but a
    // silent rejection would otherwise leave sends buffering unnoticed.
    // The "ok" hook also carries the ADR-0051 hydration verdict, and the
    // phoenix client keeps receive hooks across a rejoin's `resend()`, so
    // it fires again on every reconnect — which is exactly when the server
    // needs to re-decide whether its projection survived.
    this.#channel
      .join()
      .receive("ok", (reply: unknown) => {
        if (this.#permissionSyncClosed) return;
        const deferredError = this.#deferredDisconnectedErrorResult;
        this.#deferredDisconnectedErrorResult = null;
        if (deferredError !== null) this.#pushEnvelope(deferredError);
        if ((!this.#replyBasisTerminal || deferredError !== null) && this.#lastEnvelope) this.send(this.#lastEnvelope);
        if (this.#replyBasisTerminal) return;
        this.#connectionLog.joined();
        this.#policyJoin = this.#deliveryPolicy?.beginJoin() ?? 0;
        this.#policyJoinRef = (this.#channel as Channel & { joinRef?: () => string }).joinRef?.() ?? null;
        this.#deliveryPolicy?.acceptJoin(reply, this.#policyJoin);
        if (this.#deliveryPolicy && isObject(reply) && "delivery_policy" in reply && reply.delivery_policy !== "v1") {
          writeRedactedStderr("[kaoiro] delivery policy unsupported join echo; live delivery fenced\n");
        }
        if (this.#deliveryPolicy?.decision().policy === "off" &&
            (!isObject(reply) || !Object.prototype.hasOwnProperty.call(reply, "delivery_policy"))) {
          writeRedactedStderr("[kaoiro] old server cannot confirm remembered off; live delivery fenced\n");
        }
        // Reset here, not on disconnect: a watermark buffered before this
        // join may have timed out unsent, and a channel-only rejoin never
        // closes the socket. The join-time resends below must still go out.
        this.#deliveryAckIssued = 0;
        this.#acceptPermissionSyncJoin(reply);
        this.#operatorQuestions = joinParams.operator_questions === "v1" &&
          isObject(reply) && reply.operator_questions === "v1";
        this.#operatorQuestionExchanges =
          joinParams.operator_question_exchanges === "v1" &&
          isObject(reply) && reply.operator_question_exchanges === "v1";
        this.#stateSheet = joinParams.state_sheet === "v1" &&
          isObject(reply) && reply.state_sheet === "v1";
        this.#panels = this.#stateSheet && joinParams.panels === "v1" &&
          isObject(reply) && reply.panels === "v1";
        this.#assignments = this.#panels && joinParams.panel_catalog === "v2" &&
          isObject(reply) && reply.panel_catalog === "v2";
        this.#sheetMatter = this.#stateSheet && joinParams.sheet_matter === "v1" &&
          isObject(reply) && reply.sheet_matter === "v1";
        if (firstJoin && !this.#sheetMatter) delete joinParams.sheet_matter;
        if (firstJoin && !this.#assignments) delete joinParams.panel_catalog;
        if (firstJoin && !this.#panels) delete joinParams.panels;
        // Phoenix reuses these params on rejoin. A session started without
        // question or sheet tools must not acquire the capability during a server upgrade.
        if (firstJoin && !this.#operatorQuestions) delete joinParams.operator_questions;
        if (firstJoin && !this.#operatorQuestionExchanges) {
          delete joinParams.operator_question_exchanges;
        }
        if (firstJoin && !this.#stateSheet) delete joinParams.state_sheet;
        firstJoin = false;
        this.#replyBasisGeneration++;
        this.#dropSheetQueue();
        this.#replyBasisMode = isObject(reply) && reply.inter_agent_reply_basis === "v1" ? "v1" : "legacy";
        options.onReplyBasisMode?.(this.#replyBasisMode);
        this.#noticeAttributionMode = isObject(reply) && reply.notice_attribution === "v1" ? "v1" : "legacy";
        options.onNoticeAttributionMode?.(this.#noticeAttributionMode);
        this.#deliveryModes = isObject(reply) && reply.inter_agent_delivery_modes === "v1"
          ? options.interAgentDeliveryModes ?? null
          : null;
        this.#deliveryModesSettled = true;
        options.onInterAgentDeliveryModes?.(this.#deliveryModes !== null, this.#deliveryModes);
        this.#operatorInputModes = isObject(reply) && reply.operator_input_modes === "v1"
          ? options.operatorInputModes ?? null
          : null;
        options.onOperatorInputModes?.(this.#operatorInputModes !== null);
        this.#workControlSupported = isObject(reply) && reply.work_control === "v1";
        this.#actionMarkerSupported =
          isObject(reply) && reply.action_marker === "v1";
        this.#statusLineSupported =
          isObject(reply) && reply.status_line === "v1";
        this.#conversationToolsSupported =
          isObject(reply) && reply.conversation_tools === "v1";
        this.#deliveryIncarnation = isObject(reply) && typeof reply.inter_agent_delivery_incarnation === "string" && reply.inter_agent_delivery_incarnation.length > 0
          ? reply.inter_agent_delivery_incarnation
          : null;
        const delivery = isObject(reply) ? deliveryStatusFrom(reply.delivery) ?? null : null;
        // A different incarnation means the server no longer recognises this
        // wrapper's per-sequence state, so the old ledger must neither resend
        // nor dedupe against it. Replace it before the status callback below:
        // that callback can confirm an ACK synchronously, and the new ledger
        // must already know the issued range to admit it.
        if (this.#deliveryIncarnation !== null) {
          if (
            this.#deliveryRecoveryIncarnation !== null &&
            this.#deliveryRecoveryIncarnation !== this.#deliveryIncarnation
          ) {
            this.#deliveryRecovery.dispose();
            this.#deliveryRecovery = createDeliveryRecovery();
            this.#deliveryRecovery.observe(delivery);
          }
          this.#deliveryRecoveryIncarnation = this.#deliveryIncarnation;
        }
        this.#reconcileDeliveryStageReports();
        options.onWorkControl?.(this.#workControlSupported);
        for (const release of this.#replyBasisWaiters) release(this.#replyBasisMode);
        if (options.interAgentReplyBasis && this.#replyBasisMode === "legacy") writeRedactedStderr("inter-agent reply basis: legacy (server protection unavailable)\n");
        if (options.buildInfo !== undefined) {
          const buildInfo = normalizeWrapperBuildInfo(options.buildInfo);
          this.#pushVersioned("wrapper_build_info", {
            build_revision: buildInfo.revision,
            build_dirty: buildInfo.dirty,
            build_version: buildInfo.version,
            build_channel: buildInfo.channel,
            ...(buildInfo.branch === undefined ? {} : { build_branch: buildInfo.branch }),
          });
        }
        this.#historyJoinGeneration += 1;
        options.onHydration?.(hydrationVerdictFrom(reply));
        options.onInterAgentDeliveryStatus?.(delivery);
        this.#deliveryRecovery.join(isObject(reply) && reply.delivery_resync === "skip-v1", delivery);
      })
      .receive("error", (reason: unknown) => {
        invalidateReplyBasis(false, true);
        writeRedactedStderr(
          `ServerLink join error: ${JSON.stringify(reason)}\n`,
        );
      })
      .receive("timeout", () => {
        invalidateReplyBasis(false, true);
        writeRedactedStderr("ServerLink join timeout\n");
      });
  }

  #beginPermissionSyncBarrier(): void {
    if (this.#permissionSync === undefined || this.#permissionSyncClosed) return;
    this.#permissionSyncAccepting = false;
    this.#permissionSyncJoinRef = null;
    if (!this.#permissionSyncReady) return;
    this.#permissionSyncReady = false;
    this.#permissionSyncExpired = false;
    this.#permissionSyncGeneration += 1;
    this.#permissionSyncDeadline = performance.now() + PERMISSION_SYNC_TIMEOUT_MS;
    this.#permissionSyncBarrier = new Promise<void>((resolve, reject) => {
      this.#releasePermissionSyncBarrier = resolve;
      this.#rejectPermissionSync = reject;
    });
    // An idle episode can expire before any host owns a waiter.
    void this.#permissionSyncBarrier.catch(() => {});
    this.#permissionSyncTimer = setTimeout(() => this.#expirePermissionSyncIfDue(), PERMISSION_SYNC_TIMEOUT_MS);
    this.#permissionSyncTimer.unref?.();
  }

  #expirePermissionSyncIfDue(): void {
    if (this.#permissionSyncReady || this.#permissionSyncExpired || this.#permissionSyncClosed) return;
    const remaining = this.#permissionSyncDeadline - performance.now();
    if (remaining > 0) {
      clearTimeout(this.#permissionSyncTimer);
      this.#permissionSyncTimer = setTimeout(() => this.#expirePermissionSyncIfDue(), Math.max(1, Math.ceil(remaining)));
      this.#permissionSyncTimer.unref?.();
      return;
    }
    this.#permissionSyncExpired = true;
    this.#rejectPermissionSync?.(new PermissionSyncTimeoutError());
    writeRedactedStderr("[kaoiro] permission_sync timed out; input dispatch remains gated\n");
  }

  #completePermissionSync(): void {
    if (this.#permissionSyncClosed) return;
    this.#expirePermissionSyncIfDue();
    clearTimeout(this.#permissionSyncTimer);
    this.#releasePermissionSyncBarrier?.();
    this.#permissionSyncReady = true;
    this.#permissionSyncBarrier = Promise.resolve();
    this.#releasePermissionSyncBarrier = null;
    this.#rejectPermissionSync = null;
  }

  #permissionSyncJoinCurrent(joinRef?: unknown): boolean {
    return !this.#permissionSyncClosed && this.#socket.isConnected() && this.#channel.state === "joined" &&
      (joinRef === undefined || joinRef === this.#permissionSyncJoinRef);
  }

  #acceptPermissionSyncJoin(reply: unknown): void {
    if (this.#permissionSync === undefined) return;
    const supported = isObject(reply) && reply.permission_sync === true;
    this.#permissionSyncSupported = supported;
    if (!this.#permissionSyncNegotiationSettled) {
      this.#permissionSyncNegotiationSettled = true;
      this.#resolvePermissionSyncNegotiated(supported);
    }
    this.#permissionSync.onNegotiated?.(supported);
    if (!supported) {
      if (!this.#permissionSyncRequiresSynchronization) {
        this.#completePermissionSync();
      }
      return;
    }
    this.#beginPermissionSyncBarrier();
    this.#permissionSyncJoinRef = (this.#channel as Channel & { joinRef?: () => string }).joinRef?.() ?? null;
    this.#permissionSyncAccepting = !this.#permissionSyncClosed;
  }

  /** Resolves after the initial join reply says whether this server speaks
   *  permission synchronization. It does not wait for the sync payload. */
  waitForPermissionSyncNegotiation(): Promise<boolean> {
    return this.#permissionSync === undefined
      ? Promise.resolve(false)
      : this.#permissionSyncNegotiated;
  }

  /** Waits for the current negotiated join's authoritative sync. A legacy
   *  server without a saved operator selection leaves the resolved barrier. */
  waitForPermissionSync(): Promise<void> {
    return this.#permissionSyncClosed ? Promise.reject(new Error("permission_sync_closed")) : this.#permissionSyncBarrier;
  }

  /** Binds one server -> wrapper event with ADR-0015's receiver check in
   *  front of the handler (issue #208). The single `channel.on` call site
   *  in this class — `SERVER_EVENT_VERSION_POLICY` decides whether the
   *  check runs, and typing `event` as a key of that table means a new
   *  event has to be declared there before it can be bound at all.
   *
   *  The check runs BEFORE the handler's own payload validation, so a push
   *  the handler goes on to drop as malformed still surfaces its version
   *  mismatch. That is the receiver rule as ADR-0015 states it — the
   *  receiver observed a version it does not speak — and it keeps every
   *  event's logging behaviour identical regardless of how much shape
   *  validation the individual handler happens to do. */
  #bindServerEvent(
    event: ServerEventName,
    handler: (payload: unknown, joinRef?: unknown) => void,
  ): void {
    const checked = SERVER_EVENT_VERSION_POLICY[event] === "checked";
    this.#channel.on(event, (payload: unknown, ...args: unknown[]) => {
      if (checked && event === "permission_sync") {
        if (!isObject(payload) || payload.version !== WRAPPER_PROTOCOL_VERSION) {
          writeRedactedStderr("permission_sync: server protocol version mismatch; accepting current version\n");
        }
      } else if (checked) {
        warnOnVersionMismatch(
          event,
          isObject(payload) ? payload.version : undefined,
        );
      }
      handler(payload, args[1]);
    });
  }

  #acknowledgePolicy(ack: DeliveryPolicyAck, retry = false): void {
    if (!this.#deliveryPolicy?.isCurrentAck(ack) || !this.#socket.isConnected() ||
        this.#channel.state !== "joined") return;
    this.#pushVersioned("delivery_policy_applied", { revision: ack.revision })
      .receive("error", () => writeRedactedStderr("[kaoiro] delivery policy acknowledgement refused\n"))
      .receive("timeout", () => {
        writeRedactedStderr("[kaoiro] delivery policy acknowledgement timed out\n");
        if (!retry) this.#acknowledgePolicy(ack, true);
      });
  }

  /** Records the SDK session id the host just captured (ADR-0014 phase-0).
   *  Subsequent sends carry it; re-announced envelopes pick up the current
   *  one too, which is correct since it only ever moves forward. */
  setSessionId(sessionId: string): void {
    this.#sessionId = sessionId;
  }

  /** Async readers must not buffer an old replay into a replacement join. */
  captureHistoryReplayFence(): () => boolean {
    const generation = this.#historyJoinGeneration;
    return () => generation > 0 && generation === this.#historyJoinGeneration
      && this.#socket.isConnected() && this.#channel.state === "joined";
  }

  /** The SDK session id currently stamped onto outgoing envelopes, or null
   * before the engine has reported one (ADR-0051 D2: a fresh session with
   * no id replays empty). */
  currentSessionId(): string | null {
    return this.#sessionId;
  }

  deliveryModes(): DeliveryModes | null {
    return this.#deliveryModes;
  }

  /** Synchronous view of the permission-sync barrier: true while negotiation
   *  is unsettled, while a join or rejoin has not delivered its snapshot, or
   *  while the channel is not joined. False when sync is not configured. */
  permissionSyncPending(): boolean {
    if (this.#permissionSync === undefined) return false;
    return !this.#permissionSyncNegotiationSettled || !this.#permissionSyncReady || this.#channel.state !== "joined";
  }

  /** The operator-input declaration the server echoed on the current join;
   *  null while unjoined or when the server did not acknowledge it. */
  operatorInputModes(): OperatorInputModesJoinRequest | null {
    return this.#operatorInputModes;
  }

  deliveryModesState(): DeliveryModes | "legacy" | "pending" {
    return this.#deliveryModesSettled ? this.#deliveryModes ?? "legacy" : "pending";
  }

  workControlSupported(): boolean {
    return this.#workControlSupported;
  }

  deliveryGeneration(): string {
    return this.#deliveryGeneration;
  }

  deliveryIncarnation(): string | null {
    return this.#deliveryIncarnation;
  }

  /** Records contiguous SDK-dispatch completion.  The server treats a stale,
   * future, or duplicate watermark as a harmless no-op. Several replay owners
   * converge here, so a watermark at or below one already issued since the
   * last join "ok" is not pushed again. A watermark beyond every sequence
   * the current ledger has seen cannot be a completion in its sequence
   * space, so it is dropped before it can confirm one. */
  acknowledgeInterAgentDelivery(deliverySeq: number): void {
    if (!Number.isSafeInteger(deliverySeq) || deliverySeq <= 0) return;
    if (!this.#deliveryRecovery.admits(deliverySeq)) return;
    this.#deliveryRecovery.confirm(deliverySeq);
    if (deliverySeq <= this.#deliveryAckIssued) return;
    this.#deliveryAckIssued = deliverySeq;
    this.#pushVersioned("delivery_ack", { delivery_seq: deliverySeq });
  }

  /** Reports one `session_lifecycle` event (ADR-0055, phase-33 Stage B;
   *  protocol.md "session_lifecycle"). `kind`/`trigger` stay plain strings
   *  here — `core` is engine-agnostic and does not know the Claude-specific
   *  compact/resume vocabulary the caller (claude-code's host.ts) produces.
   *  Fire-and-forget: recording only, no reply is awaited (same shape as
   *  `acknowledgeInterAgentDelivery` above). */
  reportSessionLifecycle(
    kind: string,
    trigger: string | undefined,
    at: string,
  ): void {
    if (kind === "" || at === "") return;
    this.#pushVersioned("session_lifecycle", {
      kind,
      ...(trigger !== undefined ? { trigger } : {}),
      at,
    });
  }

  /** Records a permission application outcome with the protocol's typed
   * details rather than overloading the compact/reset lifecycle surface. */
  reportPermissionLifecycle(event: WrapperPermissionLifecycleMessage): void {
    this.#pushVersioned("session_lifecycle", {
      kind: event.kind,
      at: event.at,
      details: event.details,
    });
  }

  retireInterAgentDeliveries(envelopes: readonly Envelope[]): boolean {
    return this.#deliveryRecovery.retire(envelopes);
  }

  /** Read-only: whether a retirement requested now goes on the wire in the
   *  same run. The socket and channel are checked too: a socket that is
   *  already closing still shows the ledger as joined before the link is told,
   *  and the channel would hold the push for the next join. */
  deliveryRetirementReady(): boolean {
    return this.#deliveryRecovery.retirementReady() && this.#socket.isConnected() && this.#channel.state === "joined";
  }

  async flushInterAgentRetirements(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#deliveryRecovery.flushRetirements(),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  requestInterAgentDeliveryResync(request: DeliveryResyncRequest): Promise<DeliveryResyncReply | null> {
    return new Promise((resolve) => {
      this.#pushVersioned("delivery_resync", { ...request, generation: this.#deliveryGeneration })
        .receive("ok", (payload: unknown) => {
          const delivery = isObject(payload) ? deliveryStatusFrom(payload.delivery) : undefined;
          // The server must confirm the exact quarantined page, not a partial
          // or unrelated request that would reopen an unresolved late frame.
          if (isObject(payload) && payload.request_id === request.request_id && delivery !== undefined &&
              JSON.stringify(payload.skipped_ranges) === JSON.stringify(request.missing_ranges)) {
            resolve({ delivery, skipped_ranges: request.missing_ranges });
          } else resolve(null);
        })
        .receive("error", () => resolve(null))
        .receive("timeout", () => resolve(null));
    });
  }

  /** Reads this wrapper's ledger independently of directory peers. */
  requestInterAgentDeliveryStatus(): Promise<InterAgentDeliveryStatus | null> {
    return new Promise((resolve) => {
      this.#pushVersioned("delivery_status_request", {})
        .receive("ok", (payload: unknown) =>
          { const status = isObject(payload) ? deliveryStatusFrom(payload.delivery) ?? null : null;
            this.#deliveryRecovery.observe(status); resolve(status); },
        )
        .receive("error", () => resolve(null))
        .receive("timeout", () => resolve(null));
    });
  }

  reportDeliveryStage(
    report: Omit<DeliveryStageReport, "version" | "generation"> & { generation?: string },
  ): boolean {
    const eligibleIdentity = this.#currentDeliveryStageIdentity() ?? this.#lastDeliveryStageIdentity;
    const generation = report.generation ?? this.#deliveryGeneration;
    if (
      eligibleIdentity === null ||
      report.incarnation !== eligibleIdentity.incarnation ||
      generation !== eligibleIdentity.generation
    ) return false;
    const complete = { ...report, generation } as Omit<DeliveryStageReport, "version">;
    const key = JSON.stringify([complete.incarnation, complete.generation, complete.delivery_seq, complete.stage,
      ...(complete.stage === "queued" ? [complete.mode ?? null, complete.reason ?? null,
        complete.yield_disposition?.outcome ?? null, complete.yield_disposition?.reason ?? null] : [])]);
    if (this.#pendingDeliveryStages.has(key)) return true;
    if (this.#pendingDeliveryStages.size >= MAX_PENDING_DELIVERY_STAGE_REPORTS) {
      if (!this.#deliveryStageOverflowWarned) {
        this.#deliveryStageOverflowWarned = true;
        writeRedactedStderr(`delivery_stage pending report limit reached (${MAX_PENDING_DELIVERY_STAGE_REPORTS}); further reports are not retained\n`);
      }
      return false;
    }
    this.#deliveryStageOverflowWarned = false;
    const pending = { report: complete, inFlight: false };
    this.#pendingDeliveryStages.set(key, pending);
    this.#pushDeliveryStageReport(key, pending);
    return true;
  }

  #currentDeliveryStageIdentity(): DeliveryStageIdentity | null {
    if (this.#deliveryModes?.stage_reports !== true || this.#deliveryIncarnation === null) return null;
    return { incarnation: this.#deliveryIncarnation, generation: this.#deliveryGeneration };
  }

  #reconcileDeliveryStageReports(): void {
    const identity = this.#currentDeliveryStageIdentity();
    if (identity === null) {
      this.#lastDeliveryStageIdentity = null;
      this.#pendingDeliveryStages.clear();
      this.#deliveryStageOverflowWarned = false;
      return;
    }
    const same = this.#lastDeliveryStageIdentity?.incarnation === identity.incarnation &&
      this.#lastDeliveryStageIdentity.generation === identity.generation;
    for (const [key, pending] of this.#pendingDeliveryStages) {
      if (pending.report.incarnation !== identity.incarnation || pending.report.generation !== identity.generation) {
        this.#pendingDeliveryStages.delete(key);
      } else {
        pending.inFlight = false;
      }
    }
    if (!same && this.#lastDeliveryStageIdentity !== null) {
      writeRedactedStderr("delivery_stage pending reports retired after delivery identity changed\n");
    }
    this.#lastDeliveryStageIdentity = identity;
    this.#deliveryStageOverflowWarned = false;
    for (const [key, pending] of this.#pendingDeliveryStages) this.#pushDeliveryStageReport(key, pending);
  }

  #pushDeliveryStageReport(key: string, pending: PendingDeliveryStage): void {
    const current = this.#currentDeliveryStageIdentity();
    if (
      pending.inFlight ||
      current === null ||
      current.incarnation !== pending.report.incarnation ||
      current.generation !== pending.report.generation ||
      this.#channel.state !== "joined"
    ) return;
    pending.inFlight = true;
    this.#pushVersioned("delivery_stage", pending.report as unknown as Record<string, unknown>)
      .receive("ok", () => {
        if (this.#pendingDeliveryStages.get(key) !== pending) return;
        this.#pendingDeliveryStages.delete(key);
        this.#deliveryStageOverflowWarned = false;
      })
      .receive("error", () => { pending.inFlight = false; })
      .receive("timeout", () => { pending.inFlight = false; });
  }

  requestWorkOpResult(request: Omit<WorkOpResultRequest, "version">): Promise<WorkOpResult> {
    return this.#requestWorkEvent("work_op_result_request", request) as Promise<WorkOpResult>;
  }

  requestWorkStatus(request: Omit<WorkStatusRequest, "version"> = {}): Promise<WorkStatusResult> {
    return this.#requestWorkEvent("work_status_request", request) as Promise<WorkStatusResult>;
  }

  requestDeliveryStatus(request: Omit<DeliveryStatusRequest, "version">): Promise<DeliveryStatusResult> {
    if (this.#deliveryModes === null) return Promise.reject(new Error("work_control_unavailable"));
    return this.#requestVersioned("delivery_status_request", request) as Promise<DeliveryStatusResult>;
  }

  requestYieldClaim(request: Omit<YieldClaimRequest, "version">): Promise<YieldClaimResult> {
    if (this.#deliveryModes?.yield !== "tool_boundary") {
      return Promise.reject(new Error("yield_claim_unavailable"));
    }
    return this.#requestVersioned("yield_claim", request) as Promise<YieldClaimResult>;
  }

  #requestWorkEvent(event: VersionedWrapperEvent, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.#workControlSupported) return Promise.reject(new Error("work_control_unavailable"));
    return this.#requestVersioned(event, payload);
  }

  #requestVersioned(event: VersionedWrapperEvent, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      this.#pushVersioned(event, payload)
        .receive("ok", (reply: unknown) => resolve(isObject(reply) ? reply : {}))
        .receive("error", (reason: unknown) => reject(new Error(`${event} failed: ${JSON.stringify(reason)}`)))
        .receive("timeout", () => reject(new Error(`${event} timeout`)));
    });
  }

  /** Pushes one envelope with the next seq; buffered while disconnected. */
  send(envelope: Envelope): void {
    if (envelope.type === "result" && envelope.payload.is_error === true &&
        (!this.#socket.isConnected() || this.#channel.state !== "joined")) {
      if (!this.#permissionSyncClosed) this.#deferredDisconnectedErrorResult = envelope;
      return;
    }
    if (this.#protectReplyBasis && envelope.type === "inter_agent_message") {
      // Unbound fire-and-forget callers must not enter Phoenix's rejoin buffer.
      void this.sendInterAgent(envelope);
      return;
    }
    const { wire, push } = this.#pushEnvelope(envelope);
    // ADR-0051 D3-2: only an inter-agent send has an ack worth reading —
    // the server replies with the ingress stamp it allocated, which is the
    // sender-side sidecar trigger. Everything else keeps the existing
    // fire-and-forget shape.
    if (envelope.type === "inter_agent_message") {
      push.receive("ok", (reply: unknown) =>
        this.#recordInterAgentAck(wire, reply),
      );
    }
  }

  /** Pushes an inter-agent envelope and resolves with what the server did
   *  with it (ADR-0051 D3-2 / ふじ 30-10 must-fix M5).
   *
   *  `send()` cannot answer this: it discards the `error` / `timeout` legs,
   *  so an explicit reject (`unknown_agent`, `participants_mismatch`, …)
   *  still surfaced to the model as "sent". The sidecar side-effect is
   *  unchanged and stays on the ack — recording is about durability, this
   *  Promise is about the tool result, and they settle at the same moment
   *  only in the accepted case. */
  sendInterAgent(
    envelope: Envelope, replyBasisGeneration?: number, signal?: AbortSignal,
  ): Promise<InterAgentAcceptance> {
    const payload = envelope.type === "inter_agent_message" ? envelope.payload : null;
    if (payload && ((payload.work_control !== undefined || payload.work_id !== undefined) && !this.#workControlSupported)) {
      return Promise.resolve({ kind: "rejected", reason: "work_control_unavailable", send_not_attempted: true });
    }
    if (payload && payload.delivery_intent !== undefined && payload.delivery_intent !== "normal" && this.#deliveryModes === null) {
      return Promise.resolve({ kind: "rejected", reason: "work_control_unavailable", send_not_attempted: true });
    }
    // Keep this check and push synchronous: Phoenix otherwise buffers an old
    // wire representation and flushes it before the next join callback runs.
    if (this.#protectReplyBasis && (replyBasisGeneration !== this.#replyBasisGeneration ||
        this.#replyBasisMode === "pending" || !this.#socket.isConnected() || this.#channel.state !== "joined")) {
      return Promise.resolve({ kind: "rejected", reason: "reply_basis_connection_changed", send_not_attempted: true });
    }
    if (signal && (signal.aborted || !this.#socket.isConnected() ||
        this.#channel.state !== "joined")) {
      return Promise.resolve({
        kind: "rejected",
        reason: signal.aborted ? "stale_tool_call" : "inter_agent_disconnected",
        send_not_attempted: true,
      });
    }
    const { wire, push } = this.#pushEnvelope(envelope);
    return new Promise((resolve) => {
      push
        .receive("ok", (reply: unknown) => {
          resolve({
            kind: "accepted",
            stamp: this.#recordInterAgentAck(wire, reply),
            ...interAgentSendReplyFields(reply),
          });
        })
        .receive("error", (reply: unknown) => {
          resolve({ kind: "rejected", ...pushRejection(reply) });
        })
        .receive("timeout", () => {
          resolve({ kind: "unknown", reason: "timeout" });
        });
    });
  }

  /** Stamps and pushes one envelope, returning both the wire form (for the
   *  sidecar) and the Push (for whichever ack legs the caller wants). */
  #pushEnvelope(envelope: Envelope): { wire: Envelope; push: Push } {
    // Only state_change / permission_request define the latest state worth
    // re-announcing after a reconnect. log / result are transcript lines
    // the server keeps as history; re-sending them would duplicate it.
    if (
      envelope.type === "state_change" ||
      envelope.type === "permission_request"
    ) {
      this.#lastEnvelope = envelope;
    }
    this.#rememberActiveTask(envelope);
    this.#seq += 1;
    const wire = {
      ...envelope,
      ...(this.#sessionId !== null ? { session_id: this.#sessionId } : {}),
      seq: this.#seq,
    } as Envelope;
    return { wire, push: this.#channel.push("envelope", wire) };
  }

  /** Stamps wrapper -> server control messages (ADR-0015 stage 2). */
  #pushVersioned(
    event: VersionedWrapperEvent, payload: Record<string, unknown>, timeout?: number,
  ): Push {
    return this.#channel.push(event, {
      ...payload,
      version: WRAPPER_PROTOCOL_VERSION,
    }, timeout);
  }

  #rememberActiveTask(envelope: Envelope): void {
    if (envelope.type !== "task") return;
    const taskId = envelope.payload.task_id;
    const kind = envelope.payload.kind;
    if (typeof taskId !== "string" || taskId === "") return;
    if (kind === "completed") {
      this.#dropActiveTask(taskId);
      return;
    }
    if (kind === "started" || kind === "updated") {
      const jsonBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");

      // Replace before checking capacity so an update can reclaim its former
      // size. Deleting then setting also moves it to the newest end of the
      // LRU order, which is exactly the activity signal this cache has.
      this.#dropActiveTask(taskId);
      if (jsonBytes > MAX_ACTIVE_TASK_CACHE_BYTES) {
        this.#warnActiveTaskCacheOverflow();
        return;
      }

      this.#activeTasks.set(taskId, { envelope, jsonBytes });
      this.#activeTaskCacheBytes += jsonBytes;
      this.#trimActiveTaskCache();
    }
  }

  #dropActiveTask(taskId: string): void {
    const previous = this.#activeTasks.get(taskId);
    if (!previous) return;
    this.#activeTasks.delete(taskId);
    this.#activeTaskCacheBytes -= previous.jsonBytes;
    this.#resetActiveTaskCacheWarningIfBelowCapacity();
  }

  #trimActiveTaskCache(): void {
    let evicted = false;
    while (
      this.#activeTasks.size > MAX_ACTIVE_TASK_CACHE_ENTRIES ||
      this.#activeTaskCacheBytes > MAX_ACTIVE_TASK_CACHE_BYTES
    ) {
      const taskId = this.#activeTasks.keys().next().value;
      if (taskId === undefined) break;

      this.#dropActiveTask(taskId);
      evicted = true;
    }
    if (evicted) this.#warnActiveTaskCacheOverflow();
  }

  #warnActiveTaskCacheOverflow(): void {
    if (this.#activeTaskCacheOverflowWarned) return;
    this.#activeTaskCacheOverflowWarned = true;
    writeRedactedStderr(
      "ServerLink active-task replay cache reached its 5000-entity / 6000000-byte bound; oldest task entries were not retained for reconnect replay\n",
    );
  }

  #resetActiveTaskCacheWarningIfBelowCapacity(): void {
    if (
      this.#activeTasks.size < MAX_ACTIVE_TASK_CACHE_ENTRIES &&
      this.#activeTaskCacheBytes < MAX_ACTIVE_TASK_CACHE_BYTES
    ) {
      this.#activeTaskCacheOverflowWarned = false;
    }
  }

  /** Sidecar-records an accepted inter-agent send and returns the stamp the
   *  server allocated, or null when the ack carried none. */
  #recordInterAgentAck(wire: Envelope, reply: unknown): [number, number] | null {
    const stamp = ingressStampFrom(reply);
    if (stamp === null) {
      // An old server acks without a stamp. The message was delivered;
      // it just cannot be restored after a restart (ADR-0051 D6
      // rollout: this mixed pairing is the documented degradation).
      writeRedactedStderr(
        "inter-agent ack carried no ingress_stamp; not recorded\n",
      );
      return null;
    }
    this.#onInterAgentAck?.(wire, stamp);
    return stamp;
  }

  /** Asks the server to drop this agent's display projection before a
   *  history replay (ADR-0014 phase-2 / ADR-0051 D3-3), so the
   *  reconstructed lines overwrite rather than duplicate whatever the
   *  server still holds. The topic carries the agent_id. `replayId` is the
   *  server-allocated id from the join verdict; omitting it allocates a
   *  wrapper-side one, which is only correct against a legacy server that
   *  never issued a verdict. */
  sendHistoryReset(replayId?: string): string {
    const id =
      replayId ??
      `resume-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.#pushVersioned("history_reset", { replay_id: id });
    return id;
  }

  /** Restores this wrapper's own inter-agent pane from its sidecar
   *  (ADR-0051 D3-3). Display-only: the server upserts into the projection
   *  and does not route, so no peer is re-pushed and no SDK is re-injected.
   *  The pane is bound to the channel topic, so this cannot address another
   *  agent's pane. */
  sendReplayIa(replayId: string, items: readonly ReplayIaItem[]): void {
    // Chunked on real byte length (M4): one 200-row push is ~12 MB of valid
    // data against an 8 MB frame cap. Every chunk carries the SAME
    // replay_id and all of them precede `history_replay_complete`, so the
    // server's CAS still sees one attempt.
    const chunks = chunkReplayIaItems(items);
    const sent = chunks.reduce((n, chunk) => n + chunk.length, 0);
    if (sent < items.length) {
      writeRedactedStderr(
        `replay_ia: dropped ${items.length - sent} oversize sidecar row(s)\n`,
      );
    }
    for (const chunk of chunks) {
      this.#pushVersioned("replay_ia", { replay_id: replayId, items: chunk });
    }
  }

  /** Pushes the explicit end boundary after the final replayed row. */
  sendHistoryReplayComplete(replayId: string): void {
    this.#pushVersioned("history_replay_complete", { replay_id: replayId });
  }

  /** Reads the directory authority without fetching peers or trusting a local echo. */
  requestSelfIdentity(): Promise<SelfIdentityResult | null> {
    if (!this.#socket.isConnected() || this.#channel.state !== "joined")
      return Promise.resolve(null);
    return new Promise((resolve) => {
      this.#pushVersioned("directory_request", { scope: "self" })
        .receive("ok", (payload: unknown) => {
          const identity = isObject(payload) ? payload["self"] : undefined;
          if (!isObject(identity) || identity.agent_id !== this.#agentId) {
            resolve(null);
            return;
          }
          const name = typeof identity.display_name === "string"
            ? validDisplayNameOrNull(identity.display_name) : null;
          const room = roomFrom(identity.room);
          resolve({ agent_id: this.#agentId,
            ...(name === null ? {} : { display_name: name }),
            ...(room === undefined ? {} : { room }) });
        })
        .receive("error", () => resolve(null))
        .receive("timeout", () => resolve(null));
    });
  }

  /** Fetches the peer directory (docs/reference/inter-agent/directory.md). The
   *  server replies with `{agents: [...], users: [...]}` — `agents` is
   *  every currently-known agent, this wrapper's own row marked `self: true`,
   *  used by the `mcp__kaoiro__list_agents` tool to resolve persona names →
   *  agent_ids before send_to_agent. An older server ignores `include_self`
   *  and leaves this wrapper out. `users` is the issue #187 段階2 addition
   *  (ADR-0021 F6-8); only a server that PREDATES it omits the `users`
   *  key entirely — a 段階2+ server that opted the projection OUT still
   *  returns the key, just with an empty array (ふじ M4 レビュー指摘: an
   *  earlier draft of this comment conflated the two cases). Either way
   *  narrows to `[]` here, not an error (docs/reference/inter-agent/directory.md
   *  back-compat note; see `UserDirectoryEntry`'s own doc above for the
   *  same distinction). Rejects on transport error or timeout so the
   *  tool surfaces the failure to the model rather than hanging. */
  requestDirectory(): Promise<DirectoryResult> {
    return new Promise((resolve, reject) => {
      this.#pushVersioned("directory_request", { include_self: true })
        .receive("ok", (payload: unknown) => {
          if (!isObject(payload)) {
            resolve({ agents: [], users: [] });
            return;
          }
          const raw = payload as { agents?: unknown; users?: unknown };
          const agents = Array.isArray(raw.agents)
            ? raw.agents
                .map((entry) => directoryEntryFrom(entry, this.#agentId))
                .filter((entry): entry is DirectoryEntry => entry !== null)
            : [];
          const users = Array.isArray(raw.users)
            ? raw.users
                .map(userDirectoryEntryFrom)
                .filter((entry): entry is UserDirectoryEntry => entry !== null)
            : [];
          resolve({ agents, users });
        })
        .receive("error", (reason: unknown) => {
          reject(new Error(`directory_request failed: ${JSON.stringify(reason)}`));
        })
        .receive("timeout", () => {
          reject(new Error("directory_request timeout"));
        });
    });
  }

  /** Asks the server to reset THIS agent's session (ADR-0043 D1, phase-28
   *  C2). Only ever sent after the `request_session_reset` tool was approved
   *  by the operator and the wrapper reached its own turn boundary — the
   *  channel derives the agent_id from the socket, so a wrapper can only
   *  ever reset itself. `reason` travels solely in this payload; the server
   *  copies it to the operator-facing lifecycle broadcast and nowhere else.
   *
   *  Resolves when the server accepted the request, including its opaque
   *  request_id. That is a reservation acknowledgement, not reset completion:
   *  a later `session_reset_failed` push is correlated through this id if the
   *  old wrapper survives the runner's termination attempt (#248).
   *  Rejects with the reply's closed-vocabulary reason — `agent_busy`,
   *  `session_reset_pending`, `unsupported_session_reset` or
   *  `runner_unavailable` (protocol.md `session_reset_request`) — or with
   *  `timeout` when the push itself never got a reply, or `unknown_error`
   *  for anything outside that contract. The caller must distinguish these:
   *  a rejection is NOT proof that no reset started. */
  requestSessionReset(
    mode: "new" | "clear",
    reason?: string,
  ): Promise<SessionResetAccepted> {
    return new Promise((resolve, reject) => {
      this.#pushVersioned("session_reset_request", {
          mode,
          ...(reason !== undefined ? { reason } : {}),
        })
        .receive("ok", (payload: unknown) => {
          const accepted = sessionResetAcceptedFrom(payload);
          if (accepted === null) {
            reject(new Error(SESSION_RESET_UNKNOWN_REASON));
            return;
          }
          resolve(accepted);
        })
        .receive("error", (payload: unknown) => {
          reject(new Error(sessionResetErrorReason(payload)));
        })
        .receive("timeout", () => {
          reject(new Error("timeout"));
        });
    });
  }

  /** Asks the server to reset a PEER's session as its director (issue #677).
   *  Unlike `requestSessionReset` this is sent at once: the requester is not
   *  the process that gets replaced. Authority is the server's work grant,
   *  never this wrapper's claim, so the only local gate is the work_control
   *  negotiation. Rejects with a closed-vocabulary reason, `unknown_error`
   *  for anything outside it, or `timeout` when the reply never came — the
   *  last does NOT establish that no reset started; a later result then
   *  reaches `onPeerSessionResetResult`. With `wait`, settles with the
   *  terminal result, or `outcome: "timeout"` after
   *  `PEER_SESSION_RESET_WAIT_MS`. */
  requestPeerSessionReset(
    request: PeerSessionResetRequestInput,
    { wait }: { wait: boolean },
  ): Promise<PeerSessionResetCall> {
    if (!this.#workControlSupported) return Promise.reject(new Error("work_control_unavailable"));
    return new Promise((resolve, reject) => {
      this.#peerResetInflight += 1;
      const settleInflight = (): void => {
        this.#peerResetInflight -= 1;
      };
      this.#pushVersioned("peer_session_reset_request", {
          agent_id: request.agentId,
          mode: request.mode,
          work_id: request.workId,
          expected_authority_epoch: request.expectedAuthorityEpoch,
          ...(request.reason !== undefined ? { reason: request.reason } : {}),
        })
        .receive("ok", (payload: unknown) => {
          settleInflight();
          const accepted = sessionResetAcceptedFrom(payload);
          if (accepted === null) {
            this.#flushPeerSessionResetNotices();
            reject(new Error(SESSION_RESET_UNKNOWN_REASON));
            return;
          }
          const early = this.#peerResetEarly.get(accepted.requestId);
          this.#peerResetEarly.delete(accepted.requestId);
          if (wait && early !== undefined) {
            resolve(peerSessionResetCallFrom(early));
          } else if (wait) {
            const timer = setTimeout(() => {
              this.#peerResetWaiters.delete(accepted.requestId);
              resolve({ outcome: "timeout", requestId: accepted.requestId });
            }, PEER_SESSION_RESET_WAIT_MS);
            timer.unref?.();
            this.#peerResetWaiters.set(accepted.requestId, (notice) => {
              clearTimeout(timer);
              resolve(peerSessionResetCallFrom(notice));
            });
          } else {
            resolve({ outcome: "accepted", requestId: accepted.requestId });
            if (early !== undefined) this.#onPeerSessionResetResult?.(early);
          }
          this.#flushPeerSessionResetNotices();
        })
        .receive("error", (payload: unknown) => {
          settleInflight();
          this.#flushPeerSessionResetNotices();
          reject(new Error(peerSessionResetErrorReason(payload)));
        })
        .receive("timeout", () => {
          settleInflight();
          this.#flushPeerSessionResetNotices();
          reject(new Error("timeout"));
        });
    });
  }

  #routePeerSessionResetNotice(notice: PeerSessionResetNotice): void {
    const waiter = this.#peerResetWaiters.get(notice.requestId);
    if (waiter !== undefined) {
      this.#peerResetWaiters.delete(notice.requestId);
      waiter(notice);
      return;
    }
    if (this.#peerResetInflight > 0) {
      if (this.#peerResetEarly.size >= MAX_EARLY_PEER_RESET_NOTICES) {
        const oldest = this.#peerResetEarly.keys().next().value;
        if (oldest !== undefined) {
          const evicted = this.#peerResetEarly.get(oldest);
          this.#peerResetEarly.delete(oldest);
          if (evicted !== undefined) this.#onPeerSessionResetResult?.(evicted);
        }
      }
      this.#peerResetEarly.set(notice.requestId, notice);
      return;
    }
    this.#onPeerSessionResetResult?.(notice);
  }

  /** Hands held results nobody can claim any more to the adapter. Called
   *  after a reply settled; while another request is still in flight the
   *  held results may belong to it, so they stay. */
  #flushPeerSessionResetNotices(): void {
    if (this.#peerResetInflight > 0) return;
    const held = [...this.#peerResetEarly.values()];
    this.#peerResetEarly.clear();
    for (const notice of held) this.#onPeerSessionResetResult?.(notice);
  }

  conversationToolsUnavailable(): string | undefined {
    if (this.#permissionSyncClosed || !this.#socket.isConnected() ||
        this.#channel.state !== "joined") return "not_connected";
    if (!this.#conversationToolsSupported) return "conversation_tools_unsupported";
  }

  requestConversations(includeClosed: boolean): Promise<Record<string, unknown>> {
    return this.#requestConversationTool(
      "conversation_list_request", { include_closed: includeClosed },
    );
  }

  requestConversationClose(
    conversationId: string, signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) return Promise.resolve({ error: "stale_tool_call" });
    return this.#requestConversationTool(
      "conversation_close_request", { conversation_id: conversationId },
    );
  }

  #requestConversationTool(
    event: "conversation_list_request" | "conversation_close_request",
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const unavailable = this.conversationToolsUnavailable();
    if (unavailable) return Promise.resolve({ error: unavailable });
    const write = event === "conversation_close_request";
    const unknown = { error: write ? "conversation_close_unconfirmed" : "conversation_list_unavailable" };
    return new Promise((resolve) => {
      this.#pushVersioned(event, payload)
        .receive("ok", (value: unknown) => resolve(isObject(value) ? value : unknown))
        .receive("error", (value: unknown) => {
          resolve(isObject(value) && typeof value.reason === "string"
            ? { error: value.reason } : unknown);
        })
        .receive("timeout", () => resolve(unknown));
    });
  }

  #statusLinePrecheck():
    | { kind: "error"; reason: "not_connected" | "status_line_unsupported" }
    | null {
    if (
      this.#permissionSyncClosed ||
      !this.#socket.isConnected() ||
      this.#channel.state !== "joined"
    ) {
      return { kind: "error", reason: "not_connected" };
    }
    if (!this.#statusLineSupported) {
      return { kind: "error", reason: "status_line_unsupported" };
    }
    return null;
  }

  /** Sets this agent's own status line (issue 482). The server takes the agent
   *  from the channel, never from the payload. Resolves, never rejects: a
   *  server refusal, a timeout and a payload that is not a stored-size report
   *  all come back as `kind: "error"`, and nothing is queued locally for a
   *  later retry. */
  setStatusLine(text: string): Promise<StatusLineSetResult> {
    const blocked = this.#statusLinePrecheck();
    if (blocked !== null) return Promise.resolve(blocked);
    return new Promise((resolve) => {
      this.#pushVersioned("status_line_set", { text })
        .receive("ok", (payload: unknown) => {
          resolve(statusLineSetOkFrom(payload));
        })
        .receive("error", (payload: unknown) => {
          resolve(statusLineErrorFrom(payload));
        })
        .receive("timeout", () => {
          resolve({ kind: "error", reason: "timeout" });
        });
    });
  }

  /** Reads another agent's full latest status line (issue 482). The server
   *  answers `unknown_agent` for an id this agent may not read, the same for a
   *  hidden id and a nonexistent one. */
  readStatusLine(agentId: string): Promise<StatusLineReadResult> {
    const blocked = this.#statusLinePrecheck();
    if (blocked !== null) return Promise.resolve(blocked);
    return new Promise((resolve) => {
      this.#pushVersioned("status_line_get", { agent_id: agentId })
        .receive("ok", (payload: unknown) => {
          resolve(statusLineReadOkFrom(payload, agentId));
        })
        .receive("error", (payload: unknown) => {
          resolve(statusLineErrorFrom(payload));
        })
        .receive("timeout", () => {
          resolve({ kind: "error", reason: "timeout" });
        });
    });
  }

  operatorQuestionsAvailable(): boolean {
    return this.#operatorQuestions && !this.#permissionSyncClosed &&
      this.#socket.isConnected() && this.#channel.state === "joined";
  }

  operatorQuestionExchangesAvailable(): boolean {
    return this.#operatorQuestionExchanges && this.operatorQuestionsAvailable();
  }

  requestOperatorQuestion(
    action: OperatorQuestionAction, payload: Record<string, unknown> = {},
  ): Promise<OperatorQuestionReply> {
    // An older server would refuse the order, or could not deliver one.
    const ordered = action === "ask" && isObject(payload.question_content) &&
      payload.question_content.order !== undefined;
    if (action === "revise" || ordered ? !this.operatorQuestionExchangesAvailable()
      : !this.operatorQuestionsAvailable()) {
      return Promise.resolve({ ok: false, reason: "questions_unavailable" });
    }
    const uncertain: OperatorQuestionReply = {
      ok: false,
      reason: action === "read" ? "questions_unavailable" : "question_change_unconfirmed",
    };
    return this.#requestOnJoin<OperatorQuestionReply>(
      `operator_question_${action}`, payload, () => this.operatorQuestionsAvailable(), uncertain,
      (reason, value) => ({
        ok: false, reason,
        ...(Array.isArray(value.fields) && value.fields.every(f => typeof f === "string")
          ? { fields: value.fields } : {}),
        ...(reason === "question_final" && (action === "withdraw" || action === "revise")
          ? { question: value.question } : {}),
      }),
      action === "claim" ? 60_000 : undefined,
    );
  }

  /** Sends once and accepts only a well-formed reply on the same join. Any
   *  other outcome is `uncertain`; nothing is sent again. */
  #requestOnJoin<T>(
    event: VersionedWrapperEvent, payload: Record<string, unknown>,
    available: () => boolean, uncertain: T,
    refused: (reason: string, value: Record<string, unknown>) => T, timeout?: number,
  ): Promise<T | { ok: true; value: Record<string, unknown> }> {
    const join = this.#replyBasisGeneration;
    const current = () => join === this.#replyBasisGeneration && available();
    return new Promise(settle => {
      const push = this.#pushVersioned(event, payload, timeout);
      this.#joinRequests.add(push);
      const resolve = (reply: T | { ok: true; value: Record<string, unknown> }) => {
        this.#joinRequests.delete(push);
        settle(reply);
      };
      push
        .receive("ok", (value: unknown) => {
          if (!current() || !isObject(value) || value.version !== "0") return resolve(uncertain);
          resolve({ ok: true, value });
        })
        .receive("error", (value: unknown) => {
          if (!current() || !isObject(value) || value.version !== "0" ||
              typeof value.reason !== "string" || !/^[a-z_]{1,64}$/.test(value.reason)) return resolve(uncertain);
          resolve(refused(value.reason, value));
        })
        .receive("timeout", () => resolve(uncertain));
    });
  }

  stateSheetAvailable(): boolean {
    return this.#stateSheet && !this.#permissionSyncClosed &&
      this.#socket.isConnected() && this.#channel.state === "joined";
  }

  panelsAvailable(): boolean {
    return this.#panels && this.stateSheetAvailable();
  }

  sheetMatterAvailable(): boolean {
    return this.#sheetMatter && this.stateSheetAvailable();
  }

  assignmentsAvailable(): boolean {
    return this.#assignments && this.panelsAvailable();
  }

  #dropSheetQueue(): void {
    this.#sheetActive = false;
    // Generation has advanced. Resolve every waiter as unsent.
    for (const run of this.#sheetWaiting.splice(0)) run();
  }

  /** Serialize all three operations on one join. The transport timeout
   *  starts only when the request reaches the front. */
  requestStateSheet(
    event: "sheet_target" | "report_state" | "put_panel",
    payload: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<StateSheetReply> {
    const join = this.#replyBasisGeneration;
    const panel = event === "put_panel" || Object.hasOwn(payload, "include_panel");
    const available = () => panel ? this.panelsAvailable() : this.stateSheetAvailable();
    const unavailable: StateSheetReply = { ok: false, reason: "sheet_unavailable" };
    const unsent: StateSheetReply = event === "sheet_target"
      ? unavailable : { ok: false, reason: "sheet_not_saved" };
    const catalogMissing = () => {
      const content = payload.panel_content;
      return event === "put_panel" && isObject(content) && Array.isArray(content.blocks) &&
        content.blocks.some(b => isObject(b) && Object.hasOwn(b, "stages") && Object.hasOwn(b, "rows")) &&
        !this.assignmentsAvailable();
    };
    const noCatalog: StateSheetReply = { ok: false, reason: "panel_unavailable" };
    if (catalogMissing()) return Promise.resolve(noCatalog);
    if (!available()) return Promise.resolve(unavailable);
    if (Object.hasOwn(payload, "include_matter") && !this.sheetMatterAvailable()) {
      return Promise.resolve({ ok: false, reason: "matter_unavailable" });
    }
    if (this.#sheetWaiting.length >= 4) {
      return Promise.resolve({ ok: false, reason: "sheet_busy" });
    }
    return new Promise(resolve => {
      const next = () => {
        if (join !== this.#replyBasisGeneration) return;
        this.#sheetActive = false;
        this.#sheetWaiting.shift()?.();
      };
      const run = () => {
        if (join !== this.#replyBasisGeneration || !available() || signal?.aborted) {
          resolve(unsent);
          next();
          return;
        }
        // Recheck the actual payload at the front, before the push.
        if (catalogMissing()) {
          resolve(noCatalog);
          next();
          return;
        }
        this.#sheetActive = true;
        const lost: StateSheetReply = event === "sheet_target"
          ? unavailable : { ok: false, reason: "sheet_change_unconfirmed" };
        this.#requestOnJoin<StateSheetReply>(
          event, payload, available, lost,
          (reason, value) => {
            const details: Record<string, string | number> = {};
            for (const key of ["field", "unit", "target", "expected"]) {
              const text = value[key];
              if (typeof text === "string") details[key] = text;
            }
            for (const key of ["actual", "limit", "revision", "panel_revision"]) {
              const number = value[key];
              if (Number.isSafeInteger(number)) details[key] = number as number;
            }
            return { ok: false, reason, ...details };
          },
        ).then(reply => {
          next();
          resolve(reply);
        }, () => {
          next();
          resolve(lost);
        });
      };
      if (this.#sheetActive) this.#sheetWaiting.push(run);
      else run();
    });
  }

  raiseActionNeeded(reason: string): Promise<ActionMarkerResult> {
    return this.#sendActionMarker("action_marker_raise", { reason });
  }

  withdrawActionNeeded(id: string): Promise<ActionMarkerResult> {
    return this.#sendActionMarker("action_marker_withdraw", { id });
  }

  #sendActionMarker(
    event: "action_marker_raise" | "action_marker_withdraw",
    payload: Record<string, string>,
  ): Promise<ActionMarkerResult> {
    if (this.#permissionSyncClosed || !this.#socket.isConnected() ||
        this.#channel.state !== "joined") {
      return Promise.resolve({ kind: "error", reason: "not_connected" });
    }
    if (!this.#actionMarkerSupported) {
      return Promise.resolve({ kind: "error", reason: "action_marker_unsupported" });
    }
    return new Promise((resolve) => {
      this.#pushVersioned(event, payload)
        .receive("ok", (value: unknown) => {
          const markers = isObject(value) ? actionMarkerRows(value.markers) : null;
          if (isObject(value) && typeof value.id === "string" && markers !== null &&
              (event === "action_marker_withdraw" ||
                typeof value.updated_at === "string")) {
            resolve({
              kind: "ok",
              id: value.id,
              ...(typeof value.updated_at === "string"
                ? { updated_at: value.updated_at }
                : {}),
              markers,
            });
          } else {
            resolve({ kind: "error", reason: "invalid_action_marker_reply" });
          }
        })
        .receive("error", (value: unknown) => {
          const reason = isObject(value) && typeof value.reason === "string"
            ? value.reason : "unknown_error";
          const markers = isObject(value) ? actionMarkerRows(value.markers) : null;
          resolve({ kind: "error", reason, ...(markers ? { markers } : {}) });
        })
        .receive("timeout", () => resolve({ kind: "error", reason: "timeout" }));
    });
  }

  /** Records a terminal self-disconnect intent and waits for the server ack. */
  reportDisconnectIntent(
    reason: "stop" | "quota_exhausted" | "crash",
  ): Promise<boolean> {
    return new Promise((resolve) => {
      this.#pushVersioned("disconnect_intent", { reason })
        .receive("ok", () => resolve(true))
        .receive("error", () => resolve(false))
        .receive("timeout", () => resolve(false));
    });
  }

  /** Leaves the channel and closes the socket. */
  close(): void {
    this.#connectionLog.end();
    this.#permissionSyncClosed = true;
    this.#permissionSyncAccepting = false;
    clearTimeout(this.#permissionSyncTimer);
    this.#rejectPermissionSync?.(new Error("permission_sync_closed"));
    this.#deferredDisconnectedErrorResult = null;
    this.#deliveryPolicy?.disconnect();
    this.#policyJoinRef = null;
    this.#failReplyBasis(true, true);
    this.#deliveryRecovery.dispose();
    this.#pendingDeliveryStages.clear();
    this.#lastDeliveryStageIdentity = null;
    // Phoenix leave doesn't settle outstanding pushes. Use the same
    // trigger as Push.startTimeout to release both the timer and ref.
    for (const push of this.#joinRequests) {
      (push as Push & { trigger(status: string, body: object): void })
        .trigger("timeout", {});
    }
    this.#channel.leave();
    this.#socket.disconnect();
  }
}
