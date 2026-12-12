import { ENGINE_ARTIFACTS, mergeExtraModels, writeRedactedStderr } from "@kaoiro/agent-common";
import { parseEngineModelRows } from "@kaoiro/wrapper-core";
import type { EngineModelInfo } from "@kaoiro/protocol";

export type CodexAuthMode = "chatgpt" | "apikey" | "unknown";

export type ChatGptPlan =
  | "free"
  | "go"
  | "plus"
  | "pro"
  | "prolite"
  | "promax"
  | "business"
  | "enterprise";

// Existing rows use the bundled models.json snapshot documented in
// docs/evidence/codex/model-catalog.md (SHA-256 fd219bd9f061278275f528939f82f54d2eb97df4b25c23b022adbe48813d920b).
// TERRA_61 uses the signed-in remote catalog captured on 2026-10-27;
// it is absent from bundled models.json. These curated rows are the fallback
// when the runner has no live `model/list` catalog (ADR-0083).
const SOL: EngineModelInfo = {
  value: "gpt-5.6-sol",
  display_name: "GPT-5.6-Sol",
  description: "Older generation workhorse model.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "low",
  minimal_client_version: "0.144.0",
};

const TERRA: EngineModelInfo = {
  value: "gpt-5.6-terra",
  display_name: "GPT-5.6-Terra",
  description: "Older balanced model for straightforward work.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "medium",
  minimal_client_version: "0.144.0",
};

const LUNA: EngineModelInfo = {
  value: "gpt-5.6-luna",
  display_name: "GPT-5.6-Luna",
  description: "Older fast and efficient model.",
  effort_levels: ["low", "medium", "high", "xhigh", "max"],
  default_effort: "medium",
  minimal_client_version: "0.144.0",
};

const ASTRA: EngineModelInfo = {
  value: "gpt-6-astra",
  display_name: "GPT-6-Astra",
  description: "Frontier intelligence for the most demanding work.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "low",
  minimal_client_version: "0.153.0",
};

// The signed-in remote catalog (2026-12-12) declares no minimum; 0.177.3 is
// the verified baseline (0.170.0 rejects it, 0.171.0 through 0.177.2 were not
// measured). Upstream also lists `persistent`, which is withheld until its
// long-running turn semantics are measured (issue #1559).
const ASTRA_63: EngineModelInfo = {
  value: "gpt-6.3-astra",
  display_name: "GPT-6.3-Astra",
  description: "Our most capable and intuitive model.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "medium",
  minimal_client_version: "0.177.3",
};

// The remote rows declare no minimum. 0.170.0 is the verified baseline;
// versions 0.165.0 through 0.169.x have not been measured.
const SOL_62: EngineModelInfo = {
  value: "gpt-6.2-sol",
  display_name: "GPT-6.2-Sol",
  description: "Fast, go-to model for coding and everyday work.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "low",
  minimal_client_version: "0.170.0",
};

const ASTRA_62: EngineModelInfo = {
  value: "gpt-6.2-astra",
  display_name: "GPT-6.2-Astra",
  description: "Our most capable model for complex coding and professional work.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "low",
  minimal_client_version: "0.170.0",
};

const SOL_61: EngineModelInfo = {
  value: "gpt-6.1-sol",
  display_name: "GPT-6.1-Sol",
  description: "Latest workhorse model for coding and everyday work.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "low",
  minimal_client_version: "0.153.0",
};

// The remote row declares no minimum; this floor is kaoiro's verified baseline.
const TERRA_61: EngineModelInfo = {
  value: "gpt-6.1-terra",
  display_name: "GPT-6.1-Terra",
  description: "GPT-6.1 Terra Codex model.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "low",
  minimal_client_version: "0.161.0",
};

const SOL_6: EngineModelInfo = {
  value: "gpt-6-sol",
  display_name: "GPT-6-Sol",
  description: "Previous generation workhorse model.",
  effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  default_effort: "medium",
  minimal_client_version: "0.155.0",
};

const LUNA_6: EngineModelInfo = {
  value: "gpt-6-luna",
  display_name: "GPT-6-Luna",
  description: "Fast and affordable model for easier tasks.",
  effort_levels: ["low", "medium", "high", "xhigh", "max"],
  default_effort: "medium",
  minimal_client_version: "0.155.0",
};

// Astra 6.3 is first in the 2026-12-12 remote catalog. Older rows keep the
// remote priority: Sol 6.1 1, Astra 2, Terra 6.1 3, Sol 6 4, Luna 6 5,
// gpt-5.6-sol 6, gpt-5.6-terra 8, gpt-5.6-luna 9.
const CHATGPT_PLUS_MODELS = [ASTRA_63, SOL_62, ASTRA_62, SOL_61, ASTRA, TERRA_61, SOL_6, LUNA_6, SOL, TERRA, LUNA];
// kaoiro advertises only Terra on Free/Go; paid plans share the curated
// catalog. See docs/reference/engines/codex-model-catalog.md.
const CHATGPT_TERRA = [TERRA];

