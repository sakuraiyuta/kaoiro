import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";

const MAX_API_KEY_FILE_BYTES = 4096;

export type AntigravityAuth =
  | "google-cloud-adc"
  | "google-cloud-sign-in"
  | "personal-sign-in"
  | "gemini-api-key"
  | "invalid";

export function parseAntigravityAuth(value: unknown): AntigravityAuth {
  if (value === "personal-sign-in" || value === "gemini-api-key") return value;
  if (value === "google-cloud-adc" || value === "google-cloud-sign-in") return value;
  return "invalid";
}

/** Checks only the markers visible to the child. Never opens credentials. */
export function antigravityAuthProblem(
  auth: AntigravityAuth | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
  apiKeyFile?: string,
): string | null {
  if (auth === undefined) return "set antigravity.auth in the runner configuration";
  if (
    auth !== "google-cloud-adc" &&
    auth !== "google-cloud-sign-in" &&
    auth !== "personal-sign-in" &&
    auth !== "gemini-api-key"
  ) {
    return "unsupported antigravity.auth declaration";
  }
  if (env.GEMINI_API_KEY) {
    return auth === "gemini-api-key"
      ? "unset GEMINI_API_KEY (use antigravity.api_key_file instead)"
      : "unset GEMINI_API_KEY";
  }
  if (auth !== "gemini-api-key" && apiKeyFile !== undefined) {
    return "unset antigravity.api_key_file";
  }
  if (!env.HOME) return "HOME is missing";
  if (auth === "personal-sign-in" || auth === "gemini-api-key") {
    if (env.AGY_ADC_AUTH === "true") return "unset AGY_ADC_AUTH";
    if (env.GOOGLE_APPLICATION_CREDENTIALS) {
      return "unset GOOGLE_APPLICATION_CREDENTIALS";
    }
    if (auth === "personal-sign-in") return null;
    if (apiKeyFile === undefined) return "set antigravity.api_key_file";
    if (
      typeof apiKeyFile !== "string" ||
      apiKeyFile.trim() === "" ||
      apiKeyFile.includes("\0") ||
      !isAbsolute(apiKeyFile)
    ) {
      return "antigravity.api_key_file must be a non-empty absolute path without NUL";
    }
    try {
      // Metadata check only; #launchRefusal and the wrapper read the fd safely.
      const stat = lstatSync(apiKeyFile);
      if (!stat.isFile()) {
        return "antigravity.api_key_file must name a readable 0600 regular file";
      }
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && stat.uid !== uid) {
        return "antigravity.api_key_file must be owned by the current user";
      }
      if ((stat.mode & 0o077) !== 0) {
        return "antigravity.api_key_file permissions must forbid group and other access (0600)";
      }
      if (stat.size <= 0 || stat.size > MAX_API_KEY_FILE_BYTES) {
        return "antigravity.api_key_file must be non-empty and at most 4096 bytes";
      }
      accessSync(apiKeyFile, constants.R_OK);
      return null;
    } catch {
      return "antigravity.api_key_file must name a readable 0600 regular file";
    }
  }
  if (auth === "google-cloud-sign-in") return null;
  if (env.AGY_ADC_AUTH !== "true") return "AGY_ADC_AUTH must be true";
  const source = env.GOOGLE_APPLICATION_CREDENTIALS;
  const problem = source === undefined
    ? "the default ADC credentials file must be a readable regular file"
    : "GOOGLE_APPLICATION_CREDENTIALS must name a readable regular file";
  if (source === "") return problem;
  const file = source ??
    `${env.HOME}/.config/gcloud/application_default_credentials.json`;
  // Preserve symlink/.. components for the same kernel lookup as the child.
  const path = isAbsolute(file) ? file : `${cwd}${sep}${file}`;
  try {
    if (!statSync(path).isFile()) return problem;
    accessSync(path, constants.R_OK);
    return null;
  } catch {
    return problem;
  }
}

export const ANTIGRAVITY_ADC_ENV_NAMES = [
  "AGY_ADC_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;

/** Extracts the two Antigravity ADC variables from `env` and deletes them in
 *  place so only explicit Antigravity call sites inherit them (issue #1244). */
export function takeAntigravityEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const saved: NodeJS.ProcessEnv = {};
  for (const name of ANTIGRAVITY_ADC_ENV_NAMES) {
    if (env[name] !== undefined) saved[name] = env[name];
    delete env[name];
  }
  return saved;
}
