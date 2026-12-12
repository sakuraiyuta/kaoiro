import "../../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  projectCodexModelList,
  resolveCodexCatalog,
} from "../src/catalog.js";

// Raw app-server `model/list` captures from CLI 0.177.3 (issue #1560):
// a signed-in ChatGPT account, and an unauthenticated home, which answers
// with the catalog bundled in the binary.
interface Row {
  model: string;
  hidden: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  availableAccessPrograms: unknown;
}
const load = (name: string) => JSON.parse(readFileSync(
  new URL(`./fixtures/${name}`, import.meta.url), "utf8",
)) as { data: Row[]; nextCursor: string | null };
const live = load("model_list_live_2026-12-12.json");
const bundled = load("model_list_bundled_0.177.3.json");
const clone = <T>(value: T): T => structuredClone(value);

describe("projectCodexModelList", () => {
  it("projects the visible live rows in upstream order", () => {
    const result = projectCodexModelList(live.data);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const visible = live.data.filter((row) => !row.hidden).map((row) => row.model);
    expect(visible.length).toBeLessThan(live.data.length);
    expect(result.models.map((model) => model.value)).toEqual(visible);
    for (const model of result.models) {
      expect(model.minimal_client_version).toBeUndefined();
    }
  });

  it("maps names, efforts and the default from the live row", () => {
    const result = projectCodexModelList(live.data);
    if (!result.ok) throw new Error("expected live");
    const row = live.data.find((entry) => entry.model === "gpt-6-luna")!;
    const model = result.models.find((entry) => entry.value === "gpt-6-luna")!;
    expect(model).toEqual({
      value: row.model,
      display_name: (row as unknown as { displayName: string }).displayName,
      description: (row as unknown as { description: string }).description,
      effort_levels: row.supportedReasoningEfforts.map((e) => e.reasoningEffort),
      default_effort: row.defaultReasoningEffort,
    });
  });

  it("withholds efforts kaoiro cannot represent, such as persistent", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = projectCodexModelList(live.data);
      if (!result.ok) throw new Error("expected live");
      const upstream = live.data.find((entry) => entry.model === "gpt-6.3-astra")!;
      expect(upstream.supportedReasoningEfforts.map((e) => e.reasoningEffort))
        .toContain("persistent");
      const astra = result.models.find((entry) => entry.value === "gpt-6.3-astra")!;
      expect(astra.effort_levels).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
      expect(astra.default_effort).toBe("medium");
    } finally {
      warn.mockRestore();
    }
  });

  it("omits a default effort that was withheld", () => {
    const rows = clone(live.data);
    rows[0]!.defaultReasoningEffort = "persistent";
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = projectCodexModelList(rows);
      if (!result.ok) throw new Error("expected live");
      expect(result.models[0]!.default_effort).toBeUndefined();
      expect(result.models[0]!.effort_levels).not.toContain("persistent");
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects the bundled fallback as upstream_unavailable", () => {
    expect(bundled.data.every((row) => row.availableAccessPrograms === null)).toBe(true);
    expect(projectCodexModelList(bundled.data)).toEqual({
      ok: false, reason: "upstream_unavailable",
    });
  });

  it("rejects a live list in which one row lacks access-program metadata", () => {
    const rows = clone(live.data);
    rows[rows.length - 1]!.availableAccessPrograms = null;
    expect(projectCodexModelList(rows)).toEqual({
      ok: false, reason: "upstream_unavailable",
    });
    const missing = clone(live.data) as unknown as Record<string, unknown>[];
    delete missing[0]!.availableAccessPrograms;
    expect(projectCodexModelList(missing)).toEqual({
      ok: false, reason: "upstream_unavailable",
    });
  });

  it("rejects empty and malformed lists as invalid_output", () => {
    expect(projectCodexModelList([])).toEqual({ ok: false, reason: "invalid_output" });
    const noModel = clone(live.data) as unknown as Record<string, unknown>[];
    delete noModel[0]!.model;
    expect(projectCodexModelList(noModel)).toEqual({ ok: false, reason: "invalid_output" });
    const badEfforts = clone(live.data) as unknown as Record<string, unknown>[];
    badEfforts[0]!.supportedReasoningEfforts = "low";
    expect(projectCodexModelList(badEfforts)).toEqual({ ok: false, reason: "invalid_output" });
    expect(projectCodexModelList([null])).toEqual({ ok: false, reason: "invalid_output" });
    const allHidden = clone(live.data).map((row) => ({ ...row, hidden: true }));
    expect(projectCodexModelList(allHidden)).toEqual({ ok: false, reason: "invalid_output" });
  });

  // The wrapper parses the relayed list with parseConfig's rules and refuses
  // to start on a violation, so the projection must never produce one.
  it("rejects a list the wrapper config parser would refuse", () => {
    const duplicate = clone(live.data);
    duplicate[1]!.model = duplicate[0]!.model;
    expect(projectCodexModelList(duplicate)).toEqual({ ok: false, reason: "invalid_output" });
    const long = clone(live.data) as unknown as Record<string, unknown>[];
    long[0]!.displayName = "x".repeat(10_000);
    expect(projectCodexModelList(long)).toEqual({ ok: false, reason: "invalid_output" });
    const many = Array.from({ length: 33 }, (_, i) => ({ ...clone(live.data[0]!), model: `gpt-${i}` }));
    expect(projectCodexModelList(many)).toEqual({ ok: false, reason: "invalid_output" });
  });

  it("omits an empty description, which the wrapper config parser rejects", () => {
    const rows = clone(live.data) as unknown as Record<string, unknown>[];
    rows[0]!.description = "";
    const result = projectCodexModelList(rows);
    if (!result.ok) throw new Error("expected live");
    expect(result.models[0]).not.toHaveProperty("description");
  });
});

