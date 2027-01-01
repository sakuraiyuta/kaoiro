import "../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  RunnerSessions,
  SessionMeta,
  SessionResetResult,
  SpawnResult,
  WrapperConfig,
} from "@kaoiro/protocol";
import {
  MAX_RESTARTS,
  RESTART_WINDOW_MS,
  Supervisor,
  isCwdAllowed,
  parseSpawn,
  readAgentId,
  resolveWrapperConfig,
} from "../src/supervisor.js";
import type { ManagedChild, SupervisorOptions } from "../src/supervisor.js";
import type { AgyExecutableResolution } from "@kaoiro/antigravity";
import { resolveAgyExecutable } from "@kaoiro/antigravity";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

const spawnMsg = {
  version: "0",
  agent_id: "lab-pc-1.claude-a",
  persona: { id: "mio", name: "澪", sprite_set: "mio" }, display_name: "澪",
  cwd: "/home/user/git/kaoiro",
  server_url: "ws://localhost:4000/wrapper",
  token: "tok",
};

const allowlist = ["/home/user/git/kaoiro"];

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A fake child whose exit can be driven and whose kills are counted. */
class FakeChild implements ManagedChild {
  pid?: number;
  readonly #listeners: Array<() => void> = [];
  kills = 0;
  readonly signals: NodeJS.Signals[] = [];
  onKill: ((signal: NodeJS.Signals | undefined) => boolean) | undefined;
  on(_event: "exit", listener: () => void): void {
    this.#listeners.push(listener);
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.kills += 1;
    if (signal !== undefined) this.signals.push(signal);
    return this.onKill?.(signal) ?? true;
  }
  exit(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}

function harness(
  opts: {
    codex?: Pick<SupervisorOptions, "codexAuthMode" | "codexChatgptPlan" | "codexInternalSubagents">;
    cwdAllowlist?: string[];
    sessions?: SessionMeta[] | Promise<SessionMeta[]>;
    exists?: boolean | Promise<boolean>;
    useDefaultSessionQueries?: boolean;
    externalCatalog?: SupervisorOptions["externalCatalog"];
    wrapperServerUrl?: string;
    now?: () => number;
    resetTerminationGraceMs?: number;
    launchThrowsOnCall?: number;
    getClaudeEngineCatalog?: () =>
      | WrapperConfig["claude_engine_catalog"]
      | null
      | undefined;
    getMuseCatalog?: SupervisorOptions["getMuseCatalog"];
    getCodexEngineCatalog?: SupervisorOptions["getCodexEngineCatalog"];
    contextWorkBudgetPercent?: number;
    antigravityAuth?: SupervisorOptions["antigravityAuth"];
    antigravityApiKeyFile?: SupervisorOptions["antigravityApiKeyFile"];
    antigravityExecutable?: AgyExecutableResolution;
    antigravityProbeTimeoutMs?: number;
    codexHomeProblem?: () => string | null;
    antigravityMax?: {
      max_sandbox?: "read-only" | "workspace-write" | "danger-full-access";
      max_approval?: "untrusted" | "on-request" | "local" | "never";
      max_network_access?: boolean;
    };
  } = {},
) {
  const children: FakeChild[] = [];
  const results: SpawnResult[] = [];
  const resetResults: SessionResetResult[] = [];
  const configs: WrapperConfig[] = [];
  const resumes: Array<string | undefined> = [];
  const prompts: Array<string | undefined> = [];
  const sessionsSent: RunnerSessions[] = [];
  const stopIntents: string[] = [];
  let launchCall = 0;
  const sup = new Supervisor({
    hostId: "lab-pc-1",
    ...opts.codex,
    ...(opts.externalCatalog && { externalCatalog: opts.externalCatalog }),
    cwdAllowlist: opts.cwdAllowlist ?? allowlist,
    wrapperServerUrl: opts.wrapperServerUrl ?? "ws://localhost:4000/wrapper",
    launch: (_agentId, config, _cwd, resumeSessionId, initialPrompt) => {
      launchCall += 1;
      if (opts.launchThrowsOnCall === launchCall) {
        throw new Error(`launch failed on call ${launchCall}`);
      }
      configs.push(config);
      resumes.push(resumeSessionId);
      prompts.push(initialPrompt);
      const child = new FakeChild();
      children.push(child);
      return child;
    },
    sendResult: (r) => results.push(r),
    sendSessions: (s) => sessionsSent.push(s),
    sendResetResult: (r) => resetResults.push(r),
    sendStopAgent: (agentId) => stopIntents.push(agentId),
    ...(opts.useDefaultSessionQueries
      ? {}
      : {
          listSessions: () => opts.sessions ?? [],
          sessionExists: () => opts.exists ?? false,
        }),
    ...(opts.getCodexEngineCatalog === undefined
      ? {}
      : { getCodexEngineCatalog: opts.getCodexEngineCatalog }),
    ...(opts.getClaudeEngineCatalog === undefined
      ? {}
      : { getClaudeEngineCatalog: opts.getClaudeEngineCatalog }),
    ...(opts.getMuseCatalog === undefined ? {} :
      { getMuseCatalog: opts.getMuseCatalog }),
    ...(opts.contextWorkBudgetPercent === undefined
      ? {}
      : { contextWorkBudgetPercent: opts.contextWorkBudgetPercent }),
    antigravityAuth: "antigravityAuth" in opts ? opts.antigravityAuth : "google-cloud-sign-in",
    ...(opts.antigravityApiKeyFile === undefined
      ? {}
      : { antigravityApiKeyFile: opts.antigravityApiKeyFile }),
    ...(opts.antigravityExecutable === undefined
      ? {}
      : { antigravityExecutable: opts.antigravityExecutable }),
    ...(opts.antigravityProbeTimeoutMs === undefined
      ? {}
      : { antigravityProbeTimeoutMs: opts.antigravityProbeTimeoutMs }),
    ...(opts.antigravityMax === undefined
      ? {}
      : { antigravityMax: opts.antigravityMax }),
    ...(opts.codexHomeProblem === undefined
      ? {}
      : { codexHomeProblem: opts.codexHomeProblem }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
    ...(opts.resetTerminationGraceMs === undefined
      ? {}
      : { resetTerminationGraceMs: opts.resetTerminationGraceMs }),
  });
  return {
    sup,
    children,
    results,
    resetResults,
    configs,
    resumes,
    prompts,
    sessionsSent,
    stopIntents,
    last: () => children[children.length - 1]!,
  };
}

describe("Muse launch permission validation", () => {
  it.each([
    { permission_mode: "default" }, { sandbox: "read-only" },
    { approval: "never" }, { network_access: false },
  ])("rejects before session discovery and launch: %o", (extra) => {
    const sessionExists = vi.fn(() => true);
    const launch = vi.fn(() => new FakeChild());
    const results: SpawnResult[] = [];
    const sup = new Supervisor({ hostId: "lab-pc-1", cwdAllowlist: allowlist,
      wrapperServerUrl: "ws://localhost:4000/wrapper", launch, sessionExists,
      sendResult: (result) => results.push(result), sendSessions() {},
      sendResetResult() {}, sendStopAgent() {}, listSessions: () => [] });
    sup.handleSpawn({ ...spawnMsg, engine: "muse", resume_session_id: "existing",
      request_id: "request-1", ...extra });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ ok: false, request_id: "request-1" });
    expect(sessionExists).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([{ effort: "low" }, {}])("allows discovery and launch: %o", (extra) => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({ ...spawnMsg, engine: "muse", resume_session_id: "existing", ...extra });
    expect(h.results[0]).toMatchObject({ ok: true });
    expect(h.resumes).toEqual(["existing"]);
    h.sup.stopAll();
  });
});

describe("Muse snapshot permission axes", () => {
  const snapshot = { permission_mode: "plan", sandbox: "read-only",
    approval: "never", network_access: false };
  const expectSnapshotOnly = (cfg: WrapperConfig) => {
    expect(cfg.resume_snapshot).toEqual(snapshot);
    for (const key of ["permission_mode", "sandbox", "approval", "network_access"]) {
      expect(cfg).not.toHaveProperty(key);
    }
  };
  it.each([false, true])("restores without applying permission axes: %s", (fresh) => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({ ...spawnMsg, engine: "muse", resume_snapshot: snapshot,
      ...(fresh ? { apply_resume_snapshot: true } : { resume_session_id: "existing" }) });
    expect(h.results[0]).toMatchObject({ ok: true });
    expectSnapshotOnly(h.configs[0]!);
    h.sup.stopAll();
  });
  it.each(["switch", "reset"])("keeps permission axes inside snapshot on %s", (operation) => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({ ...spawnMsg, engine: "muse" });
    if (operation === "switch") {
      h.sup.handleSwitchSession({ agent_id: spawnMsg.agent_id,
        resume_session_id: "existing", resume_snapshot: snapshot });
    } else {
      h.sup.handleResetSession({ agent_id: spawnMsg.agent_id, mode: "new",
        request_id: "reset-1", resume_snapshot: snapshot });
    }
    h.children[0]!.exit();
    expect(h.configs).toHaveLength(2);
    expectSnapshotOnly(h.configs[1]!);
    h.sup.stopAll();
  });
});

