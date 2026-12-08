import { parseAntigravityAuth, type AntigravityAuth } from "./antigravity-auth.js";
import { parseInFlightDelivery, type InFlightDeliveryConfig } from "./behaviour-settings.js";
import { createDeliverySnapshot, projectDeliveryRegister, type AppliedDeliverySnapshot } from "./delivery-settings.js";
// Loading and validation of the runner config (ADR-0023, ADR-0031). The
// runner reads this once on start to know its host_id, where to connect,
// its persona trust policy against the server catalog, and its cwd allow-
// list (#22). The auth token is NOT in this file (security): it comes from
// the env (KAOIRO_RUNNER_TOKEN).

import { readFileSync } from "node:fs";
import { parsePreToolUseGuards } from "@kaoiro/wrapper-core";
import { isAbsolute } from "node:path";
import { resolveCodexCatalog } from "@kaoiro/codex";
import { claudeBootstrapCatalog } from "@kaoiro/claude-code/catalog";
import {
  antigravityCatalogSnapshot,
  MAX_AGY_PROBE_TIMEOUT_MS,
  MIN_AGY_PROBE_TIMEOUT_MS,
} from "@kaoiro/antigravity";
import type { CodexAuthMode } from "./codex-auth.js";
import { normalizeAgyCliVersion } from "./antigravity-version.js";
import { isBuildInfoConsistent, type BuildInfo } from "./build_info.js";
import {
  PHOENIX_HEARTBEAT_LOGS_ENV,
  SERVER_URL_ENV,
  parseBehaviourBlock,
  parseTopLevelBehaviour,
  type AntigravityBehaviourConfig,
  type ClaudeCodeConfig,
  type CodexBehaviourConfig,
  type WatchdogConfig,
} from "./behaviour-settings.js";
import { ConfigError } from "./config-error.js";
import type {
  EngineCatalogEntry,
  EngineKind,
  EngineModelInfo,
  Persona,
  RunnerHeartbeat,
  RunnerRegister,
} from "@kaoiro/protocol";

/** Upper bound for identity string fields, matching the wrapper's config. */
const MAX_FIELD_LENGTH = 256;

/** List bounds so a malformed config cannot allocate without limit; far above
 *  any real host's persona / cwd / engine counts. */
const MAX_PERSONAS = 64;
const MAX_CWDS = 64;
const MAX_CAPABILITIES = 16;
/** Operator-declared extra models per engine (issue #292) — far above any
 *  real declaration, same rationale as MAX_PERSONAS/MAX_CWDS above. */
const MAX_EXTRA_MODELS = 32;
const MAX_EFFORT_LEVELS = 16;
const CORE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+].*)?$/;

/** host_id rides the channel topic `runner:<host_id>`, so its charset is
 *  restricted exactly like agent_id (the server enforces the same guard). */
const HOST_ID_PATTERN = /^[A-Za-z0-9._-]+$/;


/** Runner config (file shape). Persona trust is expressed by exactly one of
 *  `allowed_personas` (allowlist by id) or `blocked_personas` (blocklist
 *  by id), or none for accept-all — see [[ADR-0031]]. Legacy `personas`
 *  (full objects) is accepted for one release cycle as an allowlist by id
 *  with a deprecation warning; mixing legacy and new fields is rejected. */
export interface RunnerConfig {
  in_flight_delivery?: InFlightDeliveryConfig;
  host_id: string;
  server_url: string;
  personas?: Persona[];
  allowed_personas?: string[];
  blocked_personas?: string[];
  cwd_allowlist: string[];
  /** Soft work-budget denominator as a percentage of every active model's
   * SDK-reported context window (issue #254). Omitted lets the wrapper apply
   * its 60% default. */
  context_work_budget_percent?: number;
  capabilities?: string[];
  external_engines?: unknown[];
  codex?: CodexConfig;
  antigravity?: AntigravityConfig;
  claude_code?: ClaudeCodeConfig;
  grok?: WatchdogConfig;
  /** No-response window before a permission request is denied, for every
   *  engine's wrapper (issue #469). Omitted = wait for the operator. */
  permission_timeout_ms?: number;
  /** Keep Phoenix's periodic heartbeat push/reply lines in the runner log
   *  (issue #469). Applied at startup. Omitted = off. */
  log_phoenix_heartbeats?: boolean;
}

