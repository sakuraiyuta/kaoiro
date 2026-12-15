import "../../../scripts/test/fixtures/test-isolation.mjs";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ts from "typescript";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { checkMcpConfig, MCP_CONFIG_PATH, readMcpConfig } from "../src/mcp_config_check.js";
import { createTestHost, type TestHost } from "./acp_fake.js";

const TAKEN = "antigravity_mcp_name_taken";
const homes: string[] = [];
const hosts: TestHost[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const test of hosts.splice(0)) {
    for (const agy of test.agys) agy.exit(0);
    await test.host.close();
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A throwaway HOME, with agy's settings file holding `text` if given. */
function home(text?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "kaoiro-1461-home-"));
  homes.push(dir);
  if (text !== undefined) {
    mkdirSync(dirname(join(dir, MCP_CONFIG_PATH)), { recursive: true });
    writeFileSync(join(dir, MCP_CONFIG_PATH), text);
  }
  return dir;
}

const check = (text: string) => checkMcpConfig({ text }, "kaoiro");
const unreadable = { kind: "unreadable", reason: expect.any(String) };

function assertFifoReadReturns(homeDir: string): void {
  const source = readFileSync(new URL("../src/mcp_config_check.ts", import.meta.url), "utf8");
  const module = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const output = execFileSync(process.execPath, ["--input-type=module", "-", homeDir], {
    encoding: "utf8",
    input: [
      module,
      'const result = readMcpConfig(process.argv[2], "kaoiro");',
      "process.stdout.write(JSON.stringify(result));",
    ].join("\n"),
    killSignal: "SIGKILL",
    timeout: 3_000,
  });
  expect(output).toBe(
    '{"kind":"unreadable","reason":"not a regular file"}',
  );
}

describe("checkMcpConfig (stage 2, 2.4)", () => {
  it.each([
    ["an entry", "{\"mcpServers\":{\"kaoiro\":{\"command\":\"x\"}}}"],
    ["a disabled entry", "{\"mcpServers\":{\"kaoiro\":{\"command\":\"x\",\"disabled\":true}},\"other\":1}"],
  ])("S1: mcpServers naming kaoiro with %s is taken", (_label, text) => {
    expect(check(text)).toEqual({ kind: "taken" });
  });

  it("S2: no file is clear; another read error is unreadable", () => {
    expect(checkMcpConfig({ error: Object.assign(new Error("x"), { code: "ENOENT" }) }, "kaoiro")).toEqual({ kind: "clear" });
    expect(checkMcpConfig({ error: Object.assign(new Error("x"), { code: "EACCES" }) }, "kaoiro")).toEqual({ kind: "unreadable", reason: "EACCES" });
  });

  it.each([["empty", ""], ["JSON whitespace", " \t\r\n"]])("S3: an %s file is clear", (_label, text) => {
    expect(check(text)).toEqual({ kind: "clear" });
  });

  it.each([
    ["no mcpServers", "{\"other\":{}}"],
    ["mcpServers without kaoiro", "{\"mcpServers\":{\"Kaoiro\":{},\"decoy\":{}}}"],
  ])("S4: %s is clear", (_label, text) => {
    expect(check(text)).toEqual({ kind: "clear" });
  });

  it.each([
    ["broken JSON", "{\"mcpServers\":"],
    ["a top-level array", "[{\"mcpServers\":{\"kaoiro\":{}}}]"],
    ["a top-level null", "null"],
    ["a top-level string", "\"kaoiro\""],
    ["mcpServers as an array", "{\"mcpServers\":[\"kaoiro\"]}"],
    ["mcpServers as null", "{\"mcpServers\":null}"],
    ["mcpServers as a string", "{\"mcpServers\":\"kaoiro\"}"],
    ["whitespace JSON does not allow", "\u00a0"],
  ])("S5: %s is unreadable", (_label, text) => {
    expect(check(text)).toEqual(unreadable);
  });

  it("does not quote the file in the reason", () => {
    expect(check("{\"mcpServers\": not-to-be-quoted")).toEqual({ kind: "unreadable", reason: "not valid JSON" });
  });
});

