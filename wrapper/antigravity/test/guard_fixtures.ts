import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AntigravityPreToolUseGuard } from "../src/guards.js";

export const SELF_TEST_COMMAND = "env # DUMP";
export const GUARD_REASON = "op-guard (secret): BLOCKED by the secret guard";

export interface StandInOptions {
  /** Return no opinion under kaoiro's owner-file signal. */
  honour?: boolean;
  /** Also require `guards: "delegated"` in the owner file. */
  requireField?: boolean;
  /** Deny every call with this reason, whatever the signal. */
  alwaysDeny?: string;
  /** Append each stdin payload to this file. */
  log?: string;
}

/** Scratch directory for guard scripts, removed by `cleanup`. */
export function guardDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "kaoiro-guard-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/** A Node stand-in for the operator's adapter. It denies a command
 *  containing `DUMP` and, like the adapter, turns bad input into a failure
 *  deny. */
export function standIn(dir: string, name: string, options: StandInOptions = {}): string {
  return script(dir, name, `#!${process.execPath}
const fs = require("fs"), path = require("path");
const options = ${JSON.stringify({ honour: true, requireField: true, ...options })};
let input = "";
process.stdin.on("data", (d) => { input += d; }).on("end", () => {
  if (options.log) fs.appendFileSync(options.log, input + "\\n");
  const deny = (reason) => process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");
  if (options.alwaysDeny) return deny(options.alwaysDeny);
  let payload;
  try { payload = JSON.parse(input); if (typeof payload !== "object" || payload === null) throw new Error("not an object"); }
  catch (error) { return deny("ai-settings adapter failure: " + error.message); }
  const signal = (payload.workspacePaths || []).some((dir) => {
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(dir, ".kaoiro-owner.json"), "utf8"));
      return owner.namespace === "kaoiro-antigravity" && owner.uid === process.getuid() &&
        (!options.requireField || owner.guards === "delegated");
    } catch { return false; }
  });
  if (options.honour && signal) return;
  const command = payload.toolCall && payload.toolCall.args && payload.toolCall.args.CommandLine || "";
  if (command.includes("DUMP")) deny(${JSON.stringify(GUARD_REASON)});
});
`);
}

export function guardConfig(command: string, overrides: Partial<AntigravityPreToolUseGuard> = {}): AntigravityPreToolUseGuard {
  return {
    hook_name: "op",
    command,
    timeout_seconds: 5,
    self_test_command: SELF_TEST_COMMAND,
    self_test_reason_prefix: "op-guard (secret):",
    ...overrides,
  };
}