export type ChatGptPlan =
  | "free"
  | "go"
  | "plus"
  | "pro"
  | "prolite"
  | "promax"
  | "business"
  | "enterprise";

export interface CodexConfig extends CodexBehaviourConfig {
  /** Applies to subsequent wrapper lifetimes, including resume. Omitted = app-server. */
  backend?: "exec" | "app-server";
  /** Explicit auth mode declaration for Codex catalog resolution:
   *  `"chatgpt"` or `"apikey"`. When omitted while Codex is enabled, the
   *  runner resolves `"unknown"` with a guidance warning (standard catalog
   *  is empty; explicit `extra_models` remain) and does not run
   *  `codex doctor`. Metadata only: the runner neither supplies nor alters
   *  credentials, and never infers `auth_mode` from `chatgpt_plan`. */
  auth_mode?: "chatgpt" | "apikey";
  chatgpt_plan?: ChatGptPlan;
  /** Toggle for Codex's internal sub-agent spawning (ADR-0038 F2). Effective
   *  = configured ?? true; the host ALWAYS injects features.multi_agent = the
   *  effective value, so this runner option outranks any user-global Codex
   *  config. true force-enables, false disables, absent = default true. */
  internal_subagents?: boolean;
  /** Operator-declared models to add to the resolved catalog, on top of
   *  whatever `resolveCodexCatalog` already returns for the auth mode / plan
   *  (issue #292) — lets an operator use a brand-new upstream model the day
   *  it ships, without waiting for a kaoiro release to update the curated
   *  snapshot in wrapper/codex/src/catalog.ts. Merged in `buildRegister`
   *  (declared entries win on a `value` collision) and relayed to the
   *  wrapper as `WrapperConfig.codex_extra_models` for the same merge on
   *  the host side (ext.models / effort-switch / setModel validation). */
  extra_models?: EngineModelInfo[];
}

export interface AntigravityConfig extends AntigravityBehaviourConfig {
  auth?: AntigravityAuth;
  cli_path?: string;
  probe_timeout_ms?: number;
  /** Operator-declared models to add to the resolved catalog, on top of
   *  whatever the register-time `agy models` probe already returns (issue
   *  #292 part A for this engine, phase-34 Stage B6) — the same mechanism
   *  as `CodexConfig.extra_models`, reusing the engine-agnostic
   *  `parseExtraModels` / `mergeExtraModels` helpers below. Merged in
   *  `buildRegister` (declared entries win on a `value` collision) and
   *  relayed to the wrapper as `WrapperConfig.antigravity_extra_models` for
   *  the same merge on the host side (ext.models / setModel validation). */
  extra_models?: EngineModelInfo[];
  /** Host-local runtime permission-switch ceilings (ADR-0057 F4c Stage B0,
   *  issue #359). Each optional axis caps how far a server-originated
   *  `set_permission` may widen this agent's cell beyond its launch value.
   *  Absent axes default to the launch value (sandbox / network_access) or
   *  `permissive_max(launch, "local")` (approval). A ceiling narrower than
   *  the launch value is a contradiction and rejected at spawn. Relayed to
   *  the wrapper as `WrapperConfig.max_*`. */
  max_sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  max_approval?: "untrusted" | "on-request" | "local" | "never";
  max_network_access?: boolean;
}

const CHATGPT_PLANS = new Set<ChatGptPlan>([
  "free",
  "go",
  "plus",
  "pro",
  "prolite",
  "promax",
  "business",
  "enterprise",
]);

// Antigravity permission-switch ceiling axes (ADR-0057 F4c Stage B0). A subset
// of `PermissionAxesExt`: `on-failure` is excluded — this engine rejects it at
// spawn. Runtime arrays because `@kaoiro/protocol` is types-only.
const MAX_SANDBOX_VALUES = [
  "read-only",
  "workspace-write",
  "danger-full-access",
] as const;
const MAX_APPROVAL_VALUES = [
  "untrusted",
  "on-request",
  "local",
  "never",
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ConfigError(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`${field} must be a non-empty string`);
  }
  if (value.length > MAX_FIELD_LENGTH) {
    throw new ConfigError(
      `${field} must be at most ${MAX_FIELD_LENGTH} characters`,
    );
  }
  return value;
}

