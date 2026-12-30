import type { ActionMarker, EngineCatalogEntry } from "@kaoiro/protocol";
import { hasValidBuildBranch, isLandingBuildVersion, isValidBuildVersion } from "./buildIdentityDomain";
import { clientBuildIdentity } from "./buildIdentity";
import { agentDisplayName, own } from "./personaName";
// kaoiro public-protocol client — plain TS, no Svelte dependency
// (ADR-0007). Speaks Phoenix Channels (vsn=2.0.0 via the official client,
// ADR-0009) and consumes the same API as any external client: join
// "agents:lobby", receive agents/tasks/deliveries snapshot pushes, then
// "envelope" broadcasts.
// Reconnect/heartbeat belong to the phoenix client; every successful
// (re)join yields a fresh snapshot (protocol.md re-sync rule).

import { Socket } from "phoenix";
import type { Channel } from "phoenix";
import type {
  RememberOffer,
  SessionLifecycleEventKind,
  SessionLifecycleEventList,
  SessionLifecycleEventView,
  SessionResetAttributionView,
} from "@kaoiro/protocol";
export type {
  SessionLifecycleEventList,
  SessionLifecycleEventView,
  SessionResetAttributionView,
} from "@kaoiro/protocol";

import { DeliveryPolicyError, parseDeliveryPolicy, parseLaunchDeliveryPolicy, policyObject, policyRevision,
  type DeliveryPolicy, type DeliveryPolicyView, type DeliveryPolicyAccepted, type LaunchDeliveryPolicy } from "./deliveryPolicy";

import { randomUUID } from "./uuid";
import {
  parseActionMarkerChange, parseActionMarkerSnapshot, type ActionRequest,
} from "./actionMarkers";
import { msg } from "./i18n/index.svelte";
import {
  parseRoomChange,
  parseRoomPreview,
  parseRoomReply,
  parseRoomsSnapshot,
  type Room,
  type RoomChangeResult,
  type RoomPreview,
  type RoomsSnapshot,
} from "./rooms";
import { parseOpenConversations, type OpenConversations } from "./openConversations";
import {
  parseMattersSnapshot, parsePanelChange, parseSheetChange,
  parseSheetSnapshot, type PanelChange, type SheetChange, type SheetFailure,
  type SheetMatter, type SheetSnapshot,
} from "./stateSheet";
import {
  parseStatusLine,
  parseStatusLineHistory,
  parseStatusLineSettings,
  parseStatusLineSnapshot,
  type StatusLineHistoryEntry,
  type StatusLineRow,
  type StatusLineSettings,
} from "./statusLine";

/** Envelope v0 frame (docs/specs/protocol.md). */
export interface Persona {
  id: string;
  name: string;
  sprite_set: string;
}

export interface Envelope {
  version: string;
  agent_id: string;
  /** SDK conversation session id (protocol.md / ADR-0014); absent until the
   * wrapper reports one. Used to group/clear the transcript by session. */
  session_id?: string;
  persona?: Persona;
  /** Mutable instance-scoped display name (ADR-0050 D1, issue #209
   *  D19/D23). `persona.name` above is the pack's canonical name and
   *  never changes for the session; THIS is what a rename mutates and
   *  what the UI shows — see `AgentDetail.svelte` / `AgentCard.svelte`.
   *  Optional for the same reason `persona` itself is: an envelope built
   *  before this field existed (older wrapper build) simply omits it. */
  display_name?: string;
  ts: string;
  /** Wrapper-issued monotonic sequence (ADR-0011); absent on
   * server-derived envelopes such as disconnected. */
  seq?: number;
  type: string;
  state: string;
  payload?: Record<string, unknown>;
  ext?: Record<string, unknown>;
}

export interface DisconnectInfo {
  origin: "operator" | "runner" | "agent_self" | "unplanned";
  reason: "stop" | "quota_exhausted" | "crash" | "socket_lost";
}

export const SESSION_LIFECYCLE_KINDS = [
  "compacting", "compact_boundary", "compact_failed", "resume_reserved",
  "resume_fired", "threshold_notice", "conversation_reset", "permission_requested",
  "permission_applied", "permission_failed", "disconnected", "reconnecting",
  "reconnected", "session_reset_started", "session_reset_completed",
] as const satisfies readonly SessionLifecycleEventKind[];

function lifecycleObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lifecycleText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function parseDisconnectDetails(value: unknown): DisconnectInfo | null {
  if (!lifecycleObject(value)) return null;
  const { origin, reason } = value;
  const valid =
    (origin === "operator" && reason === "stop") ||
    (origin === "runner" && reason === "stop") ||
    (origin === "agent_self" &&
      (reason === "stop" || reason === "quota_exhausted" || reason === "crash")) ||
    (origin === "unplanned" && reason === "socket_lost");
  return valid ? { origin, reason } as DisconnectInfo : null;
}

function lifecycleReset(value: unknown): SessionResetAttributionView | null | "malformed" {
  if (value === null || value === undefined) return null;
  if (!lifecycleObject(value)) return "malformed";
  if (value.origin === "operator" || value.origin === "agent_self") {
    return { origin: value.origin };
  }
  if (value.origin !== "director") return "malformed";
  const requester = value.requested_by;
  if (!lifecycleObject(requester) || requester.kind !== "agent" ||
      !lifecycleText(requester.id) || !lifecycleText(value.work_id)) return "malformed";
  if (value.work_title !== undefined && value.work_title !== null &&
      !lifecycleText(value.work_title)) return "malformed";
  return {
    origin: "director",
    requested_by: { kind: "agent", id: requester.id },
    work_id: value.work_id,
    ...(value.work_title === undefined || value.work_title === null
      ? {} : { work_title: value.work_title }),
  };
}

function lifecycleRow(value: unknown): SessionLifecycleEventView {
  if (!lifecycleObject(value)) return { status: "malformed", rawKind: null, rawAt: null };
  const rawKind = lifecycleText(value.kind) ? value.kind : null;
  const rawAt = lifecycleText(value.at) ? value.at : null;
  const malformed = { status: "malformed", rawKind, rawAt } as const;
  if (rawKind === null || rawAt === null ||
      !SESSION_LIFECYCLE_KINDS.includes(rawKind as SessionLifecycleEventKind)) return malformed;
  if (value.trigger !== undefined && value.trigger !== null && !lifecycleText(value.trigger)) {
    return malformed;
  }
  const resetAttribution = rawKind === "session_reset_started" ? lifecycleReset(value.details) : null;
  const disconnect = rawKind === "disconnected" && value.details !== undefined && value.details !== null
    ? parseDisconnectDetails(value.details) : null;
  if (resetAttribution === "malformed") return malformed;
  if (rawKind === "disconnected" && value.details !== undefined && value.details !== null &&
      disconnect === null) return malformed;
  return {
    status: "ok",
    kind: rawKind as SessionLifecycleEventKind,
    at: rawAt,
    trigger: value.trigger as string | null | undefined ?? null,
    resetAttribution,
    disconnect,
  };
}

export function parseSessionLifecycleReply(raw: unknown): SessionLifecycleEventList {
  if (!lifecycleObject(raw)) throw new Error("invalid_reply");
  if (!Array.isArray(raw.events)) throw new Error("invalid_reply");
  if (raw.events_incomplete !== undefined && typeof raw.events_incomplete !== "boolean") {
    throw new Error("invalid_reply");
  }
  return { events: raw.events.map(lifecycleRow), incomplete: raw.events_incomplete === true };
}

export function disconnectFrom(envelope: Envelope): DisconnectInfo | null {
  const value = envelope.ext?.disconnect;
  if (typeof value !== "object" || value === null) return null;
  const { origin, reason } = value as Record<string, unknown>;
  const valid =
    (origin === "operator" && reason === "stop") ||
    (origin === "runner" && reason === "stop") ||
    (origin === "agent_self" &&
      (reason === "stop" || reason === "quota_exhausted" || reason === "crash")) ||
    (origin === "unplanned" && reason === "socket_lost");
  return valid ? { origin, reason } as DisconnectInfo : null;
}

export function disconnectLabel(disconnect: DisconnectInfo): string {
  const text = msg().protocol;
  if (disconnect.origin === "operator") return text.disconnectOperator;
  if (disconnect.origin === "runner") return text.disconnectRunner;
  if (disconnect.reason === "quota_exhausted") return text.disconnectQuotaExhausted;
  if (disconnect.reason === "crash") return text.disconnectCrash;
  if (disconnect.origin === "agent_self") return text.disconnectAgentSelf;
  return text.disconnectUnplanned;
}

/** Shape of a pending tool-permission request — carried on
 *  state_change.ext.pending_permission (ADR-0022, #59) as the
 *  authoritative source, and on the legacy permission_request envelope's
 *  payload as initial notification. `ts` is present on ext, optional on
 *  the legacy payload — the dashboard does not depend on it. */
export interface PermissionRequestPayload {
  remember?: RememberOffer;
  request_id: string;
  tool_name: string;
  input?: Record<string, unknown>;
  truncated?: boolean;
  ts?: string;
}

// Either describe the entire grant or keep the ordinary one-shot dialog.
function displayableOffer(raw: unknown): raw is RememberOffer {
  if (!lifecycleObject(raw) || raw.scope !== "session" ||
      Object.keys(raw).some(k => !["id", "scope", "allows"].includes(k)) ||
      typeof raw.id !== "string" ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(raw.id) ||
      !Array.isArray(raw.allows) || raw.allows.length < 1 ||
      raw.allows.length > 5 ||
      new TextEncoder().encode(JSON.stringify(raw)).length > 2048) return false;
  return raw.allows.every(item => {
    if (!lifecycleObject(item) ||
        Object.keys(item).some(k => !["tool", "match", "value"].includes(k))) {
      return false;
    }
    const { tool, match, value } = item;
    if (tool === "WebSearch") return match === "any" && !("value" in item);
    if (typeof value !== "string" || !value.trim() || [...value].length > 500 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return false;
    if (tool === "Bash") {
      return (match === "exact" || match === "prefix") && !value.includes("*");
    }
    if (tool === "Read") {
      return match === "directory" && value.startsWith("/") && value !== "/" &&
        !/[\\*?{}[\]]/.test(value);
    }
    return tool === "WebFetch" && match === "domain" && /^[A-Za-z0-9.-]+$/.test(value);
  });
}

/**
 * Reads ext.pending_permission off any envelope (ADR-0022 authoritative
 * source). Returns null when no pending decision is in flight or the
 * record is malformed. Carried on every state_change while
 * waiting_permission so the dialog survives intermediate state_change
 * envelopes that previously erased it (issue #59).
 */
export function pendingPermissionFrom(
  envelope: Envelope,
): PermissionRequestPayload | null {
  const ext = envelope.ext;
  if (typeof ext !== "object" || ext === null) return null;
  const pending = (ext as Record<string, unknown>).pending_permission;
  if (typeof pending !== "object" || pending === null) return null;
  const record = pending as Record<string, unknown>;
  if (
    typeof record.request_id !== "string" ||
    typeof record.tool_name !== "string"
  ) {
    return null;
  }
  const request = record as unknown as PermissionRequestPayload;
  if ("remember" in record &&
      (request.truncated || !displayableOffer(record.remember))) {
    const { remember: _, ...once } = request;
    return once;
  }
  return request;
}

/** One option of an AskUserQuestion question (ADR-0027). */
export interface QuestionOption {
  label: string;
  description: string;
  preview?: string;
}

/** One AskUserQuestion question (SDK AskUserQuestionInput, ADR-0027). */
export interface Question {
  question: string;
  header: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

/** ext.pending_question shape (ADR-0027): the authoritative pending-question
 *  record carried on every state_change while waiting_question, twin of
 *  {@link PermissionRequestPayload}. */
export interface PendingQuestionPayload {
  request_id: string;
  questions: Question[];
  ts?: string;
}

/**
 * Reads ext.pending_question off any envelope (ADR-0027 authoritative
 * source). Returns null when no pending question is in flight or the record
 * is malformed. Twin of {@link pendingPermissionFrom}.
 */
export function pendingQuestionFrom(
  envelope: Envelope,
): PendingQuestionPayload | null {
  const ext = envelope.ext;
  if (typeof ext !== "object" || ext === null) return null;
  const pending = (ext as Record<string, unknown>).pending_question;
  if (typeof pending !== "object" || pending === null) return null;
  const record = pending as Record<string, unknown>;
  if (
    typeof record.request_id !== "string" ||
    !Array.isArray(record.questions)
  ) {
    return null;
  }
  return record as unknown as PendingQuestionPayload;
}

/** The engine-neutral two-axis permission posture (ADR-0033 F1), from
 *  agent-level ext.permission. Successor of ext.permission_mode.
 *  `enforcement` (ADR-0057 F4/F4c) is optional — a wrapper predating it
 *  omits the field. */
export interface PermissionAxes {
  sandbox: string;
  approval: string;
  enforcement?: "os" | "mode" | "advisory";
}

function permissionAxesOf(value: unknown): PermissionAxes | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as PermissionAxes;
  if (typeof p.sandbox !== "string" || typeof p.approval !== "string") {
    return null;
  }
  return {
    sandbox: p.sandbox,
    approval: p.approval,
    ...(p.enforcement === "os" ||
    p.enforcement === "mode" ||
    p.enforcement === "advisory"
      ? { enforcement: p.enforcement }
      : {}),
  };
}

/** Reads ext.permission off an envelope, or null when absent/malformed. */
export function permissionFrom(envelope: Envelope): PermissionAxes | null {
  return permissionAxesOf(envelope.ext?.permission);
}

/** The raw operator selection for the next execution (issue #305).
 *  `network_access` is the configured toggle, NOT the sandbox-aware
 *  effective value — that one rides ext.effective.network_access.
 *  `approval` is present only for an engine that carries approval as a
 *  MUTABLE axis (Antigravity, ADR-0057 F4c / issue #359); Codex fixes it
 *  to `never` in `constraints.approval` and omits it here. Additive: an
 *  older wrapper omits it and the sandbox/network flow is unaffected. */
export interface PermissionConfiguration {
  sandbox: string;
  network_access: boolean;
  approval?: string;
}

/** Adapter constraints that hold without a current observation (issue
 *  #305). They carry the host-fixed approval label and the enforcement
 *  mechanism while sandbox/network are still unobserved, so the badge does
 *  not have to invent an observation to stay renderable. */
export interface PermissionConstraints {
  approval: string;
  enforcement: "os" | "mode" | "advisory";
}

export type PermissionControlStatus =
  | "pending"
  | "applying"
  | "applied"
  | "failed"
  | "unknown";

/** ext.permission_control — the latest permission request and its progress
 *  (issue #305). Current observed values still come from ext.permission /
 *  ext.effective. A validated last_effective copy is retained only for the
 *  historical row; it never derives current axes, picker state, or network. */
export interface PermissionControl {
  revision: number;
  requested: PermissionConfiguration;
  constraints: PermissionConstraints;
  status: PermissionControlStatus;
  reason?: string;
  rolled_back_to?: PermissionConfiguration;
  last_effective?: {
    revision: number;
    permission: PermissionAxes;
    network_access: boolean;
  };
}

const PERMISSION_CONTROL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "applying",
  "applied",
  "failed",
  "unknown",
]);

/** ext.permission_gate (issue #612; `PermissionGateExt` in @kaoiro/protocol).
 *  Operator-only and optional: present while an agent's dispatch is blocked by
 *  a permission gate. Only the fields this client renders are kept. */
export type PermissionGateReason =
  | "awaiting_server_next"
  | "observation_unavailable";

export type PermissionGateStep =
  | "inspect"
  | "spawn"
  | "initialize"
  | "load"
  | "readiness"
  | "loading_exit"
  | "deadline"
  | "next_over_ceiling";

export interface PermissionGate {
  reason: PermissionGateReason;
  revision: number;
  step?: PermissionGateStep;
  since: string;
}

const PERMISSION_GATE_REASONS: ReadonlySet<string> = new Set([
  "awaiting_server_next",
  "observation_unavailable",
]);

const PERMISSION_GATE_STEPS: ReadonlySet<string> = new Set([
  "inspect",
  "spawn",
  "initialize",
  "load",
  "readiness",
  "loading_exit",
  "deadline",
  "next_over_ceiling",
]);

/** A malformed gate reads as absent, the same convention as
 *  `permissionControlFrom`: a field this client cannot read is not rendered. */
export function permissionGateFrom(envelope: Envelope): PermissionGate | null {
  const raw = envelope.ext?.permission_gate;
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.status !== "blocked") return null;
  if (typeof r.reason !== "string" || !PERMISSION_GATE_REASONS.has(r.reason)) {
    return null;
  }
  const revision = revisionOf(r.revision);
  if (revision === null) return null;
  if (typeof r.since !== "string") return null;
  if (
    r.step !== undefined &&
    (typeof r.step !== "string" || !PERMISSION_GATE_STEPS.has(r.step))
  ) {
    return null;
  }
  return {
    reason: r.reason as PermissionGateReason,
    revision,
    since: r.since,
    ...(r.step === undefined ? {} : { step: r.step as PermissionGateStep }),
  };
}

/** The closed value domains `PermissionAxesExt` declares (`@kaoiro/protocol`
 *  index.ts). Every enum-typed field an evidence record carries is checked
 *  against these — the class of defect here was a parser that validated
 *  SHAPE everywhere and DOMAIN nowhere, so "not-a-policy" rode into a
 *  rendered "applied". Kept separate from the display path on purpose: an
 *  engine value the badge shows is not evidence, and tightening
 *  {@link permissionFrom} would change what an existing session renders. */
/** Sandbox values an operator may select, in the server's permissive order.
 *  The dashboard uses the same order to mirror the launch-ceiling clamp. */
export const SELECTABLE_SANDBOX_VALUES = [
  "read-only",
  "workspace-write",
  "danger-full-access",
] as const;

const PERMISSION_SANDBOX_VALUES: ReadonlySet<string> = new Set(
  SELECTABLE_SANDBOX_VALUES,
);

const PERMISSION_APPROVAL_VALUES: ReadonlySet<string> = new Set([
  "untrusted",
  "on-request",
  "local",
  "on-failure",
  "never",
]);

/** The approval values an operator may SELECT for a switch, in permissive
 *  order (issue #359). Narrower than {@link PERMISSION_APPROVAL_VALUES}:
 *  "on-failure" is a display-only observed value, never a selectable request
 *  target, and the server's set_permission enum (agents_channel.ex
 *  @approval_values) excludes it. A `requested` config carrying it is
 *  malformed. The order MUST match the server's @approval_values so the
 *  ceiling clamp the UI applies and the one the server enforces agree. */
export const SELECTABLE_APPROVAL_VALUES = [
  "untrusted",
  "on-request",
  "local",
  "never",
] as const;

const SELECTABLE_APPROVAL_SET: ReadonlySet<string> = new Set(
  SELECTABLE_APPROVAL_VALUES,
);

const PERMISSION_ENFORCEMENT_VALUES: ReadonlySet<string> = new Set([
  "os",
  "mode",
  "advisory",
]);

/** Strict counterpart of {@link permissionFrom} for the evidence boundary:
 *  every axis must be in its declared domain, and an `enforcement` that is
 *  present but unknown is a rejection rather than a silently dropped
 *  field. */
function permissionPolicyOf(value: unknown): PermissionAxes | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as Record<string, unknown>;
  if (typeof p.sandbox !== "string") return null;
  if (!PERMISSION_SANDBOX_VALUES.has(p.sandbox)) return null;
  if (typeof p.approval !== "string") return null;
  if (!PERMISSION_APPROVAL_VALUES.has(p.approval)) return null;
  if (p.enforcement !== undefined) {
    if (typeof p.enforcement !== "string") return null;
    if (!PERMISSION_ENFORCEMENT_VALUES.has(p.enforcement)) return null;
  }
  return {
    sandbox: p.sandbox,
    approval: p.approval,
    ...(p.enforcement === undefined
      ? {}
      : {
          enforcement: p.enforcement as NonNullable<
            PermissionAxes["enforcement"]
          >,
        }),
  };
}

type FieldRule = "required" | "optional" | "forbidden";

/** Whether the evidence a status carries describes THIS request. `bound`
 *  states are the ones whose label is itself a claim about this revision's
 *  execution ("適用中" / "適用済み" / "未確認"), so their submission and
 *  observation must match the record's own selection. `free` states may
 *  legitimately carry a predecessor's: a pending successor B while A still
 *  runs, and a failed B reporting the rollback to A with A's observation. */
type EvidenceBinding = "bound" | "free";

/** Per-status field requirements, transcribed from the
 *  `PermissionControlExt` union in `@kaoiro/protocol` (index.ts). A `never`
 *  in an arm is "forbidden" here: the producer must not send the field, so
 *  receiving it means the record does not describe the state it claims. */
const PERMISSION_CONTROL_FIELDS: Record<
  PermissionControlStatus,
  Record<"submitted" | "effective" | "reason" | "rolled_back_to", FieldRule> & {
    evidence: EvidenceBinding;
  }
> = {
  pending: {
    submitted: "optional",
    effective: "optional",
    reason: "forbidden",
    rolled_back_to: "forbidden",
    evidence: "free",
  },
  applying: {
    submitted: "required",
    effective: "forbidden",
    reason: "forbidden",
    rolled_back_to: "forbidden",
    evidence: "bound",
  },
  applied: {
    submitted: "required",
    effective: "required",
    reason: "forbidden",
    rolled_back_to: "forbidden",
    evidence: "bound",
  },
  failed: {
    submitted: "optional",
    effective: "optional",
    reason: "required",
    rolled_back_to: "optional",
    evidence: "free",
  },
  unknown: {
    submitted: "required",
    effective: "forbidden",
    reason: "required",
    rolled_back_to: "forbidden",
    evidence: "bound",
  },
};

/** Only an OMITTED key is absent. An explicit null is a value of the wrong
 *  type, not a spelling of "no value" — no clause in the contract equates
 *  the two, and the producers do not need it: the wrapper builds every
 *  optional field with a conditional spread and the server omits rather
 *  than nulls. */
function present(value: unknown): boolean {
  return value !== undefined;
}

function presenceAllowed(rule: FieldRule, isPresent: boolean): boolean {
  return rule === "optional" || (rule === "required") === isPresent;
}

function permissionConfigurationOf(
  value: unknown,
): PermissionConfiguration | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  if (typeof r.sandbox !== "string") return null;
  if (!PERMISSION_SANDBOX_VALUES.has(r.sandbox)) return null;
  if (typeof r.network_access !== "boolean") return null;
  const config: PermissionConfiguration = {
    sandbox: r.sandbox,
    network_access: r.network_access,
  };
  // `approval` rides only for a mutable-approval engine (issue #359). An
  // out-of-domain value is malformed, not a dropped extra field: the
  // selectable domain excludes the display-only "on-failure".
  const rawApproval = r.approval;
  if (rawApproval !== undefined) {
    if (typeof rawApproval !== "string") return null;
    if (!SELECTABLE_APPROVAL_SET.has(rawApproval)) return null;
    config.approval = rawApproval;
  }
  return config;
}

function sameConfiguration(
  a: PermissionConfiguration,
  b: PermissionConfiguration,
): boolean {
  return (
    a.sandbox === b.sandbox &&
    a.network_access === b.network_access &&
    // issue #359: approval is a mutable axis on Antigravity, so evidence whose
    // approval disagrees with this record's selection describes a different
    // request. Strict equality mirrors the wrapper's samePermissionSelection
    // (wrapper/core transport.ts): both undefined (Codex / legacy) is equal; a
    // present mismatch (requested local, evidence never) is not.
    a.approval === b.approval
  );
}

/** A control revision. Revision zero is the wrapper's launch baseline, so
 *  the domain is the NON-NEGATIVE safe integers — a negative value is
 *  malformed, not an old request. */
function revisionOf(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : null;
}

/** An ack revision. Zero is excluded on top of {@link revisionOf}: it is
 *  "reserved for the wrapper's initial raw launch baseline; it is not an
 *  operator command" (protocol.md), and an ack answers exactly one — an
 *  operator patch the server saved. */
function ackRevisionOf(value: unknown): number | null {
  const revision = revisionOf(value);
  return revision === null || revision === 0 ? null : revision;
}

/** `PermissionSubmission` = `{revision, requested, execution_id}`. Parsed
 *  to CHECK the evidence behind a rendered status, never kept: observed
 *  values are read from ext.permission / ext.effective so a second copy
 *  cannot drift from the badge. */
interface PermissionSubmission {
  revision: number;
  requested: PermissionConfiguration;
  execution_id: string;
}

interface ValidatedPermissionObservation extends PermissionSubmission {
  permission: PermissionAxes;
  network_access: boolean;
}

function permissionSubmissionOf(value: unknown): PermissionSubmission | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  const revision = revisionOf(r.revision);
  if (revision === null) return null;
  const requested = permissionConfigurationOf(r.requested);
  if (requested === null) return null;
  if (typeof r.execution_id !== "string" || r.execution_id === "") return null;
  return { revision, requested, execution_id: r.execution_id };
}

/** `PermissionObservation` extends a submission with the engine identities
 *  `{session_id, turn_id, permission, network_access}`. Without them the
 *  record is a second copy of the submission, so an "observed" claim built
 *  on it would have no observation behind it. `turn_id` is optional: an
 *  advisory engine with no per-turn identity (Antigravity) omits it (issue
 *  #359 M1); when present it must be a non-empty string. */
function permissionObservationOf(
  value: unknown,
): ValidatedPermissionObservation | null {
  const submission = permissionSubmissionOf(value);
  if (submission === null) return null;
  const r = value as Record<string, unknown>;
  if (typeof r.session_id !== "string" || r.session_id === "") return null;
  if (r.turn_id !== undefined && (typeof r.turn_id !== "string" || r.turn_id === "")) {
    return null;
  }
  if (typeof r.network_access !== "boolean") return null;
  const permission = permissionPolicyOf(r.permission);
  if (permission === null) return null;
  return { ...submission, permission, network_access: r.network_access };
}

/** Reads ext.permission_control off an envelope, or null when absent or
 *  malformed. Fail-closed like {@link sessionCapabilitiesFrom}: a partial
 *  record is dropped whole rather than rendered with holes, since every
 *  field here drives a permission badge. `constraints` is required by the
 *  contract in every state, so its absence is malformed rather than
 *  "constraints unknown".
 *
 *  The status is not free-standing: `PermissionControlExt` is a
 *  discriminated union, and each arm names which of `submitted`,
 *  `effective`, `reason` and `rolled_back_to` it requires and which it
 *  forbids (`@kaoiro/protocol` index.ts). {@link PERMISSION_CONTROL_FIELDS}
 *  is that table; a record that does not satisfy its own arm is malformed
 *  whether the field is missing or is one the arm marks `never`.
 *
 *  `last_effective` is independent history: an invalid copy is omitted
 *  without discarding the current control. It is never bound to this
 *  control's revision or requested pair.
 *
 *  On top of the table, `applied` binds its evidence: submitted and
 *  effective must agree with each other AND with this record on revision,
 *  requested pair and execution_id. Other states do not, deliberately —
 *  a pending B may legitimately carry the submission and observation of
 *  its predecessor A. */
export function permissionControlFrom(
  envelope: Envelope,
): PermissionControl | null {
  const raw = envelope.ext?.permission_control;
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const revision = revisionOf(r.revision);
  if (revision === null) return null;
  if (typeof r.status !== "string") return null;
  if (!PERMISSION_CONTROL_STATUSES.has(r.status)) return null;
  const status = r.status as PermissionControlStatus;
  const requested = permissionConfigurationOf(r.requested);
  if (requested === null) return null;
  const constraints = r.constraints;
  if (typeof constraints !== "object" || constraints === null) return null;
  const c = constraints as Record<string, unknown>;
  if (typeof c.approval !== "string") return null;
  if (!PERMISSION_APPROVAL_VALUES.has(c.approval)) return null;
  if (typeof c.enforcement !== "string") return null;
  if (!PERMISSION_ENFORCEMENT_VALUES.has(c.enforcement)) return null;
  const rules = PERMISSION_CONTROL_FIELDS[status];
  if (!presenceAllowed(rules.submitted, present(r.submitted))) return null;
  if (!presenceAllowed(rules.effective, present(r.effective))) return null;
  if (!presenceAllowed(rules.reason, present(r.reason))) return null;
  if (!presenceAllowed(rules.rolled_back_to, present(r.rolled_back_to))) {
    return null;
  }
  const submitted = present(r.submitted)
    ? permissionSubmissionOf(r.submitted)
    : null;
  if (present(r.submitted) && submitted === null) return null;
  const effective = present(r.effective)
    ? permissionObservationOf(r.effective)
    : null;
  if (present(r.effective) && effective === null) return null;
  const lastEffective = present(r.last_effective)
    ? permissionObservationOf(r.last_effective)
    : null;
  if (present(r.reason) && (typeof r.reason !== "string" || r.reason === "")) {
    return null;
  }
  const rolledBackTo = present(r.rolled_back_to)
    ? permissionConfigurationOf(r.rolled_back_to)
    : null;
  if (present(r.rolled_back_to) && rolledBackTo === null) return null;
  if (rules.evidence === "bound") {
    for (const record of [submitted, effective]) {
      if (record === null) continue;
      if (record.revision !== revision) return null;
      if (!sameConfiguration(record.requested, requested)) return null;
    }
    // Submission and observation describe ONE execution, so a pair that
    // disagrees on the correlation id is two records, not one state.
    if (
      submitted !== null &&
      effective !== null &&
      submitted.execution_id !== effective.execution_id
    ) {
      return null;
    }
  }
  return {
    revision,
    requested,
    constraints: {
      approval: c.approval,
      enforcement: c.enforcement as PermissionConstraints["enforcement"],
    },
    status,
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
    ...(rolledBackTo === null ? {} : { rolled_back_to: rolledBackTo }),
    ...(lastEffective === null
      ? {}
      : {
          last_effective: {
            revision: lastEffective.revision,
            permission: lastEffective.permission,
            network_access: lastEffective.network_access,
          },
        }),
  };
}

/** A `set_permission` patch (issue #305; `approval` axis added for issue
 *  #359, ADR-0057 F4c). The union shape is the non-empty-patch rule from the
 *  contract expressed in the type: an object carrying none of the three axes
 *  matches no branch and fails to compile, so the client cannot send a patch
 *  the server must reject. `approval` is offered only when the session
 *  advertises it mutable in `permission_switch_axes`. */
export type SetPermissionPatch =
  | { sandbox: string; network_access?: boolean; approval?: string }
  | { sandbox?: string; network_access: boolean; approval?: string }
  | { sandbox?: string; network_access?: boolean; approval: string };

/** The server's `set_permission` acknowledgement (issue #305). It confirms
 *  the SAVED request only — not delivery, SDK application, or an audit
 *  write — so it never promotes an effective badge. */
export interface SetPermissionAck {
  revision: number;
  status: "pending";
  requested: PermissionConfiguration;
}

function setPermissionAckOf(value: unknown): SetPermissionAck | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  const revision = ackRevisionOf(r.revision);
  if (revision === null) return null;
  if (r.status !== "pending") return null;
  const requested = permissionConfigurationOf(r.requested);
  if (requested === null) return null;
  return { revision, status: "pending", requested };
}

/** Engines whose launch permission exposes a selectable sandbox axis
 *  (ADR-0033 F3, ADR-0057 F4c) rather than Claude's single permission_mode
 *  knob. Used by LaunchDialog.svelte, which has no live session_capabilities
 *  / permission data to read from before spawn (SF-R2-4 tracks moving this
 *  to a per-engine capability declaration). AgentDetail.svelte judges the
 *  same distinction from the live envelope's permission.enforcement instead
 *  (round 2 MF-R2-6) — ext.engine is declared display-only (ADR-0034 F3),
 *  so an active-session component must not gate on it. */