describe("Antigravity launch authorization", () => {
  const message = { ...spawnMsg, engine: "antigravity" };
  const executable = { ok: true, path: process.execPath } as const;

  it.each([{}, { apply_resume_snapshot: true }, { resume_session_id: "resume" }])(
    "refuses a usable binary before starting or restoring %o", (extra) => {
      const h = harness({ exists: true, antigravityExecutable: executable,
        antigravityAuth: undefined, codexHomeProblem: () => null });
      h.sup.handleSpawn({ ...message, ...extra });
      expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "engine_auth_unsupported" });
      expect(h.children).toHaveLength(0);
      for (const engine of ["claude-code", "codex"]) {
        h.sup.handleSpawn({ ...spawnMsg, engine, agent_id: `lab-pc-1.${engine}` });
        expect(h.results.at(-1)).toMatchObject({ ok: true });
      }
    });

  it("retains the child and reports the reason on restart, switch and reset", () => {
    const root = mkdtempSync(join(tmpdir(), "runner-adc-"));
    const credentials = join(root, "adc.json");
    const fileMarker = "fixture-adc-file-contents";
    const keyMarker = "fixture-api-key-value";
    const stderr = vi.spyOn(process.stderr, "write");
    try {
      writeFileSync(credentials, JSON.stringify({ marker: fileMarker }));
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", credentials);
      vi.stubEnv("AGY_ADC_AUTH", "true");
      const h = harness({ exists: true, antigravityExecutable: executable,
        antigravityAuth: "google-cloud-adc" });
      h.sup.handleSpawn(message);
      expect(h.children).toHaveLength(1);
      vi.stubEnv("GEMINI_API_KEY", keyMarker);
      h.sup.handleRestart({ agent_id: message.agent_id, request_id: "restart" });
      h.sup.handleSwitchSession({ agent_id: message.agent_id,
        request_id: "switch", resume_session_id: "next" });
      h.sup.handleResetSession({ agent_id: message.agent_id,
        request_id: "reset", mode: "new" });
      for (const id of ["restart", "switch"]) {
        expect(h.results).toContainEqual(expect.objectContaining({
          request_id: id, reason: "engine_auth_unsupported", ok: false }));
      }
      expect(h.resetResults.at(-1)).toMatchObject({
        request_id: "reset", reason: "engine_auth_unsupported", ok: false });
      expect(h.last().kills).toBe(0);
      expect(stderr.mock.calls.flat().join("")).toContain("unset GEMINI_API_KEY");
      for (const output of [stderr.mock.calls, h.results, h.resetResults]) {
        const text = JSON.stringify(output);
        expect(text).not.toContain(fileMarker);
        expect(text).not.toContain(keyMarker);
      }

      // The same captures expose the marker when it is a public identifier.
      const controlId = `lab-pc-1.${fileMarker}`;
      h.sup.handleSpawn({ ...message, agent_id: controlId });
      h.sup.handleResetSession({ agent_id: message.agent_id,
        request_id: fileMarker, mode: "new" });
      expect(stderr.mock.calls.flat().join("")).toContain(controlId);
      expect(h.results.at(-1)?.agent_id).toBe(controlId);
      expect(h.resetResults.at(-1)?.request_id).toBe(fileMarker);
    } finally {
      stderr.mockRestore();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses spawn, restart, switch, and reset when gemini-api-key file becomes invalid without stopping the existing wrapper or leaking contents", () => {
    const root = mkdtempSync(join(tmpdir(), "runner-gk-refusal-"));
    const keyFile = join(root, "api.key");
    const secretMarker = "fixture-secret-key-line-1";
    const stderr = vi.spyOn(process.stderr, "write");
    try {
      writeFileSync(keyFile, `${secretMarker}\n`);
      chmodSync(keyFile, 0o600);
      vi.stubEnv("HOME", root);
      vi.stubEnv("AGY_ADC_AUTH", "");
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
      vi.stubEnv("GEMINI_API_KEY", "");
      const h = harness({
        exists: true,
        antigravityExecutable: executable,
        antigravityAuth: "gemini-api-key",
        antigravityApiKeyFile: keyFile,
      });

      h.sup.handleSpawn(message);
      expect(h.children).toHaveLength(1);
      expect(h.configs[0]).toMatchObject({ antigravity_api_key_file: keyFile });

      // Corrupt content to multiline (passes lstat metadata, caught by readAntigravityApiKey).
      writeFileSync(keyFile, `${secretMarker}\nextra-line\n`);
      h.sup.handleRestart({ agent_id: message.agent_id, request_id: "restart-bad-content" });
      h.sup.handleSwitchSession({
        agent_id: message.agent_id,
        request_id: "switch-bad-content",
        resume_session_id: "next",
      });
      h.sup.handleResetSession({ agent_id: message.agent_id, request_id: "reset-bad-content", mode: "new" });
      h.sup.handleSpawn({ ...message, agent_id: "lab-pc-1.antigravity-b" });

      // Break permissions and delete file as well.
      chmodSync(keyFile, 0o644);
      h.sup.handleRestart({ agent_id: message.agent_id, request_id: "restart-bad-perm" });
      rmSync(keyFile);
      h.sup.handleRestart({ agent_id: message.agent_id, request_id: "restart-missing" });

      for (const id of ["restart-bad-content", "switch-bad-content", "restart-bad-perm", "restart-missing"]) {
        expect(h.results).toContainEqual(expect.objectContaining({
          request_id: id,
          ok: false,
          reason: "engine_auth_unsupported",
        }));
      }
      expect(h.resetResults.at(-1)).toMatchObject({
        request_id: "reset-bad-content",
        ok: false,
        reason: "engine_auth_unsupported",
      });
      expect(h.children).toHaveLength(1);
      expect(h.last().kills).toBe(0);
      for (const output of [stderr.mock.calls, h.results, h.resetResults]) {
        expect(JSON.stringify(output)).not.toContain(secretMarker);
      }
    } finally {
      stderr.mockRestore();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("spawn-only external child recovery", () => {
  const message = { ...spawnMsg, engine: "sample", initial_prompt: "first" };
  function externalHarness() {
    return harness({
      contextWorkBudgetPercent: 50,
      externalCatalog: id => id === "sample" ? {
        id, models: [], operations: { version: 1, spawn: true },
      } : undefined,
      get exists(): boolean { throw new Error("unexpected session lookup"); },
    });
  }

  it("rejects session operations before touching the child or the store", () => {
    const h = externalHarness();
    h.sup.handleSpawn(message);
    expect(Object.keys(h.configs[0]!).sort()).toEqual([
      "agent_id", "display_name", "persona", "server_token", "server_url",
    ]);
    h.sup.handleSwitchSession({ ...message, resume_session_id: "next",
      request_id: "switch" });
    expect(h.results.at(-1)).toMatchObject({
      request_id: "switch", ok: false, reason: "error",
    });
    h.sup.handleResetSession({ ...message, mode: "new", request_id: "reset" });
    expect(h.resetResults.at(-1)).toMatchObject({
      request_id: "reset", ok: false, reason: "unsupported_session_reset",
    });
    expect(h.last().kills).toBe(0);
    expect(h.children).toHaveLength(1);
  });

  it.each([
    { state: "live", session_id: "existing" },
    { state: "unbound", candidate_id: "existing" },
    { state: "blocked", reason: "session_unusable" },
  ])("retains the child on restart and checks the final checkpoint %j", record => {
    const h = externalHarness();
    h.sup.handleSpawn(message);
    const child = h.last();
    const final = { ok: true, record: { version: 1, ...record } };
    Object.assign(child, { readRecovery: () => final });
    h.sup.handleRestart({ ...message, request_id: "held" });
    expect(child.kills).toBe(0);
    expect(h.results.at(-1)).toMatchObject({ request_id: "held", ok: false });
    Object.assign(child, {
      readRecovery: () => ({ ok: true, record: { version: 1, state: "unbound" } }),
      recovery: final,
    });
    h.sup.handleRestart({ ...message, request_id: "changed" });
    expect(child.kills).toBe(1);
    child.exit();
    expect(h.children).toHaveLength(1);
    expect(h.results.at(-1)).toMatchObject({ request_id: "changed", ok: false });
  });

  it("restarts an unbound child without repeating its prompt; exit 79 stops it", () => {
    const h = externalHarness();
    h.sup.handleSpawn(message);
    const recovery = { ok: true, record: { version: 1, state: "unbound" } };
    Object.assign(h.last(), { readRecovery: () => recovery, recovery });
    h.sup.handleRestart({ ...message, request_id: "fresh" });
    expect(h.last().kills).toBe(1);
    h.last().exit();
    expect(h.prompts).toEqual(["first", undefined]);
    expect(h.resumes).toEqual([undefined, undefined]);
    Object.assign(h.last(), { recovery, exitCode: 79 });
    h.last().exit();
    expect(h.children).toHaveLength(2);
  });

  it("relaunches a plain unbound external child after unexpected exit", () => {
    const h = externalHarness();
    h.sup.handleSpawn(message);
    const child = h.last();
    Object.assign(child, {
      recovery: { ok: true, record: { version: 1, state: "unbound" } },
    });
    child.exit();

    expect(h.children).toHaveLength(2);
    expect(h.configs.map(config => config.agent_id))
      .toEqual([message.agent_id, message.agent_id]);
    expect(h.resumes).toEqual([undefined, undefined]);
    expect(h.prompts).toEqual(["first", undefined]);
  });

  it.each([
    { state: "live", session_id: "existing" },
    { state: "unbound", candidate_id: "existing" },
  ])("does not relaunch an external child after unexpected exit with %j",
    record => {
      const h = externalHarness();
      h.sup.handleSpawn(message);
      const child = h.last();
      Object.assign(child, {
        recovery: { ok: true, record: { version: 1, ...record } },
      });
      child.exit();

      expect(h.children).toEqual([child]);
      expect(h.resumes).toEqual([undefined]);
      expect(h.prompts).toEqual(["first"]);
    },
  );

  it("correlates invalid external restore replies and accepts the next fresh spawn", () => {
    const h = externalHarness();
    const invalid = [
      { resume_session_id: "existing" }, { resume_snapshot: {} },
      { apply_resume_snapshot: "true" },
      { apply_resume_snapshot: true, resume_snapshot: { model: 1 } },
      { apply_resume_snapshot: true, resume_snapshot: { approval: "never" } },
      { apply_resume_snapshot: true, resume_snapshot: { model: "removed" } },
    ];
    for (const [i, fields] of invalid.entries()) {
      const request_id = String(i);
      h.sup.handleSpawn({ ...message, request_id, ...fields });
      expect(h.results.at(-1)).toMatchObject({ request_id, ok: false, reason: "error" });
    }
    expect(h.children).toHaveLength(0);
    h.sup.handleSpawn({ ...message, request_id: "valid", apply_resume_snapshot: true });
    expect(h.children).toHaveLength(1);
    expect(h.results.at(-1)).toMatchObject({ request_id: "valid", ok: true });
  });

  it("refuses a spawn without display_name, bundled or external, and starts nothing", () => {
    for (const [h, payload] of [
      [harness(), spawnMsg],
      [externalHarness(), message],
    ] as const) {
      const { display_name: _omit, ...rest } = payload;
      void _omit;
      h.sup.handleSpawn({ ...rest, request_id: "no-name" });
      expect(h.children).toHaveLength(0);
      expect(h.results.at(-1)).toMatchObject({
        request_id: "no-name", ok: false, reason: "error",
      });
    }
  });

  it("gives an external wrapper the spawn's display_name, not persona.name", () => {
    const h = externalHarness();
    h.sup.handleSpawn({ ...message, display_name: "Fixture" });
    expect(h.configs[0]!.display_name).toBe("Fixture");
  });
});

describe("readAgentId", () => {
  it("有効な agent_id を返す", () => {
    expect(readAgentId(spawnMsg)).toBe("lab-pc-1.claude-a");
  });
  it("path 区切りを含む agent_id は弾く(temp ファイル名の安全性)", () => {
    expect(readAgentId({ agent_id: "../evil" })).toBeNull();
  });
  it("agent_id 欠落は null", () => {
    expect(readAgentId({})).toBeNull();
  });
});

describe("parseSpawn / resolveWrapperConfig", () => {
  it.each(["claude-code", "codex", "antigravity", "grok", "muse"])(
    "relays only the supplied launch sources for %s",
    engine => {
      const resolve = (picks: { model?: string; effort?: string }) =>
        resolveWrapperConfig(spawnMsg.agent_id,
          parseSpawn({ ...spawnMsg, engine, ...picks })!, "ws://fixture");
      expect(resolve({ model: "named", effort: "low" })).toMatchObject({
        model: "named", model_source: "launch",
        effort: "low", effort_source: "launch",
      });
      expect(resolve({ model: "named", effort: "" }))
        .not.toHaveProperty("effort_source");
      expect(resolve({ effort: "low" })).not.toHaveProperty("model_source");
    },
  );

  it("有効な spawn を解釈する", () => {
    expect(parseSpawn(spawnMsg)).toEqual({
      persona: spawnMsg.persona,
      displayName: spawnMsg.display_name,
      cwd: spawnMsg.cwd,
      engine: "claude-code",
      serverUrl: spawnMsg.server_url,
      token: "tok",
    });
  });
  it("persona 欠落は null", () => {
    const { persona: _omit, ...rest } = spawnMsg;
    void _omit;
    expect(parseSpawn(rest)).toBeNull();
  });

  it("accepts the engines of the engine table and rejects any other name", () => {
    for (const engine of ["claude-code", "codex", "antigravity", "grok", "muse"]) {
      expect(parseSpawn({ ...spawnMsg, engine })?.engine).toBe(engine);
    }
    for (const engine of ["gemini", "", "constructor", 7]) {
      expect(parseSpawn({ ...spawnMsg, engine })).toBeNull();
    }
  });
  it("wrapper config に server_token を載せ allowed_tools は載せない", () => {
    const parsed = parseSpawn(spawnMsg)!;
    const config = resolveWrapperConfig(
      "lab-pc-1.claude-a",
      parsed,
      "ws://localhost:4000/wrapper",
    );
    expect(config).toEqual({
      agent_id: "lab-pc-1.claude-a",
      persona: spawnMsg.persona,
      display_name: spawnMsg.display_name,
      server_url: spawnMsg.server_url,
      server_token: "tok",
    });
    expect("allowed_tools" in config).toBe(false);
  });

  const resume_snapshot = { permission_mode: "plan" };
  it.each([
    ["a new agent", { model: "m" }, { model: "m" }],
    ["a new agent with a snapshot", { resume_snapshot }, { resume_snapshot }],
    ["a resume", { resume_snapshot, resume_session_id: "s" }, resume_snapshot],
  ])("ignores allowed_tools in the spawn request of %s", (_name, request, reaches) => {
    const launched = (spawn: object) => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({ ...spawnMsg, ...spawn });
      return h.configs;
    };
    const allowed_tools = ["Bash"];
    const asked = { ...request, allowed_tools,
      ...("resume_snapshot" in request && {
        resume_snapshot: { ...resume_snapshot, allowed_tools } }) };
    expect(launched(request)).toMatchObject([reaches]);
    expect(launched(asked)).toEqual(launched(request));
  });

  it("context_work_budget_percent を runner から wrapper config へ透過する", () => {
    const parsed = parseSpawn(spawnMsg)!;
    expect(
      resolveWrapperConfig(
        "lab-pc-1.claude-a",
        parsed,
        "ws://localhost:4000/wrapper",
        undefined,
        undefined,
        undefined,
        undefined,
        60,
      ),
    ).toMatchObject({ context_work_budget_percent: 60 });
  });

  // issue #209 MF-1: display_name was dropped between server and wrapper —
  // SpawnMessage/ParsedSpawn/parseSpawn/resolveWrapperConfig now carry it
  // through. The server sends it on every spawn and restore.
  describe("display_name (issue #209 MF-1)", () => {
    it("spawn の display_name を parseSpawn / resolveWrapperConfig で貫通する", () => {
      const parsed = parseSpawn({
        ...spawnMsg,
        display_name: "澪(改名後)",
      })!;
      expect(parsed.displayName).toBe("澪(改名後)");
      const config = resolveWrapperConfig(
        "lab-pc-1.claude-a",
        parsed,
        "ws://localhost:4000/wrapper",
      );
      // 意図的に canonical persona.name ("澪") と異なる値にした食い違い
      // fixture (issue #209 D27方針) — display_name を persona.name に
      // つぶす conflation バグを検出できる。
      expect(config.display_name).toBe("澪(改名後)");
      expect(config.persona.name).toBe("澪");
    });

    it("rejects a spawn without display_name instead of using persona.name", () => {
      const { display_name: _omit, ...rest } = spawnMsg;
      void _omit;
      expect(parseSpawn(spawnMsg)).not.toBeNull();
      expect(parseSpawn(rest)).toBeNull();
    });

    it("display_name が非 string なら parseSpawn 全体を fail-loud reject する", () => {
      expect(parseSpawn({ ...spawnMsg, display_name: 42 })).toBeNull();
      expect(parseSpawn({ ...spawnMsg, display_name: null })).toBeNull();
    });
  });
  it("Codex auth contextをwrapper configへ載せる", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "codex" })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.codex-a",
      parsed,
      "ws://localhost:4000/wrapper",
      "chatgpt",
      "plus",
    );
    expect(config).toMatchObject({
      codex_auth_mode: "chatgpt",
      codex_chatgpt_plan: "plus",
    });
  });
  // issue #292: codex.extra_models relayed to the wrapper as
  // codex_extra_models (last positional arg -- appended, not grouped with
  // the other codex-only params above, so this function's many existing
  // positional call sites do not shift).
  it("relays codex.extra_models to the wrapper config as codex_extra_models (issue #292)", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "codex" })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.codex-a",
      parsed,
      "ws://localhost:4000/wrapper",
      "chatgpt",
      "plus",
      undefined,
      null,
      undefined,
      [{ value: "gpt-6-astra", display_name: "GPT-6-Astra" }],
    );
    expect(config.codex_extra_models).toEqual([
      { value: "gpt-6-astra", display_name: "GPT-6-Astra" },
    ]);
  });
  it("omits codex_extra_models when codex.extra_models is absent / empty", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "codex" })!;
    expect(
      resolveWrapperConfig(
        "lab-pc-1.codex-a",
        parsed,
        "ws://localhost:4000/wrapper",
      ).codex_extra_models,
    ).toBeUndefined();
    expect(
      resolveWrapperConfig(
        "lab-pc-1.codex-a",
        parsed,
        "ws://localhost:4000/wrapper",
        undefined,
        undefined,
        undefined,
        null,
        undefined,
        [],
      ).codex_extra_models,
    ).toBeUndefined();
  });
  it("does not set codex_extra_models for a non-codex engine", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "claude-code" })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.claude-a",
      parsed,
      "ws://localhost:4000/wrapper",
      undefined,
      undefined,
      undefined,
      null,
      undefined,
      [{ value: "gpt-6-astra", display_name: "GPT-6-Astra" }],
    );
    expect(config.codex_extra_models).toBeUndefined();
  });
  // issue #292 (phase-34 Stage B6): antigravity.extra_models relayed to
  // the wrapper as antigravity_extra_models (same appended-last positional
  // arg rationale as codexExtraModels above).
  it("relays antigravity.extra_models to the wrapper config as antigravity_extra_models (issue #292)", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "antigravity" })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.antigravity-a",
      parsed,
      "ws://localhost:4000/wrapper",
      undefined,
      undefined,
      undefined,
      null,
      undefined,
      undefined,
      [{ value: "gemini-4-nova", display_name: "Gemini 4 Nova" }],
    );
    expect(config.antigravity_extra_models).toEqual([
      { value: "gemini-4-nova", display_name: "Gemini 4 Nova" },
    ]);
  });
  it("omits antigravity_extra_models when antigravity.extra_models is absent / empty", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "antigravity" })!;
    expect(
      resolveWrapperConfig(
        "lab-pc-1.antigravity-a",
        parsed,
        "ws://localhost:4000/wrapper",
      ).antigravity_extra_models,
    ).toBeUndefined();
    expect(
      resolveWrapperConfig(
        "lab-pc-1.antigravity-a",
        parsed,
        "ws://localhost:4000/wrapper",
        undefined,
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        [],
      ).antigravity_extra_models,
    ).toBeUndefined();
  });
  it("does not set antigravity_extra_models for a non-antigravity engine", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "claude-code" })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.claude-a",
      parsed,
      "ws://localhost:4000/wrapper",
      undefined,
      undefined,
      undefined,
      null,
      undefined,
      undefined,
      [{ value: "gemini-4-nova", display_name: "Gemini 4 Nova" }],
    );
    expect(config.antigravity_extra_models).toBeUndefined();
  });
  // ADR-0057 F4c Stage B0 (issue #359): the runner relays the resolved
  // permission-switch ceiling as WrapperConfig.max_*.
  // issue #359: resolveWrapperConfig relays the ALREADY-RESOLVED ceiling
  // verbatim; the resolution + default derivation live in
  // resolveAntigravityCeiling (see permission_ceiling.test.ts) and run once at
  // the initial launch, so this function never recomputes from launch values.
  it("relays the resolved antigravity ceiling verbatim as max_*", () => {
    const parsed = parseSpawn({
      ...spawnMsg,
      engine: "antigravity",
      sandbox: "workspace-write",
      approval: "on-request",
      network_access: false,
    })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.antigravity-a",
      parsed,
      "ws://localhost:4000/wrapper",
      undefined,
      undefined,
      undefined,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { max_sandbox: "danger-full-access", max_approval: "never", max_network_access: true },
    );
    expect(config.max_sandbox).toBe("danger-full-access");
    expect(config.max_approval).toBe("never");
    expect(config.max_network_access).toBe(true);
  });
  it("omits max_* for an antigravity spawn when no ceiling is supplied", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "antigravity" })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.antigravity-a",
      parsed,
      "ws://localhost:4000/wrapper",
    );
    expect(config.max_sandbox).toBeUndefined();
    expect(config.max_approval).toBeUndefined();
    expect(config.max_network_access).toBeUndefined();
  });
  it("does not set max_* for a non-antigravity engine", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "codex" })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.codex-a",
      parsed,
      "ws://localhost:4000/wrapper",
    );
    expect(config.max_sandbox).toBeUndefined();
    expect(config.max_approval).toBeUndefined();
    expect(config.max_network_access).toBeUndefined();
  });
  it("relays the runner-resolved Antigravity executable and probe timeout", () => {
    const parsed = parseSpawn({ ...spawnMsg, engine: "antigravity" })!;
    expect(resolveWrapperConfig(
      "lab-pc-1.antigravity-a", parsed, "ws://localhost:4000/wrapper",
      undefined, undefined, undefined, null, undefined, undefined, undefined,
      "/opt/agy tools/agy", 45_000,
    )).toMatchObject({
      antigravity_cli_path: "/opt/agy tools/agy",
      antigravity_probe_timeout_ms: 45_000,
    });
  });
  it("does not accept an executable path from a server spawn payload", () => {
    const parsed = parseSpawn({
      ...spawnMsg,
      engine: "antigravity",
      antigravity_cli_path: "/server-controlled/agy",
    })!;
    expect(resolveWrapperConfig(
      "lab-pc-1.antigravity-a", parsed, "ws://localhost:4000/wrapper",
      undefined, undefined, undefined, null, undefined, undefined, undefined,
      "/runner-local/agy", 30_000,
    )).toMatchObject({ antigravity_cli_path: "/runner-local/agy" });
  });
  describe("Antigravity usage read relay (issue #1340)", () => {
    const resolve = (engine: string, usageRead: boolean | undefined, extra: Record<string, unknown> = {}) =>
      resolveWrapperConfig(
        "lab-pc-1.antigravity-a", parseSpawn({ ...spawnMsg, engine, ...extra })!, "ws://localhost:4000/wrapper",
        undefined, undefined, undefined, null, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, usageRead,
      );
    it("relays the runner's request to an Antigravity launch", () => {
      expect(resolve("antigravity", true)).toMatchObject({ antigravity_usage_read: true });
    });
    it.each([false, undefined])("sets nothing when the runner did not ask (%s)", (usageRead) => {
      expect(resolve("antigravity", usageRead)).not.toHaveProperty("antigravity_usage_read");
    });
    it.each(["claude-code", "codex", "grok", "muse"])("sets nothing for a %s launch", (engine) => {
      expect(resolve(engine, true)).not.toHaveProperty("antigravity_usage_read");
    });
    it("does not accept the field from a server spawn payload", () => {
      expect(resolve("antigravity", undefined, { antigravity_usage_read: true }))
        .not.toHaveProperty("antigravity_usage_read");
      expect(resolve("antigravity", false, { antigravity_usage_read: true }))
        .not.toHaveProperty("antigravity_usage_read");
    });
  });
  describe("Antigravity Gemini API key file relay (issue #1333)", () => {
    const resolve = (
      engine: string,
      apiKeyFile: string | undefined,
      extra: Record<string, unknown> = {},
    ) =>
      resolveWrapperConfig(
        "lab-pc-1.antigravity-a",
        parseSpawn({ ...spawnMsg, engine, ...extra })!,
        "ws://localhost:4000/wrapper",
        undefined,
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        null,
        apiKeyFile,
      );
    it("relays the runner's api_key_file path only for Antigravity launches", () => {
      expect(resolve("antigravity", "/state/home/api.key")).toMatchObject({
        antigravity_api_key_file: "/state/home/api.key",
      });
      for (const engine of ["claude-code", "codex", "grok", "muse"]) {
        expect(resolve(engine, "/state/home/api.key")).not.toHaveProperty(
          "antigravity_api_key_file",
        );
      }
    });
    it("does not accept antigravity_api_key_file from a server spawn payload", () => {
      expect(
        resolve("antigravity", undefined, {
          antigravity_api_key_file: "/attacker/key",
        }),
      ).not.toHaveProperty("antigravity_api_key_file");
    });
  });
  it("server_url 省略を許す(案A: runner が補完)", () => {
    const { server_url: _omit, ...rest } = spawnMsg;
    void _omit;
    const parsed = parseSpawn(rest)!;
    expect(parsed.serverUrl).toBeUndefined();
  });
  it("server_url 省略時は fallback を wrapper config に載せる", () => {
    const { server_url: _omit, ...rest } = spawnMsg;
    void _omit;
    const parsed = parseSpawn(rest)!;
    const config = resolveWrapperConfig(
      "lab-pc-1.claude-a",
      parsed,
      "ws://localhost:4000/wrapper",
    );
    expect(config.server_url).toBe("ws://localhost:4000/wrapper");
  });
  it("spawn の server_url は fallback より優先する", () => {
    const parsed = parseSpawn(spawnMsg)!;
    const config = resolveWrapperConfig(
      "lab-pc-1.claude-a",
      parsed,
      "ws://other/wrapper",
    );
    expect(config.server_url).toBe(spawnMsg.server_url);
  });
  it("initial_prompt を解釈する", () => {
    const parsed = parseSpawn({ ...spawnMsg, initial_prompt: "やあ" })!;
    expect(parsed.initialPrompt).toBe("やあ");
  });
  it("permission_mode の有効値は ParsedSpawn に載せる (phase-15 15-12)", () => {
    const parsed = parseSpawn({ ...spawnMsg, permission_mode: "plan" })!;
    expect(parsed.permissionMode).toBe("plan");
  });
  it("未知 permission_mode は parseSpawn が null (fail-loud)", () => {
    expect(parseSpawn({ ...spawnMsg, permission_mode: "yolo" })).toBeNull();
  });
  it("permission_mode は wrapper config へ passthrough (phase-15 15-12)", () => {
    const parsed = parseSpawn({ ...spawnMsg, permission_mode: "acceptEdits" })!;
    const config = resolveWrapperConfig(
      "lab-pc-1.claude-a",
      parsed,
      "ws://localhost:4000/wrapper",
    );
    expect(config.permission_mode).toBe("acceptEdits");
  });
  // MF-6(d) end-to-end pin: wire (spawn payload) -> parseSpawn -> wrapper
  // config, for every valid approval value, plus the on-failure reject.
  it.each(["untrusted", "on-request", "local", "never"] as const)(
    "approval=%s は wire から wrapper config まで一貫して通る (ADR-0057 F4c)",
    (value) => {
      const parsed = parseSpawn({ ...spawnMsg, approval: value })!;
      expect(parsed.approval).toBe(value);
      const config = resolveWrapperConfig(
        "lab-pc-1.claude-a",
        parsed,
        "ws://localhost:4000/wrapper",
      );
      expect(config.approval).toBe(value);
    },
  );
  it("on-failure を含む未知 approval は parseSpawn が null (fail-loud, ADR-0057 F4c)", () => {
    expect(parseSpawn({ ...spawnMsg, approval: "on-failure" })).toBeNull();
    expect(parseSpawn({ ...spawnMsg, approval: "hacked" })).toBeNull();
  });
  it("approval 未指定なら wrapper config に field なし", () => {
    const parsed = parseSpawn(spawnMsg)!;
    const config = resolveWrapperConfig(
      "lab-pc-1.claude-a",
      parsed,
      "ws://localhost:4000/wrapper",
    );
    expect("approval" in config).toBe(false);
  });
  it("permission_mode 未指定なら wrapper config に field なし", () => {
    const parsed = parseSpawn(spawnMsg)!;
    const config = resolveWrapperConfig(
      "lab-pc-1.claude-a",
      parsed,
      "ws://localhost:4000/wrapper",
    );
    expect("permission_mode" in config).toBe(false);
  });

  // ADR-0014 F1 追補 (resume-privilege-restoration 藤 D2 read-side):
  // parseSpawn の sanitize が unknown / malformed field を drop する。
  it("resume_snapshot は sanitize され unknown / malformed field は drop される", () => {
    const parsed = parseSpawn({
      ...spawnMsg,
      resume_snapshot: {
        sandbox: "danger-full-access",
        network_access: true,
        permission_mode: "bypassPermissions",
        // 以下は drop されるべき
        foo: "bar",
        model: "",
      },
    })!;
    expect(parsed.resumeSnapshot).toEqual({
      sandbox: "danger-full-access",
      network_access: true,
      permission_mode: "bypassPermissions",
    });
  });

  it("resume_snapshot が非 object shape なら parseSpawn 全体を fail-loud reject", () => {
    expect(
      parseSpawn({ ...spawnMsg, resume_snapshot: "not-a-map" }),
    ).toBeNull();
    expect(parseSpawn({ ...spawnMsg, resume_snapshot: [1, 2] })).toBeNull();
  });
});

