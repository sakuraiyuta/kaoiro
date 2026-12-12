import type { AppliedDeliverySnapshot } from "./delivery-settings.js";
// Orchestrator for the `refresh_engine_catalog` request (Option E,
// ADR-0039). Validates the incoming payload, coalesces onto the runner's
// per-engine memory cache + dedup mutex, and — on a successful probe —
// re-registers the host so LaunchDialog picks up the fresh catalog via the
// ordinary `hosts` broadcast. Emits a paired EngineCatalogResult in every
// case so the client's toast + dedup can settle by request_id.

import type {
  CodexAuthMode,
} from "./codex-auth.js";
import type {
  EngineCatalogFailReason,
  EngineCatalogResult,
  EngineKind,
  EngineModelInfo,
  RunnerRegister,
} from "@kaoiro/protocol";
import { resolveCodexCatalog } from "@kaoiro/codex";
import { buildRegister, type RunnerConfig } from "./config.js";
import type { BuildInfo } from "./build_info.js";
import { ClaudeCatalogCache } from "./claude_catalog_cache.js";
import { runClaudeProbe } from "@kaoiro/claude-code/probe-client";
import type { ProbeOutcome } from "@kaoiro/claude-code/probe-client";
import { storedEngineExecutable } from "./engines.js";
import { runCodexModelListProbe } from "./codex_model_list_probe.js";

/** Engines whose launch catalog can be freshened via a live probe. Codex
 *  joined with issue #1560 (ADR-0083); every other engine is rejected as
 *  unsupported_engine (fail-loud rather than silent no-op). */
const LIVE_PROBE_ENGINES: readonly EngineKind[] = ["claude-code", "codex"];

export interface RefreshEngineCatalogDeps {
  /** Host identity established by this runner invocation. */
  getHostId: () => string;
  cache: ClaudeCatalogCache;
  /** The Codex `model/list` cache (issue #1560). Absent = Codex refreshes
   *  are unsupported, as before. */
  codexCache?: ClaudeCatalogCache;
  /** Injectable for tests; defaults to runCodexModelListProbe. */
  codexProbe?: () => Promise<ProbeOutcome>;
  getCurrentConfig: () => RunnerConfig;
  getDeliverySnapshot?: () => AppliedDeliverySnapshot;
  getCodexAuthMode: () => CodexAuthMode;
  /** Preserve the Antigravity catalog observed at startup during Claude refreshes. */
  getAntigravityCatalog: () => EngineModelInfo[] | undefined;
  /** Current process-local `agy --version` observation; passed into every
   *  register rebuild so catalog refresh cannot erase it. */
  getAntigravityCliVersion: () => string | undefined;
  /** Live getter for the runner's Grok catalog (grok-catalog.ts), so a
   *  Claude refresh keeps it in the rebuilt register. */
  getGrokCatalog?: () => EngineModelInfo[] | undefined;
  getMuseCatalog?: () => EngineModelInfo[] | undefined;
  updateRegister: (register: RunnerRegister<EngineKind>) => void;
  sendCatalogResult: (result: EngineCatalogResult) => void;
  /** issue #218: fixed for the process's whole lifetime (computed once at
   *  startup from the built artifact, never reloaded), so — unlike the
   *  live getters above — a plain captured value, not a getter. */
  buildInfo: BuildInfo;
  /** Injectable for tests; defaults to the real probe. */
  probe?: () => Promise<ProbeOutcome>;
}

interface ParsedRefreshRequest {
  engine: EngineKind;
  request_id: string;
  force: boolean;
}

/** Best-effort structural parse — anything malformed is dropped silently:
 *  the client can retry, and there is nothing to reply to without a valid
 *  request_id. Only `engine` + `request_id` are strictly required. */
function parsePayload(payload: unknown): ParsedRefreshRequest | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const engine = p.engine;
  const request_id = p.request_id;
  if (typeof engine !== "string" || engine === "") return null;
  if (typeof request_id !== "string" || request_id === "") return null;
  return {
    engine: engine as EngineKind,
    request_id,
    force: p.force === true,
  };
}

