import "../../../scripts/test/fixtures/test-isolation.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { Envelope } from "@kaoiro/agent-common";

it("emits the task stream used by the dashboard fixture", () => {
  const cwd = mkdtempSync(join(tmpdir(), "kaoiro-grok-subagent-cli-"));
  try {
    const script = fileURLToPath(new URL("./fixtures/subagent-cli.mjs", import.meta.url));
    const output = execFileSync(process.execPath, [script, cwd], {
      encoding: "utf8", timeout: 20_000,
    });
    const envelopes = (JSON.parse(output) as Envelope[])
      .filter(e => e.type === "task" || e.type === "result")
      .map(({ type, agent_id, payload }) => ({ type, agent_id, payload }));
    const fixture = JSON.parse(readFileSync(new URL("./child_task_envelopes.json", import.meta.url), "utf8"));
    expect(envelopes).toEqual(fixture);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