describe("isCwdAllowed", () => {
  it("許可リスト内のみ true", () => {
    expect(isCwdAllowed("/home/user/git/kaoiro", allowlist)).toBe(true);
    expect(isCwdAllowed("/etc", allowlist)).toBe(false);
  });
});

describe("Supervisor.handleSpawn", () => {
  it("正常 spawn で 1 つ起動し ok を返す", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    expect(h.children).toHaveLength(1);
    expect(h.results).toEqual([
      {
        version: "0",
        host_id: "lab-pc-1",
        agent_id: spawnMsg.agent_id,
        ok: true,
      },
    ]);
  });

  it("許可外 cwd は cwd_not_found で拒否し起動しない", () => {
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, cwd: "/etc" });
    expect(h.children).toHaveLength(0);
    expect(h.results[0]).toMatchObject({ ok: false, reason: "cwd_not_found" });
  });

  it("二重 spawn は already_running で拒否", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    h.sup.handleSpawn(spawnMsg);
    expect(h.children).toHaveLength(1);
    expect(h.results[1]).toMatchObject({
      ok: false,
      reason: "already_running",
    });
  });

  it("initial_prompt を launch へ渡す", () => {
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, initial_prompt: "最初の指示" });
    expect(h.prompts[0]).toBe("最初の指示");
  });

  it("server_url 省略時は wrapperServerUrl fallback で起動する", () => {
    const { server_url: _omit, ...rest } = spawnMsg;
    void _omit;
    const h = harness({ wrapperServerUrl: "ws://localhost:4000/wrapper" });
    h.sup.handleSpawn(rest);
    expect(h.configs[0]!.server_url).toBe("ws://localhost:4000/wrapper");
  });

  it("同期 launch 失敗を error で報告し slot を残さない", () => {
    const results: SpawnResult[] = [];
    let calls = 0;
    const sup = new Supervisor({
      hostId: "lab-pc-1",
      cwdAllowlist: allowlist,
      wrapperServerUrl: "ws://localhost:4000/wrapper",
      launch: () => {
        calls += 1;
        throw new Error("boom");
      },
      sendResult: (r) => results.push(r),
      sendSessions: () => {},
      sendResetResult: () => {},
      sendStopAgent: () => {},
    });
    sup.handleSpawn(spawnMsg);
    expect(results[0]).toMatchObject({ ok: false, reason: "error" });
    // slot は残らないので再 spawn でき(already_running にならず)再度起動を試みる
    sup.handleSpawn(spawnMsg);
    expect(calls).toBe(2);
    expect(results[1]).toMatchObject({ ok: false, reason: "error" });
  });

  it("rejects unavailable Antigravity before fresh launch and uses the executable from a fresh start", () => {
    const h = harness({
      antigravityExecutable: { ok: false, reason: "executable_missing" },
      antigravityProbeTimeoutMs: 30_000,
    });
    const antigravity = { ...spawnMsg, engine: "antigravity" };
    h.sup.handleSpawn(antigravity);
    expect(h.children).toHaveLength(0);
    expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error" });

    const next = harness({
      antigravityExecutable: { ok: true, path: process.execPath },
      antigravityProbeTimeoutMs: 45_000,
    });
    next.sup.handleSpawn(antigravity);
    expect(next.configs[0]).toMatchObject({
      antigravity_cli_path: process.execPath,
      antigravity_probe_timeout_ms: 45_000,
    });
  });


  // ADR-0057 F4c Stage B0 (issue #359): a config ceiling narrower than the
  // launch value is a contradiction and rejected fail-closed at spawn.
  it("rejects an antigravity spawn whose max_* ceiling is narrower than its launch value", () => {
    const h = harness({
      antigravityExecutable: { ok: true, path: process.execPath },
      antigravityMax: { max_approval: "on-request" },
    });
    h.sup.handleSpawn({
      ...spawnMsg,
      agent_id: "lab-pc-1.antigravity-conflict",
      engine: "antigravity",
      approval: "local",
    });
    expect(h.children).toHaveLength(0);
    expect(h.results.at(-1)).toMatchObject({
      ok: false,
      reason: "permission_ceiling_conflict",
    });
  });

  it("launches an antigravity spawn within its max_* ceiling and relays the ceiling", () => {
    const h = harness({
      antigravityExecutable: { ok: true, path: process.execPath },
      antigravityMax: { max_approval: "local" },
    });
    h.sup.handleSpawn({
      ...spawnMsg,
      agent_id: "lab-pc-1.antigravity-ok",
      engine: "antigravity",
      approval: "on-request",
    });
    expect(h.children).toHaveLength(1);
    expect(h.results.at(-1)).toMatchObject({ ok: true });
    expect(h.configs.at(-1)).toMatchObject({ max_approval: "local" });
  });
});

