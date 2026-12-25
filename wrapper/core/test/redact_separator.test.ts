import "../../../scripts/test/fixtures/test-isolation.mjs";
import { expect, it, vi } from "vitest";
import { redactCredentials } from "../src/redact.js";

it("preserves positions and captures on short separator normal forms", () => {
  const patterns: RegExp[] = [];
  const replace = String.prototype.replace;
  const spy = vi.spyOn(String.prototype, "replace");
  spy.mockImplementation(function (this: string, pattern, replacement) {
    if (pattern instanceof RegExp) patterns.push(pattern);
    return Reflect.apply(replace, this, [pattern, replacement]) as string;
  });
  try { redactCredentials(""); } finally { spy.mockRestore(); }
  for (const [index, required] of [[1, false], [2, true]] as const) {
    const current = patterns[index]!;
    const separator = String.raw`\s*(?:["']\s*)?${
      required ? String.raw`[:=]\s*` : String.raw`(?:[:=]\s*)?`
    }["']?`;
    expect(current.source).toContain(separator);
    const old = new RegExp(current.source.replace(separator,
      String.raw`\s*["']?\s*${required ? "[:=]" : "[:=]?"}\s*["']?`), "gi");
    let forms = [""];
    for (let n = 0; n <= 3; n++) {
      for (const sep of forms) {
        const key = required ? "api_key" : "Authorization";
        const text = ` ${key}${sep}abcd1234 tail`;
        const matches = (re: RegExp) => [...text.matchAll(re)]
          .map(m => [m.index, ...m]);
        expect(matches(current)).toEqual(matches(old));
      }
      forms = forms.flatMap(s => [" ", "\t", "\n", "'", '"', ":", "="]
        .map(c => s + c));
    }
  }
});

it("bounds repaired filtering on a near-cap whitespace input", () => {
  const text = `Authorization${" ".repeat(8000)}"${" ".repeat(8000)}`;
  const start = performance.now();
  expect(redactCredentials(text)).toBe(text);
  expect(performance.now() - start).toBeLessThan(1000);
});
