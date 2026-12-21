import type * as acp from "@agentclientprotocol/sdk";

/** Grok builds on which a request for `kaoiro__<tool>` is known to reach the
 *  server that the wrapper passed to the session: the full `--version` line,
 *  and the version the running process reports in `initialize`. The request
 *  does not name its server, so this rests on how a build ranks MCP servers of
 *  the same name. Add a build only after measuring that ranking on it, agent
 *  definitions with their own servers included. */
const MEASURED_BUILDS: ReadonlyMap<string, string> = new Map([
  ["grok 2.0.21 (87734434fd21, public 1.0.112) [unified]", "2.0.21"],
]);

export function isMeasuredBuild(
  versionLine: string | null,
  runningVersion: unknown,
): boolean {
  const expected = versionLine === null ? undefined : MEASURED_BUILDS.get(versionLine);
  return expected !== undefined && runningVersion === expected;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const RAW_INPUT_KEYS = ["variant", "tool_name", "tool_input"];

/** The one-time allow option of a request that `sessionId` itself made for one
 *  of `toolNames`; undefined for every other request. A subagent's request
 *  carries its own id in `x.ai/requestingSessionId`. */
export function ownToolAllowOnce(
  request: acp.RequestPermissionRequest,
  sessionId: string | undefined,
  toolNames: ReadonlySet<string>,
): string | undefined {
  const requester = request.toolCall._meta?.["x.ai/requestingSessionId"];
  if (typeof requester !== "string" || requester === "" || requester !== sessionId) return undefined;
  const raw = request.toolCall.rawInput;
  if (!isObject(raw) || Object.keys(raw).length !== RAW_INPUT_KEYS.length ||
    !RAW_INPUT_KEYS.every((key) => Object.hasOwn(raw, key))) return undefined;
  if (raw.variant !== "MCPTool" || !isObject(raw.tool_input)) return undefined;
  if (typeof raw.tool_name !== "string" || !toolNames.has(raw.tool_name)) return undefined;
  return request.options.find((option) => option.kind === "allow_once")?.optionId;
}
