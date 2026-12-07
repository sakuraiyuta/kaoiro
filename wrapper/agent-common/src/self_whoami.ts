// The self-disclosure allow-list for `whoami` (ADR-0021 F6-9). Independent
// of the peer directory's key list; only value validators are shared.

import {
  MODEL_SOURCES,
  PERMISSION_APPROVALS,
  PERMISSION_ENFORCEMENTS,
  PERMISSION_MODES,
  PERMISSION_SANDBOXES,
  deliveryModesFrom,
  deliveryStatusFrom,
  isWrapperBuildIdentityValid,
  projectContext,
  projectRateLimits,
  roomFrom,
  validDisplayNameOrNull,
} from "@kaoiro/wrapper-core";

/** Values whose only source is a provider. A missing provider is
 *  `undefined` (or `null` for a failed read); the host snapshot never
 *  stands in for one of these. */
export interface SelfProviderValues {
  identity: { display_name?: unknown; room?: unknown } | null;
  delivery: unknown;
  replyBasis?: unknown;
  deliveryModes?: unknown;
}

const HOST_STRINGS = ["agent_id", "engine", "model", "effort", "cwd", "session_id", "fast_mode"] as const;
const REPLY_BASES: readonly unknown[] = ["v1", "legacy", "pending"];
const DISPLAYED_MODEL_SOURCES: readonly unknown[] = [...MODEL_SOURCES, "fallback"];

const UNKNOWN_BUILD = { revision: "unknown", dirty: false, version: "unknown", channel: "dev" } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function personaFrom(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const persona: Record<string, string> = {};
  if (typeof value.id === "string" && value.id !== "") persona.id = value.id;
  if (typeof value.name === "string" && value.name !== "") persona.name = value.name;
  if (typeof value.sprite_set === "string" && value.sprite_set !== "") persona.sprite_set = value.sprite_set;
  return persona;
}

function permissionFrom(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const { sandbox, approval, enforcement } = value;
  if (!(PERMISSION_SANDBOXES as ReadonlySet<unknown>).has(sandbox)) return undefined;
  if (!(PERMISSION_APPROVALS as ReadonlySet<unknown>).has(approval)) return undefined;
  if (enforcement !== undefined && !(PERMISSION_ENFORCEMENTS as ReadonlySet<unknown>).has(enforcement)) {
    return undefined;
  }
  return {
    sandbox: sandbox as string,
    approval: approval as string,
    ...(enforcement === undefined ? {} : { enforcement: enforcement as string }),
  };
}

function approvalModeFrom(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const { id, name, available } = value;
  if (typeof id !== "string" || id === "") return undefined;
  if (!Array.isArray(available) || !available.every((mode) => typeof mode === "string")) return undefined;
  if (name !== undefined && typeof name !== "string") return undefined;
  return { id, ...(name === undefined ? {} : { name }), available: [...available] };
}

function buildFrom(value: unknown): Record<string, unknown> {
  if (!isWrapperBuildIdentityValid(value)) return { ...UNKNOWN_BUILD };
  return {
    revision: value.revision,
    dirty: value.dirty,
    version: value.version,
    channel: value.channel,
    ...(value.branch === undefined ? {} : { branch: value.branch }),
  };
}

/** Builds the `whoami` result from two disjoint parts: the host snapshot,
 *  through the host rows of the self allow-list, and the provider values,
 *  each only from its own provider. Any other key is omitted. */
export function projectSelfWhoami(host: unknown, providers: SelfProviderValues): Record<string, unknown> {
  const h = isPlainObject(host) ? host : {};
  const out: Record<string, unknown> = {};

  for (const key of HOST_STRINGS) {
    const value = h[key];
    if (typeof value === "string" && value !== "") out[key] = value;
  }
  const persona = personaFrom(h.persona);
  if (persona !== undefined) out.persona = persona;
  if (typeof h.state === "string") out.state = h.state;
  if (DISPLAYED_MODEL_SOURCES.includes(h.model_source)) out.model_source = h.model_source;
  if ((MODEL_SOURCES as readonly unknown[]).includes(h.effort_source)) out.effort_source = h.effort_source;
  if ((PERMISSION_MODES as readonly unknown[]).includes(h.permission_mode)) out.permission_mode = h.permission_mode;
  const permission = permissionFrom(h.permission);
  if (permission !== undefined) out.permission = permission;
  if (typeof h.network_access === "boolean") out.network_access = h.network_access;
  const approvalMode = approvalModeFrom(h.approval_mode);
  if (approvalMode !== undefined) out.approval_mode = approvalMode;
  const context = projectContext(h.context);
  if (context !== undefined) out.context = context;
  const rateLimits = projectRateLimits(h.rate_limits);
  if (rateLimits !== undefined) out.rate_limits = rateLimits;
  out.build = buildFrom(h.build);

  const identity = providers.identity;
  const displayName = typeof identity?.display_name === "string"
    ? validDisplayNameOrNull(identity.display_name)
    : null;
  if (displayName !== null) out.display_name = displayName;
  const room = roomFrom(identity?.room);
  if (room !== undefined) out.room = room;
  const delivery = deliveryStatusFrom(providers.delivery);
  if (delivery !== undefined) out.inter_agent_delivery = delivery;
  if (REPLY_BASES.includes(providers.replyBasis)) out.inter_agent_reply_basis = providers.replyBasis;
  const modes = providers.deliveryModes === "legacy" || providers.deliveryModes === "pending"
    ? providers.deliveryModes
    : deliveryModesFrom(providers.deliveryModes);
  if (modes !== undefined) out.delivery_modes = modes;
  return out;
}
