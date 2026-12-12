import "../../scripts/test/fixtures/test-isolation.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { RunnerRegister, WrapperConfig } from "@kaoiro/protocol";
import { CodexHost, projectCodexModelList } from "@kaoiro/codex";
import { parseConfig } from "@kaoiro/wrapper-core";
import { runRunnerCli } from "../src/runner-cli.js";
import type { RunnerLinkOptions } from "../src/transport.js";

const rows = (JSON.parse(readFileSync(new URL(
  "../../wrapper/codex/test/fixtures/model_list_live_2026-12-12.json", import.meta.url,
), "utf8")) as { data: unknown[] }).data;
const projection = projectCodexModelList(rows);
if (!projection.ok) throw new Error("fixture must project as live");
const live = projection.models;
const codexValues = (register: RunnerRegister) =>
  register.engines?.find((row) => row.id === "codex")?.models.map((m) => m.value);

// issue #1560: a Codex refresh reaches both the launch dialog (register) and
// the next Codex wrapper (WrapperConfig.codex_engine_catalog), and both
// resolve to the same catalog.
it("relays one live Codex catalog to the register and to a spawned wrapper", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "kaoiro-codex-catalog-"));
  const config = join(cwd, "runner.config.json");
  writeFileSync(config, JSON.stringify({
    host_id: "codex-catalog-fixture", server_url: "ws://runner.invalid/runner",
    cwd_allowlist: [cwd], capabilities: ["codex"],
    codex: {
      auth_mode: "chatgpt", chatgpt_plan: "go",
      extra_models: [{ value: "gpt-9-nova", display_name: "GPT-9 Nova" }],
    },
  }));
  const publications: RunnerRegister[] = [];
  const results: unknown[] = [];
  let control!: RunnerLinkOptions;
  const launch = vi.fn(() => { throw new Error("fixture stops at launch"); });
  const codexProbe = vi.fn(async () => ({ ok: true, models: live, elapsed_ms: 1 }));
  const runner = await runRunnerCli({
    installSignalHandlers: false,
    makeLauncher: () => launch,
    codexCatalogProbe: codexProbe,
    createRunnerLink: (_url, _host, options) => {
      control = options;
      publications.push(options.register);
      return {
        updateRegister: (r) => publications.push(r), close() {}, sendSpawnResult() {},
        sendSessions() {}, sendResetResult() {}, sendStopAgent() {},
        sendCatalogResult: (r) => results.push(r),
      };
    },
  }, [config]);
  try {
    // Before any refresh: the curated Free/Go catalog plus the extra model.
    expect(codexValues(publications[0]!)).toEqual(["gpt-5.6-terra", "gpt-9-nova"]);
    control.onRefreshEngineCatalog!({ version: "0", engine: "codex", request_id: "r1" });
    await vi.waitFor(() => expect(publications).toHaveLength(2));
    const register = publications[1]!;
    expect(codexValues(register)).toEqual([...live.map((m) => m.value), "gpt-9-nova"]);
    expect(results).toEqual([expect.objectContaining({ ok: true, models_count: live.length })]);

    control.onSpawn!({
      agent_id: "codex-catalog-fixture.codex-a", request_id: "spawn", engine: "codex", cwd,
      persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
    });
    expect(launch).toHaveBeenCalledTimes(1);
    const wrapperConfig = (launch.mock.calls[0] as unknown[])[1] as WrapperConfig;
    expect(wrapperConfig.codex_engine_catalog).toEqual(live);
    // The wrapper reads its config back through parseConfig; the relayed
    // catalog must survive that parse unchanged.
    const parsed = parseConfig(JSON.parse(JSON.stringify(wrapperConfig)));
    expect(parsed.codex_engine_catalog).toEqual(live);
    const host = new CodexHost(parsed, { onState: () => {}, appendSystemPrompt: "p" });
    try {
      const ext = host.statusExtSnapshot().models as { value: string }[];
      expect(ext.map((m) => m.value)).toEqual(codexValues(register));
    } finally {
      host.close();
    }
  } finally {
    await runner?.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
