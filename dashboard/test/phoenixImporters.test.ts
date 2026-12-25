import "./isolation.setup";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dashboard = fileURLToPath(new URL("..", import.meta.url));

const literalArg = /^["'`]([^"'`]*)["'`]$/;

function importsPhoenix(text: string): boolean {
  if (/\bfrom\s+["']phoenix["']/.test(text)) return true;
  if (/(?:^|[^\w.$])import\s+["']phoenix["']/.test(text)) return true;
  const calls = /\b(?:import|require)\s*\(\s*([\s\S]*?)\s*\)/g;
  for (const match of text.matchAll(calls)) {
    const arg = match[1].trim();
    const literal = literalArg.exec(arg);
    if (literal) {
      if (literal[1] === "phoenix") return true;
      continue;
    }
    // The argument is not a literal module name, so fail closed.
    return true;
  }
  return false;
}

function phoenixImporters(srcDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (
        /\.(ts|svelte)$/.test(entry.name) &&
        importsPhoenix(fs.readFileSync(file, "utf8"))
      ) {
        found.push(path.relative(srcDir, file).split(path.sep).join("/"));
      }
    }
  };
  walk(srcDir);
  return found.sort();
}

describe("phoenix import policy", () => {
  it("allows only protocol.ts to import phoenix", () => {
    expect(phoenixImporters(path.join(dashboard, "src"))).toEqual([
      "lib/protocol.ts",
    ]);
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "phoenix-importers-"),
    );
    try {
      const files: Record<string, string> = {
        "other.ts": "import { Socket } from \"phoenix\";\n",
        "lazy.svelte": "<script>const p = import(\"phoenix\");</script>\n",
        "plain.ts": "export const a = 1;\n",
        "side.ts": "import \"phoenix\";\n",
        "spaced.ts": "const p = import ( \"phoenix\" );\n",
        "template.ts": "const p = import(`phoenix`);\n",
        "variable.ts": "const name = \"phoenix\";\nconst p = import(name);\n",
        "substituted.ts": "const p = import(`ph${\"oenix\"}`);\n",
        "othermod.ts": "const p = import(\"other\");\n",
        "mermaid.ts": "const p = import(\"mermaid\");\n",
      };
      for (const [name, body] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), body);
      }
      expect(phoenixImporters(dir)).toEqual([
        "lazy.svelte",
        "other.ts",
        "side.ts",
        "spaced.ts",
        "substituted.ts",
        "template.ts",
        "variable.ts",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