describe("resolveCodexCatalog with a live list", () => {
  const liveModels = (() => {
    const result = projectCodexModelList(live.data);
    if (!result.ok) throw new Error("expected live");
    return result.models;
  })();
  const values = (models: { value: string }[]) => models.map((model) => model.value);

  it("uses the live list for ChatGPT auth regardless of the declared plan", () => {
    for (const plan of ["free", "plus", undefined] as const) {
      expect(values(resolveCodexCatalog("chatgpt", plan, undefined, undefined, liveModels)))
        .toEqual(values(liveModels));
    }
  });

  it("merges operator extra models over the live list", () => {
    const merged = resolveCodexCatalog("chatgpt", "plus", [
      { value: "gpt-5.6-sol", display_name: "Operator Sol" },
      { value: "gpt-6-luna", display_name: "Operator Luna" },
    ], undefined, liveModels);
    expect(merged.find((model) => model.value === "gpt-5.6-sol")?.display_name)
      .toBe("Operator Sol");
    expect(merged.find((model) => model.value === "gpt-6-luna")?.display_name)
      .toBe("Operator Luna");
  });

  it("keeps today's catalog for API-key and unknown auth even with a live list", () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(values(resolveCodexCatalog("apikey", undefined, undefined, undefined, liveModels)))
        .toEqual(values(resolveCodexCatalog("apikey")));
      expect(values(resolveCodexCatalog("apikey", undefined, undefined, undefined, liveModels)))
        .toContain("gpt-5.4-mini");
      expect(resolveCodexCatalog("unknown", "plus", undefined, undefined, liveModels)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back to the curated plan catalog when the live list is empty", () => {
    expect(values(resolveCodexCatalog("chatgpt", "go", undefined, undefined, [])))
      .toEqual(values(resolveCodexCatalog("chatgpt", "go")));
  });

  it("does not share live entries between calls", () => {
    const first = resolveCodexCatalog("chatgpt", "plus", undefined, undefined, liveModels);
    first[0]!.effort_levels!.push("mutated");
    expect(liveModels[0]!.effort_levels).not.toContain("mutated");
  });
});