export const SANDBOX_AXIS_ENGINES: ReadonlySet<string> = new Set([
  "codex",
  "antigravity",
]);

/** Reads ext.engine (ADR-0032 F4a), or null when absent. */
export function engineFrom(envelope: Envelope): string | null {
  const raw = envelope.ext?.engine;
  return typeof raw === "string" && raw !== "" ? raw : null;
}

// The keys a Claude Code wrapper can publish from the usage reply's
// per-model weekly rows (issue 1090). seven_day_opus and seven_day_sonnet
// come from rate-limit events and keep their own fixed rows.
const SCOPED_WEEKLY_WINDOW = /^seven_day_[a-z][a-z0-9]{0,21}$/;
const EVENT_WEEKLY_WINDOWS: ReadonlySet<string> = new Set([
  "seven_day_opus",
  "seven_day_sonnet",
]);

/** The usage-scoped weekly window keys in ext.rate_limits, in ASCII order,
 *  each with its label ("seven_day_fable" -> "7day Fable"). The caller
 *  still checks each value, as it does for the fixed windows. */
export function scopedWeeklyWindows(
  raw: unknown,
): { key: string; label: string }[] {
  if (typeof raw !== "object" || raw === null) return [];
  return Object.keys(raw)
    .filter(
      (key) => SCOPED_WEEKLY_WINDOW.test(key) && !EVENT_WEEKLY_WINDOWS.has(key),
    )
    .sort()
    .map((key) => {
      const name = key.slice("seven_day_".length);
      return { key, label: `7day ${name[0]!.toUpperCase()}${name.slice(1)}` };
    });
}

/** Reads ext.model_source (ADR-0032 F4bc addendum, phase-15 D1), or null
 *  when absent. Values are the resolution origin the wrapper stamped:
 *  "launch" | "env" | "config" | "default". UI reads this — NOT ext.engine —
 *  to tell whether the wrapper is on the engine's own default model
 *  (source="default") vs an explicit operator pick. */
export function modelSourceFrom(envelope: Envelope): string | null {
  const raw = envelope.ext?.model_source;
  return typeof raw === "string" && raw !== "" ? raw : null;
}

/** Reset modes for /new・/clear・/reset (ADR-0036 F1/F3, phase-17). Mirrors
 *  protocol.ts `SessionResetMode`; kept local so the client bundle stays
 *  self-contained per this file's plain-TS contract. */
export type SessionResetMode = "new" | "clear";

/** Returns the reserved session-reset mode for text whose first
 *  whitespace-delimited token (after trimming) is `/new`, `/clear` or
 *  `/reset`. The Claude Code CLI defines `/reset` (like `/new`) as an alias
 *  of its `/clear`, so it takes the `clear` mode. The CLI runs a slash
 *  command from that first token and treats the rest as arguments (the same
 *  JavaScript `\s` split as here), so `/reset now` starts a new session too;
 *  the arguments are dropped. A token that merely starts with one of them
 *  (`/resetx`) and escaped forms remain ordinary instruction text. Whether a
 *  match is intercepted (attachments present, reset capability off) is the
 *  caller's decision. */
export function reservedSessionResetMode(
  text: string,
): SessionResetMode | null {
  const trimmed = text.trim();
  const end = trimmed.search(/\s/);
  const command = end === -1 ? trimmed : trimmed.slice(0, end);
  if (command === "/new") return "new";
  return command === "/clear" || command === "/reset" ? "clear" : null;
}

/** Who initiated a reset (protocol.md, ADR-0043 D1). Mirrors
 *  @kaoiro/protocol's SessionResetOrigin. */
export type SessionResetOrigin = "operator" | "agent_self" | "director";

/** `history_reset` broadcast payload. The server also sends
 * `preserve_inter_agent: false` for tabs opened before an update; this client
 * clears the whole pane and does not read it. */
export interface HistoryResetPayload {
  agent_id: string;
  /** Pairs the reset with `history_replay_complete`. New wrappers always
   * provide it; omission keeps the pre-#121 wire shape readable. */
  replay_id?: string;
}

/** Completion boundary for a resume's JSONL replay. The wrapper sends this
 * only after the final reconstructed log envelope, allowing the dashboard to
 * distinguish historical replay from the next live assistant reply. */
export interface HistoryReplayCompletePayload {
  agent_id: string;
  replay_id: string;
}

/** Closed vocabulary of session-reset failure reasons broadcast on the
 *  `session_reset_failed` event (ADR-0036 F7, phase-17). Mirrors
 *  protocol.ts `SessionResetErrorReason`; the value list is exported so
 *  UI code can exhaustive-match on the reason without redeclaring the
 *  literals (SSOT — kept in sync with the wrapper protocol). */
export const SESSION_RESET_ERROR_REASONS = [
  "agent_busy",
  "unsupported_session_reset",
  "session_reset_pending",
  "runner_unavailable",
  "spawn_failed",
  "rollback_failed",
  "timeout",
  "engine_auth_invalid",
  "engine_auth_unsupported",
  "permission_ceiling_conflict",
] as const;
export type SessionResetErrorReason =
  (typeof SESSION_RESET_ERROR_REASONS)[number];

/** Client mirror of protocol/src/index.ts PermissionCeilingConflictAxis
 *  (issue #397): one entry per axis a reset's resume snapshot exceeded on
 *  the stored Antigravity permission ceiling (ADR-0057 F4c Stage B0),
 *  present only when {@link SessionResetFailedPayload.reason} is
 *  `"permission_ceiling_conflict"`. */
export type PermissionCeilingConflictAxis =
  | {
      axis: "sandbox";
      current: (typeof SELECTABLE_SANDBOX_VALUES)[number];
      ceiling: (typeof SELECTABLE_SANDBOX_VALUES)[number];
    }
  | {
      axis: "approval";
      current: (typeof SELECTABLE_APPROVAL_VALUES)[number];
      ceiling: (typeof SELECTABLE_APPROVAL_VALUES)[number];
    }
  | { axis: "network_access"; current: boolean; ceiling: boolean };

/** Advertised session-level capabilities the wrapper stamps on every
 *  state_change (ADR-0034 F1/F2, ADR-0036 F5). Missing = fail-closed /
 *  "not supported" — the UI must not enable feature paths on absent
 *  capabilities. */
export interface SessionCapabilities {
  supports_attachments: boolean;
  /** Absent means unrestricted for backwards compatibility; present is the
   * closed set of types this session accepts. */
  attachment_types?: Array<"image" | "text">;
  supports_user_input_dialog: boolean;
  /** Optional constraint: dialog only fires in these permission_mode /
   *  sandbox contexts. Absent / empty = unconditional (matches on=true).
   *  When present the UI shows "conditional-off" when the current mode is
   *  not listed (ADR-0034 F3). */
  user_input_modes?: string[];
  /** Mid-session model / effort switching (ADR-0035 F4, phase-16).
   *  Missing or malformed values are normalized to false by the defensive
   *  parser so consumers remain fail-closed. */
  supports_model_switch?: boolean;
  supports_effort_switch?: boolean;
  /** Whether the session accepts /new・/clear as first-class reset control
   *  (ADR-0036 F5, phase-17). Absent = fail-closed unsupported. */
  supports_session_reset?: boolean;
  /** Which reset modes the session accepts when supports_session_reset is
   *  true (ADR-0036 F5, phase-17). Non-empty when supports=true; a
   *  true+missing/empty combination is fail-closed as invalid
   *  advertisement (the loose parser drops the modes so the availability
   *  judge falls into "unsupported"). */
  session_reset_modes?: SessionResetMode[];
  /** Whether the active session provides an authoritative context-window
   *  usage snapshot in `ext.context` (ADR-0040, phase-21). Tri-state UI
   *  contract (do NOT collapse absent into false):
   *   - **absent (undefined)** — rolling upgrade; the wrapper predates this
   *     capability. Callers hide the ctx row entirely.
   *   - **explicit `false`** — the adapter cannot produce a reliable
   *     snapshot (currently Codex). UI shows "未対応".
   *   - **explicit `true`** — the adapter stamps `ext.context` when
   *     available. UI shows the meter when `ext.context` lands, else a
   *     "取得中" placeholder. */
  supports_context_usage?: boolean;
  /** Whether the session accepts the engine-neutral `set_permission`
   *  control (issue #305). Absent or false = unsupported; it gates the
   *  sandbox/network picker independently of Claude's six-mode selector. */
  supports_permission_switch?: boolean;
  /** Whether the session accepts the six-value `set_permission_mode`
   *  command (issue #305). Claude stamps true from its first state_change
   *  even before any mode is configured or observed, so the mode picker
   *  no longer has to infer availability from absent permission data.
   *  Absent = rolling upgrade; only then may affirmative legacy metadata
   *  stand in for it. */
  supports_permission_mode_switch?: boolean;
  /** Launch ceilings for the engine-neutral `set_permission` switch (ADR-0057
   *  F4c Stage B0 clamp, issues #359/#364). A valid arm makes that axis mutable
   *  and caps its picker. A present whole field with a missing or malformed arm
   *  keeps that axis launch-fixed; an absent whole field preserves the legacy
   *  unclamped sandbox/network contract. */
  permission_switch_axes?: {
    sandbox?: { max: (typeof SELECTABLE_SANDBOX_VALUES)[number] };
    network_access?: { max: boolean };
    /** `values` closes the selectable set (ADR-0064); absent = every value
     *  up to `max`. A malformed `values` drops the whole arm. */
    approval?: {
      max: (typeof SELECTABLE_APPROVAL_VALUES)[number];
      values?: Array<(typeof SELECTABLE_APPROVAL_VALUES)[number]>;
    };
  };
}

/** The server's `values` rule for the approval arm: undefined when absent,
 *  null when malformed (not a non-empty, duplicate-free subset of the
 *  selectable values that contains `max`). */
function approvalValuesFrom(
  raw: unknown,
  max: unknown,
): Array<(typeof SELECTABLE_APPROVAL_VALUES)[number]> | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (!raw.every((value) => typeof value === "string" && SELECTABLE_APPROVAL_SET.has(value))) {
    return null;
  }
  if (new Set(raw).size !== raw.length || !raw.includes(max)) return null;
  return raw as Array<(typeof SELECTABLE_APPROVAL_VALUES)[number]>;
}

/** Reads ext.session_capabilities off an envelope (ADR-0034 F1). Returns
 *  null when absent or malformed — fail-closed by contract, so a null
 *  return MUST be treated as "no capability" by every caller (never as
 *  "unknown, permit". Both required booleans must be present; malformed
 *  strings in user_input_modes are dropped. */
export function sessionCapabilitiesFrom(
  envelope: Envelope,
): SessionCapabilities | null {
  const raw = envelope.ext?.session_capabilities;
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.supports_attachments !== "boolean" ||
    typeof r.supports_user_input_dialog !== "boolean"
  ) {
    return null;
  }
  const out: SessionCapabilities = {
    supports_attachments: r.supports_attachments,
    supports_user_input_dialog: r.supports_user_input_dialog,
  };
  if (typeof r.supports_model_switch === "boolean") {
    out.supports_model_switch = r.supports_model_switch;
  }
  if (typeof r.supports_effort_switch === "boolean") {
    out.supports_effort_switch = r.supports_effort_switch;
  }
  if (typeof r.supports_context_usage === "boolean") {
    out.supports_context_usage = r.supports_context_usage;
  }
  if (typeof r.supports_permission_switch === "boolean") {
    out.supports_permission_switch = r.supports_permission_switch;
  }
  if (typeof r.supports_permission_mode_switch === "boolean") {
    out.supports_permission_mode_switch = r.supports_permission_mode_switch;
  }
  // Preserve the server's distinction between an absent whole field (legacy
  // sandbox/network flow) and a present advertisement whose malformed or
  // missing arm fixes that axis at launch. Each arm fails closed independently.
  if (Object.prototype.hasOwnProperty.call(r, "permission_switch_axes")) {
    out.permission_switch_axes = {};
    const axes = r.permission_switch_axes;
    if (typeof axes === "object" && axes !== null) {
      const axisMap = axes as Record<string, unknown>;
      const sandbox = axisMap.sandbox;
      if (typeof sandbox === "object" && sandbox !== null) {
        const max = (sandbox as Record<string, unknown>).max;
        if (typeof max === "string" && PERMISSION_SANDBOX_VALUES.has(max)) {
          out.permission_switch_axes.sandbox = {
            max: max as (typeof SELECTABLE_SANDBOX_VALUES)[number],
          };
        }
      }
      const network = axisMap.network_access;
      if (typeof network === "object" && network !== null) {
        const max = (network as Record<string, unknown>).max;
        if (typeof max === "boolean") {
          out.permission_switch_axes.network_access = { max };
        }
      }
      const approval = axisMap.approval;
      if (typeof approval === "object" && approval !== null) {
        const max = (approval as Record<string, unknown>).max;
        const values = approvalValuesFrom(
          (approval as Record<string, unknown>).values,
          max,
        );
        if (
          typeof max === "string" &&
          SELECTABLE_APPROVAL_SET.has(max) &&
          values !== null
        ) {
          out.permission_switch_axes.approval = {
            max: max as (typeof SELECTABLE_APPROVAL_VALUES)[number],
            ...(values === undefined ? {} : { values }),
          };
        }
      }
    }
  }
  if (Array.isArray(r.attachment_types)) {
    const types: Array<"image" | "text"> = [];
    for (const type of r.attachment_types) {
      if (type === "image" || type === "text") types.push(type);
    }
    // A present-but-invalid / empty list is intentionally retained as an
    // empty restriction: fail closed rather than widening a malformed stamp.
    out.attachment_types = types;
  }
  if (Array.isArray(r.user_input_modes)) {
    const modes: string[] = [];
    for (const m of r.user_input_modes) if (typeof m === "string") modes.push(m);
    if (modes.length > 0) out.user_input_modes = modes;
  }
  // session_reset (ADR-0036 F5, phase-17). Parse defensively: only accept
  // supports=true when session_reset_modes is a non-empty array of the
  // closed vocabulary "new"|"clear". A true+missing/empty/malformed modes
  // stamp is fail-closed here by dropping BOTH fields — the availability
  // judge then treats it as "unsupported", matching the ADR's rule that
  // an invalid advertisement disables the command.
  if (typeof r.supports_session_reset === "boolean") {
    if (r.supports_session_reset === false) {
      out.supports_session_reset = false;
    } else if (Array.isArray(r.session_reset_modes)) {
      const modes: SessionResetMode[] = [];
      for (const m of r.session_reset_modes) {
        if (m === "new" || m === "clear") modes.push(m);
      }
      if (modes.length > 0) {
        out.supports_session_reset = true;
        out.session_reset_modes = modes;
      }
    }
  }
  return out;
}

export interface ModelSwitchState {
  pending_model: string | null;
  pending_effort: string | null;
  effort_reset: boolean;
  switch_error: {
    kind: "model" | "effort" | "permission_mode";
    requested: string;
    reason: string;
    rolled_back_to?: string;
  } | null;
}

export type SwitchError = NonNullable<ModelSwitchState["switch_error"]>;

/** Reads ext.switch_error, rejecting partial/malformed records. */
export function switchErrorFrom(envelope: Envelope): SwitchError | null {
  const raw = envelope.ext?.switch_error;
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as Record<string, unknown>;
  if (
    (e.kind !== "model" && e.kind !== "effort" && e.kind !== "permission_mode") ||
    typeof e.requested !== "string" ||
    typeof e.reason !== "string" ||
    e.reason === ""
  ) {
    return null;
  }
  return {
    kind: e.kind,
    requested: e.requested,
    reason: e.reason,
    ...(typeof e.rolled_back_to === "string"
      ? { rolled_back_to: e.rolled_back_to }
      : {}),
  };
}

/** Defensive reader for ADR-0035's pending/effective/rollback UI metadata. */
export function modelSwitchStateFrom(envelope: Envelope): ModelSwitchState {
  const ext = envelope.ext ?? {};
  return {
    pending_model:
      typeof ext.pending_model === "string" ? ext.pending_model : null,
    pending_effort:
      typeof ext.pending_effort === "string" ? ext.pending_effort : null,
    effort_reset: ext.effort_reset === true,
    switch_error: switchErrorFrom(envelope),
  };
}

/** Composer-side intercept rule for `/new`・`/clear` (ADR-0036 F1,
 *  phase-17 17-8). Returns the reset mode when the input should NOT be
 *  sent as a normal instruction but as a `session_reset` control event.
 *  Rules:
 *   - the first whitespace-delimited token of `trim(text)` must be `/new`,
 *     `/clear` or `/reset`; arguments after it are dropped, because the CLI
 *     would run `/new hello` as the same session reset
 *   - attachments must be empty. This function then returns null, but the
 *     composer must not send the text as an instruction either: the CLI
 *     reads the last text block as the command, attachments or not, so it
 *     refuses the send (see the AgentDetail guard)
 *   - the resulting mode must be `"on"` per
 *     {@link sessionResetAvailability} (capability unstamped / false /
 *     conditional-off = fall through as ordinary instruction)
 *  Returns `null` when the input is a normal instruction. Extracted so
 *  the Composer's send path stays a single-line branch and the rule is
 *  unit-testable without a Svelte harness. */
export function shouldInterceptAsSessionReset(
  text: string,
  attachmentIds: string[] | undefined,
  caps: SessionCapabilities | null,
): SessionResetMode | null {
  if (attachmentIds !== undefined && attachmentIds.length > 0) return null;
  const mode = reservedSessionResetMode(text);
  if (mode === null) return null;
  return sessionResetAvailability(caps, mode) === "on" ? mode : null;
}

/** Session-reset availability given the capability envelope and the
 *  requested mode (ADR-0036 F5, phase-17). Mirrors the 3-value shape of
 *  {@link userInputDialogAvailability} so the composer can share render
 *  logic. Values:
 *   - "unsupported"     : caps absent, supports_session_reset absent/false,
 *                         or supports=true+empty/malformed modes (the
 *                         parser already collapses invalid advertisements
 *                         into this bucket)
 *   - "conditional-off" : supports=true but the requested `mode` is not
 *                         in session_reset_modes
 *   - "on"              : supports=true AND `mode` is in session_reset_modes
 *  Fail-closed by contract — a null return from sessionCapabilitiesFrom
 *  or a missing field must map to "unsupported" (the composer must not
 *  intercept, the server must not relay). */
export function sessionResetAvailability(
  caps: SessionCapabilities | null,
  mode: SessionResetMode,
): "unsupported" | "conditional-off" | "on" {
  if (!caps || !caps.supports_session_reset) return "unsupported";
  const modes = caps.session_reset_modes;
  if (!modes || modes.length === 0) return "unsupported";
  return modes.includes(mode) ? "on" : "conditional-off";
}

/** AskUserQuestion dialog availability given the capability envelope and
 *  the operator's current permission_mode (ADR-0034 F3, phase-15 D5). Both
 *  adapters currently advertise unconditional `true` so this returns "on"
 *  for existing engines; the judge exists so a future adapter can
 *  advertise conditional availability without another UI rewrite. Values:
 *   - "unsupported"     : caps absent OR supports_user_input_dialog=false
 *   - "conditional-off" : dialog=true, user_input_modes specified but
 *                         `currentMode` is not in the list
 *   - "on"              : dialog=true AND (user_input_modes absent OR
 *                         includes `currentMode`)
 *  `currentMode` may be null when init has not landed; that reads the
 *  same as "no mode set" — the guard returns "conditional-off" only when
 *  the modes list is present and no match exists. */
export function userInputDialogAvailability(
  caps: SessionCapabilities | null,
  currentMode: string | null,
): "unsupported" | "conditional-off" | "on" {
  if (!caps || !caps.supports_user_input_dialog) return "unsupported";
  const modes = caps.user_input_modes;
  if (!modes || modes.length === 0) return "on";
  if (currentMode !== null && modes.includes(currentMode)) return "on";
  return "conditional-off";
}

/** Whether the question on this envelope can be answered although the envelope
 *  does not say so. A rejected instruction replaces the envelope without
 *  `session_capabilities`; the server then keeps naming the question in its
 *  list only while the support it last read still applies. An envelope that
 *  has the key, even as null, decides alone. */
export function isListedQuestion(envelope: Envelope, listed: boolean): boolean {
  return listed &&
    !Object.hasOwn(envelope.ext ?? {}, "session_capabilities");
}

/** What the two permission recovery docks and the sandbox, network and approval
 *  choices read. Normally the envelope itself. While it has no
 *  `session_capabilities` key, a `permission_recovery` row of the current
 *  connection's list stands in with the engine, the launch limits and the gate
 *  of the report it was made from; the server admits a new choice on the same
 *  terms. Nothing else may read the copy: it claims no other capability. */
export function permissionRecoverySource(
  envelope: Envelope,
  row: Record<string, unknown> | null,
): Envelope {
  const ext = envelope.ext ?? {};
  if (
    row === null ||
    (row.engine !== "codex" && row.engine !== "grok") ||
    Object.hasOwn(ext, "session_capabilities")
  ) {
    return envelope;
  }
  return {
    ...envelope,
    ext: {
      ...ext,
      engine: row.engine,
      session_capabilities: {
        supports_attachments: false,
        supports_user_input_dialog: false,
        supports_permission_switch: true,
        ...(Object.hasOwn(row, "switch_axes")
          ? { permission_switch_axes: row.switch_axes }
          : {}),
      },
      // The row has the gate without its constant status and unused time.
      ...(typeof row.gate === "object" && row.gate !== null
        ? { permission_gate: { ...row.gate, status: "blocked", since: "" } }
        : {}),
    },
  };
}

/** One drifted field in a resume launch, comparing prev (the snapshot's
 *  last-effective value) vs now (this launch's effective value). `unknown`
 *  types because different fields carry different value shapes (string,
 *  boolean, enum). ADR-0014 F1 addendum + phase-15 D8. */
export interface ResumeDriftEntry {
  field: string;
  prev: unknown;
  now: unknown;
}

/** Reads ext.resume_drift off an envelope (ADR-0014 F1 addendum, phase-15
 *  D8). Returns null on a fresh spawn (field absent), empty array on a
 *  resume with no drift, and one entry per differing field otherwise.
 *  Malformed entries are dropped rather than surfacing bad UI. */
export function resumeDriftFrom(envelope: Envelope): ResumeDriftEntry[] | null {
  const raw = envelope.ext?.resume_drift;
  if (!Array.isArray(raw)) return null;
  const out: ResumeDriftEntry[] = [];
  for (const entry of raw) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { field?: unknown }).field === "string"
    ) {
      const e = entry as { field: string; prev: unknown; now: unknown };
      out.push({ field: e.field, prev: e.prev, now: e.now });
    }
  }
  return out;
}

/** Builds a string-keyed lookup table with NO prototype, so a key taken
 *  from an envelope or a server reply (`constructor`, `toString`,
 *  `__proto__`) reads as absent instead of returning an inherited
 *  Object.prototype member. Closing this at the table rather than at each
 *  index site is what keeps a later `TABLE[untrusted]` from re-opening it. */
export function lookupTable<T>(entries: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, entries);
}

export const PERMISSION_MODE_VALUES = [
  "default", "acceptEdits", "plan", "dontAsk", "auto", "bypassPermissions",
] as const;
export type PermissionMode = (typeof PERMISSION_MODE_VALUES)[number];
export function isPermissionMode(value: string): value is PermissionMode {
  return (PERMISSION_MODE_VALUES as readonly string[]).includes(value);
}

/** A selectable model surfaced on state_change.ext.models (#54, ADR-0020):
 *  the choices and per-model effort levels behind the dashboard's model /
 *  effort switch dialogs. Operator-only — ext is stripped for viewers (#46),
 *  so non-operators always see an empty list. */
export interface ModelOption {
  value: string;
  display_name: string;
  description?: string;
  effort_levels?: string[];
  default_effort?: string;
  /** Canonical model ID this selectable alias resolves to. Read-only
   *  metadata; omitted when the engine cannot report it. */
  resolved_model?: string;
}

/** Reads ext.models off an envelope into well-typed ModelOption entries
 *  (#54). Returns [] when the key is absent or malformed; viewers always get
 *  [] since ext is stripped for non-operators (#46). */
export function modelsFrom(envelope: Envelope, external = false): ModelOption[] {
  const raw = envelope.ext?.models;
  if (!Array.isArray(raw)) return [];
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  for (const entry of raw) {
    if (external && typeof entry?.value === "string") {
      if (seen.has(entry.value)) duplicate.add(entry.value);
      seen.add(entry.value);
    }
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as ModelOption).value === "string" &&
      typeof (entry as ModelOption).display_name === "string"
    ) {
      const m = entry as ModelOption;
      out.push({
        value: m.value,
        display_name: m.display_name,
        ...(typeof m.description === "string"
          ? { description: m.description }
          : {}),
        ...(Array.isArray(m.effort_levels)
          ? {
              effort_levels: external ? (m.effort_levels.every(
                l => typeof l === "string" && l !== "",
              ) ? [...new Set(m.effort_levels)] : []) : m.effort_levels.filter(
                (l): l is string => typeof l === "string",
              ),
            }
          : {}),
        ...(typeof m.default_effort === "string"
          ? { default_effort: m.default_effort }
          : {}),
        ...(typeof m.resolved_model === "string" && m.resolved_model.length > 0
          ? { resolved_model: m.resolved_model }
          : {}),
      });
    }
  }
  return external ? out.filter(m => m.value !== "" && !duplicate.has(m.value)) : out;
}

/** payload of a type="log" envelope (protocol.md / ADR-0012).
 *  kind=user is the operator's instruction echoed into the transcript (#31);
 *  kind=system is a session-level event the wrapper observed — context
 *  compaction, conversation reset (phase-28 A1 / #158) — not model speech. */
export interface LogPayload {
  kind: "assistant" | "tool_use" | "tool_result" | "user" | "system";
  text?: string;
  tool_name?: string;
  /** Pairs a tool_use with its tool_result (#40); present when known. */
  tool_use_id?: string;
  input?: Record<string, unknown>;
  output?: string;
  truncated?: boolean;
}

/** Metadata for a file upload (file-upload spec / ADR-0025). The client
 *  computes chunks from CHUNK_SIZE; upload_id is client-generated (UUID v4). */
export interface AttachOpenMeta {
  upload_id: string;
  filename: string;
  mime: string;
  size: number;
  chunks: number;
}

/** payload of a type="attach_rejected" envelope (file-upload spec / ADR-0025
 *  F9). Individual upload rejection from the wrapper. */
export interface AttachRejectedPayload {
  upload_id: string;
  reason: string;
  detail?: string;
}

/** payload of a type="instruction_rejected" envelope (file-upload spec /
 *  ADR-0025 F9). Whole-instruction rejection (SDK error, attachment
 *  unresolved, etc.). */
export interface InstructionRejectedPayload {
  attachment_ids?: string[];
  reason: string;
  detail?: string;
}

/** Recommended chunk size for attach_chunk binary frames. The protocol is
 *  client-determined (file-upload spec F14); 64 KB stays well under the
 *  server's transport safety valve (8 MB frame cap, ADR-0025 transport
 *  section) while keeping the chunk count manageable for phase-0 sizes. */
export const ATTACH_CHUNK_SIZE = 64 * 1024;

/** Builds an attach_chunk binary payload matching the spec layout:
 *  `<u32 upload_id_len BE><upload_id utf8><u32 chunk_index BE><bytes>`.
 *  Exported so external clients (kaoiro.nvim 等) have a reference builder. */
export function buildChunkPayload(
  uploadId: string,
  chunkIndex: number,
  bytes: Uint8Array,
): ArrayBuffer {
  const idBytes = new TextEncoder().encode(uploadId);
  const out = new Uint8Array(4 + idBytes.byteLength + 4 + bytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, idBytes.byteLength, false);
  out.set(idBytes, 4);
  view.setUint32(4 + idBytes.byteLength, chunkIndex, false);
  out.set(bytes, 4 + idBytes.byteLength + 4);
  return out.buffer;
}

/** payload of a type="result" envelope (the turn's final reply). */
export interface ResultPayload {
  text?: string;
  is_error?: boolean;
  /** SDK error termination subtype relayed from the wrapper (issue #123).
   *  Present on error results only, absent on success. The Claude Code
   *  adapter's values mirror its ResultSubtype (`error_max_turns` /
   *  `error_during_execution` / `error_max_budget_usd` /
   *  `error_max_structured_output_retries`). The Codex app-server
   *  projection sets `interrupted` or `error_during_execution` on a
   *  failure, or `watchdog_interrupted` for its watchdog interruption.
   *  `error_rollout_corrupted` is a value
   *  the retired exec runtime set (issues #253 and #262). No current
   *  path assigns it. The label below stays so stored results still
   *  render. The UI treats any other unknown string as fallback
   *  wording. */
  error_subtype?: string;
  /** SDK error termination detail text (issue #123) — the wrapper forwards
   *  what the SDK returned alongside is_error (e.g. tool error message).
   *  Absent on success; may be omitted on error when the SDK provided no
   *  text. Credential-shaped substrings are redacted before clipping
   *  (protocol.md); NOT summarized — prefer `error_summary` for the
   *  primary display line and treat this as the detail-expansion
   *  (issue #287). */
  error_detail?: string;
  /** Machine-readable API-level error class (issue #287), e.g. the SDK's
   *  own `authentication_failed` / `rate_limit` / ... enum. Set only when
   *  the wrapper's underlying SDK classified the failure at that level
   *  (distinct from `error_subtype`, the turn-termination subtype); absent
   *  otherwise, including on success. */
  error_code?: string;
  /** Bounded, human-readable summary of `error_code` (issue #287), built by
   *  the wrapper from a closed code -> text table — never a copy of raw SDK
   *  output. Safe to render directly. Present only alongside `error_code`. */
  error_summary?: string;
  /** Suggested recovery action for `error_code` (issue #287), e.g. for
   *  authentication failure: re-authenticate on the host and restart the
   *  session. Same closed-table provenance as `error_summary`. Present only
   *  when the wrapper has a hint for the code. */
  recovery_hint?: string;
}

/** Human-readable label, in the UI language, for a wrapper's error_subtype
 *  (issue #123). Falls back to null for absent / unknown subtypes so the
 *  caller can either omit the label or default to the plain "ended with an
 *  error" wording. Kept co-located with ResultPayload so #124 (retry button)
 *  can share the same error-classification path. `error_rollout_corrupted` is
 *  a historical label for results the retired exec runtime stored (issues
 *  #253 and #262); no current path assigns it. */
export function errorSubtypeLabel(subtype: string | undefined): string | null {
  if (typeof subtype !== "string" || subtype === "") return null;
  const labels: Record<string, string> = msg().protocol.errorSubtype;
  return labels[subtype] ?? null;
}

/** Narrows a log envelope's payload, or null for any other envelope. */
export function logOf(envelope: Envelope): LogPayload | null {
  if (envelope.type !== "log") return null;
  const payload = envelope.payload;
  if (typeof payload?.kind !== "string") return null;
  return payload as unknown as LogPayload;
}

/** Narrows a result envelope's payload, or null for any other envelope. */
export function resultOf(envelope: Envelope): ResultPayload | null {
  if (envelope.type !== "result") return null;
  return (envelope.payload ?? {}) as ResultPayload;
}

/** ADR-0019 F3 coarse lifecycle. Client mirror of @kaoiro/protocol
 *  TaskStatus. */
export type TaskStatus = "running" | "completed" | "failed" | "stopped";

