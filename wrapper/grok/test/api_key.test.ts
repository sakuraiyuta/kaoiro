import "../../../scripts/test/fixtures/test-isolation.mjs";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTrialApiKey } from "../src/grok/api_key.js";
import { GrokHost } from "../src/host.js";

// Synthetic values only (issue #1871).
const KEY = "fake-xai-key-for-tests-only";
const REFUSED = "Grok could not start: the saved API key cannot be used. Run setup again.";
let dir: string, file: string, trial: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kaoiro-grok-key-"));
  file = join(dir, "grok-api-key");
  writeFileSync(file, KEY, { mode: 0o600 });
  trial = { KAOIRO_STANDALONE: "true", KAOIRO_GROK_API_KEY_FILE: file, OTHER: "kept" };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("withTrialApiKey", () => {
  it("adds the key to a copy, in place of an inherited one", () => {
    const env = { ...trial, XAI_API_KEY: "inherited" };
    expect(withTrialApiKey(env)).toEqual({ ...trial, XAI_API_KEY: KEY });
    expect(env.XAI_API_KEY).toBe("inherited");
    writeFileSync(file, `\r\n${KEY}\n`);
    expect(withTrialApiKey(trial).XAI_API_KEY).toBe(KEY);
  });

  it("changes nothing outside the trial or without a file", () => {
    for (const env of [
      { ...trial, KAOIRO_STANDALONE: undefined, XAI_API_KEY: "own" },
      { ...trial, KAOIRO_STANDALONE: "1", XAI_API_KEY: "own" },
      { ...trial, KAOIRO_GROK_API_KEY_FILE: undefined, XAI_API_KEY: "own" },
      { ...trial, KAOIRO_GROK_API_KEY_FILE: "" },
    ]) expect(withTrialApiKey(env)).toBe(env);
  });

  it("refuses a file that setup would refuse, and says nothing about it", () => {
    const other = join(dir, "other");
    writeFileSync(other, KEY, { mode: 0o600 });
    const cases: Record<string, () => void> = {
      missing: () => {}, directory: () => mkdirSync(file),
      link: () => symlinkSync(other, file), "second link": () => linkSync(other, file),
      open: () => { writeFileSync(file, KEY); chmodSync(file, 0o644); },
      ...Object.fromEntries(["", " \n", "one\ntwo", "a\0b", "k".repeat(4097)].map(text =>
        [JSON.stringify(text.slice(0, 9)), () => writeFileSync(file, text, { mode: 0o600 })])),
    };
    for (const [name, make] of Object.entries(cases)) {
      rmSync(file, { recursive: true, force: true });
      make();
      expect(() => withTrialApiKey(trial), name).toThrow(new Error(REFUSED));
    }
  });
});

describe("a Grok session in the trial", () => {
  const config = { agent_id: "trial.grok", persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P", server_url: "ws://127.0.0.1:1/wrapper", sandbox: "danger-full-access",
    approval: "on-request" } as unknown as WrapperConfig;

  async function run(env: NodeJS.ProcessEnv) {
    const log = join(dir, "log"), executable = join(dir, "grok");
    // Notes what each Grok process gets, then becomes the usual fixture.
    writeFileSync(executable, `#!/bin/sh
echo "$2 key=\${XAI_API_KEY-unset}" >> '${log}'
exec '${process.execPath}' '${fileURLToPath(new URL("fixtures/grok.mjs", import.meta.url))}' "$@"
`, { mode: 0o755 });
    const envelopes: Envelope[] = [];
    const host = new GrokHost({ config, cwd: dir, personaPrompt: "", executable,
      env: { ...process.env, ...env }, send: e => { envelopes.push(e); },
      decidePermission: async () => ({ allow: false }) });
    const failed = host.run().then(() => undefined, (error: Error) => error.message);
    await vi.waitFor(() => expect(["waiting_input", "error"]).toContain(host.state),
      { timeout: 20_000 });
    host.close();
    await host.closed;
    return { envelopes, error: await failed,
      started: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : [] };
  }

  it("gives the key to the session process alone", async () => {
    const { started, error, envelopes } = await run(trial);
    expect(error).toBeUndefined();
    expect(started).toEqual(["--version key=unset", `agent key=${KEY}`, "inspect key=unset"]);
    expect(process.env.XAI_API_KEY).toBeUndefined();
    expect(JSON.stringify(envelopes)).not.toContain(KEY);
  }, 30_000);

  it("leaves a key that the user set alone outside the trial", async () => {
    const { started } = await run({ ...trial, KAOIRO_STANDALONE: undefined, XAI_API_KEY: "own" });
    expect(started).toEqual(["--version key=own", "agent key=own", "inspect key=own"]);
  }, 30_000);

  it("starts no session without a usable key and says why", async () => {
    rmSync(file);
    const { started, error, envelopes } = await run(trial);
    expect(started).toEqual(["--version key=unset", "inspect key=unset"]);
    expect(error).toBe(REFUSED);
    expect(envelopes.filter(e => e.type === "log").map(e => e.payload))
      .toEqual([expect.objectContaining({ text: REFUSED })]);
  }, 30_000);
});
