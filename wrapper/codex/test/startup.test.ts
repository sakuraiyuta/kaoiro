import "../../../scripts/test/fixtures/test-isolation.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { resolveAppServerBinary } from "../src/app_server_rpc.js";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { CodexHost } from "../src/host.js";
import { prepareCodexStartup } from "../src/startup.js";
import { AppServerTransport } from "../src/app_server_transport.js";
import { readStartupRateLimits } from "../src/startup_rate_limits.js";
import type {
  CodexRateLimitSnapshot,
  CodexRateLimitWindow,
} from "../src/rollout.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: vi.fn(),
}));

const config: WrapperConfig = {
  agent_id: "startup.codex",
  persona: { id: "momo", name: "もも", sprite_set: "momo" },
  display_name: "もも",
  server_url: "ws://localhost:4000/wrapper",
};

function rateLimitRpcChild() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdout = new PassThrough(), stderr = new PassThrough();
  const methods: string[] = [];
  const stdin = new Writable({ write(chunk, _encoding, done) {
    const request = JSON.parse(String(chunk)) as { id?: number; method: string };
    methods.push(request.method);
    if (request.method === "initialize") {
      stdout.write(JSON.stringify({ id: request.id, result: { userAgent: "fake/1" } }) + "\n");
    } else if (request.method === "account/rateLimits/read") {
      stdout.write(JSON.stringify({ id: request.id, result: { rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: { usedPercent: 23, windowDurationMins: 10080, resetsAt: 1790908233 } },
        other: { limitId: "other", primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: 1790908233 } },
      } } }) + "\n");
    }
    done();
  } });
  Object.assign(child, { stdin, stdout, stderr, exitCode: null, signalCode: null });
  const finish = () => {
    if (child.exitCode !== null) return;
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0, null);
    stdout.end(); stderr.end();
    queueMicrotask(() => child.emit("close", 0, null));
  };
  stdin.on("finish", finish);
  child.kill = () => { finish(); return true; };
  return { child, methods };
}