function parsePersona(value: unknown, index: number): Persona {
  if (!isObject(value)) {
    throw new ConfigError(`personas[${index}] must be an object`);
  }
  return {
    id: nonEmptyString(value.id, `personas[${index}].id`),
    name: nonEmptyString(value.name, `personas[${index}].name`),
    sprite_set: nonEmptyString(value.sprite_set, `personas[${index}].sprite_set`),
  };
}

function parseStringList(
  value: unknown,
  field: string,
  max: number,
): string[] {
  if (!Array.isArray(value)) {
    throw new ConfigError(`${field} must be an array`);
  }
  if (value.length > max) {
    throw new ConfigError(`${field} must have at most ${max} entries`);
  }
  return value.map((entry, index) => nonEmptyString(entry, `${field}[${index}]`));
}

function parseMinimalClientVersion(value: unknown, field: string): string {
  const version = nonEmptyString(value, field);
  if (!CORE_VERSION.test(version)) {
    throw new ConfigError(`${field} must be a major.minor.patch version`);
  }
  return version;
}

/** Parses one `EngineModelInfo` from an operator's `extra_models` entry
 *  (issue #292). Engine-agnostic — the caller supplies the field path for
 *  error messages, so this is shared verbatim by any engine's config block
 *  (`codex.extra_models`, `antigravity.extra_models`). Only `value` is
 *  required; `display_name` defaults to `value`, and `effort_levels` /
 *  `default_effort` are left absent when not declared — no inferred effort
 *  UI (ADR-0035 "never guess effort levels"). `resolved_model` is
 *  upstream-derived metadata, not an operator input, and is never read
 *  from config. */
function parseEngineModelInfo(
  value: unknown,
  field: string,
): EngineModelInfo {
  if (!isObject(value)) {
    throw new ConfigError(`${field} must be an object`);
  }
  const modelValue = nonEmptyString(value.value, `${field}.value`);
  const model: EngineModelInfo = {
    value: modelValue,
    display_name:
      value.display_name === undefined
        ? modelValue
        : nonEmptyString(value.display_name, `${field}.display_name`),
  };
  if (value.description !== undefined) {
    model.description = nonEmptyString(value.description, `${field}.description`);
  }
  if (value.effort_levels !== undefined) {
    model.effort_levels = parseStringList(
      value.effort_levels,
      `${field}.effort_levels`,
      MAX_EFFORT_LEVELS,
    );
  }
  if (value.default_effort !== undefined) {
    const defaultEffort = nonEmptyString(
      value.default_effort,
      `${field}.default_effort`,
    );
    if (model.effort_levels === undefined) {
      throw new ConfigError(
        `${field}.default_effort requires ${field}.effort_levels`,
      );
    }
    if (!model.effort_levels.includes(defaultEffort)) {
      throw new ConfigError(
        `${field}.default_effort must be one of ${field}.effort_levels`,
      );
    }
    model.default_effort = defaultEffort;
  }
  if (value.minimal_client_version !== undefined) {
    model.minimal_client_version = parseMinimalClientVersion(
      value.minimal_client_version,
      `${field}.minimal_client_version`,
    );
  }
  return model;
}

/** Parses an `extra_models` declaration array (issue #292). Rejects a
 *  duplicate `value` within the SAME declaration fail-fast (ADR-0035's
 *  "never silently pick one" spirit) rather than silently keeping the last
 *  one — a collision here is virtually always an operator copy-paste
 *  mistake, not an intentional override (override semantics apply only
 *  between this list and the resolved base catalog, in `mergeExtraModels`). */
function parseExtraModels(value: unknown, field: string): EngineModelInfo[] {
  if (!Array.isArray(value)) {
    throw new ConfigError(`${field} must be an array`);
  }
  if (value.length > MAX_EXTRA_MODELS) {
    throw new ConfigError(`${field} must have at most ${MAX_EXTRA_MODELS} entries`);
  }
  const models = value.map((entry, index) =>
    parseEngineModelInfo(entry, `${field}[${index}]`),
  );
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.value)) {
      throw new ConfigError(`${field} has a duplicate value: ${model.value}`);
    }
    seen.add(model.value);
  }
  return models;
}