describe("Supervisor resume (T3 / F4)", () => {
  const resumeMsg = {
    ...spawnMsg,
    resume_session_id: "11111111-2222-3333-4444-555555555555",
  };

  it("存在する session は起動し --resume を渡す", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn(resumeMsg);
    expect(h.children).toHaveLength(1);
    expect(h.resumes[0]).toBe(resumeMsg.resume_session_id);
    expect(h.results[0]).toMatchObject({ ok: true });
  });

  it("存在しない session(T3 失敗)は session_not_found で拒否", () => {
    const h = harness({ exists: false });
    h.sup.handleSpawn(resumeMsg);
    expect(h.children).toHaveLength(0);
    expect(h.results[0]).toMatchObject({
      ok: false,
      reason: "session_not_found",
    });
  });

  it("Antigravity の実 session index を通る T3 は既知 ID を起動し、未知 ID を拒否する", () => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-antigravity-t3-"));
    const previousHome = process.env.HOME;
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    mkdirSync(home);
    mkdirSync(cwd);
    process.env.HOME = home;
    const dbPath = join(home, ".gemini", "antigravity-cli", "conversation_summaries.db");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
        last_modified_time datetime NOT NULL, workspace_uris TEXT NOT NULL,
        nesting_depth INTEGER NOT NULL DEFAULT 0, killed numeric NOT NULL DEFAULT false
      );
    `);
    const knownId = "abababab-abab-4bab-8bab-abababababab";
    db.prepare(`
      INSERT INTO conversation_summaries
        (conversation_id, title, last_modified_time, workspace_uris, nesting_depth, killed)
      VALUES (?, '', '2026-09-26 10:00:00.000000000+00:00', ?, 0, 0)
    `).run(knownId, JSON.stringify([pathToFileURL(cwd).href]));
    db.close();
    try {
      const h = harness({
        useDefaultSessionQueries: true,
        cwdAllowlist: [cwd],
        antigravityExecutable: { ok: true, path: process.execPath },
      });
      h.sup.handleSpawn({
        ...spawnMsg,
        agent_id: "lab-pc-1.antigravity-t3-known",
        cwd,
        engine: "antigravity",
        resume_session_id: knownId,
      });
      expect(h.children).toHaveLength(1);
      expect(h.resumes).toEqual([knownId]);
      expect(h.results[0]).toMatchObject({ ok: true });

      h.sup.handleSpawn({
        ...spawnMsg,
        agent_id: "lab-pc-1.antigravity-t3-unknown",
        cwd,
        engine: "antigravity",
        resume_session_id: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
      });
      expect(h.children).toHaveLength(1);
      expect(h.results[1]).toMatchObject({ ok: false, reason: "session_not_found" });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Codex の async T3 中は event handler を返し、完了後に起動する (#97)", async () => {
    const check = deferred<boolean>();
    const h = harness({ exists: check.promise });

    h.sup.handleSpawn({ ...resumeMsg, engine: "codex" });
    expect(h.children).toHaveLength(0);
    expect(h.results).toHaveLength(0);

    check.resolve(true);
    await check.promise;
    await Promise.resolve();

    expect(h.children).toHaveLength(1);
    expect(h.results[0]).toMatchObject({ ok: true });
  });

  it("async T3 中の同一 agent 二重 spawn は pending slot で拒否", async () => {
    const check = deferred<boolean>();
    const h = harness({ exists: check.promise });
    const codexResume = { ...resumeMsg, engine: "codex" };

    h.sup.handleSpawn(codexResume);
    h.sup.handleSpawn(codexResume);
    expect(h.results[0]).toMatchObject({
      ok: false,
      reason: "already_running",
    });

    check.resolve(true);
    await check.promise;
    await Promise.resolve();
    expect(h.children).toHaveLength(1);
    expect(h.results[1]).toMatchObject({ ok: true });
  });

  it("並行 async T3 後も同一 session の F4 lock は一方だけが獲得する", async () => {
    const check = deferred<boolean>();
    const h = harness({ exists: check.promise });
    const codexResume = { ...resumeMsg, engine: "codex" };

    h.sup.handleSpawn({ ...codexResume, agent_id: "lab-pc-1.codex-a" });
    h.sup.handleSpawn({ ...codexResume, agent_id: "lab-pc-1.codex-b" });
    check.resolve(true);
    await check.promise;
    await Promise.resolve();

    expect(h.children).toHaveLength(1);
    expect(h.results).toHaveLength(2);
    expect(h.results.filter((result) => result.ok)).toHaveLength(1);
    expect(h.results.find((result) => !result.ok)).toMatchObject({
      reason: "already_running",
    });
  });

  it("async T3 中の stop は pending spawn を取り消す", async () => {
    const check = deferred<boolean>();
    const h = harness({ exists: check.promise });
    const codexResume = { ...resumeMsg, engine: "codex" };

    h.sup.handleSpawn(codexResume);
    h.sup.handleStop(codexResume);
    check.resolve(true);
    await check.promise;
    await Promise.resolve();

    expect(h.children).toHaveLength(0);
    expect(h.results[0]).toMatchObject({ ok: false, reason: "error" });
  });

  it("同一 session の同時 resume は already_running(F4 ロック)", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({ ...resumeMsg, agent_id: "lab-pc-1.claude-a" });
    h.sup.handleSpawn({ ...resumeMsg, agent_id: "lab-pc-1.claude-b" });
    expect(h.children).toHaveLength(1);
    expect(h.results[1]).toMatchObject({
      ok: false,
      reason: "already_running",
    });
  });

  it("stop でロックが解放され同一 session を再 resume できる", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn(resumeMsg);
    h.sup.handleStop(resumeMsg);
    h.last().exit();
    h.sup.handleSpawn(resumeMsg);
    expect(h.children).toHaveLength(2);
    expect(h.results[1]).toMatchObject({ ok: true });
  });

  it("reports runner stop intent before terminating one live child", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    let intentVisibleAtKill = false;
    h.last().onKill = () => {
      intentVisibleAtKill = h.stopIntents.includes(spawnMsg.agent_id);
      return true;
    };
    h.sup.handleStop({ agent_id: spawnMsg.agent_id });

    expect(h.stopIntents).toEqual([spawnMsg.agent_id]);
    expect(h.last().kills).toBe(1);
    expect(intentVisibleAtKill).toBe(true);
  });

  it("reports runner stop intent for every child during shutdown", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    h.sup.handleSpawn({ ...spawnMsg, agent_id: "lab-pc-1.claude-b" });
    h.sup.stopAll();

    expect(h.stopIntents).toEqual([
      spawnMsg.agent_id,
      "lab-pc-1.claude-b",
    ]);
  });

  describe("shutdown", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("drains an empty supervisor and a child that exits during TERM",
      async () => {
        const h = harness();
        await h.sup.stopAll();
        h.sup.handleSpawn(spawnMsg);
        expect(h.children).toHaveLength(0);

        const live = harness();
        live.sup.handleSpawn(spawnMsg);
        const child = live.last();
        child.onKill = () => { child.exit(); return true; };
        await live.sup.stopAll();
        expect(child.signals).toEqual(["SIGTERM"]);
      }, 1_000);

    it("shares the deadline and only reports wrappers with unconfirmed exits",
      async () => {
        vi.useFakeTimers({
          toFake: ["performance", "setTimeout", "clearTimeout"],
        });
        const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const h = harness();
        for (let index = 0; index < 11; index++) {
          h.sup.handleSpawn({ ...spawnMsg, agent_id: `fixture.agent-${index}` });
        }
        h.children[1]!.pid = 123;
        h.children[0]!.onKill = () => { throw new Error("signal failed"); };
        const done = vi.fn();
        const close = h.sup.stopAll();
        void close.then(done);
        h.children[0]!.exit();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.sup.stopAll()).toBe(close);
        await vi.advanceTimersByTimeAsync(18_999);
        expect(done).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toHaveBeenCalledOnce();
        expect(h.children.every(child => child.signals.join() === "SIGTERM"))
          .toBe(true);
        const prefix = "runner: wrapper shutdown deadline reached ";
        const warnings = log.mock.calls.map(([line]) => String(line))
          .filter(line => line.startsWith(prefix));
        expect(warnings).toHaveLength(1);
        const warning = JSON.parse(warnings[0]!.slice(prefix.length));
        expect(warning.unconfirmed).toBe(10);
        expect(warning.wrappers).toHaveLength(8);
        expect(warning.wrappers[0]).toEqual({
          agent_id: "fixture.agent-1", engine: "claude-code", pid: 123,
        });
        expect(warning.wrappers[1]).toEqual({
          agent_id: "fixture.agent-2", engine: "claude-code", pid: null,
        });
      });

    it.each([true, false])("takes over a pending reset after TERM returns %s",
      async (sent) => {
        vi.useFakeTimers({
          toFake: ["performance", "setTimeout", "clearTimeout"],
        });
        const h = harness();
        h.sup.handleSpawn(spawnMsg);
        const child = h.last();
        child.onKill = () => sent;
        h.sup.handleResetSession({
          agent_id: spawnMsg.agent_id, mode: "new", request_id: "reset-pending",
        });
        expect(child.signals).toEqual(["SIGTERM"]);
        if (sent) await vi.advanceTimersByTimeAsync(1_000);
        const close = h.sup.stopAll();
        const done = vi.fn();
        void close.then(done);
        await vi.advanceTimersByTimeAsync(4_000);
        expect(done).not.toHaveBeenCalled();
        expect(child.signals).toEqual(["SIGTERM", "SIGTERM"]);
        h.sup.handleStop(spawnMsg);
        h.sup.handleRestart(spawnMsg);
        h.sup.handleResetSession({
          agent_id: spawnMsg.agent_id, mode: "new", request_id: "reset-late",
        });
        expect(child.kills).toBe(2);
        expect(child.signals).toEqual(["SIGTERM", "SIGTERM"]);
        child.exit();
        await close;
        expect(h.children).toHaveLength(1);
        expect(h.resetResults).toEqual([]);
      });
  });

  it("relaunch の同期失敗でプロセスを落とさずロックを解放する", () => {
    const results: SpawnResult[] = [];
    const children: FakeChild[] = [];
    let calls = 0;
    const sup = new Supervisor({
      hostId: "lab-pc-1",
      cwdAllowlist: allowlist,
      wrapperServerUrl: "ws://localhost:4000/wrapper",
      launch: () => {
        calls += 1;
        if (calls === 1) {
          const child = new FakeChild();
          children.push(child);
          return child;
        }
        throw new Error("relaunch boom");
      },
      sendResult: (r) => results.push(r),
      sendSessions: () => {},
      sendResetResult: () => {},
      sendStopAgent: () => {},
      sessionExists: () => true,
    });
    sup.handleSpawn(resumeMsg); // ok, lock held
    children[0]!.exit(); // crash -> #relaunch throws (caught) -> lock released
    // ロック解放済みなので再 resume は already_running にならず launch を試みる
    sup.handleSpawn(resumeMsg);
    expect(calls).toBe(3); // 初回 + relaunch 試行 + 再 spawn 試行
    expect(results[results.length - 1]).toMatchObject({
      ok: false,
      reason: "error",
    });
  });
});

describe("Supervisor.handleEnumerate", () => {
  it("許可 cwd の resume 候補を sessions で返す", () => {
    const sessions: SessionMeta[] = [
      { session_id: "s1", mtime: "2026-06-24T00:00:00Z" },
    ];
    const h = harness({ sessions });
    h.sup.handleEnumerate({
      version: "0",
      agent_id: "a",
      cwd: "/home/user/git/kaoiro",
    });
    expect(h.sessionsSent).toEqual([
      {
        version: "0",
        host_id: "lab-pc-1",
        cwd: "/home/user/git/kaoiro",
        sessions,
        engine: "claude-code",
      },
    ]);
  });

  it("許可外 cwd は空 sessions(任意パスを探らせない)", () => {
    const h = harness({ sessions: [{ session_id: "s1" }] });
    h.sup.handleEnumerate({ version: "0", agent_id: "a", cwd: "/etc" });
    expect(h.sessionsSent[0]).toMatchObject({ cwd: "/etc", sessions: [] });
  });

  it("Codex の async 列挙は完了後に sessions を送る (#97)", async () => {
    const listing = deferred<SessionMeta[]>();
    const h = harness({ sessions: listing.promise });

    h.sup.handleEnumerate({
      version: "0",
      cwd: "/home/user/git/kaoiro",
      engine: "codex",
    });
    expect(h.sessionsSent).toHaveLength(0);

    const sessions = [{ session_id: "codex-session" }];
    listing.resolve(sessions);
    await listing.promise;
    await Promise.resolve();

    expect(h.sessionsSent[0]).toMatchObject({
      engine: "codex",
      sessions,
    });
  });

  it("後発 enumerate の結果を、遅れて完了した旧 scan で上書きしない", async () => {
    const first = deferred<SessionMeta[]>();
    let listing: SessionMeta[] | Promise<SessionMeta[]> = first.promise;
    const sent: RunnerSessions[] = [];
    const sup = new Supervisor({
      hostId: "lab-pc-1",
      cwdAllowlist: allowlist,
      wrapperServerUrl: "ws://localhost:4000/wrapper",
      launch: () => new FakeChild(),
      sendResult: () => {},
      sendSessions: (sessions) => sent.push(sessions),
      sendResetResult: () => {},
      sendStopAgent: () => {},
      listSessions: () => listing,
    });
    sup.handleEnumerate({ cwd: "/home/user/git/kaoiro", engine: "codex" });
    listing = [{ session_id: "newer" }];
    sup.handleEnumerate({ cwd: "/home/user/git/kaoiro", engine: "codex" });

    first.resolve([{ session_id: "stale" }]);
    await first.promise;
    await Promise.resolve();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.sessions).toEqual([{ session_id: "newer" }]);
  });
});

describe("Supervisor restart/stop", () => {
  it("クラッシュ時は再起動する", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    h.last().exit();
    expect(h.children).toHaveLength(2);
  });

  it("stop はプロセスを kill し再起動しない", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    const child = h.last();
    h.sup.handleStop(spawnMsg);
    expect(child.kills).toBe(1);
    child.exit();
    expect(h.children).toHaveLength(1);
  });

  it("restart は kill して再起動する", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    const child = h.last();
    h.sup.handleRestart(spawnMsg);
    expect(child.kills).toBe(1);
    child.exit();
    expect(h.children).toHaveLength(2);
  });

  it("クラッシュが上限を超えたら諦める", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    for (let i = 0; i <= MAX_RESTARTS; i += 1) h.last().exit();
    expect(h.children).toHaveLength(MAX_RESTARTS + 1);
    // 諦め後はエントリが消え、再度 spawn できる(already_running にならない)
    h.sup.handleSpawn(spawnMsg);
    expect(h.children).toHaveLength(MAX_RESTARTS + 2);
  });
});

describe("Supervisor 再起動 budget の時間窓 (#73)", () => {
  it("時間窓を超えて散発するクラッシュは budget を使い切らない", () => {
    let clock = 0;
    const h = harness({ now: () => clock });
    h.sup.handleSpawn(spawnMsg);
    for (let i = 0; i < MAX_RESTARTS * 2; i += 1) {
      clock += RESTART_WINDOW_MS + 1; // 各クラッシュは窓外 -> budget リセット
      h.last().exit();
    }
    // 上限を大きく超える回数でも毎回リセットされ、まだ再起動し続ける。
    expect(h.children).toHaveLength(MAX_RESTARTS * 2 + 1);
  });

  it("時間窓内の連続クラッシュは上限で諦める", () => {
    let clock = 0;
    const h = harness({ now: () => clock });
    h.sup.handleSpawn(spawnMsg);
    for (let i = 0; i <= MAX_RESTARTS; i += 1) {
      clock += 1; // 窓内
      h.last().exit();
    }
    expect(h.children).toHaveLength(MAX_RESTARTS + 1); // 上限で諦め
    // エントリは消えるので再 spawn は通る。
    h.sup.handleSpawn(spawnMsg);
    expect(h.children).toHaveLength(MAX_RESTARTS + 2);
  });

  it("明示 restart は budget をリセットし新たに MAX_RESTARTS 回まで許す", () => {
    let clock = 0;
    const h = harness({ now: () => clock });
    h.sup.handleSpawn(spawnMsg);
    // 窓内クラッシュで budget をほぼ使い切る。
    for (let i = 0; i < MAX_RESTARTS; i += 1) {
      clock += 1;
      h.last().exit();
    }
    // 明示 restart で restarts/windowStart をリセット。
    h.sup.handleRestart(spawnMsg);
    h.last().exit(); // restart サイクルの relaunch
    const base = h.children.length;
    // budget が新品なら、窓内クラッシュ MAX_RESTARTS 回は全て再起動される
    // (リセットされていなければ最初の 1 回で cap に達して諦める)。
    for (let i = 0; i < MAX_RESTARTS; i += 1) {
      clock += 1;
      h.last().exit();
    }
    expect(h.children.length).toBe(base + MAX_RESTARTS);
  });
});

describe("Supervisor.handleSwitchSession", () => {
  const resumeMsg = {
    ...spawnMsg,
    resume_session_id: "11111111-2222-3333-4444-555555555555",
  };
  const otherSession = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  it("agent 未起動なら何もせず fail も返さない", () => {
    const h = harness({ exists: true });
    h.sup.handleSwitchSession({
      agent_id: "lab-pc-1.claude-a",
      resume_session_id: otherSession,
    });
    expect(h.children).toHaveLength(0);
    expect(h.results).toHaveLength(0);
  });

  it("稼働中の resume 先を差替え、kill → relaunch で新 session_id を渡す", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn(resumeMsg);
    const first = h.last();
    h.sup.handleSwitchSession({
      agent_id: resumeMsg.agent_id,
      resume_session_id: otherSession,
    });
    expect(first.kills).toBe(1);
    first.exit();
    expect(h.children).toHaveLength(2);
    expect(h.resumes[1]).toBe(otherSession);
  });

  it("keeps the Antigravity launch model and permissions on a pre-turn switch", () => {
    const h = harness({ exists: true });
    const axes = { sandbox: "danger-full-access", approval: "never", network_access: false };
    const model = "gemini-3-pro-high";
    h.sup.handleSpawn({ ...spawnMsg, engine: "antigravity", model, ...axes });
    h.sup.handleSwitchSession({ agent_id: spawnMsg.agent_id, resume_session_id: otherSession });
    h.last().exit();
    expect(h.resumes[1]).toBe(otherSession);
    expect(h.configs[1]).toMatchObject({ ...axes, model, model_source: "launch" });
  });

  // The server sends the launch values back; the snapshot alone decides them.
  it.each([
    ["codex", { sandbox: "workspace-write", network_access: false }],
    ["grok", { sandbox: "danger-full-access", network_access: false }],
  ])("keeps the %s launch picks and permissions on a pre-turn switch", (engine, axes) => {
    const h = harness({ exists: true });
    const picks = { model: "small", effort: "low" };
    h.sup.handleSpawn({ ...spawnMsg, engine, ...picks, ...axes });
    const saved = { ...picks, ...axes, model_source: "launch", effort_source: "launch" };
    h.sup.handleSwitchSession({ agent_id: spawnMsg.agent_id,
      resume_session_id: otherSession, resume_snapshot: saved });
    h.last().exit();
    expect(h.resumes[1]).toBe(otherSession);
    expect(h.configs[1]).toMatchObject(saved);
  });

  // issue #359 M2: a switch_session must not widen the immutable launch ceiling
  // via a snapshot approval more permissive than it. Rejected before the kill.
  it("rejects a switch_session whose snapshot approval exceeds the stored ceiling", () => {
    const h = harness({
      exists: true,
      antigravityExecutable: { ok: true, path: process.execPath },
    });
    h.sup.handleSpawn({
      ...resumeMsg,
      agent_id: "lab-pc-1.antigravity-sw",
      engine: "antigravity",
      approval: "on-request",
    });
    const first = h.last();
    // Ceiling derived from launch on-request is `local`, relayed on the child.
    expect(h.configs.at(-1)!.max_approval).toBe("local");

    h.sup.handleSwitchSession({
      agent_id: "lab-pc-1.antigravity-sw",
      request_id: "sw-1",
      resume_session_id: otherSession,
      resume_snapshot: { approval: "never" },
    });

    expect(first.kills).toBe(0);
    expect(h.children).toHaveLength(1);
    expect(h.results.at(-1)).toMatchObject({
      ok: false,
      reason: "permission_ceiling_conflict",
    });
  });

  it("allows a switch_session whose snapshot approval is within the stored ceiling", () => {
    const h = harness({
      exists: true,
      antigravityExecutable: { ok: true, path: process.execPath },
    });
    h.sup.handleSpawn({
      ...resumeMsg,
      agent_id: "lab-pc-1.antigravity-sw2",
      engine: "antigravity",
      approval: "on-request",
    });
    const first = h.last();

    h.sup.handleSwitchSession({
      agent_id: "lab-pc-1.antigravity-sw2",
      request_id: "sw-2",
      resume_session_id: otherSession,
      resume_snapshot: { approval: "local" },
    });
    expect(first.kills).toBe(1);
    first.exit();
    expect(h.children).toHaveLength(2);
    // The relaunch relays the SAME immutable ceiling, never a widened one.
    expect(h.configs.at(-1)!.max_approval).toBe("local");
  });

  it("allows the confirmed full-access snapshot (issue 405) on switch and relays the raw ceiling", () => {
    const h = harness({ exists: true });
    const agentId = "lab-pc-1.antigravity-405-switch";
    h.sup.handleSpawn({
      ...spawnMsg,
      agent_id: agentId,
      engine: "antigravity",
      sandbox: "danger-full-access",
      approval: "never",
    });
    const original = h.children[0]!;

    h.sup.handleSwitchSession({
      agent_id: agentId,
      request_id: "sw_405",
      resume_session_id: otherSession,
      resume_snapshot: {
        sandbox: "danger-full-access",
        network_access: false,
        approval: "never",
      },
    });

    expect(original.kills).toBe(1);
    original.exit();
    expect(h.children).toHaveLength(2);
    expect(h.resumes[1]).toBe(otherSession);
    expect(h.configs[1]).toMatchObject({
      sandbox: "danger-full-access",
      network_access: false,
      max_network_access: false,
    });
  });

  it("relays a pinned raw ceiling wider than the replacement snapshot on switch", () => {
    const h = harness({ exists: true });
    const agentId = "lab-pc-1.antigravity-405-wide-switch";
    h.sup.handleSpawn({
      ...spawnMsg,
      agent_id: agentId,
      engine: "antigravity",
      sandbox: "danger-full-access",
      approval: "never",
      network_access: true,
    });
    const original = h.children[0]!;

    h.sup.handleSwitchSession({
      agent_id: agentId,
      request_id: "sw_405_wide",
      resume_session_id: otherSession,
      resume_snapshot: {
        sandbox: "danger-full-access",
        network_access: false,
        approval: "never",
      },
    });

    expect(original.kills).toBe(1);
    original.exit();
    expect(h.configs[1]).toMatchObject({
      sandbox: "danger-full-access",
      network_access: false,
      max_network_access: true,
    });
  });

  it("refuses a raw network increase hidden by a legacy full snapshot on switch before stopping", () => {
    const h = harness({ exists: true });
    const spec = { ...spawnMsg, engine: "antigravity", sandbox: "danger-full-access",
      approval: "never", network_access: false };
    h.sup.handleSpawn(spec);
    const original = h.last();
    const replacement = { agent_id: spec.agent_id, request_id: "raw",
      resume_snapshot: { sandbox: spec.sandbox, approval: "never", network_access: true } };
    h.sup.handleSwitchSession({ ...replacement, resume_session_id: "switch-target" });
    expect(h.results.at(-1)).toMatchObject({ request_id: "raw", ok: false,
      reason: "permission_ceiling_conflict" });
    expect(original.kills).toBe(0);
    expect(h.children).toEqual([original]);
  });

  it("still rejects a real network widening on switch before killing the old child", () => {
    const h = harness({ exists: true });
    const agentId = "lab-pc-1.antigravity-405-switch-widen";
    h.sup.handleSpawn({
      ...spawnMsg,
      agent_id: agentId,
      engine: "antigravity",
      sandbox: "workspace-write",
      approval: "never",
    });
    const original = h.children[0]!;

    h.sup.handleSwitchSession({
      agent_id: agentId,
      request_id: "sw_405_widen",
      resume_session_id: otherSession,
      resume_snapshot: {
        sandbox: "workspace-write",
        network_access: true,
        approval: "never",
      },
    });

    expect(original.kills).toBe(0);
    expect(h.children).toHaveLength(1);
    expect(h.results.at(-1)).toMatchObject({
      ok: false,
      reason: "permission_ceiling_conflict",
      request_id: "sw_405_widen",
    });
  });

  it("Codex の async T3 完了までは live child を止めず、成功後に切替える (#97)", async () => {
    let exists: boolean | Promise<boolean> = true;
    const children: FakeChild[] = [];
    const sup = new Supervisor({
      hostId: "lab-pc-1",
      cwdAllowlist: allowlist,
      wrapperServerUrl: "ws://localhost:4000/wrapper",
      launch: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
      sendResult: () => {},
      sendSessions: () => {},
      sendResetResult: () => {},
      sendStopAgent: () => {},
      sessionExists: () => exists,
    });
    sup.handleSpawn({ ...resumeMsg, engine: "codex" });
    const check = deferred<boolean>();
    exists = check.promise;

    sup.handleSwitchSession({
      agent_id: resumeMsg.agent_id,
      resume_session_id: otherSession,
    });
    expect(children[0]!.kills).toBe(0);

    check.resolve(true);
    await check.promise;
    await Promise.resolve();
    expect(children[0]!.kills).toBe(1);
  });

  it("resume_session_id を欠くと error で拒否", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn(resumeMsg);
    h.sup.handleSwitchSession({ agent_id: resumeMsg.agent_id });
    expect(h.results[1]).toMatchObject({ ok: false, reason: "error" });
    expect(h.last().kills).toBe(0);
  });

  it("差替先の session が存在しなければ session_not_found (T3)", () => {
    let exists = true;
    const results: SpawnResult[] = [];
    const children: FakeChild[] = [];
    const sup = new Supervisor({
      hostId: "lab-pc-1",
      cwdAllowlist: allowlist,
      wrapperServerUrl: "ws://localhost:4000/wrapper",
      launch: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
      sendResult: (r) => results.push(r),
      sendSessions: () => {},
      sendResetResult: () => {},
      sendStopAgent: () => {},
      sessionExists: () => exists,
    });
    sup.handleSpawn(resumeMsg);
    exists = false;
    sup.handleSwitchSession({
      agent_id: resumeMsg.agent_id,
      resume_session_id: otherSession,
    });
    expect(results[1]).toMatchObject({
      ok: false,
      reason: "session_not_found",
    });
    expect(children[0]!.kills).toBe(0);
  });

  it("別 agent が既に resume 中の session への切替は already_running", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({ ...resumeMsg, agent_id: "lab-pc-1.claude-a" });
    h.sup.handleSpawn({
      ...resumeMsg,
      agent_id: "lab-pc-1.claude-b",
      resume_session_id: otherSession,
    });
    h.sup.handleSwitchSession({
      agent_id: "lab-pc-1.claude-a",
      resume_session_id: otherSession,
    });
    expect(h.results[2]).toMatchObject({
      ok: false,
      reason: "already_running",
    });
    expect(h.children[0]!.kills).toBe(0);
  });

  it("切替後は古い session_id の F4 ロックが解放される", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({ ...resumeMsg, agent_id: "lab-pc-1.claude-a" });
    h.sup.handleSwitchSession({
      agent_id: "lab-pc-1.claude-a",
      resume_session_id: otherSession,
    });
    h.children[0]!.exit();
    // 旧 session_id は解放されているので別 agent から resume できる
    h.sup.handleSpawn({
      ...resumeMsg,
      agent_id: "lab-pc-1.claude-c",
    });
    expect(h.results[h.results.length - 1]).toMatchObject({ ok: true });
  });
});

describe("Supervisor.handleResetSession (ADR-0036 F2, phase-17 17-5)", () => {
  const resetMsg = {
    agent_id: "lab-pc-1.claude-a",
    mode: "new",
    request_id: "rs_test123",
    previous_session_id: "sess-old-xyz",
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  // issue #359 M2: a reset_session must not widen the immutable launch ceiling
  // via a snapshot approval more permissive than it — it falls to a terminal
  // reset result and leaves the old wrapper running. issue #397: the
  // terminal result reports the dedicated reason plus the offending axis
  // instead of collapsing into the generic `spawn_failed` (no spawn was ever
  // attempted here).
  it("rejects a reset_session whose snapshot approval exceeds the stored ceiling", () => {
    const h = harness({ antigravityExecutable: { ok: true, path: process.execPath } });
    h.sup.handleSpawn({
      ...spawnMsg,
      agent_id: "lab-pc-1.antigravity-rs",
      engine: "antigravity",
      approval: "on-request",
    });
    expect(h.configs.at(-1)!.max_approval).toBe("local");

    h.sup.handleResetSession({
      agent_id: "lab-pc-1.antigravity-rs",
      mode: "new",
      request_id: "rs_ceiling",
      previous_session_id: "sess-old-xyz",
      resume_snapshot: { approval: "never" },
    });

    expect(h.children).toHaveLength(1);
    expect(h.children[0]!.kills).toBe(0);
    expect(h.resetResults.at(-1)).toMatchObject({
      ok: false,
      reason: "permission_ceiling_conflict",
      ceiling_conflict: [
        { axis: "approval", current: "never", ceiling: "local" },
      ],
    });
  });

  it.each(["new", "clear"] as const)(
    "allows the confirmed full-access snapshot (issue 405) on reset mode %s and relays the raw ceiling",
    (mode) => {
      const agentId = `lab-pc-1.antigravity-405-${mode}`;
      const h = harness();
      h.sup.handleSpawn({
        ...spawnMsg,
        agent_id: agentId,
        engine: "antigravity",
        sandbox: "danger-full-access",
        approval: "never",
      });
      expect(h.configs[0]).toMatchObject({
        sandbox: "danger-full-access",
        max_network_access: false,
      });
      const original = h.children[0]!;

      h.sup.handleResetSession({
        agent_id: agentId,
        mode,
        request_id: `rs_405_${mode}`,
        previous_session_id: "sess-old-405",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: false,
          approval: "never",
        },
      });

      expect(original.kills).toBe(1);
      original.exit();
      expect(h.children).toHaveLength(2);
      expect(h.resetResults.at(-1)).toMatchObject({ ok: true, mode });
      expect(h.configs.at(-1)).toMatchObject({
        sandbox: "danger-full-access",
        network_access: false,
        max_network_access: false,
      });
    },
  );

  it.each(["new", "clear"] as const)(
    "relays a pinned raw ceiling wider than the replacement snapshot on reset mode %s",
    (mode) => {
      const agentId = `lab-pc-1.antigravity-405-wide-${mode}`;
      const h = harness();
      h.sup.handleSpawn({
        ...spawnMsg,
        agent_id: agentId,
        engine: "antigravity",
        sandbox: "danger-full-access",
        approval: "never",
        network_access: true,
      });
      const original = h.children[0]!;

      h.sup.handleResetSession({
        agent_id: agentId,
        mode,
        request_id: `rs_405_wide_${mode}`,
        previous_session_id: "sess-old-405",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: false,
          approval: "never",
        },
      });

      expect(original.kills).toBe(1);
      original.exit();
      expect(h.resetResults.at(-1)).toMatchObject({ ok: true, mode });
      expect(h.configs.at(-1)).toMatchObject({
        sandbox: "danger-full-access",
        network_access: false,
        max_network_access: true,
      });
    },
  );

  it.each(["new", "clear"] as const)(
    "still rejects a real network widening on reset mode %s before killing the old child",
    (mode) => {
      const agentId = `lab-pc-1.antigravity-405-widen-${mode}`;
      const h = harness();
      h.sup.handleSpawn({
        ...spawnMsg,
        agent_id: agentId,
        engine: "antigravity",
        sandbox: "workspace-write",
        approval: "never",
      });
      const original = h.children[0]!;

      h.sup.handleResetSession({
        agent_id: agentId,
        mode,
        request_id: `rs_405_widen_${mode}`,
        previous_session_id: "sess-old-405",
        resume_snapshot: {
          sandbox: "workspace-write",
          network_access: true,
          approval: "never",
        },
      });

      expect(original.kills).toBe(0);
      expect(h.children).toHaveLength(1);
      expect(h.resetResults.at(-1)).toMatchObject({
        ok: false,
        mode,
        reason: "permission_ceiling_conflict",
        ceiling_conflict: [
          { axis: "network_access", current: true, ceiling: false },
        ],
      });
    },
  );

  it.each([
    ["is removed", (path: string) => unlinkSync(path)],
    ["loses execute permission", (path: string) => chmodSync(path, 0o644)],
  ])("keeps the existing wrapper when the selected executable %s", (_case, makeUnavailable) => {
    const root = mkdtempSync(join(tmpdir(), "kaoiro-agy-stale-"));
    const executable = join(root, "agy");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    try {
      const resolution = resolveAgyExecutable(executable);
      expect(resolution).toEqual({ ok: true, path: executable });
      const h = harness({ antigravityExecutable: resolution });
      const antigravity = {
        ...spawnMsg,
        agent_id: "lab-pc-1.antigravity-stale",
        engine: "antigravity",
      };
      h.sup.handleSpawn(antigravity);
      makeUnavailable(executable);

      h.sup.handleResetSession({
        agent_id: antigravity.agent_id,
        mode: "new",
        request_id: "rs_stale_binary",
        previous_session_id: "sess-old-xyz",
      });

      expect(h.children).toHaveLength(1);
      expect(h.children[0]!.kills).toBe(0);
      expect(h.resetResults).toContainEqual(
        expect.objectContaining({ ok: false, reason: "spawn_failed" }),
      );
      h.children[0]!.exit();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // issue #381: antigravity の reset_session 経路自体は他 engine と共通
  // (#relaunchForReset) だが、`#launchable` gate を通した上での
  // 正常系は今まで pin されていなかった。ここで pin する責務は relaunch の
  // resumeSessionId が落ちることだけ — その後 wrapper (host.ts
  // #turnArguments) が `--conversation` を付けないことは
  // wrapper/antigravity/test/host.test.ts が別途 pin 済み。
  it.each(["new", "clear"])("restores the Antigravity model on %s", (mode) => {
    const h = harness({
      exists: true,
      antigravityExecutable: { ok: true, path: process.execPath },
    });
    const antigravityResumeMsg = {
      ...spawnMsg,
      agent_id: "lab-pc-1.antigravity-reset",
      engine: "antigravity" as const,
      model: "fixture-launch",
      resume_session_id: "66666666-7777-8888-9999-aaaaaaaaaaaa",
    };
    h.sup.handleSpawn(antigravityResumeMsg);
    expect(h.resumes[0]).toBe(antigravityResumeMsg.resume_session_id);
    expect(h.configs[0]).toMatchObject({
      model: "fixture-launch", model_source: "launch",
    });

    h.sup.handleResetSession({
      agent_id: antigravityResumeMsg.agent_id,
      mode,
      request_id: "rs_agy_fresh",
      previous_session_id: antigravityResumeMsg.resume_session_id,
      resume_snapshot: {
        model: "fixture-model-low", model_source: "config",
        sandbox: "workspace-write", approval: "on-request", network_access: false,
      },
    });
    expect(h.children[0]!.kills).toBe(1);
    h.children[0]!.exit();

    expect(h.children).toHaveLength(2);
    expect(h.resumes[1]).toBeUndefined();
    expect(h.configs[1]).toMatchObject({
      model: "fixture-model-low", model_source: "config",
      sandbox: "workspace-write", approval: "on-request", network_access: false,
    });

    expect(h.resetResults).toHaveLength(1);
    expect(h.resetResults[0]).toEqual({
      version: "0",
      host_id: "lab-pc-1",
      agent_id: "lab-pc-1.antigravity-reset",
      mode,
      request_id: "rs_agy_fresh",
      ok: true,
      to_session_id: null,
    });
  });

  it("正常 fresh relaunch: kill + fresh child spawn (resume なし) + ok=true / to_session_id=null 報告", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    // reset を受けて既存 child を kill、exit イベントで fresh 起動
    h.sup.handleResetSession(resetMsg);
    expect(h.children[0]!.kills).toBe(1);
    h.children[0]!.exit();

    // fresh child が起動された (2 個目、resumeSessionId は undefined)
    expect(h.children).toHaveLength(2);
    expect(h.resumes[1]).toBeUndefined();
    expect(h.prompts[1]).toBeUndefined();

    // sendResetResult は ok=true / to_session_id=null で送出済み
    expect(h.resetResults).toHaveLength(1);
    expect(h.resetResults[0]).toEqual({
      version: "0",
      host_id: "lab-pc-1",
      agent_id: "lab-pc-1.claude-a",
      mode: "new",
      request_id: "rs_test123",
      ok: true,
      to_session_id: null,
    });
  });

  it("SIGTERM に応答しない旧 wrapper は SIGKILL 後の exit だけで fresh を 1 回起動する (#248)", () => {
    vi.useFakeTimers();
    const h = harness({ resetTerminationGraceMs: 25 });
    h.sup.handleSpawn(spawnMsg);
    h.children[0]!.onKill = (signal) => {
      if (signal === "SIGKILL") h.children[0]!.exit();
      return true;
    };

    h.sup.handleResetSession(resetMsg);
    expect(h.children).toHaveLength(1);
    expect(h.children[0]!.signals).toEqual(["SIGTERM"]);

    vi.advanceTimersByTime(25);
    expect(h.children[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(h.children).toHaveLength(2);
    expect(h.resetResults).toEqual([
      expect.objectContaining({ ok: true, request_id: "rs_test123" }),
    ]);
  });

  it("kill=false で exit callback を失った child は microtask で fresh 経路へ進める (#248)", async () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    h.children[0]!.onKill = () => false;

    h.sup.handleResetSession(resetMsg);
    await Promise.resolve();

    expect(h.children).toHaveLength(2);
    expect(h.children[0]!.signals).toEqual(["SIGTERM"]);
    expect(h.resetResults).toEqual([
      expect.objectContaining({ ok: true, request_id: "rs_test123" }),
    ]);
  });

  it("SIGKILL 後も exit が来なければ fresh を二重起動せず timeout を返す (#248)", () => {
    vi.useFakeTimers();
    const h = harness({ resetTerminationGraceMs: 25 });
    h.sup.handleSpawn(spawnMsg);

    h.sup.handleResetSession(resetMsg);
    vi.advanceTimersByTime(50);

    expect(h.children).toHaveLength(1);
    expect(h.children[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(h.resetResults).toEqual([
      expect.objectContaining({
        ok: false,
        reason: "timeout",
        request_id: "rs_test123",
      }),
    ]);
  });

  it("termination timeout 後の遅い旧 child exit は reset 前の resume を保って通常再起動する (#248)", () => {
    vi.useFakeTimers();
    const h = harness({ exists: true, resetTerminationGraceMs: 25 });
    h.sup.handleSpawn({ ...spawnMsg, resume_session_id: "sess-old-xyz" });

    h.sup.handleResetSession(resetMsg);
    vi.advanceTimersByTime(50);
    expect(h.resetResults[0]).toMatchObject({ ok: false, reason: "timeout" });

    // The old process finally exits after the reset transaction is failed.
    // It is now an ordinary crash, so its pre-reset resume target—not the
    // attempted fresh launch—must own the relaunch.
    h.children[0]!.exit();
    expect(h.children).toHaveLength(2);
    expect(h.resumes[1]).toBe("sess-old-xyz");
  });

  it("fresh 経路は resumeSnapshot を保持して wrapper config へ passthrough する", () => {
    const h = harness();
    // spawn 時に resume_snapshot を載せる
    h.sup.handleSpawn({
      ...spawnMsg,
      resume_snapshot: {
        model: "claude-sonnet-x",
        permission_mode: "acceptEdits",
      },
    });
    h.sup.handleResetSession(resetMsg);
    h.children[0]!.exit();

    // fresh の wrapper config には resume_snapshot が残り、
    // resumeSessionId は undefined (fresh)
    const freshConfig = h.configs[1]!;
    expect(freshConfig.resume_snapshot).toEqual({
      model: "claude-sonnet-x",
      permission_mode: "acceptEdits",
    });
    expect(h.resumes[1]).toBeUndefined();
  });

  it("fresh spawn 失敗 → previous_session_id で rollback resume 成功: ok=false / reason=spawn_failed", () => {
    // 1 回目 launch = 初期 spawn 成功、2 回目 = fresh relaunch で throw、
    // 3 回目 = rollback resume 成功 (sessionExists=true で resume 通過)
    const h = harness({ launchThrowsOnCall: 2, exists: true });
    h.sup.handleSpawn(spawnMsg);
    h.sup.handleResetSession(resetMsg);
    h.children[0]!.exit();

    // rollback の launch (3 回目) が resumeSessionId=previous_session_id で発火
    expect(h.children).toHaveLength(2);
    expect(h.resumes[1]).toBe("sess-old-xyz");

    // sendResetResult は ok=false / spawn_failed
    expect(h.resetResults).toHaveLength(1);
    expect(h.resetResults[0]).toMatchObject({
      ok: false,
      reason: "spawn_failed",
      mode: "new",
      request_id: "rs_test123",
    });
  });

  it("previous_session_id なし + fresh spawn 失敗: 即 rollback_failed + entry drop", () => {
    const h = harness({ launchThrowsOnCall: 2 });
    h.sup.handleSpawn(spawnMsg);
    const { previous_session_id: _omit, ...noPrev } = resetMsg;
    void _omit;
    h.sup.handleResetSession(noPrev);
    h.children[0]!.exit();

    // fresh spawn throw → rollback_failed 経路 (previous_session_id 無し)
    expect(h.resetResults).toHaveLength(1);
    expect(h.resetResults[0]).toMatchObject({
      ok: false,
      reason: "rollback_failed",
    });
    // entry drop 済み → 再 spawn 可能
    h.sup.handleSpawn(spawnMsg);
    expect(h.results[h.results.length - 1]).toMatchObject({ ok: true });
  });

  it("未知 agent は silent drop", () => {
    const h = harness();
    h.sup.handleResetSession({
      agent_id: "lab-pc-1.unknown",
      mode: "new",
      request_id: "rs_x",
    });
    expect(h.resetResults).toHaveLength(0);
    expect(h.children).toHaveLength(0);
  });

  it("invalid mode は silent drop", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    h.sup.handleResetSession({ ...resetMsg, mode: "restart" });
    expect(h.children[0]!.kills).toBe(0);
    expect(h.resetResults).toHaveLength(0);
  });

  it("missing request_id は silent drop", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    const { request_id: _omit, ...noReq } = resetMsg;
    void _omit;
    h.sup.handleResetSession(noReq);
    expect(h.children[0]!.kills).toBe(0);
    expect(h.resetResults).toHaveLength(0);
  });

  it("clear mode でも fresh relaunch 経路は同じ (display projection は server 側)", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    h.sup.handleResetSession({ ...resetMsg, mode: "clear" });
    h.children[0]!.exit();

    expect(h.resetResults[0]!.mode).toBe("clear");
    expect(h.resumes[1]).toBeUndefined();
  });

  it("fresh 成功時に旧 resume session_id の F4 ロックが解放される", () => {
    // Review finding regression: fresh relaunch abandons the old
    // resume id. If the agent still held it after that, the id stays
    // stuck forever and any future spawn / switch onto the same id
    // hits already_running (line 370 / 460 same-session lock).
    const otherAgentSession = "sess-old-xyz";
    const h = harness({ exists: true });
    // 1) resume-spawn locks the id.
    h.sup.handleSpawn({
      ...spawnMsg,
      resume_session_id: otherAgentSession,
    });
    // 2) reset from that resumed session (previous_session_id points
    //    to the same id — the SessionPointer would have recorded it).
    h.sup.handleResetSession({
      agent_id: spawnMsg.agent_id,
      mode: "new",
      request_id: "rs_lock_release",
      previous_session_id: otherAgentSession,
    });
    h.children[0]!.exit();
    expect(h.resetResults[0]).toMatchObject({ ok: true });
    // A different agent can now resume the same session_id — if the
    // F4 lock had leaked, this would fail with already_running.
    h.sup.handleSpawn({
      ...spawnMsg,
      agent_id: "lab-pc-1.claude-b",
      resume_session_id: otherAgentSession,
    });
    expect(h.results[h.results.length - 1]).toMatchObject({ ok: true });
  });

  it("rollback 成功時は rollbackSid の F4 ロックが取り直される", () => {
    // spawn 時 resume なし。fresh spawn
    // 失敗 → rollback で previous_session_id を resume。以後の別 agent が
    // 同 session_id へ resume しようとすると already_running で reject
    // されるべき (rollback 側で lock を取り直しているから)。
    const rollbackTarget = "sess-rollback-abc";
    const h = harness({ launchThrowsOnCall: 2, exists: true });
    h.sup.handleSpawn(spawnMsg); // no resume, no lock initially
    h.sup.handleResetSession({
      agent_id: spawnMsg.agent_id,
      mode: "new",
      request_id: "rs_rb",
      previous_session_id: rollbackTarget,
    });
    h.children[0]!.exit();
    expect(h.resetResults[0]).toMatchObject({
      ok: false,
      reason: "spawn_failed",
    });
    // A different agent trying to resume the rollback target now
    // should be blocked (rollback holds the F4 lock on it).
    h.sup.handleSpawn({
      ...spawnMsg,
      agent_id: "lab-pc-1.claude-c",
      resume_session_id: rollbackTarget,
    });
    expect(h.results[h.results.length - 1]).toMatchObject({
      ok: false,
      reason: "already_running",
    });
  });

  it("fresh 成功後の crash は通常 crash restart 経路 (pendingReset 未再入)", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    h.sup.handleResetSession(resetMsg);
    h.children[0]!.exit();
    // fresh 起動済み、resetResults に ok=true が 1 件
    expect(h.resetResults).toHaveLength(1);

    // fresh child が unexpected crash → 通常 crash 経路で auto-restart
    // (pendingReset が clear されているので #relaunchForReset には入らない)
    h.children[1]!.exit();
    expect(h.children).toHaveLength(3);
    // sendResetResult に追加なし (crash 経路は reset と無関係)
    expect(h.resetResults).toHaveLength(1);
  });
});