/** payload of a type="task" envelope (ADR-0019/ADR-0047, issue #170):
 *  a subagent/workflow child-task lifecycle, parent-linked via `agent_id`.
 *  Client mirror of @kaoiro/protocol TaskPayload, kept as a plain
 *  interface so protocol.ts stays runtime-free. Operator-only (ADR-0021,
 *  こはく 2026-08-09 access-control decision) — the server never sends
 *  `type: "task"` envelopes or the snapshot's `tasks` key to a `:viewer`
 *  role join, so this narrower is a no-op for viewer clients. */
export interface TaskPayload {
  kind: "started" | "updated" | "completed";
  agent_id: string;
  task_id: string;
  /** SDK raw value (e.g. "local_agent" / "local_workflow" / "local_bash"),
   *  passed through unrenamed (ADR-0047 F4 open enum). */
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

/** Nested active-task table (issue #170): agent_id => task_id => latest
 *  task envelope. Composite-keyed (M1 fix-round, 2026-08-09, ふじ review)
 *  — ADR-0047 F2 only promises `task_id` is unique WITHIN one parent
 *  session, so a flat task_id-only map could let two different agents'
 *  tasks collide (one agent's `completed` erasing another agent's
 *  still-running task of the same id). Mirrors the server's `TaskStates`
 *  internal/wire shape exactly (protocol.md `snapshot`'s `tasks` key). */
export type TaskTable = Record<string, Record<string, Envelope>>;

/** Narrows a task envelope's payload, or null for any other envelope or a
 *  malformed payload (fail-visible: an unrecognised shape is dropped by
 *  the caller rather than coerced into a partial task). `status` is only
 *  checked for "is it a non-empty string", not matched against the
 *  closed 4-value enum (running/completed/failed/stopped, ADR-0019 F3) —
 *  deliberate forward-compat (N2, クロエ 2026-08-09): a server running a
 *  newer wrapper build could report a `status` value this client does
 *  not yet recognise, and dropping the WHOLE task rather than accepting
 *  the unrecognised string (the UI can still fall back to a generic
 *  display for an unrecognised value, same as `task_type`'s own
 *  open-enum handling) would be a worse failure mode. */
export function taskOf(envelope: Envelope): TaskPayload | null {
  if (envelope.type !== "task") return null;
  const p = envelope.payload as Partial<TaskPayload> | undefined;
  if (
    !p ||
    (p.kind !== "started" && p.kind !== "updated" && p.kind !== "completed") ||
    typeof p.agent_id !== "string" ||
    typeof p.task_id !== "string" ||
    typeof p.task_type !== "string" ||
    typeof p.status !== "string"
  ) {
    return null;
  }
  // A mixed-version server may still send the retired checklist entity.
  if (p.task_id === "tasklist" && p.task_type === "tasklist") return null;
  return p as TaskPayload;
}

/** Applies a live `type: "task"` envelope to the nested active-task table
 *  (agent_id => task_id => latest envelope, issue #170). kind=started/
 *  updated upserts; kind=completed removes (pruning the agent's now-
 *  empty inner map too, so a fully-drained agent does not leak an empty
 *  `{}` entry) — ADR-0019 F4 concurrency: +1 / in-place refresh / -1.
 *  Deliberately NOT folded into the `agents` latest-state map — ADR-0019
 *  F2 forbids a task envelope from overwriting its parent's own
 *  state_change slot, so App.svelte routes `type === "task"` here
 *  instead of through its ordinary agents-map update. A malformed
 *  payload (`taskOf` returns null) is a no-op — fail-visible, matching
 *  the wrapper/server treatment of the same class of input — and returns
 *  the SAME table reference so callers can skip a redundant state write. */
export function applyTaskEnvelope(tasks: TaskTable, envelope: Envelope): TaskTable {
  const task = taskOf(envelope);
  // The server validates this before live broadcast, but preserve the same
  // ownership invariant at the browser boundary. Without it an envelope whose
  // outer agent_id differs from payload.agent_id could put a task under one
  // parent while every other UI read treats the envelope as another parent's
  // state (the snapshot parser below applies the analogous three-way check).
  if (!task || envelope.agent_id !== task.agent_id) return tasks;
  // Security review round 2 (issue #170, 2026-08-09): read via
  // `hasOwnProperty`, never a bare `tasks[task.agent_id]`. `tasks` starts
  // life as a plain `{}` (App.svelte's `$state<TaskTable>({})` initial
  // value and its `endSession()` reset), which still has `Object.prototype`
  // in its chain — reading a key literally `"__proto__"` (or
  // "toString"/"constructor"/etc.) off a plain object returns the
  // INHERITED member, a genuinely truthy value, even with ZERO prior
  // writes to `tasks` (round-1's fix comment here previously claimed this
  // could only happen after a prior safe upsert — that premise was wrong,
  // caught by round-2 review + independent reproduction: `({})["__proto__"]
  // === Object.prototype` is `true`). An own-property guard treats that
  // phantom read as absent, matching every other unrelated agent_id and
  // restoring this function's documented "same reference for a no-op"
  // contract for this edge case.
  const agentTasks = Object.prototype.hasOwnProperty.call(tasks, task.agent_id)
    ? tasks[task.agent_id]
    : undefined;
  if (task.kind === "completed") {
    // Same reasoning applies to `in`, which also walks the prototype
    // chain — `"toString" in someMap` is true for ANY object regardless
    // of its actual own keys.
    if (
      !agentTasks ||
      !Object.prototype.hasOwnProperty.call(agentTasks, task.task_id)
    ) {
      return tasks;
    }
    const nextAgentTasks = { ...agentTasks };
    delete nextAgentTasks[task.task_id];
    if (Object.keys(nextAgentTasks).length === 0) {
      // `delete` never triggers the `__proto__` accessor (unlike bracket
      // assignment below) — safe regardless of what agent_id is.
      const next = { ...tasks };
      delete next[task.agent_id];
      return next;
    }
    // Object-literal COMPUTED property, not a bracket ASSIGNMENT on an
    // existing object — the pattern that IS independently exploitable in
    // `parseTasks` below (mutation-tested: reverting parseTasks's fix
    // reintroduces real prototype pollution reachable from wire input).
    // Kept here too as defense-in-depth even though the hasOwnProperty
    // guards above already ensure this line is only reached through a
    // genuine own entry.
    return { ...tasks, [task.agent_id]: nextAgentTasks };
  }
  return {
    ...tasks,
    [task.agent_id]: { ...agentTasks, [task.task_id]: envelope },
  };
}

/** Removes every task belonging to one agent_id from the nested active-
 *  task table (issue #170, M3/クロエ M1 fix-round, 2026-08-09). Client-
 *  side counterpart of the server's `TaskStates.discard_for_agent/1`:
 *  the server purges its own table on parent disconnect, but that alone
 *  never reaches an already-connected client's local `tasks` state — a
 *  new wire event was deliberately NOT invented for this (ADR-0019 F1:
 *  task lifecycle is bound to the parent session, so the parent's own
 *  `disconnected` state_change, already broadcast live and already
 *  handled by every client, is the natural purge trigger). App.svelte
 *  calls this from its `onEnvelope` handler whenever a `state_change`
 *  reports `state === "disconnected"` for some agent_id — see that call
 *  site for the fuller race analysis (mirrors the server-side ordering
 *  fix in `WrapperChannel.terminate/2`). Returns the SAME table
 *  reference when the agent_id had no tracked tasks, so callers can
 *  skip a redundant state write. */
export function purgeTasksForAgent(tasks: TaskTable, agentId: string): TaskTable {
  // Security review round 2 (issue #170, 2026-08-09): `hasOwnProperty`,
  // not `in` — `in` walks the prototype chain, so `"toString" in {}` is
  // true for any plain object regardless of its actual own keys. Same
  // reasoning as applyTaskEnvelope's `agentTasks` read above.
  if (!Object.prototype.hasOwnProperty.call(tasks, agentId)) return tasks;
  const next = { ...tasks };
  delete next[agentId];
  return next;
}

/** An active task with its narrowed payload. */
export interface RunningTask {
  envelope: Envelope;
  task: TaskPayload;
}

/** What an operator is shown as running under one agent: every active task but
 *  housekeeping (`skip_transcript`). The overhead ring and the list in
 *  AgentDetail both start here; the ring alone then leaves out
 *  NON_AGENT_TASK_TYPES (issue #805). */
function shownTasks(agentTasks: Record<string, Envelope>): RunningTask[] {
  return Object.values(agentTasks).flatMap((envelope) => {
    const task = taskOf(envelope);
    return task === null || task.skip_transcript === true ? [] : [{ envelope, task }];
  });
}

/** Task types that are not a subagent or workflow. Every other value, unknown
 *  ones included, is counted (ADR-0047 F4). */
const NON_AGENT_TASK_TYPES: ReadonlySet<string> = new Set([
  "local_bash", "monitor_ws", "monitor_mcp", "mcp_task", "dream",
]);

/** Per-agent active-task tally (ADR-0019 F4 concurrency), driving
 *  AgentCard's 頭上リング (issue #170; issue #233: the active dot COUNT,
 *  not an on/off flag — no separate numeric text display, こはく scoping).
 *  Extracted from App.svelte's `activeTaskCountByAgent`
 *  derived state (M2 fix-round, 2026-08-09, ふじ round 2) so it is
 *  directly unit-testable rather than only reachable by mounting the
 *  component. Named distinctly from that `$derived` binding to avoid a
 *  shadowing import in App.svelte.
 *
 *  M2 fix: the accumulator MUST be `Object.create(null)`, not a plain
 *  `{}` — a plain object inherits `Object.prototype`, so
 *  `counts[agentId] = n` for agentId="__proto__" (or any other
 *  Object.prototype member name) silently fails to create an OWN entry.
 *  `tasks`'s own keys are already hasOwnProperty-safe (parseTasks /
 *  applyTaskEnvelope above), but this re-keys into a FRESH object and
 *  must not reintroduce the same class of hole at this final consumer. */
export function computeActiveTaskCountByAgent(
  tasks: TaskTable,
): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  for (const [agentId, agentTasks] of Object.entries(tasks)) {
    counts[agentId] = shownTasks(agentTasks).filter(
      ({ task }) => !NON_AGENT_TASK_TYPES.has(task.task_type),
    ).length;
  }
  return counts;
}

/** AgentDetail's effective activeTaskCount for the currently-selected
 *  envelope (issue #170 follow-up, 2026-08-10 — マスター指摘: AgentCard に
 *  はある頭上リングが AgentDetail に無いのはマスター未承認のスコープ外
 *  判断だったため追加。詳細は phase-32 プラン参照)。
 *
 *  Forces 0 for a disconnected envelope rather than passing
 *  `activeTaskCountByAgent[agent_id] ?? 0` straight through (クロエ
 *  2026-08-10): a disconnected agent cannot have an active subagent, and
 *  this guards two distinct sources of a stale positive count that a
 *  disconnected/offline detail view can otherwise show —
 *  (a) `directoryEnvelope()` (App.svelte) always sets
 *  `state: "disconnected"` for an offline tile that was never live THIS
 *  session, so `tasks` may hold no purge for it at all yet still
 *  coincidentally key-match a live agent_id reused after a restart, and
 *  (b) the documented race between the server's separate AgentStates /
 *  TaskStates broadcasts (App.svelte's `disconnected` purge comment) can
 *  leave a just-disconnected agent's `tasks` entries un-purged for one
 *  tick. Extracted as a pure function — same rationale as
 *  computeActiveTaskCountByAgent above — so the guard is unit-testable
 *  without mounting AgentDetail/App.svelte. */
export function activeTaskCountForDetail(
  envelope: Envelope,
  activeTaskCountByAgent: Record<string, number>,
): number {
  if (envelope.state === "disconnected") return 0;
  return activeTaskCountByAgent[envelope.agent_id] ?? 0;
}

/** The tasks AgentDetail lists for the selected envelope. None while the agent
 *  is disconnected, for the reasons given at activeTaskCountForDetail. (An id
 *  that names an inherited member reads an object without entries.) */
export function runningTasksForDetail(envelope: Envelope, tasks: TaskTable): RunningTask[] {
  if (envelope.state === "disconnected") return [];
  return shownTasks(tasks[envelope.agent_id] ?? {});
}

/** Locate the user prompt (log kind="user") that produced the errored result
 *  at `resultIndex` in the transcript (issue #124 エラー再送ボタン)。
 *  Walks backwards through `entries` and returns the first user log's text,
 *  stopping at the previous turn's result envelope so a re-send is always
 *  paired with the SAME turn's user prompt. Returns null when no user
 *  prompt survives in the current turn (typical for wrapper-side history
 *  boundaries where the user echo was pruned). Pure so the retry-button
 *  gating can be unit-tested without mounting AgentDetail.
 *
 *  クロエ round 2 must-fix: (a) session_boundary marker (/new が積む) にも
 *  停止する — /new 直後の inter-agent 起因エラー turn は user log を持たない
 *  ため、boundary を素通りすると前 session の無関係 prompt を返してしまう。
 *  (b) log.truncated === true (wrapper 側 16KB クリップ済) は null で
 *  ボタン非表示 — 「原文そのまま再送」の受け入れ基準を守るため。 */
export function findPrecedingUserPrompt(
  entries: readonly Envelope[],
  resultIndex: number,
): string | null {
  return findRetryContext(entries, resultIndex).prompt;
}

/** The prompt a retry would resend, and how many messages the result's own
 *  agent sent between that prompt and the result (issue #1394). Resending
 *  the prompt would send those messages again. One scan yields both, so the
 *  count always covers exactly the span the retry would repeat. Wrapper
 *  notices carry `payload.error` and are not messages the agent chose to
 *  send. `sent` is 0 whenever `prompt` is null. */
export function findRetryContext(
  entries: readonly Envelope[],
  resultIndex: number,
): { prompt: string | null; sent: number } {
  const none = { prompt: null, sent: 0 };
  const sender = entries[resultIndex]?.agent_id;
  let sent = 0;
  for (let i = resultIndex - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry === undefined) continue;
    if (resultOf(entry) !== null) return none;
    // session_boundary は /new が積む turn 境界 marker (App.svelte)。
    // 越えると前 session の user prompt を拾ってしまうので必ず停止する。
    if (entry.type === "session_boundary") return none;
    const message = interAgentMessageOf(entry);
    if (message && entry.agent_id === sender && message.error == null) sent += 1;
    const log = logOf(entry);
    if (log?.kind !== "user") continue;
    // truncated:true = wrapper 側 16KB クリップ済。原文再送ができないので
    // ボタン非表示 (再送しない)。
    if (log.truncated === true) return none;
    return typeof log.text === "string" && log.text !== ""
      ? { prompt: log.text, sent }
      : none;
  }
  return none;
}

/** payload of a type="inter_agent_message" envelope (docs/reference/inter-agent/messages.md
 *  spec, phase-8). The sender is the surrounding envelope's agent_id; `to` is
 *  the destination agent_id. Both sides' transcripts hold the same envelope —
 *  the rendering decides direction by comparing agent_id against the viewer's
 *  selected agent. */
export interface InterAgentMessagePayload {
  to: string;
  conversation_id: string;
  turn_number: number;
  kind:
    | "request"
    | "response"
    | "query"
    | "inform"
    | "propose"
    | "accept"
    | "reject"
    | "escalate-to-user"
    | "done";
  body: string;
  meta: {
    done: boolean;
    propose_next: string;
    confidence?: number;
    reject_reason?: string;
  };
  owner: { kind: "user" | "agent"; id: string };
  /** Present on a notice that a peer could not respond; absent on a message
   *  the agent sent itself. */
  error?: { code: string; message: string };
}

/** Formats an agent for human display as `<name>(<id>)`. `server` has no
 *  separate identity to disambiguate and stays a text-only label. */
export function formatAgentLabel(
  agents: Record<string, Envelope>,
  id: string,
  directory?: Record<string, DirectoryEntry>,
): string {
  if (id === "server") return "server";
  const name = agentDisplayName(id, agents, directory);
  if (!name || name === id) return id;
  return `${name}(${id})`;
}

/** Narrows an inter_agent_message envelope's payload, or null otherwise.
 *  Tolerant of the server-synthesized escalate skeleton (e.g. turn_number=0).
 *  The minimal structural check now covers `to`, `kind`, `body`, AND
 *  `conversation_id` — the AgentDetail template dereferences
 *  conversation_id.slice(...) without a guard, so a malformed payload must
 *  return null here rather than reach the renderer. */
export function interAgentMessageOf(
  envelope: Envelope,
): InterAgentMessagePayload | null {
  if (envelope.type !== "inter_agent_message") return null;
  const payload = envelope.payload as Partial<InterAgentMessagePayload> | undefined;
  if (
    !payload ||
    typeof payload.to !== "string" ||
    typeof payload.kind !== "string" ||
    typeof payload.body !== "string" ||
    typeof payload.conversation_id !== "string"
  ) {
    return null;
  }
  return payload as InterAgentMessagePayload;
}

function deliveryIntent(value: unknown) {
  return value === "normal" || value === "early" || value === "yield"
    ? value : null;
}

function badgeText(value: unknown, limit: number) {
  return typeof value === "string" && value.length <= limit && value.trim()
    ? value : null;
}

/** Project just the display fields. Replayed sender copies can lack the
 *  grant, and the full authority on recipient copies can carry a token. */
export function messageDelivery(env: Envelope) {
  if (env.type !== "inter_agent_message") return null;
  const p = env.payload;
  if (env.agent_id === "server" && p?.turn_number === 0) return "notice";
  const a = policyObject(p?.delivery_authority) ? p.delivery_authority : null;
  const recorded = deliveryIntent(a?.requested);
  const grant = deliveryIntent(a?.granted);
  const omitted =
    a?.requested === undefined && p?.delivery_intent === undefined;
  const requested = recorded ?? (omitted
    ? "normal" : deliveryIntent(p?.delivery_intent));
  if (recorded === "normal" && grant === "normal") return null;
  const granted = recorded === "yield" ||
    (recorded === "early" && grant !== "yield") ? grant : null;
  return {
    requested,
    granted,
    downgrade: granted && requested !== granted && a?.downgrade !== undefined
      ? badgeText(a.downgrade, 64) : undefined,
    work_id: requested === "yield"
      ? badgeText(a?.work_id, 128) ?? badgeText(p?.work_id, 128) : undefined,
  };
}

/** True for transcript-only envelopes: they go to the per-agent
 *  transcript, NOT the latest-state map (routing them to `agents`
 *  would corrupt the grid face — the boundary marker is a stateless
 *  cue, not a state_change). `log` / `result` are operator-only
 *  (ADR-0012); `inter_agent_message` is operator-only too
 *  (docs/architecture/inter-agent-messaging.md) and lands on both the sender and the
 *  receiver's transcript. `session_boundary` (ADR-0036 F3, phase-17
 *  17-7) IS viewer-visible after server-side sanitize (mode-only
 *  payload); the transcript-vs-state routing decision is orthogonal
 *  to the viewer/operator gate, and viewers still need the marker to
 *  render the between-sessions divider. */
export function isReplyEnvelope(envelope: Envelope): boolean {
  return (
    envelope.type === "log" ||
    envelope.type === "result" ||
    envelope.type === "inter_agent_message" ||
    envelope.type === "session_boundary"
  );
}

/** Chronological transcript order shared by history fan-out, reconnect merge,
 *  and live/replay insertion. `seq` only breaks equal producer timestamps,
 *  matching the server's merged-history ordering (#102). */
export function compareTranscriptEnvelopes(
  a: Envelope,
  b: Envelope,
): number {
  const byTime = a.ts.localeCompare(b.ts);
  if (byTime !== 0) return byTime;
  return (a.seq ?? 0) - (b.seq ?? 0);
}

/** Stable identity for a transcript envelope.
 *
 * A quota auto-termination can synthesize two server IA envelopes at the
 * same timestamp and sequence. `payload.to` is the only discriminator in
 * that case, so retain it for the synthetic server producer. Session is also
 * part of the identity: a resumed session may legitimately reuse a wrapper
 * timestamp/sequence pair. This key is shared by merging, DOM anchors and
 * timeline UI state; changing one without the others reintroduces collisions.
 *
 * `payload.to` alone is not enough when the SAME peer pair runs 2+
 * concurrent conversations and one side disconnects (issue #128): the
 * server synthesizes one disconnected notice per conversation the
 * disconnecting wrapper participated in
 * (docs/specs/protocol-inter-agent.md 「server 合成 (disconnected) の
 * 規則」), all addressed to the SAME `payload.to` (the same remaining
 * peer) with the SAME `ts` — the opposite shape from the quota case above
 * (same conversation, different recipients), so `conversation_id` is
 * needed too. Scoped to the same synthetic-server-IA branch as
 * `recipient`: every other envelope type/producer keeps an unchanged key
 * (this segment is always "" for them, same as before this field existed).
 */
export function transcriptEntryKey(
  envelope: Pick<Envelope, "agent_id" | "session_id" | "ts" | "seq" | "type" | "payload">,
): string {
  const syntheticServerIaPayload =
    envelope.agent_id === "server" && envelope.type === "inter_agent_message"
      ? (envelope.payload as
          | { to?: unknown; conversation_id?: unknown }
          | undefined)
      : undefined;
  const recipient = syntheticServerIaPayload?.to;
  const conversationId = syntheticServerIaPayload?.conversation_id;
  return [
    envelope.agent_id,
    envelope.session_id ?? "",
    envelope.ts,
    envelope.seq ?? 0,
    envelope.type,
    typeof recipient === "string" ? recipient : "",
    typeof conversationId === "string" ? conversationId : "",
  ].join("|");
}

/** Merge an authoritative history with buffered/live entries, dedupe the
 *  overlap, and restore chronological order. This also handles resume replay:
 *  retained structured IA lines may be newer than JSONL logs arriving later,
 *  so append order is not display order (#102). */
let transcriptMergeObserver: (() => void) | undefined;

/**
 * Lexical calls cannot be observed through an export spy, so tests install
 * this counter at the actual full-merge entry point.
 */
export function setTranscriptMergeObserverForTest(
  observer: (() => void) | undefined,
): void {
  transcriptMergeObserver = observer;
}

export function mergeTranscriptEntries(
  history: Envelope[],
  buffered: Envelope[],
): Envelope[] {
  transcriptMergeObserver?.();
  const seen = new Set<string>();
  const merged: Envelope[] = [];
  for (const envelope of [...history, ...buffered]) {
    const identity = transcriptEntryKey(envelope);
    if (seen.has(identity)) continue;
    seen.add(identity);
    merged.push(envelope);
  }
  return merged.sort(compareTranscriptEnvelopes);
}

/** Mutable sidecar for the live single-envelope path. `source` proves that
 *  its key set describes the exact transcript currently being updated. */
export interface TranscriptIdentityIndex {
  source: Envelope[];
  keys: Set<string>;
}

export interface LiveTranscriptMerge {
  transcript: Envelope[];
  index: TranscriptIdentityIndex;
  accepted: boolean;
  usedFullMerge: boolean;
}

export function createTranscriptIdentityIndex(
  transcript: Envelope[],
): TranscriptIdentityIndex {
  return {
    source: transcript,
    keys: new Set(transcript.map(transcriptEntryKey)),
  };
}

/** Inserts one live envelope without rebuilding transcript identity state.
 *  A sidecar from another array is never trusted: full merge remains the
 *  authority for history/replay and every replacement path. */
export function mergeLiveTranscriptEntry(
  transcript: Envelope[],
  index: TranscriptIdentityIndex | undefined,
  envelope: Envelope,
): LiveTranscriptMerge {
  if (index === undefined || index.source !== transcript) {
    const merged = mergeTranscriptEntries(transcript, [envelope]);
    return {
      transcript: merged,
      index: createTranscriptIdentityIndex(merged),
      accepted: merged.length > transcript.length,
      usedFullMerge: true,
    };
  }

  const key = transcriptEntryKey(envelope);
  if (index.keys.has(key)) {
    return {
      transcript,
      index,
      accepted: false,
      usedFullMerge: false,
    };
  }

  let insertAt = transcript.length;
  if (
    transcript.length > 0 &&
    compareTranscriptEnvelopes(transcript[transcript.length - 1], envelope) > 0
  ) {
    let low = 0;
    let high = transcript.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (compareTranscriptEnvelopes(transcript[middle], envelope) <= 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    insertAt = low;
  }

  const next =
    insertAt === transcript.length
      ? [...transcript, envelope]
      : [...transcript.slice(0, insertAt), envelope, ...transcript.slice(insertAt)];
  index.keys.add(key);
  index.source = next;
  return {
    transcript: next,
    index,
    accepted: true,
    usedFullMerge: false,
  };
}

/** issue #304: incremental replacement for App.svelte's former
 *  `latestErrorKeyByAgent` $derived.by, which rescanned EVERY agent's
 *  WHOLE transcript backwards on every single `logs` replacement --
 *  catastrophic at scale (5 agents x 5000-entry history x 100ms receive
 *  tick: only 9 of 30 composer keystrokes completed before a 120s action
 *  timeout, vs. 30/30 on the pre-regression baseline; candidate A).
 *  `envelopeByAgent` is the newest is_error RESULT envelope
 *  seen per agent (not just its key), kept so noteIfNewestError below can
 *  compare a new candidate against it in O(1) without rescanning anything.
 *  `keyByAgent` is the public projection App.svelte's `unackedErrorKey`
 *  reads, unchanged in shape from the old derived's return value. */
export interface ErrorIndexState {
  readonly envelopeByAgent: Readonly<Record<string, Envelope>>;
  readonly keyByAgent: Readonly<Record<string, string>>;
}

export const EMPTY_ERROR_INDEX: ErrorIndexState = {
  envelopeByAgent: {},
  keyByAgent: {},
};

function findLatestErrorEnvelope(
  transcript: Envelope[],
): Envelope | undefined {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const envelope = transcript[i];
    if (envelope.type === "result" && resultOf(envelope)?.is_error) {
      return envelope;
    }
  }
  return undefined;
}

/** O(candidates.length), never rescans the rest of the agent's transcript.
 *  Use on every LIVE single-envelope arrival for one agent (onEnvelope,
 *  onHistoryReplayEnvelope) -- this is what makes the receive-tick path
 *  O(1) per envelope instead of O(total history length).
 *
 *  Compares by (ts, seq) only, via compareTranscriptEnvelopes -- the same
 *  key mergeTranscriptEntries sorts by, NOT the full transcriptEntryKey
 *  identity (which also carries agent_id/session_id/type/...). Two
 *  distinct entries can tie on (ts, seq) while differing elsewhere; when
 *  they do, mergeTranscriptEntries's STABLE sort keeps both and orders
 *  the later-arriving one last, so a tie here must favor the candidate
 *  (>= wins, not >) to agree with that ordering.
 *
 *  CONTRACT: callers must pass only candidates that mergeTranscriptEntries
 *  actually accepted into the transcript (e.g. `merged.length >
 *  previous.length` for a single-candidate call) -- a candidate the merge
 *  dropped as a duplicate must never reach here, or an is_error result
 *  that isn't really in the transcript gets recorded anyway (a phantom
 *  badge). This function only decides WHICH accepted candidate is
 *  newest; it does not itself know what merging accepted.
 *
 *  A later non-error candidate never clears an earlier cached error: this
 *  preserves the pre-#304-fix semantics exactly ("the newest IS_ERROR
 *  entry", not "is the newest entry an error"). */
export function noteIfNewestError(
  index: ErrorIndexState,
  agentId: string,
  candidates: Envelope[],
): ErrorIndexState {
  // A bare bracket read walks the prototype chain -- an agent_id equal to
  // an Object.prototype member name ("__proto__", "toString",
  // "constructor", ...; the wire agent_id charset does not exclude these,
  // see parseTasks's Object.create(null) fix below) would silently seed
  // `envelope` with an inherited non-Envelope value instead of undefined,
  // corrupting the compare below.
  let envelope = Object.prototype.hasOwnProperty.call(
    index.envelopeByAgent,
    agentId,
  )
    ? index.envelopeByAgent[agentId]
    : undefined;
  let changed = false;
  for (const candidate of candidates) {
    if (candidate.type !== "result" || !resultOf(candidate)?.is_error) {
      continue;
    }
    if (envelope && compareTranscriptEnvelopes(candidate, envelope) < 0) {
      continue;
    }
    envelope = candidate;
    changed = true;
  }
  if (!changed) return index;
  return {
    envelopeByAgent: { ...index.envelopeByAgent, [agentId]: envelope! },
    keyByAgent: {
      ...index.keyByAgent,
      [agentId]: transcriptEntryKey(envelope!),
    },
  };
}

/** O(transcript.length): full rescan for ONE agent. Use only at
 *  bulk-replace/removal sites (history join, resume reset, operator
 *  clear) where entries can be REMOVED or reordered, not appended --
 *  noteIfNewestError's O(1) incremental compare cannot detect a removal
 *  of the entry it is currently pointing at. Never call this on the live
 *  per-envelope path; it defeats the whole point of the incremental
 *  index. */
export function recomputeLatestError(
  index: ErrorIndexState,
  agentId: string,
  transcript: Envelope[],
): ErrorIndexState {
  const found = findLatestErrorEnvelope(transcript);
  if (found === undefined) return dropLatestError(index, agentId);
  return {
    envelopeByAgent: { ...index.envelopeByAgent, [agentId]: found },
    keyByAgent: { ...index.keyByAgent, [agentId]: transcriptEntryKey(found) },
  };
}

/** Removes an agent's entry entirely (agent_deleted, logout-scale reset
 *  handled by callers via EMPTY_ERROR_INDEX instead). No-op if absent. */
export function dropLatestError(
  index: ErrorIndexState,
  agentId: string,
): ErrorIndexState {
  // Same hasOwnProperty guard as noteIfNewestError above -- `in` also
  // walks the prototype chain, so this early-return would otherwise be
  // skipped for a magic-name agentId even when never actually stored.
  if (
    !Object.prototype.hasOwnProperty.call(index.envelopeByAgent, agentId) &&
    !Object.prototype.hasOwnProperty.call(index.keyByAgent, agentId)
  ) {
    return index;
  }
  const { [agentId]: _e, ...envelopeByAgent } = index.envelopeByAgent;
  const { [agentId]: _k, ...keyByAgent } = index.keyByAgent;
  return { envelopeByAgent, keyByAgent };
}

/** Reference implementation kept ONLY for the issue #304 differential
 *  test (App.svelte no longer uses this shape directly) -- the original
 *  full-rescan-of-everything algorithm that noteIfNewestError /
 *  recomputeLatestError above replace. Exists to prove the incremental
 *  index computes the exact same result across an arbitrary operation
 *  sequence, not to be used in production. */
export function referenceLatestErrorKeyByAgent(
  logs: Record<string, Envelope[]>,
): Record<string, string> {
  let result: Record<string, string> = {};
  for (const [agentId, transcript] of Object.entries(logs)) {
    const found = findLatestErrorEnvelope(transcript);
    // A bare bracket ASSIGNMENT here (`result[agentId] = ...`) would hit
    // the inherited `__proto__` accessor SETTER for that one magic
    // agentId instead of creating an own property (the setter no-ops for
    // a non-object/non-null value, silently dropping it) -- same class as
    // noteIfNewestError/dropLatestError above, different write form. The
    // object-literal computed-key spread used everywhere else in this
    // file is the safe form (`[[DefineOwnProperty]]`, never triggers the
    // setter).
    if (found) result = { ...result, [agentId]: transcriptEntryKey(found) };
  }
  return result;
}

/** States where the agent is executing and an interrupt (ESC equivalent,
 *  #51) could land work. idle / waiting_input / done / error /
 *  disconnected have nothing to interrupt. Single source of truth so the
 *  lobby card and the detail view stay in sync when states change. */
