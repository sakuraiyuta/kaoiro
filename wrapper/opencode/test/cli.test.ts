import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { phoenixLoopback } from "../../../runner/test/fixtures/phoenix_loopback.js";
import { runOpenCodeCli } from "../src/cli.js";
import { describe, readSettings } from "../src/settings.js";
import type { Envelope } from "@kaoiro/protocol";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.unstubAllEnvs();
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "opencode-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const fixture = readFileSync(new URL("./fixtures/agent.mjs", import.meta.url));
  const executable = join(root, "agent");
  writeFileSync(executable, Buffer.concat([
    Buffer.from(`#!${process.execPath}\n`), fixture,
  ]), { mode: 0o700 });
  const settings = join(root, "wrapper.json");
  const config = join(root, "native.json");
  const checkpoint = join(root, "launch.recovery");
  writeFileSync(settings, JSON.stringify({
    executable, config,
    defaultModel: "local/first",
    models: [
      { value: "local/first", display_name: "First" },
      { value: "local/second", display_name: "Second" },
    ],
  }));
  writeFileSync(config, JSON.stringify({
    model: "local/first",
    providers: { local: {
      settings: { baseURL: "http://127.0.0.1:11434/v1" },
      models: { first: {}, second: {} },
    } },
  }));
  return { root, settings, checkpoint };
}

it("declares a bounded catalog and rejects extra verb arguments", async () => {
  const { settings } = setup();
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runOpenCodeCli(["--settings", settings, "describe"]);
    expect(stdout.mock.calls).toEqual([[describe(readSettings(settings))]]);
    await expect(runOpenCodeCli(["--settings", settings, "describe", "--extra"]))
      .rejects.toMatchObject({ name: "CliUsageError" });
    expect(stdout.mock.calls).toHaveLength(1);
  } finally {
    stdout.mockRestore();
  }
});

it("joins, hydrates and admits the real ToolHost call only on allow", async () => {
  const { root, settings, checkpoint } = setup();
  vi.stubEnv("KAOIRO_AGENT", "parent");
  vi.stubEnv("KAOIRO_TEST_SECRET", "do-not-inherit");
  const server = await phoenixLoopback(
    () => ({ hydration: { replay_required: true, replay_id: "replay" } }),
    event => event === "envelope" ? { ingress_stamp: [1, 1] } : {},
  );
  const launch = join(root, "launch.json");
  writeFileSync(launch, JSON.stringify({
    agent_id: "fixture.openc",
    display_name: "OpenCode test",
    persona: { id: "default", name: "Default", sprite_set: "default" },
    server_url: server.url,
    server_token: "test-wrapper-token",
    transition_id: "launch",
    recovery_checkpoint_path: checkpoint,
    model: "local/second",
    model_source: "config",
  }), { mode: 0o600 });
  const run = runOpenCodeCli(["--settings", settings, "run", launch]);
  const outcome = run.catch(error => error as Error);
  cleanups.push(async () => { await server.close(); await outcome; });
  await vi.waitFor(() => expect(server.joins).toBe(1));
  server.push("persona_prompt", { version: "0", prompt: "Persona marker" });
  await vi.waitFor(() => expect(server.received.some(
    frame => frame.event === "history_replay_complete",
  )).toBe(true));
  const events = () => server.received.flatMap(
    frame => frame.event === "envelope" ? [frame.payload as unknown as Envelope] : [],
  );
  expect(server.received.filter(frame => frame.event.startsWith("history_"))
    .map(frame => [frame.event, frame.payload.replay_id])).toEqual([
    ["history_reset", "replay"], ["history_replay_complete", "replay"],
  ]);
  expect(events().find(frame => frame.type === "state_change")?.ext)
    .toMatchObject({ effective: { model: "local/second", model_source: "config" } });
  expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual({
    version: 1, state: "unbound",
  });
  for (const [i, allow] of [false, true].entries()) {
    server.push("instruction", { version: "0", text: "permission" });
    await vi.waitFor(() => expect(events().filter(
      frame => frame.type === "permission_request",
    )).toHaveLength(i + 1));
    const request = events().filter(frame => frame.type === "permission_request")[i]!;
    server.push("permission_decision", {
      version: "0", request_id: request.payload.request_id, allow,
    });
    await vi.waitFor(() => expect(events().filter(
      frame => frame.type === "result",
    )).toHaveLength(i + 1));
    expect(events().filter(frame => frame.type === "inter_agent_message"))
      .toHaveLength(allow ? 1 : 0);
    expect(events().filter(frame => frame.type === "result")[i]?.payload.is_error)
      .toBe(!allow);
  }
  server.push("instruction", { version: "0", text: "cancel" });
  await vi.waitFor(() => expect(events().some(
    frame => frame.type === "log" && frame.payload.text === "cancel",
  )).toBe(true));
  server.push("interrupt", { version: "0" });
  await vi.waitFor(() => {
    expect(events().filter(frame => frame.type === "result").at(-1)?.ext)
      .toMatchObject({ interrupted: true });
  });
  expect(events().every(frame => frame.session_id === undefined)).toBe(true);
  expect(process.env.KAOIRO_AGENT).toBe("parent");
  expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toMatchObject({
    state: "live", session_id: "native-fixture-id",
  });
  server.drop();
  await expect(outcome).resolves.toMatchObject({
    message: "OpenCode server connection lost",
  });
}, 15_000);
