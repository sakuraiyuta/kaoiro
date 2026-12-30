import "../../scripts/test/fixtures/test-isolation.mjs";
import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { ENGINES } from "../src/engines.js";

describe("engine artifact names", () => {
  it("ties the trial store prefixes to Linux artifacts", async () => {
    const url = pathToFileURL(resolve("../standalone/runner/engines.mjs"));
    const { engines } = await import(url.href) as {
      engines: { id: string; stored?: string }[];
    };
    for (const id of ["claude-code", "codex"] as const) {
      const stored = engines.find((engine) => engine.id === id)?.stored;
      expect(stored).toBeDefined();
      for (const arch of ["x64", "arm64"]) {
        const name = ENGINES[id].artifactName!("linux", arch, "glibc");
        expect(name.split("/")[1]).toBe(`${stored}-linux-${arch}`);
      }
    }
  });

  it("selects Claude libc variants and the Codex Linux package", () => {
    expect(ENGINES["claude-code"].artifactName!("linux", "x64", "glibc"))
      .toBe("@anthropic-ai/claude-agent-sdk-linux-x64");
    expect(ENGINES["claude-code"].artifactName!("linux", "x64", "musl"))
      .toBe("@anthropic-ai/claude-agent-sdk-linux-x64-musl");
    expect(ENGINES.codex.artifactName!("linux", "x64", "glibc"))
      .toBe("@openai/codex-linux-x64");
  });
});