/** Merges operator-declared extra models on top of a resolved base catalog
 *  (issue #292). Declared entries win on a `value` collision (operator
 *  override of a curated entry's display_name/effort/etc.) while keeping
 *  the base catalog's ordering; new values are appended in declaration
 *  order. Engine-agnostic and reused by both the runner's own
 *  `buildRegister` (below) and the wrapper hosts' catalog resolution
 *  (wrapper/codex/src/host.ts) — those two copies are NOT the same function
 *  (runner and the wrapper packages do not share a dependency edge for a
 *  cross-cutting util this small), but must stay behaviourally identical. */
export function mergeExtraModels(
  base: readonly EngineModelInfo[],
  extra: readonly EngineModelInfo[] | undefined,
): EngineModelInfo[] {
  if (extra === undefined || extra.length === 0) return [...base];
  const extraByValue = new Map(extra.map((model) => [model.value, model]));
  const merged = base.map((model) => extraByValue.get(model.value) ?? model);
  const baseValues = new Set(base.map((model) => model.value));
  for (const model of extra) {
    if (!baseValues.has(model.value)) merged.push(model);
  }
  return merged;
}

/**
 * Validates parsed JSON as a runner config. Missing or ill-typed fields throw
 * immediately (fail fast). fs-independent so tests can call it directly.
 */