describe("prepareCodexStartup (issue #241)", () => {
  it.each([
    ["configured", { engine_executable: "/fixture/store/codex" }],
    ["package", {}],
  ] as const)("uses the %s executable for the fresh-idle probe", async (_, settings) => {
    const launch = { ...config, ...settings };
    const { child, methods } = rateLimitRpcChild();
    const sent: Envelope[] = [];
    vi.mocked(spawn).mockReset().mockReturnValue(child);
    const host = new CodexHost(launch, {
      onState: (event) => sent.push(event), appendSystemPrompt: "p", now: () => "T",
    });
    await prepareCodexStartup({ config: launch, prompt: undefined, resumeSessionId: undefined, host,
      link: { setSessionId: () => {}, send: (event) => sent.push(event) },
      sidecar: { bind: () => {} }, printState: () => {}, now: () => "T" });
    expect(sent[0]?.ext).not.toHaveProperty("rate_limits");
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const expectedCommand = "engine_executable" in settings
      ? settings.engine_executable : resolveAppServerBinary();
    expect(vi.mocked(spawn).mock.calls.map(([command, args]) => [command, args]))
      .toEqual([[expectedCommand, [
        "--config", 'approvals_reviewer="user"',
        "--config", 'approval_policy="never"',
        "app-server", "--listen", "stdio://",
      ]]]);
    expect(sent[1]?.ext.rate_limits).toEqual(host.statusSnapshot().rate_limits);
    expect(methods).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
    expect(host.statusSnapshot().rate_limits).toEqual({ seven_day: { utilization: 0.23, resets_at: 1790908233 } });
    host.close();
  });

  it("converts the codex bucket from an RPC child through readStartupRateLimits", async () => {
    const { child, methods } = rateLimitRpcChild();
    const windows = await readStartupRateLimits(undefined, undefined,
      () => new AppServerTransport({ spawnChild: () => child }));
    expect(methods).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
    expect(windows).toEqual(new Map([["seven_day", { utilization: 0.23, resets_at: 1790908233 }]]));
  });

  const startupSources = ["fresh", "empty rollout", "unreadable rollout"];
  it.each(startupSources)("%s: idle precedes the account snapshot", async (source) => {
    const resumeSessionId = source === "fresh" ? undefined : "saved-session";
    const rollout = vi.fn(async () => {
      if (source === "unreadable rollout") throw new Error("unreadable");
      return new Map<CodexRateLimitWindow, CodexRateLimitSnapshot>();
    });
    const sent: Envelope[] = [];
    const hostStates: Envelope[] = [];
    let release!: (value: Map<CodexRateLimitWindow, CodexRateLimitSnapshot>) => void;
    const pending = new Promise<Map<CodexRateLimitWindow, CodexRateLimitSnapshot>>((resolve) => { release = resolve; });
    const resolver = vi.fn(() => pending);
    const sendIdle = vi.fn((event: Envelope) => sent.push(event));
    const host = new CodexHost(config, {
      onState: (event) => hostStates.push(event),
      appendSystemPrompt: "p",
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      rateLimitResolver: rollout,
      startupRateLimitResolver: resolver,
      now: () => "T",
    });
    await prepareCodexStartup({
      config, prompt: undefined, resumeSessionId, host,
      link: { setSessionId: () => {}, send: sendIdle },
      sidecar: { bind: () => {} }, printState: () => {}, now: () => "T",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.ext).not.toHaveProperty("rate_limits");
    expect(hostStates).toHaveLength(0);
    expect(rollout).toHaveBeenCalledTimes(resumeSessionId === undefined ? 0 : 1);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(sendIdle.mock.invocationCallOrder[0]).toBeLessThan(
      resolver.mock.invocationCallOrder[0]!,
    );
    release(new Map([["seven_day", { utilization: 0.19, resets_at: 1790908233 }]]));
    await vi.waitFor(() => expect(hostStates).toHaveLength(1));
    expect(hostStates[0]?.ext.rate_limits).toEqual({ seven_day: { utilization: 0.19, resets_at: 1790908233 } });
    expect(host.statusSnapshot().rate_limits).toEqual(hostStates[0]?.ext.rate_limits);
  });

  it("a source-free account probe leaves the rate limit field absent", async () => {
    const hostStates: Envelope[] = [];
    const host = new CodexHost(config, {
      onState: (event) => hostStates.push(event),
      appendSystemPrompt: "p",
      startupRateLimitResolver: async () => new Map(),
      now: () => "T",
    });
    await host.probeAccountRateLimits();
    expect(hostStates).toEqual([]);
    expect(host.statusSnapshot()).not.toHaveProperty("rate_limits");
  });

  // issue #2246: one line where a read ends, and no read more than before.
  describe("tells why a usage read shows nothing", () => {
    const account = (readStatus: string, limitId = "codex", usedPercent = 0) => ({ readStatus,
      buckets: [{ limitId, windows: { seven_day: { utilization: usedPercent } } }] }) as never;
    const none = { readStatus: "unavailable", buckets: [] } as never;
    const logged = () => {
      const lines = vi.mocked(process.stderr.write).mock.calls.map(([line]) => String(line));
      expect(lines.join("")).not.toContain("MARKER");
      return lines.filter((line) => line.includes("usage"));
    };
    beforeEach(() => { vi.spyOn(process.stderr, "write").mockReturnValue(true); });
    afterEach(() => { vi.mocked(process.stderr.write).mockRestore(); });
    const replies = [
      ["an RPC error", async () => none, ["codex: usage read failed (error)\n"]],
      ["no Codex window", async () => account("available", "other"), ["codex: usage read failed (no_window)\n"]],
      ["a true zero", async () => account("available"), []],
    ] as const;

    it.each([...replies,
      ["a lost connection", async () => { throw new Error("MARKER"); }, ["codex: usage read failed (error)\n"]],
    ] as const)("at the start: %s", async (_name, read, lines) => {
      const readRateLimits = vi.fn(read), factory = vi.fn(() => ({ readRateLimits, close: async () => {} }));
      const host = new CodexHost(config, { onState: () => {}, appendSystemPrompt: "p",
        startupRateLimitTransportFactory: factory });
      await host.probeAccountRateLimits();
      expect(logged()).toEqual(lines);
      expect([factory.mock.calls.length, readRateLimits.mock.calls.length]).toEqual([1, 1]);
      host.close();
    });

    it("says nothing about a read that the host cut off", async () => {
      let fail!: (error: Error) => void;
      const host = new CodexHost(config, { onState: () => {}, appendSystemPrompt: "p",
        startupRateLimitTransportFactory: () => ({ close: async () => {},
          readRateLimits: () => new Promise((_ok, reject) => { fail = reject; }) }) });
      const probe = host.probeAccountRateLimits();
      host.close();
      fail(new Error("closed"));
      await probe;
      expect(logged()).toEqual([]);
    });

    it.each(replies)("when the history opens the session: %s", async (_name, read, lines) => {
      const snapshot = await read();
      let notify!: (account: never) => void;
      const create = vi.fn(async (options: { onRateLimits?: (account: never) => void }) => {
        notify = options.onRateLimits as never;
        return { rateLimits: snapshot, initialSettings: null, close: async () => {},
          resumeThread: async () => "s", readHistory: async () => ({ coverage: "full", logs: [] }) };
      });
      const host = new CodexHost(config, { onState: () => {}, appendSystemPrompt: "p",
        resumeSessionId: "s", rateLimitResolver: async () => new Map(),
        appServerSessionFactory: create as never });
      const replayed = new Promise<void>((done) => {
        host.scheduleHistoryReplay(async (history) => { await history(); done(); });
      });
      const running = host.run();
      await replayed;
      // A later notification repeats the status of the old read.
      notify(snapshot);
      expect(logged()).toEqual(lines);
      expect(create).toHaveBeenCalledTimes(1);
      host.close();
      await running;
    });
  });

  it("cancels the startup read when the host closes", async () => {
    let signal: AbortSignal | undefined;
    const host = new CodexHost(config, {
      onState: () => {}, appendSystemPrompt: "p",
      startupRateLimitResolver: async (received) => {
        signal = received;
        return new Map();
      },
    });
    await host.probeAccountRateLimits();
    expect(signal?.aborted).toBe(false);
    host.close();
    expect(signal?.aborted).toBe(true);
  });

  it("a late account probe cannot replace a native rollout snapshot", async () => {
    let release!: (value: Map<CodexRateLimitWindow, CodexRateLimitSnapshot>) => void;
    const pending = new Promise<Map<CodexRateLimitWindow, CodexRateLimitSnapshot>>((resolve) => { release = resolve; });
    const host = new CodexHost(config, {
      onState: () => {}, resumeSessionId: "native-session",
      appendSystemPrompt: "p",
      startupRateLimitResolver: () => pending,
      rateLimitResolver: async () => new Map([["seven_day", { utilization: 0.31 }]]),
      now: () => "T",
    });
    const probe = host.probeAccountRateLimits();
    await host.initializeRateLimits();
    release(new Map([["seven_day", { utilization: 0.07 }]]));
    await probe;
    expect(host.statusSnapshot().rate_limits).toEqual({ seven_day: { utilization: 0.31 } });
  });

  it("resume bind 後、production startup は初回 idle 前に snapshot を一度だけ取得する", async () => {
    const hostStates: Envelope[] = [];
    const sent: Envelope[] = [];
    const printed: Envelope[] = [];
    const operations: string[] = [];
    const snapshot = new Map<CodexRateLimitWindow, CodexRateLimitSnapshot>([
      ["seven_day", { utilization: 0.28, resets_at: 1787371200 }],
    ]);
    const resolver = vi.fn(async () => {
      operations.push("resolver");
      return snapshot;
    });
    const host = new CodexHost(config, {
      onState: (event) => hostStates.push(event),
      appendSystemPrompt: "p",
      resumeSessionId: "uuid-resume-startup",
      startupRateLimitResolver: async () => {
        operations.push("account");
        return new Map();
      },
      rateLimitResolver: resolver,
      now: () => "T",
    });

    await prepareCodexStartup({
      config,
      prompt: undefined,
      resumeSessionId: "uuid-resume-startup",
      host,
      link: {
        setSessionId: (id) => operations.push(`link:${id}`),
        send: (envelope) => sent.push(envelope),
      },
      sidecar: { bind: (id) => operations.push(`sidecar:${id}`) },
      printState: (envelope) => printed.push(envelope),
      now: () => "T",
    });

    expect(operations).toEqual([
      "link:uuid-resume-startup",
      "sidecar:uuid-resume-startup",
      "resolver",
    ]);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledWith("uuid-resume-startup");
    expect(hostStates).toHaveLength(1);
    expect(hostStates[0]).toMatchObject({
      state: "idle",
      ext: {
        rate_limits: {
          seven_day: { utilization: 0.28, resets_at: 1787371200 },
        },
      },
    });
    expect(printed).toHaveLength(1);
    expect(sent).toEqual(printed);
    expect(sent[0]).toMatchObject({
      state: "idle",
      ext: {
        rate_limits: {
          seven_day: { utilization: 0.28, resets_at: 1787371200 },
        },
      },
    });
  });

  it("a failed account read on resume permits the first session", async () => {
    const account = vi.fn(async () => { throw new Error("unavailable"); });
    const session = vi.fn(async () => { throw new Error("fixture stopped"); });
    const hostStates: Envelope[] = [];
    const sent: Envelope[] = [];
    const resolver = vi.fn(async () =>
      new Map<CodexRateLimitWindow, CodexRateLimitSnapshot>(),
    );
    const host = new CodexHost(config, {
      onState: (event) => hostStates.push(event),
      appendSystemPrompt: "p",
      resumeSessionId: "uuid-resume-empty-startup",
      rateLimitResolver: resolver,
      startupRateLimitResolver: account,
      appServerSessionFactory: session,
      now: () => "T",
    });

    await prepareCodexStartup({
      config,
      prompt: undefined,
      resumeSessionId: "uuid-resume-empty-startup",
      host,
      link: { setSessionId: () => {}, send: (envelope) => sent.push(envelope) },
      sidecar: { bind: () => {} },
      printState: () => {},
      now: () => "T",
    });

    expect(resolver).toHaveBeenCalledTimes(1);
    expect(hostStates).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.ext).not.toHaveProperty("rate_limits");
    expect(account).toHaveBeenCalledTimes(1);
    const running = host.run("first turn");
    try {
      await vi.waitFor(() => expect(session).toHaveBeenCalledTimes(1));
      expect(host.statusSnapshot()).not.toHaveProperty("rate_limits");
    } finally {
      host.close();
      await running;
    }
  });

  it("skips the startup probe on resume with an initial prompt", async () => {
    const account = vi.fn(async () => new Map());
    const resumeSessionId = "saved-session";
    const host = new CodexHost(config, {
      appendSystemPrompt: "p", onState: () => {}, resumeSessionId,
      rateLimitResolver: async () => new Map(), startupRateLimitResolver: account,
    });
    await prepareCodexStartup({
      config, prompt: "first turn", resumeSessionId, host,
      link: { setSessionId: () => {}, send: () => {} },
      sidecar: { bind: () => {} }, printState: () => {}, now: () => "T",
    });
    expect(account).not.toHaveBeenCalled();
    host.close();
  });
});
