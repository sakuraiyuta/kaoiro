import { AppServerTransport } from "./app_server_transport.js";
import type { AppServerRateLimits } from "./app_server_telemetry.js";
import type { CodexRateLimitSnapshot, CodexRateLimitWindow } from "./rollout.js";

export type StartupRateLimitTransportFactory = () => Pick<AppServerTransport, "readRateLimits" | "close">;

export function codexAccountRateLimits(
  account: AppServerRateLimits,
): Map<CodexRateLimitWindow, CodexRateLimitSnapshot> {
  // An anonymous legacy bucket cannot prove that it belongs to Codex's meter.
  const windows = account.buckets.find((bucket) => bucket.limitId === "codex")?.windows;
  return new Map(Object.entries(windows ?? {}) as Array<[
    CodexRateLimitWindow, CodexRateLimitSnapshot
  ]>);
}

/** Why a completed account read shows no Codex window (diagnostics only). */
export function codexUsageGap(account: AppServerRateLimits): "error" | "no_window" | undefined {
  if (account.readStatus === "unavailable") return "error";
  return codexAccountRateLimits(account).size === 0 ? "no_window" : undefined;
}

export async function readStartupRateLimits(
  signal?: AbortSignal,
  engineExecutable?: string,
  createTransport?: StartupRateLimitTransportFactory,
): Promise<Map<CodexRateLimitWindow, CodexRateLimitSnapshot>> {
  if (signal?.aborted) return new Map();
  const transport = createTransport?.() ?? new AppServerTransport(
    engineExecutable === undefined ? {} : { engineExecutable },
  );
  const abort = () => { void transport.close(); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const account = await transport.readRateLimits();
    if (codexUsageGap(account) === "error") throw new Error("account usage unavailable");
    return codexAccountRateLimits(account);
  } finally {
    signal?.removeEventListener("abort", abort);
    await transport.close();
  }
}