export function parseRunnerConfig(raw: unknown): RunnerConfig {
  if (!isObject(raw)) {
    throw new ConfigError("config must be an object");
  }

  const host_id = nonEmptyString(raw.host_id, "host_id");
  if (!HOST_ID_PATTERN.test(host_id)) {
    throw new ConfigError(
      "host_id must contain only letters, digits, '.', '_' or '-'",
    );
  }

  const server_url = nonEmptyString(raw.server_url, "server_url");
  if (!server_url.startsWith("ws://") && !server_url.startsWith("wss://")) {
    throw new ConfigError("server_url must start with ws:// or wss://");
  }

  const cwd_allowlist = parseStringList(
    raw.cwd_allowlist,
    "cwd_allowlist",
    MAX_CWDS,
  );
  if (cwd_allowlist.length === 0) {
    throw new ConfigError("cwd_allowlist must have at least one entry");
  }

  const config: RunnerConfig = { host_id, server_url, cwd_allowlist };

  if (raw.context_work_budget_percent !== undefined) {
    const percent = raw.context_work_budget_percent;
    if (
      typeof percent !== "number" ||
      !Number.isFinite(percent) ||
      percent <= 0 ||
      percent > 100
    ) {
      throw new ConfigError(
        "context_work_budget_percent must be a finite number greater than 0 and at most 100",
      );
    }
    config.context_work_budget_percent = percent;
  }

  const hasLegacy = raw.personas !== undefined;
  const hasAllow = raw.allowed_personas !== undefined;
  const hasBlock = raw.blocked_personas !== undefined;

  if (hasAllow && hasBlock) {
    throw new ConfigError(
      "allowed_personas and blocked_personas are mutually exclusive",
    );
  }
  if ((hasAllow || hasBlock) && hasLegacy) {
    throw new ConfigError(
      "legacy `personas` cannot be combined with allowed_personas / blocked_personas",
    );
  }

  if (hasLegacy) {
    // Legacy allowlist by full persona object; used only for its ids since
    // the server SoT (ADR-0029) owns display metadata. Warn once so
    // operators can migrate to `allowed_personas`.
    process.stderr.write(
      "runner: warn — `personas` in runner.config.json is deprecated (ADR-0031); " +
        "use `allowed_personas` (allowlist by id) or `blocked_personas` " +
        "(blocklist by id). Legacy `personas` will be removed in the next major.\n",
    );
    config.personas = parsePersonaList(raw.personas);
  } else if (hasAllow) {
    config.allowed_personas = parseStringList(
      raw.allowed_personas,
      "allowed_personas",
      MAX_PERSONAS,
    );
  } else if (hasBlock) {
    config.blocked_personas = parseStringList(
      raw.blocked_personas,
      "blocked_personas",
      MAX_PERSONAS,
    );
  }

  if (raw.external_engines !== undefined) {
    if (!Array.isArray(raw.external_engines)) {
      throw new ConfigError("external_engines must be an array");
    }
    config.external_engines = raw.external_engines;
  }
  if (raw.capabilities !== undefined) {
    config.capabilities = parseStringList(
      raw.capabilities,
      "capabilities",
      MAX_CAPABILITIES,
    );
  }

  if (raw.codex !== undefined) {
    if (!isObject(raw.codex) || Array.isArray(raw.codex)) {
      throw new ConfigError("codex must be an object");
    }
    const codex: CodexConfig = {};
    if (raw.codex.backend !== undefined) {
      if (raw.codex.backend === "exec") {
        throw new ConfigError("codex.backend=exec is retired. Use app-server or omit the setting. Prepare existing exec sessions with the last pre-retirement release and docs/operations/codex-backend-switch.md before updating; no automatic migration is performed.");
      }
      if (raw.codex.backend !== "exec" && raw.codex.backend !== "app-server") {
        throw new ConfigError("codex.backend must be app-server when specified");
      }
      codex.backend = raw.codex.backend;
    }
    if (raw.codex.auth_mode !== undefined) {
      if (
        raw.codex.auth_mode !== "chatgpt" &&
        raw.codex.auth_mode !== "apikey"
      ) {
        throw new ConfigError(
          "codex.auth_mode must be one of: chatgpt, apikey",
        );
      }
      codex.auth_mode = raw.codex.auth_mode;
    }
    if (raw.codex.chatgpt_plan !== undefined) {
      if (
        typeof raw.codex.chatgpt_plan !== "string" ||
        !CHATGPT_PLANS.has(raw.codex.chatgpt_plan as ChatGptPlan)
      ) {
        throw new ConfigError(
          "codex.chatgpt_plan must be one of: free, go, plus, pro, prolite, " +
            "promax, business, enterprise",
        );
      }
      codex.chatgpt_plan = raw.codex.chatgpt_plan as ChatGptPlan;
    }
    if (raw.codex.internal_subagents !== undefined) {
      if (typeof raw.codex.internal_subagents !== "boolean") {
        throw new ConfigError("codex.internal_subagents must be a boolean");
      }
      codex.internal_subagents = raw.codex.internal_subagents;
    }
    if (raw.codex.extra_models !== undefined) {
      codex.extra_models = parseExtraModels(
        raw.codex.extra_models,
        "codex.extra_models",
      );
    }
    Object.assign(codex, parseBehaviourBlock("codex", raw.codex));
    config.codex = codex;
  }

  if (raw.antigravity !== undefined) {
    if (!isObject(raw.antigravity) || Array.isArray(raw.antigravity)) {
      throw new ConfigError("antigravity must be an object");
    }
    const antigravity: AntigravityConfig = {};
    if (raw.antigravity.auth !== undefined) {
      antigravity.auth = parseAntigravityAuth(raw.antigravity.auth);
    }
    if (raw.antigravity.cli_path !== undefined) {
      const path = raw.antigravity.cli_path;
      if (
        typeof path !== "string" ||
        path.trim() === "" ||
        path.includes("\0") ||
        !isAbsolute(path)
      ) {
        throw new ConfigError(
          "antigravity.cli_path must be a non-empty absolute path without NUL",
        );
      }
      antigravity.cli_path = path;
    }
    if (raw.antigravity.probe_timeout_ms !== undefined) {
      const timeout = raw.antigravity.probe_timeout_ms;
      if (
        typeof timeout !== "number" ||
        !Number.isInteger(timeout) ||
        timeout < MIN_AGY_PROBE_TIMEOUT_MS ||
        timeout > MAX_AGY_PROBE_TIMEOUT_MS
      ) {
        throw new ConfigError(
          `antigravity.probe_timeout_ms must be an integer from ${MIN_AGY_PROBE_TIMEOUT_MS} to ${MAX_AGY_PROBE_TIMEOUT_MS}`,
        );
      }
      antigravity.probe_timeout_ms = timeout;
    }
    if (raw.antigravity.pre_tool_use_guards !== undefined) {
      // Still validated so an existing file keeps loading as before, but
      // ignored: `agy` decides tool calls itself (issue #1461).
      try {
        parsePreToolUseGuards(
          raw.antigravity.pre_tool_use_guards,
          "antigravity.pre_tool_use_guards",
        );
      } catch (error) {
        throw new ConfigError(error instanceof Error ? error.message : String(error));
      }
      process.stderr.write(
        "runner: warn — `antigravity.pre_tool_use_guards` in runner.config.json is ignored: " +
          "Antigravity now decides tool calls with its own mode and sandbox (issue #1461).\n",
      );
    }
    if (raw.antigravity.extra_models !== undefined) {
      antigravity.extra_models = parseExtraModels(
        raw.antigravity.extra_models,
        "antigravity.extra_models",
      );
    }
    if (raw.antigravity.max_sandbox !== undefined) {
      antigravity.max_sandbox = parseEnum(
        raw.antigravity.max_sandbox,
        MAX_SANDBOX_VALUES,
        "antigravity.max_sandbox",
      );
    }
    if (raw.antigravity.max_approval !== undefined) {
      antigravity.max_approval = parseEnum(
        raw.antigravity.max_approval,
        MAX_APPROVAL_VALUES,
        "antigravity.max_approval",
      );
    }
    if (raw.antigravity.max_network_access !== undefined) {
      if (typeof raw.antigravity.max_network_access !== "boolean") {
        throw new ConfigError(
          "antigravity.max_network_access must be a boolean",
        );
      }
      antigravity.max_network_access = raw.antigravity.max_network_access;
    }
    Object.assign(antigravity, parseBehaviourBlock("antigravity", raw.antigravity));
    config.antigravity = antigravity;
  }

  if (raw.grok !== undefined) {
    if (!isObject(raw.grok) || Array.isArray(raw.grok)) {
      throw new ConfigError("grok must be an object");
    }
    config.grok = parseBehaviourBlock("grok", raw.grok);
  }
  if (raw.claude_code !== undefined) {
    if (!isObject(raw.claude_code) || Array.isArray(raw.claude_code)) {
      throw new ConfigError("claude_code must be an object");
    }
    config.claude_code = parseBehaviourBlock("claude_code", raw.claude_code);
  }

  if (raw.in_flight_delivery !== undefined) config.in_flight_delivery = parseInFlightDelivery(raw.in_flight_delivery);

  Object.assign(config, parseTopLevelBehaviour(raw));

  return config;
}