const APIKEY_MODELS: EngineModelInfo[] = [
  ...CHATGPT_PLUS_MODELS,
  {
    value: "gpt-5.5",
    display_name: "GPT-5.5",
    description: "Legacy coding model.",
    effort_levels: ["low", "medium", "high", "xhigh"],
    default_effort: "medium",
    minimal_client_version: "0.124.0",
  },
  {
    value: "gpt-5.4-mini",
    display_name: "GPT-5.4-Mini",
    description: "Small, fast, and cost-efficient coding model.",
    effort_levels: ["low", "medium", "high", "xhigh"],
    default_effort: "medium",
    minimal_client_version: "0.98.0",
  },
];

const CURATED_MODELS = APIKEY_MODELS;

function copyCatalog(models: EngineModelInfo[]): EngineModelInfo[] {
  return models.map((model) => ({
    ...model,
    ...(model.effort_levels === undefined
      ? {}
      : { effort_levels: [...model.effort_levels] }),
  }));
}

type CoreVersion = readonly [number, number, number];

const CORE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+].*)?$/;

function parseCoreVersion(value: string, source: string): CoreVersion {
  const match = CORE_VERSION.exec(value);
  if (match === null) {
    throw new Error(`${source} must be a major.minor.patch version`);
  }
  const parts = match.slice(1, 4).map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part))) {
    throw new Error(`${source} has an unsafe version component`);
  }
  // The catalog's minima are stable release thresholds, so prerelease/build
  // metadata does not participate in compatibility decisions.
  return [parts[0]!, parts[1]!, parts[2]!];
}

function isAtLeast(version: string, minimum: string): boolean {
  const actual = parseCoreVersion(version, "bundled Codex version");
  const required = parseCoreVersion(minimum, "minimal_client_version");
  for (let index = 0; index < actual.length; index += 1) {
    if (actual[index]! !== required[index]!) {
      return actual[index]! > required[index]!;
    }
  }
  return true;
}

export const BUNDLED_CODEX_VERSION: string = ENGINE_ARTIFACTS.find(
  (artifact) => artifact.name.startsWith("@openai/codex-"),
)!.version;

export class CodexClientVersionTooOldError extends Error {}

const warnedUndeclaredOperatorModels = new Set<string>();

function restoreCuratedMinimums(
  base: readonly EngineModelInfo[],
  merged: readonly EngineModelInfo[],
  operatorExtraModels: readonly EngineModelInfo[] | undefined,
): EngineModelInfo[] {
  if (operatorExtraModels === undefined) return [...merged];
  const curatedMinimums = new Map(
    base.flatMap((model) =>
      model.minimal_client_version === undefined
        ? []
        : [[model.value, model.minimal_client_version] as const],
    ),
  );
  const operatorValuesWithoutMinimum = new Set(
    operatorExtraModels
      .filter((model) => model.minimal_client_version === undefined)
      .map((model) => model.value),
  );
  return merged.map((model) => {
    const minimum = curatedMinimums.get(model.value);
    if (
      minimum === undefined ||
      !operatorValuesWithoutMinimum.has(model.value)
    ) {
      return model;
    }
    return { ...model, minimal_client_version: minimum };
  });
}

/** Rejects a static model pin that the bundled CLI cannot execute. An
 * operator may explicitly provide a minimum for an override, making its
 * compatibility declaration authoritative instead of the curated one. */
export function assertCuratedModelCompatible(
  value: string | null,
  operatorExtraModels: readonly EngineModelInfo[] | undefined,
  clientVersion = BUNDLED_CODEX_VERSION,
): void {
  if (value === null) return;
  const operatorOverride = operatorExtraModels?.find(
    (model) => model.value === value,
  );
  if (operatorOverride?.minimal_client_version !== undefined) return;
  const curated = CURATED_MODELS.find((model) => model.value === value);
  const minimum = curated?.minimal_client_version;
  if (minimum === undefined || isAtLeast(clientVersion, minimum)) return;
  throw new CodexClientVersionTooOldError(
    `codex: model ${value} requires Codex >= ${minimum}, bundled version is ${clientVersion}`,
  );
}

