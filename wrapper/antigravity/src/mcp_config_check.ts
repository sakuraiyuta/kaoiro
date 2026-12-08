import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What agy's own MCP settings say about the server name kaoiro uses:
 *  `taken` when they register it, `unreadable` (with a fixed reason) when
 *  the check cannot tell (design stage 2, section 2.4). */
export type McpConfigCheck =
  | { kind: "clear" }
  | { kind: "taken" }
  | { kind: "unreadable"; reason: string };

/** The settings file under the HOME agy runs with. */
export const MCP_CONFIG_PATH = join(".gemini", "config", "mcp_config.json");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Classifies the settings, or the error reading them. A parse failure is
 *  reported without its message, which quotes the file. */
export function checkMcpConfig(input: { text: string } | { error: unknown }, server: string): McpConfigCheck {
  if ("error" in input) {
    const code = (input.error as { code?: unknown } | null)?.code;
    if (code === "ENOENT") return { kind: "clear" };
    return { kind: "unreadable", reason: typeof code === "string" ? code : "read failed" };
  }
  // agy reads an empty file, or JSON whitespace alone, as no servers.
  if (/^[ \t\n\r]*$/.test(input.text)) return { kind: "clear" };
  let settings: unknown;
  try {
    settings = JSON.parse(input.text);
  } catch {
    return { kind: "unreadable", reason: "not valid JSON" };
  }
  if (!isRecord(settings)) return { kind: "unreadable", reason: "not a JSON object" };
  if (!("mcpServers" in settings)) return { kind: "clear" };
  const servers = settings.mcpServers;
  if (!isRecord(servers)) return { kind: "unreadable", reason: "mcpServers is not an object" };
  return Object.hasOwn(servers, server) ? { kind: "taken" } : { kind: "clear" };
}

/** Reads and classifies the settings under `home`. Only a regular file,
 *  or a link to one, is read: the open does not wait for a FIFO's writer,
 *  and a FIFO or a device, which could block the read or never end it, is
 *  unreadable. */
export function readMcpConfig(home: string | undefined, server: string): McpConfigCheck {
  if (home === undefined || home === "") return { kind: "unreadable", reason: "HOME is not set" };
  let text: string;
  try {
    const fd = openSync(join(home, MCP_CONFIG_PATH), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return { kind: "unreadable", reason: "not a regular file" };
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return checkMcpConfig({ error }, server);
  }
  return checkMcpConfig({ text }, server);
}