function parsePersonaList(value: unknown): Persona[] {
  if (!Array.isArray(value)) {
    throw new ConfigError("personas must be an array");
  }
  if (value.length > MAX_PERSONAS) {
    throw new ConfigError(`personas must have at most ${MAX_PERSONAS} entries`);
  }
  if (value.length === 0) {
    throw new ConfigError("personas must have at least one entry");
  }
  return value.map(parsePersona);
}

/**
 * Reads and validates a runner config file (JSON).
 *
 * The path is read as-is; callers must supply a trusted, statically-known path
 * (an operator-provided config location), not untrusted external input.
 */
export function loadRunnerConfig(path: string): RunnerConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    throw new ConfigError(`cannot read config file: ${path}`, { cause });
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new ConfigError(`config file is not valid JSON: ${path}`, { cause });
  }

  return parseRunnerConfig(raw);
}

/** Engines this runner build bundles (ADR-0032 F4a, ADR-0057 F1); the
 *  default capabilities when the config file does not restrict them. */
const BUNDLED_ENGINES: EngineKind[] = [
  "claude-code", "codex", "antigravity", "grok", "muse",
];

/** Effective capabilities: the configured list (legacy "claude" normalized
 *  to "claude-code" with a warning — the server keeps the same one-release
 *  window, ADR-0032 F4a) or the bundled default. */
