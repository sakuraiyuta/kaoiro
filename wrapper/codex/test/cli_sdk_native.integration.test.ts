import "../../../scripts/test/fixtures/test-isolation.mjs";
import { requireBuiltRunner } from "../../../scripts/test/fixtures/built-runner.mjs";
import { createServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { CodexHost } from "../src/host.js";
import { runCodexCli } from "../src/cli.js";
import { resolveAppServerBinary } from "../src/app_server_rpc.js";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { watchdogClock } from "./fixtures/cli_app_server.js";

// Only the external peers are scripted; the production CLI factories are used.
it.each([
  [undefined, false],
  ["app-server", false],
  ["app-server", true],
] as const)("runs the %s production factories (held model=%s)", async (
  backend, heldModel,
) => {
  requireBuiltRunner();
  const hosts = vi.spyOn(CodexHost.prototype, "run");
  const home = await mkdtemp(join(homedir(), "niko-539-cli-native-"));
  const nonce = `native-${randomUUID()}`;
  const unicode = `before${String.fromCodePoint(0x2028)}middle${String.fromCodePoint(0x2029)}after`;
  const requests: Array<Record<string, unknown>> = [];
  const wire = await phoenixLoopback();
  const clock = watchdogClock();
  const releasePath = join(home, "watchdog-release");
  const releaseArgument = "'" + releasePath.replaceAll("'", "'\''") + "'";
  const provider = createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body) as Record<string, unknown>; requests.push(parsed);
    const n = requests.length, id = `response-${n}`;
    if (heldModel && n > 1) return;
    const beforeOutput = heldModel
      ? `while [ ! -f ${releaseArgument} ]; do sleep 0.05; done; ` : "";
    const command = beforeOutput + JSON.stringify(process.execPath) + ' -e "process.stdout.write(\'before\'+String.fromCodePoint(0x2028)+\'middle\'+String.fromCodePoint(0x2029)+\'after\')"';
    const items = n === 1
      ? [{ type: "custom_tool_call", id: "call-item", call_id: "call-1", name: "exec", status: "completed",
        input: `text(await tools.exec_command(${JSON.stringify({ cmd: command })}));` }]
      : [{ type: "message", id: `answer-${n}`, role: "assistant", phase: "final_answer", status: "completed",
        content: [{ type: "output_text", text: nonce, annotations: [] }] }];
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: unknown) => response.write(`data: ${JSON.stringify(event)}\n\n`);
    send({ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } });
    items.forEach((item, output_index) => {
      send({ type: "response.output_item.added", output_index, item });
      send({ type: "response.output_item.done", output_index, item });
    });
    send({ type: "response.completed", response: { id, object: "response", status: "completed", output: items,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    response.end();
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address(); if (!address || typeof address === "string") throw new Error("No provider port");
  const signals = process.listeners("SIGINT");
  let running: Promise<void> | undefined;
  try {
    await writeFile(join(home, "config.toml"), `model = "gpt-6-luna"\nmodel_provider = "local"\n[model_providers.local]\nname = "Native SDK test"\nbase_url = "http://127.0.0.1:${address.port}/v1"\nwire_api = "responses"\n[features]\nshell_snapshot = false\nplugins = false\n[analytics]\nenabled = false\n`);
    const configPath = join(home, "kaoiro.json");
    await writeFile(configPath, JSON.stringify({ agent_id: "native-fixture", persona: { id: "native-fixture", name: "Native", sprite_set: "native-fixture" },
      display_name: "Native", server_url: wire.url, model: "gpt-6-luna", sandbox: "read-only", network_access: false,
      initial_prompt: "Exercise actual command output", ...(backend === undefined ? {} : { codex_backend: backend }) }));
    vi.stubEnv("HOME", home); vi.stubEnv("CODEX_HOME", home);
    for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "CODEX_MODEL_DEFAULT",
      "KAOIRO_CODEX_OPERATOR_STEER"]) vi.stubEnv(name, undefined);
    running = runCodexCli(heldModel ? { watchdogClock: clock } : {},
      ["run", configPath]);
    await vi.waitFor(() => expect(wire.joins).toBe(1));
    wire.push("permission_sync", { version: "0", control: null, next: null });
    wire.push("persona_prompt", { prompt: "Local acceptance fixture" });
    const results = () => wire.received.filter(e => e.event === "envelope" && e.payload.type === "result");
    if (heldModel) {
      const logs = () => wire.received.filter(event =>
        event.event === "envelope" && event.payload.type === "log")
        .map(event => event.payload.payload);
      await vi.waitFor(() => expect(logs()).toContainEqual(
        expect.objectContaining({
          kind: "tool_use", input: {
            command: expect.stringContaining("watchdog-release"),
          },
        }),
      ), { timeout: 35_000 });
      expect(clock.nextDelay).toBe(1_800_000);
      clock.advance(300_001);
      expect(results()).toHaveLength(0);
      await writeFile(releasePath, "");
      await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 10_000 });
      await vi.waitFor(() => expect(clock.nextDelay).toBe(300_000));
      clock.advance(299_999);
      expect(results()).toHaveLength(0);
      clock.advance(1);
    }
    await vi.waitFor(() => expect(results()).toHaveLength(1), { timeout: 45_000 });
    if (heldModel) {
      expect(results()[0]!.payload.payload).toMatchObject({
        is_error: true, error_subtype: "watchdog_interrupted",
      });
    } else {
      expect(results()[0]!.payload).toMatchObject({
        state: "done",
        payload: { is_error: false, text: expect.stringContaining(nonce) },
      });
    }
    const observedHost = hosts.mock.contexts.at(-1) as CodexHost | undefined;
    expect(observedHost?.historyBackend).toBe(backend ?? "app-server");
    expect(observedHost?.statusExtSnapshot()?.session_capabilities).toMatchObject({ supports_context_usage: true });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.model).toBe("gpt-6-luna");
    expect(JSON.stringify(requests[1]!.input)).toContain(unicode);
    const native = resolveAppServerBinary();
    const version = execFileSync(native, ["--version"], { encoding: "utf8" }).trim();
    const pinned = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).dependencies["@openai/codex"];
    expect(version).toBe(`codex-cli ${pinned}`);
    const record = { selected_backend: backend ?? "app-server", node: process.version, native_version: version,
      native_sha256: createHash("sha256").update(await readFile(native)).digest("hex"),
      requests: requests.map(r => ({ model: r.model, reasoning: r.reasoning })), unicode_observed: true,
      result: results()[0]!.payload, factory_injections: [] };
    const outputDir = process.env.KAOIRO_CODEX_0164_EVIDENCE_DIR;
    if (outputDir && !heldModel) await writeFile(join(outputDir, `cli-native-${backend ?? "omitted"}.json`), JSON.stringify(record, null, 2) + "\n");
  } finally {
    if (heldModel) await writeFile(releasePath, "");
    for (const listener of process.listeners("SIGINT")) if (!signals.includes(listener)) listener("SIGINT");
    await running;
    hosts.mockRestore();
    vi.unstubAllEnvs();
    await wire.close(); provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);
