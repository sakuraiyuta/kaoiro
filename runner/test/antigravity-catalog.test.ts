import "../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { resolveAntigravityCatalog } from "../src/antigravity-catalog.js";

const READY = { ok: true as const, path: "/opt/agy" };

const AGY_MODELS_FIXTURE = readFileSync(
  new URL("./fixtures/agy-models.stdout", import.meta.url),
  "utf8",
);

describe("resolveAntigravityCatalog (ADR-0057 F6)", () => {
  it("agy models 成功時は実出力 (slug<TAB>display name, 一部 bare slug) を account default つき catalog にする", async () => {
    const models = await resolveAntigravityCatalog(READY, 30_000, async () => ({
      stdout: AGY_MODELS_FIXTURE,
    }));
    expect(models[0]).toEqual({ value: "", display_name: "account default" });
    expect(models).toContainEqual({
      value: "gemini-3.6-flash-high",
      display_name: "Gemini 3.6 Flash High",
    });
    // Bare-slug line (no TAB): display name falls back to the slug itself.
    expect(models).toContainEqual({
      value: "gpt-oss-120b-medium",
      display_name: "gpt-oss-120b-medium",
    });
  });

  it("実行失敗時は 1.3.1 snapshot にフォールバックし warn する", async () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const models = await resolveAntigravityCatalog(READY, 30_000, async () =>
        Promise.reject(new Error("ENOENT: agy not found")),
      );
      expect(models[0]).toEqual({ value: "", display_name: "account default" });
      // Pinned snapshot's non-default entries (catalog.ts SNAPSHOT_1_3_1).
      const values = models.map((m) => m.value);
      expect(values).toContain("gemini-3.8-flash-high");
      // The three values agy 1.5.14 rejects are not offered by the fallback.
      for (const rejected of ["gemini-3.1-pro-high", "gemini-3.1-pro-low", "gpt-oss-120b-medium"]) {
        expect(values).not.toContain(rejected);
      }
      expect(values).toHaveLength(16);
      const warning = stderr.mock.calls.flat().join("");
      expect(warning).toContain("agy models` probe failed");
      expect(warning).toContain("1.3.1 snapshot");
    } finally {
      stderr.mockRestore();
    }
  });

  it("出力が不正な形 (3列以上) のときも 1.3.1 snapshot にフォールバックし warn する", async () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const models = await resolveAntigravityCatalog(
        READY,
        30_000,
        async () => ({
          stdout: "gemini-3.6-flash-high\tDisplay\textra\n",
        }),
      );
      expect(models[0]).toEqual({ value: "", display_name: "account default" });
      expect(models.length).toBeGreaterThan(1);
      const warning = stderr.mock.calls.flat().join("");
      expect(warning).toContain("no parseable models");
      expect(warning).toContain("1.3.1 snapshot");
    } finally {
      stderr.mockRestore();
    }
  });

  it("空出力時も 1.3.1 snapshot にフォールバックし warn する", async () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const models = await resolveAntigravityCatalog(
        READY,
        30_000,
        async () => ({
          stdout: "",
        }),
      );
      expect(models[0]).toEqual({ value: "", display_name: "account default" });
      expect(models.length).toBeGreaterThan(1);
      const warning = stderr.mock.calls.flat().join("");
      expect(warning).toContain("no parseable models");
    } finally {
      stderr.mockRestore();
    }
  });

  it("keeps the snapshot without starting a child when the executable is unavailable", async () => {
    const runModels = vi.fn();
    await resolveAntigravityCatalog(
      { ok: false, reason: "permission_denied" },
      30_000,
      runModels,
    );
    expect(runModels).not.toHaveBeenCalled();
  });

  it("passes the resolved executable and configured timeout to the model child", async () => {
    const runModels = vi.fn(async () => ({ stdout: AGY_MODELS_FIXTURE }));
    await resolveAntigravityCatalog(
      { ok: true, path: "/opt/agy tools/agy" },
      45_000,
      runModels,
    );
    expect(runModels).toHaveBeenCalledWith("/opt/agy tools/agy", 45_000);
  });

  it("forwards an explicit environment to the model probe", async () => {
    const runModels = vi.fn(async () => ({ stdout: AGY_MODELS_FIXTURE }));
    const env = { HOME: "/tmp/fixture", AGY_ADC_AUTH: "true" };
    await resolveAntigravityCatalog(READY, 30_000, runModels, env);
    expect(runModels).toHaveBeenCalledWith(READY.path, 30_000, env);
  });

  it("passes --settings modelProvider=gemini and fixed dummy GEMINI_API_KEY only when useGeminiApiKey is true", async () => {
    const runModels = vi.fn(async () => ({ stdout: AGY_MODELS_FIXTURE }));
    const baseEnv = { HOME: "/tmp/fixture" };
    await resolveAntigravityCatalog(READY, 30_000, runModels, baseEnv, true);

    expect(runModels).toHaveBeenCalledWith(
      READY.path,
      30_000,
      expect.objectContaining({
        HOME: "/tmp/fixture",
        GEMINI_API_KEY: "kaoiro-probe-dummy",
      }),
      ["--settings", '{"modelProvider":"gemini"}', "models"],
    );
    expect(baseEnv).toEqual({ HOME: "/tmp/fixture" });
  });
});
