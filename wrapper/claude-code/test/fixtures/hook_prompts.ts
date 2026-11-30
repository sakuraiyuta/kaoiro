import { readFileSync } from "node:fs";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

type StoredBlock = { type: "text"; text: string } | { type: "text"; repeat: { head: string; unit: string; count: number; tail: string } } |
  { type: "image" } | { type: "document" };

// Captured from SDK 0.3.327 / CLI 2.1.327: for each content queued to the SDK,
// the prompt the CLI gave UserPromptSubmit (one hook call each). Image and
// document blocks keep only their type. The 117 KB case stores how its first
// block was built and the byte length of its prompt, whose recorded preview
// was cut.
export const hookPromptCases = (JSON.parse(readFileSync(
  new URL("./claude-cli-2.1.327-hook-prompts.json", import.meta.url), "utf8")) as {
  cli_version: string;
  cases: Array<{ name: string; content: string | StoredBlock[]; prompt?: string; prompt_bytes?: number }>;
});

export function caseContent(stored: string | StoredBlock[]): SDKUserMessage["message"]["content"] {
  if (typeof stored === "string") return stored;
  return stored.map(block => "repeat" in block
    ? { type: "text" as const, text: block.repeat.head + block.repeat.unit.repeat(block.repeat.count) + block.repeat.tail }
    : block.type === "text" ? block
      : block.type === "image" ? { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: "" } }
        : { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data: "" } });
}
