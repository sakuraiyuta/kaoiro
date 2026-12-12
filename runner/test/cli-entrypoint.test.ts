import "../../scripts/test/fixtures/test-isolation.mjs";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const runnerRoot = fileURLToPath(new URL("../", import.meta.url));
const cli = join(runnerRoot, "dist", "kaoiro.js");
const buildInfo = join(runnerRoot, "dist", "build-info.json");

interface CliPath {
  name: string;
  path: string;
}

function run(entry: string, args: string[], cwd: string) {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: "utf8",
  });
}

describe("runner CLI built entry point", () => {
  let root = "";
  let entries: CliPath[];

  beforeAll(() => {
    const missing = [cli, buildInfo].filter((artifact) => !existsSync(artifact));
    if (missing.length > 0) {
      throw new Error(
        `Missing prebuilt runner artifacts (${missing.join(", ")}). Run "pnpm -C runner build" first, or invoke via "pnpm -C runner test" / "pnpm -C runner test:integration".`,
      );
    }
    root = mkdtempSync(join(tmpdir(), "kaoiro-runner-cli-entry-"));
    const parentLink = join(root, "runner-parent-link");
    const entryLink = join(root, "runner-entry-link.js");
    symlinkSync(runnerRoot, parentLink, "dir");
    symlinkSync(cli, entryLink, "file");
    entries = [
      { name: "direct", path: cli },
      { name: "parent-directory symlink", path: join(parentLink, "dist", "kaoiro.js") },
      { name: "entry-file symlink", path: entryLink },
    ];
  });

  afterAll(() => {
    if (root !== "") {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("prints the same version through direct and symlinked built entries", () => {
    const outputs = entries.map(({ name, path }) => ({
      name,
      result: run(path, ["--version"], root),
    }));
    for (const { name, result } of outputs) {
      expect(result.error, name).toBeUndefined();
      expect(result.status, name).toBe(0);
      expect(result.stdout, name).toMatch(/^(?:v[0-9.]+|unknown|untagged) \/ [^\n]+ \/ (?:[0-9a-f]{7}|unknown)\n$/);
    }
    expect(outputs.map(({ result }) => result.stdout)).toEqual([
      outputs[0]!.result.stdout,
      outputs[0]!.result.stdout,
      outputs[0]!.result.stdout,
    ]);
  });

  it("prints the full baked machine identity without loading config", () => {
    const result = run(cli, ["--version", "--json"], root);
    expect(result.status).toBe(0);
    const identity = JSON.parse(result.stdout);
    expect(identity.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof identity.dirty).toBe("boolean");
  });

  it.each([
    [[]],
    [["start"]],
    [["wrapper"]],
    [["wrapper", "gemini", "run", "launch.json"]],
    [["wrapper", "claude-code", "start", "launch.json"]],
    [["wrapper", "claude-code", "run"]],
    [["wrapper", "claude-code", "run", "launch.json", "first instruction"]],
    [["wrapper", "claude-code", "run", "launch.json", "--resume", "session-1"]],
  ])("exits 64 on %j without starting anything", (args) => {
    const result = run(cli, args, root);
    expect(result.status).toBe(64);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("usage: kaoiro ");
  });

  it("prints only the fixed grok line when run fails on another error", () => {
    const canary = "grok-stderr-canary";
    const missing = join(root, `${canary}.json`);
    const env = { ...process.env };
    delete env.NO_COLOR;
    delete env.FORCE_COLOR;
    const result = spawnSync(process.execPath, [
      cli, "wrapper", "grok", "run", missing,
    ], { cwd: root, encoding: "utf8", env });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("[kaoiro] grok wrapper failed\n");
    expect(result.stderr).not.toContain(canary);
  });

  it("fails loudly for a missing config through every built entry", () => {
    const missingConfig = join(root, "missing-runner.config.json");
    for (const { name, path } of entries) {
      const result = run(path, ["runner", missingConfig], root);
      expect(result.error, name).toBeUndefined();
      expect(result.status, name).not.toBe(0);
      expect(result.stdout, name).toBe("");
      expect(result.stderr, name).not.toBe("");
    }
  });
});

it("waits for both wrapper exits after runner shutdown signals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kaoiro-runner-stop-"));
  const path = (file: string) => join(dir, file);
  const driver = fileURLToPath(new URL("./fixtures/runner-stop-driver.ts",
    import.meta.url));
  const runner = spawn(process.execPath, ["--import", "tsx", driver, dir], {
    cwd: runnerRoot, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  runner.stderr.on("data", chunk => { stderr += chunk; });
  const exited = once(runner, "exit");
  const first = "fixture.first";
  const second = "fixture.second";
  const observed = (file: string) => vi.waitFor(() => {
    expect(existsSync(path(file)), `Waiting for ${file}\n${stderr}`).toBe(true);
  }, { timeout: 2_500 });
  try {
    await Promise.all([
      observed(first + ".ready"), observed(second + ".ready"),
    ]);
    expect(runner.kill("SIGTERM")).toBe(true);
    await Promise.all([observed(first + ".term"), observed(second + ".term")]);
    writeFileSync(path(first + ".release"), "");
    await observed(first + ".exit");
    expect(runner.exitCode, stderr).toBeNull();
    expect(runner.kill("SIGINT")).toBe(true);
    await observed("runner.sigint");
    expect(existsSync(path(second + ".exit"))).toBe(false);
    writeFileSync(path(second + ".release"), "");
    expect(await exited).toEqual([0, null]);
    for (const id of [first, second]) {
      expect(readFileSync(path(id + ".term"), "utf8")).toBe("TERM\n");
      expect(existsSync(path(id + ".cleanup"))).toBe(true);
      expect(existsSync(path(id + ".exit"))).toBe(true);
    }
  } finally {
    for (const id of [first, second]) writeFileSync(path(id + ".release"), "");
    if (runner.exitCode === null && runner.signalCode === null) {
      runner.kill("SIGKILL");
    }
    await exited;
    for (const id of [first, second]) {
      if (existsSync(path(id + ".term"))) await observed(id + ".cleanup");
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);
