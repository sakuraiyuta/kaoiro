import "../../scripts/test/fixtures/test-isolation.mjs";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WrapperConfig } from "@kaoiro/protocol";
import { runRunnerCli } from "../src/runner-cli.js";
import type { RunnerLinkOptions } from "../src/transport.js";
import type { ManagedChild } from "../src/supervisor.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function harness(root: string, configPath: string) {
  const configs: WrapperConfig[] = [];
  const children: ManagedChild[] = [];
  let callbacks!: RunnerLinkOptions;
  let connectedUrl = "";
  const dependencies = {
    makeLauncher: () => (_agent: string, config: WrapperConfig) => {
      configs.push(config);
      const child = { on: () => {}, kill: vi.fn(() => true) };
      children.push(child);
      return child;
    },
    createRunnerLink: (_url: string, _id: string, options: RunnerLinkOptions) => {
      connectedUrl = _url;
      callbacks = options;
      return {
        sendSpawnResult() {},
        sendSessions() {},
        sendResetResult() {},
        sendStopAgent() {},
        sendCatalogResult() {},
        updateRegister() {},
        close() {},
      };
    },
    installSignalHandlers: false,
  };
  const spawn = (id: string, engine = "claude-code") => ({
    version: "0",
    agent_id: id,
    persona: { id: "p", name: "P", sprite_set: "p" }, display_name: "P",
    cwd: root,
    engine,
  });
  return {
    connectedUrl: () => connectedUrl,
    configs,
    children,
    dependencies,
    spawn,
    callbacks: () => callbacks,
    configPath,
    writeConfig: (extra: Record<string, unknown>, capabilities = ["claude-code", "codex"]) =>
      writeFileSync(
        configPath,
        JSON.stringify({
          host_id: "fixture",
          server_url: "ws://fixture/runner",
          cwd_allowlist: [root],
          capabilities,
          codex: { auth_mode: "chatgpt" },
          ...extra,
        }),
      ),
  };
}

function withRoot<T>(run: (root: string, configPath: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "ao-469-relay-"));
  return run(root, join(root, "runner.config.json")).finally(() =>
    rmSync(root, { recursive: true, force: true }),
  );
}