export const RUNNING_STATES: ReadonlySet<string> = new Set([
  "sending",
  "thinking",
  "tool_running",
  "waiting_permission",
  "waiting_question",
]);

/** States where terminating the agent is safe to do without a warning (#22):
 *  it is not mid-work, so nothing in flight is lost. Any other state prompts a
 *  confirm. Shared by the lobby card and the detail view. */
export const STOP_SAFE_STATES: ReadonlySet<string> = new Set([
  "idle",
  "waiting_input",
  "done",
]);

/** True when a disconnected agent's last launch was refused with
 *  `already_running`: its runner may still hold the old process, so the
 *  operator may end it (issue #1880). A launch still in progress answers the
 *  same, so the confirmation must not claim more. */
export function isProcessHeld(
  state: string,
  spawnError: string | null | undefined,
): boolean {
  return state === "disconnected" && spawnError === "already_running";
}

/** Recovers the owning host_id from a server-allocated agent_id
 *  (`<host_id>.<rand>`, ADR-0024 D3) so the operator can address `stop` to the
 *  right runner without the dashboard tracking host membership. The random
 *  suffix has no dots, so host_id is everything before the last dot. An
 *  agent_id with no dot (e.g. a manual wrapper not following the convention)
 *  yields itself; the stop is then a no-op as no runner owns it. */
export function hostIdFromAgentId(agentId: string): string {
  const lastDot = agentId.lastIndexOf(".");
  return lastDot > 0 ? agentId.slice(0, lastDot) : agentId;
}

/** Persona asset manifest served at GET /api/personas (ADR-0008). */
export interface SpriteEntry {
  /** Hash-versioned URL; safe to cache immutably. */
  url: string;
  /** Content hash, e.g. "sha256:<hex>". */
  hash: string;
}

export interface PersonaManifest {
  /** Changes whenever any sprite content changes (incremental sync). */
  version: string;
  personas: Record<string, { states: Record<string, SpriteEntry> }>;
}

export type PersonaManifestResult =
  | { kind: "ok"; manifest: PersonaManifest }
  | { kind: "unauthorized" }
  | { kind: "unavailable" };

export async function fetchPersonaManifest(
  base = "",
  signal?: AbortSignal,
): Promise<PersonaManifestResult> {
  try {
    const res = await fetch(`${base}/api/personas`, {
      credentials: "same-origin", cache: "no-store", ...(signal ? { signal } : {}),
    });
    if (res.status === 401) return { kind: "unauthorized" };
    if (!res.ok) return { kind: "unavailable" };
    const value: unknown = await res.json();
    if (!isPersonaManifest(value)) return { kind: "unavailable" };
    return { kind: "ok", manifest: value };
  } catch {
    return { kind: "unavailable" };
  }
}

function isPersonaManifest(value: unknown): value is PersonaManifest {
  const record = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (!record(value) || typeof value.version !== "string" || !record(value.personas)) return false;
  return Object.values(value.personas).every(entry =>
    record(entry) && record(entry.states) && Object.values(entry.states).every(sprite =>
      record(sprite) && typeof sprite.url === "string" && typeof sprite.hash === "string"));
}

/** Full persona pack detail served at GET /api/personas/:id (issue #232):
 *  every manifest.json field the schema defines, plus the full
 *  personality.md body. Static per-pack information, not an individual
 *  agent's state. Optional fields are simply absent, not null, when the
 *  pack's manifest.json omits them. */
export interface PersonaPackDetail {
  id: string;
  name: string;
  sprite_set: string;
  version: string;
  license: string;
  min_kaoiro_version: string;
  states: string[];
  description?: string;
  author?: string;
  homepage?: string;
  personality: string;
}

/** Fetches one persona pack's detail; null on any failure (unknown id,
 *  network error) so callers can show a fallback message. On-demand only —
 *  called when the operator opens the detail modal, not polled. */
export async function fetchPersonaPackDetail(
  personaId: string,
  base = "",
): Promise<PersonaPackDetail | null> {
  try {
    const res = await fetch(
      `${base}/api/personas/${encodeURIComponent(personaId)}`,
    );
    if (!res.ok) return null;
    return (await res.json()) as PersonaPackDetail;
  } catch {
    return null;
  }
}

/** Which login paths the login screen should offer (issue #65 / ADR-0042). */
export interface AuthMethods {
  /** The standalone launcher handles dashboard sign-in. */
  standalone?: boolean;
  token: boolean;
  oauth: string[];
}

/**
 * Fetches which auth methods this server offers. Null on any failure,
 * including a 404 from a pre-#65 server that has no `/session/auth-methods`
 * route, or a malformed body — callers should fall back to the pre-OAuth
 * default (token only).
 */
export async function fetchAuthMethods(
  base = "",
): Promise<AuthMethods | null> {
  try {
    const res = await fetch(`${base}/session/auth-methods`);
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    if (
      typeof body !== "object" ||
      body === null ||
      typeof (body as AuthMethods).token !== "boolean" ||
      !Array.isArray((body as AuthMethods).oauth) ||
      !(body as AuthMethods).oauth.every((p) => typeof p === "string") ||
      ((body as AuthMethods).standalone !== undefined &&
        typeof (body as AuthMethods).standalone !== "boolean")
    ) {
      return null;
    }
    return body as AuthMethods;
  } catch {
    return null;
  }
}

/** Value domain for a build_revision string (issue #218 round 2, ふじ MF-3
 *  差し戻し): either the literal "unknown" or a lowercase 40-hex-digit git
 *  SHA. Mirrors `KaoiroServer.BuildIdentity.valid_revision?/1` (server) and
 *  runner's own `BUILD_REVISION_RE` (build_info.ts) — kept as an
 *  independently-authored duplicate per this file's own plain-TS,
 *  no-workspace-dependency contract (see the module header comment); a
 *  malformed value must be dropped here rather than displayed as if it
 *  were a real revision (spoofing prevention, same posture as the
 *  `typeof` guards elsewhere in this file). */
const BUILD_REVISION_RE = /^[0-9a-f]{40}$/;

function isValidBuildRevision(value: unknown): value is string {
  return value === "unknown" || (typeof value === "string" && BUILD_REVISION_RE.test(value));
}

function isValidBuildChannel(value: unknown): value is "dev" | "release" {
  return value === "dev" || value === "release";
}

function isValidAntigravityCliVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    new TextEncoder().encode(value).byteLength <= 256
  );
}

function isConsistentBuildIdentity(
  revision: string,
  dirty: boolean,
  version: string,
  channel: "dev" | "release",
  branch?: unknown,
): boolean {
  return (
    hasValidBuildBranch(version, branch) &&
    (!isLandingBuildVersion(version) || (!dirty && revision !== "unknown")) &&
    (channel !== "release" ||
      (!dirty && revision !== "unknown" && version !== "unknown" && version !== "untagged"))
  );
}

/** Server's own build identity (issues #218/#288), served at GET /api/health.
 *  `build_version` / `build_channel` identify the lockstep CalVer project
 *  artifact; `build_channel` is a controlled `dev`/`release` value.
 *  `protocol_version` is ADR-0015's wire compatibility stamp — a
 *  DIFFERENT concept from `build_revision` (the git SHA the running image
 *  was built from); see HostInfo.build_revision's own doc for why the two
 *  are never conflated. `built_at` is deliberately absent — it is a
 *  runner-only diagnostic field (issue #218 round 2 advisory 2, ふじ 差し戻
 *  し), never part of the server's own identity response. */
export interface ServerHealth {
  status: string;
  build_version: string;
  build_channel: "dev" | "release";
  build_branch?: string;
  build_revision: string;
  build_dirty: boolean;
  protocol_version: string;
}

/**
 * Fetches the server's build identity; null on any failure (including a
 * pre-#218 server with no /api/health route, or a malformed field outside
 * BuildInfo's value domain). `cache: "no-store"` (issue #218 round 2 MF-4):
 * the caller re-fetches this on mount and on every channel (re)join, and a
 * cached response would keep reporting a pre-redeploy server identity after
 * the operator's own /api/health would answer differently.
 */
export async function fetchServerHealth(base = ""): Promise<ServerHealth | null> {
  try {
    const res = await fetch(`${base}/api/health`, { cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    if (
      typeof body !== "object" ||
      body === null ||
      typeof (body as ServerHealth).status !== "string" ||
      !isValidBuildVersion((body as ServerHealth).build_version) ||
      !isValidBuildChannel((body as ServerHealth).build_channel) ||
      !isValidBuildRevision((body as ServerHealth).build_revision) ||
      typeof (body as ServerHealth).build_dirty !== "boolean" ||
      !isConsistentBuildIdentity(
        (body as ServerHealth).build_revision,
        (body as ServerHealth).build_dirty,
        (body as ServerHealth).build_version,
        (body as ServerHealth).build_channel,
        (body as ServerHealth).build_branch,
      ) ||
      typeof (body as ServerHealth).protocol_version !== "string"
    ) {
      return null;
    }
    return body as ServerHealth;
  } catch {
    return null;
  }
}

/** Launch catalog of one engine (ADR-0032 F4bc), from the host's register
 *  payload. models reuses the ext.models entry shape (#54) so the launch
 *  cascade and the running-agent switcher share one renderer. */
export interface EngineCatalog {
  operations?: EngineCatalogEntry["operations"];
  launch_delivery_policy?: LaunchDeliveryPolicy | undefined;
  id: string;
  models: ModelOption[];
  /** Launch-time permission axes this engine offers as operator-selectable
   *  LaunchDialog controls (ADR-0033 F3, ADR-0057 F4c, round 2 SF-R2-4) —
   *  mirrors protocol/src/index.ts EngineCatalogEntry.launch_permission_axes.
   *  Absent = a pre-metadata runner; LaunchDialog falls back to its own
   *  engine-name allowlist (SANDBOX_AXIS_ENGINES). */
  launch_permission_axes?: {
    sandbox: boolean;
    approval: boolean;
  };
}

export function bundledEngine(id: string): boolean {
  return ["claude-code", "codex", "antigravity", "grok", "muse"].includes(id);
}

export function externalCatalog(host: HostInfo | undefined | null, id: string) {
  if (bundledEngine(id) || id === "claude" || !/^[a-z][a-z0-9-]{0,63}$/.test(id) ||
      !host?.capabilities?.includes(id)) return;
  const rows = host.engines?.filter(row => row.id === id);
  if (rows?.length !== 1) return;
  const row = rows[0]!;
  const ops = row.operations;
  if (ops?.version !== 1 || !["spawn", "resume", "enumerate_sessions",
    "refresh_engine_catalog"].every(key => !Object.hasOwn(ops, key) ||
      typeof ops[key as keyof typeof ops] === "boolean")) return;
  if (!row.models.every(m => m && typeof m.value === "string" && m.value !== "" &&
      typeof m.display_name === "string" && (m.effort_levels === undefined ||
        (Array.isArray(m.effort_levels) && m.effort_levels.length > 0 &&
          m.effort_levels.every(e => typeof e === "string" && e !== ""))))) return;
  if (new Set(row.models.map(m => m.value)).size !== row.models.length) return;
  return row;
}

/** A live host the operator can launch agents on (ADR-0023 / #22). Derived
 *  from the operator-only `hosts` push; viewers never receive it. */
export interface HostInfo {
  in_flight_defaults?: unknown;
  host_id: string;
  personas: Persona[];
  cwd_allowlist: string[];
  /** Engine kinds the host can run (ADR-0032 F4a): "claude-code" / "codex". */
  capabilities?: string[];
  /** Launch catalog per capability (ADR-0032 F4bc). */
  engines?: EngineCatalog[];
  /** Build identity (issue #218) — the full 40-char git SHA the runner's
   *  own artifact was built from ("unknown" when undeterminable), and
   *  whether that build had uncommitted changes. Absent = a pre-#218
   *  runner (no signal, not a claim of "unknown"). DISTINCT from ADR-0015's
   *  wire protocol `version` — this changes on every commit regardless of
   *  wire-shape compatibility. */
  build_revision?: string;
  build_dirty?: boolean;
  /** CalVer project version and channel from issue #288's runner register.
   *  Optional as a pair for pre-#288 runner compatibility. */
  build_version?: string;
  build_channel?: "dev" | "release";
  build_branch?: string;
  /** Current `agy --version` output; absent for older runners or failed
   *  probes. Informational only. */
  antigravity_cli_version?: string;
}

/** Operator launch request (案A, ADR-0024). The client sends only these; the
 *  server allocates agent_id and mints the per-agent token. */
export interface SpawnRequest {
  delivery_policy?: DeliveryPolicy;
  host_id: string;
  /** persona id, resolved server-side to the host's declared persona. */
  persona: string;
  cwd: string;
  /** Optional per-instance display name; overrides the persona's name for
   *  this agent only (not the agent_id). Empty/absent = the persona name. */
  name?: string;
  initial_prompt?: string;
  resume_session_id?: string;
  /** Engine to launch (ADR-0032 F4a); absent = claude-code. */
  engine?: string;
  /** Launch-time model / effort picks from the engine catalog cascade. */
  model?: string;
  effort?: string;
  /** Claude-only launch permission mode (ADR-0033 F4 追補, phase-15 D2).
   *  Rides SpawnRequest → server → SpawnMessage → runner → wrapper.
   *  Omitted = the server's PermissionModes store value is used on
   *  wrapper join (natural continuation for restore paths). Priority is
   *  "explicit spawn wins": when present, the server records it into the
   *  same store so the persisted value matches the operator's latest
   *  intent. Codex ignores this field (launch-fixed via sandbox). */
  permission_mode?:
    | "default"
    | "acceptEdits"
    | "plan"
    | "bypassPermissions"
    | "dontAsk"
    | "auto";
  /** Codex / Antigravity launch permission (ADR-0033 F3, ADR-0057 F4c):
   *  the sandbox axis and its network toggle. Codex pins approval to
   *  "never" and never sends it; Antigravity sends `approval` below. */
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  network_access?: boolean;
  /** Antigravity-only launch approval axis (ADR-0057 F4c). "on-failure" is
   *  deliberately excluded: this engine rejects it at spawn. Omitted =
   *  "on-request". */
  approval?: "untrusted" | "on-request" | "local" | "never";
  /** The room the new agent starts in (issue #1081). Omitted for the lobby,
   *  which is the absence of a membership; a present but unusable value is
   *  refused rather than quietly placed in the lobby. Resume paths keep the
   *  stored room and never carry this. */
  room_id?: string;
}

/** Outcome of a spawn, forwarded from the runner (operator-only). */
export interface SpawnResult {
  host_id: string;
  agent_id: string;
  ok: boolean;
  reason?: string;
}

/** Operator-facing conversation-list entry (issue #276, admin-only first
 *  cut). Wire shape from `ConversationStates.list_for_operator/1` — a
 *  closed tombstone reports `tokens` as `null` (dropped server-side at
 *  close), while `startedAt` is RETAINED across close (director decision
 *  A, issue #276 review follow-up) so a closed row still shows when it
 *  started. */
export interface ConversationSummary {
  conversationId: string;
  participants: string[];
  turns: number;
  tokens: number | null;
  status: "open" | "closed";
  startedAt: string;
  closeReason?: "peer_closed";
}

export type ConversationList = ConversationSummary[] & { incomplete: boolean };

export interface ConnectedClient {
  self: boolean;
  declaration: { name: string; version: string; features: string[] } | null;
}

function isConnectedClient(row: unknown): row is ConnectedClient {
  if (!policyObject(row) || typeof row.self !== "boolean") return false;
  const d = row.declaration;
  return d === null || (
    policyObject(d) && typeof d.name === "string" &&
    typeof d.version === "string" && Array.isArray(d.features) &&
    d.features.every((value) => typeof value === "string")
  );
}

/** Operator-facing user-list entry (issue #207). Wire shape from
 *  `Users.all_with_role/1` (id/kind/display_name/role) — the server
 *  handler REUSES that shape's IMPLEMENTATION (it matches exactly), but
 *  the decision that these 4 fields may cross this operator boundary
 *  was made independently of ADR-0021 F6-8's separate, agent-facing
 *  allow-list (`directory_request`'s `users` projection) — ADR-0021
 *  F6-1: agent disclosure and operator disclosure are independent
 *  decisions, not a shared allow-list. */
export interface UserSummary {
  id: string;
  kind: "user";
  displayName: string;
  role: "viewer" | "operator" | "admin";
}

/** Canonical persona joined server-side against the CURRENT PersonaAssets
 *  manifest (issue #209 D19) — never a stored snapshot. `name` /
 *  `sprite_set` are present when the pack still resolves; absent
 *  ("typed unresolved", issue #209 D21) when it does not — never a
 *  stale/guessed value. `spriteUrlFor` already treats a missing
 *  `sprite_set` as "no sprite, fall back to the CSS face", so this
 *  degrades through the existing rendering path with no special-casing
 *  needed at the call site. */
export interface DirectoryPersona {
  id: string;
  name?: string;
  sprite_set?: string;
}

/** One entry in the restart-surviving identity ledger (ADR-0030). The
 *  server pushes this on operator join alongside the AgentStates
 *  snapshot; the client merges it with live envelopes to render offline
 *  agents' tiles for the restore UI. `last_seen` is memory-only on the
 *  server and resets to null on server restart. `display_name` (issue
 *  #209 D19) is the label to SHOW — always present, independent of
 *  whether `persona` resolved. */
export interface DirectoryEntry {
  persona: DirectoryPersona;
  display_name: string;
  last_seen: number | null;
}

/** Server-owned recipient-local dispatch watermark (issue #237). */
export interface InterAgentDeliveryStatus {
  issued_seq: number;
  acked_seq: number;
  pending_since?: string;
  lost_count?: number;
  uncertain_count?: number;
  last_uncertain?: { at: string; incarnation: string; generation: string; delivery_seq: number; reason: string };
}

/** Build identity reported by a currently connected wrapper. The server
 * derives `agent_id` from the wrapper topic and sends only this artifact
 * identity to operator-capable dashboard sessions. */
export interface WrapperBuildInfo {
  build_version: string;
  build_channel: "dev" | "release";
  build_branch?: string;
  build_revision: string;
  build_dirty: boolean;
}

/** A resume candidate under a cwd (ADR-0014 F2; minimal metadata, T2). */
export interface RunnerSession {
  session_id: string;
  summary?: string;
  mtime?: string;
}

/** Resume candidates for a (host, cwd), forwarded from the runner's
 *  enumerate_sessions reply (operator-only, #22 phase-1). `engine` echoes
 *  the requested engine (ADR-0032 F8) so a stale reply for another engine
 *  is not offered. */
export interface RunnerSessions {
  host_id: string;
  cwd: string;
  sessions: RunnerSession[];
  engine?: string;
}

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

/** One question back about a question, and the agent's reply (issue #2053).
 *  The entry at index n is about revision n + 1. */
export interface OperatorExchange {
  text: string;
  reply?: string | null;
  delivery: "kept" | "handed_over" | "accepted" | "not_needed" | "impossible";
}

export interface OperatorQuestion {
  id: string; agent_id: string; room_name: string | null;
  revision: number; asked_at: string;
  content: {
    decision: string; background: string; recommendation: string;
    waiting: boolean; meanwhile: string;
    needed_by?: string; cost_of_change?: string;
    options?: { label: string; description: string }[];
    /** The question asks for the options in an order. */
    order?: true | null;
  };
  state: "open" | "answered" | "closed" | "withdrawn";
  delivery: "kept" | "handed_over" | "accepted" | "impossible" | null;
  withdraw_reason: string | null;
  answer: {
    option: number | null; comment: string | null;
    /** All option numbers, first to last. */
    order?: number[] | null;
  } | null;
  exchanges?: OperatorExchange[] | null;
  /** The matter of the room when the question was asked. Absent: none was
   *  open; `null`: the server could not find out. */
  matter?: { id: string; title: string | null } | null;
}

function isExchange(x: unknown): boolean {
  return policyObject(x) && typeof x.text === "string"
    && (x.reply == null || typeof x.reply === "string")
    && ["kept", "handed_over", "accepted", "not_needed", "impossible"]
      .some(d => d === x.delivery);
}

function isQuestion(q: unknown): q is OperatorQuestion {
  if (!policyObject(q) || !policyObject(q.content)) return false;
  const c = q.content;
  const text = (s: unknown) => typeof s === "string";
  return [q.id, q.agent_id, q.asked_at, c.decision, c.background,
    c.recommendation, c.meanwhile].every(text) && Number.isInteger(q.revision)
    && typeof c.waiting === "boolean"
    && (q.exchanges == null ||
      (Array.isArray(q.exchanges) && q.exchanges.every(isExchange)))
    && [c.needed_by, c.cost_of_change, q.room_name, q.withdraw_reason]
      .every(s => s == null || text(s))
    && (c.options === undefined || (Array.isArray(c.options) &&
      c.options.every(o => policyObject(o) && text(o.label) && text(o.description))))
    && (c.order == null || (c.order === true && Array.isArray(c.options)))
    && (q.matter == null || (policyObject(q.matter) && text(q.matter.id)
      && (q.matter.title === null || text(q.matter.title))))
    && (q.state === "answered" ? policyObject(q.answer)
      && (q.answer.comment === null || text(q.answer.comment))
      && (q.answer.option === null || Number.isInteger(q.answer.option))
      && (q.answer.order == null || (Array.isArray(q.answer.order)
        && q.answer.order.every(Number.isInteger)))
      && ["kept", "handed_over", "accepted", "impossible"].some(d => d === q.delivery)
      : q.answer === null && q.delivery === null &&
        (q.state === "open" || q.state === "closed" || q.state === "withdrawn"));
}

export interface KaoiroHandlers {
  onQuestionJoin?: (supported: boolean, askBack?: boolean) => void;
  onQuestionSnapshot?: (rows: OperatorQuestion[] | null) => void;
  onQuestionChange?: (row: OperatorQuestion, removed: string[]) => void;
  /** Whether this join reads matters and state sheets (issue #2092). */
  onSheetJoin?: (supported: boolean) => void;
  onSheetMatters?: (matters: SheetMatter[] | null) => void;
  onSheetSnapshot?: (snapshot: SheetSnapshot) => void;
  onSheetChange?: (change: SheetChange) => void;
  onPanelChange?: (change: PanelChange) => void;
  onSheetFailure?: (failure: SheetFailure) => void;
  onSheetReset?: () => void;
  onStatus: (status: ConnectionStatus) => void;
  /** The lobby channel completed a join — the opening edge of the
   *  "join → this connection's `history` push" window (ADR-0051 D4 step 1).
   *  Fires again on every Phoenix rejoin, because the join push's receive
   *  hooks survive `resend()`. Distinct from `onStatus("connected")`, which
   *  reports the TRANSPORT: a socket can open before the channel joins, and
   *  the buffer's window is the channel's, not the socket's. */
  onJoined?: () => void;
  /** The lobby join in use has ended or is about to be replaced: socket or
   *  channel down, a rebuild, or a new join reply (before onJoined). What
   *  was answered on it no longer describes the present. */
  onJoinEnded?: () => void;
  onClientListSupport?: (available: boolean) => void;
  onDeliveryPolicyControl?: (available: boolean) => void;
  onDeliveryPolicyChanged?: (agentId: string, view: DeliveryPolicyView) => void;
  /** Full re-sync; replaces all known agents (last-write-wins). */
  onSnapshot: (agents: Record<string, Envelope>) => void;
  /** Whether the bounded agent wire projection omitted entries on this join. */
  onSnapshotIncomplete?: (incomplete: boolean) => void;
  /** Active subagent/workflow task snapshot (nested {@link TaskTable}),
   *  pushed once alongside the AgentStates snapshot on join (ADR-0048
   *  F3, issue #170). Operator-only: the server sends an empty map for a
   *  `:viewer` role join — the same server-gate path as `hosts`/`log`/
   *  `result`, not a fail-closed special case (N3, クロエ 2026-08-09) —
   *  so this is a no-op there. Absent when the caller does not track
   *  tasks. */
  onTaskSnapshot?: (tasks: TaskTable) => void;
  onDeliverySnapshot?: (deliveries: Record<string, InterAgentDeliveryStatus>) => void;
  /** Whether the bounded delivery projection omitted watermarks on this join. */
  onDeliverySnapshotIncomplete?: (incomplete: boolean) => void;
  onDeliveryStatus?: (agentId: string, status: InterAgentDeliveryStatus | null) => void;
  /** Every agent's committed status line, pushed right after the join
   *  snapshot frames (issue 482). A viewer receives only agents in its own
   *  snapshot. `incomplete` means the server could not vouch for the whole
   *  set: an agent absent from `rows` is then unknown, not unset. */
  onStatusLineSnapshot?: (
    rows: Record<string, StatusLineRow>,
    incomplete: boolean,
  ) => void;
  /** One agent's line changed (or was cleared, as a stamped row). */
  onStatusLine?: (agentId: string, row: StatusLineRow) => void;
  onActionMarkerSnapshot?: (
    rows: Map<string, ActionMarker[]>,
    requests: Map<string, ActionRequest[]>,
  ) => void;
  onActionMarkerChange?: (
    agentId: string, rows: ActionMarker[], raisedId: string | undefined,
    requests: ActionRequest[],
  ) => void;
  onActionMarkerUnavailable?: () => void;
  /** The marker capabilities of each lobby join. `clear` is false for a server
   *  that cannot clear one marker on request. */
  onActionMarkerJoin?: (supported: boolean, clear: boolean) => void;
  /** The rooms and who is in them, pushed after the join and after every
   *  room change (issue #537). Not pushed at join while the server cannot read
   *  its rooms, nor by an older server: no call then means unknown. */
  onRoomsSnapshot?: (snapshot: RoomsSnapshot) => void;
  /** The open conversations this role may see, pushed at the join and when they
   *  change (issue #536). An older server never pushes it. */
  onOpenConversations?: (conversations: OpenConversations) => void;
  /** The change-log retention in force. Operator-only. */
  onStatusLineSettings?: (settings: StatusLineSettings) => void;
  /** Current wrapper artifact identities, sent only to operators/admins. */
  onWrapperBuildInfoSnapshot?: (
    infos: Record<string, WrapperBuildInfo>,
    incomplete?: boolean,
  ) => void;
  /** Live wrapper identity update; null means that wrapper disconnected. */
  onWrapperBuildInfo?: (agentId: string, info: WrapperBuildInfo | null) => void;
  /** Single-agent update (any envelope type; caller routes by type). */
  onEnvelope: (envelope: Envelope) => void;
  /** Reply-log history per agent (operator-only, ADR-0012); pushed once
   *  on join, chronological. Absent for viewers. `histories` is keyed by
   *  pane: the server already put each IA on both the sender's and the
   *  receiver's pane and applied the watermark filter, so the client
   *  merges it as is and never copies rows between panes. `clearWatermarks`
   *  (issue #106): agent_id => ISO-8601 UTC ts of that agent's most
   *  recent operator `clear_history`; today display-only (server owns
   *  the filter). Empty map on legacy servers or when no clears exist. */
  onHistory?: (
    histories: Record<string, Envelope[]>,
    clearWatermarks: Record<string, string>,
    projectionEpoch?: string,
    incomplete?: boolean,
  ) => void;
  /** A past-session log purge (issue #48): the named agent's transcript
   *  should drop every line outside `sessionId`. `clearWatermark`
   *  (issue #106): the ts the server stamped for this clear so the
   *  client can update its local watermark map for future fan-outs
   *  (undefined on legacy servers). Operator-only. */
  onHistoryCleared?: (
    agentId: string,
    sessionId: string,
    clearWatermark?: string,
  ) => void;
  /** A transcript projection reset used only by resume replay. It clears the
   *  pane, inter-agent rows included, which the replay restores through
   *  `replay_ia`; `/new` and `/clear` leave the projection intact.
   *  Operator-only. */
  onHistoryReset?: (agentId: string, replayId?: string) => void;
  /** Deterministic end boundary for the resume replay paired by replay_id. */
  onHistoryReplayComplete?: (agentId: string, replayId: string) => void;
  /** One inter-agent row restored from a wrapper's sidecar, addressed to
   *  exactly ONE pane (ADR-0051 D3-3 追補 / ふじ 30-10 must-fix M2). The
   *  server chose `paneAgentId` from the replaying wrapper's channel topic,
   *  so unlike an ordinary `envelope` this must NOT be fanned out across
   *  `agent_id ∪ payload.to` — doing so puts the row in a pane a reload
   *  would not show it in. Operator-only. */
  onHistoryReplayEnvelope?: (paneAgentId: string, envelope: Envelope) => void;
  /** A disconnected agent was removed (issue #14): drop it from the grid.
   *  Operator-only. */
  onAgentDeleted?: (agentId: string) => void;
  /** Live launchable hosts (#22); pushed on join and on every host
   *  register/drop. Operator-only — its arrival also marks this client an
   *  operator (viewers never receive it). */
  onHosts?: (hosts: HostInfo[], incomplete?: boolean, warnings?: string[] | null) => void;
  /** Restart-surviving identity ledger (ADR-0030); pushed once on
   *  operator join. Every known agent_id maps to its persona and a
   *  last_seen hint. Merged with the AgentStates snapshot on the client
   *  to surface offline agents for the restore UI. Operator-only. */
  onDirectory?: (entries: Record<string, DirectoryEntry>, incomplete?: boolean) => void;
  /** A spawn outcome forwarded from the runner (#22). Operator-only. */
  onSpawnResult?: (result: SpawnResult) => void;
  /** Resume candidates for a (host, cwd), in reply to enumerateSessions
   *  (#22 phase-1). Operator-only. */
  onSessions?: (result: RunnerSessions) => void;
  /** Wrapper rejected an individual upload (file-upload spec / ADR-0025).
   *  Operator-only. Forwarded from the envelope stream as a convenience. */
  onAttachRejected?: (payload: AttachRejectedPayload) => void;
  /** Wrapper rejected a whole instruction (file-upload spec / ADR-0025).
   *  Operator-only. Forwarded from the envelope stream as a convenience. */
  onInstructionRejected?: (payload: InstructionRejectedPayload) => void;
  /** Session-reset lifecycle broadcasts (ADR-0036 F7, phase-17 17-9).
   *  All three are operator-only (payloads carry session identifiers,
   *  gated in AgentsChannel.handle_out). `started` fires on lock
   *  acquire, `completed` on the fresh wrapper's channel join,
   *  `failed` on any rejection (invalid mode / busy / rollback etc.). */
  onSessionResetStarted?: (payload: SessionResetStartedPayload) => void;
  onSessionResetCompleted?: (payload: SessionResetCompletedPayload) => void;
  onSessionResetFailed?: (payload: SessionResetFailedPayload) => void;
  /** Engine-catalog probe outcome (Option E, ADR-0039). Correlates with
   *  a prior refreshEngineCatalog() by `request_id`. Operator-only. The
   *  refreshed catalog itself arrives via the paired `hosts` broadcast on
   *  success — this event only carries the completion signal + toast
   *  material (models_count on ok=true, closed-vocab reason on ok=false). */
  onCatalogResult?: (result: EngineCatalogResult) => void;
}

/** Client mirror of protocol/src/index.ts EngineCatalogResult. Kept as a
 *  plain interface so protocol.ts stays runtime-free. */
export interface EngineCatalogResult {
  host_id: string;
  engine: string;
  request_id: string;
  ok: boolean;
  reason?: string;
  models_count?: number;
}

/** Client mirror of protocol/src/index.ts RefreshModelsResult (ADR-0039
 *  F9 v2). Payload of a `type: "refresh_models_result"` envelope. */
export interface RefreshModelsResult {
  agent_id: string;
  request_id: string;
  ok: boolean;
  reason?: string;
  models_count?: number;
}

/** ADR-0036 F7 broadcast payloads (client view). `previous_session_id` /
 *  `to_session_id` are optional; the server omits them per protocol type
 *  when absent (fresh spawn edge / lazy采番 / failure branches). */
export interface SessionResetStartedPayload {
  request_id: string;
  agent_id: string;
  mode: SessionResetMode;
  /** Operator-only (the broadcast is role gated, ADR-0021). Nothing renders
   *  it yet; the parser keeps it so the field is not silently dropped and a
   *  later UI does not have to re-derive it. An unrecognised value falls
   *  back to `operator` — the pre-ADR-0043 meaning of a payload without the
   *  field — rather than discarding the whole event, which would leave the
   *  composer disabled with no matching Completed. */
  origin: SessionResetOrigin;
  previous_session_id?: string;
  /** `agent_self` and `director` only, and only when the agent supplied one. */
  reason?: string;
  /** `director` only (issue #677): the requesting agent and the work grant
   *  that authorized it. Kept only in its full valid shape. */
  requested_by?: { kind: "agent"; id: string };
  work_id?: string;
}

/** The sentence the dashboard shows next to a reset that a director started
 *  (issue #677); null for every other origin. `nameOf` resolves an agent id
 *  to its display name. A `director` payload whose attribution did not
 *  survive parsing still says a director asked. */
export function describeResetRequester(
  payload: Pick<SessionResetStartedPayload, "origin" | "requested_by" | "work_id">,
  nameOf: (agentId: string) => string,
): string | null {
  if (payload.origin !== "director") return null;
  const who =
    payload.requested_by === undefined
      ? "director"
      : `director ${nameOf(payload.requested_by.id)}`;
  const work = payload.work_id === undefined ? "" : ` (work ${payload.work_id})`;
  return msg().protocol.resetRequestedBy({ requester: `${who}${work}` });
}

export interface SessionResetCompletedPayload {
  request_id: string;
  agent_id: string;
  mode: SessionResetMode;
  previous_session_id?: string;
  to_session_id: string | null;
  /** `/clear` only (ADR-0036 F3 復元, 2026-07-24): ISO ts of the pane's
   *  fresh IA visibility cutoff. Absent for `/new` completions. Let the
   *  live client update its per-agent watermark map without a reload. */
  clear_watermark?: string;
}

export interface SessionResetFailedPayload {
  request_id: string;
  agent_id: string;
  mode: SessionResetMode;
  reason: SessionResetErrorReason;
  /** Present only when `reason === "permission_ceiling_conflict"` (issue
   *  #397): one entry per axis to narrow before the reset can succeed. */
  ceiling_conflict?: PermissionCeilingConflictAxis[];
}

export interface KaoiroConnection {
  setDeliveryPolicy: (agentId: string, policy: DeliveryPolicy, expectedRevision: number) => Promise<DeliveryPolicyAccepted>;
  getDeliveryPolicy: (agentId: string) => Promise<DeliveryPolicyView>;
  getRestoreCwd: (agentId: string) => Promise<string | null>;
  disconnect: () => void;
  /** Force-cycles the Phoenix socket: disconnect then reconnect (issue
   *  #119). Use when the tab or network reappears in a state where
   *  Phoenix's built-in reconnect timer never fired — macOS sleep resume
   *  can drop the WebSocket without a close event, leaving Phoenix stuck.
   *  Phoenix's `socket.disconnect(cb)` first clears its internal reconnect
   *  timers, then closes the WS, then invokes the callback; `socket.connect()`
   *  from that callback opens a fresh WS and Phoenix auto-rejoins every
   *  already-joined channel. Safe to call repeatedly — Phoenix's connect()
   *  is a no-op when a connection is already in-flight, so no duplicate
   *  socket is created. */
  reconnect: () => void;
  /** Informs the connection that the browser has regained network access.
   *  Resets ticket-mint backoff and immediately retries a ticket request that
   *  was waiting for its retry timer; it never cycles a healthy transport. */
  notifyOnline: () => void;
  /** Sends an operator instruction; rejects on server refusal
   * (forbidden / unknown_agent), with INSTRUCTION_NOT_CONNECTED when the
   * channel is not joined (nothing was pushed), or with
   * INSTRUCTION_UNCONFIRMED when the pushed instruction got no reply in
   * time. `attachmentIds` references
   * uploads previously sent through uploadFile / attach* (file-upload spec
   * / ADR-0025); the wrapper resolves each id to the corresponding bytes. */
  sendInstruction: (
    agentId: string,
    text: string,
    attachmentIds?: string[],
  ) => Promise<void>;
  /** Clears one manual action marker. Resolves on server accept; the list
   *  changes through `action_marker_changed`. Rejects with
   *  `unknown_action_marker` when it is no longer open under that id. */
  clearActionMarker: (agentId: string, id: string) => Promise<void>;
  /** `order` is sent only for a question that asks for one. */
  answerOperatorQuestion: (
    question: OperatorQuestion, option: number, comment: string,
    order?: number[],
  ) => Promise<{ question?: OperatorQuestion; reason?: string }>;
  /** Asks back about an open question without deciding it (issue #2053). */
  askBackOperatorQuestion: (
    question: OperatorQuestion, comment: string,
  ) => Promise<{ question?: OperatorQuestion; reason?: string }>;
  /** Asks for a room's sheet; the rows arrive as `onSheetSnapshot` with the
   *  same request id. Resolves when the server accepts the request. */
  readStateSheet: (roomId: string, requestId: string) => Promise<void>;
  /** Answers a pending permission_request; rejects like sendInstruction. */
  sendPermissionDecision: (
    agentId: string,
    requestId: string,
    allow: boolean,
    remember?: string,
  ) => Promise<void>;
  /** Answers a pending question_request (AskUserQuestion, ADR-0027); rejects
   *  like sendInstruction. `answers` is keyed by question text; `cancelled`
   *  dismisses the question (deny). */
  sendQuestionResponse: (
    agentId: string,
    requestId: string,
    answers: Record<string, string>,
    cancelled?: boolean,
  ) => Promise<void>;
  /** Interrupts the agent's current turn (#51, ESC equivalent); rejects
   * like sendInstruction (forbidden / unknown_agent / timeout). The
   * wrapper handles a stale interrupt as a no-op. */
  sendInterrupt: (agentId: string) => Promise<void>;
  /** Switches the model for the agent's subsequent turns (#54); rejects like
   * sendInstruction (forbidden / unknown_agent / timeout). `model` is a
   * `value` from ext.models. */
  setModel: (agentId: string, model: string) => Promise<void>;
  /** Switches the reasoning effort for the agent's subsequent turns (#54);
   * rejects like sendInstruction. `effort` is a level from a model's
   * effort_levels (low..max). */
  setEffort: (agentId: string, effort: string) => Promise<void>;
  /** Manually re-triggers the wrapper's supportedModels() catalog fetch
   * (ADR-0037 F6, phase-18-5 + ADR-0039 F9 v2 = 藤 review D2a). Resets
   * the wrapper's retry counter and succeeded cache so the fetch runs
   * even after the auto-retry cap. The returned promise resolves with the
   * wrapper's paired `refresh_models_result` envelope (correlated by
   * request_id), or rejects on server ack failure / transport disconnect
   * / client-side timeout. Claude-only — the codex adapter has no
   * handler for this control (catalog is static per ADR-0035). The
   * refreshed catalog surfaces via the wrapper's paired state_change
   * (ext.models) BEFORE this promise settles. */
  refreshModels: (agentId: string) => Promise<RefreshModelsResult>;
  /** Requests the runner to freshen its (host, engine) launch-catalog
   * cache and re-register (Option E, ADR-0039). `force=true` bypasses the
   * runner's TTL check (LaunchDialog manual button); `force=false`/omitted
   * lets the runner skip the probe when its cache is still fresh. The
   * returned promise resolves with the full EngineCatalogResult once the
   * runner's paired `catalog_result` arrives (correlated by request_id),
   * or rejects if the server ack fails, the transport disconnects before
   * the result arrives, or the client-side wait times out. The refreshed
   * catalog itself arrives separately via a `hosts` broadcast on success.
   * Bundled engines with a live catalog are Claude and Codex (ADR-0083);
   * the runner replies `unsupported_engine` for the others. */
  refreshEngineCatalog: (
    hostId: string,
    engine: string,
    force?: boolean,
  ) => Promise<EngineCatalogResult>;
  /** Switches the SDK permission mode for the agent's subsequent turns
   * (#58); the server also persists the pick so the wrapper restores it
   * on next start. `mode` must be a closed-enum PermissionMode value. */
  setPermissionMode: (agentId: string, mode: string) => Promise<void>;
  /** An agent's status line change log, newest first, with the full texts
   *  (issue 482). Open to every role; the server answers `unknown_agent` for
   *  an agent the caller may not see, the same for a hidden and a nonexistent
   *  id. Rejects with the server's reason (`unknown_agent`,
   *  `status_line_unavailable`, ...), `timeout` or `error`. */
  fetchStatusLineHistory: (agentId: string) => Promise<StatusLineHistoryEntry[]>;
  /** Sets how many entries each agent's change log keeps (issue 482).
   *  Operator-only; rejects with `invalid_status_line_retention` outside the
   *  server's bounds. The effective value comes back as a
   *  `status_line_settings` push, so every open dashboard agrees. */
  setStatusLineRetention: (retention: number) => Promise<void>;
  clearStatusLine: (agentId: string) => Promise<void>;
  /** Requests a sandbox / network_access change for the agent's NEXT
   *  execution (issue #305); the running turn keeps its own configuration.
   *  Rejects with a `SetPermissionErrorReason` message on server refusal.
   *  Resolves with the saved request's ack, or null when the server's
   *  reply body is absent/malformed — the authoritative state still
   *  arrives as ext.permission_control, so a missing ack only forfeits
   *  the stale-render guard. */
  setPermission: (
    agentId: string,
    patch: SetPermissionPatch,
  ) => Promise<SetPermissionAck | null>;
  /** Renames the agent's `display_name` while it is running (issue #187
   *  段階3 unit B, wire vocabulary revised issue #209 D23 — `persona`
   *  canonical data is never touched by this call); rejects like
   *  sendInstruction, plus `invalid_name` (server-side trim/64-grapheme/
   *  control-char rejection) and `revision_exhausted` (fail-closed
   *  wire-domain ceiling, `AgentDirectory.rename/2`). `name` is sent
   *  as-is — this client does NOT re-validate it, matching the
   *  server-authoritative-only decision already made for LaunchDialog's
   *  spawn-time name field. The resolved `{ display_name, revision }`
   *  reply is intentionally NOT surfaced here: the display update itself
   *  arrives through the agent's own next envelope (a live wrapper
   *  re-emits `state_change` immediately after applying the sync) or,
   *  for a disconnected/directory-only agent, through the next
   *  `directory` broadcast — this call's resolution only confirms the
   *  server accepted the write. */
  renameAgent: (agentId: string, name: string) => Promise<void>;
  /** Purges the agent's past-session reply log (issue #48); rejects like
   * sendInstruction (forbidden / unknown_agent / no_current_session). */
  clearHistory: (agentId: string) => Promise<void>;
  /** Removes a disconnected agent (issue #14); rejects like
   * sendInstruction (forbidden / unknown_agent / not_disconnected). */
  deleteAgent: (agentId: string) => Promise<void>;
  /** Terminates the running wrapper (#22): the runner that owns the agent
   * kills its process; the agent then goes `disconnected`. The host is
   * derived from the agent_id (hostIdFromAgentId). A no-op for an agent no
   * runner owns. Rejects like sendInstruction (forbidden / timeout). */
  stop: (agentId: string) => Promise<void>;
  /** Restarts the running wrapper (issue #176): the runner that owns the
   * agent ends its process and launches it again, resuming the session when
   * it can. Resolves when the server has relayed the request, which does not
   * prove a restart. Rejects with RESTART_NOT_CONNECTED when nothing was
   * pushed, with RESTART_UNCONFIRMED when the pushed request got no reply in
   * time (it may have been relayed), and otherwise with the reason of the
   * server's refusal (forbidden / agent_busy / agent_not_owned). */
  restart: (agentId: string) => Promise<void>;
  /** Restores a disconnected agent (#22, ADR-0014「復帰」): the server
   * re-spawns the SAME agent_id with resume from its recorded session
   * pointer, so the agent comes back with its face / mood / conversation.
   * Rejects with `no_session` when no resumable pointer (session_id + cwd)
   * was recorded, `unknown_agent` when the agent is not known. */
  restore: (agentId: string) => Promise<void>;
  /** Swaps a running agent to a different resume session_id under its
   * current cwd (ADR-0014, resume-swap). The wrapper is cycled (kill +
   * relaunch) so the new session takes effect; a disconnected agent takes
   * the same path as restore but with the operator-picked session_id.
   * The client picks `sessionId` from `enumerateSessions` under the agent's
   * cwd. Rejects like sendInstruction plus `invalid_session_id` /
   * `missing_session_id`. */
  resumeSession: (agentId: string, sessionId: string) => Promise<void>;
  /** Session-reset control (ADR-0036 F1, phase-17 17-8). Operator-only.
   *  Resolves on server accept; the completion / failure arrives via
   *  the onSessionResetCompleted / _Failed handlers. Rejects like
   *  sendInstruction plus the closed reset vocabulary (agent_busy /
   *  unsupported_session_reset / session_reset_pending / invalid_mode). */
  sendSessionReset: (
    agentId: string,
    mode: SessionResetMode,
  ) => Promise<void>;
  /** Requests a spawn (#22, 案A); resolves with the server-allocated
   * agent_id. Rejects like sendInstruction (forbidden / unknown_host /
   * unknown_persona / cwd_not_allowed). The eventual launch outcome
   * arrives separately via onSpawnResult. */
  /** `roomId` is the room the server placed the agent in — `"lobby"` when
   *  none was named. It is ABSENT from a server that ignores `room_id`,
   *  which is how a client detects that its choice was dropped (issue
   *  #1081). The bundled dashboard does not compare it: it always runs the
   *  same version as its server, so the field is there for other clients. */
  spawn: (request: SpawnRequest) => Promise<{ agentId: string; roomId?: string }>;
  /** LaunchDialog persona-scoped effort default (issue #88): resolves with
   *  a `persona_id => effort` map computed server-side from a read-time
   *  join of AgentDirectory and SessionPointers (no new store). Entries are
   *  defensively parsed — a malformed persona_id/effort pair is dropped
   *  without discarding the rest of the map. Rejects on forbidden /
   *  transport disconnect / timeout; the caller (LaunchDialog) must fall
   *  back to the model's own default_effort rather than block launch on
   *  this failing. */
  getLaunchDefaults: () => Promise<Record<string, string>>;
  /** Operator-facing conversation list (issue #276, admin-only first
   *  cut). Pure read-time query mirroring getLaunchDefaults — no push
   *  event, the caller re-fetches on demand. Entries are defensively
   *  parsed (a malformed entry is dropped, not the whole list). Rejects
   *  on forbidden / transport disconnect / timeout. */
  listConversations: (scope?: "room_cleanup") => Promise<ConversationList>;
  listSessionEvents: (agentId: string) => Promise<SessionLifecycleEventList>;
  /** Manual conversation close (issue #276): rides the same tombstone +
   *  conversation_closed notification every hard-limit/GC closure
   *  already uses — no new termination path. Resolves on server accept.
   *  Rejects on forbidden / conversation_closed (idempotent double-close)
   *  / unknown_conversation_id / transport disconnect / timeout; the
   *  caller must re-fetch listConversations() to see the updated status
   *  either way (no separate push). */
  closeConversation: (conversationId: string) => Promise<void>;
  /** Room management (issue #537), operator-only; the server gates each call.
   *  A refusal rejects with `Error(<server code>)`, a missing answer with
   *  `timeout`, an unreadable answer with `invalid_reply`. The new state
   *  arrives as `rooms_snapshot`, not in the reply. */
  createRoom: (name: string) => Promise<Room>;
  setRoomRepresentative: (roomId: string, agentId: string | null) => Promise<void>;
  renameRoom: (roomId: string, name: string) => Promise<Room>;
  deleteRoom: (roomId: string) => Promise<RoomChangeResult>;
  moveAgent: (agentId: string, roomId: string) => Promise<RoomChangeResult>;
  /** An advisory count of the conversations the change would close now. */
  previewRoomMove: (agentId: string, roomId: string) => Promise<RoomPreview>;
  previewRoomDelete: (roomId: string) => Promise<RoomPreview>;
  /** Operator-facing user list (issue #207). Pure read-time query
   *  mirroring listConversations — no push event, the caller re-fetches
   *  on demand. Entries are defensively parsed (a malformed entry is
   *  dropped, not the whole list). Rejects on forbidden / transport
   *  disconnect / timeout. */
  listUsers: () => Promise<UserSummary[]>;
  listClients: () => Promise<ConnectedClient[]>;
  /** Renames a user's `display_name` (server API from issue #187 段階3;
   *  dashboard access added by issue #207). Operator-only, any existing
   *  user — no self-service distinction (director's Q1 判定, issue #187
   *  段階3). Rejects like sendInstruction, plus `unknown_user` /
   *  `invalid_name`. The resolved entry is NOT surfaced here, same as
   *  renameAgent — the caller re-fetches listUsers() to see the updated
   *  name (issue #207 design decision: same refresh-on-mutation contract
   *  closeConversation already uses). */
  renameUser: (userId: string, name: string) => Promise<void>;
  /** Requests the resume candidates under (host, cwd) (#22 phase-1);
   * resolves when the server accepts the relay. The candidate list arrives
   * separately via onSessions. Rejects like sendInstruction. */
  enumerateSessions: (
    hostId: string,
    cwd: string,
    engine?: string,
  ) => Promise<void>;
  /** Same as `enumerateSessions` but resolves cwd server-side from the
   *  agent's SessionPointer (seeded at spawn). Use from the detail view
   *  where cwd may not yet ride on `envelope.ext.cwd`. Reject reasons
   *  include `no_session` (pointer unknown for this agent). */
  enumerateAgentSessions: (agentId: string) => Promise<void>;
  /** Uploads a File using attach_open / attach_chunk* / attach_close
   *  (file-upload spec / ADR-0025). Resolves with the upload_id once
   *  attach_close acks. Reject from the wrapper arrives asynchronously
   *  via onAttachRejected with the same upload_id.
   *
   *  `onProgress`, when provided, fires after each attach_chunk push with
   *  (uploaded_chunks, total_chunks). Chunk granularity (64 KB by spec /
   *  ADR-0025 F14) is fine enough for per-upload UI without per-byte
   *  bookkeeping. The bar may briefly flash 100% before attach_close
   *  resolves — the caller decides how to render that boundary. */
  uploadFile: (
    agentId: string,
    file: File,
    onProgress?: (uploaded: number, total: number) => void,
  ) => Promise<string>;
  /** Lower-level attach primitives — exposed mainly for tests and unusual
   *  upload patterns (the high-level uploadFile orchestrates them). */
  attachOpen: (agentId: string, meta: AttachOpenMeta) => Promise<void>;
  attachChunk: (data: ArrayBuffer) => void;
  attachClose: (agentId: string, uploadId: string) => Promise<void>;
}

export interface ConnectOptions {
  /** User token (ADR-0011); resolved server-side to viewer/operator. */
  token?: string;
  /** Short-lived WS ticket fetched from the auth cookie (ADR-0013) — the
   *  reload path, where the token is not in the URL. */
  ticket?: string;
  /** Reissues the short-lived WS ticket before every reconnect. A returned
   *  `unauthorized` is terminal: the httpOnly session cookie has expired or
   *  been revoked. Rejections represent transient failures (offline/server
   *  unavailable) and are retried without opening a socket with the stale
   *  ticket. */
  refreshTicket?: (signal: AbortSignal) => Promise<TicketRefreshResult>;
  /** Called exactly once when refreshTicket reports `unauthorized`. The UI
   *  owns the resulting session teardown / login-form transition. */
  onTicketRefreshUnauthorized?: () => void;
  /** Test-only: WebSocket-compatible transport class handed to Phoenix
   *  Socket (issue #119 regression tests). Production leaves this undefined
   *  and Phoenix falls through to global.WebSocket. Typed as `unknown`
   *  because Phoenix's own transport option is untyped. */
  transport?: unknown;
  /** Test-only: shortened Phoenix heartbeat interval (ms) so tests can
   *  exercise the heartbeatTimeout path in bounded wall-clock (issue
   *  #119). Production leaves this undefined and Phoenix defaults to
   *  30000. */
  heartbeatIntervalMs?: number;
  /** Test-only override for the HTTP ticket-mint deadline. Production uses
   *  TICKET_REFRESH_TIMEOUT_MS, deliberately far below the ticket's 30 s
   *  server TTL so a stalled proxy cannot keep reconnect gated forever. */
  ticketRefreshTimeoutMs?: number;
}

/** Result of renewing the cookie-backed, short-lived WebSocket ticket. */
export type TicketRefreshResult =
  | { kind: "ok"; ticket: string }
  | { kind: "unauthorized" };

/** A ticket request must fail well before the server's 30-second ticket TTL. */
export const TICKET_REFRESH_TIMEOUT_MS = 8_000;

/** Retry no more aggressively than Phoenix's own reconnect behaviour. */
const TICKET_REFRESH_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

function isEnvelope(value: unknown): value is Envelope {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Envelope).agent_id === "string" &&
    typeof (value as Envelope).state === "string"
  );
}

