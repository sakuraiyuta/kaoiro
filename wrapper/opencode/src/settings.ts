import { createHash } from "node:crypto";
import {
  createReadStream, mkdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { EngineModelInfo } from "@kaoiro/protocol";
import { withAgentMarker } from "@kaoiro/agent-common";

const executableSha256 =
  "a96b460eb050b92ae49ab6598d6652790870c8e211c325ad907f89ebd54ea184";

export async function verifyExecutable(path: string, signal: AbortSignal) {
  if (!(await stat(path)).isFile()) {
    throw new Error("OpenCode executable must be a regular file");
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) {
    hash.update(chunk);
  }
  if (hash.digest("hex") !== executableSha256) {
    throw new Error("OpenCode executable does not match the pinned SHA-256");
  }
}

export interface Settings {
  executable: string;
  config: string;
  defaultModel: string;
  models: EngineModelInfo[];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readObject(path: string): Record<string, unknown> {
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!record(data)) throw new Error("expected a settings object");
  return data;
}

function bounded(value: unknown, size: number): value is string {
  return typeof value === "string" && value.trim() !== "" &&
    Buffer.byteLength(value) <= size;
}

function pathValue(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) &&
    !value.includes("\0");
}

export function readSettings(path: string): Settings {
  if (!pathValue(path)) throw new Error("absolute settings path required");
  const { executable, config, defaultModel, models } = readObject(path);
  if (!pathValue(executable) || !pathValue(config) ||
      typeof defaultModel !== "string" || !Array.isArray(models) ||
      models.length === 0 || models.length > 32) {
    throw new Error("invalid OpenCode wrapper settings");
  }
  const catalog = models.map((entry: unknown) => {
    if (!record(entry) || !bounded(entry.value, 256) ||
        !bounded(entry.display_name, 256)) {
      throw new Error("invalid OpenCode model declaration");
    }
    return { value: entry.value, display_name: entry.display_name };
  });
  const ids = new Set(catalog.map(({ value }) => value));
  if (ids.size !== catalog.length || !ids.has(defaultModel)) {
    throw new Error("OpenCode catalog must list its configured default once");
  }
  return { executable, config, defaultModel, models: catalog };
}

export function describe(settings: Settings): string {
  const declaration = JSON.stringify({
    version: 1,
    id: "opencode",
    models: settings.models,
    operations: { version: 1, spawn: true },
  }) + "\n";
  if (Buffer.byteLength(declaration) > 16_384) {
    throw new Error("OpenCode declaration exceeds the runner limit");
  }
  return declaration;
}

export function prepareEnvironment(
  settings: Settings, directory: string, persona: string,
): NodeJS.ProcessEnv {
  const config = readObject(settings.config);
  if (config.model !== settings.defaultModel ||
      !record(config.providers) ||
      !Object.values(config.providers).every(isLoopbackProvider)) {
    throw new Error("expected configured default and loopback providers");
  }
  for (const { value } of settings.models) {
    const [id, model, extra] = value.split("/");
    const provider = id === undefined ? undefined : config.providers[id];
    if (model === undefined || extra !== undefined || !record(provider) ||
        !record(provider.models) || !Object.hasOwn(provider.models, model)) {
      throw new Error("declared model is absent from the local config");
    }
  }
  const env = withAgentMarker({
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    HOME: directory,
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_DATA_HOME: join(directory, "data"),
    XDG_STATE_HOME: join(directory, "state"),
    XDG_CACHE_HOME: join(directory, "cache"),
  });
  const configDirectory = join(directory, "config", "opencode");
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  const instructions = join(directory, "persona.md");
  writeFileSync(instructions, persona, { mode: 0o600 });
  const existing = config.instructions ?? [];
  if (!Array.isArray(existing) || !existing.every(pathValue)) {
    throw new Error("native instruction files must use absolute paths");
  }
  writeFileSync(join(configDirectory, "opencode.json"), JSON.stringify({
    ...config,
    instructions: [...existing, instructions],
    update: "disable",
  }), { mode: 0o600 });
  return env;
}

function isLoopbackProvider(provider: unknown): boolean {
  if (!record(provider) || !record(provider.settings) ||
      typeof provider.settings.baseURL !== "string") return false;
  const url = URL.parse(provider.settings.baseURL);
  return !!url && url.protocol === "http:" &&
    ["127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.username === "" && url.password === "" && url.search === "" &&
    url.hash === "";
}
