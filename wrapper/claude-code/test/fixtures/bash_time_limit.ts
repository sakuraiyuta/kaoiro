import { readFileSync } from "node:fs";

// Captured from SDK 0.3.327 / CLI 2.1.327: the notification block the CLI gave
// the model for a background Bash it stopped at its time limit, and the SDK's
// task_notification frame for the same task. Only the task, call and output
// file values were replaced; the summary and note are the CLI's own text.
export const bashTimeLimit = JSON.parse(readFileSync(
  new URL("./claude-cli-2.1.327-bash-time-limit.json", import.meta.url), "utf8")) as {
  cli_version: string;
  block: string;
  frame: { subtype: string; status: string; summary: string };
};

/** The note text as the CLI wrote it, read from the block instead of a literal. */
export const capturedTimeLimitNote = /<note>([^<]*)<\/note>/.exec(bashTimeLimit.block)![1]!;