/** Build a refresh_engine_catalog handler bound to the runner's live cache,
 *  register push, and result sink. Returns a function suitable for
 *  `RunnerLink.onRefreshEngineCatalog`. */
export function makeRefreshEngineCatalogHandler(
  deps: RefreshEngineCatalogDeps,
): (payload: unknown) => void {
  return (payload: unknown) => {
    const req = parsePayload(payload);
    if (req === null) return;

    if (
      !LIVE_PROBE_ENGINES.includes(req.engine) ||
      (req.engine === "codex" && deps.codexCache === undefined)
    ) {
      emitFailure(deps, req, "unsupported_engine");
      return;
    }

    // Fire-and-forget: RunnerLink's channel.on callback is sync-void, but
    // the probe is async. Errors inside are caught locally so a bug here
    // cannot crash the runner.
    void handle(deps, req).catch((err) => {
      process.stderr.write(
        `runner: refresh_engine_catalog handler crashed: ${String(err)}\n`,
      );
      emitFailure(deps, req, "cli_error", err);
    });
  };
}

async function handle(
  deps: RefreshEngineCatalogDeps,
  req: ParsedRefreshRequest,
): Promise<void> {
  const config = deps.getCurrentConfig();
  if (req.engine === "codex" && deps.getCodexAuthMode() !== "chatgpt") {
    // A live catalog replaces only the ChatGPT plan catalog; API-key auth
    // was not measured (issue #1560). Nothing is probed and the advertised
    // catalog stays as it is.
    deps.sendCatalogResult({
      version: "0",
      host_id: deps.getHostId(),
      engine: req.engine,
      request_id: req.request_id,
      ok: true,
      models_count: resolveCodexCatalog(
        deps.getCodexAuthMode(),
        config.codex?.chatgpt_plan,
        config.codex?.extra_models,
      ).length,
    });
    return;
  }
  const outcome = req.engine === "codex"
    ? await deps.codexCache!.refresh(
      deps.codexProbe ?? (() => runCodexModelListProbe()),
      req.force,
    )
    : await deps.cache.refresh(
      deps.probe ?? (() => runClaudeProbe({
        engineExecutable: storedEngineExecutable("claude-code"),
      })),
      req.force,
    );

  if (outcome.ok && outcome.models !== undefined) {
    // Only push a new register when the cache actually just changed —
    // a cache-hit reply (`source: "cache"`) means the register already
    // carries these models, and the dedup fan-out is also tagged "cache"
    // so exactly ONE updateRegister happens per real probe (藤 review medium
    // item + concurrent-dedup 抑制).
    if (outcome.source !== ClaudeCatalogCache.CACHE_HIT) {
      // Both caches feed the rebuild, so refreshing one engine keeps the
      // other's live catalog in the register.
      const nextRegister = buildRegister(
        config,
        deps.getAntigravityCliVersion(),
        deps.getCodexAuthMode(),
        deps.cache.getStale() ?? undefined,
        deps.buildInfo,
        deps.getAntigravityCatalog(),
        deps.getDeliverySnapshot?.(),
        deps.getGrokCatalog?.(),
        deps.getMuseCatalog?.(),
        deps.codexCache?.getStale() ?? undefined,
      );
      deps.updateRegister(nextRegister);
    }

    deps.sendCatalogResult({
      version: "0",
      host_id: deps.getHostId(),
      engine: req.engine,
      request_id: req.request_id,
      ok: true,
      models_count: outcome.models.length,
    });
    return;
  }

  const reason: EngineCatalogFailReason = outcome.reason ?? "cli_error";
  emitFailure(deps, req, reason);
}

function emitFailure(
  deps: RefreshEngineCatalogDeps,
  req: ParsedRefreshRequest,
  reason: EngineCatalogFailReason,
  cause?: unknown,
): void {
  if (cause !== undefined) {
    process.stderr.write(
      `runner: engine catalog probe failed (${req.engine}, ${reason}): ${String(cause)}\n`,
    );
  }
  deps.sendCatalogResult({
    version: "0",
    host_id: deps.getHostId(),
    engine: req.engine,
    request_id: req.request_id,
    ok: false,
    reason,
  });
}
