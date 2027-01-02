import "../../../scripts/test/fixtures/test-isolation.mjs";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { MuseRateLimitReader } from "../src/muse/rate_limits.js";
import { MuseProcess } from "../src/muse/process.js";
import { readPidMarker } from "../../core/test/pid_marker.js";
import { MuseHost, type MuseHostOptions } from "../src/host.js";
import { ToolHost } from "@kaoiro/agent-common/dist/toolhost.js";
import { InterAgentTool, classifyInterAgentError, type WhoamiSnapshot } from "@kaoiro/agent-common";
import { RequestError } from "@agentclientprotocol/sdk";

const executable = fileURLToPath(
  new URL("./fixtures/muse.mjs", import.meta.url),
);
export const config: WrapperConfig = {
  agent_id: "muse-test",
  persona: { id: "default", name: "Default", sprite_set: "default" },
  display_name: "Muse test",
  server_url: "ws://127.0.0.1:1/agent",
};
const hosts: MuseHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) {
    host.close();
    await host.closed;
  }
  vi.restoreAllMocks();
});

async function started(options: Partial<MuseHostOptions> = {}, prompt?: string) {
  const envelopes: Envelope[] = [];
  const host = new MuseHost({
    config: { ...config },
    cwd: process.cwd(),
    personaPrompt: "PERSONA_AND_FOOTER",
    send: (e) => envelopes.push(e),
    decidePermission: async () => ({ allow: true }),
    executable,
    ...options,
  });
  hosts.push(host);
  const run = host.run(prompt);
  void run.catch(() => {});
  await vi.waitFor(() => expect(host.state).toBe("waiting_input"), {
    timeout: 5_000,
  });
  return { host, envelopes, run };
}

