import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

/** Fixed non-secret placeholder passed only to offline `agy` probes. */
export const ANTIGRAVITY_API_KEY_PROBE_DUMMY = "kaoiro-probe-dummy";
/** Inline `--settings` JSON forcing `agy models` / `-p /hooks` onto Gemini API mode. */
export const ANTIGRAVITY_API_KEY_PROBE_SETTINGS = '{"modelProvider":"gemini"}';

const MAX_API_KEY_FILE_BYTES = 4096;

export type AntigravityApiKeyReadResult =
  | { ok: true; apiKey: string }
  | { ok: false; reason: string };

/**
 * Validates and reads a 0600 regular file containing a single-line Gemini API key.
 * Inspects metadata via `fstatSync` on the opened descriptor (`O_NOFOLLOW | O_NONBLOCK`)
 * to prevent symlink/FIFO hangs and open-vs-stat swaps. Never includes file contents in errors.
 */
export function readAntigravityApiKey(filePath: string): AntigravityApiKeyReadResult {
  if (
    typeof filePath !== "string" ||
    filePath.trim() === "" ||
    filePath.includes("\0") ||
    !isAbsolute(filePath)
  ) {
    return {
      ok: false,
      reason: "antigravity.api_key_file must be a non-empty absolute path without NUL",
    };
  }

  let fd: number | undefined;
  try {
    const flags =
      constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return {
        ok: false,
        reason: "antigravity.api_key_file must name a regular file",
      };
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && stat.uid !== uid) {
      return {
        ok: false,
        reason: "antigravity.api_key_file must be owned by the current user",
      };
    }
    if ((stat.mode & 0o077) !== 0) {
      return {
        ok: false,
        reason:
          "antigravity.api_key_file permissions must forbid group and other access (0600)",
      };
    }
    if (stat.size <= 0 || stat.size > MAX_API_KEY_FILE_BYTES) {
      return {
        ok: false,
        reason: "antigravity.api_key_file must be non-empty and at most 4096 bytes",
      };
    }
    const raw = readFileSync(fd, "utf8");
    if (raw.includes("\0")) {
      return { ok: false, reason: "invalid API key file format" };
    }
    const line = raw.replace(/^[\r\n]+|[\r\n]+$/g, "");
    if (
      line.length === 0 ||
      line.trim().length === 0 ||
      line.includes("\n") ||
      line.includes("\r")
    ) {
      return { ok: false, reason: "invalid API key file format" };
    }
    return { ok: true, apiKey: line };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return {
      ok: false,
      reason: code
        ? `cannot open antigravity.api_key_file (${code})`
        : "cannot open antigravity.api_key_file",
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on already-failed descriptor cleanup.
      }
    }
  }
}
