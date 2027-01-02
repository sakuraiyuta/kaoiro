import { isAbsolute } from "node:path";
import { AppServerRpcError, rpcObject, type RpcObject } from "./app_server_rpc.js";
import { isApprovalPolicy, type ApprovalPolicy } from "./app_server_approval.js";
import { QUESTION_SERVER, QUESTION_TOOL } from "./bridge_policy.js";

export interface AppServerTurnSettings {
  cwd?: string;
  model?: string;
  effort?: string;
  resetEffort?: boolean;
  permission?: {
    sandbox: "read-only" | "workspace-write" | "danger-full-access";
    networkAccess: boolean;
    /** Written as the turn's approvalPolicy only when approvals are enabled. */
    approval?: ApprovalPolicy;
  };
}

export class AppServerSettingsError extends Error {
  constructor(readonly reason: "invalid_settings" | "default_effort_unavailable") {
    super(`App-server settings rejected: ${reason}`);
    this.name = "AppServerSettingsError";
  }
}

type Request = (method: string, params: RpcObject) => Promise<unknown>;
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
// A changing but non-terminating catalog cursor must not hold turn admission forever.
const MAX_MODEL_PAGES = 100;

async function defaultEffort(request: Request, model: string, cwd?: string): Promise<string> {
  const unavailable = () => new AppServerSettingsError("default_effort_unavailable");
  try {
    const response = await request("config/read", { ...(cwd === undefined ? {} : { cwd }), includeLayers: false });
    if (!rpcObject(response) || !rpcObject(response.config)) throw unavailable();
    const configured = response.config.model_reasoning_effort;
    if (configured !== undefined && configured !== null) {
      if (!nonempty(configured)) throw unavailable();
      return configured;
    }
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
      const result = await request("model/list", { includeHidden: true, ...(cursor === undefined ? {} : { cursor }) });
      if (!rpcObject(result) || !Array.isArray(result.data)) throw unavailable();
      const match = result.data.find(item => rpcObject(item) && item.model === model);
      if (match !== undefined) {
        if (!rpcObject(match) || !nonempty(match.defaultReasoningEffort)) throw unavailable();
        return match.defaultReasoningEffort;
      }
      if (result.nextCursor === null) break;
      if (!nonempty(result.nextCursor) || seen.has(result.nextCursor)) throw unavailable();
      cursor = result.nextCursor;
      seen.add(cursor);
    }
    throw unavailable();
  } catch (error) {
    if (error instanceof AppServerRpcError) throw unavailable();
    throw error;
  }
}

/** What the server of the question takes over from the entry of `kaoiro`, where
 * a user filters or gates the question by its older name. Throws when Codex
 * cannot tell: the question must not appear to a user who turned it off. Only
 * a field that is absent counts as not set. */
export async function questionServerChoice(request: Request, cwd?: string): Promise<RpcObject> {
  const unread = "Could not read the Codex config for the question tool";
  const response = await request("config/read", { ...(cwd === undefined ? {} : { cwd }), includeLayers: false })
    .catch(error => {
      if (!(error instanceof AppServerRpcError)) throw error;
      throw new AppServerRpcError(error.code, `${unread}: ${error.message}`, error.data, error.method);
    });
  const servers = rpcObject(response) && rpcObject(response.config) ? response.config.mcp_servers : undefined;
  const [kaoiro, own] = ["kaoiro", QUESTION_SERVER].map(name => rpcObject(servers) ? servers[name] : undefined);
  if (!rpcObject(kaoiro) || !rpcObject(own) || typeof kaoiro.enabled !== "boolean") throw new Error(unread);
  const { enabled, enabled_tools: only = [QUESTION_TOOL], disabled_tools: not = [] } = kaoiro;
  const [before, now] = [kaoiro, own].map(({ tools = {} }) =>
    !rpcObject(tools) ? undefined : QUESTION_TOOL in tools ? tools[QUESTION_TOOL] : {});
  if (!Array.isArray(only) || !Array.isArray(not) || !rpcObject(before) || !rpcObject(now)) throw new Error(unread);
  if ([before, now].some(({ approval_mode: mode }) => mode !== undefined && !nonempty(mode))) throw new Error(unread);
  if (!enabled || !only.includes(QUESTION_TOOL) || not.includes(QUESTION_TOOL)) return { enabled: false };
  return before.approval_mode === undefined || now.approval_mode !== undefined ? {}
    : { tools: { [QUESTION_TOOL]: { approval_mode: before.approval_mode } } };
}

