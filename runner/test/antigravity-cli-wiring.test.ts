import "../../scripts/test/fixtures/test-isolation.mjs";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerLinkOptions } from "../src/transport.js";
import * as runnerConfig from "../src/config.js";
import { runRunnerCli } from "../src/runner-cli.js";
import type { ManagedChild } from "../src/supervisor.js";
import type { RunnerRegister, WrapperConfig } from "@kaoiro/protocol";

class FakeChild implements ManagedChild {
  readonly #exitListeners: Array<() => void> = [];
  kills = 0;

  on(_event: "exit", listener: () => void): void {
    this.#exitListeners.push(listener);
  }

  kill(): boolean {
    this.kills += 1;
    return true;
  }

  exit(): void {
    for (const listener of [...this.#exitListeners]) listener();
  }
}

class FakeRunnerLink {
  readonly #options: RunnerLinkOptions;
  readonly initialRegister: RunnerRegister;
  readonly updatedRegisters: RunnerRegister[] = [];

  constructor(options: RunnerLinkOptions) {
    this.#options = options;
    this.initialRegister = options.register;
  }

  spawn(payload: unknown): void {
    this.#options.onSpawn?.(payload);
  }

  reset(payload: unknown): void {
    this.#options.onResetSession?.(payload);
  }

  sendSpawnResult = vi.fn();
  sendSessions(): void {}
  sendResetResult(): void {}
  sendStopAgent(): void {}
  sendCatalogResult(): void {}
  updateRegister(register: RunnerRegister): void {
    this.updatedRegisters.push(register);
  }
  close(): void {}
}

function spawnPayload(agentId: string): Record<string, unknown> {
  return {
    version: "0",
    agent_id: agentId,
    persona: { id: "momo", name: "もも", sprite_set: "momo" },
    display_name: "Fixture",
    cwd: ".",
    engine: "antigravity",
  };
}

async function wrapperConfigPath(
  agentId: string,
  searchRoot = tmpdir(),
  beforeCandidateRead?: (base: string) => void,
  readCandidate: (base: string) => string[] = (base) => readdirSync(base),
): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    for (const dir of readdirSync(searchRoot, { withFileTypes: true })) {
      if (!dir.isDirectory() || !dir.name.startsWith("kaoiro-runner-"))
        continue;
      const base = join(searchRoot, dir.name);
      let filename: string | undefined;
      try {
        beforeCandidateRead?.(base);
        filename = readCandidate(base).find(
          (name) => name.startsWith(`${agentId}-`) && name.endsWith(".json"),
        );
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          continue;
        }
        throw error;
      }
      if (filename !== undefined) return join(base, filename);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for wrapper config for ${agentId}`);
}

describe("runner CLI Antigravity config wiring", () => {
  let root: string | undefined;
  let savedAdc: { agy: string | undefined; gac: string | undefined };

  beforeEach(() => {
    savedAdc = {
      agy: process.env.AGY_ADC_AUTH,
      gac: process.env.GOOGLE_APPLICATION_CREDENTIALS,
    };
  });

  afterEach(() => {
    if (savedAdc.agy === undefined) delete process.env.AGY_ADC_AUTH;
    else process.env.AGY_ADC_AUTH = savedAdc.agy;
    if (savedAdc.gac === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc.gac;
    if (root !== undefined) rmSync(root, { force: true, recursive: true });
    root = undefined;
  });

  it.each([
    {
      name: "normal output",
      initial: "agy-cli 1.0.0",
      pad: false,
      expectedInitial: "agy-cli 1.0.0",
    },
    {
      name: "whitespace is trimmed",
      initial: "agy-cli 1.0.0",
      pad: true,
      expectedInitial: "agy-cli 1.0.0",
    },
    {
      name: "empty output is omitted",
      initial: "",
      pad: false,
      expectedInitial: undefined,
    },
    {
      name: "control characters are omitted",
      initial: "agy\nversion",
      pad: false,
      expectedInitial: undefined,
    },
    {
      name: "256 UTF-8 bytes are accepted",
      initial: `${"界".repeat(85)}a`,
      pad: false,
      expectedInitial: `${"界".repeat(85)}a`,
    },
    {
      name: "257 UTF-8 bytes are omitted",
      initial: `${"界".repeat(85)}ab`,
      pad: false,
      expectedInitial: undefined,
    },
    {
      name: "probe failure is omitted",
      initial: "__FAIL__",
      pad: false,
      expectedInitial: undefined,
    },
  ])("sends the $name version on initial register", async (scenario) => {
    root = mkdtempSync(join(tmpdir(), "kaoiro-runner-agy-register-"));
    const executable = join(root, "agy");
    const versionFile = join(root, "version.txt");
    writeFileSync(versionFile, `${scenario.initial}\n`);
    writeFileSync(
      executable,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  value=$(cat "${versionFile}")\n  [ "$value" = "__FAIL__" ] && exit 7\n  ${scenario.pad ? "printf '   '" : ":"}\n  printf '%s' "$value"\n  ${scenario.pad ? "printf '   \\n'" : "printf '\\n'"}\nelse\n  printf 'fixture-model\\tFixture Model\\n'\nfi\n`,
    );
    chmodSync(executable, 0o755);
    const configPath = join(root, "runner.config.json");
    const makeConfig = (budget: number) => ({
      host_id: "runner-register-fixture",
      server_url: "ws://runner.invalid/runner",
      cwd_allowlist: [root],
      capabilities: ["antigravity"],
      context_work_budget_percent: budget,
      antigravity: { cli_path: executable },
    });
    writeFileSync(configPath, JSON.stringify(makeConfig(50)));

