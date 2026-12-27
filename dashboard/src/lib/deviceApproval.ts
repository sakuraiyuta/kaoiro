import { msg } from "./i18n/index.svelte";

export interface DeviceLookup {
  /** Normalized by the server. */
  userCode: string;
  /** The client's own claim about itself; not a basis for trust. */
  clientId: string;
  issuedAt: string;
  /** Seconds left, as of the response. */
  expiresIn: number;
  identity: { provider: string; uid: string };
  role: string;
}

export type DeviceErrorKind =
  | "unknown_code"
  | "expired"
  | "rate_limited"
  | "already_decided"
  | "identity_changed"
  // 401: the session ended; 403: a shared-token session, which cannot approve.
  | "unauthorized"
  | "oauth_session_required"
  | "generic";

export interface DeviceError {
  kind: DeviceErrorKind;
  /** Seconds, for `rate_limited`. */
  retryAfter?: number;
}

export type DeviceResult<T> = { ok: true; value: T } | { ok: false; error: DeviceError };

const GENERIC: DeviceResult<never> = { ok: false, error: { kind: "generic" } };

async function post(path: string, body: unknown): Promise<Response | null> {
  try {
    return await fetch(path, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return null;
  }
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = (await res.json()) as unknown;
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// The status and `error` code of a non-2xx answer (design §4.2 / §4.8).
async function failure(res: Response): Promise<DeviceResult<never>> {
  const body = await readJson(res);
  const code = body !== null && typeof body.error === "string" ? body.error : null;
  switch (res.status) {
    case 401:
      return { ok: false, error: { kind: "unauthorized" } };
    case 403:
      return code === "oauth_session_required"
        ? { ok: false, error: { kind: "oauth_session_required" } }
        : GENERIC;
    case 404:
      return code === "unknown_code" ? { ok: false, error: { kind: "unknown_code" } } : GENERIC;
    case 409:
      return code === "already_decided" || code === "identity_changed"
        ? { ok: false, error: { kind: code } }
        : GENERIC;
    case 410:
      return code === "expired" ? { ok: false, error: { kind: "expired" } } : GENERIC;
    case 429: {
      const retryAfter = body?.retry_after;
      return code === "rate_limited" && typeof retryAfter === "number" && retryAfter >= 0
        ? { ok: false, error: { kind: "rate_limited", retryAfter } }
        : GENERIC;
    }
    default:
      return GENERIC;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseLookup(body: Record<string, unknown>): DeviceLookup | null {
  const { user_code, client_id, issued_at, expires_in, identity, role } = body;
  if (
    typeof user_code !== "string" ||
    typeof client_id !== "string" ||
    typeof issued_at !== "string" ||
    typeof expires_in !== "number" ||
    !Number.isFinite(expires_in) ||
    !isRecord(identity) ||
    typeof identity.provider !== "string" ||
    typeof identity.uid !== "string" ||
    typeof role !== "string"
  ) {
    return null;
  }
  return {
    userCode: user_code,
    clientId: client_id,
    issuedAt: issued_at,
    expiresIn: expires_in,
    identity: { provider: identity.provider, uid: identity.uid },
    role,
  };
}

/** `POST /session/device/lookup`. The code goes as typed; the server
 *  normalizes it. */
export async function lookupDeviceCode(userCode: string): Promise<DeviceResult<DeviceLookup>> {
  const res = await post("/session/device/lookup", { user_code: userCode });
  if (res === null) return GENERIC;
  if (!res.ok) return failure(res);
  const body = await readJson(res);
  const info = body === null ? null : parseLookup(body);
  return info === null ? GENERIC : { ok: true, value: info };
}

export type DeviceDecision = "approve" | "deny";

/** `POST /session/device/decision`. Resolves to the new state name. */
export async function decideDeviceCode(
  userCode: string,
  decision: DeviceDecision,
  identity: DeviceLookup["identity"],
): Promise<DeviceResult<string>> {
  const res = await post("/session/device/decision", { user_code: userCode, decision, identity });
  if (res === null) return GENERIC;
  if (!res.ok) return failure(res);
  const body = await readJson(res);
  return body !== null && typeof body.state === "string"
    ? { ok: true, value: body.state }
    : GENERIC;
}

/** "N min M s" (or "N 分 M 秒") for a remaining time in seconds, worded by the
 *  current locale. */
export function formatRemaining(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  const t = msg().deviceApproval;
  return minutes === 0
    ? t.remainingSeconds({ seconds: rest })
    : t.remainingMinutes({ minutes, seconds: rest });
}
