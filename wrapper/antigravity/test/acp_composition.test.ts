import "../../../scripts/test/fixtures/test-isolation.mjs";
import { requireBuiltRunner } from "../../../scripts/test/fixtures/built-runner.mjs";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { KAOIRO_TOOL_NAMES_LINE, runAntigravityCli } from "../src/cli.js";
import { AntigravityHost } from "../src/host.js";
import { writeFakeAgy } from "./fake_agy_executable.js";

/** The real hook entry, so agy's hook command reaches this host's gate. */
const kaoiroPath = fileURLToPath(new URL("../../../runner/dist/kaoiro.js", import.meta.url));

async function waitFor(predicate: () => boolean, diagnostic: () => unknown, timeoutMs = 15_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out after ${timeoutMs}ms: ${JSON.stringify(diagnostic())}`);
}

interface Started {
  root: string;
  sent: Envelope[];
  options: Record<string, any>;
  host: { close(): Promise<void> | void; state: string } | undefined;
  run: Promise<void>;
  results(): Record<string, any>[];
  argv(): string[][];
}

const started: Started[] = [];

afterEach(async () => {
  for (const item of started.splice(0)) {
    await item.host?.close();
    await item.run.catch(() => {});
    rmSync(item.root, { recursive: true, force: true });
  }
});

async function start(
  overrides: Partial<WrapperConfig> = {},
  variables: Record<string, string> = {},
  realHook = false,
  sync?: "early" | "late",
): Promise<Started> {
  const root = mkdtempSync(join(tmpdir(), "kaoiro-agy-acp-"));
  const record = join(root, "argv.jsonl");
  const executable = writeFakeAgy(root, { record, env: variables });
  const configPath = join(root, "wrapper.config.json");
  const config: WrapperConfig = {
    agent_id: "self.agent",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    server_url: "ws://localhost:4000/wrapper",
    antigravity_cli_path: executable,
    antigravity_probe_timeout_ms: 45_000,
    ...overrides,
  } as WrapperConfig;
  writeFileSync(configPath, JSON.stringify(config));
  const sent: Envelope[] = [];
  const item: Started = {
    root,
    sent,
    options: {},
    host: undefined,
    run: Promise.resolve(),
    results: () => sent.filter((envelope) => envelope.type === "result").map((envelope) => envelope.payload as Record<string, any>),
    argv: () => readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]),
  };
  item.run = runAntigravityCli({
    parseCliArgs: () => ({ configPath }),
    probeSshAgentIdentities: async () => "unknown",
    onHostCreated: (created) => { item.host = created as never; },
    ...(realHook
      ? { createHost: (cfg, options) => new AntigravityHost(cfg, { ...options, nodePath: process.execPath, nodeArgs: [], entryPath: kaoiroPath }) }
      : {}),
    createServerLink: (_url, _agentId, created) => {
      item.options = created as unknown as Record<string, any>;
      queueMicrotask(() => {
        if (sync === "early") item.options.permissionSync.onSync({ control: null, next: null });
        item.options.onPersonaPrompt("persona");
        item.options.onInterAgentDeliveryStatus?.({ acked_seq: 0 });
      });
      return {
        close: () => {},
        setSessionId: () => {},
        waitForPermissionSyncNegotiation: async () => sync !== undefined,
        reportPermissionLifecycle: () => {},
        acknowledgeInterAgentDelivery: () => {},
        send: (envelope: Envelope) => { sent.push(envelope); },
      } as never;
    },
  });
  started.push(item);
  await waitFor(() => item.host !== undefined && item.options.onInstruction !== undefined, () => ({}));
  return item;
}

describe("Antigravity over ACP through the production CLI", () => {
  it("advertises session capabilities with negotiated raw permission limits", async () => {
    const item = await start({
      max_sandbox: "workspace-write",
      max_approval: "local",
      max_network_access: false,
    });
    const latest = () => item.sent.filter(e => e.type === "state_change").at(-1)?.ext;
    const base = {
      supports_attachments: false, supports_user_input_dialog: true,
      supports_model_switch: true, supports_effort_switch: false,
      supports_context_usage: false, supports_permission_mode_switch: false,
      supports_permission_switch: false, supports_session_reset: false,
    };
    expect(latest()?.session_capabilities).toEqual(base);
    item.options.permissionSync.onNegotiated(true);
    expect(latest()?.session_capabilities).toEqual({
      ...base, supports_permission_switch: true,
      permission_switch_axes: {
        sandbox: { max: "workspace-write" }, approval: { max: "local" },
        network_access: { max: false },
      },
    });
    for (const key of ["supports_permission_switch", "permission_switch_axes",
      "max_sandbox", "max_approval", "max_network_access"]) {
      expect(latest()?.[key]).toBeUndefined();
    }
    item.options.permissionSync.onNegotiated(false);
    expect(latest()?.session_capabilities).toEqual(base);
  });

  it.each(["early", "late"] as const)("confirms the launch only after a turn (%s sync)", async (sync) => {
    const item = await start({ sandbox: "danger-full-access", approval: "never" }, {}, false, sync);
    expect(item.sent.at(-1)?.ext.session_capabilities).toMatchObject({
      supports_permission_switch: false,
    });
    expect(item.sent.at(-1)?.ext.effective).toBeUndefined();
    if (sync === "late") {
      expect(item.sent.every(e => e.ext?.permission_control === undefined)).toBe(true);
      item.options.permissionSync.onSync({ control: null, next: null });
    }
    expect(item.sent.at(-1)?.ext?.permission_control).toMatchObject({ revision: 0, status: "pending" });
    item.options.onInstruction("ECHO confirm");
    await waitFor(() => item.results().length === 1, () => item.sent.map(e => e.type));
    const confirmed = item.sent.find(e => e.ext?.antigravity_launch_control !== undefined);
    expect(confirmed?.ext.antigravity_launch_control).toMatchObject({
      revision: 0, status: "applied",
      requested: { sandbox: "danger-full-access", approval: "never", network_access: false },
      effective: { network_access: true },
    });
    expect(confirmed?.ext.effective).toEqual({
      model: "default", model_source: "default", network_access: true,
    });
    item.options.onSetModel("another-model");
    expect(item.sent.at(-1)?.ext.antigravity_launch_control).toEqual(confirmed?.ext.antigravity_launch_control);
    expect(item.sent.some(e => e.ext?.permission_control?.status === "applied")).toBe(false);
  });

  it("keeps the saved account default over the inherited model", async () => {
    vi.stubEnv("KAOIRO_ANTIGRAVITY_DEFAULT_MODEL", "fixture-model-low");
    try {
      const item = await start({
        resume_snapshot: { model: "default", model_source: "default" },
      });
      item.options.onInstruction("ECHO restored");
      await waitFor(() => item.results().length === 1, () => item.results());
      expect(item.results()[0]).toMatchObject({ text: "restored" });
      expect(item.sent.filter(e => e.type === "state_change").at(-1)?.ext)
        .toMatchObject({
          model: "", model_source: "default",
          effective: { model: "default", model_source: "default" },
        });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs one instruction on one agy acp process and returns its reply", async () => {
    const item = await start();
    item.options.onInstruction("ECHO hello there");
    await waitFor(() => item.results().length === 1, () => item.sent.map((e) => [e.type, e.state]));
    expect(item.results()[0]).toMatchObject({ text: "hello there" });
    expect(item.results()[0]?.is_error).not.toBe(true);
    await waitFor(() => item.host?.state === "waiting_input", () => item.host?.state);
  });

  it("from the defaults, runs a second turn on a second agy acp process (no injection)", async () => {
    const item = await start();
    item.options.onInstruction("ECHO first");
    await waitFor(() => item.results().length === 1, () => item.sent.map((e) => e.type));
    item.options.onInstruction("ECHO second");
    await waitFor(() => item.results().length === 2, () => item.sent.map((e) => e.type));
    expect(item.results().map((result) => result.text)).toEqual(["first", "second"]);
    expect(item.argv().filter((args) => args[0] === "acp")).toHaveLength(2);
    expect(item.argv().filter((args) => args[0] === "-p" && args[1] === "/hooks")).toHaveLength(2);
  });

  it("relays agy's ask to the operator: an allow runs the call, a deny fails it and the turn continues", async () => {
    const item = await start();
    const dialogs = () => item.sent.filter((e) => e.type === "permission_request");
    const answer = (allow: boolean) => {
      const request = dialogs().at(-1)!.payload as Record<string, unknown>;
      item.options.onPermissionDecision({ request_id: request.request_id, allow });
    };
    item.options.onInstruction(`TOOL read_file ${JSON.stringify({ Path: join(item.root, "a.txt") })}`);
    await waitFor(() => dialogs().length === 1, () => item.sent.map((e) => [e.type, e.payload]));
    expect(dialogs()[0]!.payload).toMatchObject({ tool_name: "read_file", input: { Path: join(item.root, "a.txt"), tool_call_id: "call-1" } });
    answer(true);
    await waitFor(() => item.results().length === 1, () => item.sent.map((e) => [e.type, e.payload]));
    item.options.onInstruction(`TOOL run_command ${JSON.stringify({ CommandLine: "make deploy" })}`);
    await waitFor(() => dialogs().length === 2, () => item.sent.map((e) => e.type));
    answer(false);
    await waitFor(() => item.results().length === 2, () => item.sent.map((e) => e.type));
    const toolResults = item.sent.filter((e) => e.type === "log" && (e.payload as { kind?: string }).kind === "tool_result");
    expect(toolResults.map((e) => (e.payload as { output?: string }).output)).toEqual(["allowed", "denied"]);
    expect(item.results().map((result) => result.is_error === true)).toEqual([false, false]);
  });

  it("allows agy's ask for a kaoiro tool without a dialog, and the call reaches the HTTP tool host", async () => {
    const item = await start();
    item.options.onInstruction("KAOIRO whoami {}");
    await waitFor(() => item.results().length === 1, () => item.sent.map((e) => [e.type, e.payload]));
    const output = item.sent
      .filter((e) => e.type === "log" && (e.payload as { kind?: string }).kind === "tool_result")
      .map((e) => JSON.stringify(e.payload))
      .join("");
    expect(output).toContain("self.agent");
    expect(item.sent.some((e) => e.type === "permission_request")).toBe(false);
    expect(item.results()[0]?.is_error).not.toBe(true);
  });

  // Only the limit that applies is stated: the configured tool deadline, else
  // the inactivity timeout. Both texts are written out in full.
  it.each([
    ["the inactivity timeout", {},
      "kaoiro cancels a turn when no activity reaches it for 1800000 ms. " +
      "Do not count on a running command's output to reset that time: it may not reach kaoiro, " +
      "and a command moved to the background can keep the turn open while it runs. " +
      "Do not start a command or a wait that can stay silent that long, such as watching a CI run, " +
      "waiting for a free slot, or a polling loop. "],
    ["a configured tool deadline", { antigravity_tool_timeout_ms: 600_000 },
      "kaoiro limits each tool call to 600000 ms, counted from the call's start until it completes. " +
      "Output does not extend the limit, and a command moved to the background can keep its call open while it runs. " +
      "When a call reaches the limit, kaoiro cancels the turn with the error `tool_timeout`. " +
      "Do not start a command or a wait that can run that long, such as watching a CI run, " +
      "waiting for a free slot, or a polling loop. "],
  ] as const)("appends kaoiro's tool names and %s to the persona prompt of a new session", async (_label, overrides, limit) => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-agy-meta-"));
    const log = join(root, "new.jsonl");
    try {
      const item = await start(overrides, { FAKE_AGY_NEW_LOG: log });
      item.options.onInstruction("ECHO hi");
      await waitFor(() => item.results().length === 1, () => item.sent.map((e) => e.type));
      const meta = JSON.parse(readFileSync(log, "utf8").trim()) as { antigravity: { systemPrompt: { append: string } } };
      expect(meta.antigravity.systemPrompt.append).toBe(
        `persona\n\n${KAOIRO_TOOL_NAMES_LINE}\n\n${limit}` +
          "Check the state once; if the work is not finished, report its identifier and who should resume it, then end your turn.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("launches agy with the cell's flags and sets its mode before the prompt", async () => {
    const item = await start({ sandbox: "read-only", approval: "untrusted" });
    item.options.onInstruction("ECHO hi");
    await waitFor(() => item.results().length === 1, () => item.sent.map((e) => e.type));
    const launch = item.argv().find((args) => args[0] === "acp")!;
    expect(launch.slice(3)).toEqual(["--sandbox"]);
    expect(launch).not.toContain("--dangerously-skip-permissions");
  });

  it("keeps the prompt open through the real Stop hook while agy reports background work", async () => {
    requireBuiltRunner();
    const item = await start({}, {}, true);
    item.options.onInstruction("HOLDSTOP");
    await waitFor(() => item.results().length === 1, () => item.sent.map((e) => e.type));
    expect(item.results()[0]).toMatchObject({ text: "held" });
  });

  it("reports the error agy gives its Stop hook as a failed turn", async () => {
    requireBuiltRunner();
    const item = await start({}, {}, true);
    item.options.onInstruction("FAILSTOP");
    await waitFor(() => item.results().length === 1, () => item.sent.map((e) => e.type));
    expect(item.results()[0]).toMatchObject({ is_error: true, error_detail: "antigravity_turn_failed: Error 503" });
  });

  it("a call agy runs without asking completes, and later input runs", async () => {
    const item = await start({}, {}, true);
    item.options.onInstruction("UNHOOKED run_command");
    await waitFor(() => item.results().length === 1, () => item.sent.map((e) => e.type));
    expect(item.results()[0]?.is_error).not.toBe(true);
    item.options.onInstruction("ECHO after");
    await waitFor(() => item.results().length === 2, () => item.sent.map((e) => e.type));
    expect(item.results()[1]).toMatchObject({ text: "after" });
    expect(item.argv().filter((args) => args[0] === "acp")).toHaveLength(2);
  });

  it("reads antigravity_api_key_file per turn, starts agy acp without GEMINI_API_KEY, gives probes a placeholder, and authenticates via _meta.apiKey", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kaoiro-agy-comp-gk-"));
    const keyFile = join(dir, "gemini.key");
    const secret = "fixture-comp-secret-1333";
    writeFileSync(keyFile, `${secret}\n`);
    chmodSync(keyFile, 0o600);
    const authLog = join(dir, "auth.jsonl");
    const subcmdLog = join(dir, "subcmd.jsonl");
    try {
      const item = await start(
        { antigravity_api_key_file: keyFile },
        { FAKE_AGY_AUTH_LOG: authLog, FAKE_AGY_SUBCMD_LOG: subcmdLog },
      );
      item.options.onInstruction("ECHO hello");
      await waitFor(() => item.results().length === 1, () => item.sent.map((e) => e.type));
      expect(item.results()[0]).toMatchObject({ text: "hello" });

      const authEntries = readFileSync(authLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(authEntries).toEqual([
        { methodId: "gemini-api-key", _meta: { apiKey: secret } },
      ]);

      const subcmds = readFileSync(subcmdLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; hasGeminiKey: boolean; geminiKey: string | null });
      const modelsCalls = subcmds.filter((entry) => entry.args.includes("models"));
      const hooksCalls = subcmds.filter((entry) => entry.args.includes("/hooks"));
      const acpCalls = subcmds.filter((entry) => entry.args[0] === "acp");
      expect(modelsCalls.length).toBeGreaterThanOrEqual(1);
      expect(hooksCalls).toHaveLength(1);
      expect(acpCalls).toHaveLength(1);
      for (const probe of [...modelsCalls, ...hooksCalls]) {
        expect(probe.args.slice(0, 2)).toEqual(["--settings", '{"modelProvider":"gemini"}']);
        expect(probe.geminiKey).toBe("kaoiro-probe-dummy");
      }
      expect(acpCalls[0]!.hasGeminiKey).toBe(false);
      expect(JSON.stringify(item.sent)).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