    let link: FakeRunnerLink | undefined;
    const runtime = await runRunnerCli(
      {
        resolveCodexAuthMode: async () => "unknown",
        resolveAntigravityCatalog: async () => [],
        createRunnerLink: (_serverUrl, _hostId, options) => {
          link = new FakeRunnerLink(options);
          return link;
        },
        installSignalHandlers: false,
      },
      [configPath],
    );
    try {
      expect(link!.initialRegister.antigravity_cli_version).toBe(scenario.expectedInitial);
    } finally {
      runtime?.close();
    }
  });

  it("omits the version from the initial register when Antigravity is disabled", async () => {
    root = mkdtempSync(join(tmpdir(), "kaoiro-runner-agy-disabled-register-"));
    const configPath = join(root, "runner.config.json");
    const makeConfig = (budget: number) => ({
      host_id: "runner-disabled-fixture",
      server_url: "ws://runner.invalid/runner",
      cwd_allowlist: [root],
      capabilities: ["claude-code"],
      context_work_budget_percent: budget,
    });
    writeFileSync(configPath, JSON.stringify(makeConfig(50)));

    let link: FakeRunnerLink | undefined;
    const resolveAgyVersion = vi.fn(async () => "agy-cli 1.0.0");
    const runtime = await runRunnerCli(
      {
        resolveCodexAuthMode: async () => "unknown",
        resolveAgyVersion,
        createRunnerLink: (_serverUrl, _hostId, options) => {
          link = new FakeRunnerLink(options);
          return link;
        },
        installSignalHandlers: false,
      },
      [configPath],
    );
    try {
      expect(link!.initialRegister.antigravity_cli_version).toBeUndefined();
      expect(resolveAgyVersion).not.toHaveBeenCalled();
    } finally {
      runtime?.close();
    }
  });

  const signIns = ["google-cloud-sign-in", "personal-sign-in"];
  it.each(signIns)("probes and launches fresh and recreated wrappers (%s)", async (auth) => {
    root = mkdtempSync(join(tmpdir(), "kaoiro-runner-agy-cli-"));
    const firstExecutable = join(root, "first agy");
    writeFileSync(
      firstExecutable,
      "#!/bin/sh\nprintf 'fixture-model\\tFixture Model\\n'\n",
    );
    chmodSync(firstExecutable, 0o755);
    const configPath = join(root, "runner.config.json");
    const makeConfig = (cliPath: string) => ({
      host_id: "runner-fixture",
      server_url: "ws://runner.invalid/runner",
      cwd_allowlist: [root],
      capabilities: ["antigravity"],
      antigravity: {
        auth, cli_path: cliPath, probe_timeout_ms: 45_000, max_sandbox: "read-only",
        pre_tool_use_guards: [{ hook_name: "op", command: "/opt/guards/g", self_test_command: "env", self_test_reason_prefix: "op:" }],
      },
    });
    writeFileSync(configPath, JSON.stringify(makeConfig(firstExecutable)));
    const stderr = vi.spyOn(process.stderr, "write");
    const guardWarnings = () => stderr.mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes("`antigravity.pre_tool_use_guards`"));

    const children: FakeChild[] = [];
    const configs: WrapperConfig[] = [];
    let link: FakeRunnerLink | undefined;
    const runtime = await runRunnerCli(
      {
        makeLauncher: () => (_agentId, config) => {
          configs.push(config);
          const child = new FakeChild();
          children.push(child);
          return child;
        },
        createRunnerLink: (_serverUrl, _hostId, options) => {
          link = new FakeRunnerLink(options);
          return link;
        },
        installSignalHandlers: false,
      },
      [configPath],
    );
    expect(runtime).toBeDefined();
    expect(link).toBeDefined();
    const agy = link!.initialRegister.engines!.find(e => e.id === "antigravity");
    expect(agy?.models).toContainEqual({
      value: "fixture-model", display_name: "Fixture Model",
    });

    link!.spawn({ ...spawnPayload("denied"), cwd: root, sandbox: "workspace-write" });
    expect(link!.sendSpawnResult).toHaveBeenLastCalledWith(expect.objectContaining({
      ok: false, reason: "permission_ceiling_conflict",
    }));
    expect(children).toHaveLength(0);
    link!.spawn({ ...spawnPayload("runner-fixture.antigravity-a"), cwd: root, sandbox: "read-only" });
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      max_sandbox: "read-only",
      antigravity_cli_path: firstExecutable,
      antigravity_probe_timeout_ms: 45_000,
    });
    // The old guard list is ignored and reaches no wrapper.
    expect(configs[0]).not.toHaveProperty("antigravity_pre_tool_use_guards");
    expect(guardWarnings()).toHaveLength(0);

    link!.spawn({ ...spawnPayload("runner-fixture.antigravity-b"), cwd: root, sandbox: "read-only" });
    expect(configs[1]).toMatchObject({
      antigravity_cli_path: firstExecutable,
    });

    link!.reset({
      agent_id: "runner-fixture.antigravity-a",
      mode: "new",
      request_id: "reset-at-startup",
      previous_session_id: "old-session",
    });
    expect(children[0]!.kills).toBe(1);
    children[0]!.exit();
    expect(configs[2]).toMatchObject({
      antigravity_cli_path: firstExecutable,
    });
    for (const config of configs) expect(config).not.toHaveProperty("antigravity_pre_tool_use_guards");
    // issue #1340: only the personal sign-in declaration asks for the usage read, on every launch.
    for (const config of configs) {
      if (auth === "personal-sign-in") expect(config.antigravity_usage_read).toBe(true);
      else expect(config).not.toHaveProperty("antigravity_usage_read");
    }
    expect(guardWarnings()).toHaveLength(0);
    stderr.mockRestore();

    runtime!.close();
  });

  it("keeps the startup register and child model declarations through saves, then loads them on restart", async () => {
    root = mkdtempSync(join(tmpdir(), "runner-startup-models-"));
    const path = join(root, "runner.json");
    const extras = (engine: string, generation: string) => [
      { value: engine + "-" + generation, display_name: generation },
    ];
    const write = (generation: string) => writeFileSync(path, JSON.stringify({
      host_id: "fixture", server_url: "ws://runner.invalid/runner", cwd_allowlist: [root],
      capabilities: ["codex", "antigravity"], codex: {
        auth_mode: "apikey", extra_models: extras("codex", generation),
      },
      antigravity: { auth: "google-cloud-sign-in", extra_models: extras("antigravity", generation) },
    }));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const loadConfig = vi.spyOn(runnerConfig, "loadRunnerConfig");
    let link!: FakeRunnerLink;
    const launch = vi.fn((_id: string, _config: WrapperConfig) => new FakeChild());
    const start = (probe: () => Promise<never[]>) => runRunnerCli({
      resolveAgyExecutable: () => ({ ok: true, path: process.execPath }),
      resolveAntigravityCatalog: probe, resolveAgyVersion: async () => null,
      createRunnerLink: (_url, _host, options) => (link = new FakeRunnerLink(options)),
      makeLauncher: () => launch, installSignalHandlers: false,
    }, [path]);
    const checkSnapshot = (generation: string) => {
      for (const engine of ["codex", "antigravity"] as const) {
        const row = link.initialRegister.engines!.find(item => item.id === engine)!;
        expect(row.models).toContainEqual(extras(engine, generation)[0]);
        link.spawn({ ...spawnPayload(engine + "-" + generation), cwd: root, engine });
        expect(launch.mock.lastCall?.[1][`${engine}_extra_models`]).toEqual(extras(engine, generation));
      }
    };
    let runtime;
    try {
      write("first");
      runtime = await start(async () => {
        await Promise.resolve();
        write("while-starting");
        return [];
      });
      const notices = () => stderr.mock.calls.map(([line]) => String(line))
        .filter(line => line.includes("Runner config saves take effect"));
      expect(notices()).toHaveLength(2);
      write("next-start");
      await vi.waitFor(() => expect(notices()).toHaveLength(3));
      expect(notices().join("")).not.toContain("next-start");
      expect(loadConfig).toHaveBeenCalledTimes(1);
      expect(link.updatedRegisters).toEqual([]);
      checkSnapshot("first");
      runtime?.close();
      runtime = await start(async () => []);
      expect(loadConfig).toHaveBeenCalledTimes(2);
      checkSnapshot("next-start");
    } finally {
      runtime?.close();
      loadConfig.mockRestore();
      stderr.mockRestore();
    }
  });

  it("finds a wrapper config in a stable test-owned scan root", async () => {
    root = mkdtempSync(join(tmpdir(), "hiiro413-wrapper-scan-"));
    const agentId = "runner-fixture.antigravity-stable";
    const candidate = mkdtempSync(join(root, "kaoiro-runner-stable-"));
    const configPath = join(candidate, `${agentId}-0.json`);
    writeFileSync(configPath, "{}");

    await expect(wrapperConfigPath(agentId, root)).resolves.toBe(configPath);
  });

  it("skips a wrapper temp dir removed after listing it", async () => {
    root = mkdtempSync(join(tmpdir(), "hiiro413-wrapper-scan-"));
    const agentId = "runner-fixture.antigravity-race";
    const candidates = [
      mkdtempSync(join(root, "kaoiro-runner-first-")),
      mkdtempSync(join(root, "kaoiro-runner-second-")),
    ];
    const filename = `${agentId}-0.json`;
    for (const candidate of candidates) {
      writeFileSync(join(candidate, filename), "{}");
    }

    let removed: string | undefined;
    const configPath = await wrapperConfigPath(agentId, root, (candidate) => {
      if (removed !== undefined) return;
      removed = candidate;
      rmSync(candidate, { recursive: true });
    });

    const surviving = candidates.find((candidate) => candidate !== removed);
    expect(removed).toBeDefined();
    expect(configPath).toBe(join(surviving!, filename));
  });

  it("propagates non-ENOENT wrapper config read errors", async () => {
    root = mkdtempSync(join(tmpdir(), "hiiro413-wrapper-scan-"));
    mkdtempSync(join(root, "kaoiro-runner-error-"));
    const readError = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });

    await expect(
      wrapperConfigPath(
        "runner-fixture.antigravity-error",
        root,
        undefined,
        () => {
          throw readError;
        },
      ),
    ).rejects.toBe(readError);
  });

  it("writes the startup config-file selection through the default launcher", async () => {
    root = mkdtempSync(join(tmpdir(), "kaoiro-runner-agy-default-"));
    const hostId = `runner-default-${root.split("-").at(-1)!}`;
    const firstExecutable = join(root, "first agy");
    writeFileSync(
      firstExecutable,
      "#!/bin/sh\nprintf 'fixture-model\\tFixture Model\\n'\n",
    );
    chmodSync(firstExecutable, 0o755);
    const configPath = join(root, "runner.config.json");
    const makeConfig = (cliPath: string) => ({
      host_id: hostId,
      server_url: "ws://runner.invalid/runner",
      cwd_allowlist: [root],
      capabilities: ["antigravity"],
      antigravity: { auth: "google-cloud-sign-in", cli_path: cliPath },
    });
    writeFileSync(configPath, JSON.stringify(makeConfig(firstExecutable)));
    let link: FakeRunnerLink | undefined;
    const runtime = await runRunnerCli(
      {
        createRunnerLink: (_serverUrl, _hostId, options) => {
          link = new FakeRunnerLink(options);
          return link;
        },
        installSignalHandlers: false,
      },
      [configPath],
    );
    try {
      const initialAgent = `${hostId}.antigravity-a`;
      link!.spawn({ ...spawnPayload(initialAgent), cwd: root });
      const initialConfig = JSON.parse(
        readFileSync(await wrapperConfigPath(initialAgent), "utf8"),
      ) as WrapperConfig;
      expect(initialConfig.antigravity_cli_path).toBe(firstExecutable);
    } finally {
      runtime?.close();
    }
  });

  it.each<[unknown, string, string?]>([
    [undefined, "engine_auth_unsupported"],
    ["misspelled", "engine_auth_invalid"],
    [null, "engine_auth_invalid"],
    [73, "engine_auth_invalid"],
    ...["AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY", "HOME"]
      .map((key): [string, string, string] =>
        ["personal-sign-in", "engine_auth_unsupported", key]),
  ])("isolates declaration %j (%s, %s) at startup", async (invalid, reason, conflict) => {
    root = mkdtempSync(join(tmpdir(), "runner-auth-"));
    const executable = join(root, "agy");
    const calls = join(root, "calls");
    writeFileSync(calls, "");
    writeFileSync(executable, `#!/bin/sh
echo "$1" >> "${calls}"
case "$1" in
  --version) echo fixture-version ;;
  models) printf 'fixture-model\\tFixture Model\\n' ;;
esac
`);
    chmodSync(executable, 0o700);
    vi.stubEnv("PATH", root);
    vi.stubEnv("AGY_ADC_AUTH", "true");
    const credentials = join(root, "credentials");
    writeFileSync(credentials, "fixture credentials");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", credentials);
    if (typeof conflict === "string") {
      vi.stubEnv("AGY_ADC_AUTH", conflict === "AGY_ADC_AUTH" ? "true" : "");
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS",
        conflict === "GOOGLE_APPLICATION_CREDENTIALS" ? credentials : "");
      vi.stubEnv("GEMINI_API_KEY", conflict === "GEMINI_API_KEY" ? "test" : "");
      vi.stubEnv("HOME", conflict === "HOME" ? "" : root);
    }
    const path = join(root, "runner.config.json");
    const save = (auth: unknown) => writeFileSync(path, JSON.stringify({
      host_id: "test", server_url: "ws://runner.invalid/runner", cwd_allowlist: [root],
      ...(auth === undefined ? {} : { antigravity: { auth } }),
    }));
    save(invalid);
    let link: FakeRunnerLink | undefined;
    const launch = vi.fn(() => new FakeChild());
    const runtime = await runRunnerCli({
      createRunnerLink: (_url, _host, options) => (link = new FakeRunnerLink(options)),
      makeLauncher: () => launch,
      installSignalHandlers: false,
    }, [path]);
    try {
      const spawn = (id: string) => link!.spawn({ ...spawnPayload(id), cwd: root });
      const probeCalls = () => readFileSync(calls, "utf8").trim().split("\n");
      const models = (reg: RunnerRegister) =>
        reg.engines!.find(e => e.id === "antigravity")!.models;
      spawn("test.first");
      expect(launch).not.toHaveBeenCalled();
      expect(link!.sendSpawnResult).toHaveBeenLastCalledWith(expect.objectContaining({ reason }));
      expect(probeCalls()).toEqual(["--version"]);
      const snapshot = models(link!.initialRegister);
      expect(snapshot.length).toBeGreaterThan(1);
      link!.spawn({ ...spawnPayload("test.other"), engine: "claude-code", cwd: root });
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      runtime?.close();
      vi.unstubAllEnvs();
    }
  });

  it("retains ADC env for post-startup auth checks and live credential file checks while keeping process.env clean", async () => {
    root = mkdtempSync(join(tmpdir(), "runner-adc-live-"));
    const executable = join(root, "agy");
    writeFileSync(executable, `#!/bin/sh
case "$1" in
  --version) printf 'agy-%s\\n' "\${AGY_ADC_AUTH:-absent}" ;;
  models) printf 'fixture-model\\tFixture Model\\n' ;;
esac
`);
    chmodSync(executable, 0o700);
    const credentials = join(root, "adc-fixture");
    writeFileSync(credentials, "fixture");
    vi.stubEnv("HOME", root);
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("AGY_ADC_AUTH", "true");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", credentials);
    const configPath = join(root, "runner.config.json");
    writeFileSync(configPath, JSON.stringify({
      host_id: "adc-live",
      server_url: "ws://runner.invalid/runner",
      cwd_allowlist: [root],
      capabilities: ["antigravity", "claude-code"],
      antigravity: { auth: "google-cloud-adc", cli_path: executable },
    }));
    let link: FakeRunnerLink | undefined;
    const launch = vi.fn(() => new FakeChild());
    const runtime = await runRunnerCli({
      createRunnerLink: (_url, _host, options) => (link = new FakeRunnerLink(options)),
      makeLauncher: () => launch,
      installSignalHandlers: false,
    }, [configPath]);
    try {
      expect(Object.hasOwn(process.env, "AGY_ADC_AUTH")).toBe(false);
      expect(Object.hasOwn(process.env, "GOOGLE_APPLICATION_CREDENTIALS")).toBe(false);
      expect(link!.initialRegister.antigravity_cli_version).toBe("agy-true");
      const agy = link!.initialRegister.engines!.find((e) => e.id === "antigravity");
      expect(agy?.models).toContainEqual({ value: "fixture-model", display_name: "Fixture Model" });

      link!.spawn({ ...spawnPayload("adc-live.agy-1"), cwd: root });
      expect(launch).toHaveBeenCalledTimes(1);

      // Auth check still inspects the current credential file on every launch.
      rmSync(credentials);
      link!.spawn({ ...spawnPayload("adc-live.agy-2"), cwd: root });
      expect(launch).toHaveBeenCalledTimes(1);
      expect(link!.sendSpawnResult).toHaveBeenLastCalledWith(
        expect.objectContaining({ ok: false, reason: "engine_auth_unsupported" }),
      );
    } finally {
      runtime?.close();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { label: "absent", agy: undefined, gac: undefined, names: [] },
    { label: "empty", agy: "", gac: "",
      names: ["AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS"] },
    { label: "present", agy: "fixture-flag\nDO-NOT-LOG",
      gac: "/fixture/secret-ADC-path\nDO-NOT-LOG",
      names: ["AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS"] },
    { label: "flag only", agy: "fixture-flag", gac: undefined,
      names: ["AGY_ADC_AUTH"] },
    { label: "path only", agy: undefined, gac: "/fixture/secret-ADC-path",
      names: ["GOOGLE_APPLICATION_CREDENTIALS"] },
    { label: "Antigravity-only", agy: "fixture-flag", gac: "fixture-path",
      names: ["AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS"] },
  ])("preserves $label ADC inputs verbatim for Antigravity and omits them for Claude", async (scenario) => {
    root = mkdtempSync(join(tmpdir(), "runner-adc-shape-"));
    const capture = join(root, "capture.cjs");
    const observed = join(root, "observed.json");
    writeFileSync(capture, `const fs = require("node:fs");
const cfg = JSON.parse(fs.readFileSync(process.argv.at(-1), "utf8"));
const entry = {
  agentId: cfg.agent_id,
  engine: process.argv[3],
  hasAgy: Object.hasOwn(process.env, "AGY_ADC_AUTH"),
  agy: process.env.AGY_ADC_AUTH ?? null,
  hasGac: Object.hasOwn(process.env, "GOOGLE_APPLICATION_CREDENTIALS"),
  gac: process.env.GOOGLE_APPLICATION_CREDENTIALS ?? null,
  unrelated: process.env.KAOIRO_TEST_UNRELATED_SHAPE ?? null,
};
fs.appendFileSync(${JSON.stringify(observed)}, JSON.stringify(entry) + "\\n");
`);
    if (scenario.agy === undefined) delete process.env.AGY_ADC_AUTH;
    else process.env.AGY_ADC_AUTH = scenario.agy;
    if (scenario.gac === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = scenario.gac;
    vi.stubEnv("HOME", root);
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("KAOIRO_TEST_UNRELATED_SHAPE", "preserved");
    const configPath = join(root, "runner.config.json");
    writeFileSync(configPath, JSON.stringify({
      host_id: "adc-shape",
      server_url: "ws://runner.invalid/runner",
      cwd_allowlist: [root],
      capabilities: scenario.label === "Antigravity-only"
        ? ["antigravity"] : ["antigravity", "claude-code"],
      antigravity: { auth: "google-cloud-sign-in" },
    }));
    const { makeLauncher } = await import("../src/spawn.js");
    let link: FakeRunnerLink | undefined;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const runtime = await runRunnerCli({
      resolveAgyExecutable: () => ({ ok: true, path: process.execPath }),
      resolveAntigravityCatalog: async () => [],
      resolveAgyVersion: async () => null,
      createRunnerLink: (_url, _host, options) => (link = new FakeRunnerLink(options)),
      makeLauncher: (_cmd, external, agyEnv) => makeLauncher([process.execPath, capture], external, agyEnv),
      installSignalHandlers: false,
    }, [configPath]);
    try {
      link!.spawn({ ...spawnPayload("adc-shape.agy"), cwd: root, engine: "antigravity" });
      link!.spawn({
        ...spawnPayload("adc-shape.agy-restore"), cwd: root,
        engine: "antigravity", apply_resume_snapshot: true,
      });
      const expectedIds = ["adc-shape.agy", "adc-shape.agy-restore"];
      if (scenario.label !== "Antigravity-only") {
        link!.spawn({ ...spawnPayload("adc-shape.claude"), cwd: root, engine: "claude-code" });
        expectedIds.push("adc-shape.claude");
      }
      await vi.waitFor(() => {
        const rows = readFileSync(observed, "utf8").trim().split("\n").filter(Boolean)
          .map((line) => JSON.parse(line) as { agentId: string });
        expect(expectedIds.filter((id) => !rows.some((row) => row.agentId === id))).toEqual([]);
      }, { timeout: 2_000 });
      const byAgent = new Map(
        readFileSync(observed, "utf8").trim().split("\n").filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .map((row) => [String(row.agentId), row]),
      );
      for (const id of ["adc-shape.agy", "adc-shape.agy-restore"]) {
        expect(byAgent.get(id)).toEqual({
          agentId: id,
          engine: "antigravity",
          hasAgy: scenario.agy !== undefined,
          agy: scenario.agy ?? null,
          hasGac: scenario.gac !== undefined,
          gac: scenario.gac ?? null,
          unrelated: "preserved",
        });
      }
      expect(byAgent.get("adc-shape.claude")).toEqual(
        scenario.label === "Antigravity-only" ? undefined : {
          agentId: "adc-shape.claude",
          engine: "claude-code",
          hasAgy: false,
          agy: null,
          hasGac: false,
          gac: null,
          unrelated: "preserved",
        },
      );
      const output = stdout.mock.calls.map(([line]) => String(line)).join("");
      const errors = stderr.mock.calls.map(([line]) => String(line)).join("");
      const notices = errors.split("\n").filter(line =>
        line.startsWith("runner: ADC env kept for Antigravity only;"));
      expect(notices).toEqual(scenario.names.length === 0 ? [] : [
        "runner: ADC env kept for Antigravity only; not passed to other engines: "
          + scenario.names.join(", "),
      ]);
      for (const value of [scenario.agy, scenario.gac]) {
        if (value) {
          expect(output).not.toContain(value);
          expect(errors).not.toContain(value);
        }
      }
    } finally {
      runtime?.close();
      vi.unstubAllEnvs();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("does not extract or log ADC env for --version", async () => {
    vi.stubEnv("AGY_ADC_AUTH", "fixture-flag");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/fixture/secret-ADC-path");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await runRunnerCli({ installSignalHandlers: false }, ["--version"]);
      expect(process.env.AGY_ADC_AUTH).toBe("fixture-flag");
      expect(process.env.GOOGLE_APPLICATION_CREDENTIALS)
        .toBe("/fixture/secret-ADC-path");
      expect(stdout).toHaveBeenCalledTimes(1);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("uses dummy probe env for agy models, relays only api_key_file path to antigravity wrapper, and isolates bad metadata to antigravity", async () => {
    root = mkdtempSync(join(tmpdir(), "runner-gemini-key-wiring-"));
    const executable = join(root, "agy");
    const keyFile = join(root, "gemini.key");
    const secretValue = "fixture-secret-key-do-not-leak-to-models";
    writeFileSync(keyFile, `${secretValue}\n`);
    chmodSync(keyFile, 0o600);
    const probeLog = join(root, "probe-calls.log");
    writeFileSync(probeLog, "");
    writeFileSync(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "agy-cli 1.5.32"
  exit 0
fi
printf 'ARGS=%s|KEY=%s\\n' "$*" "\${GEMINI_API_KEY:-}" >> "${probeLog}"
printf 'gemini-3.6-flash-high\\tGemini 3.6 Flash High\\n'
`);
    chmodSync(executable, 0o700);
    vi.stubEnv("PATH", root);
    vi.stubEnv("HOME", root);
    vi.stubEnv("AGY_ADC_AUTH", "");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
    vi.stubEnv("GEMINI_API_KEY", "");

    const configPath = join(root, "runner.config.json");
    writeFileSync(configPath, JSON.stringify({
      host_id: "gemini-key-fixture",
      server_url: "ws://runner.invalid/runner",
      cwd_allowlist: [root],
      capabilities: ["antigravity", "claude-code"],
      antigravity: {
        auth: "gemini-api-key",
        api_key_file: keyFile,
        cli_path: executable,
      },
    }));

    const configs: WrapperConfig[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let link!: FakeRunnerLink;
    const runtime = await runRunnerCli({
      makeLauncher: () => (_id, cfg) => {
        configs.push(cfg);
        return new FakeChild();
      },
      createRunnerLink: (_u, _h, options) => (link = new FakeRunnerLink(options)),
      installSignalHandlers: false,
    }, [configPath]);

    try {
      const recordedProbe = readFileSync(probeLog, "utf8");
      expect(recordedProbe).toContain(
        'ARGS=--settings {"modelProvider":"gemini"} models|KEY=kaoiro-probe-dummy',
      );
      expect(recordedProbe).not.toContain(secretValue);

      link.spawn({ ...spawnPayload("gk.agy"), cwd: root, engine: "antigravity" });
      expect(configs).toHaveLength(1);
      expect(configs[0]!.antigravity_api_key_file).toBe(keyFile);
      expect(configs[0]).not.toHaveProperty("antigravity_usage_read");
      expect(JSON.stringify(configs[0])).not.toContain(secretValue);
      expect(stderr.mock.calls.flat().join("")).not.toContain(secretValue);
    } finally {
      runtime?.close();
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }

    // Bad api_key_file permissions at startup: skip agy models, refuse antigravity, keep other engines running.
    chmodSync(keyFile, 0o644);
    writeFileSync(probeLog, "");
    const stderr2 = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const launch2 = vi.fn(() => new FakeChild());
    let link2!: FakeRunnerLink;
    vi.stubEnv("PATH", root);
    vi.stubEnv("HOME", root);
    const runtime2 = await runRunnerCli({
      makeLauncher: () => launch2,
      createRunnerLink: (_u, _h, options) => (link2 = new FakeRunnerLink(options)),
      installSignalHandlers: false,
    }, [configPath]);
    try {
      expect(readFileSync(probeLog, "utf8")).toBe("");
      expect(stderr2.mock.calls.flat().join("")).toContain("skipping agy models");
      link2.spawn({ ...spawnPayload("gk.bad-agy"), cwd: root, engine: "antigravity" });
      expect(link2.sendSpawnResult).toHaveBeenLastCalledWith(
        expect.objectContaining({ ok: false, reason: "engine_auth_unsupported" }),
      );
      link2.spawn({ ...spawnPayload("gk.claude"), cwd: root, engine: "claude-code" });
      expect(launch2).toHaveBeenCalledTimes(1);
    } finally {
      runtime2?.close();
      stderr2.mockRestore();
      vi.unstubAllEnvs();
    }
  });

});