/** Parses the `hosts` map (host_id => entry) into a HostInfo list, keeping
 *  only the operator-facing fields and skipping malformed entries. */
export function parseHosts(value: unknown): HostInfo[] {
  if (typeof value !== "object" || value === null) return [];
  const hosts: HostInfo[] = [];
  for (const [hostId, entry] of Object.entries(value)) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      Array.isArray((entry as HostInfo).personas) &&
      Array.isArray((entry as HostInfo).cwd_allowlist)
    ) {
      const e = entry as HostInfo;
      const validRevisionPair =
        isValidBuildRevision(e.build_revision) && typeof e.build_dirty === "boolean" &&
        hasValidBuildBranch(e.build_version, e.build_branch);
      const validVersionPair =
        isValidBuildVersion(e.build_version) && isValidBuildChannel(e.build_channel) &&
        hasValidBuildBranch(e.build_version, e.build_branch);
      const validAntigravityCliVersion = isValidAntigravityCliVersion(
        e.antigravity_cli_version,
      );
      const validCompleteIdentity =
        validRevisionPair &&
        validVersionPair &&
        isConsistentBuildIdentity(
          e.build_revision!,
          e.build_dirty!,
          e.build_version!,
          e.build_channel!,
          e.build_branch,
        );
      const seen = new Set<string>();
      const duplicate = new Set<string>();
      const rows = Array.isArray(e.engines) ? e.engines : [];
      for (const row of rows) {
        if (typeof row?.id !== "string") continue;
        if (seen.has(row.id)) duplicate.add(row.id);
        seen.add(row.id);
      }
      hosts.push({
        host_id: hostId,
        personas: e.personas,
        cwd_allowlist: e.cwd_allowlist,
        ...(Array.isArray(e.capabilities)
          ? { capabilities: e.capabilities }
          : {}),
        ...(Array.isArray(e.engines) ? { engines: e.engines.filter(engine => policyObject(engine) && typeof engine.id === "string" && Array.isArray(engine.models)).map(engine => ({ ...engine,
          ...(duplicate.has(engine.id) ? { operations: undefined } : {}),
          launch_delivery_policy: parseLaunchDeliveryPolicy(engine.launch_delivery_policy) })) } : {}),
        ...(Object.hasOwn(e, "in_flight_defaults") ? { in_flight_defaults: e.in_flight_defaults } : {}),
        // issue #218: absent on a pre-#218 runner — only copy over when
        // present AND correctly typed/in-domain, so a malformed/forged
        // value cannot spoof a build_revision that was never actually
        // declared (issue #218 round 2 MF-3, ふじ 差し戻し: typeof alone
        // let through any string, e.g. an attacker-controlled label
        // masquerading as a SHA).
        //
        // build_revision and build_dirty are narrowed as ONE PAIR, not two
        // independent optionals (issue #218 round 3 MF-2, ふじ 差し戻し):
        // the server's own runner_channel.ex rejects a register carrying
        // only one of the two ("both absent or both present" — round 2
        // MF-3), but this round-2 code independently copied each field,
        // so a malformed revision + a well-typed `dirty: false` let the
        // dirty flag survive alone. That is a fail-open spoofing path: an
        // attacker-forged `build_revision` gets dropped as intended, but
        // `build_dirty: false` then silently reads as "this host's build
        // is confirmed clean" — the same trust-boundary invariant the
        // server enforces was NOT enforced here. Both fields must be
        // present and individually valid, or neither is copied.
        ...(validRevisionPair && (!validVersionPair || validCompleteIdentity)
          ? { build_revision: e.build_revision, build_dirty: e.build_dirty }
          : {}),
        ...(validVersionPair &&
        (e.build_channel !== "release" && !isLandingBuildVersion(e.build_version) && e.build_version !== "untagged"
          ? (!validRevisionPair || validCompleteIdentity)
          : validCompleteIdentity)
          ? {
              build_version: e.build_version,
              build_channel: e.build_channel,
              ...(e.build_branch === undefined ? {} : { build_branch: e.build_branch }),
            }
          : {}),
        ...(validAntigravityCliVersion
          ? { antigravity_cli_version: e.antigravity_cli_version }
          : {}),
      });
    }
  }
  return hosts;
}

/** Parses one server-validated wrapper build identity. */
export function parseWrapperBuildInfo(value: unknown): WrapperBuildInfo | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  if (
    !isValidBuildVersion(raw.build_version) ||
    !isValidBuildChannel(raw.build_channel) ||
    !isValidBuildRevision(raw.build_revision) ||
    typeof raw.build_dirty !== "boolean" ||
    !isConsistentBuildIdentity(
      raw.build_revision,
      raw.build_dirty,
      raw.build_version,
      raw.build_channel,
      raw.build_branch,
    )
  ) {
    return null;
  }
  return {
    build_version: raw.build_version,
    build_channel: raw.build_channel,
    ...(raw.build_branch === undefined ? {} : { build_branch: raw.build_branch as string }),
    build_revision: raw.build_revision,
    build_dirty: raw.build_dirty,
  };
}

/** Parses the join-time agent_id => wrapper identity snapshot. */
export function parseWrapperBuildInfoSnapshot(
  value: unknown,
): Record<string, WrapperBuildInfo> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const infos: Record<string, WrapperBuildInfo> = Object.create(null);
  for (const [agentId, raw] of Object.entries(value)) {
    const parsed = parseWrapperBuildInfo(raw);
    if (parsed !== null) infos[agentId] = parsed;
  }
  return infos;
}

/** Parses the `directory` map (agent_id => entry) into a
 *  Record<string, DirectoryEntry>, skipping malformed entries. `last_seen`
 *  is either an integer (unix seconds) or null (fresh after server restart,
 *  ADR-0030 A5). `persona.id` is required (the stable reference is always
 *  present); `persona.name` / `sprite_set` are carried through AS-IS —
 *  present or absent, never synthesized — since an absent pair is the
 *  "typed unresolved" state issue #209 D21 defines (pack removed since).
 *  `display_name` (issue #209 D19) is required — a malformed/missing one
 *  drops the WHOLE entry, same fail-closed discipline the rest of this
 *  parser already applies to `persona.id`. */
export function parseDirectory(
  value: unknown,
): Record<string, DirectoryEntry> {
  const entries: Record<string, DirectoryEntry> = Object.create(null);
  if (typeof value !== "object" || value === null) return entries;
  for (const [agentId, entry] of Object.entries(value)) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as DirectoryEntry).persona === "object" &&
      (entry as DirectoryEntry).persona !== null &&
      typeof (entry as DirectoryEntry).persona.id === "string" &&
      typeof (entry as DirectoryEntry).display_name === "string"
    ) {
      const e = entry as DirectoryEntry;
      entries[agentId] = {
        persona: {
          id: e.persona.id,
          ...(typeof e.persona.name === "string" ? { name: e.persona.name } : {}),
          ...(typeof e.persona.sprite_set === "string"
            ? { sprite_set: e.persona.sprite_set }
            : {}),
        },
        display_name: e.display_name,
        last_seen: typeof e.last_seen === "number" ? e.last_seen : null,
      };
    }
  }
  return entries;
}

export function parseDeliveryStatus(value: unknown): InterAgentDeliveryStatus | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const issued = raw.issued_seq;
  const acked = raw.acked_seq;
  if (
    typeof issued !== "number" || !Number.isSafeInteger(issued) || issued < 0 ||
    typeof acked !== "number" || !Number.isSafeInteger(acked) || acked < 0 || acked > issued ||
    (raw.pending_since !== undefined && raw.pending_since !== null && typeof raw.pending_since !== "string") ||
    (issued > acked && typeof raw.pending_since !== "string")
  ) return null;
  return {
    issued_seq: issued,
    acked_seq: acked,
    ...(typeof raw.pending_since === "string" ? { pending_since: raw.pending_since } : {}),
    ...(typeof raw.lost_count === "number" && Number.isSafeInteger(raw.lost_count) && raw.lost_count >= 0
      ? { lost_count: raw.lost_count } : {}),
    ...(typeof raw.uncertain_count === "number" && Number.isSafeInteger(raw.uncertain_count) && raw.uncertain_count >= 0
      ? { uncertain_count: raw.uncertain_count } : {}),
    ...(typeof raw.last_uncertain === "object" && raw.last_uncertain !== null && !Array.isArray(raw.last_uncertain) &&
      typeof (raw.last_uncertain as Record<string, unknown>).at === "string" &&
      typeof (raw.last_uncertain as Record<string, unknown>).incarnation === "string" &&
      typeof (raw.last_uncertain as Record<string, unknown>).generation === "string" &&
      typeof (raw.last_uncertain as Record<string, unknown>).reason === "string" &&
      typeof (raw.last_uncertain as Record<string, unknown>).delivery_seq === "number" &&
      Number.isSafeInteger((raw.last_uncertain as Record<string, unknown>).delivery_seq) &&
      (raw.last_uncertain as { delivery_seq: number }).delivery_seq > 0
      ? { last_uncertain: raw.last_uncertain as NonNullable<InterAgentDeliveryStatus["last_uncertain"]> } : {}),
  };
}

export function parseDeliverySnapshot(value: unknown): Record<string, InterAgentDeliveryStatus> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  // AgentId permits "__proto__". A plain object assignment would invoke its
  // legacy prototype setter instead of retaining an own snapshot entry.
  const entries: Record<string, InterAgentDeliveryStatus> = Object.create(null);
  for (const [agentId, candidate] of Object.entries(value)) {
    const status = parseDeliveryStatus(candidate);
    if (status !== null) entries[agentId] = status;
  }
  return entries;
}

/** Parses the join-time snapshot's `tasks` map (agent_id => task_id =>
 *  envelope, ADR-0048 F3, M1 fix-round composite key) into a
 *  {@link TaskTable}, keeping only well-formed `type: "task"` envelopes
 *  whose OUTER agent_id/task_id keys agree with both the envelope and its
 *  payload. A key mismatch would make one parent's child work appear in a
 *  different AgentDetail (or let an attacker hide/show an AgentCard ring), so
 *  it is rejected rather than silently re-keyed. Drop any agent_id whose
 *  inner map ends up empty.
 *  A viewer join always yields `tasks: {}` server-side (the same
 *  operator-only server-gate path as `hosts`/`log`/`result`, ADR-0021),
 *  so this returns {} for that value regardless. */