export function effectiveCapabilities(config: RunnerConfig): string[] {
  if (config.capabilities === undefined) return [...BUNDLED_ENGINES];
  return config.capabilities.map((value) => {
    if (value === "claude") {
      process.stderr.write(
        'runner: capabilities value "claude" is deprecated; use "claude-code"\n',
      );
      return "claude-code";
    }
    return value;
  });
}

/** Builds the `register` message (sent once per connection) from the config.
 *  Persona trust is expressed by the same field shape the file used
 *  (ADR-0031: allowlist / blocklist / accept-all), so the server can gate
 *  spawn without a separate mode enum on the wire. `engines` carries the
 *  launch catalog per capability (ADR-0032 F4bc). Claude advertises a
 *  versioned optimistic bootstrap snapshot which the SDK's account-aware
 *  ext.models replaces after init (#107); Codex resolves its curated list
 *  from the configured auth mode and operator-declared ChatGPT plan
 *  (ADR-0035); Antigravity's `antigravityCatalogOverride` is the caller's
 *  `resolveAntigravityCatalog()` result (ADR-0057 F6) — absent falls back
 *  to the pinned 1.1.26 snapshot, matching how a probe failure inside that
 *  resolver already degrades. Every caller also supplies the current
 *  `agy --version` result, using `undefined` when it was not observed. */
export function buildRegister(
  config: RunnerConfig,
  antigravityCliVersion: string | undefined,
  codexAuthMode: CodexAuthMode = "unknown",
  claudeCatalogOverride?: EngineCatalogEntry["models"],
  buildInfo?: BuildInfo,
  antigravityCatalogOverride?: EngineCatalogEntry["models"],
  deliverySnapshot: AppliedDeliverySnapshot = createDeliverySnapshot(config),
  grokCatalogOverride?: EngineCatalogEntry["models"],
  museCatalogOverride?: EngineCatalogEntry["models"],
): RunnerRegister<EngineKind> {
  const capabilities = effectiveCapabilities(config);
  const engines: EngineCatalogEntry<EngineKind>[] = [];
  if (capabilities.includes("claude-code")) {
    // Option E, ADR-0039: when the runner has a fresh live-probe catalog in
    // its memory cache it overrides the pre-init bootstrap floor. Absent =
    // the ADR-0037 F1 minimum default entry.
    engines.push({
      id: "claude-code",
      models: claudeCatalogOverride ?? claudeBootstrapCatalog(),
    });
  }
  if (capabilities.includes("codex")) {
    engines.push({
      id: "codex",
      models: resolveCodexCatalog(
        codexAuthMode,
        config.codex?.chatgpt_plan,
        config.codex?.extra_models,
      ),
      // ADR-0033 F3: Codex exposes a launch-fixed sandbox axis (+ its
      // network_access toggle) but not approval (upstream-fixed to
      // "never", round 2 SF-R2-4).
      launch_permission_axes: { sandbox: true, approval: false },
    });
  }
  if (capabilities.includes("antigravity")) {
    // ADR-0057 F6: the caller runs `agy models` (resolveAntigravityCatalog,
    // antigravity-catalog.ts) before calling buildRegister and passes the
    // result here — this function stays synchronous like the Codex branch
    // above. Absent override (caller never probed, e.g. a config predating
    // this field) falls back to the static snapshot rather than an empty
    // catalog.
    engines.push({
      id: "antigravity",
      // ADR-0057 F4c: Antigravity exposes both the sandbox axis and the
      // approval axis (round 2 SF-R2-4).
      launch_permission_axes: { sandbox: true, approval: true },
      // Same mergeExtraModels semantics as the Codex branch above
      // (antigravity.extra_models, phase-34 Stage B6).
      models: mergeExtraModels(
        antigravityCatalogOverride ?? antigravityCatalogSnapshot(),
        config.antigravity?.extra_models,
      ),
    });
  }
  if (capabilities.includes("grok")) {
    engines.push({
      id: "grok",
      // The register-time `initialize` probe's catalog (grok-catalog.ts),
      // else the default entry alone.
      models: grokCatalogOverride ?? [{ value: "default", display_name: "Account default" }],
      launch_permission_axes: { sandbox: true, approval: false },
    });
  }
  if (capabilities.includes("muse")) {
    engines.push({
      id: "muse",
      models: museCatalogOverride ??
        [{ value: "default", display_name: "Account default" }],
    });
  }
  const safeBuildInfo =
    buildInfo !== undefined && !isBuildInfoConsistent(buildInfo)
      ? {
          revision: "unknown",
          dirty: false,
          built_at: "unknown",
          version: "unknown",
          channel: "dev" as const,
        }
      : buildInfo;
  const safeAntigravityCliVersion = capabilities.includes("antigravity")
    ? normalizeAgyCliVersion(antigravityCliVersion)
    : undefined;
  return projectDeliveryRegister({
    version: "0",
    host_id: config.host_id,
    cwd_allowlist: config.cwd_allowlist,
    ...(config.personas === undefined ? {} : { personas: config.personas }),
    ...(config.allowed_personas === undefined
      ? {}
      : { allowed_personas: config.allowed_personas }),
    ...(config.blocked_personas === undefined
      ? {}
      : { blocked_personas: config.blocked_personas }),
    capabilities,
    engines,
    ...(safeBuildInfo === undefined
      ? {}
      : {
          build_revision: safeBuildInfo.revision,
          build_dirty: safeBuildInfo.dirty,
          ...(safeBuildInfo.version === undefined || safeBuildInfo.channel === undefined
            ? {}
            : {
                build_version: safeBuildInfo.version,
                build_channel: safeBuildInfo.channel,
                ...(safeBuildInfo.branch === undefined ? {} : { build_branch: safeBuildInfo.branch }),
              }),
        }),
    ...(safeAntigravityCliVersion === undefined
      ? {}
      : { antigravity_cli_version: safeAntigravityCliVersion }),
  }, deliverySnapshot);
}

