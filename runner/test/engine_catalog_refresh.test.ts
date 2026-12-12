import "../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it, vi } from "vitest";
import type {
  EngineCatalogResult,
  EngineModelInfo,
  RunnerRegister,
} from "@kaoiro/protocol";
import { ClaudeCatalogCache } from "../src/claude_catalog_cache.js";
import { makeRefreshEngineCatalogHandler } from "../src/engine_catalog_refresh.js";
import type { ProbeOutcome } from "@kaoiro/claude-code/probe-client";
import { buildRegister, type RunnerConfig } from "../src/config.js";
import type { CodexAuthMode } from "../src/codex-auth.js";
import type { BuildInfo } from "../src/build_info.js";

const CONFIG: RunnerConfig = {
  host_id: "lab-pc-1",
  server_url: "ws://localhost:4000/runner",
  cwd_allowlist: ["/tmp/x"],
  capabilities: ["claude-code", "codex", "antigravity"],
  codex: {
    extra_models: [{ value: "gpt-extra", display_name: "GPT Extra" }],
  },
  antigravity: {
    extra_models: [{ value: "agy-extra", display_name: "AGY Extra" }],
  },
};

// A live-probed Antigravity catalog entry absent from the pinned snapshot:
// stands in for `runner-cli.ts`'s `antigravityCatalog`.
const ANTIGRAVITY_LIVE_CATALOG: EngineModelInfo[] = [
  { value: "gemini-3.8-flash-high", display_name: "Gemini 3.8 Flash High" },
];

// Distinct from ANTIGRAVITY_LIVE_CATALOG so a test can tell "the getter's
// value at handler-construction time" apart from "the getter's value at
// refresh time".
const ANTIGRAVITY_STALE_CATALOG: EngineModelInfo[] = [
  { value: "gemini-3.6-flash-high", display_name: "Gemini 3.6 Flash High" },
];

const BUILD_INFO: BuildInfo = {
  revision: "unknown",
  dirty: false,
  built_at: "unknown",
};

const MODELS: EngineModelInfo[] = [
  { value: "default", display_name: "Default", description: "" },
  { value: "opus[1m]", display_name: "Opus 1M", description: "" },
];

/** Build a handler wired to fresh spies so each test starts from a clean
 *  slate. Returns the handler plus the recorders callers can assert on. */
function makeHarness(
  probeImpl: () => Promise<ProbeOutcome> = async () => ({
    ok: true,
    models: MODELS,
    elapsed_ms: 12,
    source: "init",
  }),
  getAntigravityCatalog: () => EngineModelInfo[] | undefined = () => undefined,
) {
  const cache = new ClaudeCatalogCache({ ttlMs: 60_000 });
  const registers: RunnerRegister[] = [];
  const results: EngineCatalogResult[] = [];
  const codexAuthMode: CodexAuthMode = "unknown";
  const handler = makeRefreshEngineCatalogHandler({
    getHostId: () => "lab-pc-1",
    cache,
    getCurrentConfig: () => CONFIG,
    getCodexAuthMode: () => codexAuthMode,
    getAntigravityCatalog,
    getAntigravityCliVersion: () => "agy-cli 1.2.3",
    updateRegister: (r) => registers.push(r),
    sendCatalogResult: (r) => results.push(r),
    buildInfo: BUILD_INFO,
    probe: probeImpl,
  });
  return { handler, registers, results, cache };
}

const LIVE_CODEX: EngineModelInfo[] = [
  { value: "gpt-live-a", display_name: "Live A", effort_levels: ["low"] },
  { value: "gpt-live-b", display_name: "Live B" },
];

const codexValues = (register: RunnerRegister) =>
  register.engines?.find((e) => e.id === "codex")?.models.map((m) => m.value) ?? [];

/** A handler wired with both engine caches, as runner-cli.ts wires it. */
function makeCodexHarness(
  codexProbe: () => Promise<ProbeOutcome>,
  codexAuthMode: CodexAuthMode = "chatgpt",
) {
  const cache = {
    claude: new ClaudeCatalogCache({ ttlMs: 60_000 }),
    codex: new ClaudeCatalogCache({ ttlMs: 60_000 }),
  };
  const registers: RunnerRegister[] = [];
  const results: EngineCatalogResult[] = [];
  const handler = makeRefreshEngineCatalogHandler({
    getHostId: () => "lab-pc-1",
    cache: cache.claude,
    codexCache: cache.codex,
    codexProbe,
    getCurrentConfig: () => ({ ...CONFIG, codex: { ...CONFIG.codex, chatgpt_plan: "plus" } }),
    getCodexAuthMode: () => codexAuthMode,
    getAntigravityCatalog: () => undefined,
    getAntigravityCliVersion: () => "agy-cli 1.2.3",
    updateRegister: (r) => registers.push(r),
    sendCatalogResult: (r) => results.push(r),
    buildInfo: BUILD_INFO,
    probe: async () => ({ ok: true, models: MODELS, elapsed_ms: 1, source: "init" }),
  });
  return { handler, registers, results, cache };
}