export function parseTasks(value: unknown): TaskTable {
  // Security review (issue #170 fix-round, 2026-08-09): `Object.create(null)`
  // instead of `{}` for both the outer table and each per-agent inner map.
  // This loop accumulates via repeated bracket ASSIGNMENT (`tasks[agentId] =
  // ...`, `agentTasks[taskId] = ...`), which is genuinely unsafe on a plain
  // `{}` — the wire `agent_id` charset (server/lib/kaoiro_server_web/
  // agent_id.ex, `[A-Za-z0-9._-]{1,256}`) permits the literal string
  // "__proto__", and `task_id` has no charset restriction at all beyond
  // non-empty. Assigning THAT key on an object whose prototype chain still
  // includes `Object.prototype` invokes its `__proto__` accessor and swaps
  // the object's actual `[[Prototype]]` instead of adding an entry
  // (prototype pollution), corrupting later `in`/lookup checks. A
  // null-prototype object has no such accessor to invoke, so the same
  // assignment becomes an ordinary own-property write regardless of key.
  const tasks: TaskTable = Object.create(null);
  if (typeof value !== "object" || value === null) return tasks;
  for (const [agentId, entry] of Object.entries(value)) {
    if (typeof entry !== "object" || entry === null) continue;
    const agentTasks: Record<string, Envelope> = Object.create(null);
    for (const [taskId, envelope] of Object.entries(entry)) {
      if (!isEnvelope(envelope)) continue;
      const task = taskOf(envelope);
      if (
        task &&
        envelope.agent_id === agentId &&
        task.agent_id === agentId &&
        task.task_id === taskId
      ) {
        agentTasks[taskId] = envelope;
      }
    }
    if (Object.keys(agentTasks).length > 0) tasks[agentId] = agentTasks;
  }
  return tasks;
}

/** Parses a `sessions` array, keeping only well-typed candidates. */
export function parseSessions(value: unknown): RunnerSession[] {
  if (!Array.isArray(value)) return [];
  const sessions: RunnerSession[] = [];
  for (const entry of value) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as RunnerSession).session_id === "string"
    ) {
      const s = entry as RunnerSession;
      sessions.push({
        session_id: s.session_id,
        ...(typeof s.summary === "string" ? { summary: s.summary } : {}),
        ...(typeof s.mtime === "string" ? { mtime: s.mtime } : {}),
      });
    }
  }
  return sessions;
}

// phase-17 17-9: defensive parsers for the session-reset lifecycle
// broadcasts (ADR-0036 F7). Malformed payload → null so the channel
// dispatch silently drops rather than fire a handler on an ill-typed
// event. mode / reason are validated against their closed vocabulary.

function parseResetMode(value: unknown): SessionResetMode | null {
  return value === "new" || value === "clear" ? value : null;
}

/** Unknown / missing origin degrades to `operator` rather than rejecting the
 *  event: a payload without the field is a pre-ADR-0043 server, where every
 *  reset WAS operator-initiated. Dropping the Started broadcast would strand
 *  the composer in its disabled state. */
function parseResetOrigin(value: unknown): SessionResetOrigin {
  return value === "agent_self" || value === "director" ? value : "operator";
}

/** `requested_by` / `work_id` of a director-origin reset (issue #677). Both
 *  or neither: a half-formed attribution would name a requester without the
 *  grant that authorized it. */
function parseResetAttribution(
  origin: SessionResetOrigin,
  p: Record<string, unknown>,
): Pick<SessionResetStartedPayload, "requested_by" | "work_id"> {
  if (origin !== "director") return {};
  const by = p.requested_by;
  if (
    typeof by !== "object" || by === null ||
    (by as Record<string, unknown>).kind !== "agent" ||
    typeof (by as Record<string, unknown>).id !== "string" ||
    (by as Record<string, unknown>).id === "" ||
    typeof p.work_id !== "string" || p.work_id === ""
  ) {
    return {};
  }
  return {
    requested_by: { kind: "agent", id: (by as { id: string }).id },
    work_id: p.work_id,
  };
}

function parseResetReason(value: unknown): SessionResetErrorReason | null {
  return typeof value === "string" &&
      (SESSION_RESET_ERROR_REASONS as readonly string[]).includes(value)
    ? (value as SessionResetErrorReason)
    : null;
}

export function parseSessionResetStarted(
  value: unknown,
): SessionResetStartedPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as Record<string, unknown>;
  if (typeof p.request_id !== "string" || typeof p.agent_id !== "string") return null;
  const mode = parseResetMode(p.mode);
  if (mode === null) return null;
  const origin = parseResetOrigin(p.origin);
  return {
    request_id: p.request_id,
    agent_id: p.agent_id,
    mode,
    origin,
    ...parseResetAttribution(origin, p),
    ...(typeof p.previous_session_id === "string"
      ? { previous_session_id: p.previous_session_id }
      : {}),
    // Server-side free text, kept verbatim but never rendered as markdown
    // by any current consumer. Absent unless the agent supplied one.
    ...(typeof p.reason === "string" && p.reason !== ""
      ? { reason: p.reason }
      : {}),
  };
}

export function parseSessionResetCompleted(
  value: unknown,
): SessionResetCompletedPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as Record<string, unknown>;
  if (typeof p.request_id !== "string" || typeof p.agent_id !== "string") return null;
  const mode = parseResetMode(p.mode);
  if (mode === null) return null;
  // to_session_id: string | null (protocol type). Missing / non-string /
  // explicit null all collapse to null.
  const to_session_id =
    typeof p.to_session_id === "string" ? p.to_session_id : null;
  return {
    request_id: p.request_id,
    agent_id: p.agent_id,
    mode,
    to_session_id,
    ...(typeof p.previous_session_id === "string"
      ? { previous_session_id: p.previous_session_id }
      : {}),
    ...(typeof p.clear_watermark === "string" && p.clear_watermark !== ""
      ? { clear_watermark: p.clear_watermark }
      : {}),
  };
}

const CEILING_CONFLICT_AXES: ReadonlySet<string> = new Set([
  "sandbox",
  "approval",
  "network_access",
]);

/** issue #397: validates one `ceiling_conflict` entry against its axis's own
 *  value domain -- a malformed entry drops the WHOLE array (like the rest of
 *  this payload's defensive parsing) rather than rendering a bogus axis. */
function parseCeilingConflictAxis(
  value: unknown,
): PermissionCeilingConflictAxis | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as Record<string, unknown>;
  if (typeof p.axis !== "string" || !CEILING_CONFLICT_AXES.has(p.axis)) return null;
  if (p.axis === "network_access") {
    if (typeof p.current !== "boolean" || typeof p.ceiling !== "boolean") return null;
    return { axis: "network_access", current: p.current, ceiling: p.ceiling };
  }
  if (p.axis === "sandbox") {
    if (
      typeof p.current !== "string" ||
      typeof p.ceiling !== "string" ||
      !PERMISSION_SANDBOX_VALUES.has(p.current) ||
      !PERMISSION_SANDBOX_VALUES.has(p.ceiling)
    ) {
      return null;
    }
    return {
      axis: "sandbox",
      current: p.current as (typeof SELECTABLE_SANDBOX_VALUES)[number],
      ceiling: p.ceiling as (typeof SELECTABLE_SANDBOX_VALUES)[number],
    };
  }
  if (
    typeof p.current !== "string" ||
    typeof p.ceiling !== "string" ||
    !SELECTABLE_APPROVAL_SET.has(p.current) ||
    !SELECTABLE_APPROVAL_SET.has(p.ceiling)
  ) {
    return null;
  }
  return {
    axis: "approval",
    current: p.current as (typeof SELECTABLE_APPROVAL_VALUES)[number],
    ceiling: p.ceiling as (typeof SELECTABLE_APPROVAL_VALUES)[number],
  };
}

function parseCeilingConflict(
  value: unknown,
): PermissionCeilingConflictAxis[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = value.map(parseCeilingConflictAxis);
  return parsed.every((axis): axis is PermissionCeilingConflictAxis => axis !== null)
    ? parsed
    : undefined;
}

export function parseSessionResetFailed(
  value: unknown,
): SessionResetFailedPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as Record<string, unknown>;
  if (typeof p.request_id !== "string" || typeof p.agent_id !== "string") return null;
  const mode = parseResetMode(p.mode);
  const reason = parseResetReason(p.reason);
  if (mode === null || reason === null) return null;
  const ceiling_conflict = parseCeilingConflict(p.ceiling_conflict);
  return {
    request_id: p.request_id,
    agent_id: p.agent_id,
    mode,
    reason,
    ...(ceiling_conflict !== undefined ? { ceiling_conflict } : {}),
  };
}

/** Normalizes the `history_reset` payload. */
export function parseHistoryReset(
  value: unknown,
): { agent_id: string; replay_id?: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as Partial<HistoryResetPayload>;
  if (typeof p.agent_id !== "string") return null;
  return {
    agent_id: p.agent_id,
    ...(typeof p.replay_id === "string" && p.replay_id !== ""
      ? { replay_id: p.replay_id }
      : {}),
  };
}

export function parseHistoryReplayComplete(
  value: unknown,
): HistoryReplayCompletePayload | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as Partial<HistoryReplayCompletePayload>;
  if (
    typeof p.agent_id !== "string" ||
    typeof p.replay_id !== "string" ||
    p.replay_id === ""
  ) {
    return null;
  }
  return { agent_id: p.agent_id, replay_id: p.replay_id };
}

export interface HistoryReplayEnvelopePayload {
  paneAgentId: string;
  envelope: Envelope;
}

/** Narrows the `history_replay_envelope` push (ADR-0051 D3-3 追補). The pane
 *  is server-chosen, so its absence is not something to guess around — a
 *  malformed push is dropped rather than degraded into the fan-out this
 *  event exists to avoid. Only `inter_agent_message` is accepted: replayed
 *  transcript lines keep riding the ordinary `envelope` route. */
export function parseHistoryReplayEnvelope(
  value: unknown,
): HistoryReplayEnvelopePayload | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as { pane_agent_id?: unknown; envelope?: unknown };
  if (typeof p.pane_agent_id !== "string" || p.pane_agent_id === "") return null;
  if (!isEnvelope(p.envelope)) return null;
  if (p.envelope.type !== "inter_agent_message") return null;
  return { paneAgentId: p.pane_agent_id, envelope: p.envelope };
}

/** ふじ A2 must-fix (2026-07-23, 3rd review): merges a per-agent history
 *  map (`histories`, from `onHistory`) with a per-agent live-buffer
 *  map (`local`, accumulated between join and the history push). Each
 *  pane is deduped by `mergeTranscriptEntries` on
 *  `agent_id|session_id|ts|seq|type`, so a live envelope that the history
 *  push also carries shows once.
 *
 *  Extracted from App.svelte so the tests exercise the same production
 *  code, not a reimplementation. */
export function mergeHistories(
  histories: Record<string, Envelope[]>,
  local: Record<string, Envelope[]>,
): Record<string, Envelope[]> {
  const ids = new Set([...Object.keys(histories), ...Object.keys(local)]);
  return Object.fromEntries([...ids].map((id) => [
    id, mergeTranscriptEntries(own(histories, id) ?? [], own(local, id) ?? []),
  ]));
}

/** Layout gate for the response-timeline pane. Reply logs are
 *  operator-only (ADR-0012), so viewer sessions never see the pane.
 *  Previously AND-gated with a `wide` (`min-width: 1600px`) viewport
 *  switch (#25); that threshold was removed on 2026-07-24 so the pane
 *  shows at all widths — narrow viewports accept smaller tiles instead
 *  of hiding the pane. Extracted so `App.svelte`, `AgentGridShell`,
 *  and the integration test share the exact same gate. */
export function shouldShowResponseTimeline(operator: boolean): boolean {
  return operator;
}

/** ふじ R4 must-fix (2026-07-23): best-effort per-pane filter for a
 *  LIVE `inter_agent_message` envelope. The server-side authority is the
 *  ingress order tuple (see agents_channel `merged_histories/*`), but
 *  live delivery cannot ride that domain — it uses the envelope's wire
 *  `ts` string against the display watermark string. Clock skew between
 *  the operator and the wrapper may cause a transient mismatch; a
 *  page reload re-runs the server-authoritative filter and converges.
 *
 *  Keeps every `candidate` pane where either the pane has no watermark,
 *  the envelope has no string `ts`, or the envelope's `ts` is strictly
 *  greater than the pane's watermark (post-clear). */
export function filterInterAgentTargetsByWatermark(
  envelope: Envelope,
  candidates: Iterable<string>,
  clearWatermarks: Record<string, string>,
): string[] {
  const ts = typeof envelope.ts === "string" ? envelope.ts : undefined;
  const kept: string[] = [];
  for (const id of candidates) {
    const wm = clearWatermarks[id];
    if (typeof wm !== "string" || ts === undefined || ts > wm) {
      kept.push(id);
    }
  }
  return kept;
}

/** ふじ R4 must-fix (2026-07-23): applies operator `clear_history` to a
 *  single pane's transcript. Two-stage drop:
 *   1. session filter (issue #48 original behaviour): keep only
 *      envelopes whose `session_id` matches the current session.
 *   2. watermark filter (R4): also drop any `inter_agent_message`
 *      whose wire `ts` is `<= clearWatermark`, even if session_id
 *      matches — a same-session pre-clear IA would otherwise leak on
 *      the live path (the reload path already filters it server-side
 *      via the ingress order tuple).
 *  Both filters are best-effort against clock skew; a page reload uses
 *  the authoritative server ordering domain. */
export function filterAfterHistoryCleared(
  entries: Envelope[],
  sessionId: string,
  clearWatermark?: string,
): Envelope[] {
  return entries.filter((entry) => {
    if (entry.session_id !== sessionId) return false;
    if (
      entry.type === "inter_agent_message" &&
      typeof clearWatermark === "string" &&
      typeof entry.ts === "string" &&
      entry.ts <= clearWatermark
    ) {
      return false;
    }
    return true;
  });
}

export interface ParsedHistoryPayload {
  histories: Record<string, Envelope[]>;
  clearWatermarks: Record<string, string>;
  projectionEpoch?: string;
  incomplete?: boolean;
}

/** Extracts the fields the `history` push carries from an operator-role
 *  join. Split out so tests can exercise the wire-shape handling without
 *  spinning up a Phoenix channel mock (ふじ R3 must-fix, 2026-07-23):
 *   - `agents`: per-pane envelope array (skipped when non-array).
 *   - `clear_watermarks` (issue #106): agent_id => ISO ts display hint.
 *     Missing/malformed values fall through to an empty map.
 *  The `history_projection` marker the server still sends for tabs opened
 *  before an update is not read: `agents` is always merged as per-pane. */
export function parseHistoryPayload(value: unknown): ParsedHistoryPayload {
  const empty: ParsedHistoryPayload = { histories: {}, clearWatermarks: {} };
  if (value === null || typeof value !== "object") return empty;
  const payload = value as {
    agents?: unknown;
    clear_watermarks?: unknown;
    projection_epoch?: unknown;
    history_incomplete?: unknown;
  };
  const histories: Record<string, Envelope[]> = Object.create(null);
  if (payload.agents !== null && typeof payload.agents === "object") {
    for (const [id, entries] of Object.entries(payload.agents)) {
      if (Array.isArray(entries)) {
        histories[id] = entries.filter(isEnvelope);
      }
    }
  }
  const clearWatermarks: Record<string, string> = Object.create(null);
  const rawWm = payload.clear_watermarks;
  if (rawWm !== null && typeof rawWm === "object") {
    for (const [id, ts] of Object.entries(rawWm)) {
      if (typeof ts === "string" && ts !== "") {
        clearWatermarks[id] = ts;
      }
    }
  }
  // ADR-0051 D4: opaque id of the server-side projection's lifetime. An
  // absent, empty or non-string value supplies no valid epoch.
  const projectionEpoch =
    typeof payload.projection_epoch === "string" &&
    payload.projection_epoch !== ""
      ? payload.projection_epoch
      : undefined;
  const incomplete = payload.history_incomplete === true;
  return {
    histories,
    clearWatermarks,
    ...(projectionEpoch === undefined ? {} : { projectionEpoch }),
    ...(incomplete ? { incomplete: true } : {}),
  };
}

export interface ProjectionEpochInput {
  /** Epoch the current baseline was built against; null before the first
   *  `history` push of this page load. */
  previousEpoch: string | null;
  /** Epoch on the push being applied; undefined when the push supplies no
   *  valid epoch. */
  incomingEpoch: string | undefined;
  histories: Record<string, Envelope[]>;
  /** Watermarks on this push. */
  incomingWatermarks: Record<string, string>;
  /** Watermarks the client currently holds. */
  previousWatermarks: Record<string, string>;
  /** Everything the client currently shows — the merge baseline. */
  baseline: Record<string, Envelope[]>;
  /** ONLY the live envelopes this connection received since it joined. */
  sinceJoin: Record<string, Envelope[]>;
}

export interface ProjectionEpochResult {
  logs: Record<string, Envelope[]>;
  clearWatermarks: Record<string, string>;
  epoch: string | null;
  /** True when the baseline was thrown away. The caller owns the rest of
   *  the history-derived state (replay markers, read / new timeline keys)
   *  and must reset it too. */
  discarded: boolean;
}

/** Applies the ADR-0051 D4 projection-epoch rule to one `history` push.
 *
 * The problem it solves: a tab left open across a server restart merges the
 * authoritative history into a local buffer that still holds pre-restart
 * lines the server no longer has — ghosts that never go away.
 *
 * Why not simply drop everything local on mismatch: between this
 * connection's join and the `history` push, genuinely new live envelopes
 * can already have arrived. They belong to the NEW projection and are not
 * in the push (the server built it before they existed), so a blanket drop
 * loses real rows (ふじ 1 巡目 must-fix 4). Hence the split: the old
 * baseline goes, `sinceJoin` stays.
 *
 * Once the tab holds an epoch, a push that does not carry that same epoch —
 * a different one, or no valid epoch at all — cannot be shown to belong to
 * the baseline's projection, so the baseline goes. Without a held epoch
 * (the first push of a page load, or only epoch-less pushes since) there is
 * no stale baseline to tell apart, and the push is merged. The held epoch
 * survives a push without a valid epoch.
 */
export function applyProjectionEpoch(
  input: ProjectionEpochInput,
): ProjectionEpochResult {
  const discarded =
    input.previousEpoch !== null &&
    input.incomingEpoch !== input.previousEpoch;

  const clearWatermarks = discarded
    ? { ...input.incomingWatermarks }
    : { ...input.previousWatermarks, ...input.incomingWatermarks };

  const local = discarded ? input.sinceJoin : input.baseline;

  return {
    logs: mergeHistories(input.histories, local),
    clearWatermarks,
    epoch: input.incomingEpoch ?? input.previousEpoch,
    discarded,
  };
}

/** Instance-scoped pending map for `refreshModels()` waiters (ADR-0039 F9
 *  v2). Same shape as `CatalogPendingStore` but scoped to
 *  `RefreshModelsResult` — kept separate so a mis-routed request_id
 *  cannot cross paths with LaunchDialog refresh waits. */
export interface RefreshPendingStore {
  register: (request_id: string) => Promise<RefreshModelsResult>;
  cancel: (request_id: string, reason: string) => void;
  onResult: (result: RefreshModelsResult) => void;
  drain: (reason: string) => void;
  size: () => number;
}

export function makeRefreshPendingStore(
  timeoutMs: number = 45_000,
): RefreshPendingStore {
  interface Waiter {
    resolve: (r: RefreshModelsResult) => void;
    reject: (e: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
  }
  const pending = new Map<string, Waiter>();
  const cancel = (id: string, reason: string): void => {
    const w = pending.get(id);
    if (w === undefined) return;
    clearTimeout(w.timer);
    pending.delete(id);
    w.reject(new Error(reason));
  };
  return {
    register: (id) =>
      new Promise<RefreshModelsResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("refresh_models_result timeout"));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
      }),
    cancel,
    onResult: (r) => {
      const w = pending.get(r.request_id);
      if (w === undefined) return;
      clearTimeout(w.timer);
      pending.delete(r.request_id);
      w.resolve(r);
    },
    drain: (reason) => {
      for (const [id, w] of pending) {
        clearTimeout(w.timer);
        pending.delete(id);
        w.reject(new Error(reason));
      }
    },
    size: () => pending.size,
  };
}

/** Client-side wait timeout for a refreshEngineCatalog request. Sits well
 *  above the runner's own hard cap (35s) so a slow probe still settles
 *  through the pending map rather than timing out here first. */
const CATALOG_WAIT_TIMEOUT_MS = 45_000;

interface CatalogWaiter {
  resolve: (result: EngineCatalogResult) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Catalog-pending state lives INSIDE connectKaoiro so two concurrent
 *  connections do not share a Map (藤 review A). Exported for the unit
 *  test to exercise the register/resolve/drain lifecycle without
 *  standing up a real Phoenix channel; production code always
 *  constructs one per connectKaoiro call. */
export interface CatalogPendingStore {
  register: (request_id: string) => Promise<EngineCatalogResult>;
  cancel: (request_id: string, reason: string) => void;
  onResult: (result: EngineCatalogResult) => void;
  drain: (reason: string) => void;
  size: () => number;
}

export function makeCatalogPendingStore(
  timeoutMs: number = CATALOG_WAIT_TIMEOUT_MS,
): CatalogPendingStore {
  const pending = new Map<string, CatalogWaiter>();
  const cancel = (request_id: string, reason: string): void => {
    const w = pending.get(request_id);
    if (w === undefined) return;
    clearTimeout(w.timer);
    pending.delete(request_id);
    w.reject(new Error(reason));
  };
  return {
    register: (request_id) =>
      new Promise<EngineCatalogResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(request_id);
          reject(new Error("catalog_result timeout"));
        }, timeoutMs);
        pending.set(request_id, { resolve, reject, timer });
      }),
    cancel,
    onResult: (result) => {
      const w = pending.get(result.request_id);
      if (w === undefined) return;
      clearTimeout(w.timer);
      pending.delete(result.request_id);
      w.resolve(result);
    },
    drain: (reason) => {
      for (const [id, w] of pending) {
        clearTimeout(w.timer);
        pending.delete(id);
        w.reject(new Error(reason));
      }
    },
    size: () => pending.size,
  };
}

/** Defensive parse: any missing/malformed field drops the message so the
 *  UI never fires on an ill-formed catalog_result. */
function parseCatalogResult(payload: unknown): EngineCatalogResult | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Partial<EngineCatalogResult>;
  if (
    typeof p.host_id !== "string" ||
    typeof p.engine !== "string" ||
    typeof p.request_id !== "string" ||
    typeof p.ok !== "boolean"
  ) {
    return null;
  }
  return {
    host_id: p.host_id,
    engine: p.engine,
    request_id: p.request_id,
    ok: p.ok,
    ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
    ...(typeof p.models_count === "number"
      ? { models_count: p.models_count }
      : {}),
  };
}

/** Defensive parse of the launch_defaults reply (issue #88): fail-closed
 *  per entry, not per message — a malformed persona_id/effort pair is
 *  dropped, but the rest of the map survives (ふじ review). */
function parseLaunchDefaults(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null) return {};
  const out: Record<string, string> = Object.create(null);
  for (const [personaId, effort] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (personaId !== "" && typeof effort === "string" && effort !== "") {
      out[personaId] = effort;
    }
  }
  return out;
}

/** Defensive parse of the list_conversations reply (issue #276):
 *  fail-closed per entry — a malformed entry is dropped, not the whole
 *  list. `started_at` is required like the other fields; a closed
 *  tombstone still carries its real value (director decision A).
 *  `tokens` is nullable on the wire (dropped server-side on close);
 *  anything non-numeric there is treated as absent. */
function parseConversationList(raw: unknown): ConversationSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: ConversationSummary[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const p = item as Record<string, unknown>;
    if (
      typeof p.conversation_id !== "string" ||
      !Array.isArray(p.participants) ||
      !p.participants.every((v) => typeof v === "string") ||
      typeof p.turns !== "number" ||
      (p.status !== "open" && p.status !== "closed") ||
      typeof p.started_at !== "string"
    ) {
      continue;
    }
    out.push({
      conversationId: p.conversation_id,
      participants: p.participants as string[],
      turns: p.turns,
      tokens: typeof p.tokens === "number" ? p.tokens : null,
      status: p.status,
      startedAt: p.started_at,
      ...(p.status === "closed" && p.close_reason === "peer_closed"
        ? { closeReason: p.close_reason }
        : {}),
    });
  }
  return out;
}

// Same charset `AgentId.valid?/1` enforces server-side (`agent_id.ex`,
// `^[A-Za-z0-9._-]{1,256}$`) -- user_id shares the SAME id space as
// agent_id (ADR-0050 D1), and the server's `fetch_user_id/1` reuses
// `AgentId.valid?/1` to validate it (`rename_user`'s own `invalid_user_id`
// reject). Narrowing to it here is what makes `UserSummary.id` a value
// this client can safely feed back into `renameUser(userId, ...)`.
const USER_ID_PATTERN = /^[A-Za-z0-9._-]{1,256}$/;

// Every role `Users.all_with_role/1` can resolve a user to -- the auth
// SoT's closed role vocabulary (ADR-0050 D2: admin > operator > viewer).
// A role outside this set cannot come from a genuine reply (an unknown
// role is filtered out server-side, `Users.all_with_role/1`'s own doc),
// so an entry claiming one is dropped rather than passed through typed
// as `UserSummary["role"]` when it structurally cannot be one.
const USER_ROLES = new Set(["viewer", "operator", "admin"]);

/** Defensive parse of the list_users reply (issue #207): fail-closed per
 *  entry, mirroring parseConversationList — a malformed entry is
 *  dropped, not the whole list. `id`/`kind`/`role` are narrowed to their
 *  actual value domains (see USER_ID_PATTERN/USER_ROLES above; `kind` is
 *  narrowed to the literal `"user"` — every production `Users.get_or_create`
 *  call site hardcodes it, `auth_controller.ex`/`session_controller.ex`).
 *  `display_name` is DELIBERATELY left unnarrowed beyond "is a string"
 *  (director decision, issue #207 round 2): this list is the admin
 *  surface for FIXING an existing bad display_name, so narrowing the
 *  parser here would hide the very row an operator needs to see and
 *  correct. Input-side validation (trim/64-grapheme/control-char) is the
 *  server's job on the way INTO Users, not this reply's job on the way
 *  out (`rename_user`'s `invalid_name` reject already owns that). */
function parseUserList(raw: unknown): UserSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: UserSummary[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const p = item as Record<string, unknown>;
    if (
      typeof p.id !== "string" ||
      !USER_ID_PATTERN.test(p.id) ||
      p.kind !== "user" ||
      typeof p.display_name !== "string" ||
      typeof p.role !== "string" ||
      !USER_ROLES.has(p.role)
    ) {
      continue;
    }
    out.push({
      id: p.id,
      kind: p.kind,
      displayName: p.display_name,
      role: p.role as UserSummary["role"],
    });
  }
  return out;
}

/** LaunchDialog persona effort default resolution (issue #88). Pure helper
 *  isolated so the "a manual pick always wins" guard is unit-testable
 *  without mounting LaunchDialog.svelte (mirrors `shouldForceReconnectOnVisible`
 *  in this same file). Returns the effort to APPLY, or `undefined` for "no
 *  change" — the caller only assigns when a value comes back, so a late
 *  getLaunchDefaults() reply (or any other re-evaluation) can never
 *  overwrite an operator's manual effort pick, and an unknown/invalid-for-
 *  the-current-model preference simply leaves whatever chooseModel already
 *  computed (its own default_effort fallback) in place. */
export function resolveLaunchDefaultEffort(opts: {
  manualPick: boolean;
  preferred: string | undefined;
  effortLevels: readonly string[];
}): string | undefined {
  if (opts.manualPick) return undefined;
  if (opts.preferred !== undefined && opts.effortLevels.includes(opts.preferred)) {
    return opts.preferred;
  }
  return undefined;
}

/** The protocol version this client speaks (ADR-0015, protocol.md
 *  「version」節). Mirrors `WRAPPER_PROTOCOL_VERSION` / `RUNNER_PROTOCOL_VERSION`
 *  in the other parties — same rule, separate constant per party since each
 *  stamps its own outbound messages independently. Single fixed value.
 *
 *  Formerly `RUNNER_CONTROL_VERSION`, scoped to the runner-relay subset
 *  (`stop` / `enumerate_sessions` / `refresh_engine_catalog`). That name was
 *  itself part of the gap issue #208 closes: ADR-0015 covers EVERY client ->
 *  server message and draws no runner-relay exception, but a constant named
 *  for the subset invited exactly the "this one is not relayed, so it needs
 *  no version" misreading that became a must-fix twice (#88, #187 段階3). */
const CLIENT_PROTOCOL_VERSION = "0";

/** ADR-0015 receiver rule for server -> client JSON pushes. */
export function warnOnServerVersionMismatch(event: string, payload: unknown): void {
  const version =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).version
      : undefined;
  if (version === CLIENT_PROTOCOL_VERSION) return;
  const declared = version === undefined ? "(absent)" : JSON.stringify(version);
  console.warn(
    `${event}: server declared protocol version ${declared}; ` +
      `accepting as ${JSON.stringify(CLIENT_PROTOCOL_VERSION)} (ADR-0015 best-effort accept)`,
  );
}

/** Every server -> dashboard event is checked at the binding boundary.
 * `history_replay_envelope` is an ordinary JSON frame and is therefore
 * checked too: the server stamps its flat version when it leaves the final
 * egress funnel (issue #260). */
export const CLIENT_EVENT_VERSION_POLICY = {
  snapshot: "checked",
  task_snapshot: "checked",
  delivery_snapshot: "checked",
  history: "checked",
  hosts: "checked",
  directory: "checked",
  history_cleared: "checked",
  history_reset: "checked",
  history_replay_complete: "checked",
  history_replay_envelope: "checked",
  agent_deleted: "checked",
  delivery_status: "checked",
  session_reset_started: "checked",
  session_reset_completed: "checked",
  session_reset_failed: "checked",
  envelope: "checked",
  spawn_result: "checked",
  runner_sessions: "checked",
  catalog_result: "checked",
  wrapper_build_info: "checked",
  status_line_snapshot: "checked",
  action_marker_snapshot: "checked",
  action_marker_changed: "checked",
  operator_questions_snapshot: "checked",
  operator_question_changed: "checked",
  matters_snapshot: "checked",
  state_sheet_snapshot: "checked",
  state_sheet_changed: "checked",
  state_sheet_reset: "checked",
  panel_changed: "checked",
  status_line: "checked",
  status_line_settings: "checked",
  rooms_snapshot: "checked",
  open_conversations_snapshot: "checked",
  delivery_policy_changed: "checked",
} as const satisfies Record<string, "checked">;

export type ClientEventName = keyof typeof CLIENT_EVENT_VERSION_POLICY;

/** The only server-event registration point: all handlers receive the
 * best-effort version check before their event-specific parser runs. */
function bindServerEvent<T>(
  channel: Channel,
  event: ClientEventName,
  handler: (payload: T) => void,
): void {
  channel.on(event, (payload: unknown) => {
    if (CLIENT_EVENT_VERSION_POLICY[event] === "checked") {
      warnOnServerVersionMismatch(event, payload);
    }
    handler(payload as T);
  });
}

