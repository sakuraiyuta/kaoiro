import "../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { probeGrokCatalog } from "../src/grok-catalog.js";
import { grokSessionExists, listGrokSessions } from "../src/grok_sessions.js";

// Every probe of the runner takes the runner's own environment, as in
// production. In the trial only the Grok process gets the key (issue #1871).
const KEY = "fake-xai-key-for-tests-only";
let dir: string, log: string, executable: string, file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kaoiro-grok-probe-key-"));
  // Where setup places the program that the trial's probes look up.
  const bin = join(dir, "store", `grok-1-linux-${process.arch}`, "payload", "bin");
  mkdirSync(bin, { recursive: true });
  vi.stubEnv("KAOIRO_ENGINE_STORE_DIR", join(dir, "store"));
  [log, executable, file] = [join(dir, "log"), join(bin, "grok"), join(dir, "grok-api-key")];
  writeFileSync(file, KEY, { mode: 0o600 });
  const scenario = join(dir, "scenario.json");
  writeFileSync(scenario, JSON.stringify({
    initMeta: { modelState: { availableModels: [{ modelId: "m", name: "M" }] } },
    pages: { __first__: { sessions: [{ sessionId: "a-1", cwd: dir, title: "t",
      updatedAt: "2026-12-29T00:00:00Z" }] } } }));
  writeFileSync(executable, `#!/bin/sh
echo "key=\${XAI_API_KEY-unset}" >> '${log}'
exec '${process.execPath}' '${fileURLToPath(new URL("fixtures/fake-grok-acp.mjs", import.meta.url))}'
`, { mode: 0o755 });
  vi.stubEnv("FAKE_GROK_SCENARIO", scenario);
  vi.stubEnv("KAOIRO_GROK_API_KEY_FILE", file);
  vi.stubEnv("KAOIRO_STANDALONE", "true");
  vi.stubEnv("XAI_API_KEY", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const started = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
const probes = async () => [
  (await probeGrokCatalog({ cwd: dir, executable })).models.map(model => model.value),
  (await listGrokSessions(dir, { executable })).map(session => session.session_id),
  await grokSessionExists(dir, "a-1", { executable }),
];
const ANSWERS = [["default", "m"], ["a-1"], true];

it("gives the key to every probe and keeps it out of the runner", async () => {
  expect(await probes()).toEqual(ANSWERS);
  expect(started()).toEqual(Array(3).fill(`key=${KEY}`));
  expect(process.env.XAI_API_KEY).toBeUndefined();
}, 20_000);

it("leaves the environment alone outside the trial", async () => {
  vi.stubEnv("KAOIRO_STANDALONE", undefined);
  vi.stubEnv("XAI_API_KEY", "own");
  expect(await probes()).toEqual(ANSWERS);
  expect(started()).toEqual(Array(3).fill("key=own"));
}, 20_000);

it("starts no probe without a usable key", async () => {
  rmSync(file);
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(line => { lines.push(String(line)); return true; });
  await expect(probeGrokCatalog({ cwd: dir, executable })).rejects.toThrow("grok probe failed: spawn");
  expect(await listGrokSessions(dir, { executable })).toEqual([]);
  expect(await grokSessionExists(dir, "a-1", { executable })).toBe(false);
  expect(started()).toEqual([]);
  expect(lines).toEqual(Array(2).fill(
    `runner: grok session discovery failed for ${dir}: grok probe failed: spawn\n`));
});
