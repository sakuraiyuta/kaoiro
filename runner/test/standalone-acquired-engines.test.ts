import "../../scripts/test/fixtures/test-isolation.mjs";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerRegister } from "@kaoiro/protocol";
import { acquiredEngineExecutable, storedEngineExecutable } from "../src/engines.js";
import { runRunnerCli } from "../src/runner-cli.js";
import { listSessions, sessionExists } from "../src/sessions.js";
import { Supervisor, type SupervisorOptions } from "../src/supervisor.js";
import type { RunnerLinkOptions } from "../src/transport.js";

// The standalone trial starts the Grok, Muse and Antigravity executables
// that its setup placed, under the name acquire.mjs gives them (issue #1772).

const saved: Record<string, string | undefined> = {};
const names = ["KAOIRO_STANDALONE", "KAOIRO_ENGINE_STORE_DIR", "PATH"];
let root: string;

beforeEach(() => {
  for (const name of names) saved[name] = process.env[name];
  root = mkdtempSync(join(tmpdir(), "kaoiro-acquired-engines-"));
});

afterEach(() => {
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A fake CLI that records its own name and fails like a broken probe. */
function fake(path: string, mark: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho ${mark} >> "${join(root, "started")}"\nexit 1\n`,
    { mode: 0o755 });
  return path;
}

/** Place a version directory the way acquire.mjs names it. */
function place(engine: string, name = `${engine}-1.0.0-linux-${process.arch}`): string {
  return fake(join(root, "engines", name, "payload", "bin", engine), `store-${name}`);
}

const started = (): string[] => {
  const file = join(root, "started");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};

describe("acquiredEngineExecutable", () => {
  it.each(["x64", "arm64"])("finds the one %s directory", (arch) => {
    const store = join(root, "engines");
    for (const name of [`grok-2.0.21-linux-${arch}`, "grok-2.0.21-linux-other",
      `muse-1-linux-${arch}`, `.grok-staging-1`]) {
      mkdirSync(join(store, name), { recursive: true });
    }
    expect(acquiredEngineExecutable("grok", store, arch))
      .toBe(join(store, `grok-2.0.21-linux-${arch}`, "payload", "bin", "grok"));
  });

  it("fails on zero or several directories", () => {
    const store = join(root, "engines");
    expect(() => acquiredEngineExecutable("muse", store, "x64"))
      .toThrow("muse is not downloaded; select it in setup");
    // uname -m names the architecture differently and does not count.
    mkdirSync(join(store, "muse-1-linux-x86_64"), { recursive: true });
    expect(() => acquiredEngineExecutable("muse", store, "x64")).toThrow(/not downloaded/);
    mkdirSync(join(store, "muse-1-linux-x64"));
    mkdirSync(join(store, "muse-2-linux-x64"));
    expect(() => acquiredEngineExecutable("muse", store, "x64"))
      .toThrow("Several muse directories for x64; replace the engine cache");
    expect(() => acquiredEngineExecutable("muse", "", "x64")).toThrow(/store is not set/);
  });
});

describe("storedEngineExecutable", () => {
  it("returns the placed Grok and Muse only in the standalone trial", () => {
    process.env.KAOIRO_ENGINE_STORE_DIR = join(root, "engines");
    const grok = place("grok");
    const muse = place("muse");
    delete process.env.KAOIRO_STANDALONE;
    expect(storedEngineExecutable("grok")).toBeUndefined();
    expect(storedEngineExecutable("muse")).toBeUndefined();
    process.env.KAOIRO_STANDALONE = "true";
    expect(storedEngineExecutable("grok")).toBe(grok);
    expect(storedEngineExecutable("muse")).toBe(muse);
    rmSync(join(root, "engines"), { recursive: true });
    expect(() => storedEngineExecutable("grok")).toThrow(/not downloaded/);
  });
});

class FakeRunnerLink {
  readonly initialRegister: RunnerRegister;
  constructor(readonly options: RunnerLinkOptions) {
    this.initialRegister = options.register;
  }
  sendSpawnResult(): void {}
  sendSessions(): void {}
  sendResetResult(): void {}
  sendStopAgent(): void {}
  sendCatalogResult(): void {}
  updateRegister(): void {}
  close(): void {}
}

async function startRunner(capabilities: string[], configFields = {}) {
  const configPath = join(root, "runner.config.json");
  writeFileSync(configPath, JSON.stringify({
    host_id: "acquired-fixture", server_url: "ws://runner.invalid/runner",
    cwd_allowlist: [root], capabilities, ...configFields,
  }));
  const options: SupervisorOptions[] = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const env = { ...process.env };
  const runtime = await runRunnerCli({
    resolveCodexAuthMode: async () => "unknown",
    resolveAntigravityCatalog: async () => [],
    resolveAgyVersion: async () => null,
    createRunnerLink: (_url, _host, linkOptions) => new FakeRunnerLink(linkOptions),
    createSupervisor: (value) => {
      options.push(value);
      return new Supervisor(value);
    },
    grokCatalogProbe: { cwd: root, env },
    museCatalogProbe: { cwd: root, env },
    installSignalHandlers: false,
  }, [configPath]);
  const log = () => stderr.mock.calls.map(([line]) => String(line)).join("");
  return { runtime: runtime!, supervisor: options[0]!, log };
}

describe("runner start in the standalone trial", () => {
  beforeEach(() => {
    process.env.KAOIRO_ENGINE_STORE_DIR = join(root, "engines");
    // A CLI of each name on PATH must never start.
    const path = join(root, "path");
    for (const name of ["agy", "grok", "muse"]) fake(join(path, name), `path-${name}`);
    process.env.PATH = `${path}:${saved.PATH ?? ""}`;
  });

  it("uses the placed Antigravity, never the configured path or PATH", async () => {
    process.env.KAOIRO_STANDALONE = "true";
    const agy = place("antigravity");
    const h = await startRunner(["antigravity"],
      { antigravity: { cli_path: join(root, "path", "agy") } });
    try {
      expect(h.supervisor.antigravityExecutable).toEqual({ ok: true, path: agy });
    } finally {
      await h.runtime.close();
    }
  });

  it("refuses Antigravity without exactly one placed directory", async () => {
    process.env.KAOIRO_STANDALONE = "true";
    for (const setup of [() => {}, () => {
      place("antigravity", `antigravity-1-linux-${process.arch}`);
      place("antigravity", `antigravity-2-linux-${process.arch}`);
    }]) {
      setup();
      const h = await startRunner(["antigravity"]);
      try {
        expect(h.supervisor.antigravityExecutable)
          .toEqual({ ok: false, reason: "executable_missing" });
        expect(h.log()).toMatch(/runner: antigravity: (antigravity is not downloaded|Several)/);
      } finally {
        await h.runtime.close();
      }
    }
    expect(started()).toEqual([]);
  });

  it("keeps the regular PATH lookup outside the trial", async () => {
    delete process.env.KAOIRO_STANDALONE;
    place("antigravity");
    const h = await startRunner(["antigravity"]);
    try {
      expect(h.supervisor.antigravityExecutable)
        .toEqual({ ok: true, path: join(root, "path", "agy") });
    } finally {
      await h.runtime.close();
    }
  });

  it("probes the placed Grok and Muse catalogs, never PATH", async () => {
    process.env.KAOIRO_STANDALONE = "true";
    place("grok");
    place("muse");
    const h = await startRunner(["grok", "muse"]);
    try {
      await vi.waitFor(() => expect(started().sort()).toEqual([
        `store-grok-1.0.0-linux-${process.arch}`,
        `store-muse-1.0.0-linux-${process.arch}`,
      ]));
    } finally {
      await h.runtime.close();
    }
  });

  // The probes above start both when they are selected (issue #1778).
  it("starts no placed Grok or Muse that is not selected", async () => {
    process.env.KAOIRO_STANDALONE = "true";
    place("antigravity");
    place("grok");
    place("muse");
    const h = await startRunner(["antigravity"]);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(started().filter((mark) => /grok|muse/.test(mark))).toEqual([]);
    } finally {
      await h.runtime.close();
    }
  });

  it("skips the Grok and Muse probes without a placed directory", async () => {
    process.env.KAOIRO_STANDALONE = "true";
    const h = await startRunner(["grok", "muse"]);
    try {
      expect(h.log()).toMatch(/runner: grok: grok is not downloaded/);
      expect(h.log()).toMatch(/runner: muse: muse is not downloaded/);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(started()).toEqual([]);
    } finally {
      await h.runtime.close();
    }
  });

  it("probes Grok and Muse from PATH outside the trial", async () => {
    delete process.env.KAOIRO_STANDALONE;
    place("grok");
    const h = await startRunner(["grok", "muse"]);
    try {
      await vi.waitFor(() =>
        expect(started().sort()).toEqual(["path-grok", "path-muse"]));
    } finally {
      await h.runtime.close();
    }
  });
});

// Issue #1795: a restore, a session switch and the session list ask the
// engine itself, so they must start the executable that the spawn starts.
describe.each(["grok", "muse"] as const)("the %s session checks", (engine) => {
  const checks = [
    ["existence", () => sessionExists(root, "11111111-2222-3333-4444-555555555555", engine), false],
    ["list", () => listSessions(root, engine), []],
  ] as const;

  beforeEach(() => {
    process.env.KAOIRO_ENGINE_STORE_DIR = join(root, "engines");
    fake(join(root, "path", engine), `path-${engine}`);
    process.env.PATH = `${join(root, "path")}:${saved.PATH ?? ""}`;
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  it.each(checks)("start the placed executable in the trial: %s", async (_name, check) => {
    process.env.KAOIRO_STANDALONE = "true";
    place(engine);
    await check();
    expect(started()).toEqual([`store-${engine}-1.0.0-linux-${process.arch}`]);
  });

  it.each(checks)("find nothing and say why without a placed executable: %s", async (_name, check, none) => {
    process.env.KAOIRO_STANDALONE = "true";
    expect(await check()).toEqual(none);
    expect(started()).toEqual([]);
    expect(process.stderr.write).toHaveBeenCalledWith(
      `runner: ${engine} session discovery failed for ${root}: ` +
        `${engine} is not downloaded; select it in setup\n`);
  });

  it.each(checks)("start the one on PATH outside the trial: %s", async (_name, check) => {
    delete process.env.KAOIRO_STANDALONE;
    place(engine);
    await check();
    expect(started()).toEqual([`path-${engine}`]);
  });
});