/** The single client -> server JSON send point (issue #208).
 *
 *  ADR-0015 requires a flat `version` frame key on every message between the
 *  three parties. Stamping it HERE rather than at each call site makes an
 *  omission structurally impossible instead of a per-call-site discipline —
 *  the same reasoning behind `bindControlEvents` on the runner's receive
 *  side. `version` is spread LAST so a caller cannot override or drop it.
 *
 *  One carve-out: `attach_chunk` is a V2 BINARY frame (a length-prefixed
 *  header plus raw bytes, not JSON), so it has nowhere to put a `version`
 *  key without a wire change. It pushes directly and is documented as a
 *  permanent exception in `docs/specs/protocol.md`. */
function pushVersioned(
  channel: Channel,
  event: string,
  payload: Record<string, unknown>,
) {
  return channel.push(event, { ...payload, version: CLIENT_PROTOCOL_VERSION });
}

function pushAsync(
  channel: Channel,
  event: string,
  payload: Record<string, unknown>,
  timeoutReason = "timeout",
): Promise<void> {
  return new Promise((resolve, reject) => {
    pushVersioned(channel, event, payload)
      .receive("ok", () => resolve())
      .receive("error", (reason: { reason?: string } | undefined) =>
        reject(new Error(reason?.reason ?? "error")),
      )
      .receive("timeout", () => reject(new Error(timeoutReason)));
  });
}

/** `sendInstruction` rejects with this when the channel is not joined: the
 *  instruction was not pushed at all. */
export const INSTRUCTION_NOT_CONNECTED = "not_connected";
/** `sendInstruction` rejects with this when the instruction was pushed but no
 *  reply arrived in time: the server may still have relayed it. */
export const INSTRUCTION_UNCONFIRMED = "instruction_unconfirmed";
/** `restart` rejects with this when the channel is not joined: the request
 *  was not pushed at all. */
export const RESTART_NOT_CONNECTED = "restart_not_connected";
/** `restart` rejects with this when the request was pushed but no reply
 *  arrived in time: the server relays before it replies, so the restart may
 *  already be under way. */
export const RESTART_UNCONFIRMED = "restart_unconfirmed";

/** Resolves with the server's ok payload for requests that read a reply body.
 *  Callers that need only an acknowledgement use {@link pushAsync}. */
function pushAsyncReply(
  channel: Channel,
  event: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    pushVersioned(channel, event, payload)
      .receive("ok", (reply: unknown) => resolve(reply))
      .receive("error", (reason: { reason?: string } | undefined) =>
        reject(new Error(reason?.reason ?? "error")),
      )
      .receive("timeout", () => reject(new Error("timeout")));
  });
}

/** A room request whose ok reply must parse; an unreadable reply rejects with
 *  `invalid_reply`, which a caller treats as an unconfirmed change. */
async function pushRoomReply<T>(
  channel: Channel,
  event: string,
  payload: Record<string, unknown>,
  parse: (raw: unknown) => T | null,
): Promise<T> {
  const parsed = parse(await pushAsyncReply(channel, event, payload));
  if (parsed === null) throw new Error("invalid_reply");
  return parsed;
}

/** Wake-guard threshold for the tab-visibility rebuild path (issue #119).
 *  On visible resume, if the tab was hidden longer than this, App.svelte
 *  calls connectKaoiro's reconnect() unconditionally to catch the
 *  macOS-sleep case where the WebSocket died silently but Phoenix's
 *  onClose / heartbeat-timeout has not yet fired. 60000 ms matches
 *  Phoenix client's heartbeat_interval (30 s) × 2 dead-connection horizon,
 *  so anything Phoenix would eventually catch on its own is caught here
 *  up-front without brief tab switches triggering a rebuild. */
export const HIDDEN_RECONNECT_THRESHOLD_MS = 60_000;

/** Pure helper for App.svelte's visibilitychange handler (issue #119).
 *  `hiddenAt` is the timestamp the tab last went hidden (null if it never
 *  hid while this session was alive). Returns whether the visible-resume
 *  transition should trigger a full socket rebuild. Isolated here so the
 *  60000-ms boundary is unit-testable without mounting App.svelte. */
export function shouldForceReconnectOnVisible(
  hiddenAt: number | null,
  now: number,
  thresholdMs: number = HIDDEN_RECONNECT_THRESHOLD_MS,
): boolean {
  if (hiddenAt === null) return false;
  return now - hiddenAt >= thresholdMs;
}

/** Wake-signal reasons App.svelte forwards to decideWakeAction (issue #119
 *  round 3). Kept as a discriminated string union so tests can enumerate
 *  every branch. */
export type WakeReason =
  | "online"
  | "visibility-visible"
  | "visibility-hidden";

/** Decision App.svelte should carry out in response to a wake signal.
 *   - noop: no action; status is healthy and the visibility gap is short.
 *   - reconnect: status is `disconnected` and we should ask the connection
 *     to cycle. Both `online` and short-hidden `visibility-visible` land
 *     here — App.svelte does not need to distinguish.
 *   - force-reconnect: hidden gap crossed HIDDEN_RECONNECT_THRESHOLD_MS,
 *     so we cycle regardless of `status` (heartbeat-death catch-up).
 *   - record-hidden: hidden transition; App.svelte should capture the
 *     current timestamp into `hiddenAt`. */
export type WakeDecision =
  | "noop"
  | "reconnect"
  | "force-reconnect"
  | "record-hidden";

/** Pure lifecycle decision for App.svelte's wake handlers (issue #119
 *  round 3, ふじ再レビュー must-fix 2 A). Concentrates the DOM-event ->
 *  action mapping in one testable function so the visibility / online
 *  branches can be pinned without mounting App.svelte. `hiddenAt` is the
 *  timestamp the tab last went hidden (null if it never hid while this
 *  session was alive); `now` is Date.now() at signal receipt; `status` is
 *  the latest ConnectionStatus observed. */
export function decideWakeAction(
  reason: WakeReason,
  status: ConnectionStatus,
  hiddenAt: number | null,
  now: number,
  thresholdMs: number = HIDDEN_RECONNECT_THRESHOLD_MS,
): WakeDecision {
  if (reason === "visibility-hidden") return "record-hidden";
  if (
    reason === "visibility-visible" &&
    shouldForceReconnectOnVisible(hiddenAt, now, thresholdMs)
  ) {
    return "force-reconnect";
  }
  return status === "disconnected" ? "reconnect" : "noop";
}

/** Dispatch for App.svelte's browser `online` handler (issue #152 advisory
 *  2). The old handler called `connection.notifyOnline()` unconditionally
 *  and THEN `connection.reconnect()` when `decideWakeAction` returned
 *  "reconnect" — both from the same event. `reconnect()` already performs
 *  everything `notifyOnline()` would in that case (it calls
 *  `resetTicketRefreshBackoff()` and its own `requireFreshTicket()`, which
 *  cancels any pending retry timer, PLUS the full socket/channel rebuild
 *  `notifyOnline()` does not do), so the extra `notifyOnline()` call was
 *  pure redundancy — worse, if `notifyOnline()`'s own immediate-retry
 *  branch had just started a ticket mint, `reconnect()`'s
 *  `requireFreshTicket()` would abort THAT mint and start another,
 *  wasting an RTT (this turned out to be the dominant trigger for issue
 *  #152 advisory 1's "in-flight mint aborted by a near-simultaneous wake"
 *  symptom — see the analysis on `requireFreshTicket` below). Splitting
 *  the two calls here removes both the redundant call and that self-
 *  inflicted abort for the single-`online`-event case; only a genuine
 *  near-simultaneous `visibilitychange` + `online` (two SEPARATE events)
 *  can still race two `reconnect()`-driven mints against each other.
 *  Exported and pure-dispatch (mirrors `decideWakeAction`) so the split is
 *  unit-testable without mounting App.svelte. */
export function dispatchOnlineWake(
  decision: WakeDecision,
  connection: Pick<KaoiroConnection, "notifyOnline" | "reconnect">,
): void {
  if (decision === "reconnect" || decision === "force-reconnect") {
    connection.reconnect();
  } else {
    connection.notifyOnline();
  }
}

/**
 * Connects to the kaoiro server's client socket and forwards protocol
 * events to the handlers. `url` is the socket endpoint, e.g.
 * `ws://host:4000/client` (the phoenix client appends "/websocket").
 */
