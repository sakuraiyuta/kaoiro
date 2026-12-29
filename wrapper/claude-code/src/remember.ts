import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import type {
  CanUseTool, PermissionRuleValue, PermissionUpdate,
} from "@anthropic-ai/claude-agent-sdk";
import { fitsApprovalPayload, type PendingPermissionExt }
  from "@kaoiro/agent-common";

type Offer = NonNullable<PendingPermissionExt["remember"]>;
type Item = Offer["allows"][number];
type Options = Pick<Parameters<CanUseTool>[2], "suggestions" |
  "suppressAlwaysAllowRule" | "autoModeUnchecked" | "matchedAskRule" |
  "defaultToNo">;

function coversHome(directory: string, home: string): boolean {
  return directory === "/" || directory === home ||
    home.startsWith(directory + "/");
}

function describe(tool: string, command: unknown,
  { toolName, ruleContent: text }: PermissionRuleValue): Item | null {
  const shell = tool === "Bash" || tool === "Monitor";
  if (tool === "WebSearch" && toolName === "WebSearch" && text === undefined) {
    return { tool: toolName, match: "any" };
  }
  if (typeof text !== "string" ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return null;
  if (tool === "WebFetch" && toolName === "WebFetch" &&
    /^domain:[a-zA-Z0-9.-]+$/.test(text)) {
    return { tool: toolName, match: "domain", value: text.slice(7) };
  }
  if ((shell || tool === "Read") && toolName === "Read" &&
    text.startsWith("//") && text.endsWith("/**")) {
    const value = text.slice(1, -3);
    const home = homedir();
    if (/[\\*?{}[\]]/.test(value) ||
      posix.normalize(value) !== value || value.endsWith("/") ||
      coversHome(value, home) ||
      coversHome(realpathSync.native(value), realpathSync.native(home))) {
      return null;
    }
    return { tool: toolName, match: "directory", value };
  }
  if (!shell || toolName !== "Bash" || typeof command !== "string") return null;
  // A literal star in the submitted command becomes a pattern in a rule.
  if (text === command.trim()) {
    const args = text.replace(/['"\\]/g, "").trim().split(/\s+/).slice(1);
    if (/^[A-Za-z_]\w*\+?=/.test(text) || text.includes("*") ||
      args.includes("-") || !args.some(arg => !arg.startsWith("-"))) {
      return null;
    }
    return { tool: toolName, match: "exact", value: text };
  }
  if (!text.endsWith(" *")) return null;
  const value = text.slice(0, -2);
  if (!value || value.trim() !== value || value.includes("*")) return null;
  return { tool: toolName, match: "prefix", value };
}

export function offerFor(tool: string, input: Record<string, unknown>,
  options: Options): { public: Offer; rules: PermissionRuleValue[] } | null {
  if (!options.suggestions?.length || options.suppressAlwaysAllowRule ||
    options.autoModeUnchecked || options.matchedAskRule ||
    options.defaultToNo ||
    input.dangerouslyDisableSandbox === true || !fitsApprovalPayload(input)) {
    return null;
  }
  const rules: PermissionRuleValue[] = [], allows: Item[] = [];
  for (const suggestion of options.suggestions) {
    if (suggestion.type !== "addRules" || suggestion.behavior !== "allow" ||
      !suggestion.rules.length) return null;
    for (const rule of suggestion.rules) {
      if (rules.length === 5) return null;
      const item = describe(tool, input.command, rule);
      if (!item || ("value" in item && [...item.value].length > 500)) {
        return null;
      }
      allows.push(item);
      rules.push({ ...rule });
    }
  }
  const offer: Offer = { id: randomUUID(), scope: "session", allows };
  if (Buffer.byteLength(JSON.stringify(offer)) > 2048) return null;
  return { public: offer, rules };
}

// Independent of offer construction. Never forward an SDK destination or
// give an MCP tool (including kaoiro's own approvals) a standing rule.
export function sessionUpdate(rules: PermissionRuleValue[]): PermissionUpdate {
  return { type: "addRules", behavior: "allow", destination: "session",
    rules: rules.map(({ toolName, ruleContent }) => {
      if (!["Bash", "Read", "WebFetch", "WebSearch"].includes(toolName) ||
        (toolName !== "WebSearch" && !ruleContent)) {
        throw new Error("unsupported session permission");
      }
      return ruleContent === undefined
        ? { toolName } : { toolName, ruleContent };
    }) };
}

export function historyLine(rules: PermissionRuleValue[]): string {
  const labels: Record<string, string> = { Bash: "commands",
    Read: "reading files", WebFetch: "web pages", WebSearch: "web search" };
  const kinds = new Set(rules.map(rule => labels[rule.toolName]));
  return "Permission for the rest of this session was chosen: " +
    [...kinds].join(", ");
}