function filterCatalogByClientVersion(
  catalog: readonly EngineModelInfo[],
  operatorExtraModels: readonly EngineModelInfo[] | undefined,
  clientVersion: string,
): EngineModelInfo[] {
  const operatorValues = new Set(
    operatorExtraModels?.map((model) => model.value),
  );
  return catalog.filter((model) => {
    if (model.minimal_client_version === undefined) {
      if (
        operatorValues.has(model.value) &&
        !warnedUndeclaredOperatorModels.has(model.value)
      ) {
        warnedUndeclaredOperatorModels.add(model.value);
        writeRedactedStderr(
          `codex: warn — minimal_client_version is not declared for operator model ${model.value}; CLI compatibility is the operator's responsibility\n`,
        );
      }
      return true;
    }
    if (isAtLeast(clientVersion, model.minimal_client_version)) return true;
    writeRedactedStderr(
      `codex: warn — excluding ${model.value}: requires Codex >= ${model.minimal_client_version}, bundled version is ${clientVersion}\n`,
    );
    return false;
  });
}

/** Effort values kaoiro can represent; the dashboard orders efforts by this
 *  list and drops others. Upstream values outside it (such as `persistent`)
 *  are withheld until their semantics are measured (issue #1560). */
const REPRESENTABLE_EFFORTS: ReadonlySet<string> = new Set([
  "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
]);

const warnedWithheldEfforts = new Set<string>();

export type CodexModelListProjection =
  | { ok: true; models: EngineModelInfo[] }
  | { ok: false; reason: "upstream_unavailable" | "invalid_output" };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Projects app-server `model/list` rows onto the launch catalog.
 *
 *  `model/list` never reports an authentication or network failure: it
 *  answers with the catalog bundled in the binary instead. On CLI 0.177.3
 *  every bundled row had `availableAccessPrograms: null` and every row
 *  fetched for the account had an object there, so one null (or absent)
 *  value marks the whole list as the bundled fallback. That is an
 *  observation of the pinned CLI, not an upstream contract
 *  (docs/evidence/codex/model-catalog.md). Hidden rows are left out, as in
 *  Codex's own picker; `codex.extra_models` can bring one back. */
export function projectCodexModelList(
  rows: readonly unknown[],
): CodexModelListProjection {
  if (rows.length === 0) return { ok: false, reason: "invalid_output" };
  const parsed: {
    value: string;
    display_name: string;
    description: string;
    hidden: boolean;
    efforts: string[];
    default_effort: string;
    access: unknown;
  }[] = [];
  for (const raw of rows) {
    const row = record(raw);
    const efforts = row?.supportedReasoningEfforts;
    if (
      row === null ||
      typeof row.model !== "string" || row.model === "" ||
      typeof row.displayName !== "string" || row.displayName === "" ||
      typeof row.description !== "string" ||
      typeof row.hidden !== "boolean" ||
      typeof row.defaultReasoningEffort !== "string" ||
      !Array.isArray(efforts) ||
      !efforts.every((entry) => typeof record(entry)?.reasoningEffort === "string")
    ) {
      return { ok: false, reason: "invalid_output" };
    }
    parsed.push({
      value: row.model,
      display_name: row.displayName,
      description: row.description,
      hidden: row.hidden,
      efforts: efforts.map((entry) => record(entry)!.reasoningEffort as string),
      default_effort: row.defaultReasoningEffort,
      access: row.availableAccessPrograms,
    });
  }
  if (parsed.some((row) => record(row.access) === null)) {
    return { ok: false, reason: "upstream_unavailable" };
  }
  const models: EngineModelInfo[] = [];
  for (const row of parsed) {
    if (row.hidden) continue;
    const effortLevels = row.efforts.filter((effort) => {
      if (REPRESENTABLE_EFFORTS.has(effort)) return true;
      if (!warnedWithheldEfforts.has(effort)) {
        warnedWithheldEfforts.add(effort);
        writeRedactedStderr(
          `codex: warn — withholding effort ${effort}: kaoiro cannot represent it yet\n`,
        );
      }
      return false;
    });
    models.push({
      value: row.value,
      display_name: row.display_name,
      ...(row.description.trim() === "" ? {} : { description: row.description }),
      effort_levels: effortLevels,
      ...(effortLevels.includes(row.default_effort)
        ? { default_effort: row.default_effort }
        : {}),
    });
  }
  if (models.length === 0) return { ok: false, reason: "invalid_output" };
  // The wrapper parses the relayed list with the same rules and refuses to
  // start on a violation (row count, string length, duplicates), so such a
  // list is rejected here and the curated catalog stays in use.
  try {
    parseEngineModelRows(models, "codex_engine_catalog");
  } catch {
    return { ok: false, reason: "invalid_output" };
  }
  return { ok: true, models };
}

/** `liveModels` is the account's catalog from `model/list`
 *  (projectCodexModelList). It replaces the curated plan catalog only for
 *  ChatGPT auth; API-key auth was not measured and keeps today's catalog.
 *  The runner's register and the wrapper both call this with the same
 *  input, so a wrapper starts with the launch dialog's catalog. The wrapper
 *  resolves it once at start; a later refresh does not reach it. */