// ADR-0014 F1 追補 (resume-privilege-restoration, 藤 D1/D2). Covers the
// P0 apply paths: initial restore (handleSpawn with resume_session_id),
// live switch_session, reset_session, and the fresh-spawn / crash-restart
// / rollback no-apply invariants.
describe("resume-privilege-restoration apply (藤 D1/D2, P0)", () => {
  const codexSpawn = { ...spawnMsg, engine: "codex" as const };
  const claudeSpawn = spawnMsg;

  describe("initial restore (handleSpawn with resume_session_id)", () => {
    it("Codex: snapshot.sandbox / network_access を wrapper config へ apply", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_session_id: "11111111-2222-3333-4444-555555555555",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      expect(h.configs[0]!.sandbox).toBe("danger-full-access");
      expect(h.configs[0]!.network_access).toBe(true);
    });

    it("Claude: snapshot.permission_mode を wrapper config へ apply", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...claudeSpawn,
        resume_session_id: "22222222-3333-4444-5555-666666666666",
        resume_snapshot: { permission_mode: "bypassPermissions" },
      });
      expect(h.configs[0]!.permission_mode).toBe("bypassPermissions");
    });

    it("Codex: snapshot.sandbox absent → safe default workspace-write (旧 danger 保持禁止)", () => {
      const h = harness({ exists: true });
      // top-level explicit sandbox = danger だが restore 経路では
      // build_restore_payload が top-level を落とすので普通は届かない。
      // ただし届いたケースでも snapshot が SSOT なので上書きされる契約。
      h.sup.handleSpawn({
        ...codexSpawn,
        sandbox: "danger-full-access",
        network_access: true,
        resume_session_id: "33333333-4444-5555-6666-777777777777",
        resume_snapshot: {},
      });
      expect(h.configs[0]!.sandbox).toBe("workspace-write");
      expect(h.configs[0]!.network_access).toBe(false);
    });

    it("Codex: snapshot.network_access=false explicit は保持 (truthy 判定禁止 pin)", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_session_id: "44444444-5555-6666-7777-888888888888",
        resume_snapshot: {
          sandbox: "workspace-write",
          network_access: false,
        },
      });
      expect(h.configs[0]!.network_access).toBe(false);
    });

    it("resume_session_id はあるが resume_snapshot 不在 → apply 発火せず top-level 値が残る", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        sandbox: "read-only",
        network_access: false,
        resume_session_id: "55555555-6666-7777-8888-999999999999",
      });
      // apply は snapshot null で no-op なので top-level 値がそのまま。
      expect(h.configs[0]!.sandbox).toBe("read-only");
    });
  });

  describe("fresh spawn (resume_session_id 不在) は no-apply", () => {
    it("fresh spawn は resume_snapshot が居ても apply せず top-level 値が残る", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        sandbox: "read-only",
        network_access: false,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      expect(h.configs[0]!.sandbox).toBe("read-only");
      expect(h.configs[0]!.network_access).toBe(false);
      // ただし snapshot 自体は drift 用に wrapper config へ passthrough される。
      expect(h.configs[0]!.resume_snapshot).toEqual({
        sandbox: "danger-full-access",
        network_access: true,
      });
    });
  });

  // phase-25: fresh-restore 経路 (ADR-0030 D8 追補)。session_id を失った
  // pointer から server が resume_session_id を積まず apply_resume_snapshot
  // だけ立てて fresh spawn を投げてくるケースで、runner が snapshot を
  // engine 軸へ apply することを pin する。
  describe("fresh-restore (apply_resume_snapshot flag、phase-25)", () => {
    it("Codex: apply_resume_snapshot=true + snapshot ありで fresh spawn の sandbox / network が snapshot 由来になる", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        apply_resume_snapshot: true,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      // fresh: resume_session_id なし = launch には --resume が渡らない。
      expect(h.resumes[0]).toBeUndefined();
      expect(h.configs[0]!.sandbox).toBe("danger-full-access");
      expect(h.configs[0]!.network_access).toBe(true);
    });

    it("Claude: apply_resume_snapshot=true で model/effort/permission_mode が snapshot 由来で launch される", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...claudeSpawn,
        apply_resume_snapshot: true,
        resume_snapshot: {
          model: "claude-opus-4-7",
          model_source: "launch",
          effort: "high",
          effort_source: "launch",
          permission_mode: "bypassPermissions",
        },
      });
      expect(h.resumes[0]).toBeUndefined();
      expect(h.configs[0]!.model).toBe("claude-opus-4-7");
      expect(h.configs[0]!.model_source).toBe("launch");
      expect(h.configs[0]!.effort).toBe("high");
      expect(h.configs[0]!.effort_source).toBe("launch");
      expect(h.configs[0]!.permission_mode).toBe("bypassPermissions");
    });

    it("apply_resume_snapshot なし fresh spawn は resume_snapshot が居ても apply されない (D1 pin 維持)", () => {
      const h = harness();
      // 25-6 の実装で apply_resume_snapshot 未指定時は従来の no-apply
      // semantics を維持することの regression pin。
      h.sup.handleSpawn({
        ...codexSpawn,
        sandbox: "read-only",
        network_access: false,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      expect(h.configs[0]!.sandbox).toBe("read-only");
      expect(h.configs[0]!.network_access).toBe(false);
    });

    it("apply_resume_snapshot=true + snapshot なしは engine default に降格 (fail-soft)", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        // top-level に何も指定しない状態で fresh-restore 要求
        apply_resume_snapshot: true,
      });
      // applyResumeSnapshot は snapshot undefined で no-op、なので top-level
      // が空なら wrapper config も engine default に落ちる (Codex は
      // sandbox / network_access キー自体を積まない)。
      expect(h.configs[0]!.sandbox).toBeUndefined();
      expect(h.configs[0]!.network_access).toBeUndefined();
    });

    // ふじ advisory A1 (phase-25): fresh-restore で snapshot 由来値が
    // entry.parsed へ確定した後、crash-restart 経路が resume 経路と同様に
    // その値を継承することを pin する。resumes[1] は undefined (fresh 継続、
    // 二度目も --resume なし) であることも同時 pin。
    it("fresh-restore 後の crash-restart は snapshot 適用済み値を継承 (Codex)", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        apply_resume_snapshot: true,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      expect(h.configs[0]!.sandbox).toBe("danger-full-access");
      // Crash → auto-restart。entry.parsed が snapshot 適用済み state を
      // 保持しているので relaunch の config にも継承される。
      h.children[0]!.exit();
      expect(h.configs[1]!.sandbox).toBe("danger-full-access");
      expect(h.configs[1]!.network_access).toBe(true);
      // fresh-restore は resumeSessionId を持たないため crash-restart も
      // fresh 継続 (--resume なし)。
      expect(h.resumes[1]).toBeUndefined();
    });

    // ふじ advisory A2(a) (phase-25): 型不正な apply_resume_snapshot は
    // parseSpawn が null を返して fail-loud reject する (truthy garbage を
    // 通さない)。
    it("apply_resume_snapshot が boolean 以外 → parseSpawn は null で reject", () => {
      const rejected = parseSpawn({
        ...codexSpawn,
        apply_resume_snapshot: "yes",
      });
      expect(rejected).toBeNull();
    });

    // ふじ advisory A2(b) (phase-25): flag と resume_session_id が同時に
    // 立つ payload は resume 経路が優先 (T3/F4 発火、resume snapshot apply も
    // resume 経路の 1 回だけ)。fresh 分岐の apply_resume_snapshot handling
    // には流れないので二重 apply は起こらない。
    it("apply_resume_snapshot + resume_session_id 両方 set → resume 経路優先で二重 apply なし", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        apply_resume_snapshot: true,
        resume_session_id: "aaaaaaaa-1111-2222-3333-444444444444",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      // resume path が発火: --resume 付き、snapshot は 1 度だけ apply。
      expect(h.resumes[0]).toBe("aaaaaaaa-1111-2222-3333-444444444444");
      expect(h.configs[0]!.sandbox).toBe("danger-full-access");
      expect(h.configs[0]!.network_access).toBe(true);
    });

    // ふじ advisory A2(c) (phase-25): sparse な snapshot (P0 field 欠け) は
    // 欠けた分だけ engine safe default に落ち、載っている field は snapshot
    // 由来のまま保持される。model は P1 pair rule で載る。
    it("sparse snapshot (P0 欠け) の fresh-restore は missing 分だけ safe default", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        apply_resume_snapshot: true,
        // P1 (model / model_source) だけ載せ、P0 (sandbox / network_access)
        // は完全に欠落させる。
        resume_snapshot: {
          model: "gpt-5",
          model_source: "launch",
        },
      });
      // P0 は safe default (Codex): workspace-write / false。
      expect(h.configs[0]!.sandbox).toBe("workspace-write");
      expect(h.configs[0]!.network_access).toBe(false);
      // P1 は snapshot 由来がそのまま届く。
      expect(h.configs[0]!.model).toBe("gpt-5");
      expect(h.configs[0]!.model_source).toBe("launch");
    });
  });

  describe("handleSwitchSession", () => {
    it("Codex live switch: payload.resume_snapshot の sandbox / network を relaunch config に apply", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_session_id: "aaaaaaaa-1111-1111-1111-111111111111",
        resume_snapshot: {
          sandbox: "workspace-write",
          network_access: false,
        },
      });
      // Live switch は新 snapshot を authoritative に。
      h.sup.handleSwitchSession({
        agent_id: codexSpawn.agent_id,
        resume_session_id: "bbbbbbbb-2222-2222-2222-222222222222",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      h.children[0]!.exit();
      // Relaunch config = 2 件目。
      expect(h.configs[1]!.sandbox).toBe("danger-full-access");
      expect(h.configs[1]!.network_access).toBe(true);
    });

    it("Claude live switch: payload.resume_snapshot の permission_mode を apply", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...claudeSpawn,
        resume_session_id: "cccccccc-3333-3333-3333-333333333333",
        resume_snapshot: { permission_mode: "plan" },
      });
      h.sup.handleSwitchSession({
        agent_id: claudeSpawn.agent_id,
        resume_session_id: "dddddddd-4444-4444-4444-444444444444",
        resume_snapshot: { permission_mode: "bypassPermissions" },
      });
      h.children[0]!.exit();
      expect(h.configs[1]!.permission_mode).toBe("bypassPermissions");
    });

    it("switch payload.resume_snapshot 不在 → 旧 entry.parsed の snapshot を維持", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_session_id: "eeeeeeee-5555-5555-5555-555555555555",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      // switch_session に snapshot を付けない → 旧 snapshot 由来値が残る。
      h.sup.handleSwitchSession({
        agent_id: codexSpawn.agent_id,
        resume_session_id: "ffffffff-6666-6666-6666-666666666666",
      });
      h.children[0]!.exit();
      expect(h.configs[1]!.sandbox).toBe("danger-full-access");
      expect(h.configs[1]!.network_access).toBe(true);
    });
  });

  describe("handleResetSession", () => {
    const resetMsg = {
      agent_id: codexSpawn.agent_id,
      mode: "new" as const,
      request_id: "rs_apply_test",
      previous_session_id: "sess-old",
    };

    it("Codex reset: payload.resume_snapshot の sandbox / network を fresh relaunch config に apply", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        sandbox: "read-only",
        network_access: false,
      });
      h.sup.handleResetSession({
        ...resetMsg,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      h.children[0]!.exit();
      // fresh relaunch = 2 件目、snapshot の privilege 三軸が反映される。
      expect(h.configs[1]!.sandbox).toBe("danger-full-access");
      expect(h.configs[1]!.network_access).toBe(true);
      // 元の spawn 由来の read-only は破棄される (SSOT contract)。
      expect(h.resumes[1]).toBeUndefined(); // fresh: no --resume
    });

    it("Claude reset: payload.resume_snapshot の permission_mode を apply", () => {
      const h = harness();
      h.sup.handleSpawn(claudeSpawn);
      h.sup.handleResetSession({
        ...resetMsg,
        agent_id: claudeSpawn.agent_id,
        resume_snapshot: { permission_mode: "bypassPermissions" },
      });
      h.children[0]!.exit();
      expect(h.configs[1]!.permission_mode).toBe("bypassPermissions");
    });

    it("reset payload.resume_snapshot 不在 → 旧 entry.parsed の snapshot を維持", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      h.sup.handleResetSession(resetMsg);
      h.children[0]!.exit();
      // reset に snapshot 無し → 旧 entry.parsed.resumeSnapshot 由来値が残る。
      expect(h.configs[1]!.sandbox).toBe("danger-full-access");
    });

    it("reset payload.resume_snapshot に empty {} → safe default に降格", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      // 明示的に empty snapshot を送ると snapshot SSOT で default 降格。
      h.sup.handleResetSession({ ...resetMsg, resume_snapshot: {} });
      h.children[0]!.exit();
      expect(h.configs[1]!.sandbox).toBe("workspace-write");
      expect(h.configs[1]!.network_access).toBe(false);
    });

    it.each([undefined, "nope"] as const)(
      "fresh-restores an orphan Antigravity network bit as false (sandbox %s)",
      (sandbox) => {
        const h = harness({
          antigravityExecutable: { ok: true, path: process.execPath },
        });
        h.sup.handleSpawn({
          ...spawnMsg,
          engine: "antigravity",
          apply_resume_snapshot: true,
          resume_snapshot: {
            ...(sandbox === undefined ? {} : { sandbox }),
            network_access: true,
            approval: "never",
          },
        });
        expect(h.configs[0]).toMatchObject({
          network_access: false,
          max_network_access: false,
        });
      },
    );

    it.each([
      ["workspace-write", true, "local"],
      ["danger-full-access", false, "never"],
    ] as const)("fresh-restores detached %s launch and ceiling", (sandbox, raw, approval) => {
      const h = harness({ antigravityExecutable: { ok: true, path: process.execPath } });
      const resume_snapshot = { sandbox, network_access: raw, approval };
      h.sup.handleSpawn({ ...spawnMsg, engine: "antigravity", apply_resume_snapshot: true, resume_snapshot });
      expect(h.configs[0]).toMatchObject({ ...resume_snapshot, max_network_access: raw });
    });

    it.each(["new", "clear"] as const)(
      "refuses a raw network increase hidden by a legacy full snapshot on %s before stopping",
      (operation) => {
        const h = harness({ exists: true });
        const spec = { ...spawnMsg, engine: "antigravity", sandbox: "danger-full-access",
          approval: "never", network_access: false };
        h.sup.handleSpawn(spec);
        const original = h.last();
        const replacement = { agent_id: spec.agent_id, request_id: "raw",
          resume_snapshot: { sandbox: spec.sandbox, approval: "never", network_access: true } };
        h.sup.handleResetSession({ ...replacement, mode: operation });
        expect(h.resetResults.at(-1)).toMatchObject({ request_id: "raw", ok: false,
          reason: "permission_ceiling_conflict" });
        expect(original.kills).toBe(0);
        expect(h.children).toEqual([original]);
      },
    );

    // issue #397 V2: the escape already exists -- narrow the axis (here via
    // the reset's own snapshot, mirroring what an operator's set_permission
    // would leave on the pointer) so the value is within the ceiling, and
    // the reset proceeds as an ordinary fresh relaunch.
    it("allows a reset_session whose snapshot approval is narrowed to within the stored ceiling", () => {
      const h = harness({
        exists: true,
        antigravityExecutable: { ok: true, path: process.execPath },
      });
      h.sup.handleSpawn({
        ...spawnMsg,
        agent_id: "lab-pc-1.antigravity-reset2",
        engine: "antigravity",
        approval: "on-request",
      });
      const first = h.last();

      h.sup.handleResetSession({
        agent_id: "lab-pc-1.antigravity-reset2",
        mode: "new",
        request_id: "rs_ceiling_2",
        previous_session_id: "sess-old",
        resume_snapshot: { approval: "local" },
      });

      expect(first.kills).toBe(1);
      first.exit();
      expect(h.children).toHaveLength(2);
      expect(h.resetResults).toHaveLength(1);
      expect(h.resetResults[0]).toMatchObject({ ok: true });
    });

    it("reports every exceeded axis when a reset_session snapshot conflicts on more than one", () => {
      const h = harness({
        exists: true,
        antigravityExecutable: { ok: true, path: process.execPath },
      });
      h.sup.handleSpawn({
        ...spawnMsg,
        agent_id: "lab-pc-1.antigravity-reset3",
        engine: "antigravity",
        sandbox: "read-only",
        approval: "on-request",
        network_access: false,
      });

      h.sup.handleResetSession({
        agent_id: "lab-pc-1.antigravity-reset3",
        mode: "new",
        request_id: "rs_ceiling_3",
        previous_session_id: "sess-old",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });

      expect(h.resetResults).toHaveLength(1);
      const result = h.resetResults[0]!;
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("permission_ceiling_conflict");
      expect(result.ceiling_conflict).toEqual(
        expect.arrayContaining([
          {
            axis: "sandbox",
            current: "danger-full-access",
            ceiling: "read-only",
          },
          { axis: "network_access", current: true, ceiling: false },
        ]),
      );
      expect(result.ceiling_conflict).toHaveLength(2);
    });
  });

  describe("crash-restart / rollback は apply しない (entry.parsed 継承)", () => {
    it("crash-restart は entry.parsed の snapshot 適用済み値を維持", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_session_id: "12121212-3434-5656-7878-909090909090",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      // Initial restore で snapshot が entry.parsed に反映済み。
      expect(h.configs[0]!.sandbox).toBe("danger-full-access");

      // Crash → auto-restart。entry.parsed の値がそのまま carry over。
      h.children[0]!.exit();
      expect(h.configs[1]!.sandbox).toBe("danger-full-access");
      expect(h.configs[1]!.network_access).toBe(true);
    });

    it("rollback 経路は reset 前に apply 済みの entry.parsed を維持", () => {
      // fresh spawn 失敗 → rollback で旧 session_id で再起動、entry.parsed の
      // snapshot 適用値 (danger-full-access) はそのまま残る。
      const h = harness({ launchThrowsOnCall: 2, exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_session_id: "34343434-5656-7878-9090-121212121212",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      h.sup.handleResetSession({
        agent_id: codexSpawn.agent_id,
        mode: "new",
        request_id: "rs_rollback_pin",
        previous_session_id: "sess-old-rollback",
        resume_snapshot: {},
      });
      h.children[0]!.exit();
      // rollback launch = 3 件目 (2 件目は throw)。
      expect(h.configs.length).toBe(2);
      // reset で {} snapshot により default 降格した値が保持される。
      expect(h.configs[1]!.sandbox).toBe("workspace-write");
      expect(h.configs[1]!.network_access).toBe(false);
    });
  });

  // 藤 R2 追補: switch/reset で payload.resume_snapshot が present だが
  // 非 object (validate=null) の場合、entry.parsed の旧 privileged 値を
  // 決して継承しない (旧 danger 保持禁止)。
  describe("whole-malformed resume_snapshot: switch は fail-loud、reset は safe-default 降格 (藤 R2)", () => {
    it("handleSwitchSession: payload.resume_snapshot が string (non-object) → #fail(error) + kill/relaunch なし + F4 lock 変化なし", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_session_id: "aaaa1111-1111-1111-1111-111111111111",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });
      const kills0 = h.children[0]!.kills;

      h.sup.handleSwitchSession({
        agent_id: codexSpawn.agent_id,
        resume_session_id: "bbbb2222-2222-2222-2222-222222222222",
        resume_snapshot: "not-a-map",
      });

      // #fail(error) が sendResult に届く。子 process は kill されない
      // (旧 danger を継承した fresh を絶対に起動しない)。
      expect(h.results.at(-1)).toMatchObject({
        ok: false,
        reason: "error",
        agent_id: codexSpawn.agent_id,
      });
      expect(h.children[0]!.kills).toBe(kills0);
      expect(h.children.length).toBe(1);
    });

    it("handleSwitchSession: payload.resume_snapshot が array (non-object) → 同様に fail-loud", () => {
      const h = harness({ exists: true });
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_session_id: "aaaa3333-3333-3333-3333-333333333333",
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });

      h.sup.handleSwitchSession({
        agent_id: codexSpawn.agent_id,
        resume_session_id: "bbbb4444-4444-4444-4444-444444444444",
        resume_snapshot: [1, 2],
      });

      expect(h.results.at(-1)).toMatchObject({
        ok: false,
        reason: "error",
      });
      expect(h.children.length).toBe(1);
    });

    it("handleResetSession: payload.resume_snapshot が非 object → safe-default relaunch (旧 danger を継承しない)", () => {
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });

      h.sup.handleResetSession({
        agent_id: codexSpawn.agent_id,
        mode: "new",
        request_id: "rs_malformed_reset",
        previous_session_id: "sess-prev",
        resume_snapshot: "not-a-map",
      });
      h.children[0]!.exit();

      // fresh relaunch 発火 (=2 件目)、safe engine default (旧 danger 破棄)。
      expect(h.configs.length).toBe(2);
      expect(h.configs[1]!.sandbox).toBe("workspace-write");
      expect(h.configs[1]!.network_access).toBe(false);
    });

    it("handleResetSession: individual field malformed の integration も safe-default 降格を pin (藤 R3)", () => {
      // Whole-malformed でなく個別 field malformed (sanitize が {} を返す)
      // 場合も同じ経路。resume_snapshot.ts の pure helper 側でも pin 済みだが、
      // handler 経由の integration でも pin する。
      const h = harness();
      h.sup.handleSpawn({
        ...codexSpawn,
        resume_snapshot: {
          sandbox: "danger-full-access",
          network_access: true,
        },
      });

      h.sup.handleResetSession({
        agent_id: codexSpawn.agent_id,
        mode: "new",
        request_id: "rs_indiv_malformed",
        previous_session_id: "sess-prev",
        resume_snapshot: {
          sandbox: "hacked", // enum 不一致 → drop
          network_access: "yes", // boolean 不一致 → drop
        },
      });
      h.children[0]!.exit();

      expect(h.configs.length).toBe(2);
      expect(h.configs[1]!.sandbox).toBe("workspace-write");
      expect(h.configs[1]!.network_access).toBe(false);
    });
  });
});