export async function appServerTurnSettings(settings: AppServerTurnSettings, request: Request): Promise<RpcObject> {
  const { cwd, model, effort, resetEffort, permission } = settings;
  const invalid = () => new AppServerSettingsError("invalid_settings");
  if ((cwd !== undefined && !isAbsolute(cwd)) ||
      (model !== undefined && !nonempty(model)) || (effort !== undefined && !nonempty(effort)) ||
      (resetEffort !== undefined && typeof resetEffort !== "boolean") ||
      (resetEffort && (!nonempty(model) || effort !== undefined))) throw invalid();
  const result: RpcObject = {
    ...(cwd === undefined ? {} : { cwd }), ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
  if (permission !== undefined) {
    if (!rpcObject(permission) || typeof permission.networkAccess !== "boolean" ||
        (permission.approval !== undefined && !isApprovalPolicy(permission.approval))) throw invalid();
    switch (permission.sandbox) {
      case "read-only": result.sandboxPolicy = { type: "readOnly", networkAccess: false }; break;
      case "danger-full-access": result.sandboxPolicy = { type: "dangerFullAccess" }; break;
      case "workspace-write": result.sandboxPolicy = {
        type: "workspaceWrite", networkAccess: permission.networkAccess,
        ...(cwd === undefined ? {} : { writableRoots: [cwd] }),
      }; break;
      default: throw invalid();
    }
  }
  // null/omission retain the previous thread effort on the pinned CLI. Resolve
  // the current default explicitly; this samples config before turn submission.
  if (resetEffort) result.effort = await defaultEffort(request, model!, cwd);
  return result;
}

export interface AppServerPreparedSettings { readonly model?: string; readonly effort?: string }
export interface AppServerSettingsSnapshot { model: string; effort: string | null }
export interface AppServerSettingsIntent extends AppServerSettingsSnapshot { effortIntent: "explicit" | "default" }
export interface AppServerPendingSettings { model: string | null; effort: string | null; effortReset: boolean }

export function appServerSettingsForAttempt(
  baseline: AppServerSettingsIntent | null, pending: AppServerPendingSettings, rollback = false,
): AppServerTurnSettings {
  if (!baseline || !nonempty(baseline.model)) throw new AppServerSettingsError("default_effort_unavailable");
  const reset = pending.effort === null && (pending.effortReset ||
    (baseline.effortIntent === "default" && (pending.model !== null || rollback)));
  const explicit = pending.effort ?? (baseline.effortIntent === "explicit" ? baseline.effort : null);
  if (!reset && baseline.effortIntent === "explicit" && !nonempty(explicit)) {
    throw new AppServerSettingsError("default_effort_unavailable");
  }
  return {
    ...((pending.model !== null || rollback || reset) ? { model: pending.model ?? baseline.model } : {}),
    ...(reset ? { resetEffort: true } : explicit === null ? {} : { effort: explicit }),
  };
}

export function appServerSettingsAfterSuccess(
  baseline: AppServerSettingsIntent, pending: AppServerPendingSettings, prepared: AppServerPreparedSettings, rollback = false,
): AppServerSettingsIntent {
  const attempted = appServerSettingsForAttempt(baseline, pending, rollback);
  if (attempted.resetEffort && !nonempty(prepared.effort)) throw new AppServerSettingsError("default_effort_unavailable");
  return {
    model: pending.model ?? baseline.model,
    effort: pending.effort ?? (attempted.resetEffort ? prepared.effort! : baseline.effort),
    effortIntent: pending.effort !== null ? "explicit" : attempted.resetEffort ? "default" : baseline.effortIntent,
  };
}

export function successfulResetEffort(resolved: string | undefined, catalogDefault: string | null): string | null {
  return resolved ?? catalogDefault;
}