describe("readMcpConfig", () => {
  it("reads the file under HOME: taken, clear when absent, unreadable for a directory or no HOME", () => {
    expect(readMcpConfig(home("{\"mcpServers\":{\"kaoiro\":{}}}"), "kaoiro")).toEqual({ kind: "taken" });
    expect(readMcpConfig(home(), "kaoiro")).toEqual({ kind: "clear" });
    const dir = home();
    mkdirSync(join(dir, MCP_CONFIG_PATH), { recursive: true });
    expect(readMcpConfig(dir, "kaoiro")).toEqual({ kind: "unreadable", reason: "not a regular file" });
    expect(readMcpConfig(undefined, "kaoiro")).toEqual(unreadable);
    expect(readMcpConfig("", "kaoiro")).toEqual(unreadable);
  });

  it("follows a link to a regular file as before", () => {
    const target = home("{\"mcpServers\":{\"kaoiro\":{}}}");
    const linked = home();
    mkdirSync(dirname(join(linked, MCP_CONFIG_PATH)), { recursive: true });
    symlinkSync(join(target, MCP_CONFIG_PATH), join(linked, MCP_CONFIG_PATH));
    expect(readMcpConfig(linked, "kaoiro")).toEqual({ kind: "taken" });
  });

  it("returns at once for a FIFO without a writer, as not a regular file", () => {
    const dir = home();
    mkdirSync(dirname(join(dir, MCP_CONFIG_PATH)), { recursive: true });
    execFileSync("mkfifo", [join(dir, MCP_CONFIG_PATH)]);
    assertFifoReadReturns(dir);
    expect(readMcpConfig(dir, "kaoiro")).toEqual({ kind: "unreadable", reason: "not a regular file" });
  });

  it("does not read a device behind a link, even one that reads as empty", () => {
    const dir = home();
    mkdirSync(dirname(join(dir, MCP_CONFIG_PATH)), { recursive: true });
    symlinkSync("/dev/null", join(dir, MCP_CONFIG_PATH));
    expect(readMcpConfig(dir, "kaoiro")).toEqual({ kind: "unreadable", reason: "not a regular file" });
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

/** A host whose start checks `homeDir`, or the process's HOME if `null`. */
function setup(homeDir: string | null) {
  const logs: Envelope[] = [];
  const ends: { error?: { detail?: string }; undispatched?: true; preDispatchRefusal?: true }[] = [];
  const test = createTestHost({
    agent_id: "a1",
    persona: { id: "p", name: "P", sprite_set: "p" },
    display_name: "P",
    server_url: "ws://localhost:4000",
    sandbox: "workspace-write",
    approval: "on-request",
    network_access: false,
  } as WrapperConfig, {
    onState: () => {},
    onLog: (envelope) => logs.push(envelope),
    onTurnEnd: (info) => ends.push(info as never),
    abortGraceMs: 200,
    closeGraceMs: 50,
    // `undefined` leaves the host's default, the process's HOME.
    home: (homeDir === null ? undefined : () => homeDir) as never,
  });
  hosts.push(test);
  const system = () => logs.map((envelope) => envelope.payload as { kind?: string; text?: string })
    .filter((payload) => payload.kind === "system").map((payload) => payload.text!);
  const input = async (token: string) => {
    const before = ends.length;
    await test.host.send("go", undefined, undefined, token);
    await waitFor(() => ends.length > before || test.agys.some((agy) => agy.promptOpen));
  };
  return { test, ends, system, input };
}

describe("the start check through the host", () => {
  it("S1: refuses the input before agy starts, as undispatched, and says what to change; a fixed file lets the next input run", async () => {
    const dir = home("{\"mcpServers\":{\"kaoiro\":{\"disabled\":true}}}");
    const r = setup(dir);
    await r.input("t1");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends[0]).toMatchObject({ error: { detail: TAKEN }, undispatched: true, preDispatchRefusal: true });
    expect(r.system()).toEqual([expect.stringMatching(/server named "kaoiro".*remove or rename that entry, a disabled one too/)]);
    writeFileSync(join(dir, MCP_CONFIG_PATH), "{\"mcpServers\":{\"decoy\":{}}}");
    await r.input("t2");
    expect(r.test.agys).toHaveLength(1);
    expect(r.system()).toHaveLength(1);
  });

  it("S2 to S4: starts without a word", async () => {
    for (const dir of [home(), home(""), home("{\"mcpServers\":{\"decoy\":{}}}")]) {
      const r = setup(dir);
      await r.input("t1");
      expect(r.test.agys).toHaveLength(1);
      expect(r.system()).toEqual([]);
    }
  });

  it("S5: a FIFO for the settings starts with one warning line, the wrapper not held", async () => {
    const dir = home();
    mkdirSync(dirname(join(dir, MCP_CONFIG_PATH)), { recursive: true });
    execFileSync("mkfifo", [join(dir, MCP_CONFIG_PATH)]);
    assertFifoReadReturns(dir);
    const r = setup(dir);
    await r.input("t1");
    expect(r.test.agys).toHaveLength(1);
    expect(r.system()).toEqual([expect.stringMatching(/could not check agy's own MCP settings .*not a regular file/)]);
  });

  it("S5: starts with one warning line that quotes nothing from the file", async () => {
    const r = setup(home("{\"mcpServers\": not-to-be-quoted"));
    await r.input("t1");
    expect(r.test.agys).toHaveLength(1);
    expect(r.system()).toEqual([expect.stringMatching(/could not check agy's own MCP settings .*not valid JSON/)]);
    expect(r.system()[0]).not.toContain("not-to-be-quoted");
  });

  it("with nothing injected, checks the HOME agy runs with", async () => {
    vi.stubEnv("HOME", home("{\"mcpServers\":{\"kaoiro\":{}}}"));
    const r = setup(null);
    await r.input("t1");
    expect(r.test.agys).toHaveLength(0);
    expect(r.ends[0]).toMatchObject({ error: { detail: TAKEN } });
  });
});