export function resolveCodexCatalog(
  authMode: CodexAuthMode,
  plan?: ChatGptPlan,
  extraModels?: readonly EngineModelInfo[],
  clientVersion = BUNDLED_CODEX_VERSION,
  liveModels?: readonly EngineModelInfo[],
): EngineModelInfo[] {
  let catalog: EngineModelInfo[];
  if (authMode === "unknown") {
    writeRedactedStderr(
      "codex: warn — auth mode is unknown; model catalog is empty\n",
    );
    catalog = [];
  } else if (authMode === "apikey") {
    if (plan !== undefined) {
      writeRedactedStderr(
        "codex: warn — chatgpt_plan is ignored for API-key auth\n",
      );
    }
    catalog = copyCatalog(APIKEY_MODELS);
  } else if (liveModels !== undefined && liveModels.length > 0) {
    catalog = copyCatalog([...liveModels]);
  } else if (plan === undefined) {
    writeRedactedStderr(
      "codex: warn — chatgpt_plan is not configured; " +
        "model catalog is empty\n",
    );
    catalog = [];
  } else if (plan === "free" || plan === "go") {
    catalog = copyCatalog(CHATGPT_TERRA);
  } else {
    catalog = copyCatalog(CHATGPT_PLUS_MODELS);
  }
  const merged = restoreCuratedMinimums(
    CURATED_MODELS,
    mergeExtraModels(catalog, extraModels),
    extraModels,
  );
  return filterCatalogByClientVersion(
    merged,
    extraModels,
    clientVersion,
  );
}

/** Effort levels available for a given model against the resolved catalog.
 *  Three-tier lookup (Phase-23 dogfood 再回帰対策 / 藤 修正版方針 5 + G1):
 *
 *  1. **concrete key exact hit** (`model !== null` かつ catalog に該当 entry) →
 *     その effort_levels を返す (欠落 = 空、tier 2/3 に fallback しない)。
 *     model の explicit context (operator 選択 / hint 復元) が catalog に
 *     存在するときの通常経路。
 *  2. **exact miss または `model === null`** で real `value="default"`
 *     entry があれば → その effort_levels を返す (欠落 = 空)。SDK が返す
 *     「account default effort domain」の正式 fallback。
 *  3. **model 未報告 (`model === null`)** かつ real default 無しの場合
 *     のみ → catalog 全 entry の effort_levels の **intersection** を
 *     first entry の順で返す (1 件でも effort_levels 欠落なら `[]`
 *     fail-closed)。「どの model でも accept される effort」だけを提示
 *     するので ADR-0035 の silent downgrade 禁止に反しない。
 *  4. **concrete key があるが exact miss かつ real default 無し** →
 *     `[]` fail-closed (藤 G1)。unknown / future / stale concrete model
 *     が catalog 候補のいずれかであることは保証されないため、intersection
 *     に fallback すると「現在 model に必ず valid」を主張できない可能性が
 *     ある。安全側で button を非表示にする。
 *
 *  Union は採用しない (「どれかの model が accept する effort」を出すと
 *  現在の model にとって invalid な pair を提示することになる = ADR-0035
 *  違反)。synthetic "default" catalog entry も追加しない (model 切替 menu
 *  に "default" が出て `setModel("default")` を明示送信し得る責務汚染)。
 *  real default entry と synthetic default の違い: real は engine の
 *  supportedModels() 応答に含まれる正式 alias、synthetic はローカル catalog
 *  helper が合成した「架空 entry」で model 切替に露出する。前者は fallback
 *  として使えるが後者は禁止。
 *  Empty catalog (auth mode="unknown" の fail-closed 領域) は `[]` を維持。 */
export function effortLevelsForModel(
  catalog: readonly EngineModelInfo[],
  model: string | null,
): readonly string[] {
  // Tier 1: exact match (no fallback on missing effort_levels)
  if (model !== null) {
    const active = catalog.find((entry) => entry.value === model);
    if (active !== undefined) return active.effort_levels ?? [];
  }
  // Tier 2: real `value="default"` entry, if present (exact miss / null 両方)
  const realDefault = catalog.find((entry) => entry.value === "default");
  if (realDefault !== undefined) return realDefault.effort_levels ?? [];
  // Tier 4 (藤 G1): concrete key で exact miss かつ real default 無し →
  // [] fail-closed。future/stale concrete model が catalog に対して安全な
  // effort を保証できないため intersection に fallback しない。
  if (model !== null) return [];
  // Tier 3: model=null のみ intersection fail-closed
  if (catalog.length === 0) return [];
  const first = catalog[0]!;
  if (first.effort_levels === undefined) return [];
  const rest = catalog.slice(1);
  return first.effort_levels.filter((level) =>
    rest.every(
      (entry) =>
        entry.effort_levels !== undefined &&
        entry.effort_levels.includes(level),
    ),
  );
}
