import "../../../scripts/test/fixtures/test-isolation.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { EngineModelInfo } from "@kaoiro/protocol";
import {
  assertCuratedModelCompatible,
  BUNDLED_CODEX_VERSION,
  CodexClientVersionTooOldError,
  effortLevelsForModel,
  resolveCodexCatalog,
} from "../src/catalog.js";

const terraRemoteSnapshot = JSON.parse(
  readFileSync(
    new URL("./fixtures/terra_remote_2026-10-27.json", import.meta.url),
    "utf8",
  ),
) as {
  model: {
    slug: string;
    description: string;
    default_reasoning_level: string;
    supported_reasoning_levels: { effort: string }[];
  };
};

const models62Remote = JSON.parse(readFileSync(
  new URL("./fixtures/models_62_remote_2026-11-19.json", import.meta.url), "utf8",
)) as { models: { slug: string; display_name: string; description: string;
  default_reasoning_level: string; supported_reasoning_levels: { effort: string }[] }[] };

const models63Remote = JSON.parse(readFileSync(
  new URL("./fixtures/models_63_remote_2026-12-12.json", import.meta.url), "utf8",
)) as typeof models62Remote;

const values = (authMode: "chatgpt" | "apikey" | "unknown", plan?:
  | "free"
  | "go"
  | "plus"
  | "pro"
  | "prolite"
  | "promax"
  | "business"
  | "enterprise") =>
  resolveCodexCatalog(authMode, plan).map((model) => model.value);