describe("Supervisor startup settings", () => {
  it("uses the configured fallback URL and context work budget", () => {
    const h = harness({ wrapperServerUrl: "ws://other/wrapper", contextWorkBudgetPercent: 75 });
    const { server_url, ...request } = spawnMsg;
    h.sup.handleSpawn(request);
    expect(h.configs[0]).toMatchObject({ server_url: "ws://other/wrapper", context_work_budget_percent: 75 });
  });

  it.each(["pro", "prolite", "promax"] as const)(
    "codexChatgptPlan %s を以降の codex spawn の WrapperConfig に載せる",
    (plan) => {
      const h = harness({ cwdAllowlist: ["/cwd"], codex: { codexAuthMode: "chatgpt", codexChatgptPlan: plan } });
      h.sup.handleSpawn({ ...spawnMsg, cwd: "/cwd", engine: "codex" });
      expect(h.configs.at(-1)?.codex_chatgpt_plan).toBe(plan);
      expect(h.configs.at(-1)?.codex_auth_mode).toBe("chatgpt");
    },
  );

  it("omits the internal-subagent override from an unconfigured launch", () => {
    const h = harness({ cwdAllowlist: ["/cwd"] });
    h.sup.handleSpawn({ ...spawnMsg, cwd: "/cwd", engine: "codex" });
    expect(h.configs).toHaveLength(1);
    expect(h.configs[0]).not.toHaveProperty("codex_internal_subagents");
  });

  it.each([false, true])("passes the startup internal-subagent setting %s", enabled => {
    const h = harness({ codex: { codexInternalSubagents: enabled } });
    h.sup.handleSpawn({ ...spawnMsg, engine: "codex" });
    expect(h.configs[0]?.codex_internal_subagents).toBe(enabled);
  });
  it("getClaudeEngineCatalog が返す catalog を claude spawn の WrapperConfig に載せる (ADR-0039 F9)", () => {
    const catalog = [
      { value: "sonnet", display_name: "Sonnet", description: "" },
      { value: "haiku", display_name: "Haiku", description: "" },
    ];
    const h = harness({
      cwdAllowlist: ["/cwd"],
      getClaudeEngineCatalog: () => catalog,
    });
    h.sup.handleSpawn({ ...spawnMsg, cwd: "/cwd", engine: "claude-code" });
    expect(h.configs.at(-1)?.claude_engine_catalog).toEqual(catalog);
  });

  it("getClaudeEngineCatalog が null / 空を返したら WrapperConfig に載せない (bootstrap 経路)", () => {
    const empties: Array<WrapperConfig["claude_engine_catalog"] | null> = [
      null,
      undefined,
      [],
    ];
    for (const empty of empties) {
      const h = harness({
        cwdAllowlist: ["/cwd"],
        getClaudeEngineCatalog: () => empty,
      });
      h.sup.handleSpawn({ ...spawnMsg, cwd: "/cwd", engine: "claude-code" });
      expect(h.configs.at(-1)?.claude_engine_catalog).toBeUndefined();
    }
  });

  it("codex spawn では claude_engine_catalog を無視する (engine 分離)", () => {
    const catalog = [
      { value: "sonnet", display_name: "Sonnet", description: "" },
    ];
    const h = harness({
      cwdAllowlist: ["/cwd"],
      getClaudeEngineCatalog: () => catalog,
    });
    h.sup.handleSpawn({ ...spawnMsg, cwd: "/cwd", engine: "codex" });
    expect(h.configs.at(-1)?.claude_engine_catalog).toBeUndefined();
  });

  it("relays the cached live Codex catalog to codex spawns only (issue #1560)", () => {
    const catalog = [{ value: "gpt-live-a", display_name: "Live A" }];
    const h = harness({
      cwdAllowlist: ["/cwd"],
      codex: { codexAuthMode: "chatgpt", codexChatgptPlan: "plus" },
      getCodexEngineCatalog: () => catalog,
    });
    h.sup.handleSpawn({ ...spawnMsg, cwd: "/cwd", engine: "codex" });
    expect(h.configs.at(-1)?.codex_engine_catalog).toEqual(catalog);
    h.sup.handleSpawn({ ...spawnMsg, agent_id: "lab-pc-1.claude-b", cwd: "/cwd", engine: "claude-code" });
    expect(h.configs.at(-1)?.codex_engine_catalog).toBeUndefined();
  });

  it("leaves codex_engine_catalog unset without a live Codex catalog (issue #1560)", () => {
    for (const empty of [null, undefined, []]) {
      const h = harness({ cwdAllowlist: ["/cwd"], getCodexEngineCatalog: () => empty });
      h.sup.handleSpawn({ ...spawnMsg, cwd: "/cwd", engine: "codex" });
      expect(h.configs.at(-1)).not.toHaveProperty("codex_engine_catalog");
    }
  });
});