export function connectKaoiro(
  url: string,
  handlers: KaoiroHandlers,
  options: ConnectOptions = {},
): KaoiroConnection {
  const params: Record<string, string> = {};
  if (options.token !== undefined) params.token = options.token;
  if (options.ticket !== undefined) params.ticket = options.ticket;

  // Instance-scoped pending maps (ADR-0039 F9 v2 = 藤 review D2a): a second
  // connectKaoiro's disconnect cannot drain THIS instance's waiters. Kept
  // above socket/channel so setupChannelHandlers / setupSocketHandlers can
  // close over them from a single lexical scope.
  const catalogPending = makeCatalogPendingStore();
  const refreshPending = makeRefreshPendingStore();

  // ふじ review must-fix (issue #119): safe Socket+Channel rebuild state.
  //   disposed        — terminal flag; after disconnect() every pending
  //                     teardown callback is a no-op so a delayed
  //                     socket.disconnect(cb) cannot resurrect a zombie
  //                     socket ~1.5 s after endSession (must-fix 2).
  //   cycleGeneration — bumped on every reconnect() AND on disconnect(); a
  //                     teardown callback whose generation is stale refuses
  //                     to rebuild.
  //   cycleInFlight   — reconnect serialisation guard. visibilitychange +
  //                     online often fire within milliseconds of each other
  //                     on wake; without this each event would start its
  //                     own rebuild and multiply the socket count.
  //   (round 7 note) arm-time chain-provenance guarding — how we tell a
  //     stale teardown chain from a live one when scheduleTimeout fires —
  //     lives on the wrapped socket.teardown below (closure over
  //     teardownGen). A prior round-6 attempt used a fire-time live compare
  //     (allowedScheduleGen); a completed reconnect re-baselined it and let
  //     stale chains slip through. arm-time capture is the fix.
  let policyReady = false;
  let policyGeneration = 0;
  const policyPending = new Set<(error: DeliveryPolicyError) => void>();
  let actionMarkerSupported = false;
  let questionsSupported = false;
  let questionExchangesSupported = false;
  let sheetsSupported = false;
  let panelsSupported = false;
  let restoreCwdSupported = false;
  let clientListSupported = false;
  function setClientListSupport(available: boolean) {
    clientListSupported = available;
    handlers.onClientListSupport?.(available);
  }
  function clearPolicyChannel(): void {
    // A new transport may open against an older server before the next join.
    restoreCwdSupported = false;
    setClientListSupport(false);
    actionMarkerSupported = false;
    questionsSupported = questionExchangesSupported = false;
    sheetsSupported = panelsSupported = false;
    handlers.onActionMarkerUnavailable?.();
    policyReady = false;
    policyGeneration++;
    for (const reject of policyPending) reject(new DeliveryPolicyError("disconnected", undefined, undefined, true));
    policyPending.clear();
    handlers.onDeliveryPolicyControl?.(false);
    handlers.onJoinEnded?.();
  }
  function questionRequest(
    supported: boolean, event: string, id: string,
    payload: Record<string, unknown>,
    carries: (question: OperatorQuestion) => boolean,
  ): Promise<{ question?: OperatorQuestion; reason?: string }> {
    return new Promise(resolve => {
      if (!supported || channel.state !== "joined" || !socket.isConnected()) {
        resolve({ reason: "unavailable" });
        return;
      }
      const reply = (value: unknown) => {
        const r = policyObject(value) ? value : {};
        const question = r.question;
        const reason = typeof r.reason === "string" ? r.reason : undefined;
        if (isQuestion(question) && question.id === id && carries(question))
          resolve(reason ? { question, reason } : { question });
        else resolve({ reason: reason ?? "question_change_unconfirmed" });
      };
      pushVersioned(channel, event, payload)
        .receive("ok", reply).receive("error", reply)
        .receive("timeout", () => resolve({ reason: "timeout" }));
    });
  }
  function policyRequest(event: string, payload: Record<string, unknown>): Promise<unknown> {
    if (!policyReady || channel.state !== "joined" || !socket.isConnected()) {
      return Promise.reject(new DeliveryPolicyError("unavailable"));
    }
    const generation = policyGeneration;
    return new Promise((resolve, reject) => {
      const fail = (error: DeliveryPolicyError) => { policyPending.delete(fail); reject(error); };
      policyPending.add(fail);
      pushVersioned(channel, event, payload)
        .receive("ok", (value: unknown) => {
          policyPending.delete(fail);
          if (generation !== policyGeneration) fail(new DeliveryPolicyError("disconnected", undefined, undefined, true));
          else resolve(value);
        })
        .receive("error", (value: unknown) => {
          const reason = policyObject(value) && typeof value.reason === "string" &&
            ["forbidden", "unknown_agent", "policy_unknown", "persistence_failed", "revision_exhausted", "invalid_payload", "revision_conflict"].includes(value.reason)
            ? value.reason : "unknown_error";
          const conflict = policyObject(value) && reason === "revision_conflict" && policyRevision(value.current_revision) &&
            (value.policy === "on" || value.policy === "off");
          fail(new DeliveryPolicyError(reason, conflict ? value.current_revision as number : undefined,
            conflict ? value.policy as DeliveryPolicy : undefined, reason === "unknown_error"));
        })
        .receive("timeout", () => fail(new DeliveryPolicyError("timeout", undefined, undefined, true)));
    });
  }
  let disposed = false;
  let cycleGeneration = 0;
  let cycleInFlight = false;

  // Tickets last just 30 seconds. Phoenix evaluates Socket params on every
  // transport connect, but that evaluation is synchronous, whereas minting a
  // replacement ticket is HTTP. Keep the params object mutable and gate every
  // post-initial socket.connect() through refreshTicket below. This covers
  // both our explicit wake rebuild and Phoenix's own reconnectTimer path.
  let ticketRefreshRequired = false;
  let ticketRefreshInFlight = false;
  let ticketRefreshPendingConnect = false;
  let ticketRefreshGeneration = 0;
  let ticketRefreshRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let ticketRefreshRetryAttempt = 0;
  let ticketRefreshController: AbortController | undefined;
  let ticketRefreshTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectTicketRefresh: ((reason: Error) => void) | undefined;

  function cancelTicketRefreshRetry(): void {
    if (ticketRefreshRetryTimer !== undefined) {
      clearTimeout(ticketRefreshRetryTimer);
      ticketRefreshRetryTimer = undefined;
    }
  }

  function resetTicketRefreshBackoff(): void {
    ticketRefreshRetryAttempt = 0;
  }

  function abortTicketRefresh(): void {
    ticketRefreshController?.abort();
    // Promise.race below must settle even when a custom refreshTicket
    // callback ignores AbortSignal (as a stalled mock/proxy can). Otherwise
    // ticketRefreshInFlight would permanently close every reconnect gate.
    rejectTicketRefresh?.(new Error("ticket refresh aborted"));
  }

  // issue #152 advisory 1 design note — MEASURED, then SHELVED (あお
  // 2026-08-05 判断). Left as analysis + decision record for whoever next
  // looks at this, so "investigated and shelved" isn't mistaken for
  // "missed":
  //
  // This one function conflates two distinct intents every caller relies on:
  //   (a) "a fresh ticket is now required" — onClose / onError / reconnect() /
  //       the teardown wrapper all just need this recorded. None of them has
  //       any positive reason to distrust an ALREADY in-flight mint.
  //   (b) "abandon whatever mint is in flight and start over" — ONLY
  //       notifyOnline()'s in-flight branch has a stated reason for this
  //       ("The old request may be stuck behind a captive portal/proxy").
  // Today every caller gets (b)'s abort-and-restart behavior unconditionally,
  // which is what lets a reconnect() arriving while a mint is already in
  // flight (issue #152 advisory 1) throw that mint away and start another —
  // wasting an RTT even though nothing about the mint itself was ever in
  // doubt.
  //
  // Measured after the advisory-2 dispatch split (dispatchOnlineWake) shipped:
  //   - Two reconnect-triggering calls in the SAME synchronous tick (no
  //     await between them) were already harmless BEFORE this note — the
  //     pre-existing `cycleInFlight` guard (reset only via queueMicrotask)
  //     coalesces them into one cycle, so no extra mint occurs.
  //   - The only surviving trigger is two genuinely SEPARATE events (e.g.
  //     visibilitychange and online) landing close enough to straddle a
  //     microtask boundary — rare, and costs exactly one wasted RTT, not a
  //     correctness failure.
  // Given how narrow the residual is, and that the (a)/(b) split touches the
  // core of a reconnect state machine that took #119's 7 review rounds to
  // harden — including the ONE caller ((b)) that has a real, stated need for
  // abort-and-restart (captive-portal/proxy recovery in notifyOnline()) — the
  // 1-RTT saving does not justify the risk of that path. Shelved, not fixed.
  // If revisited: any (a)/(b) split MUST preserve notifyOnline()'s
  // abort-and-restart behavior for its in-flight branch untouched; that is
  // the one case where discarding an in-flight mint is intentional, not
  // wasteful.
  function requireFreshTicket(): void {
    if (options.refreshTicket === undefined) return;
    const refreshWasInFlight = ticketRefreshInFlight;
    ticketRefreshRequired = true;
    ticketRefreshGeneration += 1;
    // A close/error can race a prior renewal. Preserve one follow-up connect
    // request so that prior result is discarded and the newest generation
    // still gets a chance to mint its own ticket.
    ticketRefreshPendingConnect ||= refreshWasInFlight;
    if (refreshWasInFlight) abortTicketRefresh();
    cancelTicketRefreshRetry();
  }

  function setupSocketHandlers(s: Socket): void {
    s.onOpen(() => {
      // A successful transport means the endpoint is reachable again; the
      // next outage starts at the gentle first backoff step.
      resetTicketRefreshBackoff();
      handlers.onStatus("connected");
    });
    s.onClose(() => {
      clearPolicyChannel();
      // Phoenix's native reconnectTimer calls socket.connect() itself. Mark
      // the ticket stale here so that path cannot accidentally reuse the
      // ticket which authenticated the now-closed transport.
      if (!disposed) requireFreshTicket();
      handlers.onStatus("disconnected");
    });
    s.onError(() => {
      clearPolicyChannel();
      if (!disposed) requireFreshTicket();
      handlers.onStatus("disconnected");
    });
    // Reject every outstanding wait on disconnect so callers do not hang
    // forever behind a dropped socket. `onClose` fires on both operator
    // disconnect and server shutdown; `onError` catches transport failures.
    // Both flow into the same drain path (藤 review A).
    s.onClose(() => {
      catalogPending.drain("socket closed");
      refreshPending.drain("socket closed");
    });
    s.onError(() => {
      catalogPending.drain("socket error");
      refreshPending.drain("socket error");
    });
  }

  function setupChannelHandlers(c: Channel): void {
    bindServerEvent(c, "delivery_policy_changed", (payload: unknown) => {
      if (policyObject(payload) && typeof payload.agent_id === "string") {
        handlers.onDeliveryPolicyChanged?.(payload.agent_id, parseDeliveryPolicy(payload.delivery_policy));
      }
    });
    bindServerEvent(c, "snapshot", (payload: { agents?: unknown; snapshot_incomplete?: unknown }) => {
      // No prototype, so that an ID such as "__proto__" is an entry too.
      const agents: Record<string, Envelope> = Object.create(null);
      for (const value of Object.values(payload.agents ?? {})) {
        if (isEnvelope(value)) agents[value.agent_id] = value;
      }
      handlers.onSnapshot(agents);
      handlers.onSnapshotIncomplete?.(payload.snapshot_incomplete === true);
    });
    bindServerEvent(c, "task_snapshot", (payload: { tasks?: unknown }) => {
      handlers.onTaskSnapshot?.(parseTasks(payload.tasks));
    });
    bindServerEvent(c, "delivery_snapshot", (payload: {
      deliveries?: unknown;
      snapshot_incomplete?: unknown;
    }) => {
      handlers.onDeliverySnapshot?.(parseDeliverySnapshot(payload.deliveries));
      handlers.onDeliverySnapshotIncomplete?.(payload.snapshot_incomplete === true);
    });
    bindServerEvent(c, "delivery_status", (payload: unknown) => {
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
      const raw = payload as Record<string, unknown>;
      if (typeof raw.agent_id !== "string") return;
      handlers.onDeliveryStatus?.(raw.agent_id, parseDeliveryStatus(raw.delivery));
    });
    bindServerEvent(c, "operator_questions_snapshot", (p: unknown) => {
      if (!questionsSupported || c !== channel || !policyObject(p)) return;
      if (p.unavailable === true) handlers.onQuestionSnapshot?.(null);
      else if (Array.isArray(p.questions) && p.questions.every(isQuestion))
        handlers.onQuestionSnapshot?.(p.questions);
    });
    bindServerEvent(c, "operator_question_changed", (p: unknown) => {
      if (questionsSupported && c === channel && policyObject(p) &&
          isQuestion(p.question) && Array.isArray(p.removed) &&
          p.removed.every(id => typeof id === "string"))
        handlers.onQuestionChange?.(p.question, p.removed);
    });
    bindServerEvent(c, "matters_snapshot", (p: unknown) => {
      if (!sheetsSupported || c !== channel) return;
      const matters = parseMattersSnapshot(p);
      if (matters !== undefined) handlers.onSheetMatters?.(matters);
    });
    bindServerEvent(c, "state_sheet_snapshot", (p: unknown) => {
      if (!sheetsSupported || c !== channel) return;
      const frame = parseSheetSnapshot(p);
      if (frame === null) return;
      if ("rows" in frame) handlers.onSheetSnapshot?.(frame.rows);
      else handlers.onSheetFailure?.(frame.failure);
    });
    bindServerEvent(c, "state_sheet_changed", (p: unknown) => {
      if (!sheetsSupported || c !== channel) return;
      const change = parseSheetChange(p);
      if (change !== null) handlers.onSheetChange?.(change);
    });
    bindServerEvent(c, "panel_changed", (p: unknown) => {
      if (!panelsSupported || c !== channel) return;
      const change = parsePanelChange(p);
      if (change !== null) handlers.onPanelChange?.(change);
    });
    bindServerEvent(c, "state_sheet_reset", () => {
      if (sheetsSupported && c === channel) handlers.onSheetReset?.();
    });
    bindServerEvent(c, "action_marker_snapshot", (payload: unknown) => {
      if (!actionMarkerSupported || c !== channel) return;
      const items = parseActionMarkerSnapshot(payload);
      if (items !== null) {
        handlers.onActionMarkerSnapshot?.(items.markers, items.requests);
      }
    });
    bindServerEvent(c, "action_marker_changed", (payload: unknown) => {
      if (!actionMarkerSupported || c !== channel) return;
      const change = parseActionMarkerChange(payload);
      if (change) {
        handlers.onActionMarkerChange?.(
          change.agentId, change.markers, change.raisedId, change.requests,
        );
      }
    });
    bindServerEvent(c, "status_line_snapshot", (payload: unknown) => {
      const snapshot = parseStatusLineSnapshot(payload);
      if (snapshot !== null) handlers.onStatusLineSnapshot?.(snapshot.rows, snapshot.incomplete);
    });
    bindServerEvent(c, "status_line", (payload: unknown) => {
      const line = parseStatusLine(payload);
      if (line !== null) handlers.onStatusLine?.(line.agentId, line.row);
    });
    bindServerEvent(c, "rooms_snapshot", (payload: unknown) => {
      const snapshot = parseRoomsSnapshot(payload);
      if (snapshot !== null) handlers.onRoomsSnapshot?.(snapshot);
    });
    bindServerEvent(c, "open_conversations_snapshot", (payload: unknown) => {
      const conversations = parseOpenConversations(payload);
      if (conversations !== null) handlers.onOpenConversations?.(conversations);
    });
    bindServerEvent(c, "status_line_settings", (payload: unknown) => {
      const settings = parseStatusLineSettings(payload);
      if (settings !== null) handlers.onStatusLineSettings?.(settings);
    });
    bindServerEvent(c, "wrapper_build_info", (payload: unknown) => {
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        return;
      }
      const raw = payload as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(raw, "builds")) {
        handlers.onWrapperBuildInfoSnapshot?.(
          parseWrapperBuildInfoSnapshot(raw.builds),
          raw.build_info_incomplete === true,
        );
        return;
      }
      if (typeof raw.agent_id !== "string") return;
      if (raw.cleared === true) {
        handlers.onWrapperBuildInfo?.(raw.agent_id, null);
        return;
      }
      const info = parseWrapperBuildInfo(raw);
      if (info !== null) handlers.onWrapperBuildInfo?.(raw.agent_id, info);
    });
    bindServerEvent(c, "envelope", (payload: unknown) => {
    if (!isEnvelope(payload)) return;
    // ADR-0039 F9 v2 = 藤 review turn-10 must-fix 1: refresh_models_result
    // is a transient completion envelope, NOT a state. Special-dispatch it
    // BEFORE `handlers.onEnvelope` and return, so the client's latest-state
    // tracker never sees this envelope and cannot overwrite the rich
    // ext.models the immediately-preceding state_change just delivered.
    if (payload.type === "refresh_models_result") {
      const p = payload.payload as Partial<RefreshModelsResult> | undefined;
      if (
        p !== undefined &&
        typeof p.request_id === "string" &&
        typeof p.ok === "boolean"
      ) {
        refreshPending.onResult({
          agent_id: payload.agent_id,
          request_id: p.request_id,
          ok: p.ok,
          ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
          ...(typeof p.models_count === "number"
            ? { models_count: p.models_count }
            : {}),
        });
      }
      return;
    }
    handlers.onEnvelope(payload);
    // Convenience dispatch for upload rejections (file-upload spec /
    // ADR-0025). The full envelope still goes through onEnvelope so
    // generic UIs see it; the specific handlers fire when bound.
    if (payload.type === "attach_rejected") {
      const p = payload.payload as Partial<AttachRejectedPayload> | undefined;
      if (
        p !== undefined &&
        typeof p.upload_id === "string" &&
        typeof p.reason === "string"
      ) {
        handlers.onAttachRejected?.({
          upload_id: p.upload_id,
          reason: p.reason,
          ...(typeof p.detail === "string" ? { detail: p.detail } : {}),
        });
      }
    } else if (payload.type === "instruction_rejected") {
      const p = payload.payload as Partial<InstructionRejectedPayload> | undefined;
      if (p !== undefined && typeof p.reason === "string") {
        handlers.onInstructionRejected?.({
          reason: p.reason,
          ...(Array.isArray(p.attachment_ids)
            ? {
                attachment_ids: p.attachment_ids.filter(
                  (id): id is string => typeof id === "string",
                ),
              }
            : {}),
          ...(typeof p.detail === "string" ? { detail: p.detail } : {}),
        });
      }
    }
  });
  bindServerEvent(c, "history", (payload: unknown) => {
    const parsed = parseHistoryPayload(payload);
    handlers.onHistory?.(
      parsed.histories,
      parsed.clearWatermarks,
      parsed.projectionEpoch,
      parsed.incomplete,
    );
  });
  bindServerEvent(
    c,
    "history_cleared",
    (payload: {
      agent_id?: unknown;
      session_id?: unknown;
      clear_watermark?: unknown;
    }) => {
      if (
        typeof payload.agent_id === "string" &&
        typeof payload.session_id === "string"
      ) {
        // issue #106: clear_watermark is optional (legacy servers omit it);
        // when present it lets the live handler update the local watermark
        // map without waiting for a reload.
        const watermark =
          typeof payload.clear_watermark === "string" &&
          payload.clear_watermark !== ""
            ? payload.clear_watermark
            : undefined;
        handlers.onHistoryCleared?.(
          payload.agent_id,
          payload.session_id,
          watermark,
        );
      }
    },
  );
  bindServerEvent(c, "history_reset", (payload: unknown) => {
    const reset = parseHistoryReset(payload);
    if (reset !== null) {
      handlers.onHistoryReset?.(reset.agent_id, reset.replay_id);
    }
  });
  bindServerEvent(c, "history_replay_complete", (payload: unknown) => {
    const complete = parseHistoryReplayComplete(payload);
    if (complete !== null) {
      handlers.onHistoryReplayComplete?.(
        complete.agent_id,
        complete.replay_id,
      );
    }
  });
  bindServerEvent(c, "history_replay_envelope", (payload: unknown) => {
    const restored = parseHistoryReplayEnvelope(payload);
    if (restored !== null) {
      handlers.onHistoryReplayEnvelope?.(restored.paneAgentId, restored.envelope);
    }
  });
  bindServerEvent(c, "agent_deleted", (payload: { agent_id?: unknown }) => {
    if (typeof payload.agent_id === "string") {
      handlers.onAgentDeleted?.(payload.agent_id);
    }
  });
  bindServerEvent(c, "hosts", (payload: { hosts?: unknown; hosts_incomplete?: unknown; ingest_warnings?: unknown }) => {
    const warnings = Array.isArray(payload.ingest_warnings) && payload.ingest_warnings.every(w => typeof w === "string")
      ? payload.ingest_warnings
      : null;
    handlers.onHosts?.(parseHosts(payload.hosts), payload.hosts_incomplete === true, warnings);
  });
  bindServerEvent(c, "directory", (payload: { entries?: unknown; directory_incomplete?: unknown }) => {
    handlers.onDirectory?.(parseDirectory(payload.entries), payload.directory_incomplete === true);
  });
  bindServerEvent(c, "spawn_result", (payload: unknown) => {
    const p = payload as Partial<SpawnResult>;
    if (
      typeof p.host_id === "string" &&
      typeof p.agent_id === "string" &&
      typeof p.ok === "boolean"
    ) {
      handlers.onSpawnResult?.({
        host_id: p.host_id,
        agent_id: p.agent_id,
        ok: p.ok,
        ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
      });
    }
  });
  bindServerEvent(c, "runner_sessions", (payload: unknown) => {
    const p = payload as Partial<RunnerSessions>;
    if (typeof p.host_id === "string" && typeof p.cwd === "string") {
      handlers.onSessions?.({
        host_id: p.host_id,
        cwd: p.cwd,
        sessions: parseSessions(p.sessions),
        ...(typeof p.engine === "string" ? { engine: p.engine } : {}),
      });
    }
  });
  // Session-reset lifecycle broadcasts (ADR-0036 F7, phase-17 17-9).
  // Payload is validated defensively; malformed drops so the UI never
  // fires on an ill-formed event.
  bindServerEvent(c, "session_reset_started", (payload: unknown) => {
    const parsed = parseSessionResetStarted(payload);
    if (parsed !== null) handlers.onSessionResetStarted?.(parsed);
  });
  bindServerEvent(c, "session_reset_completed", (payload: unknown) => {
    const parsed = parseSessionResetCompleted(payload);
    if (parsed !== null) handlers.onSessionResetCompleted?.(parsed);
  });
  bindServerEvent(c, "session_reset_failed", (payload: unknown) => {
    const parsed = parseSessionResetFailed(payload);
    if (parsed !== null) handlers.onSessionResetFailed?.(parsed);
  });
  bindServerEvent(c, "catalog_result", (payload: unknown) => {
    const parsed = parseCatalogResult(payload);
    if (parsed === null) return;
    // Route to any pending refreshEngineCatalog() caller first so its
    // promise settles deterministically, then fan out to the passive
    // handler (dashboard-wide toast subscribers).
    catalogPending.onResult(parsed);
    handlers.onCatalogResult?.(parsed);
  });
  }

  function subscribeChannel(s: Socket): Channel {
    const generation = cycleGeneration;
    const { version } = clientBuildIdentity;
    const ch = s.channel("agents:lobby", {
      client_declaration: {
        name: "kaoiro-dashboard",
        version: isValidBuildVersion(version) ? version : "unknown",
        // This page shows panels and draws every part of parts lists v1
        // and v2.
        features: ["panels.v1", "panels.v2"],
      },
    });
    // A replaced channel can still finish leaving after its successor joins.
    const current = () => !disposed && generation === cycleGeneration;
    const ended = () => { if (current()) clearPolicyChannel(); };
    ch.onError(ended);
    ch.onClose(ended);
    setupChannelHandlers(ch);
    // The join reply opens the ADR-0051 D4 buffer window. Phoenix keeps a
    // join push's receive hooks across `rejoin()`'s `resend()`, so this
    // fires on every reconnect too — which is exactly when the client has
    // to forget what the previous connection buffered.
    ch.join().receive("ok", (reply: unknown) => {
      if (!current()) return;
      clearPolicyChannel();
      setClientListSupport(policyObject(reply) && reply.client_list === "v1");
      restoreCwdSupported = policyObject(reply) && reply.restore_cwd === "v1";
      handlers.onJoined?.();
      questionsSupported = policyObject(reply) && reply.operator_questions === "v1";
      questionExchangesSupported = questionsSupported &&
        policyObject(reply) && reply.operator_question_exchanges === "v1";
      handlers.onQuestionJoin?.(questionsSupported, questionExchangesSupported);
      sheetsSupported = policyObject(reply) && reply.matters === "v1" &&
        reply.state_sheet === "v1";
      panelsSupported = sheetsSupported &&
        policyObject(reply) && reply.panels === "v1";
      handlers.onSheetJoin?.(sheetsSupported);
      actionMarkerSupported = policyObject(reply) && reply.action_marker === "v1";
      handlers.onActionMarkerJoin?.(
        actionMarkerSupported,
        policyObject(reply) && reply.action_marker_clear === "v1",
      );
      policyReady = policyObject(reply) && reply.delivery_policy_control === "v1";
      handlers.onDeliveryPolicyControl?.(policyReady);
    });
    return ch;
  }

  // ふじ再レビュー must-fix 1 (issue #119 round 3): Socket instance を
  // 使い回す。cycle するのは Channel と WebSocket transport のみ。
  //   - Phoenix Socket constructor は remove 不能な window listener を 3 本
  //     (pagehide / pageshow / visibilitychange) 登録するため、cycle ごとに
  //     new Socket を作ると旧 Socket 全体が leak する。
  //   - stuck transport の teardown は onConnClose を通らないケースがあり、
  //     旧 Socket 内部の heartbeatTimer が生き残って heartbeatTimeout →
  //     reconnectTimer.scheduleTimeout で旧 socket を自己復活させる
  //     (ふじ実測: reconnect() 2.2 秒後 transportsCreated:3)。
  // Socket 1 つを維持し、reconnect は Phoenix 内部 timer の明示停止 →
  // WS transport の張り直し → Channel の完全再作成の順で行う。
  const socketOpts: Record<string, unknown> = { params };
  if (options.transport !== undefined) socketOpts.transport = options.transport;
  if (options.heartbeatIntervalMs !== undefined) {
    socketOpts.heartbeatIntervalMs = options.heartbeatIntervalMs;
  }
  const socket = new Socket(url, socketOpts);

  // Keep Phoenix's single Socket instance, while interposing on its
  // connect() method. Its reconnectTimer eventually invokes this very method,
  // so the guard also protects native heartbeat/error recovery rather than
  // only the dashboard's explicit reconnect() call.
  const socketWithConnect = socket as unknown as {
    connect: () => void;
  };
  const originalSocketConnect = socketWithConnect.connect.bind(socket);

  function expireTicketSession(): void {
    // A 401 is not a transport hiccup: retrying can only repeat the same
    // failure. Become terminal before notifying the UI so a pending Phoenix
    // timer, delayed teardown callback, or duplicate wake event cannot start
    // another WS attempt while endSession() switches to the login form.
    if (disposed) return;
    disposed = true;
    cycleGeneration += 1;
    ticketRefreshGeneration += 1;
    ticketRefreshPendingConnect = false;
    abortTicketRefresh();
    cancelTicketRefreshRetry();
    drainPhoenixTimers();
    try {
      channel.leave();
    } catch {
      // A dead transport can throw synchronously from leave; session expiry
      // must still reach the login form.
    }
    socket.disconnect(() => {
      drainPhoenixTimers();
    });
    options.onTicketRefreshUnauthorized?.();
  }

  function retryTicketRefresh(generation: number): void {
    if (
      disposed ||
      generation !== ticketRefreshGeneration ||
      ticketRefreshRetryTimer !== undefined
    ) {
      return;
    }
    // Do not fall back to Phoenix's reconnect timer after an HTTP failure:
    // that would open a transport with the stale ticket. Retrying this gate
    // instead preserves offline recovery once the network returns, without
    // polling an offline endpoint at a fixed 60 requests/minute.
    const retryIndex = Math.min(
      ticketRefreshRetryAttempt,
      TICKET_REFRESH_RETRY_DELAYS_MS.length - 1,
    );
    const retryDelayMs = TICKET_REFRESH_RETRY_DELAYS_MS[retryIndex]!;
    ticketRefreshRetryAttempt += 1;
    ticketRefreshRetryTimer = setTimeout(() => {
      ticketRefreshRetryTimer = undefined;
      if (disposed || generation !== ticketRefreshGeneration) return;
      socketWithConnect.connect();
    }, retryDelayMs);
  }

  function refreshTicketWithTimeout(): Promise<TicketRefreshResult> {
    // This wrapper races the callback itself, not only fetch's AbortSignal.
    // A caller that accidentally ignores the signal must still release the
    // reconnect gate at the deadline.
    const refreshTicket = options.refreshTicket;
    if (refreshTicket === undefined) {
      return Promise.reject(new Error("ticket refresh is unavailable"));
    }
    const controller = new AbortController();
    ticketRefreshController = controller;
    const timeoutMs = options.ticketRefreshTimeoutMs ?? TICKET_REFRESH_TIMEOUT_MS;
    const timeout = new Promise<never>((_resolve, reject) => {
      rejectTicketRefresh = reject;
      ticketRefreshTimeoutTimer = setTimeout(() => {
        controller.abort();
        reject(new Error("ticket refresh timed out"));
      }, timeoutMs);
    });
    return Promise.race([
      // Normalise a synchronously-throwing adapter callback into the same
      // retry path as a rejected fetch.
      Promise.resolve().then(() => refreshTicket(controller.signal)),
      timeout,
    ]).finally(() => {
      if (ticketRefreshController === controller) {
        ticketRefreshController = undefined;
        rejectTicketRefresh = undefined;
        if (ticketRefreshTimeoutTimer !== undefined) {
          clearTimeout(ticketRefreshTimeoutTimer);
          ticketRefreshTimeoutTimer = undefined;
        }
      }
    });
  }

  function connectWithFreshTicket(): void {
    if (disposed) return;
    if (options.refreshTicket === undefined || !ticketRefreshRequired) {
      originalSocketConnect();
      return;
    }
    if (ticketRefreshInFlight) {
      // A later reconnect cycle superseded the ticket fetch in progress.
      // Let its finally block start one fresh fetch for the newest generation
      // instead of allowing that older result to open a transport.
      ticketRefreshPendingConnect = true;
      return;
    }

    const generation = ticketRefreshGeneration;
    ticketRefreshInFlight = true;
    void refreshTicketWithTimeout()
      .then((result) => {
        if (disposed || generation !== ticketRefreshGeneration) return;
        if (result.kind === "unauthorized") {
          expireTicketSession();
          return;
        }
        // Socket constructor params are wrapped in Phoenix's closure(), so
        // mutating this object is observed when transportConnect builds the
        // next WebSocket URL. No second Socket instance is needed.
        params.ticket = result.ticket;
        ticketRefreshRequired = false;
        originalSocketConnect();
      })
      .catch(() => {
        if (disposed || generation !== ticketRefreshGeneration) return;
        retryTicketRefresh(generation);
      })
      .finally(() => {
        ticketRefreshInFlight = false;
        if (ticketRefreshPendingConnect && !disposed) {
          ticketRefreshPendingConnect = false;
          connectWithFreshTicket();
        }
      });
  }

  socketWithConnect.connect = connectWithFreshTicket;

  // Round 7 must-fix (issue #119): arm-time chain-provenance guard on
  // Phoenix's teardown. Phoenix's chain heartbeatTimeout → abnormalClose
  // → teardown(cb=scheduleTimeout) starts at teardown time; the eventual
  // cb (and its follow-on scheduleTimeout) must NOT execute if a rebuild
  // has re-baselined the socket in between. A fire-time compare against
  // a live global (round 6's allowedScheduleGen) is insufficient because
  // a completed reconnect brings the live generation back in line with
  // the stale chain's world view, letting it slip through (round 7
  // レビュー実測: 6000ms 遅延 + 途中 reconnect() で transportsCreated:3)。
  //
  // Capture cycleGeneration at teardown call time (arm time) in the
  // callback's closure. On cb fire, skip if the generation moved. This
  // closes the stuck-transport heartbeat chain regardless of the wall
  // clock — the same wrap covers our own reconnect() / disconnect()
  // teardown callbacks (they capture the current generation and match on
  // fire, so they proceed normally).
  //
  // Phoenix 1.8.x internal API — typeof guard makes a future upgrade
  // that renames/removes teardown fail loudly at test time (regression
  // test pins its existence).
  const socketWithTeardown = socket as unknown as {
    teardown?: (cb?: () => void, code?: number, reason?: string) => void;
  };
  if (typeof socketWithTeardown.teardown === "function") {
    const originalTeardown = socketWithTeardown.teardown.bind(socket);
    socketWithTeardown.teardown = (
      cb?: () => void,
      code?: number,
      reason?: string,
    ) => {
      // heartbeatTimeout reaches reconnectTimer through teardown() without
      // firing Socket.onClose/onError (Phoenix intentionally replaces the
      // transport callbacks while it closes it). Mark the ticket stale at
      // this lower-level common point so that native recovery is protected
      // too; explicit reconnect() takes this same path and remains coalesced.
      if (!disposed) requireFreshTicket();
      const teardownGen = cycleGeneration;
      originalTeardown(
        cb === undefined
          ? undefined
          : () => {
              if (cycleGeneration !== teardownGen) return;
              cb();
            },
        code,
        reason,
      );
    };
  }
  // Belt-and-suspenders: permanent kill switch on Phoenix's own
  // reconnectTimer for the terminal disconnect() case. The teardown
  // arm-time guard already blocks stale teardown-cb → scheduleTimeout
  // chains; this covers a non-teardown-originated scheduleTimeout
  // (Phoenix's onConnClose when an unclean close beats our
  // onclose=noop) after disposed=true.
  // Phoenix 1.8.x internal API — typeof guard.
  const timerInternals = socket as unknown as {
    reconnectTimer?: { scheduleTimeout?: () => void };
  };
  if (
    timerInternals.reconnectTimer &&
    typeof timerInternals.reconnectTimer.scheduleTimeout === "function"
  ) {
    const originalScheduleTimeout =
      timerInternals.reconnectTimer.scheduleTimeout.bind(
        timerInternals.reconnectTimer,
      );
    timerInternals.reconnectTimer.scheduleTimeout = () => {
      if (disposed) return;
      originalScheduleTimeout();
    };
  }
  handlers.onStatus("connecting");
  setupSocketHandlers(socket);
  socket.connect();
  let channel = subscribeChannel(socket);

  // Phoenix 1.8.7 internal-API accessor for cycle bookkeeping. clearHeartbeats()
  // is on the Socket prototype; reconnectTimer is a Timer
  // instance with reset(). Both are private fields but we
  // need them to defuse the self-resurrection path documented above — Phoenix
  // itself only clears them via onConnClose(), which stuck transports skip.
  // typeof guard makes a future Phoenix upgrade that removes/renames them
  // fail loudly at test time (regression test pins these existences).
  function drainPhoenixTimers(): void {
    const s = socket as unknown as {
      clearHeartbeats?: () => void;
      reconnectTimer?: { reset?: () => void };
    };
    if (typeof s.clearHeartbeats === "function") s.clearHeartbeats();
    if (typeof s.reconnectTimer?.reset === "function") s.reconnectTimer.reset();
  }

  return {
    disconnect: () => {
      clearPolicyChannel();
      // Terminal: block any in-flight reconnect's teardown callback from
      // rebuilding after we tear down (must-fix 2). Bumping the generation
      // is defence in depth — the disposed check alone is enough.
      disposed = true;
      cycleGeneration += 1;
      ticketRefreshGeneration += 1;
      ticketRefreshPendingConnect = false;
      abortTicketRefresh();
      cancelTicketRefreshRetry();
      // Drain Phoenix internal timers first. Without this the heartbeatTimer
      // can outlive teardown on a stuck transport and self-resurrect via
      // heartbeatTimeout → reconnectTimer.scheduleTimeout (ふじ再レビュー).
      drainPhoenixTimers();
      // Fire-and-forget leave (対称化: reconnect() 側と同じ try/catch)。
      try {
        channel.leave();
      } catch {
        // leave push の同期例外は握り潰す — teardown を止めない。
      }
      // ふじ round 4 レビュー must-fix 1 hardening: reconnect() と同じく
      // teardown cb 内でも drain を再実行する。disconnect() を呼ぶ時点で
      // 既に arm 済みの heartbeatTimeout → teardown → scheduleTimeout の
      // 非同期 chain は事前 drain の reset 時点では未 arm。cb 実行時に
      // 再 drain して in-flight schedule も潰す (drainPhoenixTimers は
      // idempotent)。disposed は上で true にしているので guard を通した
      // 再 arm は起きない。
      socket.disconnect(() => {
        drainPhoenixTimers();
      });
    },
    reconnect: () => {
      // ふじ再レビュー must-fix 1 (round 3): Socket は使い回し、Channel と
      // WebSocket transport を張り直す。
      // (a) disposed / cycleInFlight で terminal / 直列化 guard、
      // (b) generation snapshot で cb 実行時に「まだこの世代か」を再確認、
      // (c) Phoenix 内部 timer を明示停止して stuck transport 経由の
      //     自己復活を防ぐ、
      // (d) leave は fire-and-forget (dead transport 対策)、
      // (e) socket.disconnect の cb で new Channel を subscribe → socket.connect。
      if (disposed || cycleInFlight) return;
      clearPolicyChannel();
      cycleInFlight = true;
      const gen = ++cycleGeneration;

      // App.svelte invokes reconnect() for the browser's `online` event and
      // wake recovery. Treat that new external signal as a fresh outage, so
      // the next transient ticket failure starts from the first backoff step.
      resetTicketRefreshBackoff();

      // A wake rebuild must never put the ticket from the old transport on
      // the new URL. connectWithFreshTicket() also guards Phoenix's native
      // retry path, so this is safe even when close/error and wake signals
      // race each other.
      requireFreshTicket();

      drainPhoenixTimers();

      try {
        channel.leave();
      } catch {
        // leave push の同期例外は握り潰す — rebuild を止めない。
      }

      socket.disconnect(() => {
        if (disposed || gen !== cycleGeneration) return;
        // ふじ round 3 must-fix 2 hardening: teardown 中に発火した
        // heartbeatTimeout → teardown → reconnectTimer.scheduleTimeout の
        // chain は pre-drain の reset 時点では未 arm。cb 実行時に再度 drain
        // して in-flight schedule も潰す (drainPhoenixTimers は idempotent)。
        drainPhoenixTimers();
        // Socket instance は使い回し (window listener leak と自己復活防止)。
        // WS transport は socket.connect() が張り直す。Channel は Phoenix の
        // 自動 rejoin に頼らず明示的に new して join する (implicit rejoin は
        // stuck transport 由来の handler 無効化タイミングで join が飛ばない
        // 事例あり — ふじ round 2 実測)。
        channel = subscribeChannel(socket);
        socket.connect();
      });

      // cycleInFlight は microtask boundary で解除する。Phoenix teardown() の
      // waitForSocketClosed は readyState=CLOSED なら synchronous に callback
      // を呼ぶため、cb 内で cycleInFlight=false にすると同一 tick 内の連続
      // reconnect が全て新 cycle を起こしてしまう (visibilitychange と
      // online の near-simultaneous fire で socket が multiply する)。
      // microtask で解除すれば同一 tick は 1 cycle に coalesce、次 tick 以降は
      // 再走可能。
      queueMicrotask(() => {
        cycleInFlight = false;
      });
    },
    notifyOnline: () => {
      resetTicketRefreshBackoff();
      if (disposed || !ticketRefreshRequired) return;
      if (ticketRefreshInFlight) {
        // The old request may be stuck behind a captive portal/proxy. A new
        // online signal is useful evidence to abandon it and mint again.
        requireFreshTicket();
        return;
      }
      if (ticketRefreshRetryTimer !== undefined) {
        cancelTicketRefreshRetry();
        socketWithConnect.connect();
      }
    },
    sendInstruction: (agentId, text, attachmentIds) => {
      // Phoenix buffers a push made before the join and drops it unsent when
      // it times out, so a timeout would not mean "maybe delivered". Refuse
      // instead, which keeps INSTRUCTION_UNCONFIRMED true to its word.
      if (!socket.isConnected() || channel.state !== "joined") {
        return Promise.reject(new Error(INSTRUCTION_NOT_CONNECTED));
      }
      return pushAsync(
        channel,
        "instruction",
        {
          agent_id: agentId,
          text,
          ...(attachmentIds?.length ? { attachment_ids: attachmentIds } : {}),
          // A server from before `clear_action_marker` clears every marker of
          // the peer when this field is missing. This tab can outlive a
          // rollback to one.
          ...(actionMarkerSupported ? { action_marker_ids: [] } : {}),
        },
        INSTRUCTION_UNCONFIRMED,
      );
    },
    sendPermissionDecision: (agentId, requestId, allow, remember) =>
      pushAsync(channel, "permission_decision", {
        agent_id: agentId,
        request_id: requestId,
        allow,
        ...(allow && remember ? { remember } : {}),
      }),
    sendQuestionResponse: (agentId, requestId, answers, cancelled) =>
      pushAsync(channel, "question_response", {
        agent_id: agentId,
        request_id: requestId,
        answers,
        ...(cancelled ? { cancelled: true } : {}),
      }),
    sendInterrupt: (agentId) =>
      pushAsync(channel, "interrupt", { agent_id: agentId }),
    setModel: (agentId, model) =>
      pushAsync(channel, "set_model", { agent_id: agentId, model }),
    setEffort: (agentId, effort) =>
      pushAsync(channel, "set_effort", { agent_id: agentId, effort }),
    refreshModels: async (agentId) => {
      // ADR-0039 F9 v2 = 藤 review D2a: request_id + pending map so the
      // returned promise settles on the wrapper's refresh_models_result
      // envelope, not just the server ack. Register BEFORE the push so a
      // fast wrapper reply cannot arrive before we can correlate.
      const request_id = randomUUID();
      const promise = refreshPending.register(request_id);
      try {
        await pushAsync(channel, "refresh_models", {
          agent_id: agentId,
          request_id,
        });
      } catch (err) {
        refreshPending.cancel(
          request_id,
          `server ack failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return promise;
    },
    refreshEngineCatalog: async (hostId, engine, force) => {
      const request_id = randomUUID();
      // Register BEFORE sending so a fast catalog_result cannot arrive
      // before we can correlate it. The returned promise resolves on
      // catalog_result / rejects on disconnect / timeout / ack failure.
      const promise = catalogPending.register(request_id);
      try {
        await pushAsync(channel, "refresh_engine_catalog", {
          host_id: hostId,
          engine,
          request_id,
          ...(force === true ? { force: true } : {}),
        });
      } catch (err) {
        // 藤 review B: fold ack-failure into the SAME rejection path as
        // catalog_result / disconnect / timeout so `promise` is the single
        // observable rejection source (previously we `throw err` here AND
        // rejected `promise`, producing an unhandled rejection on any
        // caller that read only `promise`).
        catalogPending.cancel(
          request_id,
          `server ack failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return promise;
    },
    getRestoreCwd: async (agentId) => {
      if (!restoreCwdSupported) return null;
      const reply = await pushAsyncReply(channel, "get_restore_cwd", {
        agent_id: agentId,
      });
      const cwd = policyObject(reply) ? reply.restore_cwd : null;
      return typeof cwd === "string" && cwd !== "" ? cwd : null;
    },
    getDeliveryPolicy: async (agentId) => {
      const value = await policyRequest("get_delivery_policy", { agent_id: agentId });
      if (!policyObject(value) || value.agent_id !== agentId) throw new DeliveryPolicyError("invalid_reply", undefined, undefined, true);
      return parseDeliveryPolicy(value.delivery_policy);
    },
    setDeliveryPolicy: async (agentId, policy, expectedRevision) => {
      if (!policyRevision(expectedRevision) || (policy !== "on" && policy !== "off")) throw new DeliveryPolicyError("invalid_payload");
      const value = await policyRequest("set_delivery_policy", { agent_id: agentId, policy, expected_revision: expectedRevision });
      if (!policyObject(value) || !policyRevision(value.revision) || value.status !== "pending")
        throw new DeliveryPolicyError("invalid_reply", undefined, undefined, true);
      return { revision: value.revision, status: "pending" };
    },
    setPermissionMode: (agentId, mode) =>
      pushAsync(channel, "set_permission_mode", { agent_id: agentId, mode }),
    fetchStatusLineHistory: async (agentId) => {
      const entries = parseStatusLineHistory(
        await pushAsyncReply(channel, "status_line_history", { agent_id: agentId }),
      );
      if (entries === null) throw new Error("error");
      return entries;
    },
    setStatusLineRetention: (retention) =>
      pushAsync(channel, "set_status_line_retention", { retention }),
    clearStatusLine: (agentId) => pushAsync(channel, "clear_status_line", { agent_id: agentId }),
    setPermission: async (agentId, patch) =>
      setPermissionAckOf(
        await pushAsyncReply(channel, "set_permission", {
          agent_id: agentId,
          ...patch,
        }),
      ),
    // `display_name` (issue #209 D23): the server's field-extraction
    // helper (`extract_name_field/1`) still accepts the legacy `name` key
    // during the compatibility window, but this client — built alongside
    // the server that introduces the new key — sends the new one.
    renameAgent: (agentId, name) =>
      pushAsync(channel, "rename_agent", {
        agent_id: agentId,
        display_name: name,
      }),
    clearHistory: (agentId) =>
      pushAsync(channel, "clear_history", { agent_id: agentId }),
    deleteAgent: (agentId) =>
      pushAsync(channel, "delete_agent", { agent_id: agentId }),
    stop: (agentId) =>
      pushAsync(channel, "stop", {
        host_id: hostIdFromAgentId(agentId),
        agent_id: agentId,
      }),
    restart: (agentId) => {
      // Phoenix would buffer the push and send it after a rejoin: a restart
      // the operator was told did not happen must not run later.
      if (!socket.isConnected() || channel.state !== "joined") {
        return Promise.reject(new Error(RESTART_NOT_CONNECTED));
      }
      return pushAsync(
        channel,
        "restart",
        { host_id: hostIdFromAgentId(agentId), agent_id: agentId },
        RESTART_UNCONFIRMED,
      );
    },
    restore: (agentId) =>
      pushAsync(channel, "restore", { agent_id: agentId }),
    resumeSession: (agentId, sessionId) =>
      pushAsync(channel, "resume_session", {
        agent_id: agentId,
        session_id: sessionId,
      }),
    sendSessionReset: (agentId, mode) =>
      pushAsync(channel, "session_reset", {
        agent_id: agentId,
        mode,
      }),
    spawn: (request) =>
      new Promise((resolve, reject) => {
        pushVersioned(channel, "spawn", { ...request })
          .receive("ok", (resp: { agent_id?: unknown; room_id?: unknown }) =>
            typeof resp?.agent_id === "string"
              ? resolve({
                  agentId: resp.agent_id,
                  ...(typeof resp.room_id === "string" ? { roomId: resp.room_id } : {}),
                })
              : reject(new Error("error")),
          )
          .receive("error", (reason: { reason?: string } | undefined) =>
            reject(new Error(reason?.reason ?? "error")),
          )
          .receive("timeout", () => reject(new Error("timeout")));
      }),
    getLaunchDefaults: () =>
      new Promise((resolve, reject) => {
        pushVersioned(channel, "launch_defaults", {})
          .receive("ok", (resp: { defaults?: unknown }) =>
            resolve(parseLaunchDefaults(resp?.defaults)),
          )
          .receive("error", (reason: { reason?: string } | undefined) =>
            reject(new Error(reason?.reason ?? "error")),
          )
          .receive("timeout", () => reject(new Error("timeout")));
      }),
    listSessionEvents: async (agentId) =>
      parseSessionLifecycleReply(await pushAsyncReply(channel, "list_session_events", { agent_id: agentId })),
    listConversations: (scope) =>
      new Promise((resolve, reject) => {
        pushVersioned(
          channel, "list_conversations", scope === undefined ? {} : { scope },
        )
          .receive("ok", (resp: { conversations?: unknown; conversations_incomplete?: unknown }) => {
            const conversations = parseConversationList(resp?.conversations) as ConversationList;
            Object.defineProperty(conversations, "incomplete", {
              value: resp?.conversations_incomplete === true,
              enumerable: false,
            });
            resolve(conversations);
          })
          .receive("error", (reason: { reason?: string } | undefined) =>
            reject(new Error(reason?.reason ?? "error")),
          )
          .receive("timeout", () => reject(new Error("timeout")));
      }),
    clearActionMarker: (agentId, id) =>
      pushAsync(channel, "clear_action_marker", { agent_id: agentId, id }),
    answerOperatorQuestion: ({ id, revision, content }, option, comment,
      order = []) =>
      questionRequest(questionsSupported, "answer_operator_question", id, {
        question_id: id, revision, ...(option ? { option } : {}),
        ...(content.order && order.length ? { order } : {}),
        ...(comment.trim() ? { question_comment: comment } : {}),
        // Sent only by a view that drops a selection on a rewritten question.
        ...(questionExchangesSupported ? { knows_revisions: true } : {}),
        // Only for an order question: every other request stays as before,
        // because an older server refuses this field.
        ...(content.order ? { knows_order: true } : {}),
      }, question => question.state !== "open"),
    askBackOperatorQuestion: ({ id, revision }, comment) =>
      questionRequest(questionExchangesSupported, "ask_back_operator_question",
        id, { question_id: id, revision, question_comment: comment },
        question => question.state !== "open" || !!question.exchanges?.length),
    readStateSheet: (roomId, requestId) => {
      if (!sheetsSupported || channel.state !== "joined" ||
          !socket.isConnected()) {
        return Promise.reject(new Error("unavailable"));
      }
      return pushAsync(channel, "read_state_sheet",
        { room_id: roomId, request_id: requestId });
    },
    closeConversation: (conversationId) =>
      pushAsync(channel, "close_conversation", {
        conversation_id: conversationId,
      }),
    createRoom: (name) => pushRoomReply(channel, "create_room", { name }, parseRoomReply),
    setRoomRepresentative: async (roomId, agentId) => {
      const reply = await pushAsyncReply(channel, "set_room_representative", {
        room_id: roomId, agent_id: agentId,
      });
      if (!policyObject(reply) || reply.room_id !== roomId ||
          reply.representative_agent_id !== agentId) throw new Error("invalid_reply");
    },
    renameRoom: (roomId, name) =>
      pushRoomReply(channel, "rename_room", { room_id: roomId, name }, parseRoomReply),
    deleteRoom: (roomId) =>
      pushRoomReply(channel, "delete_room", { room_id: roomId }, parseRoomChange),
    moveAgent: (agentId, roomId) =>
      pushRoomReply(channel, "move_agent", { agent_id: agentId, room_id: roomId }, parseRoomChange),
    previewRoomMove: (agentId, roomId) =>
      pushRoomReply(channel, "preview_room_move", { agent_id: agentId, room_id: roomId }, parseRoomPreview),
    previewRoomDelete: (roomId) =>
      pushRoomReply(channel, "preview_room_delete", { room_id: roomId }, parseRoomPreview),
    listClients: async () => {
      if (!clientListSupported || channel.state !== "joined" || !socket.isConnected()) {
        throw new Error("unavailable");
      }
      const reply = await pushAsyncReply(channel, "list_clients", {});
      if (!policyObject(reply) || !Array.isArray(reply.clients) ||
          !reply.clients.every(isConnectedClient) ||
          reply.clients.filter((row) => row.self).length !== 1) {
        throw new Error("invalid_reply");
      }
      return reply.clients;
    },
    listUsers: () =>
      new Promise((resolve, reject) => {
        pushVersioned(channel, "list_users", {})
          .receive("ok", (resp: { users?: unknown }) =>
            resolve(parseUserList(resp?.users)),
          )
          .receive("error", (reason: { reason?: string } | undefined) =>
            reject(new Error(reason?.reason ?? "error")),
          )
          .receive("timeout", () => reject(new Error("timeout")));
      }),
    // `display_name` (issue #209 D23 vocabulary, reused here per
    // renameAgent's own doc: this client sends the canonical key, the
    // server's extract_name_field/1 still accepts legacy `name` too).
    renameUser: (userId, name) =>
      pushAsync(channel, "rename_user", {
        user_id: userId,
        display_name: name,
      }),
    enumerateSessions: (hostId, cwd, engine) =>
      pushAsync(channel, "enumerate_sessions", {
        host_id: hostId,
        cwd,
        ...(engine === undefined ? {} : { engine }),
      }),
    enumerateAgentSessions: (agentId) =>
      pushAsync(channel, "enumerate_sessions", {
        host_id: hostIdFromAgentId(agentId),
        agent_id: agentId,
      }),
    attachOpen: (agentId, meta) =>
      pushAsync(channel, "attach_open", { agent_id: agentId, ...meta }),
    attachChunk: (data) => {
      // Fire-and-forget binary frame: phoenix.js automatically encodes
      // ArrayBuffer payloads as a V2 binary frame. The server's handler
      // returns :noreply so awaiting a reply would only ever time out.
      //
      // ADR-0015 carve-out (issue #208): the only client -> server message
      // that bypasses `pushVersioned`. A binary frame carries a fixed
      // length-prefixed header plus raw bytes — there is no JSON object to
      // put a `version` key in, so stamping one would need a wire change
      // (i.e. a protocol version bump), which #208 rules out of scope.
      // Recorded as a permanent exception in `docs/specs/protocol.md`.
      channel.push("attach_chunk", data);
    },
    attachClose: (agentId, uploadId) =>
      pushAsync(channel, "attach_close", {
        agent_id: agentId,
        upload_id: uploadId,
      }),
    uploadFile: async (agentId, file, onProgress) => {
      const upload_id = randomUUID();
      const buffer = await file.arrayBuffer();
      const size = buffer.byteLength;
      const chunks = Math.max(1, Math.ceil(size / ATTACH_CHUNK_SIZE));
      await pushAsync(channel, "attach_open", {
        agent_id: agentId,
        upload_id,
        filename: file.name,
        mime: file.type,
        size,
        chunks,
      });
      for (let i = 0; i < chunks; i++) {
        const start = i * ATTACH_CHUNK_SIZE;
        const end = Math.min(start + ATTACH_CHUNK_SIZE, size);
        const chunkBytes = new Uint8Array(buffer.slice(start, end));
        // Same ADR-0015 binary-frame carve-out as `attachChunk` above.
        channel.push("attach_chunk", buildChunkPayload(upload_id, i, chunkBytes));
        onProgress?.(i + 1, chunks);
      }
      await pushAsync(channel, "attach_close", {
        agent_id: agentId,
        upload_id,
      });
      return upload_id;
    },
  };
}

/** Socket endpoint derived from the page origin (Phoenix-served build). */
export function defaultSocketUrl(location: Location): string {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}/client`;
}