describe("resolveCodexCatalog", () => {
  it("curated model descriptions match the verified upstream snapshot", () => {
    expect(
      resolveCodexCatalog("chatgpt", "plus").map(({ value, description }) => ({
        value,
        description,
      })),
    ).toEqual([
      { value: "gpt-6.3-astra", description: "Our most capable and intuitive model." },
      { value: "gpt-6.2-sol", description: "Fast, go-to model for coding and everyday work." },
      { value: "gpt-6.2-astra", description: "Our most capable model for complex coding and professional work." },
      {
        value: "gpt-6.1-sol",
        description: "Latest workhorse model for coding and everyday work.",
      },
      {
        value: "gpt-6-astra",
        description: "Frontier intelligence for the most demanding work.",
      },
      {
        value: "gpt-6.1-terra",
        description: "GPT-6.1 Terra Codex model.",
      },
      {
        value: "gpt-6-sol",
        description: "Previous generation workhorse model.",
      },
      {
        value: "gpt-6-luna",
        description: "Fast and affordable model for easier tasks.",
      },
      {
        value: "gpt-5.6-sol",
        description: "Older generation workhorse model.",
      },
      {
        value: "gpt-5.6-terra",
        description: "Older balanced model for straightforward work.",
      },
      {
        value: "gpt-5.6-luna",
        description: "Older fast and efficient model.",
      },
    ]);
  });

  it.each([
    [
      "gpt-6.1-sol",
      ["low", "medium", "high", "xhigh", "max", "ultra"],
      "low",
    ],
    [
      "gpt-5.6-sol",
      ["low", "medium", "high", "xhigh", "max", "ultra"],
      "low",
    ],
    [
      "gpt-5.6-terra",
      ["low", "medium", "high", "xhigh", "max", "ultra"],
      "medium",
    ],
    [
      "gpt-5.6-luna",
      ["low", "medium", "high", "xhigh", "max"],
      "medium",
    ],
    [
      "gpt-6-astra",
      ["low", "medium", "high", "xhigh", "max", "ultra"],
      "low",
    ],
    [
      "gpt-6-sol",
      ["low", "medium", "high", "xhigh", "max", "ultra"],
      "medium",
    ],
    [
      "gpt-6-luna",
      ["low", "medium", "high", "xhigh", "max"],
      "medium",
    ],
  ] as const)(
    "%s の curated effort metadata が一次情報と一致する",
    (value, effortLevels, defaultEffort) => {
      const model = resolveCodexCatalog("chatgpt", "plus").find(
        (entry) => entry.value === value,
      );
      expect(model?.effort_levels).toEqual(effortLevels);
      expect(model?.default_effort).toBe(defaultEffort);
    },
  );

  it("matches Terra metadata and advertised efforts to the signed-in remote capture", () => {
    const catalog = resolveCodexCatalog("chatgpt", "plus");
    const captured = terraRemoteSnapshot.model;
    const efforts = captured.supported_reasoning_levels.map(
      ({ effort }) => effort,
    );
    expect(catalog[5]).toMatchObject({
      value: captured.slug,
      display_name: "GPT-6.1-Terra",
      description: captured.description,
      effort_levels: efforts,
      default_effort: captured.default_reasoning_level,
      minimal_client_version: "0.161.0",
    });
    expect(effortLevelsForModel(catalog, captured.slug)).toEqual(efforts);
  });

  it.each(models62Remote.models)("matches $slug to the remote capture", (captured) => {
    const efforts = captured.supported_reasoning_levels.map(({ effort }) => effort);
    for (const auth of ["chatgpt", "apikey"] as const) {
      const catalog = resolveCodexCatalog(auth, "plus");
      expect(catalog.find(model => model.value === captured.slug)).toMatchObject({
        value: captured.slug, display_name: captured.display_name,
        description: captured.description, effort_levels: efforts,
        default_effort: captured.default_reasoning_level, minimal_client_version: "0.170.0",
      });
      expect(resolveCodexCatalog(auth, "plus", undefined, "0.169.0")
        .some(model => model.value === captured.slug)).toBe(false);
      expect(resolveCodexCatalog(auth, "plus", undefined, "0.170.0")
        .some(model => model.value === captured.slug)).toBe(true);
    }
  });

  it.each(models63Remote.models)("matches $slug to the remote capture without persistent", (captured) => {
    const upstream = captured.supported_reasoning_levels.map(({ effort }) => effort);
    expect(upstream).toContain("persistent");
    const efforts = upstream.filter(effort => effort !== "persistent");
    for (const auth of ["chatgpt", "apikey"] as const) {
      const catalog = resolveCodexCatalog(auth, "plus");
      expect(catalog[0]).toMatchObject({
        value: captured.slug, display_name: captured.display_name,
        description: captured.description, effort_levels: efforts,
        default_effort: captured.default_reasoning_level, minimal_client_version: "0.177.3",
      });
      expect(effortLevelsForModel(catalog, captured.slug)).not.toContain("persistent");
      expect(resolveCodexCatalog(auth, "plus", undefined, "0.170.0")
        .some(model => model.value === captured.slug)).toBe(false);
      expect(resolveCodexCatalog(auth, "plus", undefined, "0.177.3")
        .some(model => model.value === captured.slug)).toBe(true);
    }
    for (const plan of ["free", "go"] as const) {
      expect(values("chatgpt", plan)).not.toContain(captured.slug);
    }
  });

  it.each([
    ["0.160.0", false],
    ["0.161.0", true],
  ] as const)("gates Terra at CLI %s (included=%s)", (version, included) => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      for (const authMode of ["chatgpt", "apikey"] as const) {
        const catalog = resolveCodexCatalog(authMode, "plus", undefined, version);
        expect(
          catalog.some(({ value }) => value === "gpt-6.1-terra"),
        ).toBe(included);
      }
      if (included) {
        expect(() =>
          assertCuratedModelCompatible("gpt-6.1-terra", undefined, version),
        ).not.toThrow();
      } else {
        expect(() =>
          assertCuratedModelCompatible("gpt-6.1-terra", undefined, version),
        ).toThrow(CodexClientVersionTooOldError);
      }
    } finally {
      stderr.mockRestore();
    }
  });

  it.each(["free", "go"] as const)("ChatGPT %s は Terra のみ", (plan) => {
    expect(values("chatgpt", plan)).toEqual(["gpt-5.6-terra"]);
  });

  it.each(
    ["plus", "pro", "prolite", "promax", "business", "enterprise"] as const,
  )(
    "ChatGPT %s follows remote priority for paid models",
    (plan) => {
      expect(values("chatgpt", plan)).toEqual([
        "gpt-6.3-astra",
        "gpt-6.2-sol",
        "gpt-6.2-astra",
        "gpt-6.1-sol",
        "gpt-6-astra",
        "gpt-6.1-terra",
        "gpt-6-sol",
        "gpt-6-luna",
        "gpt-5.6-sol",
        "gpt-5.6-terra",
        "gpt-5.6-luna",
      ]);
    },
  );

  it("API-key auth は plan と別の curated catalog を返す", () => {
    expect(values("apikey")).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6.1-terra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.5",
      "gpt-5.4-mini",
    ]);
  });

  it.each(["gpt-5.5", "gpt-5.4-mini"])(
    "API-key model %s に取得済みeffort metadataを載せる",
    (value) => {
      const model = resolveCodexCatalog("apikey").find(
        (entry) => entry.value === value,
      );
      expect(model?.effort_levels).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
      expect(model?.default_effort).toBe("medium");
    },
  );

  it.each([
    ["chatgpt", undefined],
    ["unknown", "plus"],
  ] as const)("%s / %s は warnして空catalog", (authMode, plan) => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      expect(values(authMode, plan)).toEqual([]);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("warn"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("API-key auth の chatgpt_plan は warnして無視する", () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      expect(values("apikey", "plus")).toEqual(values("apikey"));
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("ignored"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("retains a curated minimum for an operator override outside the active plan", () => {
    expect(
      resolveCodexCatalog(
        "chatgpt",
        "plus",
        [{ value: "gpt-5.5", display_name: "x" }],
        "0.100.0",
      ).map((model) => model.value),
    ).not.toContain("gpt-5.5");
  });

  it("呼び出し間でmodel entryを共有しない", () => {
    const first = resolveCodexCatalog("chatgpt", "plus");
    first[0]!.display_name = "mutated";
    expect(resolveCodexCatalog("chatgpt", "plus")[0]?.display_name).toBe(
      "GPT-6.3-Astra",
    );
  });

  it("loads the bundled Codex CLI version through the SDK dependency", () => {
    const wrapperPackage = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(BUNDLED_CODEX_VERSION).toBe(
      wrapperPackage.dependencies["@openai/codex"],
    );
  });

  it("matches the SDK's exact Codex CLI dependency", () => {
    const sdkPackage = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL(
            "../node_modules/@openai/codex-sdk/package.json",
            import.meta.url,
          ),
        ),
        "utf8",
      ),
    ) as { dependencies?: Record<string, unknown> };
    expect(sdkPackage.dependencies?.["@openai/codex"]).toBe(
      BUNDLED_CODEX_VERSION,
    );
  });

  it.each([
    ["gpt-5.6-sol", "0.144.0"],
    ["gpt-5.6-terra", "0.144.0"],
    ["gpt-5.6-luna", "0.144.0"],
    ["gpt-6-astra", "0.153.0"],
    ["gpt-6.1-sol", "0.153.0"],
    ["gpt-6.1-terra", "0.161.0"],
    ["gpt-6.3-astra", "0.177.3"],
    ["gpt-6.2-sol", "0.170.0"],
    ["gpt-6.2-astra", "0.170.0"],
    ["gpt-6-sol", "0.155.0"],
    ["gpt-6-luna", "0.155.0"],
    ["gpt-5.5", "0.124.0"],
    ["gpt-5.4-mini", "0.98.0"],
  ])("pins curated %s minimal_client_version", (value, minimum) => {
    const model = resolveCodexCatalog("apikey").find(
      (entry) => entry.value === value,
    );
    expect(model?.minimal_client_version).toBe(minimum);
  });

  it("pins gpt-6.1-sol's compatibility boundary at 0.153.0", () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const below = resolveCodexCatalog(
        "chatgpt",
        "plus",
        undefined,
        "0.152.9",
      );
      const atMinimum = resolveCodexCatalog(
        "chatgpt",
        "plus",
        undefined,
        "0.153.0",
      );
      expect(below.map((model) => model.value)).not.toContain("gpt-6.1-sol");
      expect(atMinimum.map((model) => model.value)).toContain("gpt-6.1-sol");
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("gpt-6.1-sol: requires Codex >= 0.153.0"),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("excludes curated models newer than the bundled Codex CLI", () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const catalog = resolveCodexCatalog(
        "chatgpt",
        "plus",
        undefined,
        "0.144.1",
      );
      expect(catalog.map((model) => model.value)).toEqual([
        "gpt-5.6-sol",
        "gpt-5.6-terra",
        "gpt-5.6-luna",
      ]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("requires Codex >= 0.153.0"),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("excludes gpt-6-sol/gpt-6-luna one patch below their minimum and warns (issue #399)", () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const catalog = resolveCodexCatalog(
        "chatgpt",
        "plus",
        undefined,
        "0.154.9",
      );
      expect(catalog.map((model) => model.value)).not.toContain("gpt-6-sol");
      expect(catalog.map((model) => model.value)).not.toContain("gpt-6-luna");
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("requires Codex >= 0.155.0"),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("includes gpt-6-sol/gpt-6-luna exactly at their minimum (equality turn-around)", () => {
    const catalog = resolveCodexCatalog(
      "chatgpt",
      "plus",
      undefined,
      "0.155.0",
    );
    expect(catalog.map((model) => model.value)).toContain("gpt-6-sol");
    expect(catalog.map((model) => model.value)).toContain("gpt-6-luna");
  });

  it("assertCuratedModelCompatible rejects a gpt-6-sol pin below its minimum", () => {
    expect(() =>
      assertCuratedModelCompatible("gpt-6-sol", undefined, "0.153.4"),
    ).toThrow(CodexClientVersionTooOldError);
  });

  it("filters operator models that declare an unsupported minimum version", () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const catalog = resolveCodexCatalog(
        "unknown",
        undefined,
        [
          {
            value: "operator-model",
            display_name: "Operator model",
            minimal_client_version: "0.153.0",
          },
        ],
        "0.144.1",
      );
      expect(catalog).toEqual([]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("excluding operator-model"),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("keeps an operator model without a minimum version and warns", () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const catalog = resolveCodexCatalog(
        "unknown",
        undefined,
        [{ value: "operator-model", display_name: "Operator model" }],
        "0.144.1",
      );
      expect(catalog.map((model) => model.value)).toEqual(["operator-model"]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("operator's responsibility"),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("warns once per undeclared operator model in this process", () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const extra = [{ value: "warn-once-model", display_name: "Warn once" }];
      resolveCodexCatalog("unknown", undefined, extra);
      resolveCodexCatalog("unknown", undefined, extra);
      expect(
        stderr.mock.calls.filter(([line]) =>
          String(line).includes("warn-once-model"),
        ),
      ).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });

  it("keeps a curated minimum when an operator only overrides its label", () => {
    const luna = resolveCodexCatalog("chatgpt", "plus", [
      { value: "gpt-5.6-luna", display_name: "Operator Luna" },
    ]).find((model) => model.value === "gpt-5.6-luna");

    expect(luna).toMatchObject({
      display_name: "Operator Luna",
      minimal_client_version: "0.144.0",
    });
  });
});

// Phase-23 dogfood 再回帰対策 (藤 修正版方針 3): exact→miss で intersection
// fail-closed helper。account default / catalog 更新後の乖離 / auth 情報
// 欠落など model 未確定シナリオでも invalid pair を UI に載せない (union は
// ADR-0035 silent downgrade 禁止に反するため不採用)。
describe("effortLevelsForModel (intersection fail-closed helper)", () => {
  it("exact match: 該当 model の effort_levels をそのまま返す", () => {
    const catalog = resolveCodexCatalog("chatgpt", "plus");
    expect(effortLevelsForModel(catalog, "gpt-5.6-sol")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    expect(effortLevelsForModel(catalog, "gpt-5.6-luna")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("chatgpt plus (ASTRA+SOL6+LUNA6+SOL+TERRA+LUNA) intersection = low..max (LUNA6/LUNAにultra無し)", () => {
    const catalog = resolveCodexCatalog("chatgpt", "plus");
    expect(effortLevelsForModel(catalog, null)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("gpt-6.1-sol の advertised efforts は low..ultra", () => {
    const catalog = resolveCodexCatalog("chatgpt", "plus");
    expect(effortLevelsForModel(catalog, "gpt-6.1-sol")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
  });

  it("apikey (+gpt-6-astra/sol/luna, +gpt-5.5, +gpt-5.4-mini) intersection = low..xhigh (max/ultra 除外)", () => {
    const catalog = resolveCodexCatalog("apikey");
    expect(effortLevelsForModel(catalog, null)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  it.each([["free"], ["go"]] as const)(
    "chatgpt %s (Terra 単一) intersection = Terra 全 levels",
    (plan) => {
      const catalog = resolveCodexCatalog("chatgpt", plan);
      expect(effortLevelsForModel(catalog, null)).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultra",
      ]);
    },
  );

  it("unknown auth の空 catalog は intersection も [] (fail-closed 継承)", () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const catalog = resolveCodexCatalog("unknown");
      expect(effortLevelsForModel(catalog, null)).toEqual([]);
      expect(effortLevelsForModel(catalog, "gpt-5.6-sol")).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
  });

  it("(藤 G1) concrete key の exact miss で real default 無しなら [] fail-closed (intersection に fallback しない)", () => {
    // future / stale concrete model が catalog 候補のいずれかである保証が
    // ないため、intersection を「現在 model に必ず valid」と主張できない。
    // 安全側で [] を返す (button 非表示)。
    const catalog = resolveCodexCatalog("chatgpt", "plus");
    expect(effortLevelsForModel(catalog, "unknown-future-model")).toEqual([]);
  });

  it("first entry の順序を保持 (intersection の並びが安定)", () => {
    const catalog: EngineModelInfo[] = [
      {
        value: "m1",
        display_name: "M1",
        effort_levels: ["max", "low", "high"],
      },
      { value: "m2", display_name: "M2", effort_levels: ["low", "high"] },
    ];
    // first entry (m1) の順序: max, low, high。intersection: low, high。
    expect(effortLevelsForModel(catalog, null)).toEqual(["low", "high"]);
  });

  it("欠落 effort_levels entry が 1 件でも有れば全体 fail-closed", () => {
    const catalog: EngineModelInfo[] = [
      {
        value: "m1",
        display_name: "M1",
        effort_levels: ["low", "medium", "high"],
      },
      { value: "m2", display_name: "M2" }, // effort_levels 欠落
    ];
    expect(effortLevelsForModel(catalog, null)).toEqual([]);
    // exact miss でも fail-closed
    expect(effortLevelsForModel(catalog, "unknown")).toEqual([]);
    // first entry が欠落なら他 entry の状態に関わらず fail-closed
    const catalog2: EngineModelInfo[] = [
      { value: "m1", display_name: "M1" },
      { value: "m2", display_name: "M2", effort_levels: ["low"] },
    ];
    expect(effortLevelsForModel(catalog2, null)).toEqual([]);
  });

  it("exact match の effort_levels 欠落は [] (exact match は fallback しない)", () => {
    const catalog: EngineModelInfo[] = [
      { value: "m1", display_name: "M1" },
      { value: "m2", display_name: "M2", effort_levels: ["low"] },
    ];
    expect(effortLevelsForModel(catalog, "m1")).toEqual([]);
  });

  // Tier 2: real default entry (Codex 現 curated catalog には無いが、将来
  // SDK / probe が返した場合の forward-compat)。exact miss または model=null
  // で real `value="default"` entry があれば、そちらの effort_levels を返す
  // (欠落なら []、intersection tier 3 に進まない)。
  it("Tier 2: exact miss + real default entry 有 → default entry の effort_levels (intersection より優先)", () => {
    const catalog: EngineModelInfo[] = [
      {
        value: "default",
        display_name: "Default",
        effort_levels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        value: "specific-a",
        display_name: "Specific A",
        effort_levels: ["high", "xhigh"],
      },
      // levels 欠落 entry がいても tier 2 で解決するので影響しない
      { value: "specific-b", display_name: "Specific B" },
    ];
    // exact miss (specific-a と specific-b 以外の名前) → tier 2 hit
    expect(effortLevelsForModel(catalog, "unknown-model")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    // model=null でも同じ tier 2
    expect(effortLevelsForModel(catalog, null)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("Tier 2: real default entry の effort_levels 欠落は [] (tier 3 に進まない)", () => {
    const catalog: EngineModelInfo[] = [
      { value: "default", display_name: "Default" }, // levels 欠落
      {
        value: "specific-a",
        display_name: "Specific A",
        effort_levels: ["low", "medium"],
      },
    ];
    // exact miss → tier 2 hit → default entry levels 欠落 → [] (intersection
    // tier 3 に fallback しない、藤修正版方針の fail-fast)
    expect(effortLevelsForModel(catalog, "unknown")).toEqual([]);
  });

  it("Tier 3: model=null かつ real default entry 無 → intersection (現 Codex catalog の挙動)", () => {
    // 現在の Codex curated catalog は "default" alias entry を持たない
    // (synthetic entry 追加禁止)。model=null (account default) 経路のみ
    // tier 3 intersection に進む。concrete miss は G1 で tier 4 fail-closed
    // (別 test で pin)。
    const catalog: EngineModelInfo[] = [
      { value: "m1", display_name: "M1", effort_levels: ["low", "medium"] },
      { value: "m2", display_name: "M2", effort_levels: ["medium", "high"] },
    ];
    // model=null + "default" entry 無 → tier 3 intersection = ["medium"]
    expect(effortLevelsForModel(catalog, null)).toEqual(["medium"]);
  });

  // 藤 G1: concrete key で exact miss かつ real default 無しなら intersection
  // に進まず [] fail-closed。unknown/future/stale concrete model が catalog
  // 候補のいずれかである保証がないため、intersection を「必ず valid」と
  // 主張できないので安全側で空を返す。
  it("(藤 G1) Tier 4: concrete key exact miss + real default 無 → [] (intersection に fallback しない)", () => {
    const catalog: EngineModelInfo[] = [
      { value: "m1", display_name: "M1", effort_levels: ["low", "medium"] },
      { value: "m2", display_name: "M2", effort_levels: ["medium", "high"] },
    ];
    // "default" entry 無、concrete miss → tier 4 fail-closed
    expect(effortLevelsForModel(catalog, "unknown-model")).toEqual([]);
  });

  it("Tier 1 の exact match は tier 2/3 より優先 (default entry があっても)", () => {
    const catalog: EngineModelInfo[] = [
      {
        value: "default",
        display_name: "Default",
        effort_levels: ["low", "medium"],
      },
      {
        value: "specific",
        display_name: "Specific",
        effort_levels: ["high", "xhigh", "ultra"],
      },
    ];
    // exact match で specific の levels を返し、default の subset に落ちない
    expect(effortLevelsForModel(catalog, "specific")).toEqual([
      "high",
      "xhigh",
      "ultra",
    ]);
  });
});