// Phase-23 (ADR-0014 F1 追補「P1 pair-aware apply」, 藤 R2 must-fix
// integration coverage). resume_snapshot.test.ts の pure helper unit test
// では applyResumeSnapshot が ParsedSpawn を正しく mutate することしか pin
// できず、各 handler が **applyResumeSnapshot 呼び出し → ParsedSpawn 更新
// → resolveWrapperConfig で config.model_source / effort_source へ
// passthrough** の全経路を carry する保証がない。以下では代表経路
// (initial restore / live switch / reset) と Codex/Claude engine 対称性
// を config レベルで確認する。crash/rollback の経路継承は phase-22 P0
// 系 test で既に entry.parsed を carry すること (ChildEntry.parsed のみ
// 参照する #relaunch / #rollback の code path 単純性) が pin されており、
// P1 field も同じ carry を辿るため P1 独立 test は追加しない。
describe("Supervisor P1 pair-aware apply integration (phase-23)", () => {
  const codexResumeMsg = {
    ...spawnMsg,
    engine: "codex",
    resume_session_id: "22222222-3333-4444-5555-666666666666",
  };
  const claudeResumeMsg = {
    ...spawnMsg,
    engine: "claude-code",
    resume_session_id: "33333333-4444-5555-6666-777777777777",
  };

  it("initial restore (Codex): Case 3 explicit source を config.model_source / effort_source へ passthrough", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({
      ...codexResumeMsg,
      resume_snapshot: {
        model: "gpt-5.6-sol",
        model_source: "launch",
        effort: "high",
        effort_source: "config",
        sandbox: "workspace-write",
      },
    });
    const cfg = h.configs[0]!;
    expect(cfg.model).toBe("gpt-5.6-sol");
    expect(cfg.model_source).toBe("launch");
    expect(cfg.effort).toBe("high");
    expect(cfg.effort_source).toBe("config");
  });

  it("initial restore (Codex): Case 2 (source=default) は config へ載らない (SDK 委任)", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({
      ...codexResumeMsg,
      resume_snapshot: {
        model: "gpt-5.6-terra",
        model_source: "default",
        effort: "medium",
        effort_source: "default",
      },
    });
    const cfg = h.configs[0]!;
    // Case 2: value + source=default → pair 全体 unset。config.model /
    // config.model_source どちらも undefined (前回 SDK 側 default を委任
    // していたため、次回も explicit pin せず SDK に再選択させる)。
    expect(cfg.model).toBeUndefined();
    expect(cfg.model_source).toBeUndefined();
    expect(cfg.effort).toBeUndefined();
    expect(cfg.effort_source).toBeUndefined();
    // Phase-23 dogfood 回帰対策 (ADR-0014 F1 追補 P1「launch pin vs display
    // hint」): Case 2 で config には載らないが、config.resume_snapshot には
    // sanitize 通過後の (value, source="default") ペアが保持されており、
    // wrapper 側は これを display / catalog resolve hint として consume する。
    expect(cfg.resume_snapshot).toEqual({
      model: "gpt-5.6-terra",
      model_source: "default",
      effort: "medium",
      effort_source: "default",
    });
  });

  it("initial restore (Codex): Case 4 legacy (value only) は config.*_source='config' で届く", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({
      ...codexResumeMsg,
      // source tracking 導入前の DETS record を模す
      resume_snapshot: { model: "gpt-5.5", effort: "low" },
    });
    const cfg = h.configs[0]!;
    expect(cfg.model).toBe("gpt-5.5");
    expect(cfg.model_source).toBe("config");
    expect(cfg.effort).toBe("low");
    expect(cfg.effort_source).toBe("config");
  });

  it("initial restore (Claude): Case 3 対称性 pin", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({
      ...claudeResumeMsg,
      resume_snapshot: {
        model: "opus[1m]",
        model_source: "env",
        effort: "high",
        effort_source: "config",
        permission_mode: "bypassPermissions",
      },
    });
    const cfg = h.configs[0]!;
    expect(cfg.model).toBe("opus[1m]");
    expect(cfg.model_source).toBe("env");
    expect(cfg.effort).toBe("high");
    expect(cfg.effort_source).toBe("config");
    expect(cfg.permission_mode).toBe("bypassPermissions");
  });

  it("live switch (Codex): payload.resume_snapshot の P1 pair が relaunched child の config に届く", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({
      ...codexResumeMsg,
      resume_snapshot: {
        model: "gpt-5.6-sol",
        model_source: "launch",
        effort: "high",
        effort_source: "launch",
      },
    });
    h.sup.handleSwitchSession({
      version: "0",
      agent_id: codexResumeMsg.agent_id,
      resume_session_id: "44444444-5555-6666-7777-888888888888",
      resume_snapshot: {
        model: "gpt-5.6-terra",
        model_source: "config",
        effort: "medium",
        effort_source: "config",
      },
    });
    h.children[0]!.exit();
    // relaunched child = configs[1]
    const cfg = h.configs[1]!;
    expect(cfg.model).toBe("gpt-5.6-terra");
    expect(cfg.model_source).toBe("config");
    expect(cfg.effort).toBe("medium");
    expect(cfg.effort_source).toBe("config");
  });

  it("reset_session (Claude): payload.resume_snapshot の P1 pair が fresh relaunch config に届く", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn(claudeResumeMsg);
    h.sup.handleResetSession({
      agent_id: claudeResumeMsg.agent_id,
      mode: "new",
      request_id: "rs_p1",
      previous_session_id: claudeResumeMsg.resume_session_id,
      resume_snapshot: {
        model: "opus[1m]",
        model_source: "launch",
        effort: "max",
        effort_source: "launch",
      },
    });
    h.children[0]!.exit();
    const cfg = h.configs[1]!;
    expect(cfg.model).toBe("opus[1m]");
    expect(cfg.model_source).toBe("launch");
    expect(cfg.effort).toBe("max");
    expect(cfg.effort_source).toBe("launch");
    // fresh: resume_session_id は stripped
    expect(h.resumes[1]).toBeUndefined();
  });

  it("fresh spawn (no resume) では payload.resume_snapshot に P1 pair が載っていても config へは apply されない (P0/P1 共通の apply しない semantics)", () => {
    const h = harness();
    // fresh spawn (resume_session_id 未指定) に snapshot を混ぜる (ill-typed
    // 使用だが sanitize を通れば passthrough される)。
    h.sup.handleSpawn({
      ...spawnMsg,
      engine: "codex",
      resume_snapshot: {
        model: "gpt-5.6-sol",
        model_source: "launch",
      },
    });
    const cfg = h.configs[0]!;
    // config.resume_snapshot には drift 表示用に届くが (Phase 22 semantics)、
    // config.model / config.model_source は fresh spawn の空の parsed のまま
    // (applyResumeSnapshot が呼ばれない経路)。
    expect(cfg.model).toBeUndefined();
    expect(cfg.model_source).toBeUndefined();
    expect(cfg.resume_snapshot).toEqual({
      model: "gpt-5.6-sol",
      model_source: "launch",
    });
  });
});

// phase-27 (#150): the session-transition correlation id must survive every
// hop the runner owns — into the wrapper config, back out on spawn_result,
// and across a switch's relaunch. The server matches a wrapper's join
// against this id, so a dropped or stale value silently costs the agent its
// activity metadata.
describe("Supervisor — session transition 相関子 (#150)", () => {
  const withId = { ...spawnMsg, request_id: "tr-spawn-1" };

  it("spawn 成功の result に request_id を echo する", () => {
    const h = harness();
    h.sup.handleSpawn(withId);
    expect(h.results[0]).toMatchObject({ ok: true, request_id: "tr-spawn-1" });
  });

  it("spawn 失敗の result にも request_id を echo する", () => {
    const h = harness();
    h.sup.handleSpawn({ ...withId, cwd: "/etc" });
    expect(h.results[0]).toMatchObject({
      ok: false,
      reason: "cwd_not_found",
      request_id: "tr-spawn-1",
    });
  });

  it("parseSpawn が弾く payload でも request_id を echo する", () => {
    // parsed が得られない経路でも、server は対象の pending transition を
    // 特定して abort できなければならない。
    const h = harness();
    const { persona: _omit, ...broken } = withId;
    void _omit;
    h.sup.handleSpawn(broken);
    expect(h.results[0]).toMatchObject({
      ok: false,
      reason: "error",
      request_id: "tr-spawn-1",
    });
  });

  it("wrapper config へ transition_id として伝播する", () => {
    const h = harness();
    h.sup.handleSpawn(withId);
    expect(h.configs[0]).toMatchObject({ transition_id: "tr-spawn-1" });
  });

  it("legacy (request_id なし) では config にも result にも載せない", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    expect(h.configs[0]).not.toHaveProperty("transition_id");
    expect(h.results[0]).not.toHaveProperty("request_id");
  });

  it("空文字の request_id は落として wrapper へ渡さない", () => {
    // server は blank を legacy absent ではなく mismatch として扱うため、
    // blank が CAS の迂回経路にならないようにする。
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, request_id: "" });
    expect(h.configs[0]).not.toHaveProperty("transition_id");
  });

  it("switch の relaunch は switch 自身の id を運ぶ", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({
      ...spawnMsg,
      resume_session_id: "11111111-2222-3333-4444-555555555555",
      request_id: "tr-spawn-1",
    });
    h.sup.handleSwitchSession({
      agent_id: spawnMsg.agent_id,
      resume_session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      request_id: "tr-switch-1",
    });
    h.last().exit();
    expect(h.configs[1]).toMatchObject({ transition_id: "tr-switch-1" });
  });

  it("restart の relaunch は restart 自身の id に置き換える", () => {
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, request_id: "tr-spawn-1" });
    h.sup.handleRestart({
      agent_id: spawnMsg.agent_id,
      request_id: "tr-restart-1",
    });
    h.last().exit();
    expect(h.configs[1]).toMatchObject({ transition_id: "tr-restart-1" });
  });

  it("legacy server の request_id なし restart は従来の config を変えない", () => {
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, request_id: "tr-spawn-1" });
    h.sup.handleRestart({ agent_id: spawnMsg.agent_id });
    h.last().exit();
    expect(h.configs[1]).toMatchObject({ transition_id: "tr-spawn-1" });
  });

  it("legacy switch は前回 spawn の stale な id を持ち込まない", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({
      ...spawnMsg,
      resume_session_id: "11111111-2222-3333-4444-555555555555",
      request_id: "tr-spawn-1",
    });
    h.sup.handleSwitchSession({
      agent_id: spawnMsg.agent_id,
      resume_session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    });
    h.last().exit();
    expect(h.configs[1]).not.toHaveProperty("transition_id");
  });

  it("stop による spawn 取消は request_id なしで報告する", () => {
    // 元コマンドの相関子を保持していないため。server 側は CAS 不一致として
    // 破棄し、pending は TTL で回収される (plan の degrade path)。
    const h = harness({ exists: new Promise<boolean>(() => {}) });
    h.sup.handleSpawn({
      ...withId,
      resume_session_id: "11111111-2222-3333-4444-555555555555",
    });
    h.sup.handleStop({ agent_id: spawnMsg.agent_id });
    expect(h.results[0]).toMatchObject({ ok: false, reason: "error" });
    expect(h.results[0]).not.toHaveProperty("request_id");
  });
});

// phase-27 (#150) MF-R3: the fresh session a reset creates belongs to THAT
// reset, so its relaunch must carry the reset's request_id — the server
// matches the fresh wrapper's join against the reset lock it holds, and an
// inherited spawn id would read as a mismatch and suppress the metadata.
describe("Supervisor.handleResetSession — transition 相関子 (#150)", () => {
  it("fresh relaunch は reset の request_id を transition_id として運ぶ", () => {
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, request_id: "tr-spawn-1" });
    h.sup.handleResetSession({
      agent_id: spawnMsg.agent_id,
      mode: "new",
      request_id: "rs-reset-1",
      previous_session_id: "sess-old-xyz",
    });
    h.children[0]!.exit();

    expect(h.configs[1]).toMatchObject({ transition_id: "rs-reset-1" });
  });
});

describe("Codex launch gate on an unusable CODEX_HOME", () => {
  const codexSpawn = { ...spawnMsg, agent_id: "lab-pc-1.codex-a", engine: "codex" };

  it("launches Codex when CODEX_HOME is fine", () => {
    const h = harness({ codexHomeProblem: () => null });
    h.sup.handleSpawn(codexSpawn);
    expect(h.children).toHaveLength(1);
    expect(h.results.at(-1)).toMatchObject({ ok: true });
  });

  it("refuses only Codex spawns, and says why", () => {
    const stderr = vi.spyOn(process.stderr, "write");
    try {
      const h = harness({ codexHomeProblem: () => "CODEX_HOME=/nope does not exist" });
      h.sup.handleSpawn(codexSpawn);
      expect(h.children).toHaveLength(0);
      expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error" });
      expect(stderr.mock.calls.some(([text]) => String(text).includes(
        "runner: codex launch refused for lab-pc-1.codex-a: CODEX_HOME=/nope does not exist"))).toBe(true);
      h.sup.handleSpawn({ ...spawnMsg, agent_id: "lab-pc-1.claude-a", engine: "claude-code" });
      expect(h.children).toHaveLength(1);
      expect(h.results.at(-1)).toMatchObject({ ok: true });
    } finally { stderr.mockRestore(); }
  });

  it("does not crash-loop a Codex wrapper once CODEX_HOME became unusable", () => {
    let problem: string | null = null;
    const h = harness({ codexHomeProblem: () => problem });
    h.sup.handleSpawn(codexSpawn);
    expect(h.children).toHaveLength(1);
    problem = "CODEX_HOME=/gone does not exist";
    h.children[0]!.exit();
    expect(h.children).toHaveLength(1);
    problem = null;
    h.sup.handleSpawn(codexSpawn);
    expect(h.children).toHaveLength(2);
  });

  it("keeps a running Codex wrapper when a restart is refused, and reports it under the restart id", () => {
    let problem: string | null = null;
    const h = harness({ codexHomeProblem: () => problem });
    h.sup.handleSpawn(codexSpawn);
    problem = "CODEX_HOME=/gone does not exist";
    const before = h.results.length;
    h.sup.handleRestart({ agent_id: codexSpawn.agent_id, request_id: "restart-1" });
    expect(h.children[0]!.kills).toBe(0);
    expect(h.results).toHaveLength(before + 1);
    expect(h.results.at(-1)).toMatchObject({
      agent_id: codexSpawn.agent_id, ok: false, reason: "error", request_id: "restart-1",
    });
    // An old server sends no id: the failure is still reported, uncorrelated.
    h.sup.handleRestart({ agent_id: codexSpawn.agent_id });
    expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error" });
    expect(h.results.at(-1)).not.toHaveProperty("request_id");
    // Control: once the problem is gone the same restart proceeds and reports nothing.
    problem = null;
    const after = h.results.length;
    h.sup.handleRestart({ agent_id: codexSpawn.agent_id, request_id: "restart-2" });
    expect(h.children[0]!.kills).toBe(1);
    expect(h.results).toHaveLength(after);
  });

  // No injected check: the default composition reads the process environment.
  it("reads the runner environment when no check is injected", () => {
    const scratch = mkdtempSync(join(tmpdir(), "kaoiro-codex-home-gate-"));
    const later = join(scratch, "later");
    vi.stubEnv("CODEX_HOME", later);
    try {
      const h = harness();
      h.sup.handleSpawn(codexSpawn);
      expect(h.children).toHaveLength(0);
      expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error" });
      // The directory is checked at every launch: creating it needs no restart.
      mkdirSync(later);
      h.sup.handleSpawn(codexSpawn);
      expect(h.children).toHaveLength(1);
      expect(h.results.at(-1)).toMatchObject({ ok: true });
    } finally { vi.unstubAllEnvs(); rmSync(scratch, { recursive: true, force: true }); }
    const ok = harness();
    ok.sup.handleSpawn(codexSpawn);
    expect(ok.children).toHaveLength(1);
  });
});