/** Builds a `heartbeat` liveness message for the given host. */
export function buildHeartbeat(hostId: string): RunnerHeartbeat {
  return { version: "0", host_id: hostId };
}

/**
 * Derives the wrapper socket URL from the runner's own server_url. Under案A
 * (ADR-0024) the server allocates agent_id and mints the per-agent token but
 * does not send server_url; the runner supplies it, since it already knows how
 * to reach the server. The wrapper socket shares the server origin on the
 * `/wrapper` mount (the runner uses `/runner`), so we keep the origin and swap
 * the path.
 */
export function wrapperUrlFrom(serverUrl: string): string {
  const url = new URL(serverUrl);
  return `${url.protocol}//${url.host}/wrapper`;
}

/** env override name for `server_url` (issue #135). */
export { SERVER_URL_ENV };

/** Set to `1` to include Phoenix's periodic heartbeat wire logs. They are
 *  suppressed by default because the steady-state push/reply pair obscures
 *  operational messages in runner.log. */
export { PHOENIX_HEARTBEAT_LOGS_ENV };

/** Whether the runner should retain the normally-suppressed periodic Phoenix
 *  heartbeat push/reply wire logs. Kept as an explicit `1` opt-in so a typo
 *  cannot unexpectedly make a production control-plane log noisy. */
export function isPhoenixHeartbeatLoggingEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[PHOENIX_HEARTBEAT_LOGS_ENV] === "1";
}

/**
 * Applies the `KAOIRO_RUNNER_SERVER_URL` env override to a loaded config's
 * `server_url` (issue #135): distribution/service deployments (systemd/
 * launchd units, #136) inject the connection target via env rather than
 * editing the gitignored `runner.config.json`. Precedence: env > config
 * file — unset/empty env leaves the config untouched. Re-validates the
 * same `ws://`/`wss://` shape `parseRunnerConfig` enforces on the file
 * value, so a malformed env fails fast at startup instead of
 * reaching `RunnerLink`.
 */
export function applyServerUrlOverride(config: RunnerConfig): RunnerConfig {
  const override = process.env[SERVER_URL_ENV];
  if (override === undefined || override === "") return config;
  if (!override.startsWith("ws://") && !override.startsWith("wss://")) {
    throw new ConfigError(`${SERVER_URL_ENV} must start with ws:// or wss://`);
  }
  return { ...config, server_url: override };
}

export { ConfigError };
