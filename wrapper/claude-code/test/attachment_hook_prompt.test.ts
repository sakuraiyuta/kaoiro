import "../../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import { renderedTextPrompt } from "../src/host.js";
import { caseContent, hookPromptCases } from "./fixtures/hook_prompts.js";

const texts = (content: ReturnType<typeof caseContent>): string[] =>
  typeof content === "string" ? [] : content.flatMap(block => block.type === "text" ? [block.text] : []);
const cases = hookPromptCases.cases.map(entry => ({ ...entry, value: caseContent(entry.content) }));
const inScope = cases.filter(entry => texts(entry.value).length >= 2);

describe("the CLI's UserPromptSubmit prompt for queued content", () => {
  it("holds the measured layouts", () => {
    expect(hookPromptCases.cli_version).toBe("2.1.327");
    expect(inScope.map(entry => entry.name)).toEqual(["file+instr", "file+file+instr", "fileTrailingNL+instr",
      "file+image+instr", "big+instr", "crlf+instr", "trailingSpaces+instr", "emptyLines+instr", "joinedLeading", "joinedMiddleTrailing"]);
    expect(cases).toHaveLength(21);
  });
  it.each(inScope)("renders $name as the CLI did", entry => {
    const rendered = renderedTextPrompt(entry.value);
    if (entry.prompt !== undefined) expect(rendered).toBe(entry.prompt);
    else expect(Buffer.byteLength(rendered ?? "", "utf8")).toBe(entry.prompt_bytes);
  });
  it.each(cases.filter(entry => !inScope.includes(entry)))("leaves $name to the per-block rule", entry => {
    expect(renderedTextPrompt(entry.value)).toBeUndefined();
  });
  // Each alternative must disagree with the CLI on some measured layout, or the
  // fixture could not tell it from the measured rendering.
  it.each([
    ["no trim", (parts: string[]) => parts.join("\n")],
    ["trimEnd", (parts: string[]) => parts.join("\n").trimEnd()],
    ["empty separator", (parts: string[]) => parts.join("").trim()],
    ["blank-line separator", (parts: string[]) => parts.join("\n\n").trim()],
    ["reversed order", (parts: string[]) => [...parts].reverse().join("\n").trim()],
    ["last block only", (parts: string[]) => parts.at(-1)!],
  ] as const)("tells the measured rendering from %s", (_name, alternative) => {
    expect(inScope.some(entry => entry.prompt !== undefined && alternative(texts(entry.value)) !== entry.prompt)).toBe(true);
  });
});