describe("Supervisor sessions in use", () => {
  const S = "session-s", T = "session-t", U = "session-u";
  const a = { agent_id: spawnMsg.agent_id }, b = { agent_id: "lab-pc-1.claude-b" };
  const refused = { ok: false, reason: "already_running" };
  const live = (session_id: string) => ({ state: "live", session_id });
  const record = (child: FakeChild, state: object | undefined) => {
    const read = state ? { ok: true, record: { version: 1, ...state } }
      : { ok: false, reason: "unreadable" };
    Object.assign(child, { readRecovery: () => read, recovery: read });
  };
  /** Agent a runs with the record `state`. */
  const running = (state?: object, more = {}, options = {}) => {
    const h = harness({ exists: true, ...options });
    h.sup.handleSpawn({ ...spawnMsg, ...more });
    record(h.children[0]!, state);
    return h;
  };
  const start = (h: ReturnType<typeof harness>, session: string, id = b.agent_id) => {
    h.sup.handleSpawn({ ...spawnMsg, agent_id: id, resume_session_id: session });
    return h.results.at(-1);
  };
  const reset = { ...a, request_id: "r", mode: "new", previous_session_id: S };

  it.each([
    { state: "unbound", candidate_id: S }, live(S),
    { state: "blocked", reason: "watchdog", session_id: S },
  ])("refuses to start on, or switch to, the session recorded as $state", (state) => {
    const h = running(state);
    expect(start(h, S)).toMatchObject(refused);
    h.sup.handleSpawn({ ...spawnMsg, ...b });
    h.sup.handleSwitchSession({ ...b, resume_session_id: S, request_id: "sw" });
    expect(h.results.at(-1)).toMatchObject({ ...refused, ...b, request_id: "sw" });
    expect(h.children.map((child) => child.kills)).toEqual([0, 0]);
  });

  it.each([undefined, { state: "initial" }, { state: "unbound" }, live(T)])(
    "does not hold a session for the record %j", (state) => {
      expect(start(running(state), S)).toMatchObject({ ok: true });
    });

  it("looks at every other agent, not only at the first", () => {
    const h = running(live(T));
    h.sup.handleSpawn({ ...spawnMsg, ...b });
    record(h.children[1]!, live(S));
    expect(start(h, S, "lab-pc-1.c")).toMatchObject(refused);
  });

  it("follows the record when it names another session", () => {
    const h = running(live(S));
    expect(start(h, S)).toMatchObject(refused);
    record(h.children[0]!, live(T));
    expect(start(h, T)).toMatchObject(refused);
    expect(start(h, S)).toMatchObject({ ok: true });
  });

  it.each(["stop", "reset"])("holds the session until the process has ended after a %s", (how) => {
    const h = running(live(S));
    if (how === "stop") h.sup.handleStop(a); else h.sup.handleResetSession(reset);
    expect(start(h, S)).toMatchObject(refused);
    h.children[0]!.exit();
    expect(start(h, S)).toMatchObject({ ok: true });
  });

  it.each([undefined, { state: "initial" }, live(T)])(
    "holds both sessions while a switch waits, with the record %j", (state) => {
      const h = running(state, { resume_session_id: S });
      h.sup.handleSwitchSession({ ...a, resume_session_id: "replaced" });
      h.sup.handleSwitchSession({ ...a, resume_session_id: U });
      for (const session of [S, U]) expect(start(h, session)).toMatchObject(refused);
      h.children[0]!.exit();
      expect(start(h, U)).toMatchObject(refused);
      expect(start(h, S)).toMatchObject({ ok: true });
      expect(start(h, "replaced", "lab-pc-1.c")).toMatchObject({ ok: true });
    });

  it("does not switch if another agent took the session before the old process ended", () => {
    const h = running();
    h.sup.handleSpawn({ ...spawnMsg, ...b });
    h.sup.handleSwitchSession({ ...a, resume_session_id: S, request_id: "sw" });
    record(h.children[1]!, live(S));
    h.children[0]!.exit();
    expect(h.resumes).toEqual([undefined, undefined]);
    expect(h.results.at(-1)).toMatchObject({ ...refused, ...a, request_id: "sw" });
    expect(start(h, T, a.agent_id)).toMatchObject({ ok: true });
  });

  it("does not roll back to a session that another agent took", () => {
    const h = running(live(S), {}, { launchThrowsOnCall: 3 });
    h.sup.handleResetSession(reset);
    record(h.children[0]!, live(T));
    expect(start(h, S)).toMatchObject({ ok: true });
    h.children[0]!.exit();
    expect(h.resumes).toEqual([undefined, S]);
    expect(h.resetResults).toMatchObject([{ ok: false, reason: "rollback_failed" }]);
  });

  it("refuses a switch while a reset waits, and holds nothing for it", () => {
    const h = running(live(S));
    h.sup.handleResetSession(reset);
    h.sup.handleSwitchSession({ ...a, resume_session_id: U, request_id: "sw" });
    expect(h.results.at(-1)).toMatchObject(
      { ...a, ok: false, reason: "error", request_id: "sw" });
    h.children[0]!.exit();
    expect(h.resetResults).toMatchObject([{ ok: true, request_id: "r" }]);
    expect(start(h, U)).toMatchObject({ ok: true });
    expect(h.resumes).toEqual([undefined, undefined, U]);
  });

  it("does not recover onto the session of a freshly started agent", () => {
    const h = running(live(S));
    h.sup.handleSpawn({ ...spawnMsg, ...b });
    record(h.children[1]!, { state: "unbound", candidate_id: S });
    h.children[1]!.exit();
    expect(h.children).toHaveLength(2);
  });

  it("lets an agent switch to, and be restored on, its own session", () => {
    const h = running(live(S));
    h.sup.handleSwitchSession({ ...a, resume_session_id: S });
    h.children[0]!.exit();
    h.sup.handleStop(a);
    h.children[1]!.exit();
    expect(start(h, S, a.agent_id)).toMatchObject({ ok: true });
    expect(h.resumes).toEqual([undefined, S, S]);
  });
});

describe("Supervisor launch-owned recovery", () => {
  const live = (session_id: string) => ({ ok: true as const, record: { version: 1 as const, state: "live" as const, session_id } });
  const unbound = (candidate_id?: string) => ({ ok: true as const, record: { version: 1 as const, state: "unbound" as const, ...(candidate_id ? { candidate_id } : {}) } });
  it("passes Muse persona evidence only for the recorded recovery ID", () => {
    const h = harness();
    h.sup.handleSpawn({ ...spawnMsg, engine: "muse" });
    Object.assign(h.children[0]!, { recovery: { ok: true, record: {
      version: 1, state: "live", session_id: "session-a", muse_persona_delivered: true,
    } } });
    h.children[0]!.exit();
    expect(h.resumes[1]).toBe("session-a");
    expect(h.configs[1]!.muse_persona_delivered).toBe(true);
    Object.assign(h.children[1]!, { recovery: { ok: true, record: {
      version: 1, state: "initial",
    } } });
    h.children[1]!.exit();
    expect(h.configs[2]!.muse_persona_delivered).toBe(true);
    Object.assign(h.children[2]!, { recovery: { ok: true, record: {
      version: 1, state: "live", session_id: "session-a",
    } } });
    h.children[2]!.exit();
    expect(h.configs[3]!.muse_persona_delivered).toBeUndefined();
  });

  it.each([false, "true", 1, null, undefined])(
    "treats non-true Muse persona evidence as unknown: %j", (value) => {
      const h = harness();
      h.sup.handleSpawn({ ...spawnMsg, engine: "muse" });
      Object.assign(h.children[0]!, { recovery: { ok: true, record: {
        version: 1, state: "live", session_id: "session-a",
        ...(value === undefined ? {} : { muse_persona_delivered: value }),
      } } });
      h.children[0]!.exit();
      expect(h.resumes[1]).toBe("session-a");
      expect(h.configs[1]!.muse_persona_delivered).toBeUndefined();
    },
  );

  it("does not reuse Muse persona evidence after an explicit same-session switch", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({ ...spawnMsg, engine: "muse" });
    Object.assign(h.children[0]!, { recovery: { ok: true, record: {
      version: 1, state: "live", session_id: "session-a", muse_persona_delivered: true,
    } } });
    h.children[0]!.exit();
    expect(h.configs[1]!.muse_persona_delivered).toBe(true);
    h.sup.handleSwitchSession({ agent_id: spawnMsg.agent_id, resume_session_id: "session-a" });
    h.children[1]!.exit();
    expect(h.configs[2]!.muse_persona_delivered).toBeUndefined();
    Object.assign(h.children[2]!, { recovery: { ok: true, record: {
      version: 1, state: "initial",
    } } });
    h.children[2]!.exit();
    expect(h.configs[3]!.muse_persona_delivered).toBeUndefined();
  });

  it.each([false, true])(
    "clears Muse persona evidence on reset and rollback: rollback=%s", (rollback) => {
      const h = harness({ exists: true, ...(rollback && { launchThrowsOnCall: 3 }) });
      h.sup.handleSpawn({ ...spawnMsg, engine: "muse" });
      Object.assign(h.children[0]!, { recovery: { ok: true, record: {
        version: 1, state: "live", session_id: "session-a", muse_persona_delivered: true,
      } } });
      h.children[0]!.exit();
      expect(h.configs[1]!.muse_persona_delivered).toBe(true);
      h.sup.handleResetSession({ agent_id: spawnMsg.agent_id, mode: "new",
        request_id: "reset-persona", previous_session_id: "session-a" });
      h.children[1]!.exit();
      expect(h.resumes[2]).toBe(rollback ? "session-a" : undefined);
      expect(h.configs[2]!.muse_persona_delivered).toBeUndefined();
      Object.assign(h.children[2]!, { recovery: { ok: true, record: {
        version: 1, state: "initial",
      } } });
      h.children[2]!.exit();
      expect(h.configs[3]!.muse_persona_delivered).toBeUndefined();
    },
  );

  it("does not accept an ID-less record as Muse persona evidence", () => {
    const h = harness({ exists: true });
    h.sup.handleSpawn({ ...spawnMsg, engine: "muse", resume_session_id: "session-a" });
    Object.assign(h.children[0]!, { recovery: { ok: true, record: {
      version: 1, state: "initial", muse_persona_delivered: true,
    } } });
    h.children[0]!.exit();
    expect(h.resumes[1]).toBe("session-a");
    expect(h.configs[1]!.muse_persona_delivered).toBeUndefined();
  });

  it("ignores Muse persona evidence on another engine", () => {
    const h = harness();
    h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { recovery: { ok: true, record: {
      version: 1, state: "live", session_id: "session-a", muse_persona_delivered: true,
    } } });
    h.children[0]!.exit();
    expect(h.resumes[1]).toBe("session-a");
    expect(h.configs[1]!.muse_persona_delivered).toBeUndefined();
  });

  it("resumes a first-turn candidate, then permits fresh only after candidate clear", () => {
    const h = harness(); h.sup.handleSpawn({ ...spawnMsg, initial_prompt: "once" });
    Object.assign(h.children[0]!, { recovery: unbound("first-turn") }); h.children[0]!.exit();
    expect(h.resumes).toEqual([undefined, "first-turn"]);
    expect(h.configs[1]!.recovery_resume_kind).toBe("candidate");
    expect(h.prompts).toEqual(["once", undefined]);
    Object.assign(h.children[1]!, { recovery: unbound() }); h.children[1]!.exit();
    expect(h.resumes).toEqual([undefined, "first-turn", undefined]);
    expect(h.configs[2]!.recovery_resume_kind).toBeUndefined();
    expect(h.prompts[2]).toBeUndefined();
  });
  it("resumes confirmed live strictly and ignores the previous child's late exit", () => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { recovery: live("current") }); h.children[0]!.exit();
    expect(h.resumes).toEqual([undefined, "current"]);
    expect(h.configs[1]!.recovery_resume_kind).toBeUndefined();
    h.children[0]!.exit(); expect(h.resumes).toHaveLength(2);
  });
  it.each(["initial", "unbound", "live"])("prioritizes wrapper exit 79 over stale %s", state => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { exitCode: 79, recovery: { ok: true, record: { version: 1, state, session_id: "stale" } } });
    h.children[0]!.exit(); expect(h.resumes).toHaveLength(1);
    h.sup.handleRestart({ agent_id: spawnMsg.agent_id }); expect(h.children[0]!.kills).toBe(0);
  });
  it.each([{ ok: false, reason: "unreadable" }, { ok: false, reason: "invalid" }, { ok: true, record: { version: 1, state: "blocked", reason: "watchdog" } }])("keeps a restart-refused child for preflight %j", snapshot => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { readRecovery: () => snapshot });
    h.sup.handleRestart({ agent_id: spawnMsg.agent_id, request_id: "restart-refused" });
    expect(h.children[0]!.kills).toBe(0); expect(h.resumes).toHaveLength(1);
    expect(h.results.at(-1)).toMatchObject({ ok: false, reason: "error", request_id: "restart-refused" });
    h.sup.handleStop({ agent_id: spawnMsg.agent_id }); expect(h.children[0]!.kills).toBe(1);
  });
  it("reports a post-kill restart refusal with its request id and removes entry", () => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { readRecovery: () => live("current") });
    h.sup.handleRestart({ agent_id: spawnMsg.agent_id, request_id: "restart-after-kill" });
    expect(h.children[0]!.kills).toBe(1);
    Object.assign(h.children[0]!, { exitCode: 79, recovery: live("current") }); h.children[0]!.exit();
    expect(h.results.at(-1)).toMatchObject({ ok: false, request_id: "restart-after-kill" });
    expect(h.resumes).toHaveLength(1);
    h.sup.handleStop({ agent_id: spawnMsg.agent_id }); expect(h.children[0]!.kills).toBe(1);
  });
  it("preserves candidate target/kind through a replacement's initial crash", () => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { recovery: unbound("candidate") }); h.children[0]!.exit();
    Object.assign(h.children[1]!, { recovery: { ok: true, record: { version: 1, state: "initial" } } }); h.children[1]!.exit();
    expect(h.resumes[2]).toBe("candidate"); expect(h.configs[2]!.recovery_resume_kind).toBe("candidate");
  });
  it("never lets another agent's candidate take a held resume lock", () => {
    const h = harness(); h.sup.handleSpawn(spawnMsg); h.sup.handleSpawn({ ...spawnMsg, agent_id: "lab-pc-1.other" });
    Object.assign(h.children[0]!, { recovery: unbound("shared") }); h.children[0]!.exit();
    Object.assign(h.children[1]!, { recovery: unbound("shared") }); h.children[1]!.exit();
    expect(h.resumes).toHaveLength(3);
  });
  const abandoned = [live("abandoned-live"), unbound("abandoned-candidate"),
    { ok: true, record: { version: 1, state: "blocked", reason: "watchdog" } },
    { ok: false, reason: "unreadable" }, undefined];
  it.each(abandoned)("explicit switch overrides the abandoned checkpoint %j", snapshot => {
    const h = harness({ exists: true }); h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { recovery: snapshot, exitCode: 79 });
    h.sup.handleSwitchSession({ agent_id: spawnMsg.agent_id, resume_session_id: "operator-target" });
    expect(h.children[0]!.kills).toBe(1); h.children[0]!.exit();
    expect(h.resumes).toEqual([undefined, "operator-target"]);
    expect(h.configs[1]!.recovery_resume_kind).toBeUndefined();
  });
  it.each(abandoned)("explicit reset stays fresh despite the abandoned checkpoint %j", snapshot => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { recovery: snapshot, exitCode: 79 });
    h.sup.handleResetSession({ agent_id: spawnMsg.agent_id, request_id: "operator-reset", mode: "new" });
    expect(h.children[0]!.kills).toBe(1); h.children[0]!.exit();
    expect(h.resumes).toEqual([undefined, undefined]);
    expect(h.configs[1]!.recovery_resume_kind).toBeUndefined();
    Object.assign(h.children[1]!, { recovery: unbound("reset-current") }); h.children[1]!.exit();
    expect(h.resumes[2]).toBe("reset-current");
  });
  it("plain restart uses the final live checkpoint instead of its preflight id", () => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    Object.assign(h.children[0]!, { readRecovery: () => live("preflight"), recovery: live("last-live") });
    h.sup.handleRestart({ agent_id: spawnMsg.agent_id, request_id: "plain-restart" }); h.children[0]!.exit();
    expect(h.resumes).toEqual([undefined, "last-live"]);
    expect(h.configs[1]!.recovery_resume_kind).toBeUndefined();
  });
  it.each(["initial", "unbound"])("retains a strict expected target through %s", state => {
    const h = harness({ exists: true }); h.sup.handleSpawn({ ...spawnMsg, resume_session_id: "expected" });
    Object.assign(h.children[0]!, { recovery: { ok: true, record: { version: 1, state } } }); h.children[0]!.exit();
    expect(h.resumes).toEqual(["expected", "expected"]);
    expect(h.configs[1]!.recovery_resume_kind).toBeUndefined();
  });
  it("caps candidate retries and diagnoses the last launch target", () => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (let i = 0; i <= MAX_RESTARTS; i++) {
        Object.assign(h.children[i]!, { recovery: unbound("candidate"), recoveryTarget: { expected: i > 0, kind: i > 0 ? "candidate" : "strict" } });
        h.children[i]!.exit();
      }
      expect(h.resumes).toHaveLength(MAX_RESTARTS + 1);
      expect(diagnostic.mock.calls.map(c => c[0]).join("")).toContain("checkpoint=unbound expected=true candidate=true kind=candidate; leaving down");
    } finally { diagnostic.mockRestore(); }
  });

  it("diagnoses the finite block reason at restart preflight and final exit", () => {
    const h = harness(); h.sup.handleSpawn(spawnMsg);
    const blocked = { ok: true, record: { version: 1, state: "blocked", reason: "watchdog" } };
    Object.assign(h.children[0]!, { readRecovery: () => blocked, recovery: blocked });
    const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      h.sup.handleRestart({ agent_id: spawnMsg.agent_id, request_id: "blocked-reason" }); h.children[0]!.exit();
      expect(diagnostic.mock.calls.map(c => String(c[0])).filter(line => line.includes("checkpoint=blocked:watchdog"))).toHaveLength(2);
    } finally { diagnostic.mockRestore(); }
  });

});

describe("Muse reset effort", () => {
  const catalog = () => [{ value: "muse-spark-1.2", display_name: "Spark",
    effort_levels: ["low"] }];
  const spawn = { ...spawnMsg, agent_id: "lab-pc-1.muse", engine: "muse",
    model: "muse-spark-1.2", effort: "low" };
  const snapshot = { model: "muse-spark-1.2", model_source: "launch" };
  const reset = { agent_id: spawn.agent_id, mode: "new", request_id: "reset",
    previous_session_id: "old", resume_snapshot: snapshot };

  it("carries the delivered effort through repeated resets", () => {
    const h = harness({ getMuseCatalog: catalog });
    h.sup.handleSpawn(spawn);
    h.sup.handleResetSession(reset);
    h.children[0]!.exit();
    expect(h.configs[1]).toMatchObject({
      model: spawn.model, effort: "low", effort_source: "launch",
    });
    h.sup.handleResetSession({ ...reset, request_id: "reset-2" });
    h.children[1]!.exit();
    expect(h.configs[2]).toMatchObject({
      model: spawn.model, effort: "low", effort_source: "launch",
    });
    h.sup.stopAll();
  });

  it.each([
    ["different model", { model: "other", model_source: "launch" }],
    ["default model", {}],
  ])("does not carry effort to a %s", (_name, nextSnapshot) => {
    const h = harness({ getMuseCatalog: catalog });
    h.sup.handleSpawn(spawn);
    h.sup.handleResetSession({ ...reset, resume_snapshot: nextSnapshot });
    h.children[0]!.exit();
    expect(h.configs[1]!.effort).toBeUndefined();
    h.sup.stopAll();
  });

  it.each(["resume", "fresh-restore"])(
    "does not revive effort withheld by %s", (kind) => {
      const h = harness({ getMuseCatalog: catalog, exists: true });
      h.sup.handleSpawn({ ...spawn,
        ...(kind === "resume" ? { resume_session_id: "old" } :
          { apply_resume_snapshot: true }),
        resume_snapshot: { ...snapshot, effort: "low",
          effort_source: "launch" },
      });
      expect(h.configs[0]!.effort).toBeUndefined();
      h.sup.handleResetSession(reset);
      h.children[0]!.exit();
      expect(h.configs[1]!.effort).toBeUndefined();
      h.sup.stopAll();
    },
  );

  it("does not revive effort after a failed reset rolls back", () => {
    const h = harness({ getMuseCatalog: catalog, launchThrowsOnCall: 2 });
    h.sup.handleSpawn(spawn);
    h.sup.handleResetSession(reset);
    h.children[0]!.exit();
    expect(h.resumes[1]).toBe("old");
    expect(h.configs[1]!.effort).toBeUndefined();
    h.sup.handleResetSession({ ...reset, request_id: "reset-2" });
    h.children[1]!.exit();
    expect(h.configs[2]!.effort).toBeUndefined();
    h.sup.stopAll();
  });
});