describe("muse host", () => {
  it.each([undefined, "initial"])(
    "publishes the first allowance with initial prompt %s", async (prompt) => {
      const prompts = join(process.env.KAOIRO_MUSE_TEST_ROOT!, "usage-prompts");
      const allowance = prompts + ".allowance";
      writeFileSync(allowance, JSON.stringify({ schemaVersion: 1, allowance: {
        weekly: { usedPercent: 75, resetsAtMs: 1_999 },
        window: { usedPercent: 90, resetsAtMs: 5_000 },
      } }));
      const { host, envelopes } = await started({
        config: { ...config, engine_executable: executable },
        env: { ...process.env,
          ...(prompt ? { KAOIRO_TEST_MUSE_PROMPTS_FILE: prompts } : {}),
          KAOIRO_TEST_ALLOWANCE_FILE: allowance,
        },
      }, prompt);
      const expected = { seven_day: { utilization: 0.75, resets_at: 1 } };
      await vi.waitFor(() => expect(host.statusSnapshot().rate_limits)
        .toEqual(expected), { timeout: 5_000 });
      expect(envelopes.at(-1)?.ext?.rate_limits).toEqual(expected);
      host.republishState();
      expect(envelopes.at(-1)?.ext?.rate_limits).toEqual(expected);
      expect(envelopes.filter(e => e.type === "result")).toHaveLength(
        prompt ? 1 : 0,
      );
      const now = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => now() + 60_001);
      writeFileSync(allowance, "{");
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      await host.send("next");
      await vi.waitFor(() => expect(host.statusSnapshot().rate_limits)
        .toBeUndefined(), { timeout: 5_000 });
      expect(envelopes.at(-1)?.type).toBe("state_change");
      expect(envelopes.at(-1)?.ext).not.toHaveProperty("rate_limits");
      await vi.waitFor(() => expect(stderr.mock.calls.join(""))
        .toContain("muse: usage read failed (shape)\n"));
    },
  );

  it("bounds unconfirmed usage cleanup while closing ACP in parallel", async () => {
    const { host } = await started();
    const acpClose = vi.spyOn(MuseProcess.prototype, "close");
    const retire = MuseRateLimitReader.prototype.retire;
    let finish!: () => void;
    const unconfirmed = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(MuseRateLimitReader.prototype, "retire")
      .mockImplementation(function (this: MuseRateLimitReader) {
        void retire.call(this);
        return unconfirmed;
      });
    let timeout: NodeJS.Timeout | undefined;
    try {
      const start = performance.now();
      host.close();
      expect(acpClose).toHaveBeenCalledOnce();
      const closed = await Promise.race([
        host.closed.then(() => true),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), 3_500);
        }),
      ]);
      expect(closed).toBe(true);
      expect(performance.now() - start).toBeGreaterThanOrEqual(1_950);
    } finally {
      clearTimeout(timeout);
      finish();
    }
  });

  it.skipIf(process.platform === "win32")(
    "finishes shutdown inside runner grace with a resistant usage process",
    async () => {
      const path = join(process.env.KAOIRO_MUSE_TEST_ROOT!, "usage-pid");
      const { host, run } = await started({ env: { ...process.env,
        KAOIRO_TEST_USAGE_HANG_FILE: path,
      } });
      const pid = await readPidMarker(path, 5_000);
      const start = performance.now();
      host.close();
      await run;
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(existsSync(path + ".term")).toBe(true);
      expect(readFileSync(path + ".member", "utf8")).toBe("SIGTERM");
      expect(() => process.kill(-pid, 0)).toThrow();
    },
  );

  it.each([undefined, "fixture-session"])(
    "passes the exact launch persona and keeps prompts clean: %s", async (resumeSessionId) => {
      const path = join(tmpdir(), `muse-persona-args-${process.pid}.json`);
      const prompts = `${path}.prompts`;
      const persona = '日本語 😀 "quote" \\ path\n${HOME} ${ \u0000';
      try {
        const { host } = await started({ personaPrompt: persona,
          ...(resumeSessionId ? { resumeSessionId } : {}),
          env: { ...process.env, KAOIRO_TEST_LAUNCH_FILE: path,
            KAOIRO_TEST_MUSE_PROMPTS_FILE: prompts } });
        await host.send("hello");
        const args = JSON.parse(readFileSync(path, "utf8")).args as string[];
        const index = args.indexOf("-c");
        expect(index).toBeGreaterThanOrEqual(0);
        const arg = args[index + 1]!;
        expect(arg.startsWith("run.system_prompt_append=")).toBe(true);
        expect(JSON.parse(arg.slice("run.system_prompt_append=".length))).toBe(persona);
        expect(JSON.parse(readFileSync(prompts, "utf8"))).toBe("hello");
      } finally {
        rmSync(path, { force: true });
        rmSync(prompts, { force: true });
      }
    },
  );

  it.each([16_383, 16_384, 16_385])(
    "checks encoded UTF-8 argument size %i before spawn", async (size) => {
      const path = join(tmpdir(), `muse-persona-limit-${process.pid}.json`);
      const prefix = Buffer.byteLength('run.system_prompt_append=""');
      const special = '界"\\\n\u0001';
      const encodedSize = Buffer.byteLength(JSON.stringify(special)) - 2;
      const persona = special + "x".repeat(size - prefix - encodedSize);
      const envelopes: Envelope[] = [];
      const host = new MuseHost({ config, cwd: process.cwd(), personaPrompt: persona,
        send: (e) => envelopes.push(e), decidePermission: async () => ({ allow: true }),
        executable, env: { ...process.env, KAOIRO_TEST_LAUNCH_FILE: path } });
      hosts.push(host);
      try {
        const run = host.run();
        void run.catch(() => {});
        if (size <= 16_384) {
          await vi.waitFor(() => expect(host.state).toBe("waiting_input"),
            { timeout: 5_000 });
          expect(existsSync(path)).toBe(true);
        } else {
          await vi.waitFor(() => expect(["error", "waiting_input"])
            .toContain(host.state), { timeout: 5_000 });
          expect(host.state).toBe("error");
          await expect(run).rejects.toThrow(/16385 bytes.*16384/);
          await expect(run).rejects.not.toThrow(persona);
          expect(existsSync(path)).toBe(false);
          expect(JSON.stringify(envelopes))
            .not.toContain(JSON.stringify(persona).slice(1, -1));
        }
      } finally { rmSync(path, { force: true }); }
    },
  );

  it("masks the error envelope and keeps peer detail generic", async () => {
    const turns: NonNullable<MuseHostOptions["onTurnEnd"]> extends
      (turn: infer T) => void ? T[] : never = [];
    const message = "rate limit https://user:s3cr3t@example.test/v1?token=abcd1234#fragment " +
      "/home/operator/.config/credentials Authorization: Bearer secret123456";
    const { host, envelopes } = await started({
      env: { ...process.env, KAOIRO_TEST_MUSE_PROMPT_ERROR: JSON.stringify({
        code: -32603, message, data: { marker: "DATA_MARKER_1278" },
      }) },
      onTurnEnd: (turn) => turns.push(turn),
    });
    await expect(host.send("fail", undefined, ["conversation"])).rejects.toBeInstanceOf(RequestError);
    const result = envelopes.find((e) => e.type === "result")!;
    expect(result.payload).toMatchObject({ is_error: true,
      error_code: "muse_turn_failed" });
    expect(result.payload.error_summary).toBeUndefined();
    expect(result.payload.error_subtype).toBeUndefined();
    const detail = String(result.payload.error_detail);
    expect(detail).toContain("-32603");
    expect(detail).toContain("[URL]");
    expect(detail).toContain("[PATH]");
    for (const secret of ["secret123456", "s3cr3t", "abcd1234",
      "/home/operator/.config", "DATA_MARKER_1278"]) {
      expect(JSON.stringify({ result, envelopes, turns })).not.toContain(secret);
    }
    expect(turns[0]!.error?.detail).toBe("muse turn failed");
    expect(classifyInterAgentError(turns[0]!.error!).code).toBe("api_error");
  });

  it.each([
    [{ code: -32603, message: "" }, "-32603", "reason unavailable"],
    [{ code: -32603, message: "界".repeat(200) }, "-32603", "界"],
    [{ code: -32603, message: { marker: "MESSAGE_MARKER_1278" } },
      "-32600", "Invalid request"],
    [{ code: { marker: "CODE_MARKER_1278" }, message: "failure" },
      "-32600", "Invalid request"],
  ])("bounds and validates ACP errors %#", async (wireError, code, reason) => {
    const turns: unknown[] = [];
    const { host, envelopes } = await started({
      env: { ...process.env,
        KAOIRO_TEST_MUSE_PROMPT_ERROR: JSON.stringify(wireError) },
      onTurnEnd: (turn) => turns.push(turn),
    });
    const error = await host.send("fail").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RequestError);
    expect((error as RequestError).code).toBe(Number(code));
    const result = envelopes.find((e) => e.type === "result")!;
    const detail = String(result.payload.error_detail);
    expect(detail).toContain(code);
    expect(detail).toContain(reason);
    expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(256);
    if (reason === "界") {
      expect(Buffer.byteLength(detail)).toBeGreaterThan(253);
      expect(detail.length).toBeLessThan(200);
    }
    expect(detail).not.toContain("\ufffd");
    expect(JSON.stringify({ envelopes, turns })).not.toMatch(/(?:MESSAGE|CODE)_MARKER_1278/);
  });

  it("does not disclose generic exception message or stack", async () => {
    const { RecoveryReporter } = await import("@kaoiro/wrapper-core");
    const recovery = new RecoveryReporter(config, undefined, () => {});
    const turns: unknown[] = [];
    const { host, envelopes } = await started({ recovery,
      onTurnEnd: (turn) => turns.push(turn) });
    vi.spyOn(recovery, "confirm").mockImplementation(() => {
      throw new Error("GENERIC_MARKER_1278");
    });
    await expect(host.send("hello")).rejects.toThrow("GENERIC_MARKER_1278");
    const result = envelopes.find((e) => e.type === "result")!;
    expect(result.payload.error_detail).toBe("muse turn failed (reason unavailable)");
    expect(JSON.stringify({ envelopes, turns })).not.toContain("GENERIC_MARKER_1278");
  });

  it("runs a text turn and publishes the reply, the result and context usage", async () => {
    const { host, envelopes } = await started();
    await host.send("hello");
    const result = envelopes.find((e) => e.type === "result");
    expect(result?.payload).toMatchObject({ text: "echo:hello", is_error: false });
    const assistant = envelopes.filter(
      (e) => e.type === "log" && e.payload.kind === "assistant",
    );
    expect(assistant.map((e) => e.payload.text)).toEqual(["echo:hello"]);
    expect(host.statusExtSnapshot()).toMatchObject({
      engine: "muse",
      model: "muse-spark-1.3",
      context: { used_tokens: 100, max_tokens: 1000, used_percentage: 10 },
    });
  });

  it("relays the in-progress ACP plan entry as a system log", async () => {
    const { host, envelopes } = await started();
    await host.send("plan-update");
    const logs = envelopes.filter((e) =>
      e.type === "log" && e.payload.kind === "system" &&
      typeof e.payload.text === "string" && e.payload.text.startsWith("Plan: "),
    );
    expect(logs.map((e) => e.payload.text)).toEqual(["Plan: Write the reply"]);
    expect(envelopes.some((e) => e.type === "task")).toBe(false);
  });

  it("sends only user text on each turn", async () => {
    const promptsFile = join(tmpdir(), `kaoiro-muse-prompts-${process.pid}.jsonl`);
    rmSync(promptsFile, { force: true });
    process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE = promptsFile;
    try {
      const { host, envelopes } = await started();
      await host.send("one");
      await host.send("two");
      const results = envelopes.filter((e) => e.type === "result");
      expect(results.map((e) => e.payload.text)).toEqual(["echo:one", "echo:two"]);
      const prompts = readFileSync(promptsFile, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as string);
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toBe("one");
      expect(prompts[1]).toBe("two");
    } finally {
      delete process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE;
      rmSync(promptsFile, { force: true });
    }
  });

  it("sends only user text on a resumed session", async () => {
    const promptsFile = join(tmpdir(), `kaoiro-muse-prompts-resume-${process.pid}.jsonl`);
    rmSync(promptsFile, { force: true });
    process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE = promptsFile;
    try {
      const { host } = await started({ resumeSessionId: "fixture-session" });
      await host.send("hello");
      const prompts = readFileSync(promptsFile, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as string);
      expect(prompts[0]).toBe("hello");
    } finally {
      delete process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE;
      rmSync(promptsFile, { force: true });
    }
  });

  it("sends only user text after a failed prompt", async () => {
    const promptsFile = join(tmpdir(), `kaoiro-muse-prompts-retry-${process.pid}.jsonl`);
    rmSync(promptsFile, { force: true });
    process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE = promptsFile;
    process.env.KAOIRO_TEST_MUSE_FAIL_FIRST_PROMPT = "1";
    try {
      const { host } = await started();
      await expect(host.send("one")).rejects.toThrow();
      await host.send("two");
      const prompts = readFileSync(promptsFile, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as string);
      expect(prompts).toHaveLength(2);
      expect(prompts).toEqual(["one", "two"]);
    } finally {
      delete process.env.KAOIRO_TEST_MUSE_PROMPTS_FILE;
      delete process.env.KAOIRO_TEST_MUSE_FAIL_FIRST_PROMPT;
      rmSync(promptsFile, { force: true });
    }
  });

  it("sends only user text after a refusal", async () => {
    const path = join(tmpdir(), `kaoiro-muse-refusal-${process.pid}.jsonl`);
    rmSync(path, { force: true });
    try {
      const { host } = await started({ env: { ...process.env,
        KAOIRO_TEST_MUSE_PROMPTS_FILE: path } });
      await host.send("refuse");
      await host.send("next");
      const inputs = readFileSync(path, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line));
      expect(inputs).toEqual(["refuse", "next"]);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("ignores stale persona delivery evidence for a fresh session", async () => {
    const checkpoint = join(tmpdir(), `muse-fresh-evidence-${process.pid}.json`);
    const prompts = `${checkpoint}.prompts`;
    const cfg = { ...config, recovery_checkpoint_path: checkpoint,
      muse_persona_delivered: true };
    try {
      const { RecoveryReporter } = await import("@kaoiro/wrapper-core");
      const { host } = await started({ config: cfg,
        recovery: new RecoveryReporter(cfg, undefined, () => {}, true),
        env: { ...process.env, KAOIRO_TEST_MUSE_PROMPTS_FILE: prompts } });
      expect(JSON.parse(readFileSync(checkpoint, "utf8")))
        .toMatchObject({ state: "unbound", muse_persona_delivered: false });
      await host.send("fresh");
      expect(JSON.parse(readFileSync(prompts, "utf8"))).toBe("fresh");
    } finally {
      rmSync(checkpoint, { force: true });
      rmSync(prompts, { force: true });
    }
  });

  it("selects the ask-before-actions approval mode and reports it", async () => {
    const { host } = await started();
    expect(host.statusExtSnapshot()).toMatchObject({
      approval_mode: { id: "promptUnmatched", name: "Ask before unmatched actions" },
    });
    const resumed = await started({ resumeSessionId: "fixture-session" });
    expect(resumed.host.statusExtSnapshot()).toMatchObject({
      approval_mode: { id: "promptUnmatched" },
    });
  });

  // Issue #222 H14: the self projection keeps Muse's own approval mode.
  it("keeps the approval mode in whoami exactly as the host reports it", async () => {
    const { host } = await started();
    const tool = new InterAgentTool({
      config,
      getState: () => host.state,
      send: () => {},
      getWhoami: () => ({ agent_id: config.agent_id, persona: config.persona, state: host.state,
        ...host.statusSnapshot() }) as WhoamiSnapshot,
    });
    const self = JSON.parse((await tool.whoami()).content[0]!.text) as Record<string, any>;
    const reported = host.statusSnapshot().approval_mode as Record<string, unknown>;
    expect(Object.keys(reported).sort()).toEqual(["available", "id", "name"]);
    expect(self.approval_mode).toEqual(reported);
  });

  it.each([
    "KAOIRO_TEST_MODE_MISSING",
    "KAOIRO_TEST_MODE_CURRENT_UNADVERTISED",
    "KAOIRO_TEST_MODE_REJECT",
    "KAOIRO_TEST_MODE_NO_UPDATE",
    "KAOIRO_TEST_MODE_CONFLICT",
    "KAOIRO_TEST_MODE_CONFIG_CONFLICT",
  ])("rejects unconfirmed approval mode: %s", async (key) => {
    const prompts = join(tmpdir(), `kaoiro-muse-mode-${process.pid}.jsonl`);
    rmSync(prompts, { force: true });
    const host = new MuseHost({
      config: { ...config }, cwd: process.cwd(), personaPrompt: "persona",
      send: () => {}, decidePermission: async () => ({ allow: true }),
      executable, env: { ...process.env, [key]: "1", KAOIRO_TEST_MUSE_PROMPTS_FILE: prompts },
    });
    hosts.push(host);
    try {
      await expect(host.run("must not run")).rejects.toThrow();
      expect(existsSync(prompts)).toBe(false);
    } finally {
      rmSync(prompts, { force: true });
    }
  });

  it("stops when the native approval mode changes after startup", async () => {
    const { host, run } = await started();
    const turn = host.send("unsafe-mode");
    await expect(turn).rejects.toThrow();
    await expect(run).rejects.toThrow(/approval mode/);
    await expect(host.send("later")).rejects.toThrow();
  });

  it.each([[undefined, undefined], ["fixture-session", undefined],
    [undefined, "off"], ["fixture-session", "off"]])(
    "preserves native environment on fresh and resumed launch: %s, trust %s",
    async (resumeSessionId, trust) => {
      const path = join(tmpdir(), `kaoiro-muse-launch-${process.pid}.json`);
      rmSync(path, { force: true });
      try {
        const env = { PATH: process.env.PATH!, HOME: process.env.HOME!,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME!, KAOIRO_TEST_LAUNCH_FILE: path,
          KAOIRO_TEST_SENTINEL: "unchanged", MUSE_EXPERIMENTAL_ACP: "off",
          MUSE_TEST_SANDBOX: "upstream", MUSE_TEST_NETWORK: "upstream",
          ...(trust ? { KAOIRO_MUSE_TRUST_WORKSPACE: trust } : {}) };
        await started({ ...(resumeSessionId ? { resumeSessionId } : {}), env });
        const launch = JSON.parse(readFileSync(path, "utf8"));
        const isolationKeys = new Set([
          "DBUS_SESSION_BUS_ADDRESS", "DOCKER_CONFIG", "DOCKER_HOST", "GH_CONFIG_DIR",
          "KAOIRO_TEST_ISOLATION_CHILD", "KAOIRO_TEST_ISOLATION_FOREIGN",
          "KAOIRO_TEST_ISOLATION_INERT", "KAOIRO_TEST_ISOLATION_ROOTS",
          "NODE_OPTIONS", "XDG_RUNTIME_DIR",
        ]);
        const relevant = Object.fromEntries(Object.entries(launch.env).filter(([key]) =>
          !isolationKeys.has(key)));
        expect(launch.args).toContain("acp");
        expect(launch.args.includes("--trust-workspace")).toBe(trust === undefined);
        expect(relevant).toEqual(env);
      } finally {
        rmSync(path, { force: true });
      }
    },
  );

  it.each([undefined, "fixture-session"])(
    "rejects sandbox and network restrictions before native launch: %s",
    async (resumeSessionId) => {
      const path = join(tmpdir(), `kaoiro-muse-rejected-${process.pid}.json`);
      rmSync(path, { force: true });
      for (const restriction of [{ sandbox: "read-only" as const },
        { network_access: false }]) {
        const host = new MuseHost({ config: { ...config, ...restriction },
          cwd: process.cwd(), personaPrompt: "persona", send: () => {},
          decidePermission: async () => ({ allow: true }), executable,
          ...(resumeSessionId ? { resumeSessionId } : {}), env: { ...process.env, KAOIRO_TEST_LAUNCH_FILE: path } });
        hosts.push(host);
        await expect(host.run()).rejects.toThrow(/does not accept/);
        expect(existsSync(path)).toBe(false);
      }
    },
  );

  it("cancels a pending approval if the native mode becomes unsafe", async () => {
    const path = join(tmpdir(), `kaoiro-muse-permission-${process.pid}.json`);
    rmSync(path, { force: true });
    let decisionSignal: AbortSignal | undefined;
    try {
      const { host, run } = await started({
        env: { ...process.env, KAOIRO_TEST_PERMISSION_FLIP: "1",
          KAOIRO_TEST_PERMISSION_RESULT: path },
        decidePermission: async (_name, _input, signal) => {
          decisionSignal = signal;
          await new Promise((resolve) => setTimeout(resolve, 120));
          return { allow: true };
        },
      });
      const turn = host.send("permission").then(() => false, () => true);
      await expect(run).rejects.toThrow(/approval mode/);
      expect(await turn).toBe(true);
      expect(decisionSignal?.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("refuses launch restriction inputs before start", async () => {
    const host = new MuseHost({
      config: { ...config, sandbox: "read-only" },
      cwd: process.cwd(),
      personaPrompt: "PERSONA_AND_FOOTER",
      send: () => {},
      decidePermission: async () => ({ allow: true }),
      executable,
    });
    hosts.push(host);
    await expect(host.run()).rejects.toThrow(/does not accept sandbox/);
  });

  it("unblocks startup on close and closes a late listener", async () => {
    const actualListen = ToolHost.listen.bind(ToolHost);
    let release!: () => void;
    let late!: ToolHost;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const listen = vi.spyOn(ToolHost, "listen").mockImplementation(async (...args) => {
      await gate;
      late = await actualListen(...args);
      vi.spyOn(late, "close");
      return late;
    });
    const host = new MuseHost({
      config: { ...config }, cwd: process.cwd(), personaPrompt: "persona",
      send: () => {}, decidePermission: async () => ({ allow: true }), executable,
    });
    hosts.push(host);
    const run = host.run();
    await vi.waitFor(() => expect(listen).toHaveBeenCalled(), { timeout: 5_000 });
    host.close();
    await run;
    expect(host.processId).toBeUndefined();
    release();
    await vi.waitFor(() => expect(late?.close).toHaveBeenCalledTimes(1));
  });

  it("closes a listener that arrives after the startup deadline", async () => {
    const actualListen = ToolHost.listen.bind(ToolHost);
    let release!: () => void;
    let late!: ToolHost;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(ToolHost, "listen").mockImplementation(async (...args) => {
      await gate;
      late = await actualListen(...args);
      vi.spyOn(late, "close");
      return late;
    });
    const host = new MuseHost({ config: { ...config }, cwd: process.cwd(),
      personaPrompt: "persona", send: () => {}, executable, startupTimeoutMs: 100,
      decidePermission: async () => ({ allow: true }) });
    hosts.push(host);
    try {
      await expect(host.run()).rejects.toThrow(/startup did not finish/);
      expect(host.processId).toBeUndefined();
    } finally {
      release();
      await vi.waitFor(() => expect(late?.close).toHaveBeenCalledTimes(1));
    }
  });

  it("times out a startup whose initialize never answers", async () => {
    process.env.KAOIRO_TEST_MUSE_HANG_INIT = "1";
    try {
      const host = new MuseHost({
        config: { ...config },
        cwd: process.cwd(),
        personaPrompt: "PERSONA_AND_FOOTER",
        send: () => {},
        decidePermission: async () => ({ allow: true }),
        executable,
        startupTimeoutMs: 300,
      });
      hosts.push(host);
      await expect(host.run()).rejects.toThrow(/startup did not finish/);
    } finally {
      delete process.env.KAOIRO_TEST_MUSE_HANG_INIT;
    }
  });

  it("ends run when closed during a pending initialize RPC", async () => {
    const host = new MuseHost({ config: { ...config }, cwd: process.cwd(),
      personaPrompt: "persona", send: () => {}, executable,
      env: { ...process.env, KAOIRO_TEST_MUSE_HANG_INIT: "1" },
      decidePermission: async () => ({ allow: true }) });
    hosts.push(host);
    const run = host.run();
    await vi.waitFor(() => expect(host.processId).toBeDefined(), { timeout: 4_000 });
    host.close();
    await run;
  });

  it.each(["KAOIRO_TEST_MUSE_HANG_NEW", "KAOIRO_TEST_MUSE_HANG_MODE"])(
    "aborts a pending session RPC on close: %s", async (key) => {
      let rpcSent = false;
      const method = key.endsWith("NEW") ? "session/new" : "session/set_mode";
      const host = new MuseHost({ config: { ...config }, cwd: process.cwd(),
        personaPrompt: "persona", send: () => {}, executable,
        env: { ...process.env, [key]: "1" },
        onMetadata: (event) => {
          if (event.direction === "out" && event.method === method) rpcSent = true;
        },
        decidePermission: async () => ({ allow: true }) });
      hosts.push(host);
      const run = host.run();
      await vi.waitFor(() => expect(rpcSent).toBe(true), { timeout: 4_000 });
      host.close();
      await run;
    },
  );

  it.each(["KAOIRO_TEST_MUSE_HANG_NEW", "KAOIRO_TEST_MUSE_HANG_MODE"])(
    "times out a pending session RPC: %s", async (key) => {
      const host = new MuseHost({ config: { ...config }, cwd: process.cwd(),
        personaPrompt: "persona", send: () => {}, executable, startupTimeoutMs: 500,
        env: { ...process.env, [key]: "1" },
        decidePermission: async () => ({ allow: true }) });
      hosts.push(host);
      await expect(host.run()).rejects.toThrow(/startup did not finish/);
    },
  );

  it.each(["KAOIRO_TEST_MUSE_HANG_NEW", "KAOIRO_TEST_MUSE_HANG_MODE"])(
    "reaches the session RPC before its startup deadline: %s", async (key) => {
      let rpcSent = false;
      const method = key.endsWith("NEW") ? "session/new" : "session/set_mode";
      const host = new MuseHost({ config: { ...config }, cwd: process.cwd(),
        personaPrompt: "persona", send: () => {}, executable,
        startupTimeoutMs: 5_000,
        env: { ...process.env, [key]: "1" },
        onMetadata: (event) => {
          if (event.direction === "out" && event.method === method) rpcSent = true;
        },
        decidePermission: async () => ({ allow: true }) });
      hosts.push(host);
      await expect(host.run()).rejects.toThrow(/startup did not finish/);
      expect(rpcSent).toBe(true);
    }, 8_000,
  );

  it.each([[undefined, "kaoiro passed folder trust"],
    ["off", "kaoiro did not pass folder trust"]])(
    "reports kaoiro tools that never connect, trust %s", async (trust, said) => {
      const { host, envelopes } = await started({ env: { ...process.env,
        KAOIRO_TEST_MUSE_NO_MCP: "1", KAOIRO_MUSE_TRUST_WORKSPACE: trust } });
      await host.send("hello");
      const notices = envelopes.filter((e) => e.type === "log" &&
        e.payload.kind === "system" && String(e.payload.text).includes("not connected"));
      expect(notices).toHaveLength(1);
      expect(notices[0]!.payload.text).toContain(said);
    });

  it("reports kaoiro tools as missing after rejected MCP authentication", async () => {
    const { host, envelopes } = await started({
      env: { ...process.env, KAOIRO_TEST_MUSE_BAD_AUTH: "1",
        KAOIRO_TEST_MCP_ON_PROMPT: "1" },
    });
    await host.send("hello");
    expect(envelopes.some((e) => e.type === "log" &&
      String(e.payload.text).includes("not connected"))).toBe(true);
  });

  it("recognizes an MCP connection during the first prompt", async () => {
    const { host, envelopes } = await started({
      env: { ...process.env, KAOIRO_TEST_MCP_ON_PROMPT: "1" },
    });
    await host.send("hello");
    expect(envelopes.some((e) => e.type === "log" &&
      String(e.payload.text).includes("not connected"))).toBe(false);
  });

  it("publishes waiting_permission and pauses while a request is pending", async () => {
    let hostRef: MuseHost | undefined;
    const decide = vi.fn(async () => {
      hostRef!.setPendingPermission({
        request_id: "perm-1",
        tool_name: "write fixture",
        ts: new Date().toISOString(),
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      hostRef!.setPendingPermission(null);
      return { allow: true };
    });
    const startedHost = await started({ decidePermission: decide });
    hostRef = startedHost.host;
    await startedHost.host.send("permission");
    const states = startedHost.envelopes
      .filter((e) => e.type === "state_change")
      .map((e) => e.state);
    expect(states).toContain("waiting_permission");
    expect(startedHost.envelopes.find((e) => e.type === "result")?.payload)
      .toMatchObject({ text: "allowed" });
  });

  it.each([
    ["peer", "hello"], ["question", "permission"], ["interrupt", "sleep"],
  ] as const)("sets the first completion after %s input", async (mode, input) => {
    let activeHost: MuseHost;
    const decidePermission = vi.fn(async () => {
      activeHost.setPendingQuestion({ request_id: "q", questions: [], ts: "now" });
      activeHost.setPendingQuestion(null);
      return { allow: true };
    });
    const { host, envelopes } = await started({ decidePermission });
    activeHost = host;
    const start = envelopes.length;
    const turn = host.send(input, undefined, ["cid"]);
    if (mode === "interrupt") {
      await vi.waitFor(() => expect(host.state).toBe("tool_running"));
      await host.interrupt();
    }
    await turn;
    if (mode === "question") expect(decidePermission).toHaveBeenCalledOnce();
    if (mode === "interrupt") {
      expect(envelopes.find(e => e.type === "result")?.ext.interrupted).toBe(true);
    }
    const waits = envelopes.slice(start)
      .filter(e => e.type === "state_change" && e.state === "waiting_input");
    const expected = mode === "peer" ? "peer" : undefined;
    expect(waits.map(e => e.ext.turn_origin)).toEqual([expected, expected]);
    host.renameDisplayName("Renamed", 1);
    expect(envelopes.at(-1)?.ext.turn_origin).toBeUndefined();
  });

  it("clears overlapping permission and question wait states", async () => {
    const { host } = await started();
    const turn = host.send("sleep");
    await vi.waitFor(() => expect(host.state).toBe("tool_running"));
    host.setPendingPermission({ request_id: "p", tool_name: "tool", ts: "now" });
    expect(host.state).toBe("waiting_permission");
    host.setPendingQuestion({ request_id: "q", questions: [], ts: "now" });
    expect(host.state).toBe("waiting_permission");
    host.setPendingPermission(null);
    expect(host.state).toBe("waiting_question");
    host.setPendingQuestion(null);
    expect(host.state).toBe("tool_running");
    await host.interrupt();
    await turn;
  });

  it.each(["permission", "question"])(
    "pauses inactivity during %s and rearms after resolution", async (kind) => {
      const { host, envelopes } = await started({ watchdogTimeoutMs: 120 });
      const turn = host.send("sleep");
      await vi.waitFor(() => expect(host.state).toBe("tool_running"));
      if (kind === "permission") {
        host.setPendingPermission({ request_id: "p", tool_name: "tool", ts: "now" });
      } else {
        host.setPendingQuestion({ request_id: "q", questions: [], ts: "now" });
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(envelopes.some((e) => e.type === "result")).toBe(false);
      if (kind === "permission") host.setPendingPermission(null);
      else host.setPendingQuestion(null);
      const finished = await Promise.race([
        turn.then(() => true, () => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
      ]);
      expect(finished).toBe(true);
      expect(envelopes.find((e) => e.type === "result")?.ext)
        .toMatchObject({ interrupted: true });
    },
  );

  it("records the native session in the recovery checkpoint", async () => {
    const checkpoint = join(tmpdir(), `kaoiro-muse-recovery-${process.pid}.json`);
    rmSync(checkpoint, { force: true });
    const { RecoveryReporter } = await import("@kaoiro/wrapper-core");
    try {
      const recoveryConfig = { ...config, recovery_checkpoint_path: checkpoint };
      const first = await started({
        config: recoveryConfig,
        recovery: new RecoveryReporter(recoveryConfig, undefined, () => {}),
      });
      await first.host.send("hello");
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual({
        version: 1,
        state: "live",
        session_id: "fixture-session",
      });
      first.host.close();
      await first.host.closed;
      // A restarted wrapper with the same checkpoint resumes the same id.
      const second = await started({
        config: recoveryConfig,
        resumeSessionId: "fixture-session",
        recovery: new RecoveryReporter(recoveryConfig, "fixture-session", () => {}),
      });
      await second.host.send("again");
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual({
        version: 1,
        state: "live",
        session_id: "fixture-session",
      });
    } finally {
      rmSync(checkpoint, { force: true });
    }
  });

  it("blocks recovery when the watchdog cancellation grace expires", async () => {
    const checkpoint = join(tmpdir(), `kaoiro-muse-watchdog-${process.pid}.json`);
    rmSync(checkpoint, { force: true });
    const { RecoveryReporter } = await import("@kaoiro/wrapper-core");
    try {
      const recoveryConfig = { ...config, recovery_checkpoint_path: checkpoint };
      const recovery = new RecoveryReporter(recoveryConfig, undefined, () => {});
      const { host, run } = await started({ config: recoveryConfig, recovery,
        watchdogTimeoutMs: 100, env: { ...process.env, KAOIRO_TEST_IGNORE_CANCEL: "1" } });
      const turn = host.send("sleep").then(() => false, () => true);
      await expect(run).rejects.toThrow(/watchdog/);
      expect(await turn).toBe(true);
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toMatchObject({
        state: "blocked", reason: "watchdog", session_id: "fixture-session",
      });
    } finally {
      rmSync(checkpoint, { force: true });
    }
  }, 10_000);

  it("retains a candidate on an unclassified resume failure", async () => {
    const checkpoint = join(tmpdir(), `kaoiro-muse-candidate-${process.pid}.json`);
    rmSync(checkpoint, { force: true });
    const { RecoveryReporter } = await import("@kaoiro/wrapper-core");
    try {
      const recoveryConfig = { ...config, recovery_checkpoint_path: checkpoint,
        recovery_resume_kind: "candidate" as const };
      const recovery = new RecoveryReporter(recoveryConfig, "unknown", () => {});
      const host = new MuseHost({ config: recoveryConfig, cwd: process.cwd(),
        personaPrompt: "persona", send: () => {}, executable, recovery,
        resumeSessionId: "unknown", decidePermission: async () => ({ allow: true }) });
      hosts.push(host);
      await expect(host.run()).rejects.toThrow(/could not resume/);
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual({
        version: 1, state: "unbound", candidate_id: "unknown",
      });
    } finally {
      rmSync(checkpoint, { force: true });
    }
  });

  it("preserves the watchdog grace when interrupted after watchdog cancel", async () => {
    const checkpoint = join(tmpdir(), `muse-watchdog-interrupt-${process.pid}.json`);
    const cancels = `${checkpoint}.cancels`;
    const cfg = { ...config, recovery_checkpoint_path: checkpoint };
    try {
      const { RecoveryReporter } = await import("@kaoiro/wrapper-core");
      const recovery = new RecoveryReporter(cfg, undefined, () => {});
      const { host, run } = await started({ config: cfg, recovery,
        watchdogTimeoutMs: 100, env: { ...process.env,
          KAOIRO_TEST_IGNORE_CANCEL: "1", KAOIRO_TEST_CANCEL_FILE: cancels,
          KAOIRO_TEST_PROGRESS_ON_CANCEL: "1" } });
      const turn = host.send("sleep").then(() => false, () => true);
      await vi.waitFor(() => expect(existsSync(cancels)).toBe(true), { timeout: 5_000 });
      await host.interrupt();
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(readFileSync(cancels, "utf8").trim().split("\n")).toHaveLength(1);
      await expect(run).rejects.toThrow(/watchdog/);
      expect(await turn).toBe(true);
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toMatchObject({
        state: "blocked", reason: "watchdog", session_id: "fixture-session",
      });
    } finally {
      rmSync(checkpoint, { force: true });
      rmSync(cancels, { force: true });
    }
  }, 10_000);

  it("does not report success when the checkpoint cannot be confirmed", async () => {
    const checkpoint = join(tmpdir(), `kaoiro-muse-fail-recovery-${process.pid}.json`);
    const tmp = `${checkpoint}.tmp`;
    rmSync(checkpoint, { force: true });
    rmSync(tmp, { force: true, recursive: true });
    const { RecoveryReporter } = await import("@kaoiro/wrapper-core");
    try {
      const recoveryConfig = { ...config, recovery_checkpoint_path: checkpoint };
      const recovery = new RecoveryReporter(recoveryConfig, undefined, () => {});
      const { host, envelopes } = await started({ config: recoveryConfig, recovery });
      mkdirSync(tmp);
      await expect(host.send("hello")).rejects.toThrow();
      expect(envelopes.filter((e) => e.type === "result")
        .some((e) => e.payload.is_error === false)).toBe(false);
      expect(recovery.failure?.exitCode).toBe(79);
    } finally {
      rmSync(tmp, { force: true, recursive: true });
      rmSync(checkpoint, { force: true });
    }
  });

  it("preserves rollback-compatible persona checkpoint state across resume", async () => {
    const checkpoint = join(tmpdir(), `kaoiro-muse-persona-${process.pid}.json`);
    const prompts = join(tmpdir(), `kaoiro-muse-persona-${process.pid}.jsonl`);
    rmSync(checkpoint, { force: true });
    rmSync(prompts, { force: true });
    const { RecoveryReporter } = await import("@kaoiro/wrapper-core");
    try {
      const cfg = { ...config, recovery_checkpoint_path: checkpoint };
      const env = { ...process.env, KAOIRO_TEST_MUSE_PROMPTS_FILE: prompts };
      const first = await started({ config: cfg, env,
        recovery: new RecoveryReporter(cfg, undefined, () => {}, true) });
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toMatchObject({
        state: "unbound", candidate_id: "fixture-session", muse_persona_delivered: false,
      });
      await first.host.send("fresh");
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toMatchObject({
        state: "live", session_id: "fixture-session", muse_persona_delivered: false,
      });
      first.host.close();
      await first.host.closed;
      const candidate = { ...cfg, recovery_resume_kind: "candidate" as const };
      const second = await started({ config: candidate, env, resumeSessionId: "fixture-session",
        recovery: new RecoveryReporter(candidate, "fixture-session", () => {}, true) });
      await second.host.send("first");
      expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toMatchObject({
        state: "live", session_id: "fixture-session", muse_persona_delivered: false,
      });
      second.host.close();
      await second.host.closed;
      const confirmed = { ...cfg, muse_persona_delivered: true };
      const third = await started({ config: confirmed, env, resumeSessionId: "fixture-session",
        recovery: new RecoveryReporter(confirmed, "fixture-session", () => {}, true) });
      await third.host.send("second");
      const inputs = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(inputs).toEqual(["fresh", "first", "second"]);
      expect(JSON.parse(readFileSync(checkpoint, "utf8")))
        .toMatchObject({ state: "live", muse_persona_delivered: true });
    } finally {
      rmSync(checkpoint, { force: true });
      rmSync(prompts, { force: true });
    }
  });

  it("fails a turn the agent rejects and keeps the host usable", async () => {
    const { host, envelopes } = await started();
    await expect(host.send("fail")).rejects.toThrow();
    expect(envelopes.find((e) => e.type === "result")?.payload)
      .toMatchObject({ is_error: true, error_code: "muse_turn_failed" });
    await host.send("again");
    expect(host.state).toBe("waiting_input");
  });

  it("routes an ACP permission request through decidePermission", async () => {
    const decide = vi.fn(async () => ({ allow: true }));
    const { host, envelopes } = await started({ decidePermission: decide });
    await host.send("permission");
    expect(decide).toHaveBeenCalledWith(
      "write fixture",
      { path: "x", tool_call_id: "perm-tool" },
      expect.anything(),
      { omitted: false },
    );
    expect(envelopes.find((e) => e.type === "result")?.payload)
      .toMatchObject({ text: "allowed" });
  });

  it("answers a denied permission with the reject option", async () => {
    const { host, envelopes } = await started({
      decidePermission: async () => ({ allow: false }),
    });
    await host.send("permission");
    expect(envelopes.find((e) => e.type === "result")?.payload)
      .toMatchObject({ text: "denied" });
  });

  it("interrupts a running turn with session/cancel", async () => {
    const path = join(tmpdir(), `kaoiro-muse-cancel-${process.pid}.jsonl`);
    rmSync(path, { force: true });
    const { host, envelopes } = await started({ env: { ...process.env,
      KAOIRO_TEST_MUSE_PROMPTS_FILE: path } });
    try {
      const turn = host.send("sleep");
      await vi.waitFor(() => expect(host.state).toBe("tool_running"), {
        timeout: 5_000,
      });
      await host.interrupt();
      await turn;
      expect(envelopes.find((e) => e.type === "result")?.ext)
        .toMatchObject({ interrupted: true, stop_reason: "cancelled" });
      await host.send("next");
      const inputs = readFileSync(path, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line));
      expect(inputs).toEqual(["sleep", "next"]);
    } finally { rmSync(path, { force: true }); }
  });

  it.each([undefined, "fixture-session"])(
    "rejects live selection and reports the session response: %s", async (resumeSessionId) => {
      const { host } = await started({ ...(resumeSessionId ? { resumeSessionId } : {}) });
      expect(host.statusExtSnapshot()).toMatchObject({
        model: "muse-spark-1.3",
        session_capabilities: { supports_model_switch: false, supports_effort_switch: false },
      });
      await expect(host.setModel("muse-wonder")).rejects.toThrow(/unsupported/);
      await expect(host.setEffort("low")).rejects.toThrow(/unsupported/);
      await expect(host.send("partial-update")).resolves.toBeUndefined();
      expect(host.statusExtSnapshot()).toMatchObject({ model: "muse-spark-1.3" });
      expect(host.statusExtSnapshot()).not.toHaveProperty("effort");
      await expect(host.send("next")).resolves.toBeUndefined();
    },
  );

  it("passes the launch model to native argv", async () => {
    const path = join(tmpdir(), `muse-model-argv-${process.pid}.json`);
    rmSync(path, { force: true });
    try {
      await started({ config: { ...config, model: "muse-wonder" },
        env: { ...process.env, KAOIRO_TEST_LAUNCH_FILE: path } });
      const args = JSON.parse(readFileSync(path, "utf8")).args as string[];
      expect(args[args.indexOf("--model") + 1]).toBe("muse-wonder");
    } finally { rmSync(path, { force: true }); }
  });

  it("stops when a config notification reports an unsafe mode", async () => {
    const path = join(tmpdir(), `muse-unsafe-config-${process.pid}.jsonl`);
    rmSync(path, { force: true });
    try {
      const { host, run } = await started({ env: { ...process.env,
        KAOIRO_TEST_MUSE_PROMPTS_FILE: path } });
      const turn = host.send("unsafe-config-mode");
      await expect(turn).rejects.toThrow();
      await expect(run).rejects.toThrow(/approval mode/);
      await expect(host.send("must not run")).rejects.toThrow();
      const inputs = readFileSync(path, "utf8").trim().split("\n");
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toContain("unsafe-config-mode");
    } finally { rmSync(path, { force: true }); }
  });

  it("continues if the selection diagnostic cannot be written", async () => {
    const { host } = await started();
    const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => {
      throw new Error("diagnostic unavailable");
    });
    try {
      await expect(host.send("partial-update")).resolves.toBeUndefined();
      expect(diagnostic).toHaveBeenCalled();
      await expect(host.send("next")).resolves.toBeUndefined();
    } finally { diagnostic.mockRestore(); }
  });

  it("rejects permission-mode and permission switching explicitly", async () => {
    const { host } = await started();
    await expect(host.setPermissionMode("default")).rejects.toThrow(/unsupported/);
    await expect(host.setPermission({
      revision: 1,
      requested: { sandbox: "read-only", approval: "never", network_access: false },
    })).rejects.toThrow(/unsupported/);
  });

  it("rejects unstaged attachment IDs", async () => {
    const { host } = await started();
    await expect(host.send("hi", ["upload-1"])).rejects.toThrow(/must be staged/);
  });

  it("resumes a stored session and refuses an unknown one", async () => {
    const { host } = await started({ resumeSessionId: "fixture-session" });
    await host.send("hello");
    expect(host.state).toBe("waiting_input");
    const failing = new MuseHost({
      config: { ...config },
      cwd: process.cwd(),
      personaPrompt: "PERSONA_AND_FOOTER",
      send: () => {},
      decidePermission: async () => ({ allow: true }),
      executable,
      resumeSessionId: "no-such-session",
    });
    hosts.push(failing);
    await expect(failing.run()).rejects.toThrow(/could not resume/);
  });

  it("serves the kaoiro tools to the agent over HTTP MCP", async () => {
    const toolsFile = join(tmpdir(), `kaoiro-muse-tools-${process.pid}.json`);
    rmSync(toolsFile, { force: true });
    process.env.KAOIRO_TEST_MUSE_TOOLS_FILE = toolsFile;
    try {
      const { host, envelopes } = await started({
        toolDescriptors: [{
          name: "whoami",
          description: "fixture whoami",
          inputSchema: { type: "object", properties: {} },
          handler: async () => ({ content: [{ type: "text", text: "I am the fixture" }] }),
        }],
      });
      // The fixture awaits its MCP connection and tool-list write on this turn.
      await host.send("whoami-tool");
      expect(JSON.parse(readFileSync(toolsFile, "utf8"))).toEqual(["whoami"]);
      const result = envelopes.find((e) => e.type === "result");
      expect(result?.payload.text).toContain("I am the fixture");
    } finally {
      delete process.env.KAOIRO_TEST_MUSE_TOOLS_FILE;
      rmSync(toolsFile, { force: true });
    }
  });
});