describe("makeRefreshEngineCatalogHandler", () => {
  it("有効な payload で probe が成功したら updateRegister + ok=true を送る", async () => {
    const h = makeHarness();
    h.handler({
      version: "0",
      engine: "claude-code",
      request_id: "req-1",
    });
    await new Promise((r) => setImmediate(r));
    expect(h.registers).toHaveLength(1);
    const claudeEntry = h.registers[0]!.engines?.find(
      (e) => e.id === "claude-code",
    );
    expect(claudeEntry?.models).toEqual(MODELS);
    expect(h.results).toEqual([
      {
        version: "0",
        host_id: "lab-pc-1",
        engine: "claude-code",
        request_id: "req-1",
        ok: true,
        models_count: 2,
      },
    ]);
  });

  it("probe が失敗したら updateRegister を呼ばず ok=false + reason を送る", async () => {
    const h = makeHarness(async () => ({
      ok: false,
      reason: "auth_failed",
      elapsed_ms: 5,
    }));
    h.handler({
      version: "0",
      engine: "claude-code",
      request_id: "req-2",
    });
    await new Promise((r) => setImmediate(r));
    expect(h.registers).toHaveLength(0);
    expect(h.results[0]).toEqual({
      version: "0",
      host_id: "lab-pc-1",
      engine: "claude-code",
      request_id: "req-2",
      ok: false,
      reason: "auth_failed",
    });
  });

  it("does not probe Codex under API-key or unknown auth and keeps today's catalog (issue #1560)", async () => {
    for (const authMode of ["apikey", "unknown"] as const) {
      const codexProbe = vi.fn<() => Promise<ProbeOutcome>>();
      const h = makeCodexHarness(codexProbe, authMode);
      const before = codexValues(buildRegister(CONFIG, undefined, authMode, undefined, BUILD_INFO));
      h.cache.codex.refresh(async () => ({ ok: true, models: LIVE_CODEX, elapsed_ms: 1 }), true);
      await new Promise((r) => setImmediate(r));
      h.handler({ version: "0", engine: "codex", request_id: `req-${authMode}`, force: true });
      await new Promise((r) => setImmediate(r));
      expect(codexProbe).not.toHaveBeenCalled();
      expect(h.registers).toHaveLength(0);
      expect(h.results).toEqual([{
        version: "0", host_id: "lab-pc-1", engine: "codex",
        request_id: `req-${authMode}`, ok: true, models_count: before.length,
      }]);
    }
  });

  it("publishes a live Codex catalog under ChatGPT auth (issue #1560)", async () => {
    const h = makeCodexHarness(async () => ({ ok: true, models: LIVE_CODEX, elapsed_ms: 3 }));
    h.handler({ version: "0", engine: "codex", request_id: "req-live" });
    await new Promise((r) => setImmediate(r));
    expect(h.registers).toHaveLength(1);
    expect(codexValues(h.registers[0]!)).toEqual(["gpt-live-a", "gpt-live-b", "gpt-extra"]);
    expect(h.results).toEqual([{
      version: "0", host_id: "lab-pc-1", engine: "codex",
      request_id: "req-live", ok: true, models_count: 2,
    }]);
  });

  it("keeps the last live Codex catalog when a later probe fails (issue #1560)", async () => {
    let next: ProbeOutcome = { ok: true, models: LIVE_CODEX, elapsed_ms: 3 };
    const h = makeCodexHarness(async () => next);
    h.handler({ version: "0", engine: "codex", request_id: "req-1" });
    await new Promise((r) => setImmediate(r));
    next = { ok: false, reason: "upstream_unavailable", elapsed_ms: 5_000 };
    h.handler({ version: "0", engine: "codex", request_id: "req-2", force: true });
    await new Promise((r) => setImmediate(r));
    expect(h.registers).toHaveLength(1);
    expect(h.cache.codex.getStale()).toEqual(LIVE_CODEX);
    expect(h.results[1]).toMatchObject({ ok: false, reason: "upstream_unavailable" });
  });

  it("keeps each engine's live catalog when the other one refreshes (issue #1560)", async () => {
    const h = makeCodexHarness(async () => ({ ok: true, models: LIVE_CODEX, elapsed_ms: 3 }));
    h.handler({ version: "0", engine: "codex", request_id: "req-codex" });
    await new Promise((r) => setImmediate(r));
    h.handler({ version: "0", engine: "claude-code", request_id: "req-claude" });
    await new Promise((r) => setImmediate(r));
    expect(h.registers).toHaveLength(2);
    const last = h.registers[1]!;
    expect(codexValues(last)).toEqual(["gpt-live-a", "gpt-live-b", "gpt-extra"]);
    expect(last.engines?.find((e) => e.id === "claude-code")?.models).toEqual(MODELS);
  });

  it("engine / request_id 欠落の malformed payload は無応答 (silently drop)", async () => {
    const h = makeHarness();
    h.handler({ version: "0", request_id: "no-engine" });
    h.handler({ engine: "claude-code" });
    h.handler(null);
    h.handler("string");
    await new Promise((r) => setImmediate(r));
    expect(h.results).toHaveLength(0);
    expect(h.registers).toHaveLength(0);
  });

  it("force=false 時は runner cache が fresh なら probe を skip する", async () => {
    let probeCalls = 0;
    const h = makeHarness(async () => {
      probeCalls++;
      return { ok: true, models: MODELS, elapsed_ms: 10, source: "init" };
    });
    h.handler({
      version: "0",
      engine: "claude-code",
      request_id: "req-a",
    });
    await new Promise((r) => setImmediate(r));
    h.handler({
      version: "0",
      engine: "claude-code",
      request_id: "req-b",
    });
    await new Promise((r) => setImmediate(r));
    expect(probeCalls).toBe(1);
    // 2 回とも ok=true 応答が返る
    expect(h.results.map((r) => r.request_id)).toEqual(["req-a", "req-b"]);
  });

  it("cache-hit / dedup fan-out は updateRegister を追加で呼ばない (医 medium)", async () => {
    let resolveProbe: (o: ProbeOutcome) => void = () => {};
    let probeCalls = 0;
    const h = makeHarness(
      () =>
        new Promise<ProbeOutcome>((resolve) => {
          probeCalls++;
          resolveProbe = resolve;
        }),
    );
    // 3 リクエストを同時 (dedup 発火)
    h.handler({ version: "0", engine: "claude-code", request_id: "req-1" });
    h.handler({ version: "0", engine: "claude-code", request_id: "req-2" });
    h.handler({ version: "0", engine: "claude-code", request_id: "req-3" });
    // 1 probe だけ走る
    expect(probeCalls).toBe(1);
    resolveProbe({ ok: true, models: MODELS, elapsed_ms: 5, source: "init" });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // updateRegister は 1 回のみ (dedup 待機側 2 件は source:"cache" で抑制)
    expect(h.registers).toHaveLength(1);
    // 3 リクエスト全てに ok=true 応答
    expect(h.results.map((r) => r.request_id).sort()).toEqual([
      "req-1",
      "req-2",
      "req-3",
    ]);
    // 追加の cache-hit refresh は updateRegister を呼ばない
    h.handler({ version: "0", engine: "claude-code", request_id: "req-4" });
    await new Promise((r) => setImmediate(r));
    expect(h.registers).toHaveLength(1);
  });

  it("getHostId は live getter として呼ばれ、変更後の値が catalog_result に載る (must-fix 2)", async () => {
    const cache = new ClaudeCatalogCache({ ttlMs: 60_000 });
    let currentHostId = "lab-pc-1";
    const results: EngineCatalogResult[] = [];
    const handler = makeRefreshEngineCatalogHandler({
      getHostId: () => currentHostId,
      cache,
      getCurrentConfig: () => CONFIG,
      getCodexAuthMode: () => "unknown",
      getAntigravityCatalog: () => undefined,
      getAntigravityCliVersion: () => "agy-cli 1.2.3",
      updateRegister: () => {},
      sendCatalogResult: (r) => results.push(r),
      buildInfo: BUILD_INFO,
      probe: async () => ({
        ok: true,
        models: MODELS,
        elapsed_ms: 5,
        source: "init",
      }),
    });
    handler({ version: "0", engine: "claude-code", request_id: "req-old" });
    await new Promise((r) => setImmediate(r));
    currentHostId = "lab-pc-2";
    handler({ version: "0", engine: "claude-code", request_id: "req-new" });
    await new Promise((r) => setImmediate(r));
    const byId = Object.fromEntries(results.map((r) => [r.request_id, r]));
    expect(byId["req-old"]!.host_id).toBe("lab-pc-1");
    expect(byId["req-new"]!.host_id).toBe("lab-pc-2");
  });

  it("a claude-code refresh reads getAntigravityCatalog live at refresh time and does not regress Codex", async () => {
    // The getter's return value changes AFTER the handler is constructed
    // but BEFORE the refresh fires, so a construction-time snapshot of the
    // getter's value would carry the stale catalog into the rebuilt
    // register instead of the live one.
    let liveAntigravityCatalog: EngineModelInfo[] | undefined =
      ANTIGRAVITY_STALE_CATALOG;
    const h = makeHarness(undefined, () => liveAntigravityCatalog);
    liveAntigravityCatalog = ANTIGRAVITY_LIVE_CATALOG;

    h.handler({
      version: "0",
      engine: "claude-code",
      request_id: "req-1",
    });
    await new Promise((r) => setImmediate(r));
    expect(h.registers).toHaveLength(1);
    const rebuilt = h.registers[0]!;
    expect(rebuilt.antigravity_cli_version).toBe("agy-cli 1.2.3");

    // Directly computed equivalent of the runner-cli.ts start-up call,
    // cross-checked against the post-refresh register's non-Claude engines.
    const expected = buildRegister(
      CONFIG,
      "agy-cli 1.2.3",
      "unknown",
      undefined,
      BUILD_INFO,
      ANTIGRAVITY_LIVE_CATALOG,
    );
    expect(rebuilt.engines?.find((e) => e.id === "codex")).toEqual(
      expected.engines?.find((e) => e.id === "codex"),
    );
    expect(rebuilt.engines?.find((e) => e.id === "antigravity")).toEqual(
      expected.engines?.find((e) => e.id === "antigravity"),
    );
  });
});