describe("behaviour settings relay (issue #469)", () => {
  it("relays file values to Claude wrappers from startup settings", () =>
    withRoot(async (root, configPath) => {
      const h = harness(root, configPath);
      const diagnostic = vi.spyOn(process.stderr, "write");
      h.writeConfig({ claude_code: { folds_per_turn: 5 } });
      const runtime = await runRunnerCli(h.dependencies, [configPath]);
      try {
        h.callbacks().onSpawn?.(h.spawn("a"));
        h.callbacks().onSpawn?.(h.spawn("codex-one", "codex"));
        expect(h.configs[0]?.folds_per_turn).toBe(5);
        expect(h.configs[0]).not.toHaveProperty("urgent_overtake_limit");
        expect(h.configs[1]).not.toHaveProperty("folds_per_turn");
      } finally {
        runtime?.close();
        diagnostic.mockRestore();
      }
    }));

  it.each(["codex", "antigravity"] as const)(
    "%s: relays the startup watchdog",
    (block) =>
      withRoot(async (root, configPath) => {
        const h = harness(root, configPath);
        const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const capabilities = ["claude-code", "codex", "antigravity"];
        const agy = join(root, "agy");
        writeFileSync(agy, "#!/bin/sh\nexit 0\n");
        chmodSync(agy, 0o755);
        // Antigravity is enabled for both parameters, so startup probes agy;
        // every parameter must point that probe at the stub, not host PATH.
        const relay = { turn_watchdog_inactivity_ms: 90_000 };
        h.writeConfig(
          block === "codex"
            ? {
                codex: { auth_mode: "chatgpt", ...relay },
                antigravity: { cli_path: agy },
              }
            : { antigravity: { auth: "google-cloud-sign-in", cli_path: agy, ...relay } },
          capabilities,
        );
        const runtime = await runRunnerCli(h.dependencies, [configPath]);
        try {
          h.callbacks().onSpawn?.(h.spawn("a", block));
          expect(h.configs[0]?.turn_watchdog_inactivity_ms).toBe(90_000);
        } finally {
          runtime?.close();
          diagnostic.mockRestore();
        }
      }),
  );

  it("a retired scheduler variable is not read: the file value is relayed, with no warning", () =>
    withRoot(async (root, configPath) => {
      vi.stubEnv("KAOIRO_CLAUDE_FOLDS_PER_TURN", "9");
      const h = harness(root, configPath);
      const lines: string[] = [];
      const diagnostic = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((chunk) => {
          lines.push(String(chunk));
          return true;
        });
      h.writeConfig({ claude_code: { folds_per_turn: 5, urgent_overtake_limit: 3 } });
      const runtime = await runRunnerCli(h.dependencies, [configPath]);
      try {
        h.callbacks().onSpawn?.(h.spawn("a"));
        expect(h.configs[0]?.folds_per_turn).toBe(5);
        expect(h.configs[0]?.urgent_overtake_limit).toBe(3);
        expect(lines.filter((l) => l.includes("KAOIRO_CLAUDE_FOLDS_PER_TURN"))).toEqual([]);
      } finally {
        runtime?.close();
        diagnostic.mockRestore();
      }
    }));

  it("the retired permission variable is not read: the file value is relayed, with no warning", () =>
    withRoot(async (root, configPath) => {
      vi.stubEnv("KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS", "9000");
      const h = harness(root, configPath);
      const lines: string[] = [];
      const diagnostic = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((chunk) => {
          lines.push(String(chunk));
          return true;
        });
      h.writeConfig({ permission_timeout_ms: 5000 });
      const runtime = await runRunnerCli(h.dependencies, [configPath]);
      try {
        h.callbacks().onSpawn?.(h.spawn("a"));
        expect(h.configs[0]?.permission_timeout_ms).toBe(5000);
        expect(lines.filter((l) => l.includes("KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS"))).toEqual([]);
      } finally {
        runtime?.close();
        diagnostic.mockRestore();
      }
    }));

  it("Antigravity tool_timeout_ms and epoch_idle_ms reach Antigravity wrappers from the next lifetime", () =>
    withRoot(async (root, configPath) => {
      const h = harness(root, configPath);
      const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const capabilities = ["claude-code", "codex", "antigravity"];
      const agy = join(root, "agy");
      writeFileSync(agy, "#!/bin/sh\nexit 0\n");
      chmodSync(agy, 0o755);
      h.writeConfig(
        { antigravity: { auth: "google-cloud-sign-in", cli_path: agy,
          tool_timeout_ms: 2000, epoch_idle_ms: 3000 } },
        capabilities,
      );
      const runtime = await runRunnerCli(h.dependencies, [configPath]);
      try {
        h.callbacks().onSpawn?.(h.spawn("a", "antigravity"));
        h.callbacks().onSpawn?.(h.spawn("c"));
        expect(h.configs[0]).toMatchObject({
          antigravity_tool_timeout_ms: 2000,
          antigravity_epoch_idle_ms: 3000,
        });
        expect(h.configs[1]).not.toHaveProperty("antigravity_tool_timeout_ms");
      } finally {
        runtime?.close();
        diagnostic.mockRestore();
      }
    }));

  it("log_phoenix_heartbeats is fixed at startup, and the retired variable is not read", () =>
    withRoot(async (root, configPath) => {
      const h = harness(root, configPath);
      const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      h.writeConfig({});
      const runtime = await runRunnerCli(h.dependencies, [configPath]);
      try {
        const logHeartbeats = h.callbacks().logHeartbeats!;
        expect(logHeartbeats()).toBe(false);
      } finally {
        runtime?.close();
        diagnostic.mockRestore();
      }
      vi.stubEnv("KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS", "0");
      h.writeConfig({ log_phoenix_heartbeats: true });
      const fileOn = await runRunnerCli(h.dependencies, [configPath]);
      try {
        expect(h.callbacks().logHeartbeats!()).toBe(true);
      } finally {
        fileOn?.close();
      }
      vi.stubEnv("KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS", "1");
      h.writeConfig({});
      const fileAbsent = await runRunnerCli(h.dependencies, [configPath]);
      try {
        expect(h.callbacks().logHeartbeats!()).toBe(false);
      } finally {
        fileAbsent?.close();
      }
    }));

  it("KAOIRO_RUNNER_SERVER_URL is not read: the runner connects to server_url in the file", () =>
    withRoot(async (root, configPath) => {
      const fileUrl = "ws://127.0.0.1:1/runner";
      const h = harness(root, configPath);
      const lines: string[] = [];
      const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
      try {
        h.writeConfig({ server_url: fileUrl });
        for (const value of ["wss://planted-override.example:2/runner", "http://x", " "]) {
          vi.stubEnv("KAOIRO_RUNNER_SERVER_URL", value);
          const runtime = await runRunnerCli(h.dependencies, [configPath]);
          try {
            expect(h.connectedUrl(), value).toBe(fileUrl);
          } finally {
            runtime?.close();
          }
        }
        expect(lines.filter((l) => l.includes("KAOIRO_RUNNER_SERVER_URL"))).toEqual([]);
      } finally {
        diagnostic.mockRestore();
      }
    }));

  it("a retired variable does not stop the runner, even when invalid", () =>
    withRoot(async (root, configPath) => {
      const h = harness(root, configPath);
      const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        vi.stubEnv("KAOIRO_WRAPPER_PERMISSION_TIMEOUT_MS", " ");
        vi.stubEnv("KAOIRO_ANTIGRAVITY_TOOL_TIMEOUT_MS", " ");
        vi.stubEnv("KAOIRO_ANTIGRAVITY_EPOCH_IDLE_MS", "abc");
        vi.stubEnv("KAOIRO_CLAUDE_FOLDS_PER_TURN", " ");
        vi.stubEnv("KAOIRO_CODEX_TURN_WATCHDOG_INACTIVITY_MS", " ");
        vi.stubEnv("KAOIRO_RUNNER_LOG_PHOENIX_HEARTBEATS", "maybe");
        // Every engine whose retired variable is set is enabled, so a revived
        // per-engine check would see it.
        const agy = join(root, "agy");
        writeFileSync(agy, "#!/bin/sh\nexit 0\n");
        chmodSync(agy, 0o755);
        h.writeConfig(
          { antigravity: { auth: "google-cloud-sign-in", cli_path: agy } },
          ["claude-code", "codex", "antigravity"],
        );
        const started = await runRunnerCli(h.dependencies, [configPath]);
        started?.close();
        expect(started).toBeDefined();
      } finally {
        diagnostic.mockRestore();
      }
    }));
});
